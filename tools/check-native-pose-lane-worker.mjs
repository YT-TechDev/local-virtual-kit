#!/usr/bin/env node
// v0.16.0 Phase E / E5 (dormant, AL-0): native Pose lane worker
// qualification (Phase C-R2 section 6.4 and section 7; Phase C-R1 section 7
// tests T-F05, T-F02-3, T-F04-4; Phase C-R2 T-R2-05-1..7; Phase D-R2 section
// 6.3 terminal latch).
//
// Usage:
//   node tools/check-native-pose-lane-worker.mjs --static [--root <tree>] [--expect-detected <MWxx>]
//   node tools/check-native-pose-lane-worker.mjs --oracle-self-test
//   node tools/check-native-pose-lane-worker.mjs <pose-lane-worker-smoke> <synthetic-helper> [--only <case,...>] [--repeat <n>] [--sanitized]
//   node tools/check-native-pose-lane-worker.mjs <pose-lane-worker-smoke> <synthetic-helper> --expect-detected <MWxx> [--sanitized]
//   node tools/check-native-pose-lane-worker.mjs --apply-mutation <MWxx> <isolated-tree-root>
//   node tools/check-native-pose-lane-worker.mjs --list-mutations
//
// --static runs the structural checks (PW01-PW08) on this checkout or on
// --root. The runtime run executes every case of lvk-pose-lane-worker-smoke
// in its own fresh process under a finite watchdog (the E0d decision is
// process-wide and final), then prints the acceptance matrix. A case passes
// only with exit 0, its summary line, at least its minimum assertion count,
// and no failed assertion. --expect-detected inverts the check for a mutated
// tree: at least one listed case must fail through the control's intended
// assertion (a watchdog expiry, a crash, or another assertion alone is never
// a detection). --apply-mutation edits an isolated copy (never this
// checkout) with exact single-occurrence replacements.
//
// Output holds fixed tokens and counts only: no pid, handle, path, frame
// byte, or raw helper output. Runtime cases run on Windows and Linux only;
// elsewhere they are reported as NOT RUN.
import { spawn } from "node:child_process";
import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const PREFIX = "[pose-lane-worker-check]";
const OUTPUT_LIMIT = 1 << 20;
const WATCHDOG_MS = 90000;
const SANITIZED_WATCHDOG_MS = 600000;
const FAIL_PREFIX = "[pose-lane-worker-smoke] FAILED: ";
const REPORT_PREFIX = "[pose-lane-worker] ";
const EXIT_NOT_APPLICABLE = 3;

const SRC = "native/tracker-core/src";
const FILES = {
  header: `${SRC}/pose_lane_worker.h`,
  source: `${SRC}/pose_lane_worker.cpp`,
  smoke: `${SRC}/pose_lane_worker_smoke.cpp`,
  policy: `${SRC}/pose_recovery_policy.h`,
  slot: `${SRC}/region_fusion.cpp`,
  main: `${SRC}/main.cpp`,
  backend: `${SRC}/tracking_backend.cpp`,
  cmake: "native/tracker-core/CMakeLists.txt",
  workflow: ".github/workflows/native-ci.yml",
  checker: "tools/check-native-pose-lane-worker.mjs",
};
const TARGET = "lvk-pose-lane-worker-smoke";
const TARGET_SOURCES = [
  "src/captured_frame.cpp",
  // E6-D: the containment integrity latch (helper_process_session.cpp's
  // classification records into it).
  "src/containment_integrity.cpp",
  "src/containment_setup.cpp",
  "src/helper_frame_packet.cpp",
  "src/helper_message.cpp",
  "src/helper_process_cleanup_registry.cpp",
  "src/helper_process_session.cpp",
  "src/mediapipe_helper_route_config.cpp",
  "src/pose_lane_worker.cpp",
  "src/pose_lane_worker_smoke.cpp",
  "src/region_fusion.cpp",
];
const SANITIZED = process.argv.includes("--sanitized");
const HOST =
  process.platform === "win32"
    ? "windows"
    : process.platform === "linux"
      ? "linux"
      : "unsupported";

// ---------------------------------------------------------------------------
// Cases and the acceptance matrix.
// level: "component" drives the mailbox / slot directly; "integrated" runs
// the real E0d decision, E4c route, session, registry, and containment
// launch on the native worker thread. coordinator: what remains for E6-D.
// ---------------------------------------------------------------------------
const CASES = [
  {
    name: "mailbox",
    level: "component",
    minChecks: 30,
    covers: ["T-R2-05-1", "T-R2-05-2", "T-F05-1", "T-F05-4"],
  },
  {
    name: "slot",
    level: "component",
    minChecks: 30,
    covers: [
      "T-R2-05-4",
      "T-R2-05-5",
      "T-R2-05-6",
      "T-R2-05-7",
      "T-F05-7",
      "LATCH",
    ],
  },
  {
    name: "lifecycle",
    level: "integrated",
    minChecks: 25,
    covers: ["LIFECYCLE", "T-F05-2", "THREAD-OWNERSHIP", "CONTAINMENT"],
  },
  {
    name: "stop-before-dispatch",
    level: "integrated",
    minChecks: 14,
    covers: ["T-R2-05-3"],
  },
  {
    name: "publish-after-stop",
    level: "integrated",
    minChecks: 12,
    covers: ["T-R2-05-4"],
  },
  {
    name: "publication-expiry",
    level: "integrated",
    minChecks: 28,
    covers: ["T-R2-05-5", "CONSUMPTION"],
  },
  {
    name: "cleanup-unknown",
    level: "integrated",
    minChecks: 10,
    covers: ["T-R2-05-6"],
  },
  {
    name: "launch-failure",
    level: "integrated",
    minChecks: 12,
    covers: ["FAILURE", "LATCH"],
  },
  {
    name: "exchange-failure",
    level: "integrated",
    minChecks: 15,
    covers: ["FAILURE", "LATCH"],
  },
  {
    name: "completion-termination",
    level: "integrated",
    minChecks: 15,
    covers: ["TERMINATION"],
    coordinator: "J_lane deadline and fast exit on expiry (E6-D)",
  },
  {
    name: "frame-lifetime",
    level: "integrated",
    minChecks: 12,
    covers: ["T-F05-3"],
    coordinator: "capture Mat <= 1 with a real camera loop (E6-D)",
  },
  { name: "grid", level: "integrated", minChecks: 12, covers: ["T-F05-5"] },
  {
    name: "saturation",
    level: "integrated",
    minChecks: 12,
    covers: ["T-F05-6"],
  },
  {
    name: "face-pose-isolation",
    level: "integrated",
    minChecks: 17,
    covers: ["T-F02-3"],
    coordinator: "Face lane on the coordinator thread in tracker-core (E6-D)",
  },
  {
    name: "stop-ignored",
    level: "integrated",
    minChecks: 10,
    covers: ["T-F04-4"],
    coordinator: "coordinator-clock J_lane enforcement (E6-D)",
  },
  {
    name: "join-error",
    level: "integrated",
    minChecks: 17,
    covers: ["JOIN-OWNERSHIP", "JOIN-IDEMPOTENT"],
    coordinator: "J_lane deadline and fast exit on TimedOut/JoinError (E6-D)",
  },
  {
    name: "destroy-unconfirmed",
    level: "integrated",
    minChecks: 11,
    covers: ["DESTROY-OWNERSHIP", "TERMINATION"],
    coordinator: "destroy the worker only after timedJoin() == Joined (E6-D)",
  },
  {
    name: "destroy-confirmed",
    level: "integrated",
    minChecks: 10,
    covers: ["DESTROY-OWNERSHIP", "JOIN-IDEMPOTENT"],
  },
  {
    name: "exchange-failure-pending",
    level: "integrated",
    minChecks: 20,
    covers: ["E5-N01", "FAILURE"],
  },
  {
    name: "diagnostics",
    level: "integrated",
    minChecks: 80,
    covers: ["DIAGNOSTICS"],
  },
  {
    name: "diagnostics-failure",
    level: "integrated",
    minChecks: 60,
    covers: ["DIAGNOSTICS", "FAILURE"],
  },
  {
    name: "recovery-policy",
    level: "component",
    minChecks: 290,
    covers: ["RECOVERY", "RECOVERY-RESET"],
  },
  {
    name: "recovery-fencing",
    level: "component",
    minChecks: 18,
    covers: ["RECOVERY-FENCE", "RECOVERY-STOP"],
  },
  {
    name: "recovery-streak",
    level: "integrated",
    minChecks: 70,
    covers: ["RECOVERY", "RECOVERY-FENCE", "RECOVERY-RELEASE"],
  },
  {
    name: "recovery-reset",
    level: "integrated",
    minChecks: 200,
    covers: ["RECOVERY-RESET"],
  },
  {
    name: "recovery-ordinary-loss",
    level: "integrated",
    minChecks: 60,
    covers: ["RECOVERY"],
  },
  {
    name: "recovery-unrecoverable",
    level: "integrated",
    minChecks: 100,
    covers: ["RECOVERY", "FAILURE"],
  },
  {
    name: "recovery-replacement-start",
    level: "integrated",
    minChecks: 55,
    covers: ["RECOVERY", "FAILURE"],
  },
  {
    name: "recovery-cleanup-unconfirmed",
    level: "integrated",
    minChecks: 30,
    covers: ["RECOVERY-RELEASE"],
  },
  {
    name: "recovery-compromise",
    level: "integrated",
    minChecks: 30,
    covers: ["RECOVERY-RELEASE", "CONTAINMENT"],
  },
  {
    name: "recovery-stop",
    level: "integrated",
    minChecks: 300,
    covers: ["RECOVERY-STOP"],
    coordinator: "shutdown while a replacement waits (pose-recovery-stop)",
  },
  {
    name: "recovery-cycles",
    level: "integrated",
    minChecks: 130,
    covers: ["RECOVERY-RELEASE", "RECOVERY"],
  },
  {
    name: "containment-legacy",
    level: "integrated",
    minChecks: 4,
    covers: ["CONTAINMENT"],
  },
  {
    name: "containment-rejected",
    level: "integrated",
    minChecks: 4,
    covers: ["CONTAINMENT"],
  },
  {
    name: "containment-route",
    level: "integrated",
    minChecks: 4,
    covers: ["CONTAINMENT"],
  },
];

