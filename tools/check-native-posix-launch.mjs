#!/usr/bin/env node
// v0.16.0 Phase E / E0b (Phase C R5/R6; OD-11 bounded part, OD-13): POSIX
// launch hardening and Linux child-contract qualification.
//
// Usage:
//   node tools/check-native-posix-launch.mjs --static [--root <tree>] [--expect-detected <MBxx>]
//   node tools/check-native-posix-launch.mjs <posix-launch-smoke> <synthetic-helper> [--sanitized] [--tracker <lvk-tracker-core>] [--cases a,b] [--accepted-residual OD-E0b-R2-C-01]
//   node tools/check-native-posix-launch.mjs <posix-launch-smoke> <synthetic-helper> --expect-detected <MBxx>
//   node tools/check-native-posix-launch.mjs --apply-mutation <MBxx> <isolated-tree-root>
//   node tools/check-native-posix-launch.mjs --g-l1 <libc-source-root> <prctl-disassembly.txt>
//   node tools/check-native-posix-launch.mjs --g-l1-self-test
//   node tools/check-native-posix-launch.mjs --g-l1-caller <elf> <ld-debug-bindings-log> <loaded-libc> <production|instrumented|sanitized>
//   node tools/check-native-posix-launch.mjs --compare-baseline <baseline-tracker> <baseline-helper> <candidate-tracker> <candidate-helper>
//   node tools/check-native-posix-launch.mjs --compare-self-test
//   node tools/check-native-posix-launch.mjs --immediate-binding <cmake-build-dir> [--expect-detected MB22]
//   node tools/check-native-posix-launch.mjs --immediate-binding-self-test
//   node tools/check-native-posix-launch.mjs --accepted-residual-self-test
//
// --static runs the structural checks (S01-S20) on this checkout or on
// --root. Each runtime case of lvk-helper-posix-launch-smoke runs in its own
// fresh process and process group under a finite watchdog; a case passes
// only with exit 0, its "result=ok" line, no failed assertion, no sanitizer
// report, and no live process left in its group. --tracker adds the T-F03-6
// CLI exclusion run. --expect-detected inverts the check for a mutated tree:
// the mutation's intended assertion must fail (a watchdog expiry is
// inconclusive, never a detection). --apply-mutation edits an isolated copy
// (never this checkout) with exact single-occurrence replacements. --g-l1
// resolves the x86_64 prctl definition in the libc source tree (explicit
// wrapper or syscalls.list template) and checks it with the disassembly.
//
// E0b-R2: a smoke line "[posix-launch] unresolved=..." is an outcome the
// existing ownership architecture does not resolve. It is never a pass.
// Without --accepted-residual any such line fails the run. With
// --accepted-residual OD-E0b-R2-C-01 (the adopted owner decision) the lines
// must be exactly the four accepted outcomes of ownership-resolution, each
// with its exact recorded observations; an unexpected, missing, duplicate,
// or different outcome fails the run. Accepted outcomes are reported in
// their own ACCEPTED-RESIDUAL-RISK category, a case that produced them is
// not counted as passed, and the run never ends OK. Ordinary failures (exit,
// signal, assertion, sanitizer, survivor, watchdog) stay blocking.
// --immediate-binding verifies OD-E0b-R2-04 on a Unix Makefiles build tree:
// every configured child-path executable (each executable compiling
// helper_process_session.cpp) is linked with -Wl,-z,now in its actual link
// command (CMakeFiles/<target>.dir/link.txt), no other target is, and each
// built child-path ELF has BIND_NOW, FLAGS_1 NOW, GNU_RELRO, and every GOT
// section inside GNU_RELRO. It does not establish G-L1 by itself.
//
// Output holds fixed tokens and counts only: no pid, descriptor number,
// path, numeric errno value, or raw helper output (a blocked fixture names
// its errno symbolically, e.g. EPERM). Runtime cases other than
// containment-policy are POSIX-only and are reported as skipped elsewhere.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const PREFIX = "[posix-launch-check]";
const SURVIVOR_SETTLE_MS = 3000;
const OUTPUT_LIMIT = 1 << 20;

const ASAN_OPTIONS = [
  "halt_on_error=1",
  "abort_on_error=0",
  "detect_leaks=1",
  "detect_stack_use_after_return=1",
  "check_initialization_order=1",
  "strict_init_order=1",
  "detect_odr_violation=2",
  "allocator_may_return_null=0",
].join(":");
const UBSAN_OPTIONS = ["halt_on_error=1", "print_stacktrace=1"].join(":");

// [case, covers, watchdog ms, platforms]
const CASES = [
  ["containment-policy", "A11 A16", 60000, "all"],
  ["deadline-boundary", "T-R2-03-5 F05 R2-deadline", 30000, "all"],
  ["plan", "T-F03-3 A01", 30000, "posix"],
  ["concurrent-fd-inheritance", "T-F03-1 A02 A10", 240000, "posix"],
  ["concurrent-exit-isolation", "T-F03-2 F04", 180000, "posix"],
  ["allocator-contention", "T-F03-3", 300000, "posix"],
  ["concurrent-failure-isolation", "T-F03-5 A09 A13", 180000, "posix"],
  ["launch-serialization", "A07 A08", 60000, "posix"],
  ["descriptor-failure", "A03", 60000, "posix"],
  ["low-descriptors", "A03 A04 A05", 60000, "posix"],
  ["termination-outcomes", "T-R2-03-7", 120000, "posix"],
  ["launch-disposition", "F01 A13", 90000, "posix"],
  ["ownership-resolution", "R2-O01..O08 A13", 120000, "posix"],
  ["notification-delivery", "F02", 90000, "posix"],
  ["containment-setup-failure", "T-R2-03-1 A12", 60000, "linux"],
  ["containment-parent-mismatch", "T-R2-03-2 A12", 60000, "linux"],
  ["containment-thread-lifetime", "T-R2-03-3 A11", 60000, "linux"],
  ["containment-credentials", "T-R2-03-4 F03 F07", 120000, "linux"],
  ["containment-parent-exit", "T-R2-03-5 F05", 120000, "linux"],
];

// OD-E0b-R2-C-01 (adopted): bounded residual-risk acceptance. The owner
// accepts exactly these four reproduced outcomes, each only under its
// recorded condition: the prepared claim node was invalidated after a
// successful preparation (an internal invariant breach, reproduced only by
// the MissingClaimNode test seam) AND the existing bounded cleanup did not
// conclusively terminate or reap the directly owned child. Every key and
// value of the smoke's line must match.
const ACCEPTED_RESIDUAL_DECISION = "OD-E0b-R2-C-01";
const ACCEPTED_RESIDUAL_CASE = "ownership-resolution";
const ACCEPTED_RESIDUAL_REASON =
  "missing-claim-node-and-failed-bounded-termination";
const ACCEPTED_RESIDUAL_OUTCOMES = {
  "r2-o03-terminate-failed": {
    reason: ACCEPTED_RESIDUAL_REASON,
    disposition: "unknown",
    "pid-recorded": "yes",
    "reservation-released": "yes",
    "later-resolution-performed-work": "no",
    "child-after-second-resolution": "running",
    "durable-owner": "none",
    fixture: "fixture-reaped",
  },
  "r2-o03-reap-timeout": {
    reason: ACCEPTED_RESIDUAL_REASON,
    disposition: "unknown",
    "pid-recorded": "yes",
    "reservation-released": "yes",
    "later-resolution-performed-work": "no",
    "child-after-second-resolution": "killed-sigkill",
    "durable-owner": "none",
    fixture: "fixture-reaped",
  },
  "r2-o04-emergency-permanent": {
    reason: ACCEPTED_RESIDUAL_REASON,
    disposition: "unknown",
    "reservation-released": "yes",
    "later-resolution-performed-work": "no",
    "child-after-resolution": "running",
    "durable-owner": "none",
    fixture: "fixture-reaped",
  },
  "r2-o08-destructor": {
    reason: ACCEPTED_RESIDUAL_REASON,
    "child-after-destruction": "running",
    "reservation-released": "yes",
    "durable-owner": "none",
    fixture: "fixture-reaped",
    "guarantee-scope": "confirmed-release-or-durable-commit-except-this-case",
  },
};

// entries: [{ caseName, line }] with line = "unresolved=<id> key=value ...".
// Returns the matched ids and every problem (fixed tokens only).
function matchAcceptedResidual(entries) {
  const problems = [];
  const seen = new Set();
  for (const { caseName, line } of entries) {
    if (caseName !== ACCEPTED_RESIDUAL_CASE) {
      problems.push(`unexpected-case ${caseName}`);
      continue;
    }
    const fields = new Map();
    let malformed = false;
    for (const token of line.split(" ")) {
      const eq = token.indexOf("=");
      if (eq <= 0 || fields.has(token.slice(0, eq))) {
        malformed = true;
        break;
      }
      fields.set(token.slice(0, eq), token.slice(eq + 1));
    }
    const id = fields.get("unresolved");
    if (malformed || !id) {
      problems.push("malformed-outcome-line");
      continue;
    }
    const expected = Object.hasOwn(ACCEPTED_RESIDUAL_OUTCOMES, id)
      ? ACCEPTED_RESIDUAL_OUTCOMES[id]
      : null;
    if (!expected) {
      problems.push(`unexpected-outcome ${id}`);
      continue;
    }
    if (seen.has(id)) {
      problems.push(`duplicate-outcome ${id}`);
      continue;
    }
    seen.add(id);
    fields.delete("unresolved");
    for (const [key, value] of Object.entries(expected)) {
      if (!fields.has(key)) {
        problems.push(`missing-observation ${id} ${key}`);
      } else if (fields.get(key) !== value) {
        problems.push(`mismatched-observation ${id} ${key}`);
      }
    }
    for (const key of fields.keys()) {
      if (!Object.hasOwn(expected, key)) {
        problems.push(`unexpected-observation ${id} ${key}`);
      }
    }
  }
  for (const id of Object.keys(ACCEPTED_RESIDUAL_OUTCOMES)) {
    if (!seen.has(id)) problems.push(`missing-outcome ${id}`);
  }
  return { ok: problems.length === 0, problems, matched: [...seen] };
}

function acceptedResidualLine(id) {
  return [
    `unresolved=${id}`,
    ...Object.entries(ACCEPTED_RESIDUAL_OUTCOMES[id]).map(
      ([key, value]) => `${key}=${value}`,
    ),
  ].join(" ");
}

function runAcceptedResidualSelfTest() {
  const ids = Object.keys(ACCEPTED_RESIDUAL_OUTCOMES);
  const exact = ids.map((id) => ({
    caseName: ACCEPTED_RESIDUAL_CASE,
    line: acceptedResidualLine(id),
  }));
  const edit = (id, from, to) =>
    exact.map((entry) =>
      entry.line.startsWith(`unresolved=${id} `)
        ? { ...entry, line: entry.line.replace(from, () => to) }
        : entry,
    );
  const vectors = [
    ["exact-four", exact, true],
    ["exact-four-reordered", [...exact].reverse(), true],
    ["missing-one", exact.slice(0, 3), false],
    ["none", [], false],
    [
      "unexpected-id",
      [
        ...exact,
        {
          caseName: ACCEPTED_RESIDUAL_CASE,
          line: "unresolved=r2-o09-other reason=x",
        },
      ],
      false,
    ],
    ["duplicate", [...exact, exact[0]], false],
    [
      "other-case",
      exact.map((entry, i) =>
        i === 0 ? { ...entry, caseName: "launch-disposition" } : entry,
      ),
      false,
    ],
    [
      "release-claimed",
      edit(
        "r2-o03-terminate-failed",
        "disposition=unknown",
        "disposition=confirmed-release",
      ),
      false,
    ],
    [
      "transfer-claimed",
      edit(
        "r2-o04-emergency-permanent",
        "durable-owner=none",
        "durable-owner=registry",
      ),
      false,
    ],
    [
      "fixture-failed",
      edit(
        "r2-o08-destructor",
        "fixture=fixture-reaped",
        "fixture=fixture-failed",
      ),
      false,
    ],
    [
      "other-reason",
      edit(
        "r2-o03-reap-timeout",
        ACCEPTED_RESIDUAL_REASON,
        "claim-unavailable",
      ),
      false,
    ],
    [
      "missing-key",
      edit("r2-o03-reap-timeout", " durable-owner=none", ""),
      false,
    ],
    [
      "extra-key",
      edit(
        "r2-o08-destructor",
        "durable-owner=none",
        "durable-owner=none extra=yes",
      ),
      false,
    ],
    [
      "malformed",
      edit("r2-o04-emergency-permanent", "disposition=unknown", "disposition"),
      false,
    ],
  ];
  let passed = 0;
  for (const [name, entries, expected] of vectors) {
    if (matchAcceptedResidual(entries).ok !== expected) {
      fail(`accepted-residual self-test ${name}`);
    }
    passed += 1;
  }
  // Ordinary failures stay blocking whatever residual lines a case printed.
  const clean = {
    timedOut: false,
    code: 0,
    signal: null,
    survivors: 0,
  };
  const analysis = { result: "ok", assertions: [], sanitizer: [] };
  const gates = [
    ["clean", clean, analysis, true],
    [
      "failed-assertion",
      clean,
      { ...analysis, result: "failed", assertions: ["FAILED: x"] },
      false,
    ],
    ["nonzero-exit", { ...clean, code: 1 }, analysis, false],
    ["signal", { ...clean, signal: "SIGSEGV" }, analysis, false],
    ["watchdog", { ...clean, timedOut: true }, analysis, false],
    ["survivor", { ...clean, survivors: 1 }, analysis, false],
    ["sanitizer", clean, { ...analysis, sanitizer: ["asan:report"] }, false],
  ];
  for (const [name, result, caseAnalysis, expected] of gates) {
    if (caseSucceeded(result, caseAnalysis) !== expected) {
      fail(`accepted-residual self-test gate ${name}`);
    }
    passed += 1;
  }
  console.log(
    `${PREFIX} OK accepted-residual self-test vectors=${passed} decision=${ACCEPTED_RESIDUAL_DECISION} outcomes=${ids.length}`,
  );
}

const SRC = "native/tracker-core/src";
const FILES = {
  session: `${SRC}/helper_process_session.cpp`,
  header: `${SRC}/helper_process_session.h`,
  registry: `${SRC}/helper_process_cleanup_registry.cpp`,
  main: `${SRC}/main.cpp`,
  synthetic: `${SRC}/synthetic_helper_main.cpp`,
  smoke: `${SRC}/helper_posix_launch_smoke.cpp`,
  cmake: "native/tracker-core/CMakeLists.txt",
  helpers: "native/tracker-core/helpers",
};

