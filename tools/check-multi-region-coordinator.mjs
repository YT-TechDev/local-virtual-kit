#!/usr/bin/env node
// v0.16.0 Phase E / E6-D (dormant, AL-0): multi-region coordinator and
// containment-integrity qualification.
//
// Usage:
//   node tools/check-multi-region-coordinator.mjs --static [--root <tree>] [--expect-detected <MRxx>]
//   node tools/check-multi-region-coordinator.mjs --oracle-self-test
//   node tools/check-multi-region-coordinator.mjs <coordinator-smoke> <synthetic-helper> [--only <case,...>] [--repeat <n>] [--sanitized]
//   node tools/check-multi-region-coordinator.mjs <coordinator-smoke> <synthetic-helper> --expect-detected <MRxx> [--sanitized]
//   node tools/check-multi-region-coordinator.mjs --apply-mutation <MRxx> <isolated-tree-root>
//   node tools/check-multi-region-coordinator.mjs --list-mutations
//
// Every case of lvk-multi-region-coordinator-smoke runs in its own fresh
// process under a finite watchdog (the E0d decision and the integrity latch
// are process-wide and final). Three case kinds:
//   pass       exit 0, the case's summary line, at least its minimum
//              assertion count, and no failed assertion (in-process
//              assertions).
//   fast-exit  the coordinator's own fast exit: exit status 1, no failed
//              assertion, and the [mr-event] stream checked here (ordered
//              checkpoints, absent events, the fixed diagnostic count, and
//              no static destructor or atexit handler).
//   hold       the ownership hold that never receives a release: the process
//              must still be alive at the hold watchdog, holding (never
//              exiting, returning, or fast-exiting); the checker then ends
//              it (owned fixture).
// --expect-detected inverts the check for a mutated tree: at least one listed
// case must fail through the control's intended assertion (a watchdog
// expiry, a crash, or another assertion alone is never a detection).
// --apply-mutation edits an isolated copy (never this checkout).
// A mutation with `hosts` is applicable only on those hosts: on any other
// host --expect-detected reports it NOT RUN (never detected) and exits 0.
//
// Output holds fixed tokens and counts only: no pid, handle, path, frame
// byte, or raw helper output. Runtime cases run on Windows and Linux only.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const PREFIX = "[mr-coordinator-check]";
const OUTPUT_LIMIT = 4 << 20;
const WATCHDOG_MS = 90000;
const SANITIZED_WATCHDOG_MS = 600000;
const HOLD_WATCHDOG_MS = 5000;
const SANITIZED_HOLD_WATCHDOG_MS = 30000;
const FAIL_PREFIX = "[mr-coordinator-smoke] FAILED: ";
const REPORT_PREFIX = "[mr-coordinator] ";
const EVENT_PREFIX = "[mr-event] ";
const FAST_EXIT_LINE = "[multi-region] shutdown budget exceeded; fast exit";
const EXIT_NOT_APPLICABLE = 3;
const SANITIZED = process.argv.includes("--sanitized");
const HOST =
  process.platform === "win32"
    ? "windows"
    : process.platform === "linux"
      ? "linux"
      : "unsupported";

const SRC = "native/tracker-core/src";
const FILES = {
  coordinatorHeader: `${SRC}/multi_region_coordinator.h`,
  coordinator: `${SRC}/multi_region_coordinator.cpp`,
  smoke: `${SRC}/multi_region_coordinator_smoke.cpp`,
  integrityHeader: `${SRC}/containment_integrity.h`,
  integrity: `${SRC}/containment_integrity.cpp`,
  session: `${SRC}/helper_process_session.cpp`,
  sessionHeader: `${SRC}/helper_process_session.h`,
  registry: `${SRC}/helper_process_cleanup_registry.cpp`,
  worker: `${SRC}/pose_lane_worker.cpp`,
  backend: `${SRC}/tracking_backend.cpp`,
  main: `${SRC}/main.cpp`,
  cmake: "native/tracker-core/CMakeLists.txt",
  workflow: ".github/workflows/native-ci.yml",
};
const C = FILES.coordinator;
const S = FILES.session;
const W = FILES.worker;
const I = FILES.integrity;

// ---------------------------------------------------------------------------
// Requirement-to-test matrix (task spec section 8; Phase D-R2 test numbers
// as named there; TRACKING_SPEC section 19).
// ---------------------------------------------------------------------------
const REQUIRED = {
  "A-50": "test 50: decision -> contained Face -> one Pose worker -> camera",
  "A-SEAM":
    "qualified execution only through the test seam (production: tools/check-multi-region-activation.mjs)",
  "A-POSE":
    "ordinary Pose startup failure keeps Face; a Pose compromise is integrity",
  "A-FAIL": "initial Face failure and capture startup / read failure",
  "T-R2-01-3":
    "the OD-17 transition: a decision before any launch (component + production binary)",
  "T-R2-01-4":
    "E6-QW-A: Pose IsProcessInJob not-in-job with confirmed release is an ordinary Pose failure; Face continues; mode unchanged; no fallback (Windows)",
  "T-R2-01-5":
    "#589 replacement under containment (recovery smoke contained modes)",
  "T-R2-01-7":
    "replacement keeps the decided policy; no downgrade; one attempt",
  "T-F05-3":
    "frame ownership: <= 3 live CapturedFrames; the same frame to Face and Pose",
  "T-F02-3": "coordinator-thread Face never waits for Pose",
  "B-STALL": "capture progresses during an injected Pose stall",
  "B-V1": "MotionFrame v1 only, one complete line per admitted frame",
  "C-52":
    "test 52: unverified membership x release outcome classification (session)",
  "C-53": "test 53: initial Face, Pose, and #589 replacement compromise paths",
  "C-54": "test 54: exact compromised-child ownership; release before EE; hold",
  "C-MASK": "an earlier ordinary Pose latch never conceals P",
  "D-61": "test 61 (E6-D): compromise at six publication positions",
  "T-R2-04-1": "normal join and ordered C0-C4",
  "T-R2-04-2":
    "completion signaled while the native thread is alive is not termination",
  "T-R2-04-3": "native join timeout and join error are unconfirmed",
  "T-R2-04-4": "absolute deadline exhaustion: fast exit, no static teardown",
  "T-R2-04-5": "camera stop blocked past the deadline; full stderr pipe",
  "T-R2-04-6": "EE false at C1, C2, C3; compromise observed during shutdown",
  "E-EE":
    "EE admission linearized with concurrent launches; late classification",
  "R1-F01":
    "E6-D-R1 F01: a clean exec-status EOF is not verification; READY success / READY failure x release outcome; pre-READY descriptor failure; EE closed while unclassified; direct owner before the hold",
  "R1-F02":
    "E6-D-R1 F02: T0 at the first end observation (stop, capture start/read failure, integrity); C1 uses the original deadline",
  "R2-F01":
    "E6-D-R2 (E6-D-R1-F01): an exception escaping the READY wait keeps the classification made during unwinding (released / unresolved), exit admission stays closed until it completes, an initial Face start exception never bypasses EE or the hold, and a compromised Pose start exception latches ContainmentIntegrityFailure",
  "P-RECOVERY":
    "#676: Face, the camera, and MotionFrame output continue through a bounded Pose recovery and after an exhausted one; one recovery line per change; a stop ends it within the budget",
  "P-DIAG":
    "#673: one bounded Pose report per second, dropped rather than retried; the failure reason; MotionFrame output unchanged",
};

// E6-D-R1 (sanitizer qualification): ThreadSanitizer's report_thread_leaks=0
// is applied ONLY to these explicitly enumerated fast-exit cases, whose
// contract (Phase C-R2 OD-12) ends the process with the Pose thread owned and
// unjoined. The option suppresses EVERY thread-leak report within the selected
// case's process -- not only the intended Pose thread -- so it is never set
// for any other case (normal termination keeps thread-leak detection). It
// never touches data-race, memory, or any other report, and it is passed
// only through that case's own child environment (never this process's
// environment), so it cannot leak into later runs. Fast exit and the owned
// lifecycle keep their independent assertions (the [mr-event] stream: no
// static teardown, ordered checkpoints, the fixed diagnostic).
const TSAN_THREAD_LEAK_EXEMPT_FAST_EXIT_CASES = new Set([
  "deadline-c1",
  "deadline-c2-camera-blocked",
  "deadline-c3-join-timeout",
  "deadline-full-stderr",
  "ee-false-c1",
  "ee-false-c2",
  "ee-false-c3",
  "join-error",
  "completion-not-termination",
  "t0-stop",
  "t0-capture-failure",
  "t0-camera-start-failure",
  "t0-integrity",
]);

const C1_ORDER = ["ShutdownT0", "C0Done", "C1"];