// Every obligation E5 owns must be covered by at least one case.
const REQUIRED = {
  "T-R2-05-1": "waiting taker wakes after an accepted offer",
  "T-R2-05-2": "close wakes a waiting taker and drains the pending frame",
  "T-R2-05-3": "a frame taken before stop is never dispatched after stop",
  "T-R2-05-4": "a publication after beginStopping is rejected",
  "T-R2-05-5": "expiry is judged at the actual publication time",
  "T-R2-05-6": "cleanup Unknown maps to StopUnknown, never Stopped",
  "T-R2-05-7": "snapshots are coherent (10,000 randomized interleavings)",
  "T-F05-1": "offer never waits on a held mailbox lock",
  "T-F05-2": "metadata copied before release; record correct",
  "T-F05-3": "live CapturedFrame <= 3 under unpaced capture; 0 after join",
  "T-F05-4": "close during take / offer / twice: no leak, idempotent",
  "T-F05-5": "<= 1 offer per grid interval, exact missedTicks, < P occurs",
  "T-F05-6": "single-writer counter saturation",
  "T-F05-7": "contended snapshot returns at once; slot unchanged",
  "T-F02-3": "unresolved Pose child does not affect Face exchanges",
  "T-F04-4": "stop of an ignoring child: disposition and bound",
  LATCH: "first-writer-wins terminal latch; Ordinary and Integrity distinct",
  LIFECYCLE: "Starting -> Available -> Stopping -> Stopped",
  FAILURE: "launch / exchange failure latches OrdinaryFailure",
  TERMINATION: "completion notification is not confirmed termination",
  "THREAD-OWNERSHIP": "session launched and cleaned up on the worker thread",
  CONTAINMENT: "decided policy propagated; no Pose launch without Contained",
  CONSUMPTION: "consumption expiry without re-stamping",
  "JOIN-OWNERSHIP":
    "wait timeout / native join failure never establish Joined; thread, handle, and state stay owned",
  "JOIN-IDEMPOTENT":
    "a successful join confirms termination; Joined is idempotent",
  "DESTROY-OWNERSHIP":
    "state destroyed only after confirmed termination; no unbounded join fallback, no detach",
  "E5-N01":
    "natural exchange failure: the pending frame is released at worker finish; no stale offer",
  RECOVERY:
    "#676: only a result timeout after a valid exchange is recovered, at most three times per streak, after 1, 3, and 5 s; every other failure and every ordinary loss is not",
  "RECOVERY-RESET":
    "#676: only 60 s of continuous successful exchanges restore the budget",
  "RECOVERY-FENCE":
    "#676: no frame, record, or result crosses from one session to the next",
  "RECOVERY-RELEASE":
    "#676: a replacement needs the confirmed release of the previous child and an intact process; nothing survives",
  "RECOVERY-STOP":
    "#676: a stop at any stage of a recovery wins, and no session starts after it",
  DIAGNOSTICS:
    "#673: a coherent copy of worker-owned evidence; closed failure reasons; unavailable is never 0",
};