// ---------------------------------------------------------------------------
// Mutations (isolated copies only). Each targets one E0b property, belongs to
// one of the seven violation categories of the original E0b instruction, and
// names the assertion intended to detect it (`intended`, matched against the
// smoke's FAILED lines) or the structural check (`static`). A detection by
// any other assertion does not count. MB ids are implementation-defined.
// ---------------------------------------------------------------------------
const SESSION = FILES.session;
const MUTATIONS = {
  // Pre-fork argument preparation: the argv terminator is dropped.
  MB01: {
    category: "pre-fork argument preparation",
    intended: /argv\[argc\] is the null terminator/,
    property: "pre-fork argument preparation",
    runtime: ["plan"],
    edits: [
      {
        file: SESSION,
        find: "      argvOut.push_back(const_cast<char*>(argument.c_str()));\n    }\n    argvOut.push_back(nullptr);\n",
        replace:
          "      argvOut.push_back(const_cast<char*>(argument.c_str()));\n    }\n",
      },
    ],
  },
  // Async-signal-safe child path: an allocation in the child.
  MB02: {
    category: "checked required child setup",
    intended: null,
    property: "no allocation in the child path",
    static: "S04",
    edits: [
      {
        file: SESSION,
        find: "  // 4. Exec. On success",
        replace:
          "  char* scratch = new char[1];\n  delete[] scratch;\n  // 4. Exec. On success",
      },
    ],
  },
  // Close-on-exec descriptor ownership: pipe2 without O_CLOEXEC.
  MB03: {
    category: "close-on-exec descriptor ownership",
    intended: /a02: every session pipe end is close-on-exec at creation/,
    property: "close-on-exec descriptor ownership",
    runtime: ["concurrent-fd-inheritance"],
    edits: [
      {
        file: SESSION,
        find: "  if (pipe2(fds, O_CLOEXEC) != 0) {\n",
        replace: "  if (pipe2(fds, 0) != 0) {\n",
      },
    ],
  },
  // Launch serialization scope: the mutex is held across the exec wait.
  MB04: {
    category: "launch serialization scope",
    intended: /a07: no exec-status wait ran inside the critical section/,
    property: "launch mutex released before the exec-status wait",
    runtime: ["launch-serialization"],
    edits: [
      {
        file: SESSION,
        find: "    closeFdOnce(framePipe[0]);\n  }\n  critical.release();\n",
        replace: "    closeFdOnce(framePipe[0]);\n  }\n",
      },
      {
        file: SESSION,
        find: "      execErrPipe[0], &childErrno, sizeof(childErrno), config.launchTimeoutMs);\n  closeFdOnce(execErrPipe[0]);\n",
        replace:
          "      execErrPipe[0], &childErrno, sizeof(childErrno), config.launchTimeoutMs);\n  closeFdOnce(execErrPipe[0]);\n  critical.release();\n",
      },
    ],
  },
  // Launch serialization scope: the mutex is never taken.
  MB05: {
    category: "launch serialization scope",
    intended: /every fork ran inside the launch critical section/,
    property: "launch serialization",
    runtime: ["concurrent-fd-inheritance"],
    edits: [
      {
        file: SESSION,
        find: "  PosixLaunchCriticalSection critical;\n  if (!critical.acquire()) {\n",
        replace: "  PosixLaunchCriticalSection critical;\n  if (false) {\n",
      },
    ],
  },
  // Checked required child setup: a failed prctl is ignored.
  MB06: {
    category: "checked required child setup",
    intended: /t-r2-03-1: classified as ChildReportedFailure/,
    property: "checked PR_SET_PDEATHSIG",
    runtime: ["containment-setup-failure"],
    edits: [
      {
        file: SESSION,
        find: "    if (armed != 0) {\n      reportChildLaunchFailure(plan, armError);\n",
        replace:
          "    if (false) {\n      reportChildLaunchFailure(plan, armError);\n",
      },
    ],
  },
  // Parent identity validation: the getppid() recheck is skipped.
  MB07: {
    category: "parent identity validation",
    intended: /t-r2-03-2: classified as ChildReportedFailure/,
    property: "parent identity recheck",
    runtime: ["containment-parent-mismatch"],
    edits: [
      {
        file: SESSION,
        find: "    if (parent != plan.parentPid) {\n",
        replace: "    if (false) {\n",
      },
    ],
  },
  // Containment policy gating: a containment request is silently dropped.
  MB08: {
    category: "containment policy gating",
    intended: /t-r2-03-3 contained: the worker's exit SIGKILLs the helper/,
    property: "containment request honored (never downgraded)",
    runtime: ["containment-thread-lifetime"],
    edits: [
      {
        file: SESSION,
        find: "  plan.parentDeathSignal = parentDeathSignal;\n",
        replace: "  plan.parentDeathSignal = false;\n",
      },
    ],
  },
  // Containment policy gating: the default policy arms containment.
  MB09: {
    category: "containment policy gating",
    intended: /a11: a default session never arms containment/,
    property: "default policy never contained",
    runtime: ["containment-policy"],
    edits: [
      {
        file: SESSION,
        find: "  plan.parentDeathSignal = parentDeathSignal;\n",
        replace: "  plan.parentDeathSignal = true;\n",
      },
    ],
  },
  // Failure ownership preservation: an unresolved failed child is dropped.
  MB10: {
    category: "failure ownership preservation",
    intended:
      /t-r2-03-1 transfer: the unresolved child is committed to the registry/,
    property: "post-fork failure ownership transfer",
    runtime: ["containment-setup-failure"],
    edits: [
      {
        file: SESSION,
        find: "    if (transferPidToRegistry(\n            fallback, deadChild, terminationConfirmedDelivered(outcome))) {\n",
        replace:
          "    if (true) {\n      return LaunchResult::FailedChildReleased;\n    }\n    if (transferPidToRegistry(\n            fallback, deadChild, terminationConfirmedDelivered(outcome))) {\n",
      },
    ],
  },
  // Credential rejection: the pre-fork executable check is skipped.
  MB11: {
    category: "containment policy gating",
    intended: /set-user-ID executable is rejected before fork/,
    property: "pre-fork credential rejection",
    runtime: ["containment-credentials"],
    edits: [
      {
        file: SESSION,
        find: "  if (parentDeathSignal &&\n      !executableEligibleForParentDeathSignal(config.executablePath.c_str())) {\n",
        replace: "  if (false) {\n",
      },
    ],
  },
  // Low-descriptor alias handling: pipe ends are no longer relocated.
  MB12: {
    category: "close-on-exec descriptor ownership",
    intended: /low pipe descriptors were relocated/,
    property: "low-descriptor relocation",
    runtime: ["low-descriptors"],
    edits: [
      {
        file: SESSION,
        find: "    if (fd < kMinLaunchPipeFd && !relocateAboveChildDescriptors(fd)) {\n",
        replace: "    if (false && !relocateAboveChildDescriptors(fd)) {\n",
      },
    ],
  },
  // E0b-R1 F01: the transfer's result is ignored again (always "committed").
  MB13: {
    category: "failure ownership preservation",
    intended: /f01 unconfirmed: Unknown, never DeferredRegistryTransfer/,
    property: "unconfirmed transfer reported as committed",
    runtime: ["launch-disposition"],
    edits: [
      {
        file: SESSION,
        find: "    if (transferPidToRegistry(\n            fallback, deadChild, terminationConfirmedDelivered(outcome))) {\n#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM\n      g_launchFailuresTransferred.fetch_add(1);\n#endif\n      return LaunchResult::FailedOwnershipTransferred;\n    }\n",
        replace:
          "    transferPidToRegistry(\n        fallback, deadChild, terminationConfirmedDelivered(outcome));\n    if (true) {\n      return LaunchResult::FailedOwnershipTransferred;\n    }\n",
      },
    ],
  },
  // E0b-R1 F01: start() no longer records the launch-failure disposition.
  MB14: {
    category: "failure ownership preservation",
    intended: /f01 released: ConfirmedRelease, stable/,
    property: "launch-failure disposition recorded",
    runtime: ["launch-disposition"],
    edits: [
      {
        file: SESSION,
        find: "    childCleanupDisposition_ = launchFailureDisposition(launchResult);\n",
        replace: "",
      },
    ],
  },
  // E0b-R1 F02: an interrupted notification write is not retried.
  MB15: {
    category: "checked required child setup",
    intended:
      /f02 interrupted-then-complete: the complete notification is classified ChildReportedFailure/,
    property: "EINTR retry of the child failure notification",
    runtime: ["notification-delivery"],
    edits: [
      {
        file: SESSION,
        find: "    if (result < 0 && errno == EINTR) {\n      continue;\n    }\n    return false;\n",
        replace: "    return false;\n",
      },
    ],
  },
  // E0b-R1 F02: a short notification write is treated as complete.
  MB16: {
    category: "checked required child setup",
    intended:
      /f02 short-then-complete: the complete notification is classified ChildReportedFailure/,
    property: "short-write completion of the child failure notification",
    runtime: ["notification-delivery"],
    edits: [
      {
        file: SESSION,
        find: "      written += static_cast<size_t>(result);\n",
        replace: "      written = sizeof(error);\n",
      },
    ],
  },
  // E0b-R1 F03: the native executable-form check is bypassed.
  MB17: {
    category: "containment policy gating",
    intended: /f03: a #! script is rejected before fork/,
    property: "native ELF executable-form boundary",
    runtime: ["containment-credentials"],
    edits: [
      {
        file: SESSION,
        find: "               isNativeElfExecutableHeader(header, headerBytes);\n",
        replace:
          "               (isNativeElfExecutableHeader(header, headerBytes) || true);\n",
      },
    ],
  },
  // E0b-R1 F07: an unexpected inspection error is classified as absent.
  MB18: {
    category: "containment policy gating",
    intended:
      /f07: an unexpected error \(EIO\) is classified Error and rejected/,
    property: "capability inspection classification",
    runtime: ["containment-credentials"],
    edits: [
      {
        file: SESSION,
        find: "  return CapabilityInspection::Error;\n}\n",
        replace: "  return CapabilityInspection::Absent;\n}\n",
      },
    ],
  },
  // E0b-R2 (F05): the deadline decision compares a truncated whole-millisecond
  // difference instead of time points.
  MB19: {
    category: "deadline qualification",
    intended: /deadline-boundary: a completion after the deadline is rejected/,
    property: "time-point deadline decision (no truncation)",
    runtime: ["deadline-boundary"],
    edits: [
      {
        file: FILES.smoke,
        find: "  return completedAt.has_value() && *completedAt <= deadline;\n",
        replace:
          "  return completedAt.has_value() &&\n         std::chrono::duration_cast<std::chrono::milliseconds>(\n             *completedAt - deadline).count() <= 0;\n",
      },
    ],
  },
  // E0b-R2: a failed transfer marks the retained child as no longer launched,
  // so ownership is reported complete without any reap.
  MB20: {
    category: "failure ownership preservation",
    intended:
      /r2-o01 (missing|intact)-node: ConfirmedRelease after the retained child was reaped/,
    property: "premature ownership completion after a failed transfer",
    runtime: ["ownership-resolution"],
    edits: [
      {
        file: SESSION,
        find: "      handles.childFallback = std::move(fallback);\n      handles.launched = true;\n",
        replace:
          "      handles.childFallback = std::move(fallback);\n      handles.launched = false;\n",
      },
    ],
  },
  // E0b-R2: the retained child's prepared fallback (reservation and claim
  // node) is released at the end of the failed launch.
  MB21: {
    category: "failure ownership preservation",
    intended:
      /r2-o07 (missing|intact)-node: while retained, the session holds the child's reservation/,
    property: "release of resources required by retained ownership",
    runtime: ["ownership-resolution"],
    edits: [
      {
        file: SESSION,
        find: "      handles.pid = deadChild;\n      handles.childFallback = std::move(fallback);\n",
        replace: "      handles.pid = deadChild;\n",
      },
    ],
  },
  // E0b-R2 (OD-E0b-R2-04): the explicit immediate-binding option becomes
  // lazy binding. Structural (S19); the CI ELF control builds it.
  MB22: {
    category: "immediate binding",
    intended: null,
    property: "explicit immediate binding of the child-path executables",
    static: "S19",
    edits: [
      {
        file: FILES.cmake,
        find: 'PRIVATE "LINKER:-z,now")',
        replace: 'PRIVATE "LINKER:-z,lazy")',
      },
    ],
  },
};

function fail(message, details = []) {
  console.error(`${PREFIX} FAILED: ${message}`);
  for (const line of details) {
    console.error(`${PREFIX}   ${line}`);
  }
  process.exit(1);
}

function applyMutation(id, rootArgument) {
  const mutation = MUTATIONS[id];
  if (!mutation) {
    fail(`unknown mutation ${id}`);
  }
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
      contents.set(file, readFileSync(file, "utf8"));
    }
    const text = contents.get(file);
    const eol = text.includes("\r\n") ? "\r\n" : "\n";
    const find = edit.find.replaceAll("\n", eol);
    const occurrences = text.split(find).length - 1;
    if (occurrences !== 1) {
      fail(
        `mutation ${id}: anchor in ${edit.file} occurs ${occurrences} times, expected 1`,
      );
    }
    contents.set(file, text.replace(find, edit.replace.replaceAll("\n", eol)));
  }
  for (const [file, text] of contents) {
    writeFileSync(file, text);
  }
  console.log(
    `${PREFIX} applied mutation ${id} (${mutation.edits.length} edit(s); ${mutation.property}) to the isolated tree`,
  );
}

// ---------------------------------------------------------------------------
// Structural checks.
// ---------------------------------------------------------------------------

// Removes // and /* */ comments, keeping string and character literals (and
// line structure) intact.
function stripCppComments(text) {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    const next = text[i + 1];
    if (c === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i += 1;
      continue;
    }
    if (c === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
        if (text[i] === "\n") out += "\n";
        i += 1;
      }
      i += 2;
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
      i += 1;
      continue;
    }
    out += c;
    i += 1;
  }
  return out;
}