const CASES = [
  {
    name: "activation",
    kind: "pass",
    level: "component",
    minChecks: 12,
    covers: ["A-SEAM", "T-R2-01-3"],
  },
  {
    name: "ee-admission",
    kind: "pass",
    level: "component",
    minChecks: 10,
    covers: ["E-EE"],
  },
  {
    name: "class-verified",
    kind: "pass",
    level: "session",
    minChecks: 8,
    covers: ["C-52"],
  },
  {
    name: "class-not-contained",
    kind: "pass",
    level: "session",
    minChecks: 7,
    covers: ["C-52"],
  },
  {
    name: "class-before-child",
    kind: "pass",
    level: "session",
    minChecks: 8,
    covers: ["C-52"],
  },
  {
    name: "class-unverified-released",
    kind: "pass",
    level: "session",
    minChecks: 8,
    covers: ["C-52"],
  },
  {
    name: "class-unverified-unresolved",
    kind: "pass",
    level: "session",
    minChecks: 15,
    covers: ["C-52", "C-54"],
  },
  {
    name: "class-unverified-unknown",
    kind: "pass",
    level: "session",
    minChecks: 15,
    covers: ["C-52", "C-54"],
  },
  ...[
    ["class-ready-eof-no-ready", 8],
    ["class-ready-verified", 8],
    ["class-ready-fail-released", 8],
    ["class-ready-fail-unresolved", 8],
    ["class-ready-fail-unknown", 12],
    ["class-descriptor-unverified", 12],
    ["class-ready-pending-admission", 7],
  ].map(([name, minChecks]) => ({
    name,
    kind: "pass",
    level: "session",
    minChecks,
    covers: ["R1-F01", "C-52"],
  })),
  {
    name: "face-start-compromise",
    kind: "pass",
    level: "integrated",
    minChecks: 8,
    covers: ["R1-F01", "C-53", "C-54"],
  },
  {
    name: "face-ready-unresolved",
    kind: "pass",
    level: "integrated",
    minChecks: 7,
    covers: ["R1-F01", "C-53"],
  },
  {
    name: "face-retained-compromise",
    kind: "pass",
    level: "integrated",
    minChecks: 6,
    covers: ["R1-F01", "C-54"],
  },
  {
    name: "pose-ready-unresolved",
    kind: "pass",
    level: "integrated",
    minChecks: 5,
    covers: ["R1-F01", "C-53", "A-POSE"],
  },
  {
    name: "replacement-ready-unresolved",
    kind: "pass",
    level: "integrated",
    minChecks: 6,
    covers: ["R1-F01", "C-53", "T-R2-01-7"],
  },
  {
    name: "class-ready-exception-released",
    kind: "pass",
    level: "session",
    minChecks: 8,
    covers: ["R2-F01", "C-52"],
  },
  {
    name: "class-ready-exception-unresolved",
    kind: "pass",
    level: "session",
    minChecks: 10,
    covers: ["R2-F01", "C-52", "C-54"],
  },
  {
    name: "face-start-exception-compromise",
    kind: "pass",
    level: "integrated",
    minChecks: 8,
    covers: ["R2-F01", "C-53", "C-54"],
  },
  {
    name: "face-start-exception-ordinary",
    kind: "pass",
    level: "integrated",
    minChecks: 7,
    covers: ["R2-F01", "A-FAIL"],
  },
  {
    name: "pose-start-exception-compromise",
    kind: "pass",
    level: "integrated",
    minChecks: 6,
    covers: ["R2-F01", "C-53", "A-POSE"],
  },
  {
    name: "pose-start-exception-ordinary",
    kind: "pass",
    level: "integrated",
    minChecks: 4,
    covers: ["R2-F01", "A-POSE"],
  },
  {
    name: "startup-order",
    kind: "pass",
    level: "integrated",
    minChecks: 30,
    covers: ["A-50", "T-F05-3", "B-V1", "T-R2-04-1"],
  },
  {
    name: "face-start-failure",
    kind: "pass",
    level: "integrated",
    minChecks: 7,
    covers: ["A-FAIL"],
  },
  {
    name: "camera-start-failure",
    kind: "pass",
    level: "integrated",
    minChecks: 7,
    covers: ["A-FAIL"],
  },
  {
    name: "capture-failure",
    kind: "pass",
    level: "integrated",
    minChecks: 5,
    covers: ["A-FAIL"],
  },
  {
    name: "pose-ordinary-failure",
    kind: "pass",
    level: "integrated",
    minChecks: 6,
    covers: ["A-POSE"],
  },
  {
    name: "pose-diagnostics",
    kind: "pass",
    level: "integrated",
    minChecks: 16,
    covers: ["P-DIAG"],
  },
  {
    name: "pose-diagnostics-failure",
    kind: "pass",
    level: "integrated",
    minChecks: 4,
    covers: ["P-DIAG", "A-POSE"],
  },
  {
    name: "pose-recovery",
    kind: "pass",
    level: "integrated",
    minChecks: 14,
    covers: ["P-RECOVERY", "T-F02-3", "T-F05-3"],
  },
  {
    name: "pose-recovery-exhausted",
    kind: "pass",
    level: "integrated",
    minChecks: 10,
    covers: ["P-RECOVERY", "P-DIAG", "A-POSE"],
  },
  {
    name: "pose-recovery-stop",
    kind: "pass",
    level: "integrated",
    minChecks: 7,
    covers: ["P-RECOVERY", "T-R2-04-1"],
  },
  {
    name: "pose-not-in-job",
    kind: "pass",
    level: "integrated",
    minChecks: 9,
    covers: ["T-R2-01-4", "A-POSE"],
  },
  {
    name: "pose-compromise",
    kind: "pass",
    level: "integrated",
    minChecks: 8,
    covers: ["A-POSE", "C-53", "C-54"],
  },
  {
    name: "ordinary-then-face-compromise",
    kind: "pass",
    level: "integrated",
    minChecks: 9,
    covers: ["C-53", "C-MASK"],
  },
  ...[
    ["lp-int-before-p1", false],
    ["lp-int-after-p1", false],
    ["lp-int-after-snapshot", false],
    ["lp-int-after-serialize", false],
    ["lp-int-after-p2", true],
    ["lp-int-after-flush", true],
  ].map(([name]) => ({
    name,
    kind: "pass",
    level: "integrated",
    minChecks: 9,
    covers: ["D-61", "C-54"],
  })),
  {
    name: "pose-stall",
    kind: "pass",
    level: "integrated",
    minChecks: 8,
    covers: ["T-F02-3", "B-STALL", "T-F05-3"],
  },
  {
    name: "late-classification",
    kind: "pass",
    level: "integrated",
    minChecks: 6,
    covers: ["E-EE", "T-R2-04-6"],
  },
  {
    name: "deadline-c1",
    kind: "fast-exit",
    level: "integrated",
    covers: ["T-R2-04-4"],
    expect: {
      order: [...C1_ORDER, "FastExit"],
      adjacent: [["C1", "FastExit"]],
      absent: ["CameraStopReturned", "HoldEnter"],
      diag: 1,
      label: "deadline: fast exit at C1 when the budget is exhausted with EE",
    },
  },
  {
    name: "deadline-c2-camera-blocked",
    kind: "fast-exit",
    level: "integrated",
    covers: ["T-R2-04-5"],
    expect: {
      order: [...C1_ORDER, "CameraStopReturned", "C2", "FastExit"],
      adjacent: [["C2", "FastExit"]],
      absent: ["FaceStopReturned", "HoldEnter"],
      diag: 1,
      label:
        "deadline: fast exit at C2 after a camera stop blocked past the deadline",
    },
  },
  {
    name: "deadline-c3-join-timeout",
    kind: "fast-exit",
    level: "integrated",
    covers: ["T-R2-04-3"],
    expect: {
      order: [...C1_ORDER, "C2", "C3", "C3NotJoined", "FastExit"],
      adjacent: [["C3NotJoined", "FastExit"]],
      absent: ["C3Joined", "NormalReturn"],
      diag: 1,
      label: "c3: a join timeout is unconfirmed and fast-exits with EE",
    },
  },
  {
    name: "deadline-full-stderr",
    kind: "fast-exit",
    level: "integrated",
    covers: ["T-R2-04-5"],
    expect: {
      order: ["StderrFull", ...C1_ORDER, "FastExit"],
      adjacent: [["C1", "FastExit"]],
      absent: ["CameraStopReturned"],
      diag: 0,
      label: "deadline: the fast exit never blocks on a full stderr pipe",
    },
  },
  {
    name: "ee-false-c1",
    kind: "fast-exit",
    level: "integrated",
    covers: ["T-R2-04-6", "C-54"],
    expect: {
      order: [
        "ShutdownT0",
        "Inject",
        "C1",
        "CameraStopReturned",
        "C2",
        "FaceStopReturned",
        "C3",
        "HoldEnter",
        "ConfirmWitness",
        "HoldExit",
        "FastExit",
      ],
      adjacent: [["C1", "CameraStopReturned"]],
      absent: ["NormalReturn"],
      diag: 1,
      label: "ee: no fast-exit edge while EE is false; exit only after release",
    },
  },
  {
    name: "ee-false-c2",
    kind: "fast-exit",
    level: "integrated",
    covers: ["T-R2-04-6", "C-54"],
    expect: {
      order: [
        "ShutdownT0",
        "Inject",
        "C2",
        "FaceStopReturned",
        "C3",
        "HoldEnter",
        "ConfirmWitness",
        "HoldExit",
        "FastExit",
      ],
      adjacent: [["C2", "FaceStopReturned"]],
      absent: ["NormalReturn"],
      diag: 1,
      label: "ee: no fast-exit edge while EE is false; exit only after release",
    },
  },
  {
    name: "ee-false-c3",
    kind: "fast-exit",
    level: "integrated",
    covers: ["T-R2-04-6", "T-R2-04-3", "C-54"],
    expect: {
      order: [
        "ShutdownT0",
        "Inject",
        "C3",
        "C3NotJoined",
        "HoldEnter",
        "ConfirmWitness",
        "HoldExit",
        "FastExit",
      ],
      adjacent: [["C3NotJoined", "HoldEnter"]],
      absent: ["C3Joined", "NormalReturn"],
      diag: 1,
      label: "ee: no fast-exit edge while EE is false; exit only after release",
    },
  },
  {
    name: "join-error",
    kind: "fast-exit",
    level: "integrated",
    covers: ["T-R2-04-3"],
    expect: {
      order: [...C1_ORDER, "C3", "C3NotJoined", "FastExit"],
      adjacent: [["C3NotJoined", "FastExit"]],
      absent: ["C3Joined", "NormalReturn"],
      diag: 1,
      label:
        "c3: a native join error is never confirmation; no normal destruction",
    },
  },
  {
    name: "completion-not-termination",
    kind: "fast-exit",
    level: "integrated",
    covers: ["T-R2-04-2"],
    expect: {
      order: ["PoseCompletionBlocked", "C3", "C3NotJoined", "FastExit"],
      adjacent: [["C3NotJoined", "FastExit"]],
      absent: ["C3Joined", "NormalReturn"],
      diag: 1,
      label: "c3: completion is not termination",
    },
  },
  ...[
    ["t0-stop", ["EndObserved"]],
    ["t0-capture-failure", ["EndObserved"]],
    ["t0-camera-start-failure", ["EndObserved"]],
    ["t0-integrity", ["Inject", "EndObserved", "ConfirmWitness"]],
  ].map(([name, before]) => ({
    name,
    kind: "fast-exit",
    level: "integrated",
    covers: ["R1-F02", "T-R2-04-4"],
    expect: {
      order: [...before, ...C1_ORDER, "FastExit"],
      adjacent: [
        [
          "EndObserved",
          before.includes("ConfirmWitness") ? "ConfirmWitness" : "ShutdownT0",
        ],
        ["C1", "FastExit"],
      ],
      absent: ["CameraStopReturned", "HoldEnter", "NormalReturn"],
      diag: 1,
      label: "t0: C1 uses the deadline derived from the first end observation",
    },
  })),
  {
    name: "hold-forever",
    kind: "hold",
    level: "integrated",
    covers: ["C-54"],
    expect: {
      order: ["Inject", "ShutdownT0", "C3", "HoldEnter"],
      minHoldSlices: 60,
      absent: [
        "HoldExit",
        "FastExit",
        "NormalReturn",
        "Returned",
        "StaticDestructor",
        "AtExit",
      ],
      label: "hold: stays alive holding ownership when release never arrives",
    },
  },
];