// ---------------------------------------------------------------------------
// Negative controls. Each names the assertion intended to detect it (matched
// against smoke FAILED lines for the listed cases) or the structural check.
// ---------------------------------------------------------------------------
const H = FILES.header;
const S = FILES.source;
const MUTATIONS = {
  MW01: {
    property: "an accepted offer wakes a waiting taker (notify after unlock)",
    intended: /^t-r2-05-1: /,
    runtime: ["mailbox"],
    edits: [
      {
        file: S,
        find: "  std::swap(pending_, frame);\n  mutex_.unlock();\n  cv_.notify_one();\n",
        replace: "  std::swap(pending_, frame);\n  mutex_.unlock();\n",
      },
    ],
  },
  MW02: {
    property: "offer never blocks on the mailbox lock (try_lock)",
    intended: /^t-f05-1: offer returns without waiting/,
    runtime: ["mailbox"],
    edits: [
      {
        file: S,
        find: "  if (!mutex_.try_lock()) {\n    return MailboxOfferOutcome::SkippedContention;\n  }\n  if (closed_) {\n    mutex_.unlock();\n    return MailboxOfferOutcome::SkippedClosed;\n",
        replace:
          "  mutex_.lock();\n  if (closed_) {\n    mutex_.unlock();\n    return MailboxOfferOutcome::SkippedClosed;\n",
      },
    ],
  },
  MW03: {
    property: "pending capacity is exactly one (replace, never queue)",
    intended: /pending capacity is one/,
    runtime: ["mailbox"],
    edits: [
      {
        file: H,
        find: "  FrameRef pending_;\n  bool closed_ = false;\n",
        replace:
          "  FrameRef pending_;\n  FrameRef retained_;\n  bool closed_ = false;\n",
      },
      {
        file: S,
        find: "  std::swap(pending_, frame);\n",
        replace:
          "  std::swap(pending_, frame);\n  if (frame) retained_ = std::move(frame);\n",
      },
    ],
  },
  MW04: {
    property: "no dispatch after stop is observed",
    intended: /^t-r2-05-3: /,
    runtime: ["stop-before-dispatch"],
    edits: [
      {
        file: S,
        find: "        stopRequested_.load(std::memory_order_acquire), workerCounters_);\n",
        replace: "        false, workerCounters_);\n",
      },
    ],
  },
  MW05: {
    property: "publication expiry uses the publication time, not completion",
    intended: /^t-r2-05-5: /,
    runtime: ["slot", "publication-expiry"],
    edits: [
      {
        file: S,
        find: "  const std::int64_t publicationNs = clock(clockContext);\n",
        replace:
          "  const std::int64_t publicationNs = observation.completedNs;\n  (void)clock;\n  (void)clockContext;\n",
      },
    ],
  },
  MW06: {
    property:
      "the publication time is sampled inside the slot critical section",
    intended: /^t-r2-05-5: /,
    runtime: ["slot", "publication-expiry"],
    edits: [
      {
        file: S,
        find: "  const std::int64_t publicationNs = clock(clockContext);\n",
        replace: "",
      },
      {
        file: S,
        find: "    void* clockContext, UpperBodyRegionCounters& counters) noexcept {\n  std::lock_guard<std::mutex> lock(mutex_);\n#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM\n  if (hook_) hook_(PoseLaneTestPoint::PublishLocked",
        replace:
          "    void* clockContext, UpperBodyRegionCounters& counters) noexcept {\n  const std::int64_t publicationNs = clock(clockContext);\n  std::lock_guard<std::mutex> lock(mutex_);\n#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM\n  if (hook_) hook_(PoseLaneTestPoint::PublishLocked",
      },
    ],
  },
  MW07: {
    property: "the coordinator stop closes the slot (no publication after it)",
    intended: /^t-r2-05-4: /,
    runtime: ["publish-after-stop"],
    edits: [
      {
        file: S,
        find: "  state_->mailbox_.close();\n  state_->slot_.beginStopping();\n}\n",
        replace: "  state_->mailbox_.close();\n}\n",
      },
    ],
  },
  MW08: {
    property: "a snapshot is one critical section (coherent status / record)",
    intended: /^t-r2-05-7: /,
    runtime: ["slot"],
    edits: [
      {
        file: S,
        find: "  if (hook_) hook_(PoseLaneTestPoint::SnapshotReleased, PoseLaneTestContext{});\n#endif\n  return consumption;\n",
        replace:
          "  if (hook_) hook_(PoseLaneTestPoint::SnapshotReleased, PoseLaneTestContext{});\n#endif\n  consumption.laneStatus = statusMirror_.load(std::memory_order_acquire);\n  return consumption;\n",
      },
    ],
  },
  MW09: {
    property: "cleanup Unknown / NotApplicable never maps to Stopped",
    intended: /^t-r2-05-6: /,
    runtime: ["slot", "cleanup-unknown"],
    edits: [
      {
        file: S,
        find: "    case HelperChildCleanupDisposition::NotApplicable:\n      return LaneStopDisposition::Unknown;\n",
        replace:
          "    case HelperChildCleanupDisposition::NotApplicable:\n      return LaneStopDisposition::ConfirmedRelease;\n",
      },
    ],
  },
  MW10: {
    property: "the terminal latch is first-writer-wins (never overwritten)",
    intended: /^latch: first writer wins/,
    runtime: ["slot"],
    edits: [
      {
        file: S,
        find: "  const LaneTransitionResult result = slot_.fail(kind, counters);\n  storeMirrorsLocked();\n",
        replace:
          "  const LaneTransitionResult result = slot_.fail(kind, counters);\n  storeMirrorsLocked();\n  terminalMirror_.store(kind == LaneFailureKind::OrdinaryFailure\n                            ? LaneTerminalOutcome::OrdinaryFailure\n                            : LaneTerminalOutcome::ContainmentIntegrityFailure,\n                        std::memory_order_release);\n",
      },
    ],
  },
  MW11: {
    property: "the terminal latch is never reset by stop",
    intended: /^latch: never reset by stop/,
    runtime: ["slot"],
    edits: [
      {
        file: S,
        find: "  const LaneTransitionResult result = slot_.finishStopping(disposition);\n  storeMirrorsLocked();\n",
        replace:
          "  const LaneTransitionResult result = slot_.finishStopping(disposition);\n  storeMirrorsLocked();\n  terminalMirror_.store(LaneTerminalOutcome::None, std::memory_order_release);\n",
      },
    ],
  },
  MW12: {
    property:
      "the Pose launch uses the decided policy (never downgraded to None)",
    intended:
      /^containment: (a caller-chosen None policy|the authorized Pose policy)/,
    runtime: ["containment-route"],
    edits: [
      {
        file: S,
        find: "      decision.authorizeLaunch(poseRouteConfig);\n",
        replace: "      std::optional<HelperSessionConfig>(poseRouteConfig);\n",
      },
      {
        file: S,
        find: "  if (!decided || *decided == HelperLaunchContainment::None ||\n      authorized->launchContainment != *decided ||\n",
        replace: "  if (!decided ||\n",
      },
    ],
  },
  MW13: {
    property:
      "no Pose worker without a Contained decision (no fallback to None)",
    intended: /^containment: no Pose worker is created under/,
    runtime: ["containment-legacy", "containment-rejected"],
    edits: [
      {
        file: S,
        find: "  if (decision.kind() != ContainmentDecisionKind::Contained) {\n    result.refusal = PoseLaneWorkerRefusal::DecisionNotContained;\n    return result;\n  }\n",
        replace: "",
      },
      {
        file: S,
        find: "  if (!authorized) {\n    result.refusal = PoseLaneWorkerRefusal::LaunchNotAuthorized;\n    return result;\n  }\n",
        replace:
          "  if (!authorized) {\n    authorized = poseRouteConfig;\n    authorized->launchContainment = HelperLaunchContainment::None;\n  }\n",
      },
      {
        file: S,
        find: "  if (!decided || *decided == HelperLaunchContainment::None ||\n      authorized->launchContainment != *decided ||\n      authorized->resultKind",
        replace: "  (void)decided;\n  if (authorized->resultKind",
      },
    ],
  },
  // E6-D: the production target compiles the worker only together with its
  // sole production owner, the coordinator.
  MW14: {
    property:
      "the production tracker target compiles the worker only with the coordinator",
    static: "PW04",
    edits: [
      {
        file: FILES.cmake,
        find: "  # decision, which the empty compiled qualified-platform set never yields.\n  src/multi_region_coordinator.cpp\n",
        replace:
          "  # decision, which the empty compiled qualified-platform set never yields.\n",
      },
    ],
  },
  MW15: {
    property: "no production source includes the worker (main.cpp)",
    static: "PW04",
    edits: [
      {
        file: FILES.main,
        find: '#include "tracking_backend.h"\n',
        replace:
          '#include "tracking_backend.h"\n#include "pose_lane_worker.h"\n',
      },
    ],
  },
  MW16: {
    property: "the worker thread is never detached",
    static: "PW02",
    edits: [
      {
        file: S,
        find: "    // Not a confirmation: the thread stays owned (never detached).\n",
        replace: "    pthread_detach(thread_);\n",
      },
    ],
  },
  MW17: {
    property:
      "a native join result other than success never establishes Joined",
    intended:
      /^ownership: a (Windows wait failure|POSIX join error) is JoinError, never Joined$/,
    runtime: ["join-error"],
    edits: [
      {
        file: S,
        find: "  if (waited != WAIT_OBJECT_0) {\n    // Not a confirmation: the handle stays open and owned.\n    return PoseLaneJoinResult::JoinError;\n  }\n",
        replace: "",
      },
      {
        file: S,
        find: "  if (joinedStatus != 0) {\n    // Not a confirmation: the thread stays owned (never detached).\n    return PoseLaneJoinResult::JoinError;\n  }\n",
        replace: "",
      },
    ],
  },
  MW18: {
    property: "worker state is never destroyed without confirmed termination",
    intended:
      /^ownership: worker state is not destroyed before confirmed termination$/,
    runtime: ["destroy-unconfirmed"],
    edits: [
      {
        file: S,
        find: "      retainUnconfirmed(state);\n      return;\n",
        replace: "",
      },
    ],
  },
  MW19: {
    property: "destruction has no unbounded join fallback",
    intended: /^ownership: destruction never waits for an unconfirmed thread/,
    runtime: ["destroy-unconfirmed"],
    edits: [
      {
        file: S,
        find: "    if (state->join(std::chrono::milliseconds(0)) !=\n",
        replace:
          "    if (state->join(std::chrono::milliseconds(0x7fffffff)) !=\n",
      },
    ],
  },
  MW20: {
    property: "completion notification is never treated as termination",
    intended:
      /^ownership: worker state is not destroyed before confirmed termination$/,
    runtime: ["destroy-unconfirmed"],
    edits: [
      {
        file: S,
        find: "  if (state->started_ && !state->joined_) {\n",
        replace:
          "  if (state->started_ && !state->joined_ && !state->done_) {\n",
      },
    ],
  },
  MW21: {
    property: "the worker closes the mailbox when it finishes (E5-N01)",
    intended: /^e5-n01: the mailbox is closed when the worker finishes$/,
    runtime: ["exchange-failure-pending"],
    edits: [
      {
        file: S,
        find: "  mailbox_.close();  // E5-N01 worker finish\n",
        replace: "",
      },
    ],
  },
  // #676.
  MW22: {
    property: "a recoverable timeout is recovered (the earlier behavior)",
    intended: /is recoverable$/,
    runtime: ["recovery-streak"],
    edits: [
      {
        file: S,
        find: "      if (beginRecovery(session)) {\n        return;\n      }\n",
        replace: "",
      },
    ],
  },
  MW23: {
    property: "a streak has exactly three attempts",
    intended: /^recovery: a fourth timeout ends the lane by itself$/,
    runtime: ["recovery-streak"],
    edits: [
      {
        file: S,
        find: "  if (recoveryBudget_.exhausted()) {\n    recovery.state = PoseRecoveryState::Exhausted;\n    return false;\n  }\n",
        replace: "",
      },
    ],
  },
  MW24: {
    property: "a replacement waits for its delay",
    intended: /: nothing is launched before the delay is over$/,
    runtime: ["recovery-streak"],
    edits: [
      {
        file: S,
        find: "mailbox_.waitUntil(now() + recoveryDelayNs_, clock_",
        replace: "mailbox_.waitUntil(now(), clock_",
      },
    ],
  },
  MW25: {
    property: "a replacement's start does not restore the budget",
    intended:
      /^recovery \(3000 ms\): nothing is launched before the delay is over$/,
    runtime: ["recovery-streak"],
    edits: [
      {
        file: S,
        find: "  ++recovery.launched;\n",
        replace:
          "  ++recovery.launched;\n  recoveryBudget_ = PoseRecoveryBudget();\n",
      },
    ],
  },
  MW26: {
    property: "a gap between exchanges restarts the healthy period",
    intended: /^budget: elapsed time alone restores nothing$/,
    runtime: ["recovery-policy"],
    edits: [
      {
        file: FILES.policy,
        find: "completedNs < healthyLastNs_ ||\n        completedNs - healthyLastNs_ > kMaxExchangeGapNs) {\n",
        replace: "completedNs < healthyLastNs_) {\n",
      },
    ],
  },
  MW27: {
    property: "only a result timeout is recoverable",
    intended: /^eligibility: category /,
    runtime: ["recovery-policy"],
    edits: [
      {
        file: S,
        find: "  return category == HelperDiagnosticCategory::ResultTimeout &&\n",
        replace: "  return category != HelperDiagnosticCategory::None &&\n",
      },
    ],
  },
  MW28: {
    property: "a replacement needs the confirmed release of the old child",
    intended: /: no replacement without a confirmed release$/,
    runtime: ["recovery-cleanup-unconfirmed"],
    edits: [
      {
        file: S,
        find: "  const bool released = session.resolveChildCleanup() ==\n                        HelperChildCleanupDisposition::ConfirmedRelease;\n",
        replace:
          "  static_cast<void>(session.resolveChildCleanup());\n  const bool released = true;\n",
      },
    ],
  },
  MW29: {
    property: "a compromised process never launches a replacement",
    intended: /^compromise during recovery: no replacement is admitted$/,
    runtime: ["recovery-compromise"],
    edits: [
      {
        file: S,
        find: "  if (!released || loadProcessIntegrity() != ProcessIntegrity::Intact) {\n",
        replace: "  if (!released) {\n",
      },
    ],
  },
  MW30: {
    property: "each session has its own lane generation",
    intended: /^fencing: a result of the ended generation is rejected$/,
    runtime: ["recovery-fencing"],
    edits: [
      {
        file: FILES.slot,
        find: "  status_ = LaneStatus::Recovering;\n  ++laneGeneration_;\n",
        replace: "  status_ = LaneStatus::Recovering;\n",
      },
    ],
  },
  MW31: {
    property: "no frame of the ended session is dispatched to the next",
    intended: /^recovery: a frame of the ended session is never dispatched$/,
    runtime: ["recovery-streak"],
    edits: [{ file: S, find: "  mailbox_.suspend();\n", replace: "" }],
  },
  MW32: {
    property: "a stop before the admission prevents the launch",
    intended: /^stop just before admission: exactly 0 replacement\(s\)$/,
    runtime: ["recovery-stop"],
    edits: [
      {
        file: S,
        find: "  if (slot_.markStarting() != LaneTransitionResult::Applied) {\n    return false;\n  }\n",
        replace: "  slot_.markStarting();\n",
      },
    ],
  },
  MW33: {
    property: "a stop ends the delay without letting it pass",
    intended: /^fencing: a stop(ped lane never reports| ends the delay)/,
    runtime: ["recovery-fencing"],
    edits: [
      {
        file: S,
        find: "    cv_.wait_for(lock, std::chrono::nanoseconds(dueNs - nowNs));\n  }\n  return false;\n",
        replace:
          "    cv_.wait_for(lock, std::chrono::nanoseconds(dueNs - nowNs));\n  }\n  return true;\n",
      },
    ],
  },
  MW34: {
    property: "the replacement is admitted by one transition of the slot",
    static: "PW09",
    edits: [
      {
        file: S,
        find: "  if (slot_.markStarting() != LaneTransitionResult::Applied) {\n    return false;\n  }\n",
        replace: "  slot_.markStarting();\n",
      },
    ],
  },
};