// Returns the brace-delimited body following `start` (exclusive of the
// braces), skipping braces in string and character literals.
function bodyAfter(text, start) {
  const open = text.indexOf("{", start);
  if (start < 0 || open < 0) return null;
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

function count(text, needle) {
  return text.split(needle).length - 1;
}

function ordered(text, needles) {
  let from = 0;
  for (const needle of needles) {
    const at = text.indexOf(needle, from);
    if (at < 0) return false;
    from = at + needle.length;
  }
  return true;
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

function runStatic(root) {
  const read = (file) => {
    const full = join(root, file);
    if (!existsSync(full)) fail(`static: ${file} is missing`);
    return readFileSync(full, "utf8").replaceAll("\r\n", "\n");
  };
  const sessionRaw = read(FILES.session);
  const session = stripCppComments(sessionRaw);
  const header = stripCppComments(read(FILES.header));
  const registry = read(FILES.registry);
  const main = stripCppComments(read(FILES.main));
  const synthetic = stripCppComments(read(FILES.synthetic));
  const cmake = read(FILES.cmake);
  const results = [];
  const check = (id, label, ok, detail = "") =>
    results.push({ id, label, ok: Boolean(ok), detail });

  // Function bodies.
  const createPipe = bodyAfter(
    session,
    session.indexOf("bool createLaunchPipe(int (&fds)[2]"),
  );
  const relocate = bodyAfter(
    session,
    session.indexOf("bool relocateAboveChildDescriptors(int& fd)"),
  );
  const prepareArgv = bodyAfter(
    session,
    session.indexOf("bool preparePosixLaunchArgv("),
  );
  const eligible = bodyAfter(
    session,
    session.indexOf(
      "bool executableEligibleForParentDeathSignal(const char* path)",
    ),
  );
  const firstLaunch = session.indexOf("LaunchResult platformLaunch(");
  const secondLaunch = session.indexOf(
    "LaunchResult platformLaunch(",
    firstLaunch + 1,
  );
  const windowsLaunch = bodyAfter(session, firstLaunch) ?? "";
  const posixLaunch = bodyAfter(session, secondLaunch) ?? "";
  const regionBegin = sessionRaw.indexOf("// LVK-E0B-CHILD-PATH-BEGIN");
  const regionEnd = sessionRaw.indexOf("// LVK-E0B-CHILD-PATH-END");
  const region =
    regionBegin >= 0 && regionEnd > regionBegin
      ? stripCppComments(sessionRaw.slice(regionBegin, regionEnd))
      : "";
  const childSignature =
    "[[noreturn]] void runPosixLaunchChild(const PosixLaunchPlan& plan) noexcept";
  const child = bodyAfter(region, region.indexOf(childSignature)) ?? "";

  // S01 (A02): atomic close-on-exec creation on Linux, no silent fallback;
  // checked fallback elsewhere.
  {
    const linuxStart = createPipe?.indexOf("#if defined(__linux__)") ?? -1;
    const elseAt = createPipe?.indexOf("#else", linuxStart) ?? -1;
    const endAt = createPipe?.indexOf("#endif", elseAt) ?? -1;
    const linuxBranch =
      linuxStart >= 0 && elseAt > linuxStart
        ? createPipe.slice(linuxStart, elseAt)
        : "";
    const otherBranch =
      elseAt >= 0 && endAt > elseAt ? createPipe.slice(elseAt, endAt) : "";
    const barePipeCalls = (session.match(/(?<![\w.])pipe\s*\(/g) ?? []).length;
    check(
      "S01",
      "atomic-cloexec",
      linuxBranch.includes("pipe2(fds, O_CLOEXEC) != 0") &&
        !/(?<![\w.])pipe\s*\(/.test(linuxBranch) &&
        count(session, "pipe2(") === 1 &&
        otherBranch.includes("setCloexecChecked(fds[0])") &&
        otherBranch.includes("setCloexecChecked(fds[1])") &&
        barePipeCalls === 1 &&
        /^#if !defined\(__linux__\)\s*\nbool setCloexecChecked\(int fd\)/m.test(
          session,
        ),
      `bare-pipe-calls=${barePipeCalls}`,
    );
  }

  // S02 (A04/A05): every pipe end is relocated above the child's fixed
  // descriptors with F_DUPFD_CLOEXEC.
  check(
    "S02",
    "low-descriptor-relocation",
    /constexpr int kMinLaunchPipeFd = kFrameTransportChildFd \+ 1;/.test(
      session,
    ) &&
      /constexpr int kFrameTransportChildFd = 3;/.test(session) &&
      (createPipe ?? "").includes(
        "if (fd < kMinLaunchPipeFd && !relocateAboveChildDescriptors(fd)) {",
      ) &&
      (relocate ?? "").includes(
        "fcntl(fd, F_DUPFD_CLOEXEC, kMinLaunchPipeFd)",
      ) &&
      session.includes(
        '#if defined(__linux__) && !defined(F_DUPFD_CLOEXEC)\n#error "E0b requires F_DUPFD_CLOEXEC',
      ),
  );

  // S03 (T-F03-3): the child path is one bounded region whose functions are
  // all noexcept, and the child receives only const PosixLaunchPlan&.
  {
    const headers = [
      ...region.matchAll(
        /^(?:\[\[noreturn\]\]\s+)?(?:bool|void|int)\s+(\w+)\(([^)]*)\)\s*(noexcept)?\s*\{/gm,
      ),
    ];
    const allNoexcept =
      headers.length > 0 && headers.every((match) => match[3] === "noexcept");
    check(
      "S03",
      "child-path-signature",
      count(sessionRaw, "// LVK-E0B-CHILD-PATH-BEGIN") === 1 &&
        count(sessionRaw, "// LVK-E0B-CHILD-PATH-END") === 1 &&
        region.includes(childSignature) &&
        count(session, "runPosixLaunchChild(") === 2 &&
        posixLaunch.includes("runPosixLaunchChild(plan);") &&
        allNoexcept &&
        headers.map((match) => match[1]).join(",") ===
          "deliverChildLaunchFailure,reportChildLaunchFailure,dup2Checked,runPosixLaunchChild",
      `functions=${headers.length}`,
    );
  }

  // S04 (A06): the child path calls only allow-listed async-signal-safe
  // functions (plus Linux prctl, gate G-L1) and allocates nothing.
  {
    const allowed = new Set([
      "write",
      "_exit",
      "dup2",
      "fcntl",
      "prctl",
      "getppid",
      "execv",
      "poll",
      "deliverChildLaunchFailure",
      "reportChildLaunchFailure",
      "dup2Checked",
      "runPosixLaunchChild",
      "if",
      "for",
      "while",
      "defined",
      "sizeof",
    ]);
    const called = [...region.matchAll(/\b([A-Za-z_][\w:]*)\s*\(/g)].map(
      (match) => match[1],
    );
    const disallowed = [
      ...new Set(called.filter((name) => !allowed.has(name))),
    ];
    const forbidden = [
      /\bnew\b/,
      /\bdelete\b/,
      /\bmalloc\b|\bcalloc\b|\brealloc\b|\bfree\b/,
      /std::/,
      /\bthrow\b|\btry\b|\bcatch\b/,
      /\block\b|\bmutex\b|\block_guard\b|\bunique_lock\b/,
      /\bcerr\b|\bcout\b|\bprintf\b|\bfprintf\b|\bsyslog\b/,
      /\bstring\b|\bvector\b/,
      /(?<![_\w])exit\s*\(/,
    ].filter((pattern) => pattern.test(region));
    check(
      "S04",
      "child-path-calls",
      region.length > 0 && disallowed.length === 0 && forbidden.length === 0,
      `disallowed-calls=${disallowed.length} forbidden-tokens=${forbidden.length}`,
    );
  }

  // S05 (C-R2 §5.1): checked prctl -> getppid recheck -> dup2 -> execv, with
  // prctl reachable only under the plan's containment flag.
  {
    const guardAt = child.indexOf("if (plan.parentDeathSignal) {");
    const guarded = guardAt >= 0 ? (bodyAfter(child, guardAt) ?? "") : "";
    check(
      "S05",
      "child-order",
      ordered(child, [
        "#if defined(__linux__)",
        "if (plan.parentDeathSignal) {",
        "prctl(PR_SET_PDEATHSIG, static_cast<unsigned long>(SIGKILL)",
        "if (armed != 0) {",
        "reportChildLaunchFailure(plan, armError);",
        "pid_t parent = getppid();",
        "if (parent != plan.parentPid) {",
        "reportChildLaunchFailure(plan, ESRCH);",
        "#endif",
        "dup2Checked(plan.stdinFd, STDIN_FILENO)",
        "dup2Checked(plan.stdoutFd, STDOUT_FILENO)",
        "dup2Checked(plan.stderrFd, STDERR_FILENO)",
        "dup2Checked(plan.frameFd, kFrameTransportChildFd)",
        "execv(plan.argv[0], plan.argv);",
        "reportChildLaunchFailure(plan, errno);",
      ]) &&
        count(region, "prctl(") === 1 &&
        count(region, "getppid(") === 1 &&
        guarded.includes("prctl(PR_SET_PDEATHSIG") &&
        guarded.includes("getppid()") &&
        count(session, "prctl(") === 1,
    );
  }

  // S06 (A07/A08): the launch critical section covers pipe creation, fork,
  // and the parent's closing of child-side ends only; it is released before
  // the exec-status wait and any failure cleanup, and no registry or claim
  // operation runs inside it.
  {
    const acquireAt = posixLaunch.indexOf("critical.acquire()");
    const releaseAt = posixLaunch.indexOf("critical.release();");
    const inside =
      acquireAt >= 0 && releaseAt > acquireAt
        ? posixLaunch.slice(acquireAt, releaseAt)
        : "";
    const insideForbidden = [
      "registry",
      "reserveChildFallback",
      "prepareClaim",
      "transferPidToRegistry",
      "killAndReapBounded",
      "readExactBounded",
      "waitpid",
      "failAfterChild",
      "executableEligibleForParentDeathSignal",
      "preparePosixLaunchArgv",
    ].filter((name) => inside.includes(name));
    check(
      "S06",
      "launch-critical-section",
      count(posixLaunch, "critical.acquire()") === 1 &&
        count(posixLaunch, "critical.release();") === 1 &&
        ordered(posixLaunch, [
          "reserveChildFallback(",
          "prepareClaim()",
          "preparePosixLaunchArgv(",
          "executableEligibleForParentDeathSignal(",
          "PosixLaunchCriticalSection critical;",
          "critical.acquire()",
          "createLaunchPipe(stdinPipe, LaunchPipe::Stdin)",
          "createLaunchPipe(execErrPipe, LaunchPipe::ExecStatus)",
          "createLaunchPipe(framePipe, LaunchPipe::Frame)",
          "plan.parentPid = getpid();",
          "fork()",
          "closeFdOnce(stdinPipe[0]);",
          "closeFdOnce(execErrPipe[1]);",
          "closeFdOnce(framePipe[0]);",
          "critical.release();",
          "readExactBounded(",
          "const auto failAfterChild",
        ]) &&
        insideForbidden.length === 0,
      `forbidden-inside=${insideForbidden.length}`,
    );
  }

  // S07: exactly one process-wide POSIX launch mutex and critical section;
  // the Windows launch takes no launch mutex.
  check(
    "S07",
    "single-posix-launch-mutex",
    count(session, "std::mutex g_posixLaunchMutex;") === 1 &&
      count(session, "g_posixLaunchMutex") === 2 &&
      session.includes(
        "std::unique_lock<std::mutex> lock_{g_posixLaunchMutex, std::defer_lock};",
      ) &&
      count(session, "PosixLaunchCriticalSection critical;") === 1 &&
      session.indexOf("std::mutex g_posixLaunchMutex;") >
        session.indexOf("#include <sys/wait.h>") &&
      windowsLaunch.length > 0 &&
      !/PosixLaunchCriticalSection|g_posixLaunchMutex|std::mutex|lock_guard|unique_lock|scoped_lock/.test(
        windowsLaunch,
      ),
  );

  // S08 (T-F03-3): the complete argv is prepared before the critical section
  // and fork; the plan only points into it.
  check(
    "S08",
    "pre-fork-launch-plan",
    ordered(prepareArgv ?? "", [
      "argvOut.reserve(arguments.size() + 2);",
      "argvOut.push_back(const_cast<char*>(executablePath.c_str()));",
      "argvOut.push_back(const_cast<char*>(argument.c_str()));",
      "argvOut.push_back(nullptr);",
    ]) &&
      /bool preparePosixLaunchArgv\(\s*const std::string& executablePath,\s*const std::vector<std::string>& arguments,\s*std::vector<char\*>& argvOut\) noexcept/.test(
        session,
      ) &&
      ordered(posixLaunch, [
        "preparePosixLaunchArgv(config.executablePath, arguments, argv)",
        "critical.acquire()",
        "plan.argv = argv.data();",
        "fork()",
      ]) &&
      /struct PosixLaunchPlan \{\s*char\* const\* argv = nullptr;/.test(
        session,
      ),
  );

  // S09 (C-R2 §5.2, E0b-R1 F03/F07): before fork and outside the critical
  // section, the contained launch inspects one descriptor of a regular file,
  // accepts only a native ELF executable without S_ISUID/S_ISGID, and
  // classifies the security.capability inspection; Present and Error are
  // ineligible.
  const classifier =
    bodyAfter(
      session,
      session.indexOf(
        "CapabilityInspection classifyCapabilityInspection(ssize_t result, int error)",
      ),
    ) ?? "";
  const elfHeader =
    bodyAfter(session, session.indexOf("bool isNativeElfExecutableHeader(")) ??
    "";
  check(
    "S09",
    "pre-fork-executable-eligibility",
    ordered(eligible ?? "", [
      "if (stat(path, &named) != 0 || !S_ISREG(named.st_mode)) {",
      "return false;",
      "open(path, O_RDONLY | O_CLOEXEC | O_NONBLOCK | O_NOCTTY)",
      "fstat(fd, &info) == 0 && S_ISREG(info.st_mode)",
      "info.st_dev == named.st_dev && info.st_ino == named.st_ino",
      "(info.st_mode & (S_ISUID | S_ISGID)) == 0",
      "isNativeElfExecutableHeader(header, headerBytes)",
      'fgetxattr(fd, "security.capability", nullptr, 0)',
      "classifyCapabilityInspection(capabilityBytes, capabilityError)",
      "eligible = inspection == CapabilityInspection::Absent ||\n               inspection == CapabilityInspection::Unsupported;",
      "close(fd);",
      "return eligible;",
    ]) &&
      ordered(classifier, [
        "if (result >= 0) {",
        "return CapabilityInspection::Present;",
        "if (error == ENODATA) {",
        "return CapabilityInspection::Absent;",
        "if (error == ENOTSUP || error == EOPNOTSUPP) {",
        "return CapabilityInspection::Unsupported;",
        "return CapabilityInspection::Error;",
      ]) &&
      ordered(elfHeader, [
        "if (length < sizeof(elf)) {",
        "elf.e_ident[EI_MAG0] == ELFMAG0",
        "elf.e_ident[EI_CLASS] == ELFCLASS64",
        "elf.e_ident[EI_DATA] == ELFDATA2LSB",
        "(elf.e_type == ET_EXEC || elf.e_type == ET_DYN)",
        "elf.e_machine == kNativeElfMachine;",
        "#else",
        "return false;",
      ]) &&
      !/(?<![\w.])getxattr\s*\(/.test(session) &&
      ordered(posixLaunch, [
        "const bool parentDeathSignal = launchRequestsParentDeathSignal(config);",
        "if (parentDeathSignal &&\n      !executableEligibleForParentDeathSignal(config.executablePath.c_str())) {",
        "return LaunchResult::FailedBeforeChild;",
        "#else",
        "if (parentDeathSignal) {",
        "return LaunchResult::FailedBeforeChild;",
        "critical.acquire()",
      ]),
  );

  // S10 (A16): closed policy, default None; start() rejects unsupported and
  // unavailable values before any launch.
  {
    const enumBody =
      bodyAfter(header, header.indexOf("enum class HelperLaunchContainment")) ??
      "";
    const startAt = session.indexOf("bool HelperProcessSession::start()");
    const start = startAt >= 0 ? (bodyAfter(session, startAt) ?? "") : "";
    const available =
      bodyAfter(
        session,
        session.indexOf("bool isAvailableHelperLaunchContainment("),
      ) ?? "";
    check(
      "S10",
      "closed-containment-policy",
      // E0c-W extended the closed set with WindowsJobObject (Windows only;
      // never available here) without changing the Linux entries.
      enumBody.replace(/\s+/g, "") ===
        "None,LinuxParentDeathSignal,WindowsJobObject," &&
        header.includes(
          "HelperLaunchContainment launchContainment = HelperLaunchContainment::None;",
        ) &&
        ordered(start, [
          "isSupportedHelperLaunchContainment(config_.launchContainment)",
          "HelperDiagnosticCategory::MalformedMessage",
          "isAvailableHelperLaunchContainment(config_.launchContainment)",
          "HelperDiagnosticCategory::LaunchFailure",
          "platformLaunch(",
        ]) &&
        ordered(available, [
          "case HelperLaunchContainment::None:",
          "return true;",
          "case HelperLaunchContainment::LinuxParentDeathSignal:",
          "#if defined(__linux__)",
          "return true;",
          "#else",
          "return false;",
          "#endif",
          "case HelperLaunchContainment::WindowsJobObject:",
          "#if defined(_WIN32)",
          "#else",
          "return false;",
          "#endif",
        ]),
    );
  }

  // S11 (A17): containment stays dormant. Only the session implementation,
  // the qualification smoke, and this checker refer to it; nothing reads an
  // environment variable or CLI flag for it.
  {
    const allowedRefs = new Set([
      FILES.session,
      FILES.header,
      `${SRC}/helper_posix_launch_smoke.cpp`,
      // E0c-W: the Windows Job Object qualification smoke.
      `${SRC}/helper_windows_job_smoke.cpp`,
      // E6-QW-B2-R1: the external Job ownership qualification smoke (test
      // owner; reuses the E0c-W smoke by inclusion).
      `${SRC}/helper_windows_external_job_smoke.cpp`,
      // E0d: the dormant containment-mode selection component and its
      // qualification smoke (exact files; lvk-tracker-core compiles neither).
      `${SRC}/containment_setup.h`,
      `${SRC}/containment_setup.cpp`,
      `${SRC}/helper_containment_setup_smoke.cpp`,
      // E5: the dormant Pose lane worker and its qualification smoke (exact
      // files; compiled only into lvk-pose-lane-worker-smoke).
      `${SRC}/pose_lane_worker.h`,
      `${SRC}/pose_lane_worker.cpp`,
      `${SRC}/pose_lane_worker_smoke.cpp`,
      // E6-D: the dormant coordinator, the integrity latch, their
      // qualification smokes, the #589 contained-replacement mode, the
      // test-only backend accessors, and main.cpp's activation gate. AL-0
      // reachability (the empty compiled qualified-platform set, the gate
      // before any helper or camera) is proven by
      // tools/check-multi-region-activation.mjs; main.cpp is constrained
      // below to the gate shape only.
      `${SRC}/containment_integrity.h`,
      `${SRC}/containment_integrity.cpp`,
      `${SRC}/multi_region_coordinator.h`,
      `${SRC}/multi_region_coordinator.cpp`,
      `${SRC}/multi_region_coordinator_smoke.cpp`,
      `${SRC}/tracking_backend.h`,
      `${SRC}/tracking_backend_result_timeout_recovery_smoke.cpp`,
      // E6-QW-B4: the multi-region startup gate (compiled into
      // lvk-tracker-core; reached only for a qualified host, never at AL-0)
      // and its Windows-only qualification target.
      `${SRC}/contained_tracker_admission.h`,
      `${SRC}/contained_tracker_admission.cpp`,
      `${SRC}/contained_admission_smoke.cpp`,
      FILES.main,
    ]);
    const roots = [
      "native/tracker-core/src",
      "native/tracker-core/helpers",
      "apps",
      "packages",
    ];
    const offenders = [];
    for (const dir of roots) {
      for (const file of listFiles(join(root, dir), (f) =>
        /\.(c|cc|cpp|h|hpp|py|ts|tsx|js|mjs|cjs)$/.test(f),
      )) {
        const rel = relative(root, file).replaceAll("\\", "/");
        if (allowedRefs.has(rel)) continue;
        const text = readFileSync(file, "utf8");
        if (
          /LinuxParentDeathSignal|HelperLaunchContainment|launchContainment|containment_setup|ContainmentDecision|ContainmentStartupRequest|establishContainmentDecision/.test(
            text,
          )
        ) {
          offenders.push(rel);
        }
      }
    }
    // E0d: the production tracker target compiles the selection source only
    // together with the E6-D coordinator (its sole production consumer).
    const trackerTarget = (() => {
      const at = cmake.indexOf("add_executable(lvk-tracker-core");
      const end = at >= 0 ? cmake.indexOf(")", at) : -1;
      return at >= 0 && end > at ? cmake.slice(at, end) : "";
    })();
    // E6-D: main.cpp names no concrete policy, never builds qualification
    // evidence, and establishes a decision exactly once, from the compiled
    // set only (multiRegionQualificationForHost()).
    const mainCode = main.replace(/\/\/[^\n]*/g, "");
    const mainGateOnly =
      !/pdeathsig|PDEATHSIG|LinuxParentDeathSignal|WindowsJobObject|HelperLaunchContainment|launchContainment|ContainmentQualification\s*[{(a-zA-Z]/.test(
        mainCode,
      ) &&
      // E6-QW-B4: main.cpp establishes through the admitted startup gate
      // only (contained_tracker_admission.h; pinned by
      // tools/check-multi-region-activation.mjs MA-S03/MA-S12).
      (mainCode.match(/establishContainmentDecision\s*\(/g) ?? []).length ===
        0 &&
      (mainCode.match(/establishAdmittedMultiRegionDecision\s*\(/g) ?? [])
        .length === 1 &&
      /establishAdmittedMultiRegionDecision\(\s*lvk::tracker::multiRegionQualificationForHost\(\),\s*arguments\)/.test(
        mainCode,
      );
    check(
      "S11",
      "containment-dormant",
      offenders.length === 0 &&
        trackerTarget.length > 0 &&
        (!trackerTarget.includes("containment_setup") ||
          trackerTarget.includes("src/multi_region_coordinator.cpp")) &&
        !/getenv\s*\(/.test(session) &&
        mainGateOnly,
      `offending-files=${offenders.length} main-gate-only=${mainGateOnly ? "yes" : "no"}`,
    );
  }

  // S12 (T-R2-03-6): LVK helper sources spawn no process and change no
  // credential. ctypes is used only by the native FNV loader (noted).
  {
    const helperFiles = listFiles(join(root, FILES.helpers), (f) =>
      /\.py$/.test(f),
    ).filter((f) => !/[\\/]test_[^\\/]*\.py$/.test(f));
    const python = [
      /^\s*(import|from)\s+subprocess\b/m,
      /\bsubprocess\./,
      /^\s*(import|from)\s+multiprocessing\b/m,
      /^\s*(import|from)\s+pty\b/m,
      /ProcessPoolExecutor/,
      /\bos\.(fork|forkpty|system|popen|spawn\w*|exec\w*|posix_spawn\w*|set(e|re|res)?[ug]id|setgroups|initgroups)\b/,
      /^\s*from\s+os\s+import\s+[^\n]*\b(fork|forkpty|system|popen|spawn\w*|exec\w*|posix_spawn\w*|set(e|re|res)?[ug]id|setgroups)\b/m,
      /\bpty\.spawn\b/,
    ];
    let pythonHits = 0;
    let ctypesFiles = 0;
    for (const file of helperFiles) {
      const text = readFileSync(file, "utf8");
      pythonHits += python.filter((pattern) => pattern.test(text)).length;
      if (/\bctypes\b/.test(text)) ctypesFiles += 1;
    }
    const nativeSpawn =
      /(?<![\w.])(fork|vfork|execv|execve|execvp|execl|execlp|execle|system|popen|posix_spawn|posix_spawnp|setuid|setgid|seteuid|setegid|setreuid|setregid|setresuid|setresgid|setgroups)\s*\(|CreateProcess/;
    check(
      "S12",
      "helper-no-spawn-no-credential-change",
      helperFiles.length > 0 &&
        pythonHits === 0 &&
        !nativeSpawn.test(synthetic),
      `python-files=${helperFiles.length} python-hits=${pythonHits} ctypes-files=${ctypesFiles} synthetic-native-hits=${nativeSpawn.test(synthetic) ? 1 : 0}`,
    );
  }

  // S13 (A14): the E0a mutation anchors and lifetime structure are intact.
  check(
    "S13",
    "e0a-anchors",
    count(
      registry,
      "  [[maybe_unused]] auto& pidClaimState = pid_claim_state::state();\n  LVK_PID_CLAIM_WITNESS(noteRegistryInitializedState(pidClaimState));\n",
    ) === 1 &&
      count(
        registry,
        "  static HelperProcessCleanupRegistry registry;\n  return registry;\n",
      ) === 1 &&
      count(
        sessionRaw,
        "using pid_claim_state::ownedPidMutex;\nusing pid_claim_state::ownedPidSet;\n",
      ) === 1,
  );

  // S14 (T-F03-6): --helper-runtime-smoke is rejected with every
  // helper-session backend at parse time, and its mode returns before any
  // camera, backend, or session is created.
  {
    const mainBody = bodyAfter(main, main.indexOf("int main(int argc")) ?? "";
    const backends = [
      ...new Set(
        [...main.matchAll(/trackingBackendName == "([a-z-]+)"/g)].map(
          (match) => match[1],
        ),
      ),
    ].sort();
    check(
      "S14",
      "runtime-smoke-exclusion",
      main.includes(
        'options.trackingBackendName == "synthetic-helper";\n  const bool syntheticFrameHelperBackend =\n      options.trackingBackendName == "synthetic-frame-helper";\n  const bool helperBackendRequiringExecutable =\n      syntheticHelperBackend || syntheticFrameHelperBackend;',
      ) &&
        ordered(main, [
          "if (helperBackendRequiringExecutable &&\n      !options.helperRuntimeSmokePath.empty()) {",
          '"--helper-runtime-smoke cannot be combined with "',
          "return false;",
          "if (mediaPipeHelperRouteBackend && !options.helperRuntimeSmokePath.empty()) {",
          '"--helper-runtime-smoke cannot be combined with "',
          "return false;",
        ]) &&
        ordered(mainBody, [
          "if (!options.helperRuntimeSmokePath.empty()) {",
          "return lvk::tracker::runHelperRuntimeSmoke(",
          "createCameraSource(options.camera)",
          "std::unique_ptr<lvk::tracker::TrackingBackend> trackingBackend;",
        ]) &&
        backends.join(",") ===
          "mediapipe-face-landmarker,synthetic-frame-helper,synthetic-helper",
      `helper-session-backends=${backends.length}`,
    );
  }

  // S15: unconfirmed termination outcomes stay distinct (T-R2-03-7): only a
  // delivered kill is recorded as delivered, and a durable entry retries an
  // undelivered kill.
  check(
    "S15",
    "termination-outcome-semantics",
    session.includes(
      "inline bool terminationConfirmedDelivered(ChildCleanupOutcome outcome) {\n  return outcome == ChildCleanupOutcome::StillRunning;\n}",
    ) &&
      ordered(posixLaunch, [
        "const auto failAfterChild",
        "killAndReapBounded(deadChild, kDefaultChildCleanupDeadlineMs);",
        "if (childOwnershipReleased(outcome)) {",
        "return LaunchResult::FailedChildReleased;",
        "if (transferPidToRegistry(\n            fallback, deadChild, terminationConfirmedDelivered(outcome))) {",
        "return LaunchResult::FailedOwnershipTransferred;",
        "if (deadChild >= 0) {",
        "handles.pid = deadChild;",
        "handles.childFallback = std::move(fallback);",
        "handles.launched = true;",
        "return LaunchResult::FailedOwnershipUnconfirmed;",
      ]) &&
      ordered(session, [
        "if (!killDelivered_) {",
        "if (kill(pid_, SIGKILL) == 0) {",
        "killDelivered_ = true;",
        "return reapAndReleaseLocked();",
      ]),
  );

  // S16: every existing timeout is unchanged.
  check(
    "S16",
    "timeouts-unchanged",
    [
      "int readyTimeoutMs = 2000;",
      "int resultTimeoutMs = 2000;",
      "int stopTimeoutMs = 1000;",
      "int frameTimeoutMs = 2000;",
      "int frameCancelTimeoutMs = 2000;",
      "int launchTimeoutMs = 2000;",
    ].every((needle) => count(header, needle) === 1) &&
      count(session, "constexpr int kDefaultChildCleanupDeadlineMs = 2000;") ===
        1,
  );

  // S17 (E0b-R1 F01): every transfer result is used, and a launch failure
  // records its disposition: ConfirmedRelease only for a confirmed reap,
  // DeferredRegistryTransfer only for a confirmed commit, Unknown otherwise,
  // NotApplicable only without a child.
  {
    const mapping =
      bodyAfter(
        session,
        session.indexOf(
          "inline HelperChildCleanupDisposition launchFailureDisposition(",
        ),
      ) ?? "";
    const startAt = session.indexOf("bool HelperProcessSession::start()");
    const start = startAt >= 0 ? (bodyAfter(session, startAt) ?? "") : "";
    check(
      "S17",
      "launch-failure-disposition",
      ordered(mapping, [
        "case LaunchResult::FailedChildReleased:",
        "return HelperChildCleanupDisposition::ConfirmedRelease;",
        "case LaunchResult::FailedOwnershipTransferred:",
        "return HelperChildCleanupDisposition::DeferredRegistryTransfer;",
        "case LaunchResult::FailedOwnershipUnconfirmed:",
        "return HelperChildCleanupDisposition::Unknown;",
        "case LaunchResult::Launched:",
        "case LaunchResult::FailedBeforeChild:",
        "return HelperChildCleanupDisposition::NotApplicable;",
      ]) &&
        ordered(start, [
          "platformLaunch(*handles_, config_, arguments, generation_);",
          "if (launchFailed(launchResult)) {",
          "childCleanupDisposition_ = launchFailureDisposition(launchResult);",
          "HelperDiagnosticCategory::LaunchFailure",
        ]) &&
        !/^\s*transferPidToRegistry\(/m.test(session) &&
        !/^\s*transferChildProcessToRegistry\(/m.test(session),
    );
  }

  // S18 (E0b-R1 F02): the child's failure notification is checked and
  // bounded, its outcome is reflected in the exit status, and the parent's
  // zero-byte EOF is not called success.
  {
    const deliver =
      bodyAfter(
        region,
        region.indexOf(
          "bool deliverChildLaunchFailure(const PosixLaunchPlan& plan, int error) noexcept",
        ),
      ) ?? "";
    const reportFn =
      bodyAfter(
        region,
        region.indexOf("[[noreturn]] void reportChildLaunchFailure("),
      ) ?? "";
    check(
      "S18",
      "checked-child-notification",
      region.includes("constexpr int kChildReportWriteAttempts = 8;") &&
        region.includes("constexpr int kChildReportDeliveredExit = 127;") &&
        region.includes("constexpr int kChildReportUndeliveredExit = 126;") &&
        ordered(deliver, [
          "for (int attempt = 0;",
          "attempt < kChildReportWriteAttempts && written < sizeof(error);",
          "result = write(plan.execStatusFd, bytes + written, length);",
          "if (result > 0) {",
          "written += static_cast<size_t>(result);",
          "continue;",
          "if (result < 0 && errno == EINTR) {",
          "continue;",
          "return false;",
          "return written == sizeof(error);",
        ]) &&
        ordered(reportFn, [
          "const bool delivered = deliverChildLaunchFailure(plan, error);",
          "_exit(delivered ? kChildReportDeliveredExit : kChildReportUndeliveredExit);",
        ]) &&
        count(region, "write(") === 1 &&
        count(region, "_exit(") === 1 &&
        posixLaunch.includes(
          "enum class ExecOutcome { NoFailureReported, ChildReportedFailure, Ambiguous };",
        ) &&
        !posixLaunch.includes("ExecOutcome::Success"),
    );
  }

  // S19 (E0b-R2, OD-E0b-R2-04): explicit immediate binding, target-scoped.
  // The Linux-only list equals the set of executables that compile
  // helper_process_session.cpp, every entry is guarded by if(TARGET), the
  // option is the only "-z" link option in the file, and no global linker
  // flag or link option exists.
  {
    const scope = immediateBindingScope(cmake);
    check(
      "S19",
      "immediate-binding-scope",
      scope.block &&
        scope.childPath.length > 0 &&
        JSON.stringify(scope.listed) === JSON.stringify(scope.childPath) &&
        scope.zOptions === 1 &&
        !scope.globalFlags,
      `targets=${scope.listed.length} child-path=${scope.childPath.length}`,
    );
  }

  // S20 (E0b-R2): the claim-node invariant behind NoPreparedNode. The
  // fallback entry is created and its claim node prepared strictly before
  // fork(), a failed preparation fails the launch before any child, the node
  // is assigned only by prepareClaim() and the duplicate-claim recovery, the
  // one production activateClaim() call is the registry transfer, and the
  // only other entry replacement is the MissingClaimNode test seam.
  {
    const prepStart = session.indexOf(
      "PreparedChildFallback<PidCleanup> fallback{",
    );
    const forkAt = session.indexOf("const pid_t pid = fork();", prepStart);
    const prep =
      prepStart >= 0 && forkAt > prepStart
        ? session.slice(prepStart, forkAt)
        : "";
    const transfer =
      bodyAfter(session, session.indexOf("bool transferPidToRegistry(")) ?? "";
    const seamReplacement =
      "if (transferFault == 3) {\n    fallback.entry = std::make_unique<PidCleanup>();\n  }";
    check(
      "S20",
      "claim-node-invariant",
      ordered(prep, [
        "fallback.entry = std::make_unique<PidCleanup>();",
        "return LaunchResult::FailedBeforeChild;",
        "if (!fallback.entry->prepareClaim()) {",
        "return LaunchResult::FailedBeforeChild;",
      ]) &&
        count(prep, "fallback.entry =") === 1 &&
        count(session, "fallback.entry = std::make_unique<PidCleanup>();") ===
          2 &&
        ordered(transfer, [
          "#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM",
          "const int transferFault = g_nextRegistryTransferFault.exchange(0);",
          seamReplacement,
          "#endif",
          "switch (fallback.entry->activateClaim(pid)) {",
        ]) &&
        count(session, seamReplacement) === 1 &&
        count(session, "claimNode_ = ") === 2 &&
        count(session, "fallback.entry->activateClaim(pid)") === 1 &&
        count(session, "case PidClaimResult::NoPreparedNode:") === 1,
    );
  }

  return results;
}

// E0b-R2 (OD-E0b-R2-04): the explicit immediate-binding scope in
// CMakeLists.txt. childPath: every executable compiling
// helper_process_session.cpp. listed: the targets of the Linux-only block.
function immediateBindingScope(cmakeText) {
  const code = cmakeText
    .replaceAll("\r\n", "\n")
    .split("\n")
    .map((line) => line.replace(/#.*$/, ""))
    .join("\n");
  const childPath = [
    ...code.matchAll(/add_executable\(\s*([A-Za-z0-9_-]+)([^)]*)\)/g),
  ]
    .filter((match) => match[2].includes("src/helper_process_session.cpp"))
    .map((match) => match[1])
    .sort();
  const block = code.match(
    /if\(CMAKE_SYSTEM_NAME STREQUAL "Linux"\)\s*foreach\(lvk_child_path_target IN ITEMS([^)]*)\)\s*if\(TARGET \$\{lvk_child_path_target\}\)\s*target_link_options\(\$\{lvk_child_path_target\} PRIVATE "LINKER:-z,now"\)\s*endif\(\)\s*endforeach\(\)\s*endif\(\)/,
  );
  const listed = block ? block[1].trim().split(/\s+/).sort() : [];
  return {
    block: block !== null,
    childPath,
    listed,
    zOptions: [...code.matchAll(/-z[, ]|-znow\b/g)].length,
    globalFlags:
      /CMAKE_(EXE|SHARED|MODULE|STATIC)_LINKER_FLAGS|add_link_options\s*\(|(^|[^_A-Za-z])link_libraries\s*\(/m.test(
        code,
      ),
  };
}

// ---------------------------------------------------------------------------
// E0b-R2 (OD-E0b-R2-04): immediate binding of the linked ELF files.
// ---------------------------------------------------------------------------

// The actual link command, tokenized: the explicit option must be its own
// argument exactly.
function linkHasImmediateBinding(linkTxt) {
  return linkTxt.split(/\s+/).includes("-Wl,-z,now");
}

function linkMentionsImmediateBinding(linkTxt) {
  return /-z,now\b|-znow\b|-z now\b/.test(linkTxt);
}

// readelf -W -d, -W -l, -W -S, -W -r texts of one ELF.
function analyzeElfBinding({ dynamic, segments, sections, relocations }) {
  const flags = dynamic.split("\n").find((line) => /\(FLAGS\)/.test(line));
  const flags1 = dynamic.split("\n").find((line) => /\(FLAGS_1\)/.test(line));
  const bindNow = Boolean(flags && /\bBIND_NOW\b/.test(flags));
  const flags1Now = Boolean(flags1 && /\bNOW\b/.test(flags1));
  const relroLine = segments
    .split("\n")
    .find((line) => /^\s*GNU_RELRO\s/.test(line));
  let relroStart = null;
  let relroEnd = null;
  if (relroLine) {
    const fields = relroLine.trim().split(/\s+/);
    relroStart = BigInt(fields[2]);
    relroEnd = relroStart + BigInt(fields[5]);
  }
  const gots = [];
  for (const line of sections.split("\n")) {
    const match = line.match(
      /^\s*\[\s*\d+\]\s+(\.got(?:\.plt)?)\s+\S+\s+([0-9a-fA-F]+)\s+[0-9a-fA-F]+\s+([0-9a-fA-F]+)\s/,
    );
    if (match) {
      const start = BigInt(`0x${match[2]}`);
      gots.push({
        name: match[1],
        start,
        end: start + BigInt(`0x${match[3]}`),
      });
    }
  }
  const gotInRelro =
    relroStart !== null &&
    gots.length > 0 &&
    gots.every((got) => got.start >= relroStart && got.end <= relroEnd);
  const jumpSlots = relocations
    .split("\n")
    .filter((line) => /_JUMP_SLOT\b/.test(line)).length;
  return {
    bindNow,
    flags1Now,
    relro: relroStart !== null,
    gotInRelro,
    gotSections: gots.map((got) => got.name).join("+") || "none",
    jumpSlots,
    ok: bindNow && flags1Now && relroStart !== null && gotInRelro,
  };
}

function readelf(args, elf) {
  const result = spawnSync("readelf", [...args, elf], {
    encoding: "utf8",
    maxBuffer: 64 * OUTPUT_LIMIT,
  });
  if (result.error || result.status !== 0) {
    fail("readelf could not inspect a child-path executable");
  }
  return result.stdout;
}

function runImmediateBinding(buildArgument, expectDetected) {
  const build = resolve(buildArgument);
  const filesDir = join(build, "CMakeFiles");
  if (!existsSync(filesDir)) fail("the build directory has no CMakeFiles");
  const scope = immediateBindingScope(
    readFileSync(join(repoRoot, FILES.cmake), "utf8"),
  );
  if (!scope.block || scope.childPath.length === 0) {
    fail("the immediate-binding block or the child-path target set is missing");
  }
  const childPath = new Set(scope.childPath);
  let configured = 0;
  let linkOk = 0;
  let elfChecked = 0;
  let elfOk = 0;
  let trackerChecked = false;
  const lines = [];
  for (const target of scope.childPath) {
    const linkFile = join(filesDir, `${target}.dir`, "link.txt");
    if (!existsSync(linkFile)) {
      lines.push(`${target} not-configured`);
      continue;
    }
    configured += 1;
    const linked = linkHasImmediateBinding(readFileSync(linkFile, "utf8"));
    if (linked) linkOk += 1;
    const elf = join(build, target);
    if (!existsSync(elf)) {
      lines.push(`${target} link-z-now=${linked ? "yes" : "no"} elf=not-built`);
      continue;
    }
    elfChecked += 1;
    if (target === "lvk-tracker-core") trackerChecked = true;
    const elfResult = analyzeElfBinding({
      dynamic: readelf(["-W", "-d"], elf),
      segments: readelf(["-W", "-l"], elf),
      sections: readelf(["-W", "-S"], elf),
      relocations: readelf(["-W", "-r"], elf),
    });
    if (elfResult.ok) elfOk += 1;
    lines.push(
      `${target} link-z-now=${linked ? "yes" : "no"} bind-now=${elfResult.bindNow ? "yes" : "no"} flags1-now=${elfResult.flags1Now ? "yes" : "no"} gnu-relro=${elfResult.relro ? "yes" : "no"} got-in-relro=${elfResult.gotInRelro ? "yes" : "no"} got-sections=${elfResult.gotSections} jump-slot-relocations=${elfResult.jumpSlots}`,
    );
  }
  let unlisted = 0;
  let unlistedWith = 0;
  for (const entry of readdirSync(filesDir)) {
    if (!entry.endsWith(".dir")) continue;
    const target = entry.slice(0, -".dir".length);
    if (childPath.has(target)) continue;
    const linkFile = join(filesDir, entry, "link.txt");
    if (!existsSync(linkFile)) continue;
    unlisted += 1;
    if (linkMentionsImmediateBinding(readFileSync(linkFile, "utf8"))) {
      unlistedWith += 1;
      lines.push(`${target} unlisted-target-has-z-now=yes`);
    }
  }
  for (const line of lines) console.log(`${PREFIX} immediate-binding ${line}`);
  const summary = `configured=${configured} link-z-now=${linkOk} elf-checked=${elfChecked} elf-ok=${elfOk} unlisted-targets=${unlisted} unlisted-with-z-now=${unlistedWith}`;
  if (expectDetected) {
    if (expectDetected !== "MB22")
      fail(`${expectDetected} is not an immediate-binding mutation`);
    // MB22 detection: the explicit option is absent from every configured
    // child-path link command. The ELF flags are reported only: the
    // toolchain may still default to immediate binding.
    if (configured === 0 || linkOk !== 0 || unlistedWith !== 0) {
      fail(`MB22: not detected by the link-command check (${summary})`);
    }
    console.log(
      `${PREFIX} OK mutation=MB22 detected-by=link-command ${summary} category="${MUTATIONS.MB22.category}" (${MUTATIONS.MB22.property})`,
    );
    return;
  }
  if (
    configured === 0 ||
    linkOk !== configured ||
    elfChecked === 0 ||
    elfOk !== elfChecked ||
    !trackerChecked ||
    unlistedWith !== 0
  ) {
    fail(`immediate binding not established (${summary})`);
  }
  console.log(`${PREFIX} OK immediate-binding ${summary}`);
}

function runImmediateBindingSelfTest() {
  const dynamicNow = [
    " 0x000000000000001e (FLAGS)              BIND_NOW",
    " 0x000000006ffffffb (FLAGS_1)            Flags: NOW PIE",
  ].join("\n");
  const segments =
    "  GNU_RELRO      0x00dd10 0x000000000000ed10 0x000000000000ed10 0x0002f0 0x0002f0 R   0x1";
  const sectionsIn =
    "  [23] .got              PROGBITS        000000000000efc0 00dfc0 000040 08  WA  0   0  8";
  const sectionsOut = [
    sectionsIn,
    "  [24] .got.plt          PROGBITS        000000000000f000 00e000 000030 08  WA  0   0  8",
  ].join("\n");
  const relocations = [
    "000000000000efc8  0000000300000007 R_X86_64_JUMP_SLOT     0000000000000000 prctl@GLIBC_2.2.5 + 0",
  ].join("\n");
  const vectors = [
    [
      "full-relro-immediate",
      { dynamic: dynamicNow, segments, sections: sectionsIn, relocations },
      true,
    ],
    [
      "lazy-no-flags",
      { dynamic: "", segments, sections: sectionsIn, relocations },
      false,
    ],
    [
      "flags-without-flags1",
      {
        dynamic: dynamicNow.split("\n")[0],
        segments,
        sections: sectionsIn,
        relocations,
      },
      false,
    ],
    [
      "no-relro",
      { dynamic: dynamicNow, segments: "", sections: sectionsIn, relocations },
      false,
    ],
    [
      "got-outside-relro",
      { dynamic: dynamicNow, segments, sections: sectionsOut, relocations },
      false,
    ],
    [
      "no-got",
      { dynamic: dynamicNow, segments, sections: "", relocations },
      false,
    ],
  ];
  let passed = 0;
  for (const [name, input, expected] of vectors) {
    const result = analyzeElfBinding(input);
    if (result.ok !== expected) fail(`immediate-binding self-test ${name}`);
    if (name === "full-relro-immediate" && result.jumpSlots !== 1) {
      fail("immediate-binding self-test jump-slot count");
    }
    passed += 1;
  }
  const links = [
    ["/usr/bin/c++ -O2 -Wl,-z,now main.o -o t", true, true],
    ["/usr/bin/c++ -O2 -Wl,-z,lazy main.o -o t", false, false],
    ["/usr/bin/c++ -O2 main.o -o t", false, false],
    ["/usr/bin/c++ -O2 -Wl,-z,nowhere main.o -o t", false, false],
    ["/usr/bin/c++ -O2 -Wl,-znow main.o -o t", false, true],
  ];
  for (const [line, exact, mentions] of links) {
    if (linkHasImmediateBinding(line) !== exact) {
      fail("immediate-binding self-test link token");
    }
    if (linkMentionsImmediateBinding(line) !== mentions) {
      fail("immediate-binding self-test unlisted-target detection");
    }
    passed += 1;
  }
  const scopeOk = immediateBindingScope(
    [
      "add_executable(a src/helper_process_session.cpp)",
      "add_executable(b src/other.cpp)",
      'target_link_options(b PRIVATE "LINKER:--version-script=x")',
      'if(CMAKE_SYSTEM_NAME STREQUAL "Linux")',
      "  foreach(lvk_child_path_target IN ITEMS a)",
      "    if(TARGET ${lvk_child_path_target})",
      '      target_link_options(${lvk_child_path_target} PRIVATE "LINKER:-z,now")',
      "    endif()",
      "  endforeach()",
      "endif()",
    ].join("\n"),
  );
  if (
    !scopeOk.block ||
    scopeOk.listed.join() !== "a" ||
    scopeOk.childPath.join() !== "a" ||
    scopeOk.zOptions !== 1 ||
    scopeOk.globalFlags
  ) {
    fail("immediate-binding self-test scope parse");
  }
  const scopeGlobal = immediateBindingScope(
    'add_link_options("LINKER:-z,now")\nset(CMAKE_EXE_LINKER_FLAGS "-Wl,-z,now")',
  );
  if (!scopeGlobal.globalFlags || scopeGlobal.block) {
    fail("immediate-binding self-test global flag detection");
  }
  passed += 2;
  console.log(`${PREFIX} OK immediate-binding self-test vectors=${passed}`);
}

function printStatic(results) {
  for (const result of results) {
    console.log(
      `${PREFIX} ${result.id} ${result.label} ${result.ok ? "ok" : "FAILED"}${result.detail ? ` ${result.detail}` : ""}`,
    );
  }
}

// ---------------------------------------------------------------------------
// Runtime cases.
// ---------------------------------------------------------------------------

function liveGroupMembers(pgid) {
  if (!existsSync("/proc/self/stat")) {
    return null;
  }
  let live = 0;
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    let stat;
    try {
      stat = readFileSync(`/proc/${entry}/stat`, "utf8");
    } catch {
      continue;
    }
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (Number(fields[2]) === pgid && fields[0] !== "Z") live += 1;
  }
  return live;
}

function groupExists(pgid) {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

function killGroup(pgid) {
  try {
    process.kill(-pgid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

async function settleSurvivors(pgid) {
  if (process.platform === "win32") return 0;
  const deadline = Date.now() + SURVIVOR_SETTLE_MS;
  while (true) {
    const live = liveGroupMembers(pgid);
    const remaining = live === null ? (groupExists(pgid) ? 1 : 0) : live;
    if (remaining === 0 || Date.now() >= deadline) return remaining;
    await new Promise((done) => setTimeout(done, 20));
  }
}

function runCase(smoke, helper, name, watchdogMs, env) {
  return new Promise((done) => {
    let stdout = "";
    let stderr = "";
    let exited = false;
    let timedOut = false;
    const started = Date.now();
    const append = (current, chunk) =>
      current.length >= OUTPUT_LIMIT
        ? current
        : current + chunk.toString("utf8");
    const posix = process.platform !== "win32";
    const child = spawn(smoke, [helper, "--case", name], {
      env,
      detached: posix,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      timedOut = true;
      if (posix) {
        const live = liveGroupMembers(child.pid);
        if (!exited || (live === null ? groupExists(child.pid) : live > 0)) {
          killGroup(child.pid);
        }
      } else {
        child.kill();
      }
      child.stdout.destroy();
      child.stderr.destroy();
    }, watchdogMs);
    child.stdout.on("data", (chunk) => {
      stdout = append(stdout, chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr = append(stderr, chunk);
    });
    child.on("exit", () => {
      exited = true;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      done({ error, stdout, stderr, timedOut, survivors: 0, ms: 0 });
    });
    child.on("close", async (code, signal) => {
      clearTimeout(timer);
      const ms = Date.now() - started;
      const survivors = posix ? await settleSurvivors(child.pid) : 0;
      if (survivors > 0) killGroup(child.pid);
      done({ code, signal, stdout, stderr, timedOut, survivors, ms });
    });
  });
}

function classifySanitizer(text) {
  const findings = new Set();
  for (const match of text.matchAll(/ERROR: AddressSanitizer: ([A-Za-z-]+)/g)) {
    findings.add(`asan:${match[1]}`);
  }
  if (/AddressSanitizer:DEADLYSIGNAL/.test(text))
    findings.add("asan:deadly-signal");
  if (/ERROR: LeakSanitizer: detected memory leaks/.test(text)) {
    findings.add("lsan:detected-memory-leaks");
  }
  if (
    /LeakSanitizer has encountered a fatal error|LeakSanitizer does not work under ptrace/.test(
      text,
    )
  ) {
    findings.add("lsan:host-unsupported");
  }
  if (/runtime error:/.test(text)) findings.add("ubsan:runtime-error");
  if (/UndefinedBehaviorSanitizer:DEADLYSIGNAL/.test(text))
    findings.add("ubsan:deadly-signal");
  return [...findings];
}

// Only fixed-token lines are echoed: "[posix-launch] ..." summaries (counts
// and labels only) and the smoke's fixed assertion labels.
function analyze(name, result) {
  const reports = result.stdout
    .split(/\r?\n/)
    .filter((line) => /^\[posix-launch\] [a-z0-9=.,\- ]+$/i.test(line));
  const assertions = result.stderr
    .split(/\r?\n/)
    .filter((line) => line.startsWith("[helper-posix-launch-smoke] FAILED: "))
    .map((line) => line.slice("[helper-posix-launch-smoke] ".length));
  const resultLine = reports.find((line) =>
    line.startsWith(`[posix-launch] case=${name} result=`),
  );
  return {
    reports: reports.filter((line) => line !== resultLine),
    skips: reports.filter((line) => line.startsWith("[posix-launch] skip=")),
    blocked: reports.filter((line) =>
      line.startsWith("[posix-launch] blocked="),
    ),
    unresolved: reports.filter((line) =>
      line.startsWith("[posix-launch] unresolved="),
    ),
    unresolvedRaw: result.stdout
      .split(/\r?\n/)
      .filter((line) => line.startsWith("[posix-launch] unresolved=")).length,
    unresolvedDeclared: reports
      .map((line) => line.match(/ unresolved-outcomes=(\d+)\b/))
      .filter(Boolean)
      .map((match) => Number(match[1])),
    assertions,
    result: resultLine
      ? resultLine.slice(`[posix-launch] case=${name} result=`.length)
      : "missing",
    sanitizer: classifySanitizer(result.stderr),
  };
}

function outcomeDetails(result, analysis) {
  return [
    `exit=${result.code ?? "none"} signal=${result.signal ?? "none"} timed-out=${result.timedOut} live-survivors=${result.survivors}`,
    `result=${analysis.result} sanitizer=${analysis.sanitizer.join(",") || "none"}`,
    ...analysis.reports,
    ...analysis.assertions,
  ];
}

function caseApplies(platforms) {
  if (platforms === "all") return true;
  if (platforms === "posix") return process.platform !== "win32";
  return process.platform === "linux";
}

function requireInstrumentedSmoke(smoke) {
  const probe = spawnSync(smoke, [], {
    env: { ...process.env, ASAN_OPTIONS: "help=1" },
    encoding: "utf8",
    timeout: 30000,
  });
  if (!(probe.stderr ?? "").includes("Available flags for AddressSanitizer")) {
    fail(
      "--sanitized requires a smoke built with an active AddressSanitizer runtime",
    );
  }
  console.log(
    `${PREFIX} sanitizer runtime control: AddressSanitizer runtime active in the smoke`,
  );
}

// A case succeeded only with exit 0, its "result=ok" line, no failed
// assertion, no sanitizer report, no signal, no watchdog, and no survivor.
function caseSucceeded(result, analysis) {
  return (
    !result.timedOut &&
    result.code === 0 &&
    result.signal === null &&
    result.survivors === 0 &&
    analysis.result === "ok" &&
    analysis.assertions.length === 0 &&
    analysis.sanitizer.length === 0
  );
}

async function runPositive(smoke, helper, env, selected) {
  let passed = 0;
  let skippedCases = 0;
  let environmentBlocked = 0;
  let casesWithResidual = 0;
  const residualEntries = [];
  for (const [name, covers, watchdogMs, platforms] of CASES) {
    if (selected && !selected.includes(name)) continue;
    if (!caseApplies(platforms)) {
      skippedCases += 1;
      console.log(`${PREFIX} ${name} (${covers}) skipped: ${platforms}-only`);
      continue;
    }
    const result = await runCase(smoke, helper, name, watchdogMs, env);
    if (result.error) fail(`${name}: the smoke could not be launched`);
    const analysis = analyze(name, result);
    if (!caseSucceeded(result, analysis)) {
      fail(`${name} (${covers})`, outcomeDetails(result, analysis));
    }
    if (analysis.skips.length > 0) {
      fail(`${name}: an unclassified skip is not allowed`, analysis.skips);
    }
    environmentBlocked += analysis.blocked.length;
    // Every unresolved line must be echoable, and a case that declares its
    // unresolved total must agree with the lines it printed.
    if (analysis.unresolvedRaw !== analysis.unresolved.length) {
      fail(`${name}: an unresolved outcome line is not a fixed-token line`);
    }
    for (const declared of analysis.unresolvedDeclared) {
      if (declared !== analysis.unresolved.length) {
        fail(
          `${name}: unresolved-outcomes=${declared} disagrees with ${analysis.unresolved.length} unresolved line(s)`,
        );
      }
    }
    // A case that printed residual outcomes is never counted as passed.
    if (analysis.unresolved.length > 0) {
      casesWithResidual += 1;
      console.log(
        `${PREFIX} ${name} (${covers}) assertions-ok elapsed-ms=${result.ms} residual-outcomes=${analysis.unresolved.length} (not a pass)`,
      );
    } else {
      passed += 1;
      console.log(`${PREFIX} ${name} (${covers}) ok elapsed-ms=${result.ms}`);
    }
    for (const line of analysis.reports) console.log(`${PREFIX}   ${line}`);
    for (const line of analysis.unresolved) {
      const outcome = line.slice("[posix-launch] ".length);
      residualEntries.push({ caseName: name, line: outcome });
      console.log(`${PREFIX} RESIDUAL ${name}: ${outcome}`);
    }
  }
  return {
    passed,
    skippedCases,
    environmentBlocked,
    casesWithResidual,
    residualEntries,
  };
}

async function runDetection(smoke, helper, env, id) {
  const mutation = MUTATIONS[id];
  if (!mutation) fail(`unknown mutation ${id}`);
  if (!mutation.runtime)
    fail(`mutation ${id} is detected structurally; use --static --root`);
  for (const name of mutation.runtime) {
    const entry = CASES.find(([caseName]) => caseName === name);
    const result = await runCase(smoke, helper, name, entry[2], env);
    if (result.error) fail(`${id} ${name}: the smoke could not be launched`);
    const analysis = analyze(name, result);
    if (result.timedOut) {
      fail(
        `${id} ${name}: inconclusive (watchdog)`,
        outcomeDetails(result, analysis),
      );
    }
    const intendedHits = analysis.assertions.filter((line) =>
      mutation.intended.test(line),
    );
    const detected =
      analysis.result === "failed" &&
      result.code === 1 &&
      result.signal === null &&
      analysis.sanitizer.length === 0 &&
      intendedHits.length > 0;
    if (!detected) {
      fail(
        `${id} ${name}: not detected by its intended assertion ${mutation.intended}`,
        outcomeDetails(result, analysis),
      );
    }
    if (result.survivors !== 0) {
      fail(
        `${id} ${name}: a live process survived in the case's process group`,
      );
    }
    console.log(
      `${PREFIX} ${id} ${name} detected intended=${intendedHits.length} assertions=${analysis.assertions.length} category="${mutation.category}" (${mutation.property})`,
    );
    for (const line of analysis.assertions.slice(0, 6))
      console.log(`${PREFIX}   ${line}`);
  }
  console.log(
    `${PREFIX} OK mutation=${id} detected cases=${mutation.runtime.length}`,
  );
}

// T-F03-6: every helper-session backend combined with --helper-runtime-smoke
// is rejected at parse time with the fixed diagnostic and no stdout; the
// helper is never launched.
function runCliExclusion(tracker, helper) {
  const missingHelper = `${helper}.lvk-e0b-never-launched`;
  const combos = [
    [
      "synthetic-helper",
      [
        "--tracking-backend",
        "synthetic-helper",
        "--helper-executable",
        missingHelper,
      ],
    ],
    [
      "synthetic-frame-helper",
      [
        "--tracking-backend",
        "synthetic-frame-helper",
        "--camera-source",
        "opencv",
        "--helper-executable",
        missingHelper,
      ],
    ],
    [
      "mediapipe-face-landmarker",
      [
        "--tracking-backend",
        "mediapipe-face-landmarker",
        "--camera-source",
        "opencv",
        "--mediapipe-python",
        missingHelper,
        "--mediapipe-helper-script",
        missingHelper,
        "--mediapipe-model-asset",
        missingHelper,
      ],
    ],
  ];
  for (const [backend, args] of combos) {
    const run = spawnSync(
      tracker,
      [...args, "--helper-runtime-smoke", missingHelper, "--frames", "1"],
      { encoding: "utf8", timeout: 30000, windowsHide: true },
    );
    const diagnostic = `--helper-runtime-smoke cannot be combined with --tracking-backend ${backend}; choose one mode.`;
    const ok =
      run.status !== 0 &&
      run.status !== null &&
      run.stdout === "" &&
      (run.stderr ?? "").includes(diagnostic) &&
      !(run.stderr ?? "").includes("[helper]");
    if (!ok) {
      fail(
        `t-f03-6 ${backend}: not rejected at parse time with the fixed diagnostic`,
        [
          `exit=${run.status ?? "none"} stdout-bytes=${(run.stdout ?? "").length}`,
        ],
      );
    }
    console.log(
      `${PREFIX} t-f03-6 ${backend} rejected-at-parse=yes stdout-bytes=0`,
    );
  }
}

// ---------------------------------------------------------------------------
// G-L1: libc prctl source and disassembly (collected by Native CI).
// ---------------------------------------------------------------------------

// The x86_64-linux-gnu sysdeps directories in search order (first match
// wins): an explicit prctl.c/prctl.S wrapper there, else a syscalls.list
// entry generated from sysdeps/unix/syscall-template.S.
const X86_64_LINUX_SYSDIRS = [
  "sysdeps/unix/sysv/linux/x86_64/64",
  "sysdeps/unix/sysv/linux/x86_64",
  "sysdeps/unix/sysv/linux/x86",
  "sysdeps/unix/sysv/linux/wordsize-64",
  "sysdeps/unix/sysv/linux",
  "sysdeps/unix/sysv",
  "sysdeps/unix",
];

function resolvePrctlDefinition(root) {
  for (const dir of X86_64_LINUX_SYSDIRS) {
    for (const name of ["prctl.c", "prctl.S"]) {
      if (existsSync(join(root, dir, name))) {
        return { kind: "wrapper", file: `${dir}/${name}` };
      }
    }
    const list = join(root, dir, "syscalls.list");
    if (existsSync(list)) {
      const line = readFileSync(list, "utf8")
        .split(/\r?\n/)
        .find((entry) => /^prctl\s/.test(entry));
      if (line) {
        return {
          kind: "syscall-template",
          file: `${dir}/syscalls.list`,
          fields: line.trim().split(/\s+/),
        };
      }
    }
  }
  return null;
}

// Parses objdump -d --no-show-raw-insn output into {op, args} (objdump's
// trailing "# address <symbol>" annotation removed).
function parseDisassembly(textValue) {
  return textValue
    .split(/\r?\n/)
    .map((line) =>
      line.match(
        /^\s*[0-9a-f]+:\s+(?:[0-9a-f]{2}\s)*\s*((?:bnd |notrack )?[a-z][a-z0-9.]*)(?:\s+(.*))?$/,
      ),
    )
    .filter(Boolean)
    .map((match) => ({
      op: match[1],
      args: (match[2] ?? "").replace(/\s+#.*$/, "").trim(),
    }));
}

// E0b-R1 (F06): every property is asserted positively. In particular the
// errno path must contain exactly one %fs access, which must be the TLS
// store "mov %eax,%fs:(%reg)" preceded by "neg %eax" and a RIP-relative GOT
// load of the TLS offset into the same register; an absent store fails.
function checkPrctlDisassembly(textValue) {
  const instructions = parseDisassembly(textValue);
  const text = (i) => `${i.op} ${i.args}`;
  const fsAccesses = instructions
    .map((instruction, index) => ({ instruction, index }))
    .filter(({ instruction }) => /%fs:/.test(instruction.args));
  const tlsStore = (() => {
    if (fsAccesses.length !== 1) return false;
    const { instruction, index } = fsAccesses[0];
    const store = instruction.args.match(/^%eax,%fs:\(%(r[a-z0-9]+)\)$/);
    if (instruction.op !== "mov" || !store) return false;
    const window = instructions.slice(Math.max(0, index - 3), index);
    return (
      window.some((i) => i.op === "neg" && i.args === "%eax") &&
      window.some(
        (i) =>
          i.op === "mov" &&
          new RegExp(`^-?0x[0-9a-f]+\\(%rip\\),%${store[1]}$`).test(i.args),
      )
    );
  })();
  const checks = {
    "instructions-present": instructions.length > 0,
    "syscall-number-prctl-157": instructions.some(
      (i) => i.op === "mov" && /^\$0x9d,%eax$/.test(i.args),
    ),
    "exactly-one-syscall":
      instructions.filter((i) => i.op === "syscall").length === 1,
    "no-call": !instructions.some((i) => /\bcall/.test(text(i))),
    "no-lock-prefix": !instructions.some((i) => /\block\b/.test(text(i))),
    "no-indirect-jump": !instructions.some(
      (i) => /\bjmp\b/.test(text(i)) && /\*/.test(i.args),
    ),
    "errno-single-tls-store-present": tlsStore,
  };
  return { instructions, checks };
}

// The disassembly CI recorded for the qualified libc (E0b run 47519828489),
// used only as the self-test baseline; variants remove or add one property.
const PRCTL_FIXTURE = [
  "000000000013fc20 <prctl@@GLIBC_2.2.5>:",
  "  13fc20:\tendbr64",
  "  13fc24:\tmov    %rcx,%r10",
  "  13fc27:\tmov    $0x9d,%eax",
  "  13fc2c:\tsyscall",
  "  13fc2e:\tcmp    $0xfffffffffffff001,%rax",
  "  13fc34:\tjae    13fc37 <prctl@@GLIBC_2.2.5+0x17>",
  "  13fc36:\tret",
  "  13fc37:\tmov    0xe31b2(%rip),%rcx        # 222df0 <.got+0x1a8>",
  "  13fc3e:\tneg    %eax",
  "  13fc40:\tmov    %eax,%fs:(%rcx)",
  "  13fc43:\tor     $0xffffffffffffffff,%rax",
  "  13fc47:\tret",
];

function runGl1SelfTest() {
  const base = PRCTL_FIXTURE.join("\n");
  const without = (needle) =>
    PRCTL_FIXTURE.filter((line) => !line.includes(needle)).join("\n");
  const withExtra = (after, line) =>
    PRCTL_FIXTURE.flatMap((entry) =>
      entry.includes(after) ? [entry, line] : [entry],
    ).join("\n");
  const fixtures = [
    ["baseline", base, null],
    [
      "tls-store-absent",
      without("%fs:(%rcx)"),
      "errno-single-tls-store-present",
    ],
    [
      "tls-offset-load-absent",
      without("(%rip),%rcx"),
      "errno-single-tls-store-present",
    ],
    ["neg-absent", without("neg    %eax"), "errno-single-tls-store-present"],
    [
      "extra-fs-read",
      withExtra("neg    %eax", "  13fc3f:\tmov    %fs:0x10,%rdx"),
      "errno-single-tls-store-present",
    ],
    [
      "call-added",
      withExtra("endbr64", "  13fc21:\tcall   140000 <__lll_lock_wait>"),
      "no-call",
    ],
    [
      "lock-added",
      withExtra("endbr64", "  13fc21:\tlock cmpxchg %ecx,(%rdx)"),
      "no-lock-prefix",
    ],
    [
      "second-syscall",
      withExtra("syscall", "  13fc2d:\tsyscall"),
      "exactly-one-syscall",
    ],
    [
      "indirect-jump",
      withExtra("endbr64", "  13fc21:\tjmp    *%rax"),
      "no-indirect-jump",
    ],
    ["empty", "", "instructions-present"],
  ];
  for (const [label, input, expectedFailure] of fixtures) {
    const { checks } = checkPrctlDisassembly(input);
    const failed = Object.entries(checks)
      .filter(([, passed]) => !passed)
      .map(([name]) => name);
    const ok =
      expectedFailure === null
        ? failed.length === 0
        : failed.includes(expectedFailure);
    console.log(
      `${PREFIX} g-l1-self-test ${label} failed-checks=${failed.join(",") || "none"} ${ok ? "ok" : "FAILED"}`,
    );
    if (!ok) fail(`g-l1 self-test: ${label} was not classified as expected`);
  }
  console.log(`${PREFIX} OK g-l1-self-test fixtures=${fixtures.length}`);
}

// E0b-R1 (F06): the caller side of G-L1. For the given ELF (built from this
// tree), records and checks how the forked child's calls reach libc:
//  - the child functions exist as separate functions and call only the
//    allow-listed PLT symbols (plus each other), never indirectly;
//  - the child calls prctl@plt exactly once;
//  - every allow-listed symbol has a JUMP_SLOT/GLOB_DAT relocation, and the
//    prctl PLT stub jumps through exactly that GOT slot;
//  - the dynamic section requests immediate binding (BIND_NOW / FLAGS_1 NOW)
//    and a GNU_RELRO segment exists, so no slot is resolved lazily (in the
//    child) by the dynamic linker;
//  - the LD_DEBUG=bindings log of a run that never calls prctl shows every
//    symbol bound at startup, from this ELF, to the loaded libc.
// "sanitized" is report-only: sanitizer instrumentation is not part of the
// qualified child path.
const CHILD_FUNCTIONS = [
  "runPosixLaunchChild",
  "reportChildLaunchFailure",
  "deliverChildLaunchFailure",
  "dup2Checked",
];
const CHILD_LIBC_CALLS = {
  production: [
    "prctl",
    "getppid",
    "dup2",
    "fcntl",
    "execv",
    "write",
    "_exit",
    "__errno_location",
    "__stack_chk_fail",
  ],
};
CHILD_LIBC_CALLS.instrumented = [...CHILD_LIBC_CALLS.production, "poll"];

function runGl1Caller(elf, bindingsLog, loadedLibc, profile) {
  if (![elf, bindingsLog, loadedLibc].every((p) => p && existsSync(p))) {
    fail("g-l1-caller: the ELF, bindings log, or loaded libc is missing");
  }
  if (!["production", "instrumented", "sanitized"].includes(profile)) {
    fail(`g-l1-caller: unknown profile ${profile}`);
  }
  const reportOnly = profile === "sanitized";
  const tool = (command, args) => {
    const result = spawnSync(command, args, {
      encoding: "utf8",
      maxBuffer: 512 * 1024 * 1024,
    });
    if (result.status !== 0) fail(`g-l1-caller: ${command} failed`);
    return result.stdout;
  };
  const dynamic = tool("readelf", ["-W", "-d", elf]);
  const relocations = tool("readelf", ["-W", "-r", elf]);
  const segments = tool("readelf", ["-W", "-l", elf]);
  const disassembly = tool("objdump", ["-d", "--no-show-raw-insn", "-C", elf]);
  const digest = createHash("sha256").update(readFileSync(elf)).digest("hex");

  const functions = [];
  let current = null;
  for (const line of disassembly.split(/\r?\n/)) {
    const header = line.match(/^([0-9a-f]+) <(.+)>:$/);
    if (header) {
      current = { address: header[1], name: header[2], lines: [] };
      functions.push(current);
      continue;
    }
    if (current && line.trim() !== "") current.lines.push(line);
  }
  const allowed = new Set(
    CHILD_LIBC_CALLS[reportOnly ? "instrumented" : profile],
  );
  const checks = {};
  const childCalls = new Map();
  const unexpected = [];
  let indirect = 0;
  let prctlCalls = 0;
  for (const name of CHILD_FUNCTIONS) {
    const matches = functions.filter((f) => f.name.includes(`::${name}(`));
    checks[`function-${name}`] = matches.length === 1;
    for (const fn of matches) {
      for (const line of fn.lines) {
        const call = line.match(/\s(?:bnd |notrack )?call[q]?\s+(.*)$/);
        if (!call) continue;
        if (/^\*/.test(call[1])) {
          indirect += 1;
          continue;
        }
        const target = (call[1].match(/<(.+?)>/) ?? [])[1] ?? call[1];
        const plt = target.match(/^(.+)@plt$/);
        const internal = CHILD_FUNCTIONS.find((n) =>
          target.includes(`::${n}(`),
        );
        const key = plt ? `${plt[1]}@plt` : (internal ?? target);
        childCalls.set(key, (childCalls.get(key) ?? 0) + 1);
        if (plt && plt[1] === "prctl" && name === "runPosixLaunchChild") {
          prctlCalls += 1;
        }
        if (!(plt && allowed.has(plt[1])) && !internal) unexpected.push(key);
      }
    }
  }
  checks["child-calls-allow-listed"] = unexpected.length === 0;
  checks["no-indirect-call"] = indirect === 0;
  checks["prctl-called-once"] = prctlCalls === 1;

  const slots = new Map();
  for (const line of relocations.split(/\r?\n/)) {
    const match = line.match(
      /^([0-9a-f]+)\s+[0-9a-f]+\s+(R_X86_64_JUMP_SLOT|R_X86_64_GLOB_DAT)\s+[0-9a-f]+\s+([^@\s]+)@(\S+)/,
    );
    if (match) {
      slots.set(match[3], {
        offset: BigInt(`0x${match[1]}`),
        type: match[2],
        version: match[4],
      });
    }
  }
  const pltCalled = [...childCalls.keys()]
    .filter((key) => key.endsWith("@plt"))
    .map((key) => key.slice(0, -4));
  checks["child-symbols-have-got-slots"] =
    pltCalled.length > 0 && pltCalled.every((name) => slots.has(name));
  checks["prctl-slot-glibc-2.2.5"] =
    slots.get("prctl")?.version === "GLIBC_2.2.5";
  const stub = functions.find((f) => f.name === "prctl@plt");
  const stubTarget = (stub?.lines ?? [])
    .join("\n")
    .match(/jmp\s+\*0x[0-9a-f]+\(%rip\)\s+#\s+([0-9a-f]+)/);
  checks["prctl-plt-stub-uses-its-slot"] =
    Boolean(stubTarget) &&
    slots.has("prctl") &&
    BigInt(`0x${stubTarget[1]}`) === slots.get("prctl").offset;
  checks["bind-now"] =
    /\(FLAGS\)\s+.*\bBIND_NOW\b/.test(dynamic) ||
    /\(FLAGS_1\)\s+.*\bNOW\b/.test(dynamic) ||
    /\(BIND_NOW\)/.test(dynamic);
  checks["gnu-relro"] = /^\s*GNU_RELRO\s/m.test(segments);
  const interp =
    (segments.match(/Requesting program interpreter: ([^\]]+)\]/) ?? [])[1] ??
    "none";

  const libcReal = realpathSync(loadedLibc);
  const bound = new Set();
  const elfName = basename(elf);
  for (const line of readFileSync(bindingsLog, "utf8").split(/\r?\n/)) {
    const match = line.match(
      /binding file (\S+) \[0\] to (\S+) \[0\]: normal symbol `([^']+)' \[([^\]]+)\]/,
    );
    if (!match || basename(match[1]) !== elfName) continue;
    let target = "";
    try {
      target = realpathSync(match[2]);
    } catch {
      continue;
    }
    if (target === libcReal) bound.add(match[3]);
  }
  const libcCalled = pltCalled.filter((name) => name !== "__stack_chk_fail");
  checks["startup-binding-to-loaded-libc"] =
    libcCalled.length > 0 && libcCalled.every((name) => bound.has(name));

  console.log(
    `${PREFIX} g-l1-caller profile=${profile} elf=${elfName} sha256=${digest} interp=${interp}`,
  );
  console.log(
    `${PREFIX} g-l1-caller child-calls ${[...childCalls.entries()].map(([k, v]) => `${k}x${v}`).join(" ")}`,
  );
  for (const name of pltCalled) {
    const slot = slots.get(name);
    console.log(
      `${PREFIX} g-l1-caller slot ${name} ${slot ? `${slot.type} version=${slot.version} got=0x${slot.offset.toString(16)}` : "MISSING"} startup-bound-to-loaded-libc=${bound.has(name) ? "yes" : name === "__stack_chk_fail" ? "n/a" : "no"}`,
    );
  }
  if (unexpected.length > 0) {
    console.log(
      `${PREFIX} g-l1-caller unexpected-calls ${[...new Set(unexpected)].join(" ")}`,
    );
  }
  let ok = true;
  for (const [label, passed] of Object.entries(checks)) {
    console.log(
      `${PREFIX} g-l1-caller ${label} ${passed ? "ok" : reportOnly ? "no (report-only)" : "FAILED"}`,
    );
    ok &&= passed;
  }
  if (reportOnly) {
    console.log(
      `${PREFIX} g-l1-caller profile=sanitized recorded (not a qualified child path)`,
    );
    return;
  }
  if (!ok)
    fail(`g-l1-caller: the ${profile} caller binding is not established`);
  console.log(`${PREFIX} OK g-l1-caller profile=${profile}`);
}

function runGl1(sourceRoot, disassemblyPath) {
  if (!existsSync(sourceRoot) || !existsSync(disassemblyPath)) {
    fail("g-l1: the libc source root or the disassembly file is missing");
  }
  const definition = resolvePrctlDefinition(sourceRoot);
  if (!definition) {
    fail("g-l1: no prctl definition found on the x86_64 sysdeps path");
  }
  console.log(
    `${PREFIX} g-l1 definition=${definition.kind} file=${definition.file}`,
  );
  const sourceChecks = {};
  if (definition.kind === "syscall-template") {
    console.log(
      `${PREFIX} g-l1 syscalls.list entry: ${definition.fields.join(" ")}`,
    );
    const [name, , syscall, , strong = "", weak = ""] = definition.fields;
    const template = stripCppComments(
      readFileSync(join(sourceRoot, "sysdeps/unix/syscall-template.S"), "utf8"),
    );
    const sysdep = readFileSync(
      join(sourceRoot, "sysdeps/unix/sysv/linux/x86_64/sysdep.h"),
      "utf8",
    );
    sourceChecks["entry-names-prctl"] =
      name === "prctl" &&
      syscall === "prctl" &&
      [strong, ...weak.split(",")].includes("prctl");
    sourceChecks["template-pseudo-ret-only"] =
      /T_PSEUDO \(SYSCALL_SYMBOL, SYSCALL_NAME, SYSCALL_NARGS/.test(template) &&
      /^\s*ret\s*$/m.test(template) &&
      /T_PSEUDO_END \(SYSCALL_SYMBOL\)/.test(template) &&
      !/\bcall\b|malloc|\block\b/i.test(template);
    sourceChecks["x86_64-error-handler-tls-errno"] =
      /define SYSCALL_ERROR_HANDLER/.test(sysdep) && /GOTTPOFF/.test(sysdep);
  } else {
    const source = stripCppComments(
      readFileSync(join(sourceRoot, definition.file), "utf8"),
    );
    const body =
      bodyAfter(source, source.indexOf("__prctl (int option, ...)")) ?? "";
    sourceChecks["single-inline-syscall"] =
      count(body, "INLINE_SYSCALL_CALL (prctl,") === 1 &&
      count(source, "INLINE_SYSCALL_CALL") === 1;
    sourceChecks["no-allocation"] =
      !/\b(malloc|calloc|realloc|free|alloca|__libc_malloc)\b/.test(source);
    sourceChecks["no-lock"] = !/lock|mutex|__libc_once|atomic/i.test(source);
    sourceChecks["no-call-to-other-function"] = [
      ...body.matchAll(/\b([A-Za-z_]\w*)\s*\(/g),
    ]
      .map((match) => match[1])
      .every((fn) =>
        ["va_start", "va_arg", "va_end", "INLINE_SYSCALL_CALL"].includes(fn),
      );
  }
  const { instructions, checks: disassemblyChecks } = checkPrctlDisassembly(
    readFileSync(disassemblyPath, "utf8"),
  );
  let ok = true;
  for (const [label, passed] of Object.entries({
    ...sourceChecks,
    ...disassemblyChecks,
  })) {
    console.log(`${PREFIX} g-l1 ${label} ${passed ? "ok" : "FAILED"}`);
    ok &&= passed;
  }
  console.log(`${PREFIX} g-l1 instructions=${instructions.length}`);
  if (!ok) {
    fail("g-l1: the libc prctl wrapper is not a single direct system call");
  }
  console.log(`${PREFIX} OK g-l1 source and disassembly checks`);
}

// ---------------------------------------------------------------------------
// Baseline/candidate Face compatibility (MotionFrame v1), E0b-R1 F08.
//
// Every output is compared as the original bytes (no decoding, trimming,
// line splitting, or path substitution). "raw-equal" means byte equality
// only. The single approved normalization is the integer value of the first
// "timestampMs" field of a MotionFrame v1 stdout line (a line starting
// {"schemaVersion":1,); it is applied only when bytes differ and is reported
// as "equal-after-normalization(timestampMs)". Nothing on stderr (the
// private diagnostics) is normalized. Exit status and terminating signal are
// compared exactly. To make bytes comparable without substitution, both
// helpers are staged, one at a time, at the same private path.
// ---------------------------------------------------------------------------
const MOTIONFRAME_V1_LINE = /^\{"schemaVersion":1,[^\n]*$/gm;

function normalizeApproved(buffer, stream) {
  const fields = new Set();
  if (stream !== "stdout") return { value: null, fields };
  const value = buffer.toString("latin1").replace(MOTIONFRAME_V1_LINE, (line) =>
    line.replace(/("timestampMs":)(\d+)/, (match, key) => {
      fields.add("timestampMs");
      return `${key}N`;
    }),
  );
  return { value, fields };
}

function compareBytes(base, candidate, stream) {
  if (Buffer.compare(base, candidate) === 0) return "raw-equal";
  const a = normalizeApproved(base, stream);
  const b = normalizeApproved(candidate, stream);
  if (
    a.value !== null &&
    a.value === b.value &&
    (a.fields.size || b.fields.size)
  ) {
    return `equal-after-normalization(${[...new Set([...a.fields, ...b.fields])].join(",")})`;
  }
  return "DIFFERENT";
}

function termination(result) {
  return result.signal ? `signal:${result.signal}` : `exit:${result.status}`;
}

function compareRuns(reference, other) {
  const exitEqual =
    reference.status === other.status && reference.signal === other.signal;
  return {
    exitEqual,
    stdout: compareBytes(reference.stdout, other.stdout, "stdout"),
    stderr: compareBytes(reference.stderr, other.stderr, "stderr"),
  };
}

function comparisonOk(comparison) {
  return (
    comparison.exitEqual &&
    comparison.stdout !== "DIFFERENT" &&
    comparison.stderr !== "DIFFERENT"
  );
}

function compareBaseline(baseTracker, baseHelper, candTracker, candHelper) {
  const stage = mkdtempSync(join(tmpdir(), "lvk-e0b-compat-"));
  const staged = join(stage, basename(candHelper));
  const missing = `${staged}.lvk-e0b-missing`;
  const install = (helper) => {
    copyFileSync(helper, staged);
    chmodSync(staged, 0o755);
  };
  const helperArgs = (extra) => [
    "--tracking-backend",
    "synthetic-helper",
    "--helper-executable",
    staged,
    ...extra,
  ];
  const cases = [
    ["default-face-pipeline", ["--frames", "5"]],
    ["synthetic-helper-face", helperArgs(["--frames", "5"])],
    [
      "synthetic-helper-extra-arg",
      helperArgs([
        "--helper-arg",
        "--session-result-delay-ms",
        "--helper-arg",
        "1",
        "--frames",
        "3",
      ]),
    ],
    [
      "synthetic-helper-ready-mismatch",
      helperArgs([
        "--helper-arg",
        "--session-ready-source-mediapipe",
        "--frames",
        "3",
      ]),
    ],
    [
      "synthetic-helper-launch-failure",
      [
        "--tracking-backend",
        "synthetic-helper",
        "--helper-executable",
        missing,
        "--frames",
        "3",
      ],
    ],
    [
      "helper-runtime-smoke",
      ["--helper-runtime-smoke", staged, "--frames", "3"],
    ],
  ];
  const combinations = [
    ["baseline-tracker+baseline-helper", baseTracker, baseHelper],
    ["candidate-tracker+candidate-helper", candTracker, candHelper],
    ["candidate-tracker+baseline-helper", candTracker, baseHelper],
    ["baseline-tracker+candidate-helper", baseTracker, candHelper],
  ];
  const runTracker = (tracker, argv) =>
    spawnSync(tracker, argv, {
      encoding: "buffer",
      timeout: 60000,
      windowsHide: true,
      maxBuffer: 64 * 1024 * 1024,
    });
  let allOk = true;
  let normalized = 0;
  try {
    for (const [label, argv] of cases) {
      const runs = combinations.map(([combination, tracker, helper]) => {
        install(helper);
        const result = runTracker(tracker, argv);
        if (result.error)
          fail(`compat ${label} ${combination}: could not be run`);
        return { combination, result };
      });
      const reference = runs[0].result;
      const frames = (
        reference.stdout.toString("latin1").match(MOTIONFRAME_V1_LINE) ?? []
      ).length;
      for (const { combination, result } of runs.slice(1)) {
        const comparison = compareRuns(reference, result);
        const ok = comparisonOk(comparison);
        allOk &&= ok;
        if (comparison.stdout.startsWith("equal-after")) normalized += 1;
        if (comparison.stderr.startsWith("equal-after")) normalized += 1;
        console.log(
          `${PREFIX} compat ${label} ${combination} vs baseline-tracker+baseline-helper termination=${termination(result)} termination-equal=${comparison.exitEqual ? "yes" : "no"} motionframe-stdout=${comparison.stdout} diagnostic-stderr=${comparison.stderr} stdout-bytes=${result.stdout.length} stderr-bytes=${result.stderr.length} motionframe-v1-lines=${frames}`,
        );
      }
    }
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  if (!allOk) fail("baseline/candidate Face compatibility differs");
  console.log(
    `${PREFIX} OK compat cases=${cases.length} combinations=${combinations.length - 1} normalized-comparisons=${normalized}`,
  );
}

// Checker-level regression fixtures for the comparison itself.
function runCompareSelfTest() {
  const out = (value) => Buffer.from(value, "latin1");
  const frame = (ts, yaw = 1) =>
    `{"schemaVersion":1,"timestampMs":${ts},"face":{"yaw":${yaw}}}\n`;
  const run = (stdout, stderr = "", status = 0, signal = null) => ({
    stdout: out(stdout),
    stderr: out(stderr),
    status,
    signal,
  });
  const fixtures = [
    ["identical", run(frame(1)), run(frame(1)), "raw-equal", "raw-equal", true],
    [
      "crlf-vs-lf",
      run(frame(1)),
      run(frame(1).replace("\n", "\r\n")),
      "DIFFERENT",
      "raw-equal",
      true,
    ],
    [
      "trailing-empty-line",
      run(frame(1)),
      run(`${frame(1)}\n`),
      "DIFFERENT",
      "raw-equal",
      true,
    ],
    [
      "missing-final-newline",
      run(frame(1)),
      run(frame(1).slice(0, -1)),
      "DIFFERENT",
      "raw-equal",
      true,
    ],
    [
      "field-order",
      run(frame(1)),
      run('{"timestampMs":1,"schemaVersion":1,"face":{"yaw":1}}\n'),
      "DIFFERENT",
      "raw-equal",
      true,
    ],
    [
      "timestamp-only",
      run(frame(1)),
      run(frame(2)),
      "equal-after-normalization(timestampMs)",
      "raw-equal",
      true,
    ],
    [
      "other-motionframe-number",
      run(frame(1, 1)),
      run(frame(1, 2)),
      "DIFFERENT",
      "raw-equal",
      true,
    ],
    [
      "timestamp-outside-motionframe",
      run('{"timestampMs":1}\n'),
      run('{"timestampMs":2}\n'),
      "DIFFERENT",
      "raw-equal",
      true,
    ],
    [
      "stderr-timing-value",
      run(frame(1), "[tracker] elapsedMs=5\n"),
      run(frame(1), "[tracker] elapsedMs=6\n"),
      "raw-equal",
      "DIFFERENT",
      true,
    ],
    [
      "stderr-count-in-timing-line",
      run(frame(1), "elapsedMs=5 frames=3\n"),
      run(frame(1), "elapsedMs=5 frames=4\n"),
      "raw-equal",
      "DIFFERENT",
      true,
    ],
    [
      "exit-status",
      run(frame(1), "", 0),
      run(frame(1), "", 1),
      "raw-equal",
      "raw-equal",
      false,
    ],
    [
      "terminating-signal",
      run(frame(1), "", null, null),
      run(frame(1), "", null, "SIGKILL"),
      "raw-equal",
      "raw-equal",
      false,
    ],
  ];
  for (const [label, a, b, stdout, stderr, exitEqual] of fixtures) {
    const comparison = compareRuns(a, b);
    const ok =
      comparison.stdout === stdout &&
      comparison.stderr === stderr &&
      comparison.exitEqual === exitEqual &&
      comparisonOk(comparison) ===
        (stdout !== "DIFFERENT" && stderr !== "DIFFERENT" && exitEqual);
    console.log(
      `${PREFIX} compare-self-test ${label} stdout=${comparison.stdout} stderr=${comparison.stderr} termination-equal=${comparison.exitEqual ? "yes" : "no"} ${ok ? "ok" : "FAILED"}`,
    );
    if (!ok) fail(`compare self-test: ${label} was not classified as expected`);
  }
  console.log(`${PREFIX} OK compare-self-test fixtures=${fixtures.length}`);
}

// ---------------------------------------------------------------------------
// Entry.
// ---------------------------------------------------------------------------
const args = process.argv.slice(2);
if (args[0] === "--apply-mutation") {
  applyMutation(args[1], args[2]);
  process.exit(0);
}
if (args[0] === "--g-l1") {
  runGl1(args[1], args[2]);
  process.exit(0);
}
if (args[0] === "--g-l1-self-test") {
  runGl1SelfTest();
  process.exit(0);
}
if (args[0] === "--g-l1-caller") {
  runGl1Caller(args[1], args[2], args[3], args[4]);
  process.exit(0);
}
if (args[0] === "--compare-self-test") {
  runCompareSelfTest();
  process.exit(0);
}
if (args[0] === "--accepted-residual-self-test") {
  runAcceptedResidualSelfTest();
  process.exit(0);
}
if (args[0] === "--immediate-binding-self-test") {
  runImmediateBindingSelfTest();
  process.exit(0);
}
if (args[0] === "--immediate-binding") {
  if (!args[1] || !existsSync(args[1])) {
    fail(
      "usage: --immediate-binding <cmake-build-dir> [--expect-detected MB22]",
    );
  }
  const detectAt = args.indexOf("--expect-detected");
  runImmediateBinding(args[1], detectAt >= 0 ? args[detectAt + 1] : null);
  process.exit(0);
}
if (args[0] === "--compare-baseline") {
  const paths = args.slice(1, 5).map((p) => (p ? resolve(p) : p));
  if (paths.length !== 4 || !paths.every((p) => p && existsSync(p))) {
    fail(
      "usage: --compare-baseline <baseline-tracker> <baseline-helper> <candidate-tracker> <candidate-helper>",
    );
  }
  compareBaseline(...paths);
  process.exit(0);
}
if (args[0] === "--static") {
  const rootIndex = args.indexOf("--root");
  const root = rootIndex >= 0 ? resolve(args[rootIndex + 1]) : repoRoot;
  const detectIndex = args.indexOf("--expect-detected");
  const results = runStatic(root);
  printStatic(results);
  const failed = results
    .filter((result) => !result.ok)
    .map((result) => result.id);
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
        `${PREFIX} OK mutation=${id} detected-by=${mutation.static} category="${mutation.category}" (${mutation.property})`,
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
    "usage: <posix-launch-smoke> <synthetic-helper> [--sanitized] [--tracker <lvk-tracker-core>] [--cases a,b] [--accepted-residual OD-E0b-R2-C-01] [--expect-detected <MBxx>]",
  );
}
const smoke = resolve(smokeArgument);
const helper = resolve(helperArgument);
if (!existsSync(smoke) || !existsSync(helper)) {
  fail("the smoke or the synthetic helper does not exist");
}
const sanitized = flags.includes("--sanitized");
const detectIndex = flags.indexOf("--expect-detected");
const trackerIndex = flags.indexOf("--tracker");
const casesIndex = flags.indexOf("--cases");
const acceptedIndex = flags.indexOf("--accepted-residual");
const acceptedDecision = acceptedIndex >= 0 ? flags[acceptedIndex + 1] : null;
if (acceptedIndex >= 0 && acceptedDecision !== ACCEPTED_RESIDUAL_DECISION) {
  fail(
    `--accepted-residual names no adopted decision (expected ${ACCEPTED_RESIDUAL_DECISION})`,
  );
}
const selected = casesIndex >= 0 ? flags[casesIndex + 1].split(",") : null;
const env = { ...process.env };
if (sanitized) {
  requireInstrumentedSmoke(smoke);
  env.ASAN_OPTIONS = ASAN_OPTIONS;
  env.UBSAN_OPTIONS = UBSAN_OPTIONS;
  console.log(`${PREFIX} ASAN_OPTIONS=${ASAN_OPTIONS}`);
  console.log(`${PREFIX} UBSAN_OPTIONS=${UBSAN_OPTIONS}`);
} else {
  delete env.ASAN_OPTIONS;
  delete env.UBSAN_OPTIONS;
}
if (detectIndex >= 0) {
  await runDetection(smoke, helper, env, flags[detectIndex + 1]);
} else {
  const summary = await runPositive(smoke, helper, env, selected);
  if (trackerIndex >= 0) {
    const tracker = resolve(flags[trackerIndex + 1]);
    if (!existsSync(tracker)) fail("the tracker does not exist");
    runCliExclusion(tracker, helper);
  }
  const residual = summary.residualEntries;
  const counts = `cases-passed=${summary.passed} cases-with-accepted-residual=${summary.casesWithResidual} cases-skipped=${summary.skippedCases} environment-blocked=${summary.environmentBlocked} accepted-residual-risk=${residual.length} sanitized=${sanitized ? "yes" : "no"} platform=${process.platform}`;
  if (acceptedDecision) {
    // The decision covers exactly the four recorded outcomes; anything else,
    // including their absence, fails.
    const match = matchAcceptedResidual(residual);
    if (!match.ok) {
      fail(
        `the residual outcomes do not match ${ACCEPTED_RESIDUAL_DECISION} exactly`,
        match.problems,
      );
    }
    console.log(
      `${PREFIX} ACCEPTED-RESIDUAL-RISK decision=${ACCEPTED_RESIDUAL_DECISION} outcomes=${match.matched.length} ids=${match.matched.join(",")} (owner-accepted, not a pass)`,
    );
    console.log(`${PREFIX} ACCEPTED-RESIDUAL-RISK ${counts}`);
  } else if (residual.length > 0) {
    fail(
      `${residual.length} unresolved outcome(s) without an adopted owner decision`,
      residual.map((entry) => `${entry.caseName}: ${entry.line}`),
    );
  } else {
    console.log(`${PREFIX} OK ${counts}`);
  }
}