// ---------------------------------------------------------------------------
// Negative controls (isolated mutations).
// ---------------------------------------------------------------------------
const MUTATIONS = {
  MR01: {
    property: "host evidence never claims qualification (no bypass)",
    intended: /^activation: host evidence never reports qualification/,
    runtime: ["activation"],
    edits: [
      {
        file: C,
        // E6-QW-A: the prerequisite is the qualified-set-gated predicate.
        find: "  qualification.platformPrerequisiteMet =\n      qualification.platformEligible() && hostRuntimePrerequisiteMet(host);\n",
        replace:
          "  qualification.platformPrerequisiteMet = true;\n  qualification.platformQualified = true;\n",
      },
    ],
  },
  MR02: {
    property:
      "a verification failure with confirmed release is ordinary (never compromise)",
    intended:
      /^class-unverified-released: P is stored exactly for a compromise/,
    runtime: ["class-unverified-released"],
    edits: [
      {
        file: S,
        find: "      handles.membershipUnverified = true;\n#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM\n      armLaunchFailureCleanupTimeoutForTest(config.transportLane);\n#endif\n",
        replace:
          "      handles.membershipUnverified = true;\n      static_cast<void>(recordContainmentCompromise());\n#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM\n      armLaunchFailureCleanupTimeoutForTest(config.transportLane);\n#endif\n",
      },
      {
        file: S,
        find: "    handles.membershipUnverified = parentDeathSignal && membershipUnverified;\n",
        replace:
          "    handles.membershipUnverified = parentDeathSignal && membershipUnverified;\n    if (handles.membershipUnverified) static_cast<void>(recordContainmentCompromise());\n",
      },
    ],
  },
  MR03: {
    property:
      "an unverified, unresolved child is a compromise (never ordinary)",
    intended:
      /^class-unverified-unresolved: P is stored exactly for a compromise/,
    runtime: ["class-unverified-unresolved"],
    edits: [
      {
        file: S,
        find: "      handles.compromiseWitness = recordContainmentCompromise();\n      handles.childFallback.entry->attachCompromiseWitness(\n          handles.compromiseWitness);\n",
        replace: "",
      },
      {
        file: S,
        find: "      handles.compromiseWitness = recordContainmentCompromise();\n      if (fallback.entry) {\n",
        replace: "      if (fallback.entry) {\n",
      },
    ],
  },
  MR04: {
    property:
      "P is stored before the launching call returns (never at release)",
    intended:
      /^class-unverified-unresolved: P is stored exactly for a compromise, before the launching call returns/,
    runtime: ["class-unverified-unresolved"],
    edits: [
      {
        file: I,
        find: "  g_processIntegrity.store(ProcessIntegrity::Compromised,\n                           std::memory_order_release);\n  for (CompromisedChildWitness& witness : g_witnesses) {\n",
        replace: "  for (CompromisedChildWitness& witness : g_witnesses) {\n",
      },
      {
        file: I,
        find: "void CompromisedChildWitness::confirmRelease() noexcept {\n",
        replace:
          "void CompromisedChildWitness::confirmRelease() noexcept {\n  g_processIntegrity.store(ProcessIntegrity::Compromised,\n                           std::memory_order_release);\n",
      },
    ],
  },
  MR05: {
    property:
      "the worker keeps ContainmentIntegrityFailure distinct from OrdinaryFailure",
    intended:
      /^pose-compromise: the worker latches ContainmentIntegrityFailure/,
    runtime: ["pose-compromise"],
    edits: [
      {
        file: FILES.worker,
        find: "    slot_.fail(isContainmentCompromise(session.launchIntegrity())\n                   ? LaneFailureKind::ContainmentIntegrityFailure\n                   : LaneFailureKind::OrdinaryFailure,\n",
        replace: "    slot_.fail(LaneFailureKind::OrdinaryFailure,\n",
      },
    ],
  },
  MR06: {
    property:
      "an earlier ordinary Pose latch never masks P (admission reads P)",
    intended:
      /^face-compromise: the affected frame and every later frame are suppressed/,
    runtime: ["ordinary-then-face-compromise"],
    edits: [
      {
        file: C,
        find: "  if (loadProcessIntegrity() == ProcessIntegrity::Compromised) {  // R-0\n",
        replace:
          "  if (pose_ && pose_->terminalOutcomeMirror() == LaneTerminalOutcome::ContainmentIntegrityFailure) {  // R-0\n",
      },
      {
        file: C,
        find: "  if (loadProcessIntegrity() == ProcessIntegrity::Compromised) {  // LP-INT\n",
        replace:
          "  if (pose_ && pose_->terminalOutcomeMirror() == LaneTerminalOutcome::ContainmentIntegrityFailure) {  // LP-INT\n",
      },
      {
        file: C,
        find: "    if (loadProcessIntegrity() == ProcessIntegrity::Compromised) {\n      t0 = observeEnd();\n      reason = EndReason::Integrity;\n",
        replace:
          "    if (pose_ && pose_->terminalOutcomeMirror() == LaneTerminalOutcome::ContainmentIntegrityFailure) {\n      t0 = observeEnd();\n      reason = EndReason::Integrity;\n",
      },
    ],
  },
  MR07: {
    property: "registry transfer is never release",
    intended:
      /^class-unverified-unresolved: registry transfer or retention is never release/,
    runtime: ["class-unverified-unresolved"],
    edits: [
      {
        file: S,
        find: "      handles.childFallback.entry->attachCompromiseWitness(\n          handles.compromiseWitness);\n",
        replace:
          "      handles.childFallback.entry->attachCompromiseWitness(\n          handles.compromiseWitness);\n      handles.compromiseWitness->confirmRelease();\n",
      },
      {
        file: S,
        find: "        fallback.entry->attachCompromiseWitness(handles.compromiseWitness);\n",
        replace:
          "        fallback.entry->attachCompromiseWitness(handles.compromiseWitness);\n        handles.compromiseWitness->confirmRelease();\n",
      },
    ],
  },
  MR08: {
    property: "no self-initiated exit while EE is false",
    intended: /EE false holds, then returns 1 after release/,
    runtime: ["lp-int-before-p1"],
    edits: [
      {
        file: C,
        find: "  if (!tryAdmitContainedExit()) {\n    ownershipHold();\n  }\n  return status;\n",
        replace:
          "  static_cast<void>(tryAdmitContainedExit());\n  return status;\n",
      },
    ],
  },
  MR09: {
    property: "LP-INT rechecks P after serialization",
    intended:
      /^lp-int-after-(p1|snapshot|serialize): frames 0-6 written; frame 7 is discarded/,
    runtime: [
      "lp-int-after-p1",
      "lp-int-after-snapshot",
      "lp-int-after-serialize",
    ],
    edits: [
      {
        file: C,
        find: "  if (loadProcessIntegrity() == ProcessIntegrity::Compromised) {  // LP-INT\n",
        replace: "  if (false) {  // LP-INT\n",
      },
    ],
  },
  MR10: {
    property: "at most one admitted frame completes after the store",
    intended: /at most one admitted frame completes after the store/,
    runtime: ["lp-int-after-p2"],
    edits: [
      {
        file: C,
        find: "  if (loadProcessIntegrity() == ProcessIntegrity::Compromised) {  // R-0\n",
        replace:
          "  if (frameIndex % 2 == 1 && loadProcessIntegrity() == ProcessIntegrity::Compromised) {  // R-0\n",
      },
      {
        file: C,
        find: "  if (loadProcessIntegrity() == ProcessIntegrity::Compromised) {  // LP-INT\n",
        replace:
          "  if (frameIndex % 2 == 1 && loadProcessIntegrity() == ProcessIntegrity::Compromised) {  // LP-INT\n",
      },
      {
        file: C,
        find: "    if (loadProcessIntegrity() == ProcessIntegrity::Compromised) {\n      t0 = observeEnd();\n      reason = EndReason::Integrity;\n",
        replace:
          "    if (frameIndex % 2 == 1 && loadProcessIntegrity() == ProcessIntegrity::Compromised) {\n      t0 = observeEnd();\n      reason = EndReason::Integrity;\n",
      },
    ],
  },
  MR11: {
    property: "the shutdown deadline is absolute (never reset)",
    intended:
      /^deadline: fast exit at C2 after a camera stop blocked past the deadline/,
    runtime: ["deadline-c2-camera-blocked"],
    edits: [
      {
        file: C,
        find: "  const std::int64_t deadline = t0 + multiRegionShutdownBudgetMs() * 1000000;\n",
        replace:
          "  std::int64_t deadline = t0 + multiRegionShutdownBudgetMs() * 1000000;\n",
      },
      {
        file: C,
        find: "  LVK_MR_HIT(Point::CameraStopReturned);\n",
        replace:
          "  LVK_MR_HIT(Point::CameraStopReturned);\n  deadline = nowNs() + multiRegionShutdownBudgetMs() * 1000000;\n",
      },
    ],
  },
  MR12: {
    property: "completion notification is not native termination",
    intended: /^c3: completion is not termination/,
    runtime: ["completion-not-termination"],
    edits: [
      {
        file: C,
        find: "    joined = result == PoseLaneJoinResult::Joined;\n",
        replace:
          "    joined = result == PoseLaneJoinResult::Joined || pose_->completionSignaled();\n",
      },
    ],
  },
  MR13: {
    property: "unconfirmed worker state is never normally destroyed",
    intended:
      /^c3: a native join error is never confirmation; no normal destruction/,
    runtime: ["join-error"],
    edits: [
      {
        file: C,
        find: "    joined = result == PoseLaneJoinResult::Joined;\n",
        replace: "    joined = result != PoseLaneJoinResult::TimedOut;\n",
      },
    ],
  },
  MR14: {
    property:
      "the ownership hold stays alive until release (no exit without EE)",
    intended: /^hold: stays alive holding ownership when release never arrives/,
    runtime: ["hold-forever"],
    edits: [
      {
        file: C,
        find: "    if (tryAdmitContainedExit()) {\n      break;\n    }\n",
        replace:
          "    if (tryAdmitContainedExit() || true) {\n      break;\n    }\n",
      },
    ],
  },
  MR15: {
    property: "exit admission waits for in-flight contained launches",
    intended: /^ee: an in-flight launch blocks exit admission/,
    runtime: ["ee-admission"],
    edits: [
      {
        file: I,
        find: "  if (g_launchesInFlight != 0) {\n    return false;  // unknown classification: never proof of no compromise\n  }\n",
        replace: "",
      },
    ],
  },
  MR16: {
    property: "startup order: Face, then the Pose worker, then the camera",
    static: "MS01",
    edits: [
      {
        file: C,
        find: "  // 5. Camera only after the startup decisions",
        replace:
          "  in_.capture->start();\n  // 5. Camera only after the startup decisions",
      },
    ],
  },
  MR17: {
    property: "the coordinator never detaches or creates a thread",
    static: "MS05",
    edits: [
      {
        file: C,
        find: "void fastExitIfEligible() noexcept {\n",
        replace:
          "void detachedWatchdog() { std::thread([] {}).detach(); }\nvoid fastExitIfEligible() noexcept {\n",
      },
    ],
  },
  MR18: {
    property: "the fixed fast-exit path is reachable only after exit admission",
    static: "MS04",
    edits: [
      {
        file: C,
        find: "  if (!joined) {\n    LVK_MR_HIT(Point::C3NotJoined);\n    fastExitIfEligible();\n",
        replace:
          "  if (!joined) {\n    LVK_MR_HIT(Point::C3NotJoined);\n    fastExitAdmitted();\n",
      },
    ],
  },
  MR19: {
    property:
      "a clean exec-status EOF is never Verified before READY (premature Verified)",
    hosts: ["linux"],
    intended:
      /^class-ready-[a-z-]+: never Verified without an affirmative READY/,
    runtime: [
      "class-ready-eof-no-ready",
      "class-ready-fail-released",
      "class-ready-fail-unresolved",
    ],
    edits: [
      {
        file: S,
        find: "                                     launchResult == LaunchResult::Launched &&\n                                     !handles_->membershipAffirmed;\n",
        replace:
          "                                     launchResult == LaunchResult::Launched &&\n                                     false;\n",
      },
    ],
  },
  MR20: {
    property:
      "exit admission stays closed while a contained launch is unclassified (premature exit admission)",
    hosts: ["linux"],
    intended:
      /^ee: exit admission stays closed while the launch is unclassified/,
    runtime: ["class-ready-pending-admission"],
    edits: [
      {
        file: S,
        find: "  containedLaunchScope.pending = classificationPending;\n",
        replace:
          "  containedLaunchScope.pending = classificationPending;\n  if (classificationPending) {\n    containedLaunchScope.pending = false;\n    containedLaunchScope.active = false;\n    endContainedLaunch();\n  }\n",
      },
      {
        file: S,
        find: "    classifyUnverifiedAfterReadyFailure();\n    endContainedLaunch();\n  };\n",
        replace: "    classifyUnverifiedAfterReadyFailure();\n  };\n",
      },
      {
        file: S,
        find: "    launchIntegrity_ = HelperLaunchIntegrity::Verified;\n    containedLaunchScope.pending = false;\n    containedLaunchScope.active = false;\n    endContainedLaunch();\n",
        replace:
          "    launchIntegrity_ = HelperLaunchIntegrity::Verified;\n    containedLaunchScope.pending = false;\n    containedLaunchScope.active = false;\n",
      },
    ],
  },
  MR21: {
    property:
      "T0 is the first end observation; the deadline is never reset at shutdown entry",
    intended:
      /^t0(-[a-z-]+)?: C1 uses the deadline derived from the first end observation/,
    runtime: [
      "t0-stop",
      "t0-capture-failure",
      "t0-camera-start-failure",
      "t0-integrity",
    ],
    edits: [
      {
        file: C,
        find: "  const std::int64_t deadline = t0 + multiRegionShutdownBudgetMs() * 1000000;\n",
        replace:
          "  static_cast<void>(t0);\n  const std::int64_t deadline = nowNs() + multiRegionShutdownBudgetMs() * 1000000;\n",
      },
    ],
  },
  MR22: {
    property:
      "the direct owner's cleanup precedes the registry-only hold (no permanent hold over a retained child)",
    hosts: ["linux"],
    intended:
      /^face-retained: the direct owner's cleanup precedes the registry-only hold/,
    runtime: ["face-retained-compromise"],
    edits: [
      {
        file: C,
        find: "      in_.face->stop();\n      LVK_MR_HIT(Point::FaceDirectCleanupReturned);\n",
        replace: "      LVK_MR_HIT(Point::FaceDirectCleanupReturned);\n",
      },
    ],
  },
  MR23: {
    property:
      "a post-EOF descriptor failure before READY is unverified (never Verified)",
    hosts: ["linux"],
    intended:
      /^class-descriptor-unverified: (classified Verified|P is stored exactly for a compromise)/,
    runtime: ["class-descriptor-unverified"],
    edits: [
      {
        file: S,
        find: "      // E6-D-R1 (F01): before READY, so the child's membership is unverified.\n      return failAfterChild(true);\n",
        replace:
          "      // E6-D-R1 (F01): before READY, so the child's membership is unverified.\n      return failAfterChild(false);\n",
      },
    ],
  },
  MR24: {
    property:
      "an exception out of the initial Face start never bypasses EE or the ownership hold",
    intended: /^face-exception: /,
    runtime: [
      "face-start-exception-ordinary",
      "face-start-exception-compromise",
    ],
    edits: [
      {
        file: C,
        find: "  try {\n    faceStarted = in_.face->start();\n  } catch (...) {\n    faceStartException = std::current_exception();\n  }\n",
        replace: "  faceStarted = in_.face->start();\n",
      },
    ],
  },
  MR25: {
    property:
      "a compromised Pose start exception latches ContainmentIntegrityFailure (never OrdinaryFailure)",
    hosts: ["linux"],
    intended: /^pose-exception: /,
    runtime: ["pose-start-exception-compromise"],
    edits: [
      {
        file: W,
        find: "    slot_.fail(session && isContainmentCompromise(session->launchIntegrity())\n                   ? LaneFailureKind::ContainmentIntegrityFailure\n                   : LaneFailureKind::OrdinaryFailure,\n               workerCounters_);\n",
        replace:
          "    slot_.fail(LaneFailureKind::OrdinaryFailure, workerCounters_);\n",
      },
    ],
  },
  MR26: {
    property:
      "an exceptional exit leaves flight only after its classification (exit admission closed until then)",
    hosts: ["linux"],
    intended:
      /^ready-exception: exit admission stays closed until the exceptional exit's classification completes/,
    runtime: [
      "class-ready-exception-released",
      "class-ready-exception-unresolved",
    ],
    edits: [
      {
        file: S,
        find: "      if (active) {\n        if (pending) {\n          session->classifyUnverifiedAfterReadyFailure();\n        }\n        endContainedLaunch();\n      }\n",
        replace:
          "      if (active) {\n        endContainedLaunch();\n        if (pending) {\n          session->classifyUnverifiedAfterReadyFailure();\n        }\n      }\n",
      },
    ],
  },
};