function fail(message, details = []) {
  console.error(`${PREFIX} FAILED: ${message}`);
  for (const line of details) console.error(`${PREFIX}   ${line}`);
  process.exit(1);
}

function applyMutation(id, rootArgument) {
  const mutation = MUTATIONS[id];
  if (!mutation) fail(`unknown mutation ${id}`);
  if (!rootArgument || !existsSync(rootArgument)) {
    fail("the isolated tree root does not exist");
  }
  const root = realpathSync(resolve(rootArgument));
  const checkout = realpathSync(repoRoot);
  const fromCheckout = relative(checkout, root);
  if (
    fromCheckout === "" ||
    (!fromCheckout.startsWith("..") && !isAbsolute(fromCheckout))
  ) {
    fail("refusing to mutate this checkout; pass an isolated copy outside it");
  }
  const contents = new Map();
  for (const edit of mutation.edits) {
    const file = join(root, edit.file);
    if (!contents.has(file)) {
      if (!existsSync(file)) {
        fail(`mutation ${id}: ${edit.file} is missing from the isolated tree`);
      }
      contents.set(file, readFileSync(file, "utf8").replaceAll("\r\n", "\n"));
    }
    const text = contents.get(file);
    const occurrences = text.split(edit.find).length - 1;
    if (occurrences !== 1) {
      fail(
        `mutation ${id}: anchor in ${edit.file} occurs ${occurrences} times, expected 1`,
      );
    }
    contents.set(
      file,
      text.replace(edit.find, () => edit.replace),
    );
  }
  for (const [file, text] of contents) writeFileSync(file, text);
  console.log(
    `${PREFIX} applied mutation ${id} (${mutation.edits.length} edit(s); ${mutation.property}) to the isolated tree`,
  );
}

// ---------------------------------------------------------------------------
// Structural checks.
// ---------------------------------------------------------------------------

// Strips // and /* */ comments while keeping string and character literals.
function stripComments(text) {
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    const n = text[i + 1];
    if (c === "/" && n === "/") {
      while (i < text.length && text[i] !== "\n") i += 1;
      out += "\n";
      continue;
    }
    if (c === "/" && n === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
        if (text[i] === "\n") out += "\n";
        i += 1;
      }
      i += 1;
      continue;
    }
    if (c === '"' || c === "'") {
      out += c;
      i += 1;
      while (i < text.length && text[i] !== c) {
        if (text[i] === "\\") {
          out += text[i];
          i += 1;
        }
        out += text[i];
        i += 1;
      }
      out += c;
      continue;
    }
    out += c;
  }
  return out;
}

// The body of the first function whose signature starts at `signature`.
function functionBody(text, signature) {
  const start = text.indexOf(signature);
  if (start < 0) return null;
  const open = text.indexOf("{", start + signature.length);
  if (open < 0) return null;
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    const c = text[i];
    if (c === '"' || c === "'") {
      i += 1;
      while (i < text.length && text[i] !== c) {
        if (text[i] === "\\") i += 1;
        i += 1;
      }
      continue;
    }
    if (c === "{") depth += 1;
    if (c === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(open + 1, i);
    }
  }
  return null;
}

function ordered(text, needles) {
  if (text === null) return false;
  let from = 0;
  for (const needle of needles) {
    const at = text.indexOf(needle, from);
    if (at < 0) return false;
    from = at + needle.length;
  }
  return true;
}

function count(text, needle) {
  return text.split(needle).length - 1;
}

function listFiles(dir, predicate, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry.startsWith(".") || entry === "dist")
      continue;
    const full = join(dir, entry);
    const info = statSync(full);
    if (info.isDirectory()) {
      if (/^build/.test(entry) || entry === "__pycache__") continue;
      listFiles(full, predicate, out);
    } else if (predicate(full)) {
      out.push(full);
    }
  }
  return out;
}

function executableBlock(cmake, target) {
  const at = cmake.indexOf(`add_executable(${target}\n`);
  const end = at >= 0 ? cmake.indexOf(")", at) : -1;
  return at >= 0 && end > at ? cmake.slice(at, end) : "";
}

function runStatic(root) {
  const read = (file) => {
    const full = join(root, file);
    if (!existsSync(full)) fail(`static: ${file} is missing`);
    return readFileSync(full, "utf8").replaceAll("\r\n", "\n");
  };
  const headerRaw = read(FILES.header);
  const sourceRaw = read(FILES.source);
  const header = stripComments(headerRaw);
  const source = stripComments(sourceRaw);
  const cmake = read(FILES.cmake);
  const main = stripComments(read(FILES.main));
  const backend = stripComments(read(FILES.backend));
  const workflowPresent = existsSync(join(root, FILES.workflow));
  const results = [];
  const check = (id, name, ok, detail = "") =>
    results.push({ id, name, ok, detail });

  // PW01: one qualification target with the exact source list, the
  // target-local test seam, and immediate binding on Linux; it is the only
  // target compiling the worker.
  {
    const block = executableBlock(cmake, TARGET);
    const sources = [...block.matchAll(/src\/[A-Za-z0-9_]+\.cpp/g)].map(
      (m) => m[0],
    );
    const workerTargets = [
      ...cmake.matchAll(/add_executable\(\s*([A-Za-z0-9_-]+)([^)]*)\)/g),
    ]
      .filter((m) => m[2].includes("src/pose_lane_worker.cpp"))
      .map((m) => m[1])
      .sort();
    // E6-D: besides this qualification target, only the coordinator's
    // targets compile the worker (lvk-tracker-core only together with
    // multi_region_coordinator.cpp; see PW04). E6-QW-A: the OpenCV recovery
    // smoke runs the integrated #589 replacement cases (T-R2-01-5/7, D-R2
    // tests 53/54) inside the coordinator, so it compiles both as well.
    const expectedWorkerTargets = [
      TARGET,
      "lvk-multi-region-coordinator-smoke",
      "lvk-tracker-core",
      "lvk-tracking-backend-result-timeout-recovery-smoke",
    ].sort();
    const zNow = cmake.match(
      /foreach\(lvk_child_path_target IN ITEMS\n([\s\S]*?)\)\n/,
    );
    check(
      "PW01",
      "qualification-target",
      JSON.stringify([...sources].sort()) ===
        JSON.stringify([...TARGET_SOURCES].sort()) &&
        JSON.stringify(workerTargets) ===
          JSON.stringify(expectedWorkerTargets) &&
        cmake.includes(
          `target_compile_definitions(${TARGET} PRIVATE LVK_HELPER_LIFECYCLE_TEST_SEAM=1)`,
        ) &&
        zNow !== null &&
        new RegExp(`^\\s+${TARGET}$`, "m").test(zNow[1]),
      `sources=${sources.length} worker-targets=${workerTargets.length} z-now=${zNow && zNow[1].includes(TARGET) ? "yes" : "no"}`,
    );
  }

  // PW02: native thread only, never detached; the session is created and
  // destroyed in run() on the worker thread; the join is bounded.
  {
    const run = functionBody(
      source,
      "void PoseLaneWorker::State::run() noexcept",
    );
    const timedJoin = functionBody(
      source,
      "PoseLaneJoinResult PoseLaneWorker::State::join(",
    );
    check(
      "PW02",
      "native-thread-no-detach",
      source.includes("_beginthreadex(") &&
        source.includes("pthread_create(") &&
        timedJoin !== null &&
        timedJoin.includes("WaitForSingleObject(handle, waitMs)") &&
        timedJoin.includes("pthread_timedjoin_np(") &&
        !/std::thread|std::jthread|std::async|\.detach\s*\(|pthread_detach|CreateThread|TerminateThread|pthread_cancel|ExitThread/.test(
          source + header,
        ) &&
        count(source, "new HelperProcessSession(") === 1 &&
        run !== null &&
        run.includes("new HelperProcessSession(") &&
        ordered(run, [
          "slot_.markStarting();",
          "runSession(*session);",
          "mailbox_.close();",
          "slot_.beginStopping();",
          "session->resolveChildCleanup();",
          "slot_.finishStopping(laneStopDispositionFromCleanup(disposition));",
          "session.reset();",
          "signalCompletion();",
        ]),
    );
  }

  // PW08: termination ownership (Phase C-R2 section 6.4; E5-R1). Joined only
  // on a successful native confirmation; the Windows handle is closed only
  // then; no unbounded wait anywhere; destruction frees the state only when
  // termination is confirmed (or no thread exists) and otherwise retains it.
  {
    const join = functionBody(
      source,
      "PoseLaneJoinResult PoseLaneWorker::State::join(",
    );
    const dtor = functionBody(source, "PoseLaneWorker::~PoseLaneWorker()");
    const retain = functionBody(
      source,
      "void PoseLaneWorker::retainUnconfirmed(State* state) noexcept",
    );
    const deletes = source.match(/\bdelete\s+\w+;/g) ?? [];
    check(
      "PW08",
      "termination-ownership",
      ordered(join, [
        "if (!started_) {",
        "return PoseLaneJoinResult::NotStarted;",
        "if (joined_) {",
        "return PoseLaneJoinResult::Joined;",
        "INFINITE - 1",
        "WaitForSingleObject(handle, waitMs)",
        "if (waited == WAIT_TIMEOUT) {",
        "return PoseLaneJoinResult::TimedOut;",
        "if (waited != WAIT_OBJECT_0) {",
        "return PoseLaneJoinResult::JoinError;",
        "CloseHandle(handle);",
        "joined_ = true;",
        "return PoseLaneJoinResult::Joined;",
        "pthread_timedjoin_np(thread_, nullptr, &deadline)",
        "if (joinedStatus == ETIMEDOUT) {",
        "return PoseLaneJoinResult::TimedOut;",
        "if (joinedStatus != 0) {",
        "return PoseLaneJoinResult::JoinError;",
        "joined_ = true;",
        "return PoseLaneJoinResult::Joined;",
      ]) &&
        count(source, "joined_ = true;") === 2 &&
        count(join, "joined_ = true;") === 2 &&
        count(source, "CloseHandle(") === 1 &&
        count(source, "WaitForSingleObject(") === 1 &&
        !/\bpthread_join\s*\(|WaitForMultipleObjects|SignalObjectAndWait|\bINFINITE\s*\)/.test(
          source + header,
        ) &&
        ordered(dtor, [
          "if (state->started_ && !state->joined_) {",
          "requestStop();",
          "state->join(std::chrono::milliseconds(0))",
          "PoseLaneJoinResult::Joined",
          "retainUnconfirmed(state);",
          "return;",
          "delete state;",
        ]) &&
        dtor !== null &&
        count(dtor, "join(") === 1 &&
        !/done_|completion/i.test(dtor.replace(/\/\/[^\n]*/g, "")) &&
        retain !== null &&
        !/\bdelete\s+\w+;/.test(retain) &&
        deletes.length === 2 &&
        count(source, "delete state;") === 1 &&
        count(source, "delete list;") === 1,
      `deletes=${deletes.length}`,
    );
  }

  // PW03: mailbox protocol (Phase C-R2 section 7.3).
  {
    const offer = functionBody(
      source,
      "MailboxOfferOutcome UpperBodyFrameMailbox::offer(",
    );
    const take = functionBody(source, "FrameRef UpperBodyFrameMailbox::take()");
    const close = functionBody(source, "bool UpperBodyFrameMailbox::close()");
    const mailboxClass = functionBody(header, "class UpperBodyFrameMailbox");
    check(
      "PW03",
      "mailbox-protocol",
      ordered(offer, [
        "if (!mutex_.try_lock()) {",
        "return MailboxOfferOutcome::SkippedContention;",
        "if (closed_) {",
        "mutex_.unlock();",
        "return MailboxOfferOutcome::SkippedClosed;",
        "std::swap(pending_, frame);",
        "mutex_.unlock();",
        "cv_.notify_one();",
      ]) &&
        offer !== null &&
        !/mutex_\.lock\(|lock_guard|unique_lock/.test(offer) &&
        ordered(take, [
          "std::unique_lock<std::mutex> lock(mutex_);",
          "cv_.wait(lock, [this] { return pending_ != nullptr || closed_; });",
          "if (closed_) {",
          "return nullptr;",
          "FrameRef taken = std::move(pending_);",
        ]) &&
        ordered(close, [
          "std::lock_guard<std::mutex> lock(mutex_);",
          "closed_ = true;",
          "drained = std::move(pending_);",
          "}",
          "cv_.notify_all();",
        ]) &&
        mailboxClass !== null &&
        (mailboxClass.match(/\bFrameRef\s+[A-Za-z_]+_\s*;/g) ?? []).length ===
          1,
    );
  }

  // PW04 (AL-0): only the worker, its qualification smoke, and its checker
  // refer to it; lvk-tracker-core compiles no worker source; main.cpp and
  // tracking_backend.cpp are untouched; no qualified-platform set or
  // activation flag exists (E6-D/E6-Q).
  {
    const allowed = new Set([
      FILES.header,
      FILES.source,
      FILES.smoke,
      // E6-D: the dormant coordinator (the worker's only production owner)
      // and its qualification smoke. AL-0 reachability is proven by
      // tools/check-multi-region-activation.mjs.
      `${SRC}/multi_region_coordinator.h`,
      `${SRC}/multi_region_coordinator.cpp`,
      `${SRC}/multi_region_coordinator_smoke.cpp`,
      // E6-QW-A: the integrated Windows qualification cases (test target
      // only, seam-guarded; never linked into lvk-tracker-core).
      `${SRC}/tracking_backend_result_timeout_recovery_smoke.cpp`,
    ]);
    const offenders = [];
    for (const dir of [
      "native/tracker-core/src",
      "native/tracker-core/helpers",
      "apps",
      "packages",
    ]) {
      for (const file of listFiles(join(root, dir), (f) =>
        /\.(c|cc|cpp|h|hpp|py|ts|tsx|js|mjs|cjs)$/.test(f),
      )) {
        const rel = relative(root, file).replaceAll("\\", "/");
        if (allowed.has(rel)) continue;
        if (
          /pose_lane_worker|PoseLaneWorker|UpperBodyFrameMailbox|SynchronizedUpperBodySlot|laneStopDispositionFromCleanup/.test(
            readFileSync(file, "utf8"),
          )
        ) {
          offenders.push(rel);
        }
      }
    }
    const tracker = executableBlock(cmake, "lvk-tracker-core");
    check(
      "PW04",
      "worker-dormant",
      offenders.length === 0 &&
        tracker.length > 0 &&
        (!tracker.includes("pose_lane_worker") ||
          tracker.includes("src/multi_region_coordinator.cpp")) &&
        !/pose_lane_worker|PoseLaneWorker/.test(main + backend) &&
        !/kMultiRegionQualifiedPlatforms|multi-region|LVK_MULTI_REGION|getenv|argv/.test(
          source + header,
        ),
      `offending-files=${offenders.length}`,
    );
  }

  // PW09 (#676): the recovery path. One place decides that a failure is
  // recoverable, ends the old generation before anything else, and keeps the
  // terminal path for the rest; one place admits a replacement, only after a
  // confirmed release, the interruptible delay, an intact process, and the
  // slot transition that excludes a stop. The budget is fixed.
  {
    const policy = stripComments(read(FILES.policy));
    const begin = functionBody(
      source,
      "bool PoseLaneWorker::State::beginRecovery(",
    );
    const admit = functionBody(
      source,
      "bool PoseLaneWorker::State::admitReplacement(",
    );
    check(
      "PW09",
      "bounded-recovery",
      ordered(begin, [
        "isRecoverablePoseFailure(",
        "loadProcessIntegrity() != ProcessIntegrity::Intact",
        "return false;",
        "recoveryBudget_.exhausted()",
        "return false;",
        "slot_.beginRecovery();",
        "mailbox_.suspend();",
        "recoveryBudget_.consumeAttempt()",
        "return true;",
      ]) &&
        ordered(admit, [
          "slot_.statusMirror() != LaneStatus::Recovering",
          "return false;",
          "session.resolveChildCleanup() ==",
          "HelperChildCleanupDisposition::ConfirmedRelease;",
          "!mailbox_.waitUntil(now() + recoveryDelayNs_, clock_, clockContext_)",
          "return false;",
          "if (!released || loadProcessIntegrity() != ProcessIntegrity::Intact) {",
          "slot_.fail(LaneFailureKind::OrdinaryFailure, workerCounters_);",
          "return false;",
          "if (slot_.markStarting() != LaneTransitionResult::Applied) {",
          "return false;",
          "return true;",
        ]) &&
        count(source, "recoveryBudget_.consumeAttempt()") === 1 &&
        count(source, "isRecoverablePoseFailure(") === 2 &&
        count(source, "slot_.beginRecovery()") === 2 &&
        /kBackoffNs\{\s*1000000000, 3000000000, 5000000000\s*\}/.test(policy) &&
        policy.includes("kHealthyResetNs = 60000000000;") &&
        policy.includes("kMaxExchangeGapNs = 2000000000;"),
    );
  }

  // PW05: no output, environment, file, network, or sleep in the worker.
  check(
    "PW05",
    "no-io-no-network",
    !/std::(cout|cerr|clog)|printf\s*\(|fputs\s*\(|fwrite\s*\(|fopen\s*\(|ifstream|ofstream|socket\s*\(|connect\s*\(|getaddrinfo|sleep_for|sleep_until|Sleep\s*\(|usleep|system\s*\(/.test(
      source + header,
    ),
  );

  // PW06: dispatch, publication, stop, cleanup-mapping, and authorization
  // order (Phase C-R2 sections 6.3, 7.3, 7.4, 7.5; E0d).
  {
    const runSession = functionBody(
      source,
      "void PoseLaneWorker::State::runSession(",
    );
    const publish = functionBody(
      source,
      "PublishResult SynchronizedUpperBodySlot::publish(",
    );
    const snapshot = functionBody(
      source,
      "std::optional<UpperBodyConsumption> SynchronizedUpperBodySlot::trySnapshot(",
    );
    const requestStop = functionBody(
      source,
      "void PoseLaneWorker::requestStop() noexcept",
    );
    const mapping = functionBody(
      source,
      "LaneStopDisposition laneStopDispositionFromCleanup(",
    );
    const create = functionBody(
      source,
      "PoseLaneWorker::CreateResult PoseLaneWorker::create(",
    );
    const mappingOk =
      ordered(mapping, [
        "case HelperChildCleanupDisposition::ConfirmedRelease:",
        "return LaneStopDisposition::ConfirmedRelease;",
        "case HelperChildCleanupDisposition::DeferredRegistryTransfer:",
        "return LaneStopDisposition::DeferredRegistryTransfer;",
        "case HelperChildCleanupDisposition::Unknown:",
        "case HelperChildCleanupDisposition::NotApplicable:",
        "return LaneStopDisposition::Unknown;",
        "}",
        "return LaneStopDisposition::Unknown;",
      ]) &&
      count(mapping, "LaneStopDisposition::ConfirmedRelease") === 1 &&
      count(mapping, "LaneStopDisposition::DeferredRegistryTransfer") === 1;
    check(
      "PW06",
      "linearization-order",
      ordered(runSession, [
        "mailbox_.take();",
        "inflight->captureSeq();",
        "inflight->captureReadDoneNs();",
        "inflight->legacyTimestampMs();",
        "decideUpperBodyDispatch(",
        "stopRequested_.load(std::memory_order_acquire)",
        "session.trackPoseWithFrame(",
        "inflight.reset();",
        "slot_.publish(",
      ]) &&
        runSession !== null &&
        count(runSession, "stopRequested_") === 1 &&
        ordered(publish, [
          "std::lock_guard<std::mutex> lock(mutex_);",
          "clock(clockContext);",
          "slot_.publish(observation, publicationNs, counters);",
        ]) &&
        ordered(snapshot, [
          "if (!mutex_.try_lock()) {",
          "clock(clockContext);",
          "slot_.consume(consumedNs, counters);",
          "mutex_.unlock();",
        ]) &&
        ordered(requestStop, [
          "state_->stopRequested_.store(true, std::memory_order_release);",
          "state_->mailbox_.close();",
          "state_->slot_.beginStopping();",
        ]) &&
        mappingOk &&
        ordered(create, [
          "decision.kind() != ContainmentDecisionKind::Contained",
          "HelperResultKind::Pose",
          "CleanupLane::UpperBody",
          "decision.authorizeLaunch(poseRouteConfig);",
          "*decided == HelperLaunchContainment::None",
          "authorized->launchContainment != *decided",
        ]),
      `mapping=${mappingOk ? "exact" : "changed"}`,
    );
  }

  // PW07: Native CI runs the qualification on Windows and Linux, the Linux
  // TSan and ASan/UBSan builds, and the negative controls.
  if (!workflowPresent) {
    check("PW07", "ci-wiring", true, "not-applicable");
  } else {
    const workflow = read(FILES.workflow);
    const job = workflow.match(
      /\n {2}pose-lane-worker:\n([\s\S]*?)(\n {2}[a-z][a-z0-9-]*:\n|$)/,
    );
    const body = job ? job[1] : "";
    check(
      "PW07",
      "ci-wiring",
      body.includes("os: [ubuntu-latest, windows-latest]") &&
        body.includes(
          "node tools/check-native-pose-lane-worker.mjs --static",
        ) &&
        body.includes(
          "node tools/check-native-pose-lane-worker.mjs --oracle-self-test",
        ) &&
        body.includes("-fsanitize=thread") &&
        body.includes("-fsanitize=address,undefined") &&
        body.includes("--apply-mutation") &&
        body.includes("--expect-detected") &&
        Object.keys(MUTATIONS).every((id) => body.includes(id)),
    );
  }
  return results;
}

function printStatic(results) {
  for (const result of results) {
    console.log(
      `${PREFIX} ${result.id} ${result.name} ${result.ok ? (result.detail === "not-applicable" ? "n/a" : "ok") : "FAILED"}${result.detail ? ` ${result.detail}` : ""}`,
    );
  }
}

// ---------------------------------------------------------------------------
// Oracle self-test: the acceptance matrix is complete and consistent, and
// the cleanup mapping and grid expectations hold on fixed vectors.
// ---------------------------------------------------------------------------
function referenceGate(origin, period) {
  let nextDue = origin;
  return (t) => {
    if (t < nextDue) return null;
    const missed = Math.floor((t - nextDue) / period);
    nextDue = origin + (Math.floor((t - origin) / period) + 1) * period;
    return missed;
  };
}

function oracleSelfTest() {
  let failures = 0;
  const note = (ok, label) => {
    if (!ok) failures += 1;
    console.log(`${PREFIX} oracle ${label} ${ok ? "ok" : "FAILED"}`);
  };
  for (const id of Object.keys(REQUIRED)) {
    const cases = CASES.filter((c) => c.covers.includes(id)).map((c) => c.name);
    note(cases.length > 0, `coverage ${id} -> ${cases.join(",") || "none"}`);
  }
  for (const c of CASES) {
    for (const id of c.covers) {
      if (!REQUIRED[id]) note(false, `case ${c.name} covers unknown ${id}`);
    }
  }
  note(
    new Set(CASES.map((c) => c.name)).size === CASES.length,
    "case names unique",
  );
  for (const [id, m] of Object.entries(MUTATIONS)) {
    const ok = m.static
      ? /^PW0[1-9]$/.test(m.static)
      : m.runtime.every((n) => CASES.some((c) => c.name === n)) &&
        m.intended instanceof RegExp;
    note(ok, `mutation ${id} target`);
  }
  // Grid reference (P = 200 ms, ns) on fixed vectors.
  const P = 200000000;
  const gate = referenceGate(0, P);
  const vectors = [
    [0, 0],
    [1, null],
    [P - 1, null],
    [P, 0],
    [P + 1, null],
    [5 * P + 7, 3],
    [6 * P - 1, null],
    [6 * P, 0],
  ];
  for (const [t, want] of vectors) {
    const got = gate(t);
    note(got === want, `grid t=${t} -> ${got === null ? "skip" : got}`);
  }
  if (failures > 0) fail(`oracle self-test failed: ${failures}`);
  console.log(
    `${PREFIX} OK oracle-self-test obligations=${Object.keys(REQUIRED).length} cases=${CASES.length} mutations=${Object.keys(MUTATIONS).length}`,
  );
}

// ---------------------------------------------------------------------------
// Runtime.
// ---------------------------------------------------------------------------
function runSmoke(smoke, helper, name, watchdogMs) {
  return new Promise((done) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const append = (current, chunk) =>
      current.length >= OUTPUT_LIMIT
        ? current
        : current + chunk.toString("utf8");
    const child = spawn(smoke, [helper, "--case", name], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, watchdogMs);
    child.stdout.on("data", (chunk) => {
      stdout = append(stdout, chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr = append(stderr, chunk);
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      done({ error, stdout, stderr, code: null, timedOut });
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      done({ stdout, stderr, code, signal, timedOut });
    });
  });
}

function lines(text) {
  return text
    .replaceAll("\r\n", "\n")
    .split("\n")
    .filter((line) => line !== "");
}

// Returns { findings, normal, summary, notApplicable, elapsedMs }.
async function evaluate(smoke, helper, kase, watchdogMs) {
  const started = Date.now();
  const result = await runSmoke(smoke, helper, kase.name, watchdogMs);
  const elapsedMs = Date.now() - started;
  const findings = lines(result.stderr)
    .filter((line) => line.startsWith(FAIL_PREFIX))
    .map((line) => line.slice(FAIL_PREFIX.length));
  const normal =
    !result.timedOut &&
    !result.error &&
    (result.code === 0 || result.code === 1);
  if (result.timedOut) findings.push(`watchdog expired after ${watchdogMs} ms`);
  if (result.error) findings.push("the smoke could not be started");
  if (
    !result.timedOut &&
    !result.error &&
    result.code !== 0 &&
    result.code !== 1 &&
    result.code !== EXIT_NOT_APPLICABLE
  ) {
    findings.push(
      `abnormal exit (${result.code === null ? `signal ${result.signal}` : `code ${result.code}`})`,
    );
  }
  // Sanitizer report headlines only (never the full report or raw output).
  for (const line of lines(result.stderr)) {
    if (
      /^(WARNING|ERROR|SUMMARY): (ThreadSanitizer|AddressSanitizer|LeakSanitizer|UndefinedBehaviorSanitizer)/.test(
        line,
      ) ||
      /: runtime error: /.test(line)
    ) {
      findings.push(`sanitizer: ${line.slice(0, 200)}`);
    }
  }
  // --sanitized only: the smoke's own stderr carries assertion lines and
  // sanitizer reports (helper stderr is discarded by the session), so a
  // bounded excerpt is shown for an abnormal exit to make CI diagnosable.
  if (SANITIZED && !normal && !result.timedOut) {
    const excerpt = lines(result.stderr)
      .filter((line) => !line.startsWith(FAIL_PREFIX))
      .slice(0, 80)
      .map((line) => `stderr: ${line.slice(0, 240)}`);
    findings.push(...(excerpt.length > 0 ? excerpt : ["stderr: (empty)"]));
  }
  if (result.code === EXIT_NOT_APPLICABLE) {
    return {
      findings,
      normal: true,
      summary: "",
      notApplicable: true,
      elapsedMs,
    };
  }
  const reports = lines(result.stdout).filter((line) =>
    line.startsWith(REPORT_PREFIX),
  );
  const summaryLine = reports.find((line) =>
    line.startsWith(`${REPORT_PREFIX}case=${kase.name} `),
  );
  let summary = "";
  if (result.code === 0) {
    const match = summaryLine?.match(/ ok checks=(\d+)(.*)$/);
    if (!match) {
      findings.push("no passing summary line");
    } else if (Number(match[1]) < kase.minChecks) {
      findings.push(
        `only ${match[1]} assertions ran (minimum ${kase.minChecks})`,
      );
    } else {
      summary = `checks=${match[1]}${match[2]}`;
    }
  } else if (normal && findings.length === 0) {
    findings.push("failed exit without a failed assertion");
  }
  return { findings, normal, summary, notApplicable: false, elapsedMs };
}

function findCase(name) {
  return CASES.find((c) => c.name === name);
}

function printMatrix(outcomes) {
  console.log(`${PREFIX} acceptance matrix (host=${HOST}):`);
  for (const [id, text] of Object.entries(REQUIRED)) {
    const cases = CASES.filter((c) => c.covers.includes(id));
    const states = cases.map(
      (c) => `${c.name}:${outcomes.get(c.name) ?? "not-run"}`,
    );
    const levels = [...new Set(cases.map((c) => c.level))].join("+");
    const coordinator = cases
      .map((c) => c.coordinator)
      .filter(Boolean)
      .join("; ");
    console.log(
      `${PREFIX}   ${id} [${levels}] ${states.join(" ")} -- ${text}${coordinator ? ` (coordinator-dependent remainder: ${coordinator})` : ""}`,
    );
  }
}

async function runPositive(smoke, helper, only, repeat, watchdogMs) {
  let passed = 0;
  let notRun = 0;
  const outcomes = new Map();
  for (const kase of CASES) {
    if (only && !only.includes(kase.name)) continue;
    for (let i = 0; i < repeat; i += 1) {
      const { findings, summary, notApplicable, elapsedMs } = await evaluate(
        smoke,
        helper,
        kase,
        watchdogMs,
      );
      if (findings.length > 0) {
        fail(
          `${kase.name} (${kase.covers.join(",")})`,
          findings.slice(0, SANITIZED ? 100 : 12),
        );
      }
      if (notApplicable) {
        console.log(`${PREFIX} ${kase.name} not-run (host=${HOST})`);
        outcomes.set(kase.name, "not-run");
        notRun += 1;
        break;
      }
      console.log(
        `${PREFIX} ${kase.name} ok [${kase.level}] (${kase.covers.join(",")}) ${summary} wall-ms=${elapsedMs}`,
      );
      outcomes.set(kase.name, "pass");
      passed += 1;
    }
  }
  if (!only) printMatrix(outcomes);
  return { passed, notRun };
}

async function runDetection(smoke, helper, id, watchdogMs) {
  const mutation = MUTATIONS[id];
  if (!mutation) fail(`unknown mutation ${id}`);
  if (!mutation.runtime)
    fail(`mutation ${id} is detected structurally; use --static --root`);
  let detectedIn = 0;
  let applicableCount = 0;
  for (const name of mutation.runtime) {
    const kase = findCase(name);
    const { findings, normal, notApplicable } = await evaluate(
      smoke,
      helper,
      kase,
      watchdogMs,
    );
    if (notApplicable) {
      console.log(`${PREFIX} ${id} ${name} not-run (host=${HOST})`);
      continue;
    }
    applicableCount += 1;
    if (!normal)
      fail(`${id} ${name}: inconclusive (${findings[0] ?? "abnormal"})`);
    const hits = findings.filter((line) => mutation.intended.test(line));
    if (hits.length > 0) {
      detectedIn += 1;
      console.log(
        `${PREFIX} ${id} ${name} detected intended=${hits.length} findings=${findings.length} (${mutation.property})`,
      );
      console.log(`${PREFIX}   ${hits[0]}`);
    } else {
      console.log(
        `${PREFIX} ${id} ${name} not-detected findings=${findings.length}`,
      );
    }
  }
  if (applicableCount === 0 || detectedIn === 0) {
    fail(`${id}: not detected by its intended assertion ${mutation.intended}`);
  }
  console.log(
    `${PREFIX} OK mutation=${id} detected cases=${detectedIn}/${applicableCount}`,
  );
}

// ---------------------------------------------------------------------------
// Entry.
// ---------------------------------------------------------------------------
const args = process.argv.slice(2);
if (args[0] === "--list-mutations") {
  for (const [id, mutation] of Object.entries(MUTATIONS)) {
    console.log(
      `${id} ${mutation.static ? `static=${mutation.static}` : `runtime=${mutation.runtime.join(",")}`} (${mutation.property})`,
    );
  }
  process.exit(0);
}
if (args[0] === "--oracle-self-test") {
  oracleSelfTest();
  process.exit(0);
}
if (args[0] === "--apply-mutation") {
  applyMutation(args[1], args[2]);
  process.exit(0);
}
if (args[0] === "--static") {
  const rootIndex = args.indexOf("--root");
  const root = rootIndex >= 0 ? resolve(args[rootIndex + 1]) : repoRoot;
  const detectIndex = args.indexOf("--expect-detected");
  const results = runStatic(root);
  printStatic(results);
  const failed = results.filter((r) => !r.ok).map((r) => r.id);
  if (detectIndex >= 0) {
    const id = args[detectIndex + 1];
    const mutation = MUTATIONS[id];
    if (!mutation) fail(`unknown mutation ${id}`);
    console.log(
      `${PREFIX} mutation=${id} static-failures=${failed.join(",") || "none"}`,
    );
    if (mutation.static) {
      if (!failed.includes(mutation.static)) {
        fail(
          `${id}: not detected by its intended structural check ${mutation.static}`,
        );
      }
      console.log(
        `${PREFIX} OK mutation=${id} detected-by=${mutation.static} (${mutation.property})`,
      );
    }
    process.exit(0);
  }
  if (failed.length > 0) fail(`static checks failed: ${failed.join(",")}`);
  console.log(`${PREFIX} OK static checks=${results.length}`);
  process.exit(0);
}

const [smokeArgument, helperArgument, ...flags] = args;
if (!smokeArgument || !helperArgument) {
  fail(
    "usage: <pose-lane-worker-smoke> <synthetic-helper> [--only cases] [--repeat n] [--sanitized] [--expect-detected <MWxx>]",
  );
}
if (HOST === "unsupported") {
  console.log(
    `${PREFIX} NOT RUN: runtime cases run on Windows and Linux only (platform=${process.platform})`,
  );
  process.exit(0);
}
const smoke = resolve(smokeArgument);
const helper = resolve(helperArgument);
if (!existsSync(smoke) || !existsSync(helper)) {
  fail("the smoke or the synthetic helper does not exist");
}
const watchdogMs = SANITIZED ? SANITIZED_WATCHDOG_MS : WATCHDOG_MS;
const detectIndex = flags.indexOf("--expect-detected");
const onlyIndex = flags.indexOf("--only");
const repeatIndex = flags.indexOf("--repeat");
const only = onlyIndex >= 0 ? flags[onlyIndex + 1].split(",") : null;
const repeat = repeatIndex >= 0 ? Number(flags[repeatIndex + 1]) : 1;
if (!Number.isInteger(repeat) || repeat < 1 || repeat > 1000) {
  fail("--repeat takes an integer in [1, 1000]");
}
if (only) {
  for (const name of only) if (!findCase(name)) fail(`unknown case ${name}`);
}
if (detectIndex >= 0) {
  await runDetection(smoke, helper, flags[detectIndex + 1], watchdogMs);
} else {
  const { passed, notRun } = await runPositive(
    smoke,
    helper,
    only,
    repeat,
    watchdogMs,
  );
  console.log(
    `${PREFIX} OK passed=${passed} not-run=${notRun} host=${HOST}${flags.includes("--sanitized") ? " sanitized" : ""}`,
  );
}