// ---------------------------------------------------------------------------
// Helpers.
// ---------------------------------------------------------------------------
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

function functionBody(text, signature) {
  const start = text.indexOf(signature);
  if (start < 0) return null;
  // The signature may end with its own opening brace.
  const open = text.indexOf("{", start);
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

function executableBlock(cmake, target) {
  const at = cmake.indexOf(`add_executable(${target}\n`);
  const end = at >= 0 ? cmake.indexOf(")", at) : -1;
  return at >= 0 && end > at ? cmake.slice(at, end) : "";
}

// ---------------------------------------------------------------------------
// Structural checks.
// ---------------------------------------------------------------------------
function runStatic(root) {
  const read = (rel) => {
    const path = join(root, rel);
    return existsSync(path)
      ? readFileSync(path, "utf8").replaceAll("\r\n", "\n")
      : "";
  };
  const coordinatorRaw = read(FILES.coordinator);
  const coordinator = stripComments(coordinatorRaw);
  const integrity = stripComments(read(FILES.integrity));
  const session = stripComments(read(FILES.session));
  const registry = stripComments(read(FILES.registry));
  const worker = stripComments(read(FILES.worker));
  const backend = stripComments(read(FILES.backend));
  const cmake = read(FILES.cmake);
  const workflow = read(FILES.workflow);
  const results = [];
  const check = (id, name, ok, detail = "") =>
    results.push({ id, name, ok: Boolean(ok), detail });

  // MS01: startup order (test 50): Face start, Pose worker create/start,
  // then the camera; the capture loop admits through LP-INT only.
  const run = functionBody(coordinator, "int Coordinator::run() {");
  check(
    "MS01",
    "startup-order",
    run !== null &&
      ordered(run, [
        "in_.face->start()",
        "PoseLaneWorker::create(",
        "pose_->start()",
        "in_.capture->start()",
        "in_.capture->next(",
        "in_.face->track(",
        "offerCapturedFrame(",
        "admitFrame(",
      ]) &&
      count(run, "in_.capture->start()") === 1 &&
      count(run, "in_.face->start()") === 1 &&
      count(run, "PoseLaneWorker::create(") === 1,
  );

  // MS02: the LP-INT write cycle (Phase D-R2 section 4.4). E7a: either
  // schema version is serialized from the one non-blocking snapshot, between
  // the two integrity checks; the coordinator never builds JSON itself.
  const admit = functionBody(
    coordinator,
    "bool Coordinator::admitFrame(const TrackingSample& sample,",
  );
  check(
    "MS02",
    "lp-int-write-cycle",
    admit !== null &&
      ordered(admit, [
        "loadProcessIntegrity() == ProcessIntegrity::Compromised",
        "trySnapshot()",
        "publicUpperBody_.map(",
        "writeMotionFrameV2Json(serialized, sample, upperBody)",
        "writeMotionFrameJson(serialized, sample)",
        "loadProcessIntegrity() == ProcessIntegrity::Compromised",
        "in_.out->write(",
        "in_.out->flush()",
      ]) &&
      count(admit, "loadProcessIntegrity()") === 2 &&
      count(coordinator, "trySnapshot()") === 1 &&
      count(coordinator, "writeMotionFrameJson(") === 1 &&
      count(coordinator, "writeMotionFrameV2Json(") === 1 &&
      !/"upperBody|schemaVersion/.test(coordinator),
  );

  // MS03: shutdown C0-C4 with one absolute deadline (never reset); the join
  // is confirmed only by Joined; completion is never consulted.
  const shutdown = functionBody(coordinator, "int Coordinator::shutdown(");
  // E6-D-R1 (F02): T0 is read once, at the first end observation (before
  // any diagnostic), and handed to shutdown(), which never re-reads it.
  const observe = functionBody(
    coordinator,
    "std::int64_t Coordinator::observeEnd(",
  );
  const runBody = run ?? "";
  const loopEnd = runBody.slice(
    runBody.indexOf("for (long long frameIndex = 0;; ++frameIndex) {"),
  );
  check(
    "MS03",
    "shutdown-checkpoints",
    shutdown !== null &&
      observe !== null &&
      ordered(observe, [
        "const std::int64_t t0 = nowNs();",
        "LVK_MR_HIT(Point::EndObserved);",
        "return t0;",
      ]) &&
      count(
        coordinator,
        "int Coordinator::shutdown(EndReason reason, std::int64_t t0)",
      ) === 1 &&
      !/\bt0\s*=[^=]/.test(shutdown) &&
      !shutdown.includes("nowNs() +") &&
      ordered(runBody, [
        "if (!in_.capture->start()) {",
        "const std::int64_t t0 = observeEnd();",
        "Failed to start local camera source",
        "return shutdown(EndReason::CaptureFailure, t0);",
      ]) &&
      count(loopEnd, "t0 = observeEnd();") === 4 &&
      ordered(loopEnd, [
        "if (!in_.capture->next(captured)) {",
        "t0 = observeEnd();",
        "Local camera source stopped before all frames were emitted.",
      ]) &&
      count(runBody, "return shutdown(reason, t0);") === 1 &&
      count(coordinator, "shutdown(EndReason::") === 1 &&
      ordered(shutdown, [
        "const std::int64_t deadline = t0 + multiRegionShutdownBudgetMs()",
        "pose_->requestStop();",
        "nowNs() >= deadline",
        "in_.capture->stop();",
        "nowNs() >= deadline",
        "in_.face->stop();",
        "pose_->timedJoin(",
        "joined = result == PoseLaneJoinResult::Joined;",
        "pose_.reset();",
      ]) &&
      !/\bdeadline\s*=[^=]/.test(
        shutdown.replace(
          "const std::int64_t deadline = t0 + multiRegionShutdownBudgetMs()",
          "",
        ),
      ) &&
      !/completionSignaled|waitForCompletion/.test(coordinator) &&
      /jointBudgetMs\(kWindowsBudget\) == 15000/.test(coordinator) &&
      /jointBudgetMs\(kPosixBudget\) == 17000/.test(coordinator),
  );

  // MS04: fast exit only after exit admission (EE); the hold uses only the
  // existing registry pump; no kill inside the hold.
  const fastExit = functionBody(
    coordinator,
    "[[noreturn]] void fastExitAdmitted() noexcept {",
  );
  const hold = functionBody(coordinator, "void ownershipHold() noexcept {");
  const fastExitCallers = [...coordinator.matchAll(/fastExitAdmitted\(\);/g)]
    .length;
  const notJoined = shutdown?.slice(shutdown.indexOf("if (!joined) {")) ?? "";
  check(
    "MS04",
    "ee-gated-exit",
    fastExit !== null &&
      hold !== null &&
      /TerminateProcess\(GetCurrentProcess\(\), 1\)/.test(fastExit) &&
      /_exit\(1\)/.test(fastExit) &&
      count(coordinator, "_exit(") === 1 &&
      count(coordinator, "TerminateProcess(") === 1 &&
      // Callers: the EE-gated edge and the post-hold edge only.
      fastExitCallers === 2 &&
      ordered(
        functionBody(coordinator, "void fastExitIfEligible() noexcept {") ?? "",
        ["if (tryAdmitContainedExit()) {", "fastExitAdmitted();"],
      ) &&
      ordered(notJoined, [
        "fastExitIfEligible();",
        "ownershipHold();",
        "fastExitAdmitted();",
      ]) &&
      ordered(hold, [
        "HelperProcessCleanupRegistry::instance().pump();",
        "if (tryAdmitContainedExit()) {",
      ]) &&
      !/kill\s*\(|TerminateProcess|_exit|std::exit|abort\s*\(/.test(hold) &&
      ordered(
        functionBody(coordinator, "int Coordinator::exitAfterHoldIfNeeded(") ??
          "",
        ["if (!tryAdmitContainedExit()) {", "ownershipHold();"],
      ),
  );

  // MS05: no new thread, detach, queue, or deadline thread in the
  // coordinator; no environment, file, or network input.
  check(
    "MS05",
    "no-thread-no-io",
    !/std::thread|\.detach\s*\(|_beginthreadex|pthread_create|std::async|std::queue|std::deque|getenv|fopen|ifstream|ofstream|socket\s*\(|connect\s*\(/.test(
      coordinator,
    ),
  );

  // MS06: integrity latch: one P store, inside recordContainmentCompromise,
  // before any witness claim; callers only in the session's two platform
  // classification sites; witness confirmation only from the registry's
  // confirmed poll and the session's confirmed exit/reap.
  const record = functionBody(
    integrity,
    "CompromisedChildWitness* recordContainmentCompromise() noexcept {",
  );
  const pump = functionBody(
    registry,
    "std::size_t HelperProcessCleanupRegistry::pumpLocked(",
  );
  check(
    "MS06",
    "integrity-latch",
    record !== null &&
      ordered(record, [
        "g_processIntegrity.store(ProcessIntegrity::Compromised,",
        "std::memory_order_release",
        "compare_exchange_strong(",
      ]) &&
      count(integrity, "g_processIntegrity.store(") === 1 &&
      count(session, "recordContainmentCompromise()") === 3 &&
      count(session, "recordUnreleasedUnverifiedChild(*handles_);") === 2 &&
      ordered(
        functionBody(session, "void HelperProcessSession::stop() {") ?? "",
        [
          "recordUnreleasedUnverifiedChild(*handles_);",
          "transferChildProcessToRegistry(",
        ],
      ) &&
      ordered(
        functionBody(
          session,
          "void HelperProcessSession::emergencyResolveChildOwnership() noexcept {",
        ) ?? "",
        [
          "recordUnreleasedUnverifiedChild(*handles_);",
          "transferChildProcessToRegistry(",
        ],
      ) &&
      ordered(
        functionBody(
          session,
          "void recordUnreleasedUnverifiedChild(HelperSessionHandles& handles) noexcept {",
        ) ?? "",
        [
          "if (!handles.membershipUnverified || handles.compromiseWitness != nullptr) {",
          "handles.compromiseWitness = recordContainmentCompromise();",
          "attachCompromiseWitness(",
        ],
      ) &&
      count(coordinator, "recordContainmentCompromise(") === 0 &&
      count(worker, "recordContainmentCompromise(") === 0 &&
      count(session, "->confirmRelease()") === 1 &&
      count(registry, "confirmCompromiseWitness()") >= 2 &&
      (pump === null ||
        ordered(pump, ["->poll()", "confirmCompromiseWitness();"])),
  );

  // MS07: classification from exact evidence, independent of diagnostics.
  const classify = functionBody(
    session,
    "HelperLaunchIntegrity classifyLaunchIntegrity(",
  );
  check(
    "MS07",
    "launch-classification",
    classify !== null &&
      !/lastDiagnostic|HelperDiagnosticCategory/.test(classify) &&
      ordered(session, [
        "handles.membershipUnverified = true;",
        "platformForceTerminate(handles, kDefaultChildCleanupDeadlineMs);",
        "if (childOwnershipReleased(outcome)) {",
        "handles.compromiseWitness = recordContainmentCompromise();",
        "attachCompromiseWitness(",
        "transferChildProcessToRegistry(",
      ]) &&
      ordered(session, [
        "if (parentDeathSignal && membershipUnverified) {",
        "handles.compromiseWitness = recordContainmentCompromise();",
        "attachCompromiseWitness(",
        "transferPidToRegistry(",
      ]) &&
      count(session, "return failAfterChild(true);") === 2 &&
      !session.includes("failAfterChild(false)") &&
      /isContainmentCompromise\(session\.launchIntegrity\(\)\)/.test(worker),
  );

  // MS11 (E6-D-R1 F01): affirmative verification only. Windows affirms
  // membership after IsProcessInJob, before READY; POSIX never affirms in
  // platformLaunch, so a clean exec-status EOF leaves the launch unclassified
  // and in flight until READY. A READY failure resolves the release inside
  // start() and classifies from it, P (if any) before the launch leaves
  // flight. The Face backend (direct owner) is stopped before the hold.
  const start =
    functionBody(session, "bool HelperProcessSession::start() {") ?? "";
  const resolveReady = functionBody(
    session,
    "void HelperProcessSession::classifyUnverifiedAfterReadyFailure() noexcept {",
  );
  const faceFailure = runBody.slice(
    runBody.indexOf("if (!faceStarted) {"),
    runBody.indexOf("// 4. Exactly one Pose worker"),
  );
  check(
    "MS11",
    "affirmative-verification",
    resolveReady !== null &&
      count(session, "handles.membershipAffirmed = true;") === 1 &&
      ordered(session, [
        "IsProcessInJob(",
        "handles.membershipAffirmed = true;",
      ]) &&
      ordered(start, [
        "const bool classificationPending = containedLaunch &&",
        "launchResult == LaunchResult::Launched &&",
        "!handles_->membershipAffirmed;",
        "if (!classificationPending) {",
        "classifyLaunchIntegrity(",
        "endContainedLaunch();",
        "nextStdoutLine(",
        "failUnclassifiedReady();",
        "parseHelperReadyLine(",
        "failUnclassifiedReady();",
        "if (classificationPending) {",
        "handles_->membershipAffirmed = true;",
        "launchIntegrity_ = HelperLaunchIntegrity::Verified;",
        "endContainedLaunch();",
        "state_ = HelperSessionState::Ready;",
      ]) &&
      ordered(start, [
        "const auto failUnclassifiedReady = [&]() {",
        "classifyUnverifiedAfterReadyFailure();",
        "endContainedLaunch();",
      ]) &&
      ordered(start, [
        "~ContainedLaunchScope() {",
        "if (pending) {",
        "session->classifyUnverifiedAfterReadyFailure();",
        "endContainedLaunch();",
      ]) &&
      ordered(resolveReady, [
        "handles_->membershipUnverified = true;",
        "resolveChildCleanup();",
        "handles_->compromiseWitness == nullptr",
        "HelperLaunchIntegrity::UnverifiedReleased",
        "HelperChildCleanupDisposition::DeferredRegistryTransfer",
        "HelperLaunchIntegrity::UnverifiedUnresolved",
        "HelperLaunchIntegrity::UnverifiedUnknown",
      ]) &&
      ordered(faceFailure, [
        "if (loadProcessIntegrity() == ProcessIntegrity::Compromised) {",
        "in_.face->stop();",
        "ownershipHold();",
        "return 1;",
      ]),
  );

  // MS12 (E6-D-R2): exceptional startup exit. The initial Face start runs
  // only inside the coordinator's catch; a compromise takes the existing
  // compromise path, and an ordinary exception is rethrown only after exit
  // admission. The Pose worker's catch uses the session's exact
  // classification (never an unconditional OrdinaryFailure).
  const workerRun =
    functionBody(worker, "void PoseLaneWorker::State::run() noexcept {") ?? "";
  check(
    "MS12",
    "exceptional-startup-exit",
    count(runBody, "in_.face->start()") === 1 &&
      ordered(runBody, [
        "try {",
        "faceStarted = in_.face->start();",
        "} catch (...) {",
        "faceStartException = std::current_exception();",
        "LVK_MR_HIT(Point::FaceStartReturned);",
        "if (!faceStarted) {",
        "if (loadProcessIntegrity() == ProcessIntegrity::Compromised) {",
        "in_.face->stop();",
        "ownershipHold();",
        "return 1;",
        "if (faceStartException) {",
        "if (!tryAdmitContainedExit()) {",
        "ownershipHold();",
        "std::rethrow_exception(faceStartException);",
        "return exitAfterHoldIfNeeded(1);",
      ]) &&
      count(runBody, "std::rethrow_exception(") === 1 &&
      ordered(workerRun, [
        "} catch (...) {",
        "session && isContainmentCompromise(session->launchIntegrity())",
        "LaneFailureKind::ContainmentIntegrityFailure",
        "LaneFailureKind::OrdinaryFailure",
      ]) &&
      !/slot_\.fail\(LaneFailureKind::OrdinaryFailure/.test(workerRun),
  );

  // MS08: #589: every generation is constructed from the retained,
  // authorized configuration; the backend never assigns a policy.
  check(
    "MS08",
    "replacement-inherits-policy",
    /session_ = std::make_unique<HelperProcessSession>\(retainedConfig_, sessionGeneration_\);/.test(
      backend,
    ) && !/launchContainment\s*=/.test(backend),
  );

  // MS09: the test seam is compiled only into qualification targets.
  const tracker = executableBlock(cmake, "lvk-tracker-core");
  const smokeBlock = executableBlock(
    cmake,
    "lvk-multi-region-coordinator-smoke",
  );
  check(
    "MS09",
    "test-seam-scope",
    tracker.includes("src/multi_region_coordinator.cpp") &&
      !tracker.includes("TEST_SEAM") &&
      !/target_compile_definitions\(lvk-tracker-core[^)]*TEST_SEAM/.test(
        cmake,
      ) &&
      smokeBlock.includes("src/multi_region_coordinator_smoke.cpp") &&
      cmake.includes(
        "target_compile_definitions(lvk-multi-region-coordinator-smoke PRIVATE LVK_HELPER_LIFECYCLE_TEST_SEAM=1)",
      ) &&
      /foreach\(lvk_child_path_target IN ITEMS[\s\S]*?\blvk-multi-region-coordinator-smoke\b[\s\S]*?\)/.test(
        cmake,
      ) &&
      // Every seam definition in the coordinator is inside the seam guard.
      !/install\(|g_workerCreated/.test(
        coordinatorRaw.replace(
          /#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM[\s\S]*?#endif/g,
          "",
        ),
      ),
  );

  // MS10: CI runs this qualification on Windows and Linux, sanitized on
  // Linux, plus the contained #589 modes.
  check(
    "MS10",
    "ci-wiring",
    workflow.length > 0 &&
      count(workflow, "node tools/check-multi-region-coordinator.mjs") >= 4 &&
      workflow.includes("--oracle-self-test") &&
      workflow.includes("--e6d-contained-replacement inherit") &&
      workflow.includes("--e6d-contained-replacement compromise") &&
      workflow.includes("node tools/check-multi-region-activation.mjs") &&
      // E6-D-R1: every control runs in CI; the sanitizer runtime controls
      // precede the instrumented cases; no job-wide thread-leak suppression.
      Object.keys(MUTATIONS).every((id) =>
        new RegExp(`for mutation in [^\\n]*\\b${id}\\b`).test(workflow),
      ) &&
      /for mutation in MA01 MA02 MA03 MA04 MA05 MA06 MA07;/.test(workflow) &&
      ordered(workflow.slice(workflow.indexOf("  multi-region-coordinator:")), [
        "name: Sanitizer runtime controls (Linux)",
        "WARNING: ThreadSanitizer: data race",
        "WARNING: ThreadSanitizer: thread leak",
        "ERROR: AddressSanitizer: heap-use-after-free",
        "runtime error: signed integer overflow",
        "name: ThreadSanitizer cases (Linux, isolated build directory)",
        "name: ASan/UBSan cases (Linux, isolated build directory)",
      ]) &&
      !workflow.includes("report_thread_leaks=0"),
  );

  return results;
}

function printStatic(results) {
  for (const r of results) {
    console.log(
      `${PREFIX} ${r.id} ${r.name} ${r.ok ? "ok" : "FAILED"}${r.detail ? ` ${r.detail}` : ""}`,
    );
  }
}

// ---------------------------------------------------------------------------
// Event-stream evaluation.
// ---------------------------------------------------------------------------
const PER_FRAME = new Set([
  "IterationBoundary",
  "FaceTrackReturned",
  "PoseOffered",
  "WriteBeforeP1",
  "WriteAfterP1",
  "WriteAfterSnapshot",
  "WriteAfterSerialize",
  "WriteAfterP2",
  "WriteAfterFlush",
]);

function lines(text) {
  return text
    .replaceAll("\r\n", "\n")
    .split("\n")
    .filter((line) => line !== "");
}

function parseEvents(stdout) {
  const all = [];
  let holdSlices = 0;
  for (const line of lines(stdout)) {
    if (!line.startsWith(EVENT_PREFIX)) continue;
    const [name, value] = line.slice(EVENT_PREFIX.length).split(" ");
    if (name === "HoldSlice") {
      holdSlices = Math.max(holdSlices, Number(value));
      continue;
    }
    all.push(name);
  }
  return { events: all.filter((name) => !PER_FRAME.has(name)), holdSlices };
}

// Returns the list of violated expectations (each prefixed by the case
// label, the "intended assertion" of a negative control).
function checkEvents(spec, events, holdSlices, diagCount) {
  const findings = [];
  const label = spec.label;
  let from = 0;
  for (const name of spec.order ?? []) {
    const at = events.indexOf(name, from);
    if (at < 0) {
      findings.push(`${label} (missing or out of order: ${name})`);
      break;
    }
    from = at + 1;
  }
  // Adjacency is judged on the coordinator thread's events only: the Pose
  // worker thread prints PoseCompletionBlocked asynchronously.
  const coordinatorEvents = events.filter(
    (name) => name !== "PoseCompletionBlocked",
  );
  for (const [a, b] of spec.adjacent ?? []) {
    const at = coordinatorEvents.indexOf(a);
    if (at < 0 || coordinatorEvents[at + 1] !== b) {
      findings.push(`${label} (${b} must immediately follow ${a})`);
    }
  }
  for (const name of spec.absent ?? []) {
    if (events.includes(name)) findings.push(`${label} (unexpected ${name})`);
  }
  for (const name of ["StaticDestructor", "AtExit", "Returned"]) {
    if (spec.diag !== undefined && events.includes(name)) {
      findings.push(`${label} (static teardown ran: ${name})`);
    }
  }
  if (spec.diag !== undefined && diagCount !== spec.diag) {
    findings.push(
      `${label} (fixed fast-exit diagnostic lines=${diagCount}, expected ${spec.diag})`,
    );
  }
  if (spec.minHoldSlices !== undefined && holdSlices < spec.minHoldSlices) {
    findings.push(
      `${label} (hold slices ${holdSlices} < ${spec.minHoldSlices})`,
    );
  }
  return findings;
}

function oracleSelfTest() {
  const spec = CASES.find((c) => c.name === "ee-false-c3").expect;
  const good = [
    "FaceStartReturned",
    "PoseStarted",
    "CameraStarted",
    "ShutdownT0",
    "Inject",
    "C0Done",
    "C1",
    "CameraStopReturned",
    "C2",
    "FaceStopReturned",
    "C3",
    "C3NotJoined",
    "HoldEnter",
    "ConfirmWitness",
    "HoldExit",
    "FastExit",
  ];
  const verdicts = [
    ["accepts the contract stream", checkEvents(spec, good, 0, 1).length === 0],
    [
      "rejects a fast exit before release",
      checkEvents(
        spec,
        good.filter(
          (e) =>
            e !== "HoldEnter" && e !== "ConfirmWitness" && e !== "HoldExit",
        ),
        0,
        1,
      ).length > 0,
    ],
    [
      "rejects a normal return",
      checkEvents(spec, [...good, "NormalReturn"], 0, 1).length > 0,
    ],
    [
      "rejects static teardown",
      checkEvents(spec, [...good, "StaticDestructor"], 0, 1).length > 0,
    ],
    ["rejects a missing diagnostic", checkEvents(spec, good, 0, 0).length > 0],
    [
      "rejects a duplicated diagnostic",
      checkEvents(spec, good, 0, 2).length > 0,
    ],
    [
      "rejects a confirmed join",
      checkEvents(
        spec,
        good.map((e) => (e === "C3NotJoined" ? "C3Joined" : e)),
        0,
        1,
      ).length > 0,
    ],
  ];
  const deadline = CASES.find((c) => c.name === "deadline-c1").expect;
  verdicts.push(
    [
      "deadline: accepts",
      checkEvents(deadline, ["ShutdownT0", "C0Done", "C1", "FastExit"], 0, 1)
        .length === 0,
    ],
    [
      "deadline: rejects continuing past C1",
      checkEvents(
        deadline,
        ["ShutdownT0", "C0Done", "C1", "CameraStopReturned", "C2", "FastExit"],
        0,
        1,
      ).length > 0,
    ],
  );
  const hold = CASES.find((c) => c.name === "hold-forever").expect;
  verdicts.push(
    [
      "hold: accepts",
      checkEvents(
        hold,
        ["Inject", "ShutdownT0", "C3", "HoldEnter"],
        80,
        undefined,
      ).length === 0,
    ],
    [
      "hold: rejects an exit",
      checkEvents(
        hold,
        ["Inject", "ShutdownT0", "C3", "HoldEnter", "HoldExit", "NormalReturn"],
        80,
        undefined,
      ).length > 0,
    ],
    [
      "hold: rejects a short hold",
      checkEvents(
        hold,
        ["Inject", "ShutdownT0", "C3", "HoldEnter"],
        3,
        undefined,
      ).length > 0,
    ],
  );
  // Every mutation anchor names a real assertion label or structural check.
  const smoke = readFileSync(join(repoRoot, FILES.smoke), "utf8");
  for (const [id, mutation] of Object.entries(MUTATIONS)) {
    if (mutation.static) continue;
    const covered = mutation.runtime.every((name) =>
      CASES.some((c) => c.name === name),
    );
    verdicts.push([`${id}: runtime cases exist`, covered]);
  }
  // E6-D-R1: the TSan thread-leak exemption names exactly the fast-exit
  // cases (no pass or hold case, no unknown name, none missing).
  const fastExitNames = CASES.filter((c) => c.kind === "fast-exit").map(
    (c) => c.name,
  );
  verdicts.push([
    "TSan thread-leak exemption == the enumerated fast-exit cases",
    fastExitNames.length === TSAN_THREAD_LEAK_EXEMPT_FAST_EXIT_CASES.size &&
      fastExitNames.every((name) =>
        TSAN_THREAD_LEAK_EXEMPT_FAST_EXIT_CASES.has(name),
      ),
  ]);
  verdicts.push([
    "smoke prints every event the specs name",
    CASES.filter((c) => c.expect)
      .flatMap((c) => [...(c.expect.order ?? []), ...(c.expect.absent ?? [])])
      .every((name) =>
        [
          "Inject",
          "ConfirmWitness",
          "StderrFull",
          "PoseCompletionBlocked",
          "Returned",
          "StaticDestructor",
          "AtExit",
        ].includes(name)
          ? smoke.includes(`[mr-event] ${name}`)
          : smoke.includes(`case seam::Point::${name}: return "${name}";`),
      ),
  ]);
  let failed = 0;
  for (const [name, ok] of verdicts) {
    console.log(`${PREFIX} oracle ${ok ? "ok" : "FAILED"} ${name}`);
    if (!ok) failed += 1;
  }
  if (failed > 0) fail(`oracle self-test failed (${failed})`);
  console.log(`${PREFIX} OK oracle-self-test verdicts=${verdicts.length}`);
}

// ---------------------------------------------------------------------------
// Runtime.
// ---------------------------------------------------------------------------
function runSmoke(smoke, helper, name, watchdogMs, env = process.env) {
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
      env,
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

async function evaluate(smoke, helper, kase) {
  const started = Date.now();
  const watchdogMs =
    kase.kind === "hold"
      ? SANITIZED
        ? SANITIZED_HOLD_WATCHDOG_MS
        : HOLD_WATCHDOG_MS
      : SANITIZED
        ? SANITIZED_WATCHDOG_MS
        : WATCHDOG_MS;
  // The fast exit deliberately ends the process with the Pose thread still
  // owned and unjoined (Phase C-R2 OD-12: no join, no teardown after an
  // admitted exit); ThreadSanitizer's _exit interceptor would report that
  // contract as a thread leak. See TSAN_THREAD_LEAK_EXEMPT_FAST_EXIT_CASES:
  // only the enumerated cases, only thread-leak reports (all of them within
  // that case's process), and only in that case's child environment.
  const env =
    SANITIZED && TSAN_THREAD_LEAK_EXEMPT_FAST_EXIT_CASES.has(kase.name)
      ? {
          ...process.env,
          TSAN_OPTIONS: [process.env.TSAN_OPTIONS, "report_thread_leaks=0"]
            .filter(Boolean)
            .join(":"),
        }
      : process.env;
  const result = await runSmoke(smoke, helper, kase.name, watchdogMs, env);
  const elapsedMs = Date.now() - started;
  const stderrLines = lines(result.stderr);
  const findings = stderrLines
    .filter((line) => line.startsWith(FAIL_PREFIX))
    .map((line) => line.slice(FAIL_PREFIX.length));
  for (const line of stderrLines) {
    if (
      /^(WARNING|ERROR|SUMMARY): (ThreadSanitizer|AddressSanitizer|LeakSanitizer|UndefinedBehaviorSanitizer)/.test(
        line,
      ) ||
      /: runtime error: /.test(line)
    ) {
      findings.push(`sanitizer: ${line.slice(0, 200)}`);
    }
  }
  if (result.error) findings.push("the smoke could not be started");
  if (result.code === EXIT_NOT_APPLICABLE) {
    return {
      findings,
      normal: true,
      summary: "",
      notApplicable: true,
      elapsedMs,
    };
  }
  const { events, holdSlices } = parseEvents(result.stdout);
  const diagCount = stderrLines.filter(
    (line) => line === FAST_EXIT_LINE,
  ).length;
  let normal = !result.error;
  let summary = "";
  if (kase.kind === "hold") {
    normal = normal && result.timedOut;
    if (!result.timedOut) {
      findings.push(
        `${kase.expect.label} (the process exited: code ${result.code})`,
      );
    }
    findings.push(...checkEvents(kase.expect, events, holdSlices, undefined));
    summary = `alive-at-ms=${watchdogMs} hold-slices>=${holdSlices}`;
  } else if (result.timedOut) {
    normal = false;
    findings.push(`watchdog expired after ${watchdogMs} ms`);
  } else if (kase.kind === "fast-exit") {
    if (result.code !== 1) {
      findings.push(
        `${kase.expect.label} (exit code ${result.code}, expected 1)`,
      );
    }
    findings.push(...checkEvents(kase.expect, events, holdSlices, diagCount));
    summary = `events=${events.length} diag=${diagCount}`;
  } else {
    if (result.code !== 0 && result.code !== 1) {
      normal = false;
      findings.push(
        `abnormal exit (${result.code === null ? `signal ${result.signal}` : `code ${result.code}`})`,
      );
    }
    const summaryLine = lines(result.stdout).find((line) =>
      line.startsWith(`${REPORT_PREFIX}case=${kase.name} `),
    );
    if (result.code === 0) {
      const match = summaryLine?.match(/ ok checks=(\d+)(.*)$/);
      if (!match) findings.push("no passing summary line");
      else if (Number(match[1]) < kase.minChecks) {
        findings.push(
          `only ${match[1]} assertions ran (minimum ${kase.minChecks})`,
        );
      } else summary = `checks=${match[1]}${match[2]}`;
    } else if (normal && findings.length === 0) {
      findings.push("failed exit without a failed assertion");
    }
  }
  if (SANITIZED && !normal && !result.timedOut) {
    findings.push(
      ...stderrLines
        .filter((line) => !line.startsWith(FAIL_PREFIX))
        .slice(0, 80)
        .map((line) => `stderr: ${line.slice(0, 240)}`),
    );
  }
  return { findings, normal, summary, notApplicable: false, elapsedMs };
}

function findCase(name) {
  return CASES.find((c) => c.name === name);
}

function printMatrix(outcomes) {
  console.log(`${PREFIX} requirement-to-test matrix (host=${HOST}):`);
  for (const [id, text] of Object.entries(REQUIRED)) {
    const cases = CASES.filter((c) => c.covers.includes(id));
    const states = cases.map(
      (c) => `${c.name}:${outcomes.get(c.name) ?? "not-run"}`,
    );
    const levels = [...new Set(cases.map((c) => c.level))].join("+");
    console.log(
      `${PREFIX}   ${id} [${levels || "external"}] ${states.join(" ") || "(see note)"} -- ${text}`,
    );
  }
}

async function runPositive(smoke, helper, only, repeat) {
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
      );
      if (findings.length > 0) {
        fail(
          `${kase.name} (${kase.covers.join(",")})`,
          findings.slice(0, SANITIZED ? 100 : 12),
        );
      }
      if (notApplicable) {
        console.log(`${PREFIX} ${kase.name} not-run (host=${HOST})`);
        outcomes.set(kase.name, "not-applicable");
        notRun += 1;
        break;
      }
      console.log(
        `${PREFIX} ${kase.name} ok [${kase.level}/${kase.kind}] (${kase.covers.join(",")}) ${summary} wall-ms=${elapsedMs}`,
      );
      outcomes.set(kase.name, "pass");
      passed += 1;
    }
  }
  if (!only) printMatrix(outcomes);
  return { passed, notRun };
}

async function runDetection(smoke, helper, id) {
  const mutation = MUTATIONS[id];
  if (!mutation) fail(`unknown mutation ${id}`);
  if (!mutation.runtime)
    fail(`mutation ${id} is detected structurally; use --static --root`);
  if (mutation.hosts && !mutation.hosts.includes(HOST)) {
    console.log(
      `${PREFIX} NOT RUN mutation=${id} host=${HOST} (applicable on ${mutation.hosts.join(",")} only; never counted as detected)`,
    );
    return;
  }
  let detectedIn = 0;
  let applicableCount = 0;
  for (const name of mutation.runtime) {
    const kase = findCase(name);
    const { findings, normal, notApplicable } = await evaluate(
      smoke,
      helper,
      kase,
    );
    if (notApplicable) {
      console.log(`${PREFIX} ${id} ${name} not-run (host=${HOST})`);
      continue;
    }
    applicableCount += 1;
    if (!normal && kase.kind !== "hold") {
      fail(`${id} ${name}: inconclusive (${findings[0] ?? "abnormal"})`);
    }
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
      for (const line of findings.slice(0, 5))
        console.log(`${PREFIX}   ${line}`);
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
      `${id} ${mutation.static ? `static=${mutation.static}` : `runtime=${mutation.runtime.join(",")}`}${mutation.hosts ? ` hosts=${mutation.hosts.join(",")}` : ""} (${mutation.property})`,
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
    "usage: <coordinator-smoke> <synthetic-helper> [--only cases] [--repeat n] [--sanitized] [--expect-detected <MRxx>]",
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
  await runDetection(smoke, helper, flags[detectIndex + 1]);
} else {
  const { passed, notRun } = await runPositive(smoke, helper, only, repeat);
  console.log(
    `${PREFIX} OK passed=${passed} not-run=${notRun} host=${HOST}${SANITIZED ? " sanitized" : ""}`,
  );
}
