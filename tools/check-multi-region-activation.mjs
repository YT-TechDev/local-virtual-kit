#!/usr/bin/env node
// v0.16.0 Phase E / E6-D: activation guard for the multi-region coordinator.
// The formally qualified platform set stays empty. Windows alone is enabled
// for explicitly selected experimental development (TRACKING_SPEC section
// 20.12), which is never reported as qualification.
//
// Usage:
//   node tools/check-multi-region-activation.mjs [<lvk-tracker-core>]
//   node tools/check-multi-region-activation.mjs --static [--root <tree>] [--expect-detected <MAxx>]
//   node tools/check-multi-region-activation.mjs --apply-mutation <MAxx> <isolated-tree-root>
//   node tools/check-multi-region-activation.mjs --list-mutations
//
// Static (always): the compiled qualified-platform set is empty and pinned
// by a static_assert; the experimental set holds exactly Windows; the only
// production eligibility evidence keeps both apart and evaluates the platform
// prerequisite; the gate is main()'s first statement after the signal
// handlers and consults no environment, file, or remote input; the test seam
// is never defined for lvk-tracker-core; only the opted-in upper-body route of
// LVK Studio's Rust backend passes the dev flag; that native route selects
// MotionFrame v2 once, and nothing else does; --help does not document the
// flag. E6-D-R1 (F03):
// the dev flag is recognized only as an option token; the scanner's table of
// value-taking options equals the parser's value-consuming branches (MA-S07).
//
// Runtime (with the production binary): every directly launched
// --dev-multi-region request (no admission capability), on every host, writes exactly the fixed OD-17(b) line to stderr, nothing
// to stdout, and exits 1, even when the rest of the request names a helper
// and camera that would otherwise fail visibly; without the flag, --help is
// unchanged by the gate. E6-D-R1 (F03): the flag literal in a value position
// (--helper-arg, path-valued and other value-taking options) is not a
// request: its output equals the same vector with a neutral value in that
// position (the echoed value substituted back), so the literal keeps the
// legacy value semantics exactly; a genuine, repeated, or malformed request
// still writes only the fixed line and exits 1.
//
// E6-QW-A (AL-0) additions:
//   node tools/check-multi-region-activation.mjs --apply-prerequisite-mutation <MPxx> <isolated-tree-root>
//   node tools/check-multi-region-activation.mjs --expect-prerequisite-detected <MPxx> <lvk-windows-prerequisite-smoke>
//   node tools/check-multi-region-activation.mjs --expect-e6q-detected <MRxx> <lvk-tracking-backend-result-timeout-recovery-smoke>
//   node tools/check-multi-region-activation.mjs --ag-q-exec <suite> [--case <id> --evidence <type>] -- <command...>
//   node tools/check-multi-region-activation.mjs --ag-q-pack <evidence-dir>
//   node tools/check-multi-region-activation.mjs --ag-q-unpack-needs <evidence-dir>
//   node tools/check-multi-region-activation.mjs --ag-q <evidence-dir> [--profile <local-id>] [--require-activation]
//   node tools/check-multi-region-activation.mjs --ag-q-self-test
// MA-S02 now also pins that the host runtime prerequisite is evaluated only
// for a host in a compiled eligibility set; MA-S08 pins the Windows
// RtlGetVersion predicate; MA-S09 pins the integrated Windows qualification
// cases (T-R2-01-5, T-R2-01-7, D-R2 tests 53/54); MA-S10 pins the AG-Q CI
// wiring. --ag-q validates run-bound evidence against
// tools/ag-q-windows-manifest.json and reports AL-0 infrastructure
// (VALIDATED/FAILED) separately from full activation qualification
// (QUALIFIED/BLOCKED); it never accepts a residual risk.
//
// E6-QW-A-R2 additions:
//   node tools/check-multi-region-activation.mjs --apply-golden-mutation <MGxx> <isolated-tree-root>
//   node tools/check-multi-region-activation.mjs --expect-golden-detected <MGxx> <lvk-tracking-backend-result-timeout-recovery-smoke>
//   node tools/check-multi-region-activation.mjs --apply-transport-mutation <MTxx> <isolated-tree-root>
//   node tools/check-multi-region-activation.mjs --expect-transport-detected <MTxx> <isolated-tree-root>
// F01: the evidence transport fails closed. --ag-q-pack rejects malformed
// rows (and absent evidence) instead of dropping them; --ag-q-unpack-needs
// records damaged packed output, which --ag-q rejects; --ag-q-self-test
// drives the real pack / unpack / aggregate CLI boundary (ag-q-transport
// T01-T08) in temporary directories. F02: V1-GOLDEN is satisfied only by
// the dedicated golden suite (v1-golden: Face-only versus multi-region,
// byte for byte), never by the flag-off differential; MA-S11 pins the
// golden arms and the OpenCV-only scope of the production route.
//
// E6-QW-B1 (AL-0): the Windows 11 25H2 x64 client policy. MA-S08 pins the
// revised admission predicate. N01: the activation profiles are validated
// from structured observed evidence (the P05-P08 values of the
// windows-prerequisite suite, carried in each record's "observation"), not
// from a pass token and a numeric range: trusted producer job and status,
// exact suite / case / exit set, strict numbers, product type, edition,
// version, architecture, and verdict. Controls MP05-MP09 (predicate) and
// MN01-MN06 (evaluator; --apply-transport-mutation /
// --expect-transport-detected).
//
// Output holds fixed tokens and counts only.
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { release as osRelease, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const PREFIX = "[mr-activation-check]";
const ABORT_LINE = "[multi-region] containment unavailable; startup aborted";
const FLAG = "--dev-multi-region";
const SRC = "native/tracker-core/src";
const FILES = {
  header: `${SRC}/multi_region_coordinator.h`,
  coordinator: `${SRC}/multi_region_coordinator.cpp`,
  main: `${SRC}/main.cpp`,
  setupHeader: `${SRC}/containment_setup.h`,
  cmake: "native/tracker-core/CMakeLists.txt",
  prerequisiteHeader: `${SRC}/windows_multi_region_prerequisite.h`,
  prerequisite: `${SRC}/windows_multi_region_prerequisite.cpp`,
  recoverySmoke: `${SRC}/tracking_backend_result_timeout_recovery_smoke.cpp`,
  workflow: ".github/workflows/native-ci.yml",
  // E6-QW-B4: the startup gate and the private admission capability check.
  admissionHeader: `${SRC}/contained_tracker_admission.h`,
  admission: `${SRC}/contained_tracker_admission.cpp`,
  admissionSmoke: `${SRC}/contained_admission_smoke.cpp`,
  // The launch plans of LVK Studio, the only desktop app.
  devRoute: "apps/desktop-tauri/src-tauri/src/native_runtime/process.rs",
};

const MUTATIONS = {
  MA01: {
    property: "the compiled qualified-platform set is empty",
    static: "MA-S01",
    edits: [
      {
        file: FILES.header,
        find: 'inline constexpr std::array<ContainmentPlatform, 0>\n    kMultiRegionQualifiedPlatforms{};\nstatic_assert(kMultiRegionQualifiedPlatforms.size() == 0,\n              "E6-D is AL-0: the qualified-platform set must stay empty");\n',
        replace:
          "inline constexpr std::array<ContainmentPlatform, 1>\n    kMultiRegionQualifiedPlatforms{ContainmentPlatform::Windows};\n",
      },
    ],
  },
  MA02: {
    property: "the host prerequisite stays denied (no qualification bypass)",
    static: "MA-S02",
    edits: [
      {
        file: FILES.coordinator,
        find: "  qualification.platformPrerequisiteMet =\n      qualification.platformEligible() && hostRuntimePrerequisiteMet(host);\n",
        replace: "  qualification.platformPrerequisiteMet = true;\n",
      },
    ],
  },
  MA03: {
    property: "no environment bypass of the gate",
    static: "MA-S03",
    edits: [
      {
        file: FILES.main,
        find: "  if (requestsDevMultiRegion(argc, argv)) {\n",
        replace:
          '  if (requestsDevMultiRegion(argc, argv) && std::getenv("LVK_MULTI_REGION_FORCE") == nullptr) {\n',
      },
    ],
  },
  MA04: {
    property: "the gate is decided before anything else in main()",
    static: "MA-S03",
    edits: [
      {
        file: FILES.main,
        find: "  std::signal(SIGTERM, handleStopSignal);\n\n",
        replace:
          '  std::signal(SIGTERM, handleStopSignal);\n  if (argc == 2 && std::string(argv[1]) == "--capabilities") {\n    return 0;\n  }\n\n',
      },
    ],
  },
  MA05: {
    property: "the production tracker never enables the test seam",
    static: "MA-S04",
    edits: [
      {
        file: FILES.cmake,
        find: "target_compile_definitions(lvk-multi-region-coordinator-smoke PRIVATE LVK_HELPER_LIFECYCLE_TEST_SEAM=1)\n",
        replace:
          "target_compile_definitions(lvk-multi-region-coordinator-smoke PRIVATE LVK_HELPER_LIFECYCLE_TEST_SEAM=1)\ntarget_compile_definitions(lvk-tracker-core PRIVATE LVK_HELPER_LIFECYCLE_TEST_SEAM=1)\n",
      },
    ],
  },
  MA06: {
    property: "a non-Contained decision never reaches the coordinator",
    static: "MA-S03",
    edits: [
      {
        file: FILES.main,
        find: '    if (!gate.decision.has_value()) {\n      std::cerr << lvk::tracker::kContainmentStartupAbortDiagnostic << "\\n";\n      return lvk::tracker::kContainmentStartupAbortExitCode;\n    }\n',
        replace: "",
      },
    ],
  },
  MA07: {
    property:
      "the dev flag is recognized only as an option token (no lexical argv scan)",
    static: "MA-S07",
    edits: [
      {
        file: FILES.main,
        find: "    if (trackerOptionTakesValue(argument)) {\n      ++argIndex;  // the option's value: never an option token\n    }\n",
        replace: "",
      },
    ],
  },
  // E6-QW-A negative controls (static intended assertions).
  MA08: {
    property:
      "the production prerequisite entry is the predicate (never always true)",
    static: "MA-S08",
    edits: [
      {
        file: FILES.prerequisite,
        find: "  return evaluateWindowsMultiRegionPrerequisite(\n             observeWindowsVersion(), windowsBuildCapabilities()) ==\n         WindowsPrerequisiteVerdict::Met;\n",
        replace: "  return true;\n",
      },
    ],
  },
  MA09: {
    property: "no override input feeds the prerequisite",
    static: "MA-S08",
    edits: [
      {
        file: FILES.prerequisite,
        find: "bool windowsMultiRegionPrerequisiteMet() noexcept {\n",
        replace:
          'bool windowsMultiRegionPrerequisiteMet() noexcept {\n  if (std::getenv("LVK_WINDOWS_PREREQUISITE_OVERRIDE") != nullptr) return true;\n',
      },
    ],
  },
  MA10: {
    property: "the prerequisite test seam never leaks into production",
    static: "MA-S08",
    edits: [
      {
        file: FILES.prerequisiteHeader,
        find: "#if defined(LVK_HELPER_LIFECYCLE_TEST_SEAM) && defined(_WIN32)\nnamespace windows_prerequisite_test_seam {",
        replace:
          "#if defined(_WIN32)\nnamespace windows_prerequisite_test_seam {",
      },
    ],
  },
  MA11: {
    property: "the T-R2-01-7 JobListFailure case is present",
    static: "MA-S09",
    edits: [
      {
        file: FILES.recoverySmoke,
        find: '  if (name == "t-r2-01-7") return caseE6qJobListFailure(selfPath);\n',
        replace: "",
      },
    ],
  },
  MA12: {
    property: "a READY failure never substitutes for the JobListFailure",
    static: "MA-S09",
    edits: [
      {
        file: FILES.recoverySmoke,
        find: "  test_seam::setNextWindowsAttributeListFault(\n      test_seam::WindowsAttributeListFault::JobListFailure, CleanupLane::Face);\n",
        replace: "  test_seam::setNextReadyWaitException(CleanupLane::Face);\n",
      },
    ],
  },
  MA13: {
    property: "the parent is killed only after gen-2 is reached",
    static: "MA-S09",
    edits: [
      {
        file: FILES.recoverySmoke,
        find: '    DWORD written = 0;\n    WriteFile(parent.input, "go\\n", 3, &written, nullptr);\n',
        replace:
          '    TerminateProcess(parent.process, 9);\n    DWORD written = 0;\n    WriteFile(parent.input, "go\\n", 3, &written, nullptr);\n',
      },
    ],
  },
  MA14: {
    property: "tests 53/54 require exact release evidence",
    static: "MA-S09",
    edits: [
      {
        file: FILES.recoverySmoke,
        find: "  expect(s.compromisedChildren == 1 && s.releasedChildren == 1 &&\n             s.exitAdmitted && facePendingChildren() == 0,\n",
        replace: "  expect(s.exitAdmitted,\n",
      },
    ],
  },
  MA15: {
    property: "the AG-Q aggregation needs every producer job",
    static: "MA-S10",
    edits: [
      {
        file: FILES.workflow,
        find: "      - windows-qualification\n",
        replace: "",
      },
    ],
  },
  MA16: {
    property: "no v2 or private field reaches the coordinator (v1 only)",
    static: "MA-S06",
    edits: [
      {
        file: FILES.coordinator,
        find: '#include "windows_multi_region_prerequisite.h"\n',
        replace:
          '#include "windows_multi_region_prerequisite.h"\nconstexpr const char* kLeakedField = "upperBody";\n',
      },
    ],
  },
  // E6-QW-A-R2 (F02).
  MA17: {
    property: "the v1 golden compares the arms' raw bytes",
    static: "MA-S11",
    edits: [
      {
        file: FILES.recoverySmoke,
        find: '  goldenExpect(!faceOnly.out.empty() && faceOnly.out == multi.out, "G-BYTES",\n',
        replace:
          '  goldenExpect(!faceOnly.out.empty() &&\n                   faceOnly.out.size() == multi.out.size(), "G-BYTES",\n',
      },
    ],
  },
  MA18: {
    property:
      "an OpenCV-off build has no multi-region route (golden not applicable)",
    static: "MA-S11",
    edits: [
      {
        file: FILES.main,
        find: '  std::cerr << "--dev-multi-region requires OpenCV camera support, which is "\n               "not enabled in this build.\\n";\n  return 1;\n',
        replace:
          '  std::cerr << "--dev-multi-region requires OpenCV camera support, which is "\n               "not enabled in this build.\\n";\n  return 0;\n',
      },
    ],
  },
  // E6-QW-B4 negative controls (static intended assertions, MA-S12).
  MA19: {
    property:
      "admission evidence is examined only after eligibility and the prerequisite",
    static: "MA-S12",
    edits: [
      {
        file: FILES.admission,
        find: "  if (!qualification.platformEligible() ||\n      !qualification.platformPrerequisiteMet) {\n",
        replace: "  if (false) {\n",
      },
    ],
  },
  MA20: {
    property: "no environment value grants admission",
    static: "MA-S12",
    edits: [
      {
        file: FILES.admission,
        find: "  std::size_t index = 0;\n  const ContainedAdmissionVerdict located = locateCapability(arguments, index);\n",
        replace:
          '  if (std::getenv("LVK_CONTAINED_ADMISSION") != nullptr) return ContainedAdmissionVerdict::Admitted;\n  std::size_t index = 0;\n  const ContainedAdmissionVerdict located = locateCapability(arguments, index);\n',
      },
    ],
  },
  MA21: {
    property: "an unsignaled capability is denied without waiting",
    static: "MA-S12",
    edits: [
      {
        file: FILES.admission,
        find: "    const DWORD wait = WaitForSingleObject(handle, 0);\n",
        replace:
          "    const DWORD wait = WaitForSingleObject(handle, INFINITE);\n",
      },
    ],
  },
  MA22: {
    property: "the capability must be restricted to exactly SYNCHRONIZE",
    static: "MA-S12",
    edits: [
      {
        file: FILES.admission,
        find: "  } else if (basic.grantedAccess != SYNCHRONIZE) {\n",
        replace: "  } else if ((basic.grantedAccess & SYNCHRONIZE) == 0) {\n",
      },
    ],
  },
  // Negative controls of the approved launch path (MA-S05). Their isolated
  // trees also need `apps`.
  MA23: {
    property: "the webview never names the dev flag",
    static: "MA-S05",
    edits: [
      {
        file: "apps/desktop-tauri/src/runtime/nativeRuntime.ts",
        find: '  start: "native_runtime_start",\n',
        replace:
          '  start: "native_runtime_start",\n  startArgument: "--dev-multi-region",\n',
      },
    ],
  },
  MA24: {
    property: "the face-only camera plan never carries the dev flag",
    static: "MA-S05",
    edits: [
      {
        file: FILES.devRoute,
        find: "        args.extend(NATIVE_CAMERA_TRACKING_ARGS.map(OsString::from));\n",
        replace:
          "        args.extend(NATIVE_CAMERA_TRACKING_ARGS.map(OsString::from));\n        args.push(NATIVE_UPPER_BODY_ARG.into());\n",
      },
    ],
  },
  MA25: {
    property: "the launch path of the retired Electron app stays closed",
    static: "MA-S05",
    edits: [
      {
        file: "apps/desktop/src/main/upperBodyDevelopmentRoute.ts",
        create: 'export const args = ["--dev-multi-region"];\n',
      },
    ],
  },
  MA26: {
    property: "the face-only camera plan never spells out the dev flag",
    static: "MA-S05",
    edits: [
      {
        file: FILES.devRoute,
        find: "        args.extend(NATIVE_CAMERA_TRACKING_ARGS.map(OsString::from));\n",
        replace:
          '        args.extend(NATIVE_CAMERA_TRACKING_ARGS.map(OsString::from));\n        args.push("--dev-multi-region".into());\n',
      },
    ],
  },
};

function fail(message) {
  console.error(`${PREFIX} FAILED: ${message}`);
  process.exit(1);
}

function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, " ");
}

// A Rust source without its `mod tests`, which ends at the first `}` that
// starts a line (rustfmt). Nothing is removed if there is no such module, and
// what follows it always stays.
function withoutRustTests(text) {
  return text.replace(/^#\[cfg\(test\)\]\nmod tests \{\n[\s\S]*?^\}$/m, "");
}

function functionBody(text, signature) {
  const start = text.indexOf(signature);
  if (start < 0) return null;
  const open = text.indexOf("{", start);
  let depth = 0;
  for (let i = open; i >= 0 && i < text.length; i += 1) {
    const c = text[i];
    if (c === '"') {
      i += 1;
      while (i < text.length && text[i] !== '"') {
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

function listFiles(dir, out = [], recursive = true) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory() && !recursive) continue;
    if (
      entry.isDirectory() &&
      ["node_modules", "dist", "build", "out", "release", ".turbo"].includes(
        entry.name,
      )
    ) {
      continue;
    }
    const path = join(dir, entry.name);
    if (entry.isDirectory()) listFiles(path, out);
    else if (
      /\.(c|cc|cpp|h|hpp|rs|ts|tsx|js|mjs|cjs|json|ya?ml|toml|bat|cmd|ps1|sh)$/.test(
        entry.name,
      )
    ) {
      out.push(path);
    }
  }
  return out;
}

function runStatic(root) {
  const read = (rel) =>
    existsSync(join(root, rel))
      ? readFileSync(join(root, rel), "utf8").replaceAll("\r\n", "\n")
      : "";
  const header = stripComments(read(FILES.header));
  const coordinator = stripComments(read(FILES.coordinator));
  const main = stripComments(read(FILES.main));
  const cmake = read(FILES.cmake);
  const results = [];
  const check = (id, name, ok, detail = "") =>
    results.push({ id, name, ok: Boolean(ok), detail });

  // MA-S01: the qualified set is empty, pinned by a static_assert, and is the
  // only qualification source; the separate experimental set is exactly
  // Windows.
  check(
    "MA-S01",
    "qualified-set-empty",
    /inline constexpr std::array<ContainmentPlatform, 0>\s+kMultiRegionQualifiedPlatforms\{\};/.test(
      header,
    ) &&
      /static_assert\(kMultiRegionQualifiedPlatforms\.size\(\) == 0,/.test(
        header,
      ) &&
      header.split("kMultiRegionQualifiedPlatforms").length - 1 === 2 &&
      coordinator.split("kMultiRegionQualifiedPlatforms").length - 1 === 1 &&
      /inline constexpr std::array<ContainmentPlatform, 1>\s+kMultiRegionExperimentalPlatforms\{ContainmentPlatform::Windows\};/.test(
        header,
      ) &&
      header.split("kMultiRegionExperimentalPlatforms").length - 1 === 1 &&
      coordinator.split("kMultiRegionExperimentalPlatforms").length - 1 === 1,
  );

  // MA-S02: the production eligibility evidence reports set memberships
  // separately and evaluates the runtime prerequisite only for an eligible
  // host; no environment, file, registry, or remote input feeds it.
  const host = functionBody(
    coordinator,
    "ContainmentQualification multiRegionQualificationForHost() noexcept",
  );
  const hostPrerequisite = functionBody(
    coordinator,
    "bool hostRuntimePrerequisiteMet(ContainmentPlatform platform) noexcept",
  );
  check(
    "MA-S02",
    "host-eligibility-evidence",
    host !== null &&
      hostPrerequisite !== null &&
      host.replace(/\s+/g, " ").trim() ===
        "ContainmentQualification qualification; const ContainmentPlatform host = hostContainmentPlatform(); qualification.platformQualified = isMultiRegionQualifiedPlatform(host); qualification.platformExperimental = isMultiRegionExperimentalPlatform(host); qualification.platformPrerequisiteMet = qualification.platformEligible() && hostRuntimePrerequisiteMet(host); return qualification;" &&
      hostPrerequisite.replace(/\s+/g, " ").trim() ===
        "switch (platform) { case ContainmentPlatform::Windows: return windowsMultiRegionPrerequisiteMet(); case ContainmentPlatform::Linux: case ContainmentPlatform::MacOS: case ContainmentPlatform::Unsupported: return false; } return false;" &&
      coordinator.split("platformPrerequisiteMet =").length - 1 === 1 &&
      !/getenv|_wgetenv|GetEnvironmentVariable|fopen|ifstream|RegOpenKey|RegGetValue|socket|connect\s*\(/.test(
        header +
          coordinator +
          stripComments(read(FILES.prerequisiteHeader)) +
          stripComments(read(FILES.prerequisite)),
      ),
  );

  // MA-S03: the gate is main()'s first statement after the signal handlers,
  // with the exact decision call; Rejected exits with the fixed line before
  // runDevMultiRegion; nothing in main consults the environment for it.
  const mainBody = functionBody(main, "int main(int argc, char *argv[])") ?? "";
  // E6-QW-B4: the gate goes through establishAdmittedMultiRegionDecision,
  // which decides eligibility first and is pinned by MA-S12.
  const gate =
    'if (requestsDevMultiRegion(argc, argv)) { std::vector<char *> arguments(argv, argv + argc); const lvk::tracker::MultiRegionStartupGate gate = lvk::tracker::establishAdmittedMultiRegionDecision( lvk::tracker::multiRegionQualificationForHost(), arguments); if (!gate.decision.has_value()) { std::cerr << lvk::tracker::kContainmentStartupAbortDiagnostic << "\\n"; return lvk::tracker::kContainmentStartupAbortExitCode; } return runDevMultiRegion(static_cast<int>(arguments.size()), arguments.data(), *gate.decision); }';
  const flat = mainBody.replace(/\s+/g, " ").trim();
  check(
    "MA-S03",
    "gate-first",
    flat.startsWith(
      `std::signal(SIGINT, handleStopSignal); std::signal(SIGTERM, handleStopSignal); ${gate}`,
    ) &&
      main.split("runDevMultiRegion(").length - 1 === 2 &&
      main.split("establishContainmentDecision(").length - 1 === 0 &&
      main.split("establishAdmittedMultiRegionDecision(").length - 1 === 1 &&
      !/getenv|_wgetenv|GetEnvironmentVariable/.test(main),
  );

  // MA-S04: the test seam is never defined for the production target, and
  // every seam symbol in the coordinator sits under the seam guard.
  const trackerAt = cmake.indexOf("add_executable(lvk-tracker-core\n");
  const tracker =
    trackerAt >= 0 ? cmake.slice(trackerAt, cmake.indexOf(")", trackerAt)) : "";
  check(
    "MA-S04",
    "no-production-seam",
    tracker.length > 0 &&
      !/LVK_HELPER_LIFECYCLE_TEST_SEAM/.test(tracker) &&
      !/target_compile_definitions\(\s*lvk-tracker-core[^)]*LVK_HELPER_LIFECYCLE_TEST_SEAM/.test(
        cmake,
      ) &&
      !/add_compile_definitions\([^)]*LVK_HELPER_LIFECYCLE_TEST_SEAM/.test(
        cmake,
      ) &&
      !/multi_region_coordinator_smoke\.cpp|pose_lane_worker_smoke\.cpp/.test(
        tracker,
      ),
  );

  // MA-S05: only the opted-in upper-body route of LVK Studio passes the dev
  // flag, and only in its launch plan in the Rust backend, through one
  // constant. Outside its tests that file spells the flag out only in the
  // definition of the constant. No other file of the app (its webview
  // included), Web Preview, a package, a script, or the configuration at the
  // repository root names it, and neither does any other desktop app.
  const offenders = [
    ...["apps", "packages", "scripts"].flatMap((dir) =>
      listFiles(join(root, dir)),
    ),
    ...listFiles(root, [], false),
  ]
    .map((file) => relative(root, file).replaceAll("\\", "/"))
    .filter(
      (rel) =>
        rel !== FILES.devRoute &&
        /dev-multi-region|NATIVE_UPPER_BODY_ARG/.test(read(rel)),
    );
  // An isolated tree without the apps (the native negative-control archives)
  // has no route to check.
  const studioRoute = stripComments(read(FILES.devRoute));
  const studioRoutePlan = functionBody(
    studioRoute,
    "fn native_camera_upper_body(",
  );
  const studioRouteLiterals =
    withoutRustTests(read(FILES.devRoute)).split("dev-multi-region").length - 1;
  const studioRouteOk =
    !existsSync(join(root, "apps")) ||
    (studioRoute.includes(
      'pub const NATIVE_UPPER_BODY_ARG: &str = "--dev-multi-region";',
    ) &&
      studioRouteLiterals === 1 &&
      studioRoute.split("NATIVE_UPPER_BODY_ARG").length - 1 === 2 &&
      (studioRoutePlan ?? "").split("NATIVE_UPPER_BODY_ARG").length - 1 === 1);
  check(
    "MA-S05",
    "dev-route-only-wiring",
    offenders.length === 0 && studioRouteOk,
    `offending-files=${offenders.length} approved-route=${studioRouteOk ? "ok" : "changed"}`,
  );

  // MA-S06: the output version defaults to V1 and the coordinator fixes it
  // once per run. The only production selection is main.cpp's contained
  // development route, once, as a constant V2; the legacy loop never names a
  // version. The dev flag is not documented in --help.
  const versionUsers = existsSync(join(root, SRC))
    ? readdirSync(join(root, SRC)).filter(
        (name) =>
          /\.(cpp|h)$/.test(name) &&
          /MotionFrameOutputVersion|outputVersion|writeMotionFrameV2Json/.test(
            stripComments(readFileSync(join(root, SRC, name), "utf8")),
          ),
      )
    : [];
  const allowedVersionUsers = new Set([
    "motion_frame_writer.h",
    "motion_frame_writer.cpp",
    "multi_region_coordinator.h",
    "multi_region_coordinator.cpp",
    "multi_region_coordinator_smoke.cpp",
    "main.cpp",
  ]);
  const devRunner =
    functionBody(main, "int runDevMultiRegion(int argc, char *argv[],") ?? "";
  const v2Selection =
    "run.outputVersion = lvk::tracker::MotionFrameOutputVersion::V2;";
  const usage =
    functionBody(main, "void printUsage(std::ostream &output)") ?? "";
  check(
    "MA-S06",
    "v1-default-v2-dev-route-undocumented",
    !/"upperBody|schemaVersion/.test(coordinator) &&
      header.split("outputVersion").length - 1 === 1 &&
      header.includes(
        "MotionFrameOutputVersion outputVersion = MotionFrameOutputVersion::V1;",
      ) &&
      coordinator.split("options.outputVersion").length - 1 === 1 &&
      coordinator.includes("outputVersion_(options.outputVersion)") &&
      coordinator.includes("const MotionFrameOutputVersion outputVersion_;") &&
      versionUsers.every((name) => allowedVersionUsers.has(name)) &&
      devRunner.split(v2Selection).length - 1 === 1 &&
      main.split("outputVersion").length - 1 === 1 &&
      main.split("MotionFrameOutputVersion").length - 1 === 1 &&
      !main.includes("writeMotionFrameV2Json") &&
      usage.length > 0 &&
      !usage.includes("dev-multi-region") &&
      !usage.includes("dev-pose"),
  );
  // MA-S07 (E6-D-R1 F03): one grammar. The scanner's value-taking table is
  // exactly the set of options whose parseTrackerOptions branch consumes the
  // next argv element (`||`-joined names share their branch), and the
  // scanner skips that value before looking at the next token.
  const parser = functionBody(
    main,
    "bool parseTrackerOptions(int argc, char *argv[], TrackerOptions &options)",
  );
  const parserValueOptions = new Set();
  if (parser !== null) {
    // Branch conditions only (`if (argument == ...` or `|| argument == ...`),
    // never a use of `argument` inside a branch body.
    const literals = [
      ...parser.matchAll(/(?:if \(|\|\|\s*)argument == "(--[a-z0-9-]+)"/g),
    ];
    const consumes = new Array(literals.length).fill(false);
    for (let i = literals.length - 1; i >= 0; i -= 1) {
      const from = literals[i].index + literals[i][0].length;
      const to =
        i + 1 < literals.length ? literals[i + 1].index : parser.length;
      const gap = parser.slice(from, to);
      // A `||`-joined name shares the next name's branch.
      consumes[i] = /^\s*(\|\|\s*)?$/.test(gap)
        ? consumes[i + 1]
        : /\+\+argIndex/.test(gap);
    }
    literals.forEach((m, i) => {
      if (consumes[i]) parserValueOptions.add(m[1]);
    });
  }
  const tableMatch = main.match(
    /constexpr const char \*kTrackerValueOptions\[\] = \{([\s\S]*?)\};/,
  );
  const tableOptions = tableMatch
    ? [...tableMatch[1].matchAll(/"(--[a-z0-9-]+)"/g)].map((m) => m[1])
    : [];
  const scanner = functionBody(
    main,
    "bool requestsDevMultiRegion(int argc, char *argv[])",
  );
  const scanFlat = (scanner ?? "").replace(/\s+/g, " ");
  check(
    "MA-S07",
    "option-aware-flag-detection",
    parser !== null &&
      tableOptions.length > 0 &&
      new Set(tableOptions).size === tableOptions.length &&
      tableOptions.length === parserValueOptions.size &&
      tableOptions.every((option) => parserValueOptions.has(option)) &&
      scanFlat.includes(
        "if (argument == kDevMultiRegionFlag) { return true; } if (trackerOptionTakesValue(argument)) { ++argIndex;",
      ) &&
      main.split("requestsDevMultiRegion(").length - 1 === 3,
    `table=${tableOptions.length} parser=${parserValueOptions.size}`,
  );

  // MA-S08 (E6-QW-A): the Windows runtime prerequisite predicate. One
  // RtlGetVersion observation from the already loaded ntdll.dll, a
  // zero-initialized RTL_OSVERSIONINFOEXW with its size set, the pinned
  // decision order and client policy (x64 build, workstation, exactly 10.0,
  // build >= 26200; server and domain controller rejected at any build), no
  // manifest-dependent API, no override input, the test seam only under its
  // guard, and only the coordinator (inside hostRuntimePrerequisiteMet)
  // calls the production entry.
  const preH = stripComments(read(FILES.prerequisiteHeader));
  const preC = stripComments(read(FILES.prerequisite));
  const flatOf = (text) => (text ?? "").replace(/\s+/g, " ").trim();
  const evaluateBody = flatOf(
    functionBody(
      preC,
      "WindowsPrerequisiteVerdict evaluateWindowsMultiRegionPrerequisite(",
    ),
  );
  const entryBody = flatOf(
    functionBody(preC, "bool windowsMultiRegionPrerequisiteMet() noexcept"),
  );
  const capabilitiesBody = flatOf(
    functionBody(
      preC,
      "WindowsBuildCapabilities windowsBuildCapabilities() noexcept",
    ),
  );
  const seamGuard =
    "#if defined(LVK_HELPER_LIFECYCLE_TEST_SEAM) && defined(_WIN32)";
  const seamScoped = (text) => {
    const at = text.indexOf(seamGuard);
    if (at < 0 || text.split(seamGuard).length - 1 !== 1) return false;
    const end = text.indexOf("#endif", at);
    const uses = [...text.matchAll(/windows_prerequisite_test_seam/g)].map(
      (m) => m.index,
    );
    return uses.length > 0 && uses.every((i) => i > at && i < end);
  };
  const entryCallers = [];
  const srcDir = join(root, SRC);
  if (existsSync(srcDir)) {
    for (const name of readdirSync(srcDir)) {
      if (!/\.(cpp|h)$/.test(name)) continue;
      const text = stripComments(readFileSync(join(srcDir, name), "utf8"));
      if (
        /windowsMultiRegionPrerequisiteMet\s*\(|evaluateWindowsMultiRegionPrerequisite\s*\(|observeWindowsVersion\s*\(/.test(
          text,
        )
      ) {
        entryCallers.push(name);
      }
    }
  }
  const allowedCallers = new Set([
    "windows_multi_region_prerequisite.h",
    "windows_multi_region_prerequisite.cpp",
    "windows_multi_region_prerequisite_smoke.cpp",
    "multi_region_coordinator.cpp",
    // The coordinator qualification smoke records the host observation next
    // to the denied route (activation case).
    "multi_region_coordinator_smoke.cpp",
    // E6-QW-B4: the admission qualification target's host-prerequisite
    // tracker role composes the real predicate with the gate.
    "contained_admission_smoke.cpp",
  ]);
  const prereqSmokeAt = cmake.indexOf(
    "add_executable(lvk-windows-prerequisite-smoke",
  );
  const winBlockAt = cmake.lastIndexOf("if(WIN32)", prereqSmokeAt);
  check(
    "MA-S08",
    "windows-prerequisite-predicate",
    evaluateBody ===
      "if (!capabilities.x64) { return WindowsPrerequisiteVerdict::ArchitectureUnsupported; } if (!capabilities.sdkJobList) { return WindowsPrerequisiteVerdict::SdkCapabilityMissing; } if (!observation.apiResolved) { return WindowsPrerequisiteVerdict::ApiUnavailable; } if (!observation.queried || observation.status != 0) { return WindowsPrerequisiteVerdict::QueryFailed; } if (observation.platformId != kWindowsPlatformWin32Nt) { return WindowsPrerequisiteVerdict::NotNtPlatform; } if (observation.productType == kWindowsProductServer) { return WindowsPrerequisiteVerdict::ServerProduct; } if (observation.productType == kWindowsProductDomainController) { return WindowsPrerequisiteVerdict::DomainControllerProduct; } if (observation.productType != kWindowsProductWorkstation) { return WindowsPrerequisiteVerdict::UnknownProductType; } if (observation.build == 0) { return WindowsPrerequisiteVerdict::ZeroBuild; } if (observation.major != kWindowsClientMajor || observation.minor != kWindowsClientMinor) { return WindowsPrerequisiteVerdict::UnsupportedVersion; } if (observation.build < kWindowsClientMinimumBuild) { return WindowsPrerequisiteVerdict::BelowClientMinimum; } return WindowsPrerequisiteVerdict::Met;" &&
      entryBody ===
        "#ifdef _WIN32 return evaluateWindowsMultiRegionPrerequisite( observeWindowsVersion(), windowsBuildCapabilities()) == WindowsPrerequisiteVerdict::Met; #else return false; #endif" &&
      capabilitiesBody ===
        "WindowsBuildCapabilities capabilities; #if defined(_WIN32) && defined(_M_X64) && !defined(_M_ARM64EC) capabilities.x64 = true; #endif #if defined(_WIN32) && defined(PROC_THREAD_ATTRIBUTE_JOB_LIST) capabilities.sdkJobList = true; #endif return capabilities;" &&
      preH.includes("bool x64 = false;") &&
      preH.includes("bool sdkJobList = false;") &&
      preH.includes(
        "inline constexpr std::uint32_t kWindowsClientMajor = 10;",
      ) &&
      preH.includes(
        "inline constexpr std::uint32_t kWindowsClientMinor = 0;",
      ) &&
      preH.includes(
        "inline constexpr std::uint32_t kWindowsClientMinimumBuild = 26200;",
      ) &&
      preH.includes(
        "inline constexpr std::uint32_t kWindowsPlatformWin32Nt = 2;",
      ) &&
      preH.includes(
        "inline constexpr std::uint8_t kWindowsProductWorkstation = 1;",
      ) &&
      preH.includes(
        "inline constexpr std::uint8_t kWindowsProductDomainController = 2;",
      ) &&
      preH.includes(
        "inline constexpr std::uint8_t kWindowsProductServer = 3;",
      ) &&
      flatOf(preC).includes(
        'const HMODULE ntdll = GetModuleHandleW(L"ntdll.dll"); if (ntdll == nullptr) { return nullptr; } const FARPROC address = GetProcAddress(ntdll, "RtlGetVersion");',
      ) &&
      flatOf(preC).includes(
        "RTL_OSVERSIONINFOEXW info; std::memset(&info, 0, sizeof(info)); info.dwOSVersionInfoSize = sizeof(info);",
      ) &&
      !/LoadLibrary|GetVersionEx|VerifyVersionInfo|VersionHelpers|IsWindows\w*OrGreater|getenv|_wgetenv|GetEnvironmentVariable|RegOpenKey|RegGetValue|RegQueryValue|fopen|ifstream|_wfopen|CreateFile/.test(
        preH + preC,
      ) &&
      seamScoped(preH) &&
      seamScoped(preC) &&
      entryCallers.every((name) => allowedCallers.has(name)) &&
      coordinator.split("windowsMultiRegionPrerequisiteMet(").length - 1 ===
        1 &&
      tracker.includes("src/windows_multi_region_prerequisite.cpp") &&
      !tracker.includes("windows_multi_region_prerequisite_smoke.cpp") &&
      prereqSmokeAt > 0 &&
      winBlockAt > 0 &&
      cmake.indexOf("endif()", winBlockAt) > prereqSmokeAt &&
      cmake.includes(
        "target_compile_definitions(lvk-windows-prerequisite-smoke PRIVATE LVK_HELPER_LIFECYCLE_TEST_SEAM=1)",
      ),
    `callers=${entryCallers.length}`,
  );

  // MA-S09 (E6-QW-A): the integrated Windows qualification cases exist and
  // keep their intended assertions: four cases dispatched; T-R2-01-7 arms a
  // JobListFailure (never a READY failure) and asserts no CreateProcess;
  // T-R2-01-5 kills the parent only after gen-2 is reached and confirmed
  // alive, with exact handles and one deadline, never a process-name search;
  // tests 53/54 assert exact release before the admitted exit.
  const recovery = stripComments(read(FILES.recoverySmoke));
  const e6qAt = recovery.indexOf(
    'constexpr const char* kWindowsE6qArg = "--windows-e6q";',
  );
  const e6qGuardAt = recovery.lastIndexOf(seamGuard, e6qAt);
  const e6q = e6qAt >= 0 ? recovery.slice(e6qAt) : "";
  const jobList = flatOf(
    functionBody(e6q, "int caseE6qJobListFailure(const std::string& selfPath)"),
  );
  const block =
    functionBody(
      e6q,
      "int caseE6qReplacementBlock(const std::string& selfPath)",
    ) ?? "";
  const coordinatorCase = flatOf(
    functionBody(
      e6q,
      "int caseE6qCoordinatorReplacement(const std::string& selfPath, bool test54)",
    ),
  );
  const killAt = block.indexOf("TerminateProcess(parent.process");
  const dispatch = flatOf(
    functionBody(
      e6q,
      "int runE6qCase(const std::string& selfPath, const std::string& name)",
    ),
  );
  const casesTable = recovery.match(
    /const char\* const kE6qCases\[\] = \{([^}]*)\};/,
  );
  check(
    "MA-S09",
    "windows-e6q-cases",
    e6qAt > 0 &&
      e6qGuardAt > 0 &&
      recovery.indexOf("#endif", e6qGuardAt) > e6qAt &&
      casesTable !== null &&
      flatOf(casesTable[1]) ===
        '"t-r2-01-5", "t-r2-01-7", "test-53", "test-54"' &&
      dispatch.includes(
        'if (name == "t-r2-01-5") return caseE6qReplacementBlock(selfPath);',
      ) &&
      dispatch.includes(
        'if (name == "t-r2-01-7") return caseE6qJobListFailure(selfPath);',
      ) &&
      dispatch.includes(
        'if (name == "test-53") return caseE6qCoordinatorReplacement(selfPath, false);',
      ) &&
      dispatch.includes(
        'if (name == "test-54") return caseE6qCoordinatorReplacement(selfPath, true);',
      ) &&
      jobList.includes(
        "test_seam::setNextWindowsAttributeListFault( test_seam::WindowsAttributeListFault::JobListFailure, CleanupLane::Face);",
      ) &&
      jobList.includes("expect(createAttempts == 0 &&") &&
      jobList.includes("kRecoveryFailedLaunchFailureLine") &&
      jobList.includes("backend.testOnlyRemainingRecoveryBudget() == 0") &&
      jobList.includes("HelperLaunchIntegrity::FailedBeforeChild") &&
      !/setNextReadyWaitException|ExitBeforeReady|exit-before-ready|setNextWindowsJobMembershipFault/.test(
        jobList,
      ) &&
      block.split("TerminateProcess(parent.process").length - 1 === 1 &&
      killAt > block.indexOf('awaitE6qParentLine(parent, "replacement "') &&
      killAt >
        block.indexOf("WaitForSingleObject(gen2, 200) == WAIT_TIMEOUT") &&
      block.indexOf('awaitE6qParentLine(parent, "replacement "') > 0 &&
      block.includes("inHostJob(gen2, hostJob)") &&
      block.includes("std::chrono::milliseconds(kE6qContainmentDeadlineMs)") &&
      /constexpr int kE6qContainmentDeadlineMs = 2000;/.test(e6q) &&
      !/CreateToolhelp32Snapshot|Process32First|Process32Next|EnumProcesses|QueryFullProcessImageName/.test(
        e6q,
      ) &&
      coordinatorCase.includes(
        "expect(s.compromisedChildren == 1 && s.releasedChildren == 1 && s.exitAdmitted && facePendingChildren() == 0,",
      ) &&
      coordinatorCase.includes(
        "expect(gE6q.released && !gE6q.eeBeforeRelease &&",
      ),
  );

  // MA-S11 (E6-QW-A-R2, F02): the MotionFrame v1 golden. The production
  // multi-region route exists only with OpenCV (runDevMultiRegion refuses
  // without it), so the golden is OpenCV-only and an OpenCV-off build is not
  // applicable, never passed. The Face-only arm is main.cpp's frame-helper
  // loop writing to std::cout; the multi-region arm runs the coordinator
  // with the same Face backend class and configuration (authorized by the
  // decision), the production capture owner, and std::cout; the driver
  // compares the arms' raw stdout bytes and runs three Pose conditions.
  const devRoute = flatOf(
    functionBody(main, "int runDevMultiRegion(int argc, char *argv[],"),
  );
  const elseAt = devRoute.indexOf("#else");
  const goldenAt = e6q.indexOf(
    'constexpr const char* kWindowsE6qGoldenArg = "--windows-e6q-golden";',
  );
  const golden = goldenAt >= 0 ? e6q.slice(goldenAt) : "";
  const faceArm = flatOf(
    functionBody(
      golden,
      "int runGoldenFaceOnlyArm(const std::string& selfPath)",
    ),
  );
  const multiArm = flatOf(
    functionBody(
      golden,
      "int runGoldenMultiRegionArm(const std::string& selfPath,",
    ),
  );
  const goldenCase = flatOf(
    functionBody(
      golden,
      "int caseGolden(const std::string& selfPath, const char* name,",
    ),
  );
  const goldenTable = recovery.match(
    /const char\* const kE6qGoldenCases\[\] = \{([^}]*)\};/,
  );
  check(
    "MA-S11",
    "v1-golden",
    devRoute.startsWith("TrackerOptions options;") &&
      devRoute.includes("#if LVK_HAS_OPENCV_CAMERA") &&
      elseAt >
        devRoute.indexOf("createPreparedCoordinatorCapture(*cameraSource)") &&
      devRoute
        .slice(elseAt)
        .includes(
          'std::cerr << "--dev-multi-region requires OpenCV camera support, which is " "not enabled in this build.\\n"; return 1; #endif',
        ) &&
      goldenAt > 0 &&
      goldenTable !== null &&
      flatOf(goldenTable[1]) ===
        '"golden-pose-available", "golden-pose-ordinary-failure", "golden-pose-varying"' &&
      faceArm.includes(
        "MediaPipeFaceLandmarkerHelperTrackingBackend face(goldenFaceConfig(selfPath));",
      ) &&
      faceArm.includes(
        "const PreprocessedFrame prepared = preparer.prepare(cameraFrame, captureStoppedAt); const TrackingSample sample = face.track(prepared); lvk::tracker::writeMotionFrameJson(std::cout, sample); std::cout.flush();",
      ) &&
      !/authorizeLaunch|runMultiRegionCoordinator|ostringstream/.test(
        faceArm,
      ) &&
      multiArm.includes(
        "decision->authorizeLaunch(goldenFaceConfig(selfPath))",
      ) &&
      multiArm.includes(
        "MediaPipeFaceLandmarkerHelperTrackingBackend face(*faceConfig);",
      ) &&
      multiArm.includes(
        "lvk::tracker::createPreparedCoordinatorCapture(camera)",
      ) &&
      multiArm.includes("inputs.out = &std::cout;") &&
      multiArm.includes("runMultiRegionCoordinator(inputs, options)") &&
      !/ostringstream/.test(multiArm) &&
      goldenCase.includes(
        'goldenExpect(!faceOnly.out.empty() && faceOnly.out == multi.out, "G-BYTES",',
      ) &&
      [
        "G-RUN",
        "G-COUNT",
        "G-ORDER",
        "G-COMPLETE",
        "G-V1",
        "G-PRIVATE",
        "G-FACE",
        "G-POSE",
      ].every((id) => goldenCase.includes(`"${id}"`)),
    goldenAt > 0 ? "opencv-only" : "",
  );

  // MA-S12 (E6-QW-B4): the multi-region startup gate and the private
  // admission capability check. The gate decides eligibility and the
  // prerequisite first (through E0d) before any admission evidence is
  // examined, and consumes the capability before E0d prepares the inner Job;
  // a denial establishes no decision. The capability must be an event handle
  // with exactly SYNCHRONIZE, signaled at a zero-timeout check, and closed;
  // the job-membership sanity check follows. Nothing reads the environment,
  // a file, or the registry; seam symbols stay under the seam guard; the
  // production tracker compiles the gate and never the qualification target,
  // which exists only in a WIN32 block with the seam.
  {
    const admissionH = stripComments(read(FILES.admissionHeader));
    const admissionC = stripComments(read(FILES.admission));
    const flat = (text) => (text ?? "").replace(/\s+/g, " ").trim();
    const gateBody = flat(
      functionBody(
        admissionC,
        "MultiRegionStartupGate establishAdmittedMultiRegionDecision(",
      ),
    );
    const capabilityBody = flat(
      functionBody(
        admissionC,
        "ContainedAdmissionVerdict checkAndCloseCapability(HANDLE handle) noexcept",
      ),
    );
    const seamGuard =
      /#if defined\(LVK_HELPER_LIFECYCLE_TEST_SEAM\) && defined\(_WIN32\)|#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM/;
    const seamUsesGuarded = (text) => {
      const lines = text.split("\n");
      let depth = 0;
      let seamDepth = -1;
      for (const line of lines) {
        const trimmed = line.trim();
        if (/^#if/.test(trimmed)) {
          depth += 1;
          if (seamDepth < 0 && seamGuard.test(trimmed)) seamDepth = depth;
        } else if (/^#endif/.test(trimmed)) {
          if (depth === seamDepth) seamDepth = -1;
          depth -= 1;
        } else if (
          /contained_admission_test_seam|g_membershipQuery|g_afterAdmissionHook/.test(
            line,
          ) &&
          seamDepth < 0
        ) {
          return false;
        }
      }
      return true;
    };
    const smokeAt = cmake.indexOf(
      "add_executable(lvk-contained-admission-smoke",
    );
    const smokeWinAt = cmake.lastIndexOf("if(WIN32)", smokeAt);
    check(
      "MA-S12",
      "contained-admission-gate",
      gateBody ===
        "MultiRegionStartupGate gate; if (!qualification.platformEligible() || !qualification.platformPrerequisiteMet) { const ContainmentDecision rejected = establishContainmentDecision( ContainmentStartupRequest::MultiRegion, qualification); static_cast<void>(rejected); return gate; } gate.admission = consumeContainedTrackerAdmission(arguments); if (gate.admission != ContainedAdmissionVerdict::Admitted) { return gate; } #if defined(LVK_HELPER_LIFECYCLE_TEST_SEAM) && defined(_WIN32) if (const auto hook = g_afterAdmissionHook.load()) { hook(); } #endif const ContainmentDecision decision = establishContainmentDecision( ContainmentStartupRequest::MultiRegion, qualification); if (decision.kind() == ContainmentDecisionKind::Contained) { gate.decision.emplace(decision); } return gate;" &&
        capabilityBody.includes(
          "} else if (basic.grantedAccess != SYNCHRONIZE) { verdict = ContainedAdmissionVerdict::AccessMismatch; } else { const DWORD wait = WaitForSingleObject(handle, 0); if (wait == WAIT_TIMEOUT) { verdict = ContainedAdmissionVerdict::Unsignaled; } else if (wait != WAIT_OBJECT_0) { verdict = ContainedAdmissionVerdict::WaitFailed; } } if (CloseHandle(handle) == FALSE &&",
        ) &&
        capabilityBody.includes(
          "if (!isEvent) { return ContainedAdmissionVerdict::ObjectTypeMismatch; }",
        ) &&
        flat(admissionC).includes(
          "if (!queryOwnJobMembership(inJob)) { return ContainedAdmissionVerdict::MembershipQueryFailed; } if (!inJob) { return ContainedAdmissionVerdict::NotInJob; } return ContainedAdmissionVerdict::Admitted;",
        ) &&
        admissionC.split("establishContainmentDecision(").length - 1 === 2 &&
        !/getenv|_wgetenv|GetEnvironmentVariable|RegOpenKey|RegGetValue|RegQueryValue|fopen|ifstream|_wfopen|CreateFile|LoadLibrary/.test(
          admissionH + admissionC,
        ) &&
        seamUsesGuarded(admissionH) &&
        seamUsesGuarded(admissionC) &&
        tracker.includes("src/contained_tracker_admission.cpp") &&
        !tracker.includes("contained_admission_smoke.cpp") &&
        smokeAt > 0 &&
        smokeWinAt > 0 &&
        cmake.indexOf("endif()", smokeWinAt) > smokeAt &&
        cmake.includes(
          "target_compile_definitions(lvk-contained-admission-smoke PRIVATE LVK_HELPER_LIFECYCLE_TEST_SEAM=1)",
        ),
    );
  }

  // MA-S10 (E6-QW-A): AG-Q wiring. The manifest parses and keeps R-D2-1 an
  // owner decision; the uniquely named aggregation job always runs after
  // every manifest producer job; each producer packs its evidence.
  let manifestOk = false;
  let producers = [];
  try {
    const manifest = JSON.parse(read(AGQ_MANIFEST));
    producers = [...new Set(Object.values(manifest.suites).map((s) => s.job))];
    manifestOk =
      manifest.schema === "lvk-ag-q-windows-manifest/1" &&
      manifest.activation.ownerDecisions.some((d) => d.id === "R-D2-1");
  } catch {
    manifestOk = false;
  }
  const workflow = read(FILES.workflow);
  if (workflow === "") {
    // An isolated tree without the workflow (the E6-D negative-control
    // archives): not applicable, so a workflow mutation is never "detected"
    // by its absence.
    check("MA-S10", "ag-q-wiring", true, "not-applicable");
    return results;
  }
  const jobBlock = (name) => {
    const m = workflow.match(
      new RegExp(
        `\\n {2}${name}:\\n([\\s\\S]*?)(?=\\n {2}[a-z][a-z0-9-]*:\\n|$)`,
      ),
    );
    return m ? m[1] : "";
  };
  const aggregator = jobBlock("ag-q-windows-evidence");
  const needsList = aggregator.match(/\n {4}needs:\n((?: {6}- [a-z0-9-]+\n)+)/);
  const needsJobs = needsList
    ? [...needsList[1].matchAll(/- ([a-z0-9-]+)/g)].map((m) => m[1])
    : [];
  check(
    "MA-S10",
    "ag-q-wiring",
    manifestOk &&
      producers.length > 0 &&
      workflow.split("\n  ag-q-windows-evidence:\n").length - 1 === 1 &&
      /^ {4}if: always\(\)\n/.test(aggregator) &&
      producers.every((job) => needsJobs.includes(job)) &&
      needsJobs.length === producers.length &&
      aggregator.includes("--ag-q-unpack-needs") &&
      aggregator.includes(
        "node tools/check-multi-region-activation.mjs --ag-q ",
      ) &&
      producers.every((job) => {
        const body = jobBlock(job);
        return (
          body.includes(
            `${AGQ_OUTPUT_KEY}: \${{ steps.ag-q.outputs.windows }}`,
          ) &&
          body.includes("--ag-q-pack") &&
          body.includes("--ag-q-exec")
        );
      }),
    `producers=${producers.length} needs=${needsJobs.length}`,
  );
  return results;
}

function applyMutation(id, rootArgument) {
  const mutation = MUTATIONS[id];
  if (!mutation) fail(`unknown mutation ${id}`);
  if (!rootArgument || !existsSync(rootArgument)) fail("missing isolated tree");
  const root = realpathSync(resolve(rootArgument));
  const fromCheckout = relative(realpathSync(repoRoot), root);
  if (
    fromCheckout === "" ||
    (!fromCheckout.startsWith("..") && !isAbsolute(fromCheckout))
  ) {
    fail("refusing to mutate this checkout; pass an isolated copy outside it");
  }
  for (const edit of mutation.edits) {
    const file = join(root, edit.file);
    if (edit.create !== undefined) {
      if (existsSync(file)) fail(`mutation ${id}: ${edit.file} exists`);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, edit.create);
      continue;
    }
    const text = readFileSync(file, "utf8").replaceAll("\r\n", "\n");
    const occurrences = text.split(edit.find).length - 1;
    if (occurrences !== 1) {
      fail(
        `mutation ${id}: anchor in ${edit.file} occurs ${occurrences} times, expected 1`,
      );
    }
    writeFileSync(
      file,
      text.replace(edit.find, () => edit.replace),
    );
  }
  console.log(
    `${PREFIX} applied mutation ${id} (${mutation.property}) to the isolated tree`,
  );
}

function runBinary(binary) {
  const requests = [
    ["flag-only", [FLAG]],
    ["flag-last", ["--frames", "1", "--tracking-backend", "dummy", FLAG]],
    [
      "full-request",
      [
        FLAG,
        "--tracking-backend",
        "mediapipe-face-landmarker",
        "--camera-source",
        "opencv",
        "--helper-python",
        "lvk-nonexistent-python-for-activation-check",
        "--helper-script",
        "lvk-nonexistent-helper.py",
        "--model-asset",
        "lvk-nonexistent-model.task",
        "--dev-pose-helper-script",
        "lvk-nonexistent-pose-helper.py",
        "--dev-pose-model-asset",
        "lvk-nonexistent-pose-model.task",
        "--frames",
        "3",
      ],
    ],
    ["with-help", [FLAG, "--help"]],
    ["with-capabilities", ["--capabilities", FLAG]],
  ];
  let checks = 0;
  for (const [name, args] of requests) {
    const result = spawnSync(binary, args, {
      encoding: "utf8",
      timeout: 20000,
      windowsHide: true,
    });
    const stderrLines = (result.stderr ?? "")
      .replaceAll("\r\n", "\n")
      .split("\n")
      .filter(Boolean);
    if (result.error || result.signal)
      fail(`${name}: the tracker did not exit normally`);
    if (result.status !== 1) fail(`${name}: exit ${result.status}, expected 1`);
    if ((result.stdout ?? "") !== "") fail(`${name}: stdout is not empty`);
    if (stderrLines.length !== 1 || stderrLines[0] !== ABORT_LINE) {
      fail(
        `${name}: stderr is not exactly the fixed OD-17(b) line (lines=${stderrLines.length})`,
      );
    }
    checks += 4;
    console.log(`${PREFIX} runtime ${name} ok exit=1 stdout=0 stderr-lines=1`);
  }
  // E6-D-R1 (F03): the literal in a value position is that option's value.
  // Each vector runs twice: with the literal and with a neutral token in the
  // same position; after substituting the echoed token back, exit status,
  // stdout, and stderr must be identical, and neither shows the abort line.
  // No vector starts a helper or camera (frames 0 / parse-time rejection).
  const NEUTRAL = "lvk-activation-neutral-value";
  const valueVectors = [
    ["helper-arg", ["--helper-arg", FLAG]],
    ["helper-arg-frames", ["--helper-arg", FLAG, "--frames", "0"]],
    ["frames-value", ["--frames", FLAG]],
    ["face-cascade-path", ["--face-cascade", FLAG, "--frames", "0"]],
    ["helper-executable-path", ["--helper-executable", FLAG, "--frames", "0"]],
    ["mediapipe-python-path", ["--mediapipe-python", FLAG, "--frames", "0"]],
    [
      "mediapipe-model-path",
      ["--mediapipe-model-asset", FLAG, "--frames", "0"],
    ],
    ["camera-source-value", ["--camera-source", FLAG, "--frames", "0"]],
    ["smoke-case-value", ["--helper-runtime-smoke-case", FLAG]],
    ["dev-pose-script-value", ["--dev-pose-helper-script", FLAG]],
    ["dev-pose-model-value", ["--dev-pose-model-asset", FLAG]],
  ];
  const normalize = (text, token) =>
    (text ?? "").replaceAll("\r\n", "\n").replaceAll(token, "<value>");
  for (const [name, args] of valueVectors) {
    const run = (vector) =>
      spawnSync(binary, vector, {
        encoding: "utf8",
        timeout: 20000,
        windowsHide: true,
      });
    const literal = run(args);
    const neutral = run(args.map((a) => (a === FLAG ? NEUTRAL : a)));
    if (literal.error || literal.signal || neutral.error || neutral.signal)
      fail(`value-${name}: the tracker did not exit normally`);
    if ((literal.stderr ?? "").includes(ABORT_LINE))
      fail(`value-${name}: the literal as a value was taken as a request`);
    if (
      literal.status !== neutral.status ||
      normalize(literal.stdout, FLAG) !== normalize(neutral.stdout, NEUTRAL) ||
      normalize(literal.stderr, FLAG) !== normalize(neutral.stderr, NEUTRAL)
    ) {
      fail(
        `value-${name}: the literal does not keep the legacy value semantics`,
      );
    }
    checks += 3;
    console.log(
      `${PREFIX} runtime value-${name} ok exit=${literal.status} legacy-equal`,
    );
  }
  // Genuine, repeated, and malformed requests stay fail-closed.
  const genuine = [
    ["repeated", [FLAG, FLAG]],
    ["after-consumed-value", ["--helper-arg", FLAG, FLAG]],
    ["after-frames-value", ["--frames", FLAG, FLAG]],
    ["missing-value-after", [FLAG, "--frames"]],
    ["unknown-before", ["--bogus", FLAG]],
    ["dev-option-missing-value", [FLAG, "--dev-pose-helper-script"]],
  ];
  for (const [name, args] of genuine) {
    const result = spawnSync(binary, args, {
      encoding: "utf8",
      timeout: 20000,
      windowsHide: true,
    });
    const stderrLines = (result.stderr ?? "")
      .replaceAll("\r\n", "\n")
      .split("\n")
      .filter(Boolean);
    if (
      result.status !== 1 ||
      (result.stdout ?? "") !== "" ||
      stderrLines.length !== 1 ||
      stderrLines[0] !== ABORT_LINE
    ) {
      fail(`genuine-${name}: not exactly the fixed OD-17(b) abort`);
    }
    checks += 3;
    console.log(`${PREFIX} runtime genuine-${name} ok exit=1 stderr-lines=1`);
  }
  const help = spawnSync(binary, ["--help"], {
    encoding: "utf8",
    timeout: 20000,
    windowsHide: true,
  });
  if (
    help.status !== 0 ||
    /dev-multi-region|dev-pose/.test(help.stdout ?? "")
  ) {
    fail("flag-off --help changed or documents the dev flag");
  }
  checks += 1;
  console.log(`${PREFIX} runtime help ok (flag undocumented)`);
  return checks;
}

// ---------------------------------------------------------------------------
// E6-QW-A: runtime negative controls detected by the prerequisite smoke or
// by the integrated #589 replacement cases (an intended-assertion FAILED
// line; a crash, timeout, or build failure is never a detection).
// ---------------------------------------------------------------------------
const PREREQUISITE_MUTATIONS = {
  MP01: {
    property: "the prerequisite predicate is not always true",
    detector: "P03-boundaries",
    edits: [
      {
        file: FILES.prerequisite,
        find: "  if (!capabilities.x64) {\n    return WindowsPrerequisiteVerdict::ArchitectureUnsupported;\n  }\n",
        replace:
          "  if (capabilities.x64 || !capabilities.x64) {\n    return WindowsPrerequisiteVerdict::Met;\n  }\n",
      },
    ],
  },
  MP02: {
    property: "a below-minimum client build (26199) is rejected",
    detector: "P03-boundaries",
    edits: [
      {
        file: FILES.prerequisiteHeader,
        find: "kWindowsClientMinimumBuild = 26200;",
        replace: "kWindowsClientMinimumBuild = 26199;",
      },
    ],
  },
  MP03: {
    property: "an RtlGetVersion lookup failure is rejected",
    detector: "P02-faults",
    edits: [
      {
        file: FILES.prerequisite,
        find: "  if (!observation.apiResolved) {\n    return WindowsPrerequisiteVerdict::ApiUnavailable;\n  }\n",
        replace:
          "  if (!observation.apiResolved) {\n    return WindowsPrerequisiteVerdict::Met;\n  }\n",
      },
    ],
  },
  MP04: {
    property: "an unknown product type is rejected",
    detector: "P04-rejections",
    edits: [
      {
        file: FILES.prerequisite,
        find: "  if (observation.productType != kWindowsProductWorkstation) {\n",
        replace: "  if (false) {\n",
      },
    ],
  },
  // E6-QW-B1: the client policy's own boundaries.
  MP05: {
    property: "a server at or above the client floor is rejected",
    detector: "P03-boundaries",
    edits: [
      {
        file: FILES.prerequisite,
        find: "  if (observation.productType == kWindowsProductServer) {\n",
        replace:
          "  if (observation.productType == kWindowsProductServer &&\n      observation.build < kWindowsClientMinimumBuild) {\n",
      },
      {
        file: FILES.prerequisite,
        find: "  if (observation.productType != kWindowsProductWorkstation) {\n",
        replace:
          "  if (observation.productType != kWindowsProductWorkstation &&\n      observation.productType != kWindowsProductServer) {\n",
      },
    ],
  },
  MP06: {
    property: "a domain controller at or above the client floor is rejected",
    detector: "P03-boundaries",
    edits: [
      {
        file: FILES.prerequisite,
        find: "  if (observation.productType == kWindowsProductDomainController) {\n",
        replace:
          "  if (observation.productType == kWindowsProductDomainController &&\n      observation.build < kWindowsClientMinimumBuild) {\n",
      },
      {
        file: FILES.prerequisite,
        find: "  if (observation.productType != kWindowsProductWorkstation) {\n",
        replace:
          "  if (observation.productType != kWindowsProductWorkstation &&\n      observation.productType != kWindowsProductDomainController) {\n",
      },
    ],
  },
  MP07: {
    property: "an unreviewed newer major version is rejected",
    detector: "P03-boundaries",
    edits: [
      {
        file: FILES.prerequisite,
        find: "  if (observation.major != kWindowsClientMajor ||\n",
        replace: "  if (observation.major < kWindowsClientMajor ||\n",
      },
    ],
  },
  MP08: {
    property: "the client floor itself (26200) is admitted",
    detector: "P03-boundaries",
    edits: [
      {
        file: FILES.prerequisite,
        find: "  if (observation.build < kWindowsClientMinimumBuild) {\n",
        replace: "  if (observation.build <= kWindowsClientMinimumBuild) {\n",
      },
    ],
  },
  MP09: {
    property: "a non-x64 build is rejected",
    detector: "P04-rejections",
    edits: [
      {
        file: FILES.prerequisite,
        find: "  if (!capabilities.x64) {\n    return WindowsPrerequisiteVerdict::ArchitectureUnsupported;\n  }\n",
        replace: "",
      },
    ],
  },
};
// Coordinator controls (tools/check-multi-region-coordinator.mjs MRxx) whose
// intended assertion in E6-QW-A is the integrated test-53 case.
const E6Q_COORDINATOR_CONTROLS = {
  MR04: "P is stored before the launching call returns (premature P)",
  MR07: "registry transfer is never release (missing exact release evidence)",
  MR08: "no self-initiated exit while EE is false (premature EE)",
  MR14: "the ownership hold stays until release (premature EE)",
};

function applyEdits(id, edits, rootArgument) {
  if (!rootArgument || !existsSync(rootArgument)) fail("missing isolated tree");
  const root = realpathSync(resolve(rootArgument));
  const fromCheckout = relative(realpathSync(repoRoot), root);
  if (
    fromCheckout === "" ||
    (!fromCheckout.startsWith("..") && !isAbsolute(fromCheckout))
  ) {
    fail("refusing to mutate this checkout; pass an isolated copy outside it");
  }
  for (const edit of edits) {
    const file = join(root, edit.file);
    const text = readFileSync(file, "utf8").replaceAll("\r\n", "\n");
    const occurrences = text.split(edit.find).length - 1;
    if (occurrences !== 1) {
      fail(
        `mutation ${id}: anchor in ${edit.file} occurs ${occurrences} times, expected 1`,
      );
    }
    writeFileSync(
      file,
      text.replace(edit.find, () => edit.replace),
    );
  }
}

function expectPrerequisiteDetected(id, smoke) {
  const mutation = PREREQUISITE_MUTATIONS[id];
  if (!mutation) fail(`unknown prerequisite mutation ${id}`);
  const result = spawnSync(resolve(smoke), [], {
    encoding: "utf8",
    timeout: 120000,
    windowsHide: true,
  });
  if (result.error || result.signal || result.status === null) {
    fail(`${id}: the smoke did not exit normally (not a detection)`);
  }
  const line = new RegExp(
    `^\\[windows-prerequisite\\] case=${mutation.detector} evidence=\\S+ FAILED`,
    "m",
  );
  if (result.status !== 1 || !line.test(result.stdout ?? "")) {
    fail(`${id}: not detected by its intended case ${mutation.detector}`);
  }
  console.log(
    `${PREFIX} OK mutation=${id} detected-by=${mutation.detector} (${mutation.property})`,
  );
}

function expectE6qDetected(id, smoke) {
  const property = E6Q_COORDINATOR_CONTROLS[id];
  if (!property) fail(`unknown E6-QW-A coordinator control ${id}`);
  const result = spawnSync(resolve(smoke), ["--windows-e6q", "test-53"], {
    encoding: "utf8",
    timeout: 300000,
    windowsHide: true,
  });
  if (result.error || result.signal || result.status === null) {
    fail(`${id}: test-53 did not exit normally (not a detection)`);
  }
  if (
    result.status !== 1 ||
    !/^\[windows-e6q\] case=test-53 evidence=integrated FAILED/m.test(
      result.stdout ?? "",
    )
  ) {
    fail(`${id}: not detected by its intended case test-53`);
  }
  console.log(`${PREFIX} OK mutation=${id} detected-by=test-53 (${property})`);
}

// E6-QW-A-R2 (F02): golden negative controls. Each changes what the
// multi-region coordinator publishes (isolated copy only) and must be
// detected by its intended golden assertion in golden-pose-available.
const GOLDEN_MUTATIONS = {
  MG01: {
    property: "a changed public v1 field value is detected",
    detector: "G-BYTES",
    edits: [
      {
        file: FILES.coordinator,
        find: "    writeMotionFrameJson(serialized, sample);\n",
        replace:
          "    TrackingSample lvkChanged = sample;\n    lvkChanged.mouthSmile = lvkChanged.mouthSmile * 0.5 + 0.125;\n    writeMotionFrameJson(serialized, lvkChanged);\n",
      },
    ],
  },
  MG02: {
    property: "an added private Pose field is detected",
    detector: "G-PRIVATE",
    edits: [
      {
        file: FILES.coordinator,
        find: "  const std::string line = serialized.str();\n",
        replace:
          '  std::string line = serialized.str();\n  line.insert(line.rfind(\'}\'), ",\\"upperBody\\":{\\"available\\":true}");\n',
      },
    ],
  },
  MG03: {
    property: "an incorrect frame order is detected",
    detector: "G-ORDER",
    edits: [
      {
        file: FILES.coordinator,
        find: "  in_.out->write(line.data(), static_cast<std::streamsize>(line.size()));\n",
        replace:
          "  static std::string lvkHeld;\n  if (frameIndex == 2) {\n    lvkHeld = line;\n    return true;\n  }\n  const std::string lvkOut = frameIndex == 3 ? line + lvkHeld : line;\n  in_.out->write(lvkOut.data(), static_cast<std::streamsize>(lvkOut.size()));\n",
      },
    ],
  },
  MG04: {
    property: "an incorrect frame count is detected",
    detector: "G-COUNT",
    edits: [
      {
        file: FILES.coordinator,
        find: "  in_.out->write(line.data(), static_cast<std::streamsize>(line.size()));\n",
        replace:
          "  if (frameIndex == 4) return true;\n  in_.out->write(line.data(), static_cast<std::streamsize>(line.size()));\n",
      },
    ],
  },
};

function expectGoldenDetected(id, smoke) {
  const mutation = GOLDEN_MUTATIONS[id];
  if (!mutation) fail(`unknown golden mutation ${id}`);
  const result = spawnSync(
    resolve(smoke),
    ["--windows-e6q", "golden-pose-available"],
    { encoding: "utf8", timeout: 600000, windowsHide: true },
  );
  if (result.error || result.signal || result.status === null) {
    fail(`${id}: the golden case did not exit normally (not a detection)`);
  }
  const reported =
    /^\[windows-e6q\] case=golden-pose-available evidence=integrated FAILED/m.test(
      result.stdout ?? "",
    );
  const intended = (result.stderr ?? "").includes(
    `FAILED: [golden:${mutation.detector}] `,
  );
  // The arms must have run: a crash or a failed arm is not a detection.
  const ran = !(result.stderr ?? "").includes("FAILED: [golden:G-RUN] ");
  if (result.status !== 1 || !reported || !intended || !ran) {
    fail(`${id}: not detected by its intended assertion ${mutation.detector}`);
  }
  console.log(
    `${PREFIX} OK mutation=${id} detected-by=${mutation.detector} (${mutation.property})`,
  );
}

// E6-QW-A-R2 (F01): transport negative controls. Each restores a defect in
// an isolated copy of this script; the copy's own --ag-q-self-test must fail
// exactly its intended transport vector and nothing else.
const TRANSPORT_FILE = "tools/check-multi-region-activation.mjs";
const TRANSPORT_MUTATIONS = {
  MT01: {
    property: "the producer pack never discards malformed rows",
    detector: "T02",
    // T03 (only malformed rows) checks the same property.
    related: ["T03"],
    edits: [
      {
        file: TRANSPORT_FILE,
        find: "  if (malformed.length > 0) {\n    fail(\n      `ag-q pack rejected: malformed=",
        replace:
          "  if (malformed.length < 0) {\n    fail(\n      `ag-q pack rejected: malformed=",
      },
    ],
  },
  MT02: {
    property: "an undecodable producer output is never dropped silently",
    detector: "T04",
    related: [],
    edits: [
      {
        file: TRANSPORT_FILE,
        find: "    if (text === null) {\n      transport.push(job);\n      continue;\n    }\n",
        replace: "    if (text === null) {\n      continue;\n    }\n",
      },
    ],
  },
  // E6-QW-B1 (N01): each control restores one original activation-evaluator
  // false positive and must fail its intended self-test vector.
  MN01: {
    property: "a server observation never qualifies a client profile",
    detector: "V31",
    // V50 checks the same property of the hosted profile.
    related: ["V50"],
    edits: [
      {
        file: TRANSPORT_FILE,
        find: '  if (os.productType !== undefined && seen.product !== os.productType) {\n    add("wrong-sku", "product");\n  }\n',
        replace: "",
      },
    ],
  },
  MN02: {
    property: "the profile's expected verdict is required",
    detector: "V33",
    related: [],
    edits: [
      {
        file: TRANSPORT_FILE,
        find: '  if (os.verdict !== undefined && actual.verdict !== os.verdict) {\n    add("wrong-verdict", actual.verdict);\n  }\n',
        replace: "",
      },
    ],
  },
  MN03: {
    property: "the profile's own producer job must have succeeded",
    detector: "V34",
    // V35 (failed producer) and V58 (no needs context): the same property.
    related: ["V35", "V58"],
    edits: [
      {
        file: TRANSPORT_FILE,
        find: '  if (producer !== "success") add("producer-not-success", p.job);\n',
        replace: "",
      },
    ],
  },
  MN04: {
    property: "an unexpected activation record is rejected",
    detector: "V37",
    related: [],
    edits: [
      {
        file: TRANSPORT_FILE,
        find: '    if (!want) {\n      add("unexpected", key);\n      continue;\n    }\n',
        replace: "    if (!want) continue;\n",
      },
    ],
  },
  MN05: {
    property: "activation numbers are strict decimal integers",
    detector: "V42",
    related: [],
    edits: [
      {
        file: TRANSPORT_FILE,
        find: '  if (typeof value !== "string" || !AGQ_UINT.test(value)) return null;\n',
        replace: '  if (typeof value !== "string") return null;\n',
      },
    ],
  },
  MN06: {
    property: "an ineffective compatibility layer is not a minimum-OS probe",
    detector: "V47",
    related: [],
    edits: [
      {
        file: TRANSPORT_FILE,
        find: '  if (compat && compat["observation-changed"] !== "yes") {\n    add("compat-not-lowered", "P07-compat-probe");\n  }\n',
        replace: "",
      },
    ],
  },
};

function expectTransportDetected(id, rootArgument) {
  const mutation = TRANSPORT_MUTATIONS[id];
  if (!mutation) fail(`unknown transport mutation ${id}`);
  const root = resolve(rootArgument ?? "");
  const script = join(root, TRANSPORT_FILE);
  if (!existsSync(script)) fail("missing isolated tree");
  const result = spawnSync(process.execPath, [script, "--ag-q-self-test"], {
    encoding: "utf8",
    timeout: 600000,
    windowsHide: true,
  });
  if (result.error || result.signal || result.status === null) {
    fail(`${id}: the self-test did not exit normally (not a detection)`);
  }
  // Vector lines: "ag-q-self-test <Vnn> <name> ok|FAILED ..." and
  // "ag-q-transport <Tnn> <name> ok|FAILED".
  const lines = (result.stdout ?? "").split(/\r?\n/);
  const vectorLines = lines
    .map((line) =>
      line.match(
        /^\[mr-activation-check\] ag-q-(transport|self-test) ([VT]\d\d) \S+ (ok|FAILED)\b/,
      ),
    )
    .filter(Boolean);
  const failedVectors = vectorLines
    .filter((m) => m[3] === "FAILED")
    .map((m) => m[2]);
  const transportRan =
    vectorLines.filter((m) => m[1] === "transport").length ===
    TRANSPORT_VECTOR_COUNT;
  const allowed = [mutation.detector, ...mutation.related];
  if (
    result.status !== 1 ||
    !transportRan ||
    !failedVectors.includes(mutation.detector) ||
    failedVectors.some((v) => !allowed.includes(v))
  ) {
    fail(
      `${id}: not detected by its intended vector ${mutation.detector} (failed=${failedVectors.join(",") || "none"})`,
    );
  }
  console.log(
    `${PREFIX} OK mutation=${id} detected-by=${mutation.detector} (${mutation.property})`,
  );
}

// ---------------------------------------------------------------------------
// E6-QW-A: AG-Q(win) evidence. Producers wrap each qualification command
// (--ag-q-exec) and emit one JSONL record per case, bound to the commit,
// tree, run, attempt, job, profile, and OS build. The aggregation job
// validates every record against the hand-authored manifest
// (tools/ag-q-windows-manifest.json) and reports two states: AL-0
// infrastructure (VALIDATED or FAILED) and full activation qualification
// (QUALIFIED or BLOCKED).
// ---------------------------------------------------------------------------
const AGQ_SCHEMA = "lvk-ag-q-evidence/1";
const AGQ_MANIFEST = "tools/ag-q-windows-manifest.json";
const AGQ_OUTPUT_KEY = "ag-q-windows";
const AGQ_FIELDS = [
  "schema",
  "platform",
  "profile",
  "osBuild",
  "sha",
  "tree",
  "runId",
  "attempt",
  "job",
  "suite",
  "case",
  "result",
  "evidence",
];

function loadAgQManifest(root = repoRoot) {
  const path = join(root, AGQ_MANIFEST);
  if (!existsSync(path)) fail("the AG-Q manifest is missing");
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  if (manifest.schema !== "lvk-ag-q-windows-manifest/1") {
    fail("unexpected AG-Q manifest schema");
  }
  return manifest;
}

function gitOutput(args) {
  const result = spawnSync("git", args, { cwd: repoRoot, encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : "";
}

function osBuildOf(release) {
  const parts = String(release).split(".");
  return parts.length >= 3 ? parts[2] : "";
}

function producerContext() {
  const sha = gitOutput(["rev-parse", "HEAD"]);
  return {
    schema: AGQ_SCHEMA,
    platform: process.platform,
    profile: process.env.LVK_AG_Q_PROFILE ?? "local",
    osBuild: osBuildOf(osRelease()),
    sha,
    tree: gitOutput(["rev-parse", "HEAD^{tree}"]),
    runId: process.env.GITHUB_RUN_ID ?? "local",
    attempt: process.env.GITHUB_RUN_ATTEMPT ?? "0",
    job: process.env.GITHUB_JOB ?? process.env.LVK_AG_Q_JOB ?? "local",
  };
}

// E6-QW-B1 (N01): the observed key=value tokens of a result line, verbatim.
// Anything that is not a clean, unique token list becomes a marker the
// evaluator rejects (never repaired or dropped here).
function parseObservation(text) {
  const observation = {};
  for (const token of (text ?? "").split(" ")) {
    const m = token.match(/^([a-z][a-z-]*)=(\S+)$/);
    if (!m || Object.hasOwn(observation, m[1])) return { "#malformed": "yes" };
    observation[m[1]] = m[2];
  }
  return observation;
}

// Each parser reads only the producer's fixed result lines; the evidence
// type comes from the producer's own label where it prints one.
function parseSuiteOutput(parser, stdout) {
  const lines = stdout.replaceAll("\r\n", "\n").split("\n");
  const records = new Map();
  const add = (kase, result, evidence, observation) => {
    const prior = records.get(kase);
    if (prior) {
      // Repeated result lines of one case in one run fold into one record.
      if (result !== "pass") prior.result = result;
      if (
        prior.evidence !== evidence ||
        JSON.stringify(prior.observation) !== JSON.stringify(observation)
      ) {
        prior.evidence = "inconsistent";
      }
      return;
    }
    records.set(kase, {
      case: kase,
      result,
      evidence,
      ...(observation === undefined ? {} : { observation }),
    });
  };
  const resultOf = (token) =>
    token === "ok" || token === "PASS"
      ? "pass"
      : token === "not-run"
        ? "not-run"
        : "fail";
  for (const line of lines) {
    let m;
    if (parser === "windows-job") {
      m = line.match(/^\[windows-job-check\] (PASS|FAIL) ([a-z0-9-]+) \(/);
      if (m) {
        add(
          m[2],
          resultOf(m[1]),
          m[2] === "observation-verdict" ? "synthetic-vector" : "os-runtime",
        );
      }
    } else if (parser === "static" || parser === "activation") {
      m = line.match(
        /^\[[a-z-]+-check\] ((?:MA-S|WS|CS|PW|MS|S)\d+) [a-z0-9-]+ (ok|FAILED)\b/,
      );
      if (m) add(m[1], resultOf(m[2]), "static");
      if (parser === "activation") {
        m = line.match(
          /^\[mr-activation-check\] OK static=\d+ runtime-checks=(\d+)/,
        );
        if (m) {
          add(
            "production-binary",
            Number(m[1]) > 0 ? "pass" : "not-run",
            "os-runtime",
          );
        }
      }
    } else if (parser === "containment-setup") {
      m = line.match(
        /^\[containment-setup-check\] ([RBIPFDA]\d\d) [a-z-]+ (ok|FAILED|not-run)(.*)$/,
      );
      if (m) {
        add(
          m[1],
          resultOf(m[2]),
          /\bsimulated=/.test(m[3]) ? "synthetic-vector" : "os-runtime",
        );
      }
    } else if (parser === "cases") {
      m = line.match(
        /^\[(?:pose-lane-worker-check|mr-coordinator-check)\] ([a-z0-9-]+) (ok|FAILED|not-run)\b/,
      );
      if (m && m[1] !== "oracle") add(m[1], resultOf(m[2]), "os-runtime");
    } else if (parser === "prefixed-evidence") {
      m = line.match(
        /^\[(windows-prerequisite|windows-e6q)\] case=(\S+) evidence=(\S+) (ok|FAILED)\b ?(.*)$/,
      );
      if (m) {
        add(
          m[2],
          resultOf(m[4]),
          m[3],
          m[1] === "windows-prerequisite" && m[3].startsWith("actual-")
            ? parseObservation(m[5])
            : undefined,
        );
      }
    }
  }
  return [...records.values()];
}

function runAgQExec(args) {
  const separator = args.indexOf("--");
  if (separator < 0 || separator === args.length - 1) {
    fail(
      "usage: --ag-q-exec <suite> [--case <id> --evidence <type>] -- <command...>",
    );
  }
  const options = args.slice(0, separator);
  const command = args.slice(separator + 1);
  const suite = options[0];
  const option = (name) => {
    const at = options.indexOf(name);
    return at >= 0 ? options[at + 1] : undefined;
  };
  const manifest = loadAgQManifest();
  const definition = manifest.suites[suite];
  if (!definition) fail(`unknown AG-Q suite ${suite}`);
  const dir = process.env.LVK_AG_Q_EVIDENCE_DIR;
  if (!dir) fail("LVK_AG_Q_EVIDENCE_DIR is not set");
  const executable = /[\\/]/.test(command[0])
    ? resolve(command[0])
    : command[0] === "node"
      ? process.execPath
      : command[0];
  const result = spawnSync(executable, command.slice(1), {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  process.stdout.write(result.stdout ?? "");
  process.stderr.write(result.stderr ?? "");
  const exitCode =
    result.error || result.status === null ? 1 : (result.status ?? 1);
  const context = producerContext();
  let records;
  if (definition.parser === "single") {
    const kase = option("--case");
    const evidence = option("--evidence");
    if (!kase || !evidence)
      fail("a single-case suite needs --case and --evidence");
    records = [
      { case: kase, result: exitCode === 0 ? "pass" : "fail", evidence },
    ];
  } else {
    records = parseSuiteOutput(definition.parser, result.stdout ?? "");
    records.push({
      case: "#exit",
      result: exitCode === 0 ? "pass" : "fail",
      evidence: "process-exit",
    });
  }
  mkdirSync(dir, { recursive: true });
  const lines = records
    .map((r) => JSON.stringify({ ...context, suite, ...r }))
    .join("\n");
  appendFileSync(join(dir, `${suite}.jsonl`), `${lines}\n`);
  console.log(
    `${PREFIX} ag-q evidence suite=${suite} records=${records.length} exit=${exitCode}`,
  );
  process.exit(exitCode);
}

// Reads every JSONL row of an evidence directory. E6-QW-A-R2 (F01): a row
// that does not parse, or parses to anything but a JSON object, is
// malformed; malformed rows are reported to the caller, never dropped.
function readEvidenceDir(dir) {
  const records = [];
  const malformed = [];
  if (!existsSync(dir)) return { records, malformed, missing: true };
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith(".jsonl")) continue;
    const text = readFileSync(join(dir, name), "utf8").replaceAll("\r\n", "\n");
    text.split("\n").forEach((line, index) => {
      if (line.trim() === "") return;
      let value;
      try {
        value = JSON.parse(line);
      } catch {
        malformed.push(`${name}:${index + 1}`);
        return;
      }
      if (value === null || typeof value !== "object" || Array.isArray(value)) {
        malformed.push(`${name}:${index + 1}`);
        return;
      }
      records.push(value);
    });
  }
  return { records, malformed, missing: false };
}

const AGQ_BASE64 =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function encodeEvidence(records) {
  const text = records.map((r) => JSON.stringify(r)).join("\n");
  return gzipSync(Buffer.from(text, "utf8")).toString("base64");
}

// The packed job output back to its JSONL text, or null when the transport
// damaged it (not strict base64, or not a complete gzip stream).
function decodeEvidence(packed) {
  if (
    typeof packed !== "string" ||
    packed.length === 0 ||
    !AGQ_BASE64.test(packed)
  ) {
    return null;
  }
  try {
    return gunzipSync(Buffer.from(packed, "base64")).toString("utf8");
  } catch {
    return null;
  }
}

// Producer side (F01): fail closed. A missing directory, any malformed row,
// or no record at all produces no output line and a failed step, so the
// producer job cannot succeed with evidence that never reaches aggregation.
function packEvidence(dir) {
  const { records, malformed, missing } = readEvidenceDir(dir);
  if (missing) fail("ag-q pack rejected: the evidence directory is missing");
  if (malformed.length > 0) {
    fail(
      `ag-q pack rejected: malformed=${malformed.length} (${malformed.slice(0, 5).join(",")})`,
    );
  }
  if (records.length === 0) fail("ag-q pack rejected: no evidence records");
  // One output line for $GITHUB_OUTPUT.
  console.log(`windows=${encodeEvidence(records)}`);
}

// Aggregation side (F01): every decoded row is written exactly as received,
// so a malformed row is rejected by --ag-q, never dropped here; an output
// that does not decode is recorded in transport.json and rejected by --ag-q.
// An absent output is left absent (the aggregation reports it missing).
function unpackNeeds(dir) {
  const raw = process.env.LVK_AG_Q_NEEDS;
  if (!raw) fail("LVK_AG_Q_NEEDS is not set");
  let needs;
  try {
    needs = JSON.parse(raw);
  } catch {
    fail("LVK_AG_Q_NEEDS is not JSON");
  }
  if (needs === null || typeof needs !== "object" || Array.isArray(needs)) {
    fail("LVK_AG_Q_NEEDS is not a job map");
  }
  mkdirSync(dir, { recursive: true });
  const results = {};
  const transport = [];
  for (const [job, value] of Object.entries(needs)) {
    results[job] = value?.result ?? "missing";
    const packed = value?.outputs?.[AGQ_OUTPUT_KEY];
    if (packed === undefined || packed === null || packed === "") continue;
    const text = decodeEvidence(packed);
    if (text === null) {
      transport.push(job);
      continue;
    }
    writeFileSync(join(dir, `${job}.jsonl`), `${text}\n`);
  }
  writeFileSync(join(dir, "needs.json"), JSON.stringify(results));
  writeFileSync(join(dir, "transport.json"), JSON.stringify(transport));
  console.log(
    `${PREFIX} ag-q unpacked jobs=${Object.keys(results).length} undecodable=${transport.length} into the evidence directory`,
  );
}

function qualifiedSetNonEmpty(root = repoRoot) {
  const header = stripComments(
    existsSync(join(root, FILES.header))
      ? readFileSync(join(root, FILES.header), "utf8")
      : "",
  );
  const m = header.match(
    /std::array<ContainmentPlatform,\s*(\d+)>\s*kMultiRegionQualifiedPlatforms/,
  );
  return !m || Number(m[1]) !== 0;
}

// E6-QW-B1 (N01): activation-profile validation from observed evidence.
// Everything here is hand-written from the adopted Windows policy
// (docs/TRACKING_SPEC.md section 20), independently of the C++ predicate.
const WINDOWS_CLIENT_POLICY = { major: 10, minor: 0, minimumBuild: 26200 };
// PRODUCT_CORE (Home) and PRODUCT_PROFESSIONAL (Pro), exactly.
const WINDOWS_CLIENT_EDITIONS = [101, 48];
// The AL-1 requirements the manifest must declare, exactly.
const CLIENT_SUITES = ["windows-prerequisite", "windows-e6q", "windows-job"];
const ACTIVATION_POLICY = {
  "ACT-WIN11-CLIENT": { build: 26200, verdict: "met", suites: CLIENT_SUITES },
  "ACT-PREDECESSOR-REJECTION": {
    build: 26100,
    verdict: "below-client-minimum",
    suites: ["windows-prerequisite"],
  },
  // Bound to the minimum supported client itself, never to another profile.
  "ACT-MANIFEST-COMPAT-MIN": {
    build: 26200,
    verdict: "met",
    suites: CLIENT_SUITES,
    minimumProbes: true,
    sameProfileAs: "ACT-WIN11-CLIENT",
  },
};
const REQUIRED_OWNER_DECISIONS = ["R-D2-1"];
const HOSTED_PROFILE = "github-windows-latest";
const OBSERVATION_SUITE = "windows-prerequisite";
const OBSERVATION_FIELDS = {
  "P05-production-entry": ["prerequisite", "verdict"],
  "P06-actual-observation": [
    "source",
    "api",
    "queried",
    "status",
    "platform",
    "product",
    "major",
    "minor",
    "build",
    "edition",
    "arch",
    "native-arch",
    "verdict",
  ],
  "P07-compat-probe": [
    "layer",
    "plain-version",
    "plain-product",
    "plain-verdict",
    "layered-version",
    "layered-product",
    "layered-verdict",
    "observation-changed",
  ],
  "P08-manifest-probe": [
    "embedded",
    "supportedos-entries",
    "legacy-version",
    "rtl-version",
    "legacy-differs",
    "verdict",
  ],
};
const AGQ_UINT = /^(?:0|[1-9]\d{0,9})$/;

// A canonical unsigned 32-bit decimal integer, or null.
function strictUint(value) {
  if (typeof value !== "string" || !AGQ_UINT.test(value)) return null;
  const n = Number(value);
  return n <= 0xffffffff ? n : null;
}

function strictVersion(value) {
  const parts = String(value).split(".").map(strictUint);
  return parts.length === 3 && parts.every((n) => n !== null)
    ? { major: parts[0], minor: parts[1], build: parts[2] }
    : null;
}

// The verdict the policy gives a successful NT observation.
function windowsPolicyVerdict({ product, major, minor, build }) {
  if (product === 3) return "server-product";
  if (product === 2) return "domain-controller-product";
  if (product !== 1) return "unknown-product-type";
  if (build === 0) return "zero-build";
  if (
    major !== WINDOWS_CLIENT_POLICY.major ||
    minor !== WINDOWS_CLIENT_POLICY.minor
  ) {
    return "unsupported-version";
  }
  return build >= WINDOWS_CLIENT_POLICY.minimumBuild
    ? "met"
    : "below-client-minimum";
}

// Validates the P05-P08 observations of one profile. `byCase` maps a case to
// its record; `os` holds the profile's expected operating system (absent
// members are not constrained). Returns the rejection reasons.
function observationReasons(byCase, os) {
  const reasons = [];
  const add = (code, detail) => reasons.push({ code, detail });
  const observed = {};
  for (const [kase, fields] of Object.entries(OBSERVATION_FIELDS)) {
    const o = byCase.get(kase)?.observation;
    if (o === undefined) {
      add("observation-missing", kase);
    } else if (
      o === null ||
      typeof o !== "object" ||
      Array.isArray(o) ||
      Object.keys(o).length !== fields.length ||
      fields.some((f) => typeof o[f] !== "string" || o[f] === "")
    ) {
      add("observation-malformed", kase);
    } else {
      observed[kase] = o;
    }
  }
  const actual = observed["P06-actual-observation"];
  if (!actual) return reasons;
  const seen = {};
  for (const f of [
    "status",
    "platform",
    "product",
    "major",
    "minor",
    "build",
    "edition",
  ]) {
    seen[f] = strictUint(actual[f]);
  }
  if (Object.values(seen).some((n) => n === null)) {
    add("observation-malformed", "P06-actual-observation numbers");
    return reasons;
  }
  // The source is the process's own successful RtlGetVersion observation of
  // an NT platform.
  if (
    actual.source !== "direct" ||
    actual.api !== "yes" ||
    actual.queried !== "yes" ||
    seen.status !== 0 ||
    seen.platform !== 2
  ) {
    add("observation-source", "P06-actual-observation");
  }
  // The runner's own build (recorded by the producer) is the observed one.
  for (const [kase, r] of byCase) {
    if (strictUint(r.osBuild) !== seen.build) add("os-build-mismatch", kase);
  }
  if (actual.verdict !== windowsPolicyVerdict(seen)) {
    add("verdict-inconsistent", "P06-actual-observation");
  }
  if (os.productType !== undefined && seen.product !== os.productType) {
    add("wrong-sku", "product");
  }
  if (os.editions !== undefined && !os.editions.includes(seen.edition)) {
    add("wrong-sku", "edition");
  }
  for (const f of ["major", "minor", "build"]) {
    if (os[f] !== undefined && seen[f] !== os[f]) add("wrong-build", f);
  }
  if (
    os.arch !== undefined &&
    (actual.arch !== os.arch || actual["native-arch"] !== os.arch)
  ) {
    add("wrong-architecture", "P06-actual-observation");
  }
  if (os.verdict !== undefined && actual.verdict !== os.verdict) {
    add("wrong-verdict", actual.verdict);
  }
  // P05, P07, and P08 describe the same host.
  const version = `${actual.major}.${actual.minor}.${actual.build}`;
  const entry = observed["P05-production-entry"];
  if (
    entry &&
    (entry.verdict !== actual.verdict ||
      entry.prerequisite !== (actual.verdict === "met" ? "met" : "not-met"))
  ) {
    add("probe-inconsistent", "P05-production-entry");
  }
  const compat = observed["P07-compat-probe"];
  if (compat) {
    const layered = strictVersion(compat["layered-version"]);
    const product = strictUint(compat["layered-product"]);
    if (layered === null || product === null) {
      add("observation-malformed", "P07-compat-probe numbers");
    } else if (
      compat.layer !== "WIN7RTM" ||
      compat["plain-version"] !== version ||
      compat["plain-product"] !== actual.product ||
      compat["plain-verdict"] !== actual.verdict ||
      compat["layered-verdict"] !==
        windowsPolicyVerdict({ product, ...layered }) ||
      compat["observation-changed"] !==
        (compat["layered-version"] === version ? "no" : "yes") ||
      (compat["observation-changed"] === "yes" &&
        compat["layered-verdict"] === "met")
    ) {
      add("probe-inconsistent", "P07-compat-probe");
    }
  }
  const manifestProbe = observed["P08-manifest-probe"];
  if (manifestProbe) {
    if (
      strictUint(manifestProbe["supportedos-entries"]) === null ||
      strictVersion(manifestProbe["legacy-version"]) === null ||
      !["yes", "no"].includes(manifestProbe.embedded)
    ) {
      add("observation-malformed", "P08-manifest-probe");
    } else if (
      manifestProbe["rtl-version"] !== version ||
      manifestProbe.verdict !== actual.verdict ||
      manifestProbe["legacy-differs"] !==
        (manifestProbe["legacy-version"] === version ? "no" : "yes")
    ) {
      add("probe-inconsistent", "P08-manifest-probe");
    }
  }
  return reasons;
}

// The additional minimum-OS obligation: a compatibility layer that took
// effect (and was rejected, above), and a real embedded manifest.
function minimumProbeReasons(byCase) {
  const reasons = [];
  const add = (code, detail) => reasons.push({ code, detail });
  const compat = byCase.get("P07-compat-probe")?.observation;
  if (compat && compat["observation-changed"] !== "yes") {
    add("compat-not-lowered", "P07-compat-probe");
  }
  const manifestProbe = byCase.get("P08-manifest-probe")?.observation;
  if (manifestProbe && manifestProbe.embedded !== "yes") {
    add("manifest-not-embedded", "P08-manifest-probe");
  }
  return reasons;
}

// The records one profile must hold, exactly: every declared case, every
// not-applicable row, and the exit record of every multi-case suite.
function expectedProfileRecords(manifest, suites) {
  const expected = new Map();
  for (const suite of suites) {
    const def = manifest.suites[suite];
    for (const [kase, c] of Object.entries(def.cases)) {
      expected.set(`${suite}/${kase}`, {
        suite,
        case: kase,
        result: "pass",
        evidence: c.evidence,
      });
    }
    for (const kase of def.notApplicable ?? []) {
      expected.set(`${suite}/${kase}`, {
        suite,
        case: kase,
        result: "not-run",
        evidence: "os-runtime",
      });
    }
    if (def.parser !== "single") {
      expected.set(`${suite}/#exit`, {
        suite,
        case: "#exit",
        result: "pass",
        evidence: "process-exit",
      });
    }
  }
  return expected;
}

// One activation profile: NOT RUN without any evidence, PASS only when its
// trusted producer succeeded and its records are exactly the expected ones,
// bound to this candidate, from the expected operating system.
function evaluateProfile(manifest, profile, records, needs, expected) {
  const p = manifest.activation.profiles[profile];
  const mine = records.filter((r) => r.profile === profile);
  const producer = needs ? needs[p.job] : undefined;
  const byCase = new Map();
  if (mine.length === 0 && (producer === undefined || producer === "skipped")) {
    return { status: "NOT RUN", reasons: [], byCase };
  }
  const reasons = [];
  const add = (code, detail) => reasons.push({ code, detail });
  if (producer !== "success") add("producer-not-success", p.job);
  const wanted = expectedProfileRecords(manifest, p.suites);
  const present = new Set();
  for (const r of mine) {
    const key = `${r.suite}/${r.case}`;
    if (r.job !== p.job) add("job-mismatch", `${key} ${r.job}`);
    if (["sha", "tree", "runId", "attempt"].some((f) => r[f] !== expected[f])) {
      add("identity-mismatch", key);
    }
    const want = wanted.get(key);
    if (!want) {
      add("unexpected", key);
      continue;
    }
    if (present.has(key)) add("duplicate", key);
    present.add(key);
    if (r.evidence !== want.evidence) add("evidence-mismatch", key);
    if (r.result !== want.result) {
      add(r.result === "not-run" ? "skipped" : "failed", key);
    }
    if (strictUint(r.osBuild) !== p.os.build) add("wrong-build", key);
    if (r.suite === OBSERVATION_SUITE) byCase.set(r.case, r);
  }
  for (const key of wanted.keys()) {
    if (!present.has(key)) add("missing", key);
  }
  reasons.push(...observationReasons(byCase, p.os));
  return {
    status: reasons.length === 0 ? "PASS" : "FAIL",
    reasons,
    byCase,
  };
}

// The manifest's activation section against the adopted policy. An empty,
// missing, extra, or weakened declaration is inconsistent, so nothing can be
// qualified vacuously.
function activationManifestProblems(manifest) {
  const problems = [];
  const { profiles, requirements, deferred, ownerDecisions } =
    manifest.activation;
  const hostedJobs = new Set(Object.values(manifest.suites).map((s) => s.job));
  const sameSet = (a, b) => [...a].sort().join() === [...b].sort().join();
  const ids = Object.keys(ACTIVATION_POLICY);
  if (!sameSet(Object.keys(requirements ?? {}), ids)) {
    problems.push("activation requirements");
  }
  const used = new Set();
  for (const id of ids) {
    const want = ACTIVATION_POLICY[id];
    const declared = requirements?.[id];
    const p = profiles?.[declared?.profile];
    if (!p) {
      problems.push(`${id} profile`);
      continue;
    }
    used.add(declared.profile);
    const editions = p.os?.editions;
    const editionsOk =
      want.verdict === "met"
        ? Array.isArray(editions) &&
          editions.length === WINDOWS_CLIENT_EDITIONS.length &&
          WINDOWS_CLIENT_EDITIONS.every((e) => editions.includes(e))
        : editions === undefined;
    if (!editionsOk) problems.push(`${id} editions`);
    if (
      want.sameProfileAs !== undefined &&
      declared.profile !== requirements?.[want.sameProfileAs]?.profile
    ) {
      problems.push(`${id} is not bound to the ${want.sameProfileAs} profile`);
    }
    if (
      typeof p.job !== "string" ||
      p.job === "" ||
      hostedJobs.has(p.job) ||
      declared.profile === manifest.hostedProfile ||
      !Array.isArray(p.suites) ||
      !sameSet(p.suites, want.suites) ||
      p.suites.some(
        (s) => Object.keys(manifest.suites[s]?.cases ?? {}).length === 0,
      ) ||
      p.os?.productType !== 1 ||
      p.os.major !== WINDOWS_CLIENT_POLICY.major ||
      p.os.minor !== WINDOWS_CLIENT_POLICY.minor ||
      p.os.build !== want.build ||
      p.os.arch !== "x64" ||
      p.os.verdict !== want.verdict ||
      Boolean(declared.minimumProbes) !== Boolean(want.minimumProbes)
    ) {
      problems.push(`${id} differs from the policy`);
    }
  }
  if (!sameSet(Object.keys(profiles ?? {}), used)) {
    problems.push("activation profiles");
  }
  const jobs = Object.values(profiles ?? {}).map((p) => p.job);
  if (new Set(jobs).size !== jobs.length) problems.push("activation jobs");
  if (
    (deferred ?? []).some(
      (d) =>
        !d.id || !d.reason || d.status !== "NOT RUN" || requirements?.[d.id],
    )
  ) {
    problems.push("activation deferred");
  }
  // The GitHub-hosted runner is a Windows Server: its observation stays pinned
  // as a rejected server, so it can never be read as a client.
  const hosted = manifest.hostedObservation;
  if (
    hosted === undefined ||
    (manifest.hostedProfile === HOSTED_PROFILE &&
      (hosted.productType !== 3 || hosted.verdict !== "server-product"))
  ) {
    problems.push("hosted observation");
  }
  for (const id of REQUIRED_OWNER_DECISIONS) {
    if (!(ownerDecisions ?? []).some((d) => d.id === id)) {
      problems.push(`owner decision ${id}`);
    }
  }
  return problems;
}

// The aggregation. Pure: the self-test drives it with synthetic vectors.
function evaluateAgQ(manifest, input) {
  const {
    records,
    malformed = [],
    transport = [],
    expected,
    needs,
    setNonEmpty,
  } = input;
  const reasons = [];
  const reason = (code, detail) => reasons.push({ code, detail });
  for (const name of malformed) reason("malformed", name);
  // F01: a producer output the transport damaged (undecodable) is rejected.
  for (const job of transport) reason("transport-malformed", job);
  const activationProfiles = manifest.activation.profiles ?? {};
  const activationProblems = activationManifestProblems(manifest);
  for (const problem of activationProblems) {
    reason("manifest-inconsistent", problem);
  }
  const producerJobs = [
    ...new Set(Object.values(manifest.suites).map((s) => s.job)),
  ].sort();
  const multiCase = (suite) => manifest.suites[suite].parser !== "single";

  // Manifest consistency: every requirement covered, observation-required
  // requirements covered by an observation, no undeclared requirement.
  const covering = new Map();
  for (const [suite, def] of Object.entries(manifest.suites)) {
    for (const [kase, c] of Object.entries(def.cases)) {
      for (const req of c.req) {
        if (!manifest.requirements[req]) {
          reason("manifest-inconsistent", `${suite}/${kase} names ${req}`);
          continue;
        }
        if (!covering.has(req)) covering.set(req, []);
        covering.get(req).push({ suite, kase, evidence: c.evidence });
      }
      if (!manifest.evidenceTypes[c.evidence]) {
        reason("manifest-inconsistent", `${suite}/${kase} evidence type`);
      }
    }
  }
  for (const req of Object.keys(manifest.requirements)) {
    if (!covering.has(req)) reason("manifest-inconsistent", `${req} uncovered`);
  }
  for (const req of manifest.observationRequired) {
    const cases = covering.get(req) ?? [];
    if (
      !cases.some((c) => !["synthetic-vector", "static"].includes(c.evidence))
    ) {
      reason("manifest-inconsistent", `${req} has no observation`);
    }
  }
  // E6-QW-A-R2 (F02): FLAG-OFF and V1-GOLDEN are independent obligations.
  // FLAG-OFF is only the baseline/candidate differential; V1-GOLDEN is only
  // the dedicated Face-only versus multi-region golden suite (at least the
  // three Pose conditions). Neither can stand in for the other.
  for (const [req, suite, evidence, minimum] of [
    ["FLAG-OFF", "flag-off-differential", "differential", 2],
    ["V1-GOLDEN", "v1-golden", "integrated", 3],
  ]) {
    const cases = covering.get(req) ?? [];
    if (
      cases.length < minimum ||
      cases.some((c) => c.suite !== suite || c.evidence !== evidence)
    ) {
      reason("manifest-inconsistent", `${req} is not exactly ${suite}`);
    }
  }

  // Producer jobs (needs context).
  if (needs) {
    for (const job of producerJobs) {
      if (!(job in needs)) reason("producer-missing", job);
      else if (needs[job] !== "success")
        reason("producer-not-success", `${job}=${needs[job]}`);
    }
  } else if (expected.requireNeeds) {
    reason("producer-missing", "no needs context");
  }

  const seen = new Map();
  const activationRecords = [];
  for (const r of records) {
    if (
      r === null ||
      typeof r !== "object" ||
      AGQ_FIELDS.some((f) => typeof r[f] !== "string" || r[f] === "") ||
      r.schema !== AGQ_SCHEMA ||
      strictUint(r.osBuild) === null
    ) {
      reason("malformed", "record fields");
      continue;
    }
    const id = `${r.profile}|${r.job}|${r.suite}|${r.case}`;
    if (seen.has(id)) {
      reason("duplicate", id);
      continue;
    }
    seen.set(id, r);
    if (r.platform !== manifest.platform) reason("platform-mismatch", id);
    if (r.sha !== expected.sha) reason("stale-sha", id);
    if (r.tree !== expected.tree) reason("tree-mismatch", id);
    if (r.runId !== expected.runId) reason("run-mismatch", id);
    if (r.attempt !== expected.attempt) reason("attempt-mismatch", id);
    const def = Object.hasOwn(manifest.suites, r.suite)
      ? manifest.suites[r.suite]
      : undefined;
    if (!def) {
      reason("unexpected", id);
      continue;
    }
    // An observation belongs only to the cases that declare one.
    if (
      r.observation !== undefined &&
      !(
        r.suite === OBSERVATION_SUITE &&
        Object.hasOwn(OBSERVATION_FIELDS, r.case)
      )
    ) {
      reason("observation-unexpected", id);
    }
    if (r.profile !== manifest.hostedProfile) {
      if (Object.hasOwn(activationProfiles, r.profile))
        activationRecords.push(r);
      else reason("profile-mismatch", id);
      continue;
    }
    if (r.job !== def.job) reason("job-mismatch", id);
    if (r.case === "#exit") {
      if (!multiCase(r.suite)) reason("unexpected", id);
      else if (r.result !== "pass") reason("failed", id);
      continue;
    }
    const declared = def.cases[r.case];
    if (!declared) {
      if ((def.notApplicable ?? []).includes(r.case)) {
        if (r.result !== "not-run")
          reason("unexpected", `${id} not-applicable`);
      } else {
        reason("unexpected", id);
      }
      continue;
    }
    if (r.evidence !== declared.evidence) {
      reason("evidence-mismatch", `${id} ${r.evidence}!=${declared.evidence}`);
    }
    if (r.result === "not-run") reason("skipped", id);
    else if (r.result !== "pass") reason("failed", id);
  }
  const hostedKey = (job, suite, kase) =>
    `${manifest.hostedProfile}|${job}|${suite}|${kase}`;
  const passing = new Set();
  for (const [suite, def] of Object.entries(manifest.suites)) {
    const expectedCases = [
      ...Object.keys(def.cases),
      ...(def.notApplicable ?? []),
      ...(multiCase(suite) ? ["#exit"] : []),
    ];
    for (const kase of expectedCases) {
      const r = seen.get(hostedKey(def.job, suite, kase));
      if (!r) reason("missing", `${suite}/${kase}`);
      else if (
        r.result === "pass" &&
        def.cases[kase] &&
        r.evidence === def.cases[kase].evidence
      ) {
        passing.add(`${suite}/${kase}`);
      }
    }
  }
  // E6-QW-B1: the hosted observations are consistent with the policy and, for
  // the GitHub-hosted runner, show a rejected Windows Server.
  if (manifest.suites[OBSERVATION_SUITE]) {
    const { job } = manifest.suites[OBSERVATION_SUITE];
    const byCase = new Map();
    for (const r of seen.values()) {
      if (
        r.profile === manifest.hostedProfile &&
        r.job === job &&
        r.suite === OBSERVATION_SUITE
      ) {
        byCase.set(r.case, r);
      }
    }
    const rejected = observationReasons(
      byCase,
      manifest.hostedObservation ?? {},
    );
    for (const r of rejected) reason(r.code, `hosted ${r.detail}`);
    if (rejected.length > 0) {
      for (const kase of Object.keys(OBSERVATION_FIELDS)) {
        passing.delete(`${OBSERVATION_SUITE}/${kase}`);
      }
    }
  }
  const matrix = [...covering.entries()].map(([req, cases]) => {
    const ok = cases.filter((c) => passing.has(`${c.suite}/${c.kase}`)).length;
    return {
      req,
      cases: cases.length,
      ok,
      status: ok === cases.length ? "PASS" : "FAIL",
    };
  });
  matrix.sort((a, b) => a.req.localeCompare(b.req));

  // Full activation qualification (never inferred from hosted evidence).
  const activation = [];
  if (activationProblems.length === 0) {
    const evaluated = new Map(
      Object.keys(activationProfiles).map((profile) => [
        profile,
        evaluateProfile(manifest, profile, activationRecords, needs, expected),
      ]),
    );
    for (const [id, declared] of Object.entries(
      manifest.activation.requirements,
    )) {
      const e = evaluated.get(declared.profile);
      const extra =
        declared.minimumProbes && e.status !== "NOT RUN"
          ? minimumProbeReasons(e.byCase)
          : [];
      activation.push({
        id,
        profile: declared.profile,
        status: extra.length > 0 ? "FAIL" : e.status,
        reasons: [...e.reasons, ...extra],
      });
    }
  }
  // A resolution without a reference to the owner's record is not one.
  const unresolved = (manifest.activation.ownerDecisions ?? []).filter(
    (d) =>
      d.status !== "resolved" ||
      typeof d.reference !== "string" ||
      d.reference === "",
  );
  const al0 = reasons.length === 0 ? "VALIDATED" : "FAILED";
  const activationStatus =
    al0 === "VALIDATED" &&
    activation.length > 0 &&
    activation.every((a) => a.status === "PASS") &&
    unresolved.length === 0
      ? "QUALIFIED"
      : "BLOCKED";
  // Phase D-R2 test 64: a qualified set without its complete AG-C test
  // list fails the checker.
  const finalReasons = [...reasons];
  if (setNonEmpty && activationStatus !== "QUALIFIED") {
    finalReasons.push({
      code: "activation-unqualified-set",
      detail: "kMultiRegionQualifiedPlatforms is not empty",
    });
  }
  return {
    al0: finalReasons.length === 0 ? "VALIDATED" : "FAILED",
    reasons: finalReasons,
    matrix,
    activation,
    deferred: manifest.activation.deferred ?? [],
    unresolved: unresolved.map((d) => d.id),
    activationStatus,
  };
}

function printAgQ(report) {
  for (const row of report.matrix) {
    console.log(
      `${PREFIX} ag-q requirement ${row.req} ${row.status} cases=${row.ok}/${row.cases}`,
    );
  }
  for (const a of report.activation) {
    console.log(
      `${PREFIX} ag-q activation ${a.id} profile=${a.profile} ${a.status}`,
    );
    for (const r of a.reasons.slice(0, 10)) {
      console.log(
        `${PREFIX} ag-q activation ${a.id} rejected ${r.code} ${r.detail}`,
      );
    }
  }
  for (const d of report.deferred) {
    console.log(`${PREFIX} ag-q activation ${d.id} DEFERRED (${d.status})`);
  }
  for (const id of report.unresolved) {
    console.log(`${PREFIX} ag-q owner-decision ${id} UNRESOLVED`);
  }
  const counts = new Map();
  for (const r of report.reasons)
    counts.set(r.code, (counts.get(r.code) ?? 0) + 1);
  for (const r of report.reasons.slice(0, 40)) {
    console.log(`${PREFIX} ag-q rejected ${r.code} ${r.detail}`);
  }
  console.log(
    `${PREFIX} ag-q state-1 al0-infrastructure=${report.al0}${counts.size ? ` (${[...counts].map(([c, n]) => `${c}=${n}`).join(" ")})` : ""}`,
  );
  console.log(
    `${PREFIX} ag-q state-2 activation-qualification=${report.activationStatus} not-run=${report.activation.filter((a) => a.status === "NOT RUN").length} unresolved=${report.unresolved.join(",") || "none"}`,
  );
}

function runAgQ(args) {
  const dir = resolve(args[0] ?? "");
  const option = (name) => {
    const at = args.indexOf(name);
    return at >= 0 ? args[at + 1] : undefined;
  };
  const loaded = loadAgQManifest();
  // --profile <id>: evaluate a local (non-CI) evidence run under its own
  // profile label; the hosted profile is never claimed for it.
  const profile = option("--profile");
  if (
    profile !== undefined &&
    (profile === loaded.hostedProfile || loaded.activation.profiles[profile])
  ) {
    fail("--profile must not name the hosted or an activation profile");
  }
  // A local host is not the hosted runner: its observations only have to be
  // consistent with the policy.
  const manifest = profile
    ? { ...loaded, hostedProfile: profile, hostedObservation: {} }
    : loaded;
  const sha =
    option("--expect-sha") ??
    process.env.GITHUB_SHA ??
    gitOutput(["rev-parse", "HEAD"]);
  const expected = {
    sha,
    tree: option("--expect-tree") ?? gitOutput(["rev-parse", `${sha}^{tree}`]),
    runId: option("--expect-run") ?? process.env.GITHUB_RUN_ID ?? "local",
    attempt:
      option("--expect-attempt") ?? process.env.GITHUB_RUN_ATTEMPT ?? "0",
    requireNeeds: process.env.GITHUB_ACTIONS === "true",
  };
  if (!expected.sha || !expected.tree)
    fail("cannot resolve the expected commit and tree");
  const needsPath = join(dir, "needs.json");
  const needs = existsSync(needsPath)
    ? JSON.parse(readFileSync(needsPath, "utf8"))
    : null;
  const { records, malformed } = readEvidenceDir(dir);
  // F01: transport.json lists the producer outputs that did not decode; with
  // a needs context it must exist (written by --ag-q-unpack-needs).
  const transportPath = join(dir, "transport.json");
  let transport = [];
  if (existsSync(transportPath)) {
    try {
      const listed = JSON.parse(readFileSync(transportPath, "utf8"));
      transport = Array.isArray(listed)
        ? listed.map((job) => String(job))
        : ["transport.json"];
    } catch {
      transport = ["transport.json"];
    }
  } else if (needs) {
    transport = ["transport.json missing"];
  }
  const report = evaluateAgQ(manifest, {
    records,
    malformed,
    transport,
    expected,
    needs,
    setNonEmpty: qualifiedSetNonEmpty(),
  });
  console.log(
    `${PREFIX} ag-q records=${records.length} profile=${manifest.hostedProfile} run=${expected.runId} attempt=${expected.attempt} needs=${needs ? "checked" : "NOT CHECKED (local)"}`,
  );
  printAgQ(report);
  if (report.al0 !== "VALIDATED")
    fail("AG-Q AL-0 infrastructure evidence rejected");
  if (
    args.includes("--require-activation") &&
    report.activationStatus !== "QUALIFIED"
  ) {
    fail("full activation qualification is BLOCKED");
  }
}

// Cases the producers' sources declare but the hand-authored manifest does
// not. It reads the MA-S checks of this script and the case names written
// literally in the Pose lane worker and coordinator tables; names those tables
// compute, and a declared case nobody produces, are still found only by the
// aggregation. The requirement and evidence type of a new case stay a decision
// made by hand in the manifest.
function undeclaredProducerCases(manifest) {
  const literalCases = (file) => {
    const text = readFileSync(join(repoRoot, "tools", file), "utf8");
    const table = text
      .replaceAll("\r\n", "\n")
      .match(/\nconst CASES = \[\n([\s\S]*?)\n\];\n/);
    const names = [...(table?.[1] ?? "").matchAll(/\bname: "([^"]+)"/g)];
    if (names.length === 0) fail(`no case table in ${file}`);
    return names.map((m) => m[1]);
  };
  const activation = runStatic(repoRoot).map((r) => r.id);
  return Object.entries({
    "pose-lane-worker": literalCases("check-native-pose-lane-worker.mjs"),
    "multi-region-coordinator": literalCases(
      "check-multi-region-coordinator.mjs",
    ),
    "mr-activation": activation,
    "mr-activation-opencv": activation,
  }).flatMap(([suite, produced]) => {
    const { cases, notApplicable = [] } = manifest.suites[suite];
    return produced
      .filter((k) => !Object.hasOwn(cases, k) && !notApplicable.includes(k))
      .map((k) => `${suite}/${k}`);
  });
}

// Synthetic vectors for the aggregation itself (never evidence for a
// requirement: the self-test only proves the checker rejects bad evidence).
function runAgQSelfTest() {
  const manifest = loadAgQManifest();
  const expected = {
    sha: "a".repeat(40),
    tree: "b".repeat(40),
    runId: "1000",
    attempt: "1",
    requireNeeds: true,
  };
  const base = {
    schema: AGQ_SCHEMA,
    platform: manifest.platform,
    profile: manifest.hostedProfile,
    osBuild: "26100",
    sha: expected.sha,
    tree: expected.tree,
    runId: expected.runId,
    attempt: expected.attempt,
  };
  // E6-QW-B1: synthetic P05-P08 observations of one host, in the shape the
  // windows-prerequisite result lines carry.
  const observationsOf = ({ product, build, edition, verdict }) => {
    const version = `10.0.${build}`;
    return {
      "P05-production-entry": {
        prerequisite: verdict === "met" ? "met" : "not-met",
        verdict,
      },
      "P06-actual-observation": {
        source: "direct",
        api: "yes",
        queried: "yes",
        status: "0",
        platform: "2",
        product,
        major: "10",
        minor: "0",
        build,
        edition,
        arch: "x64",
        "native-arch": "x64",
        verdict,
      },
      "P07-compat-probe": {
        layer: "WIN7RTM",
        "plain-version": version,
        "plain-product": product,
        "plain-verdict": verdict,
        "layered-version": "6.1.7600",
        "layered-product": product,
        "layered-verdict":
          product === "3" ? "server-product" : "unsupported-version",
        "observation-changed": "yes",
      },
      "P08-manifest-probe": {
        embedded: "yes",
        "supportedos-entries": "0",
        "legacy-version": "6.2.9200",
        "rtl-version": version,
        "legacy-differs": "yes",
        verdict,
      },
    };
  };
  const hostedHost = {
    product: "3",
    build: "26100",
    edition: "8",
    verdict: "server-product",
  };
  const clientHost = {
    product: "1",
    build: "26200",
    edition: "48",
    verdict: "met",
  };
  const predecessorHost = {
    product: "1",
    build: "26100",
    edition: "48",
    verdict: "below-client-minimum",
  };
  const withObservations = (list, host) => {
    const observations = observationsOf(host);
    return list.map((r) =>
      r.suite === OBSERVATION_SUITE && Object.hasOwn(observations, r.case)
        ? { ...r, observation: observations[r.case] }
        : r,
    );
  };
  const valid = [];
  for (const [suite, def] of Object.entries(manifest.suites)) {
    for (const [kase, c] of Object.entries(def.cases)) {
      valid.push({
        ...base,
        job: def.job,
        suite,
        case: kase,
        result: "pass",
        evidence: c.evidence,
      });
    }
    for (const kase of def.notApplicable ?? []) {
      valid.push({
        ...base,
        job: def.job,
        suite,
        case: kase,
        result: "not-run",
        evidence: "os-runtime",
      });
    }
    if (def.parser !== "single") {
      valid.push({
        ...base,
        job: def.job,
        suite,
        case: "#exit",
        result: "pass",
        evidence: "process-exit",
      });
    }
  }
  valid.splice(0, valid.length, ...withObservations(valid, hostedHost));
  const jobs = [...new Set(Object.values(manifest.suites).map((s) => s.job))];
  const allSuccess = Object.fromEntries(jobs.map((j) => [j, "success"]));
  const clone = (list) => structuredClone(list);
  const pick = (list, suite, kase) =>
    list.find((r) => r.suite === suite && r.case === kase);
  // The complete, correct records of one activation profile on `host`.
  const profileRecords = (profile, host) => {
    const p = manifest.activation.profiles[profile];
    return withObservations(
      [...expectedProfileRecords(manifest, p.suites).values()].map((e) => ({
        ...base,
        profile,
        osBuild: host.build,
        job: p.job,
        ...e,
      })),
      host,
    );
  };
  const client = (host = clientHost) => profileRecords("win11-client", host);
  const predecessor = (host = predecessorHost) =>
    profileRecords("predecessor-os", host);
  const clientJob = manifest.activation.profiles["win11-client"].job;
  const predecessorJob = manifest.activation.profiles["predecessor-os"].job;
  const activationNeeds = {
    ...allSuccess,
    [clientJob]: "success",
    [predecessorJob]: "success",
  };
  // Complete hosted and activation evidence (R-D2-1 resolved in the copy)
  // with one fault applied to the client's or the predecessor's records.
  const activationCase = (
    { client: c = client(), predecessor: d = predecessor() },
    extra = {},
  ) => ({
    records: [...clone(valid), ...c, ...d],
    manifest: resolvedManifest,
    needs: activationNeeds,
    ...extra,
  });
  const editClient = (suite, kase, edit) => {
    const list = client();
    edit(pick(list, suite, kase));
    return list;
  };
  const CLIENT = "ACT-WIN11-CLIENT";
  const PREDECESSOR = "ACT-PREDECESSOR-REJECTION";
  const MINIMUM = "ACT-MANIFEST-COMPAT-MIN";
  const allPass = {
    [CLIENT]: "PASS",
    [PREDECESSOR]: "PASS",
    [MINIMUM]: "PASS",
  };
  const clientOnlyFails = {
    [CLIENT]: "FAIL",
    [PREDECESSOR]: "PASS",
    [MINIMUM]: "FAIL",
  };
  // A fault of the client profile alone, rejected with `code`.
  const clientRejected = (code) => ({
    al0: "VALIDATED",
    activation: "BLOCKED",
    rejects: [[CLIENT, code]],
    statuses: clientOnlyFails,
  });
  const predecessorRejected = (code) => ({
    al0: "VALIDATED",
    activation: "BLOCKED",
    rejects: [[PREDECESSOR, code]],
    statuses: { [CLIENT]: "PASS", [PREDECESSOR]: "FAIL", [MINIMUM]: "PASS" },
  });
  const resolvedManifest = {
    ...manifest,
    activation: {
      ...manifest.activation,
      ownerDecisions: manifest.activation.ownerDecisions.map((d) => ({
        ...d,
        status: "resolved",
        reference: "self-test",
      })),
    },
  };
  const editionsCase = (editions) => () => {
    const changed = structuredClone(resolvedManifest);
    changed.activation.profiles["win11-client"].os.editions = editions;
    return { records: clone(valid), manifest: changed };
  };
  const editionsRejected = {
    code: "manifest-inconsistent",
    detail: `${CLIENT} editions`,
  };
  // The identities the producers gained with MA-S12 (contained admission), the
  // Pose diagnostics cases, and the bounded Pose recovery (#676).
  // Hand-written, evidence type included: `valid` derives from the manifest,
  // so it cannot show an identity the manifest does not declare or declares
  // with another type. Each fault is applied to all of them at once and must
  // be rejected with exactly the listed reasons, one set per identity and
  // nothing else.
  const reconciled = [
    ["multi-region-coordinator", "mr-activation", "MA-S12", "static"],
    ["windows-qualification", "mr-activation-opencv", "MA-S12", "static"],
    ...[
      "pose-diagnostics",
      "pose-diagnostics-failure",
      "pose-recovery",
      "pose-recovery-exhausted",
      "pose-recovery-stop",
    ].map((kase) => [
      "multi-region-coordinator",
      "multi-region-coordinator",
      kase,
      "os-runtime",
    ]),
    ...[
      "diagnostics",
      "diagnostics-failure",
      "recovery-policy",
      "recovery-fencing",
      "recovery-streak",
      "recovery-reset",
      "recovery-ordinary-loss",
      "recovery-unrecoverable",
      "recovery-replacement-start",
      "recovery-cleanup-unconfirmed",
      "recovery-compromise",
      "recovery-stop",
      "recovery-cycles",
    ].map((kase) => [
      "pose-lane-worker",
      "pose-lane-worker",
      kase,
      "os-runtime",
    ]),
    ["pose-lane-worker", "pose-lane-worker-static", "PW09", "static"],
  ].map(([job, suite, kase, evidence]) => ({
    ...base,
    job,
    suite,
    case: kase,
    result: "pass",
    evidence,
  }));
  const idOf = (r) => `${r.profile}|${r.job}|${r.suite}|${r.case}`;
  const isReconciled = (r) =>
    reconciled.some((k) => k.suite === r.suite && k.case === r.case);
  const others = valid.filter((r) => !isReconciled(r));
  const missingReconciled = reconciled.map((r) => [
    "missing",
    `${r.suite}/${r.case}`,
  ]);
  const reconciledFault = (edit, reasonsOf) => {
    const edited = reconciled.map((r) => ({ ...r, ...edit(r) }));
    return [
      () => ({ records: [...clone(others), ...edited] }),
      { exactly: edited.flatMap(reasonsOf) },
    ];
  };
  const reconciledRequirements = ["AL0-GATE", "E5", "E6-D"];
  const vectors = [
    [
      "V00 complete-hosted-evidence",
      () => ({ records: clone(valid) }),
      { al0: "VALIDATED", activation: "BLOCKED" },
    ],
    [
      "V01 missing",
      () => ({
        records: clone(valid).filter(
          (r) => !(r.suite === "windows-e6q" && r.case === "t-r2-01-7"),
        ),
      }),
      { code: "missing" },
    ],
    [
      "V02 unexpected",
      () => ({
        records: [
          ...clone(valid),
          {
            ...base,
            job: "windows-qualification",
            suite: "windows-e6q",
            case: "t-r2-01-9",
            result: "pass",
            evidence: "integrated",
          },
        ],
      }),
      { code: "unexpected" },
    ],
    [
      "V03 duplicated",
      () => ({
        records: [
          ...clone(valid),
          { ...pick(valid, "windows-e6q", "test-53") },
        ],
      }),
      { code: "duplicate" },
    ],
    [
      "V04 skipped",
      () => {
        const l = clone(valid);
        pick(l, "windows-e6q", "test-54").result = "not-run";
        return { records: l };
      },
      { code: "skipped" },
    ],
    [
      "V05 failed",
      () => {
        const l = clone(valid);
        pick(l, "windows-job", "host-job").result = "fail";
        return { records: l };
      },
      { code: "failed" },
    ],
    [
      "V06 cancelled-producer",
      () => ({
        records: clone(valid),
        needs: { ...allSuccess, "windows-qualification": "cancelled" },
      }),
      { code: "producer-not-success" },
    ],
    [
      "V07 skipped-producer",
      () => ({
        records: clone(valid),
        needs: { ...allSuccess, "windows-cleanup": "skipped" },
      }),
      { code: "producer-not-success" },
    ],
    [
      "V08 stale-sha",
      () => {
        const l = clone(valid);
        pick(l, "windows-prerequisite", "P06-actual-observation").sha =
          "c".repeat(40);
        return { records: l };
      },
      { code: "stale-sha" },
    ],
    [
      "V09 wrong-tree",
      () => {
        const l = clone(valid);
        pick(l, "windows-prerequisite", "P06-actual-observation").tree =
          "d".repeat(40);
        return { records: l };
      },
      { code: "tree-mismatch" },
    ],
    [
      "V10 wrong-run",
      () => {
        const l = clone(valid);
        pick(l, "windows-e6q", "t-r2-01-5").runId = "999";
        return { records: l };
      },
      { code: "run-mismatch" },
    ],
    [
      "V11 wrong-attempt",
      () => {
        const l = clone(valid);
        pick(l, "windows-e6q", "t-r2-01-5").attempt = "2";
        return { records: l };
      },
      { code: "attempt-mismatch" },
    ],
    [
      "V12 wrong-profile",
      () => {
        const l = clone(valid);
        pick(l, "windows-job", "host-job").profile = "self-hosted-unknown";
        return { records: l };
      },
      { code: "profile-mismatch" },
    ],
    [
      "V13 wrong-job",
      () => {
        const l = clone(valid);
        pick(l, "windows-e6q", "test-53").job = "multi-region-coordinator";
        return { records: l };
      },
      { code: "job-mismatch" },
    ],
    [
      "V14 missing-producer-job",
      () => {
        const n = { ...allSuccess };
        delete n["windows-qualification"];
        return { records: clone(valid), needs: n };
      },
      { code: "producer-missing" },
    ],
    [
      "V15 synthetic-labeled-actual",
      () => {
        const l = clone(valid);
        pick(l, "windows-prerequisite", "P03-boundaries").evidence =
          "actual-os-observation";
        return { records: l };
      },
      { code: "evidence-mismatch" },
    ],
    [
      "V16 actual-replaced-by-synthetic",
      () => {
        const l = clone(valid);
        pick(l, "windows-prerequisite", "P06-actual-observation").evidence =
          "synthetic-vector";
        return { records: l };
      },
      { code: "evidence-mismatch" },
    ],
    [
      "V17 simulated-row-as-observation",
      () => {
        const l = clone(valid);
        pick(l, "containment-setup", "R11").evidence = "os-runtime";
        return { records: l };
      },
      { code: "evidence-mismatch" },
    ],
    [
      "V18 wrong-platform",
      () => {
        const l = clone(valid);
        pick(l, "pose-lane-worker", "slot").platform = "linux";
        return { records: l };
      },
      { code: "platform-mismatch" },
    ],
    [
      "V19 failed-producer-exit",
      () => {
        const l = clone(valid);
        pick(l, "multi-region-coordinator", "#exit").result = "fail";
        return { records: l };
      },
      { code: "failed" },
    ],
    [
      "V20 malformed-record",
      () => {
        const l = clone(valid);
        delete pick(l, "windows-job", "assignment").tree;
        return { records: l };
      },
      { code: "malformed" },
    ],
    [
      "V21 not-applicable-claimed-pass",
      () => {
        const l = clone(valid);
        pick(l, "multi-region-coordinator", "class-unverified-unknown").result =
          "pass";
        return { records: l };
      },
      { code: "unexpected" },
    ],
    [
      "V22 no-needs-context",
      () => ({ records: clone(valid), needs: null }),
      { code: "producer-missing" },
    ],
    [
      "V23 test-64-set-without-ag-c",
      () => ({ records: clone(valid), setNonEmpty: true }),
      { code: "activation-unqualified-set" },
    ],
    [
      "V24 all-profiles-but-r-d2-1-unresolved",
      () =>
        activationCase(
          {},
          {
            manifest: {
              ...manifest,
              activation: {
                ...manifest.activation,
                ownerDecisions: manifest.activation.ownerDecisions.map((d) => ({
                  ...d,
                  status: "unresolved",
                  reference: undefined,
                })),
              },
            },
          },
        ),
      { al0: "VALIDATED", activation: "BLOCKED", statuses: allPass },
    ],
    [
      "V25 synthetic-client-evidence",
      () =>
        activationCase({
          client: editClient(
            OBSERVATION_SUITE,
            "P06-actual-observation",
            (r) => {
              r.evidence = "synthetic-vector";
            },
          ),
        }),
      clientRejected("evidence-mismatch"),
    ],
    [
      "V26 older-client-build",
      () =>
        activationCase({
          client: client({
            ...clientHost,
            build: "22631",
            verdict: "below-client-minimum",
          }),
        }),
      clientRejected("wrong-build"),
    ],
    [
      "V27 complete-activation-control",
      () => activationCase({}),
      { al0: "VALIDATED", activation: "QUALIFIED", statuses: allPass },
    ],
    // E6-QW-A-R2 (F02): golden evidence is its own obligation.
    [
      "V28 missing-golden-evidence",
      () => ({ records: clone(valid).filter((r) => r.suite !== "v1-golden") }),
      { code: "missing" },
    ],
    [
      "V29 flag-off-reused-as-golden",
      () => ({
        records: clone(valid).filter((r) => r.suite !== "v1-golden"),
        manifest: {
          ...manifest,
          suites: {
            ...Object.fromEntries(
              Object.entries(manifest.suites).filter(
                ([suite]) => suite !== "v1-golden",
              ),
            ),
            "flag-off-differential": {
              ...manifest.suites["flag-off-differential"],
              cases: Object.fromEntries(
                Object.entries(
                  manifest.suites["flag-off-differential"].cases,
                ).map(([kase, c]) => [
                  kase,
                  { ...c, req: [...c.req, "V1-GOLDEN"] },
                ]),
              ),
            },
          },
        },
      }),
      { code: "manifest-inconsistent" },
    ],
    [
      "V30 differential-labeled-golden",
      () => {
        const l = clone(valid);
        pick(l, "v1-golden", "golden-pose-varying").evidence = "differential";
        return { records: l };
      },
      { code: "evidence-mismatch" },
    ],
    // E6-QW-B1 (N01): client qualification from observed evidence only.
    [
      "V31 server-as-client",
      () =>
        activationCase({
          client: client({
            ...clientHost,
            product: "3",
            verdict: "server-product",
          }),
        }),
      clientRejected("wrong-sku"),
    ],
    [
      "V32 wrong-predecessor-build",
      () =>
        activationCase({
          predecessor: predecessor({ ...predecessorHost, build: "22631" }),
        }),
      predecessorRejected("wrong-build"),
    ],
    [
      "V33 admitted-predecessor",
      () =>
        activationCase({
          predecessor: predecessor({ ...predecessorHost, verdict: "met" }),
        }),
      predecessorRejected("wrong-verdict"),
    ],
    [
      "V34 unknown-activation-producer",
      () => {
        const needs = { ...activationNeeds };
        delete needs[clientJob];
        return activationCase({}, { needs });
      },
      clientRejected("producer-not-success"),
    ],
    [
      "V35 failed-activation-producer",
      () =>
        activationCase(
          {},
          { needs: { ...activationNeeds, [clientJob]: "failure" } },
        ),
      clientRejected("producer-not-success"),
    ],
    [
      "V36 missing-client-exit",
      () =>
        activationCase({
          client: client().filter(
            (r) => !(r.suite === "windows-e6q" && r.case === "#exit"),
          ),
        }),
      clientRejected("missing"),
    ],
    [
      "V37 unexpected-client-case",
      () =>
        activationCase({
          client: [
            ...client(),
            {
              ...pick(client(), "windows-e6q", "test-53"),
              case: "t-r2-01-9",
            },
          ],
        }),
      clientRejected("unexpected"),
    ],
    [
      "V38 failed-client-exit",
      () =>
        activationCase({
          client: editClient("windows-job", "#exit", (r) => {
            r.result = "fail";
          }),
        }),
      clientRejected("failed"),
    ],
    [
      "V39 hosted-run-as-client",
      () =>
        activationCase({
          client: client(hostedHost).map((r) => ({
            ...r,
            job: "windows-qualification",
          })),
        }),
      clientRejected("job-mismatch"),
    ],
    [
      "V40 client-observation-missing",
      () =>
        activationCase({
          client: editClient(
            OBSERVATION_SUITE,
            "P06-actual-observation",
            (r) => {
              delete r.observation;
            },
          ),
        }),
      clientRejected("observation-missing"),
    ],
    [
      "V41 non-numeric-os-build",
      () =>
        activationCase({
          client: editClient("windows-job", "host-job", (r) => {
            r.osBuild = "26200abc";
          }),
        }),
      { code: "malformed" },
    ],
    [
      "V42 non-decimal-observation",
      () =>
        activationCase({
          client: client({ ...clientHost, build: "0x6658" }).map((r) => ({
            ...r,
            osBuild: "26200",
          })),
        }),
      clientRejected("observation-malformed"),
    ],
    [
      "V43 os-build-differs-from-observation",
      () =>
        activationCase({
          client: client({ ...clientHost, build: "26201" }).map((r) => ({
            ...r,
            osBuild: "26200",
          })),
        }),
      clientRejected("os-build-mismatch"),
    ],
    [
      "V44 later-build-admitted-not-qualified",
      () =>
        activationCase({ client: client({ ...clientHost, build: "26201" }) }),
      clientRejected("wrong-build"),
    ],
    [
      "V45 wrong-client-architecture",
      () =>
        activationCase({
          client: editClient(
            OBSERVATION_SUITE,
            "P06-actual-observation",
            (r) => {
              r.observation["native-arch"] = "arm64";
            },
          ),
        }),
      clientRejected("wrong-architecture"),
    ],
    [
      "V46 wrong-client-edition",
      () => activationCase({ client: client({ ...clientHost, edition: "4" }) }),
      clientRejected("wrong-sku"),
    ],
    [
      "V47 ineffective-compat-layer",
      () =>
        activationCase({
          client: editClient(OBSERVATION_SUITE, "P07-compat-probe", (r) => {
            r.observation["layered-version"] = r.observation["plain-version"];
            r.observation["layered-verdict"] = r.observation["plain-verdict"];
            r.observation["observation-changed"] = "no";
          }),
        }),
      {
        al0: "VALIDATED",
        activation: "BLOCKED",
        rejects: [[MINIMUM, "compat-not-lowered"]],
        statuses: { ...allPass, [MINIMUM]: "FAIL" },
      },
    ],
    [
      "V48 retired-profile",
      () =>
        activationCase({
          client: client().map((r) => ({ ...r, profile: "win10-10240" })),
        }),
      { code: "profile-mismatch" },
    ],
    [
      "V49 empty-activation-manifest",
      () => ({
        records: clone(valid),
        manifest: {
          ...resolvedManifest,
          activation: {
            ...resolvedManifest.activation,
            profiles: {},
            requirements: {},
          },
        },
      }),
      { code: "manifest-inconsistent" },
    ],
    [
      "V50 hosted-claims-workstation",
      () => ({ records: withObservations(clone(valid), predecessorHost) }),
      { code: "wrong-sku" },
    ],
    [
      "V51 hosted-verdict-inconsistent",
      () => ({
        records: withObservations(clone(valid), {
          ...hostedHost,
          verdict: "met",
        }),
      }),
      { code: "verdict-inconsistent" },
    ],
    [
      "V52 stale-client-evidence",
      () =>
        activationCase({
          client: editClient("windows-job", "host-job", (r) => {
            r.sha = "c".repeat(40);
          }),
        }),
      { code: "stale-sha", rejects: [[CLIENT, "identity-mismatch"]] },
    ],
    [
      "V53 duplicate-client-evidence",
      () =>
        activationCase({
          client: [...client(), pick(client(), "windows-e6q", "test-53")],
        }),
      { code: "duplicate" },
    ],
    [
      "V54 resolution-without-reference",
      () =>
        activationCase(
          {},
          {
            manifest: {
              ...manifest,
              activation: {
                ...manifest.activation,
                ownerDecisions: manifest.activation.ownerDecisions.map((d) => ({
                  ...d,
                  status: "resolved",
                  reference: undefined,
                })),
              },
            },
          },
        ),
      { al0: "VALIDATED", activation: "BLOCKED", statuses: allPass },
    ],
    [
      "V55 skipped-client-case",
      () =>
        activationCase({
          client: editClient("windows-e6q", "test-54", (r) => {
            r.result = "not-run";
          }),
        }),
      clientRejected("skipped"),
    ],
    [
      "V56 observation-on-synthetic-case",
      () => {
        const l = clone(valid);
        pick(l, OBSERVATION_SUITE, "P03-boundaries").observation = {
          verdict: "met",
        };
        return { records: l };
      },
      { code: "observation-unexpected" },
    ],
    [
      "V57 failed-observation-query",
      () =>
        activationCase({
          client: editClient(
            OBSERVATION_SUITE,
            "P06-actual-observation",
            (r) => {
              r.observation.queried = "no";
            },
          ),
        }),
      clientRejected("observation-source"),
    ],
    [
      "V58 client-without-needs-context",
      () =>
        activationCase(
          {},
          { needs: null, expected: { ...expected, requireNeeds: false } },
        ),
      {
        al0: "VALIDATED",
        activation: "BLOCKED",
        rejects: [
          [CLIENT, "producer-not-success"],
          [PREDECESSOR, "producer-not-success"],
        ],
      },
    ],
    [
      "V59 predecessor-not-run",
      () => {
        const needs = { ...activationNeeds };
        delete needs[predecessorJob];
        return activationCase({ predecessor: [] }, { needs });
      },
      {
        al0: "VALIDATED",
        activation: "BLOCKED",
        statuses: { ...allPass, [PREDECESSOR]: "NOT RUN" },
      },
    ],
    [
      "V60 weakened-manifest-build",
      () => {
        const weakened = structuredClone(resolvedManifest);
        weakened.activation.profiles["win11-client"].os.build = 26100;
        return { records: clone(valid), manifest: weakened };
      },
      { code: "manifest-inconsistent" },
    ],
    [
      "V61 malformed-observation-tokens",
      () =>
        activationCase({
          client: editClient(OBSERVATION_SUITE, "P08-manifest-probe", (r) => {
            r.observation = { "#malformed": "yes" };
          }),
        }),
      clientRejected("observation-malformed"),
    ],
    [
      "V62 hosted-observation-missing",
      () => {
        const l = clone(valid);
        delete pick(l, OBSERVATION_SUITE, "P06-actual-observation").observation;
        return { records: l };
      },
      { code: "observation-missing" },
    ],
    [
      "V63 owner-decision-removed",
      () => ({
        records: clone(valid),
        manifest: {
          ...manifest,
          activation: { ...manifest.activation, ownerDecisions: [] },
        },
      }),
      { code: "manifest-inconsistent" },
    ],
    [
      "V64 observation-parser",
      () => {
        // The producer's own result lines, through the real parser.
        const prefix = "[windows-prerequisite] case=";
        const [good, synthetic, bad] = parseSuiteOutput(
          "prefixed-evidence",
          [
            `${prefix}P05-production-entry evidence=actual-os-observation ok prerequisite=met verdict=met`,
            `${prefix}P03-boundaries evidence=synthetic-vector ok vectors=29`,
            `${prefix}P08-manifest-probe evidence=actual-manifest-probe ok embedded=yes embedded=no`,
          ].join("\r\n"),
        );
        return {
          records: clone(valid),
          precondition:
            JSON.stringify(good?.observation) ===
              '{"prerequisite":"met","verdict":"met"}' &&
            synthetic !== undefined &&
            synthetic.observation === undefined &&
            JSON.stringify(bad?.observation) === '{"#malformed":"yes"}',
        };
      },
      { al0: "VALIDATED", activation: "BLOCKED" },
    ],
    [
      "V65 inherited-profile-name",
      () =>
        activationCase({
          client: client().map((r) => ({ ...r, profile: "constructor" })),
        }),
      { code: "profile-mismatch" },
    ],
    [
      "V66 hosted-observation-unpinned",
      () => ({
        records: clone(valid),
        manifest: { ...manifest, hostedObservation: {} },
      }),
      { code: "manifest-inconsistent" },
    ],
    // E6-QW-B1-R1 (F01): the client editions and the minimum-client profile
    // are pinned by the evaluator, not taken from the manifest.
    ["V67 extra-client-edition", editionsCase([48, 101, 4]), editionsRejected],
    ["V68 missing-client-edition", editionsCase([48]), editionsRejected],
    [
      "V69 duplicate-client-edition",
      editionsCase([48, 101, 48]),
      editionsRejected,
    ],
    ["V70 repeated-single-edition", editionsCase([48, 48]), editionsRejected],
    [
      "V71 non-numeric-client-edition",
      editionsCase(["48", "101"]),
      editionsRejected,
    ],
    [
      "V72 minimum-probes-on-another-profile",
      () => {
        // A second profile identical to the client's except for its job.
        const split = structuredClone(resolvedManifest);
        const { profiles, requirements } = split.activation;
        profiles["other-client"] = {
          ...structuredClone(profiles["win11-client"]),
          job: "other-client-job",
        };
        requirements[MINIMUM].profile = "other-client";
        return { records: clone(valid), manifest: split };
      },
      {
        code: "manifest-inconsistent",
        detail: `${MINIMUM} is not bound to the ${CLIENT} profile`,
      },
    ],
    [
      "V73 reconciled-complete",
      () => ({
        records: [...clone(others), ...clone(reconciled)],
        precondition: valid.length === others.length + reconciled.length,
      }),
      {
        al0: "VALIDATED",
        activation: "BLOCKED",
        statuses: {
          [CLIENT]: "NOT RUN",
          [PREDECESSOR]: "NOT RUN",
          [MINIMUM]: "NOT RUN",
        },
        requirements: { status: "PASS", ids: reconciledRequirements },
      },
    ],
    [
      "V74 reconciled-undeclared",
      () => {
        const undeclared = structuredClone(manifest);
        for (const r of reconciled) {
          delete undeclared.suites[r.suite].cases[r.case];
        }
        return { records: clone(valid), manifest: undeclared };
      },
      { exactly: reconciled.map((r) => ["unexpected", idOf(r)]) },
    ],
    [
      "V75 reconciled-missing",
      () => ({ records: clone(others) }),
      {
        exactly: missingReconciled,
        requirements: { status: "FAIL", ids: reconciledRequirements },
      },
    ],
    [
      "V76 reconciled-duplicated",
      () => ({ records: [...clone(valid), ...clone(reconciled)] }),
      { exactly: reconciled.map((r) => ["duplicate", idOf(r)]) },
    ],
    [
      "V77 reconciled-wrong-producer",
      ...reconciledFault(
        () => ({ job: "windows-cleanup" }),
        (r) => [
          ["job-mismatch", idOf(r)],
          ["missing", `${r.suite}/${r.case}`],
        ],
      ),
    ],
    [
      "V78 reconciled-wrong-runner",
      ...reconciledFault(
        () => ({ profile: "github-ubuntu-latest" }),
        (r) => [
          ["profile-mismatch", idOf(r)],
          ["missing", `${r.suite}/${r.case}`],
        ],
      ),
    ],
    [
      "V79 reconciled-wrong-evidence",
      ...reconciledFault(
        () => ({ evidence: "synthetic-vector" }),
        (r) => [
          [
            "evidence-mismatch",
            `${idOf(r)} synthetic-vector!=${reconciled.find((k) => idOf(k) === idOf(r)).evidence}`,
          ],
        ],
      ),
    ],
    [
      "V80 reconciled-failed",
      () => ({
        records: [
          ...clone(others),
          ...reconciled.map((r) => ({ ...r, result: "fail" })),
        ],
      }),
      {
        exactly: reconciled.map((r) => ["failed", idOf(r)]),
        requirements: { status: "FAIL", ids: reconciledRequirements },
      },
    ],
    [
      "V81 reconciled-skipped",
      ...reconciledFault(
        () => ({ result: "not-run" }),
        (r) => [["skipped", idOf(r)]],
      ),
    ],
    [
      "V82 reconciled-near-miss",
      ...reconciledFault(
        // Never a prefix or pattern match of a declared case.
        (r) => ({ case: `${r.case}-2` }),
        (r) => [
          ["unexpected", idOf(r)],
          ["missing", `${r.suite}/${r.case.slice(0, -2)}`],
        ],
      ),
    ],
    [
      // A producer case without a manifest entry fails here, before a
      // dispatched Native CI run rejects its evidence.
      "V83 producer-cases-declared",
      () => {
        const undeclared = undeclaredProducerCases(manifest);
        for (const id of undeclared) {
          console.log(`${PREFIX} ag-q undeclared producer case ${id}`);
        }
        return {
          records: clone(valid),
          precondition: undeclared.length === 0,
        };
      },
      { al0: "VALIDATED", activation: "BLOCKED" },
    ],
  ];
  let failures = 0;
  for (const [name, build, want] of vectors) {
    const v = build();
    const report = evaluateAgQ(v.manifest ?? manifest, {
      records: v.records,
      malformed: [],
      expected: v.expected ?? expected,
      needs: v.needs === undefined ? allSuccess : v.needs,
      setNonEmpty: v.setNonEmpty ?? false,
    });
    let ok;
    if (want.exactly) {
      const list = (pairs) => JSON.stringify(pairs.map(String).sort());
      ok =
        report.al0 === "FAILED" &&
        report.activationStatus === "BLOCKED" &&
        list(report.reasons.map((r) => [r.code, r.detail])) ===
          list(want.exactly);
    } else if (want.code) {
      ok =
        report.al0 === "FAILED" &&
        report.reasons.some(
          (r) =>
            r.code === want.code &&
            (want.detail === undefined || r.detail === want.detail),
        );
    } else {
      ok =
        report.al0 === want.al0 && report.activationStatus === want.activation;
    }
    const row = (id) => report.activation.find((a) => a.id === id);
    ok =
      ok &&
      v.precondition !== false &&
      (want.rejects ?? []).every(([id, code]) =>
        row(id)?.reasons.some((r) => r.code === code),
      ) &&
      Object.entries(want.statuses ?? {}).every(
        ([id, status]) => row(id)?.status === status,
      ) &&
      (want.requirements?.ids ?? []).every(
        (id) =>
          report.matrix.find((m) => m.req === id)?.status ===
          want.requirements.status,
      );
    if (!ok) failures += 1;
    console.log(
      `${PREFIX} ag-q-self-test ${name} ${ok ? "ok" : "FAILED"} al0=${report.al0} activation=${report.activationStatus}${want.code ? ` expected-code=${want.code}` : ""}${want.exactly ? ` expected-reasons=${want.exactly.length}` : ""}`,
    );
  }
  const transportFailures = runTransportVectors(
    manifest,
    valid,
    allSuccess,
    expected,
  );
  if (failures > 0 || transportFailures > 0) {
    fail(
      `ag-q-self-test failed vectors=${failures} transport=${transportFailures}`,
    );
  }
  console.log(
    `${PREFIX} OK ag-q-self-test vectors=${vectors.length} transport=${TRANSPORT_VECTOR_COUNT}`,
  );
}

// E6-QW-A-R2 (F01): the transport boundary itself. Each vector writes
// producer evidence directories (one JSONL file per suite, as --ag-q-exec
// writes them) under a temporary directory and drives this script's own
// --ag-q-pack, --ag-q-unpack-needs, and --ag-q CLI as separate processes,
// exactly as the producer and aggregation jobs do. Synthetic records: this
// proves the transport rejects bad evidence; it is never requirement
// evidence.
const TRANSPORT_VECTOR_COUNT = 9;

function runTransportVectors(manifest, valid, allSuccess, expected) {
  const self = fileURLToPath(import.meta.url);
  const baseEnv = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !key.startsWith("GITHUB_") && !key.startsWith("LVK_AG_Q_"),
    ),
  );
  const cli = (args, env = {}) =>
    spawnSync(process.execPath, [self, ...args], {
      encoding: "utf8",
      env: { ...baseEnv, ...env },
      maxBuffer: 64 * 1024 * 1024,
      timeout: 120000,
      windowsHide: true,
    });
  const root = mkdtempSync(join(tmpdir(), "lvk-ag-q-transport-"));
  let sequence = 0;
  const jobs = Object.keys(allSuccess).sort();
  const byJob = (records) => {
    const out = new Map(jobs.map((job) => [job, []]));
    for (const r of records) out.get(r.job)?.push(r);
    return out;
  };
  // One producer directory, one file per suite (append order kept).
  const writeProducer = (records, extra = {}) => {
    const dir = join(root, `producer-${(sequence += 1)}`);
    mkdirSync(dir, { recursive: true });
    const bySuite = new Map();
    for (const r of records) {
      if (!bySuite.has(r.suite)) bySuite.set(r.suite, []);
      bySuite.get(r.suite).push(JSON.stringify(r));
    }
    for (const [suite, lines] of bySuite) {
      writeFileSync(join(dir, `${suite}.jsonl`), `${lines.join("\n")}\n`);
    }
    for (const [name, text] of Object.entries(extra)) {
      appendFileSync(join(dir, name), text);
    }
    return dir;
  };
  const pack = (dir) => {
    const r = cli(["--ag-q-pack", dir]);
    const m = (r.stdout ?? "").match(/^windows=(\S+)$/m);
    return {
      status: r.status,
      packed: m ? m[1] : null,
      stdout: r.stdout ?? "",
      stderr: r.stderr ?? "",
    };
  };
  // Packs every producer job's records through the real CLI.
  const packAll = (records) => {
    const outputs = {};
    let ok = true;
    for (const [job, list] of byJob(records)) {
      const p = pack(writeProducer(list));
      ok = ok && p.status === 0 && p.packed !== null;
      outputs[job] = p.packed;
    }
    return { ok, outputs };
  };
  const needsOf = (outputs, results = allSuccess) =>
    Object.fromEntries(
      jobs.map((job) => [
        job,
        {
          result: results[job],
          outputs:
            outputs[job] === undefined || outputs[job] === null
              ? {}
              : { [AGQ_OUTPUT_KEY]: outputs[job] },
        },
      ]),
    );
  const aggregate = (needs) => {
    const dir = join(root, `aggregate-${(sequence += 1)}`);
    const u = cli(["--ag-q-unpack-needs", dir], {
      LVK_AG_Q_NEEDS: JSON.stringify(needs),
    });
    const a = cli(
      [
        "--ag-q",
        dir,
        "--expect-sha",
        expected.sha,
        "--expect-tree",
        expected.tree,
        "--expect-run",
        expected.runId,
        "--expect-attempt",
        expected.attempt,
      ],
      { GITHUB_ACTIONS: "true" },
    );
    const m = (a.stdout ?? "").match(
      /ag-q state-1 al0-infrastructure=(\S+)(?: \(([^)]*)\))?/,
    );
    return {
      unpack: u.status,
      status: a.status,
      al0: m ? m[1] : "none",
      codes: m && m[2] ? m[2] : "",
    };
  };
  const rejectedWith = (result, code) =>
    result.unpack === 0 &&
    result.status === 1 &&
    result.al0 === "FAILED" &&
    new RegExp(`(?:^| )${code}=\\d+`).test(result.codes);
  const clone = (list) => list.map((r) => ({ ...r }));

  const vectors = [
    [
      "T01",
      "valid-round-trip",
      () => {
        const packed = packAll(clone(valid));
        const result = aggregate(needsOf(packed.outputs));
        return (
          packed.ok &&
          result.unpack === 0 &&
          result.status === 0 &&
          result.al0 === "VALIDATED"
        );
      },
    ],
    [
      "T02",
      "pack-rejects-malformed",
      () => {
        // Complete valid evidence plus one malformed row in one producer.
        const list = clone(valid).filter(
          (r) => r.job === "windows-qualification",
        );
        const p = pack(
          writeProducer(list, {
            "windows-e6q.jsonl": '{"schema":"lvk-ag-q-evidence/1",\n',
          }),
        );
        if (
          !(
            p.status === 1 &&
            p.packed === null &&
            /ag-q pack rejected: malformed=1\b/.test(p.stderr)
          )
        ) {
          return false;
        }
        // The producer job therefore fails without an output: rejected.
        const others = packAll(
          clone(valid).filter((r) => r.job !== "windows-qualification"),
        );
        const result = aggregate(
          needsOf(
            { ...others.outputs, "windows-qualification": null },
            { ...allSuccess, "windows-qualification": "failure" },
          ),
        );
        return rejectedWith(result, "producer-not-success");
      },
    ],
    [
      "T03",
      "pack-rejects-only-malformed",
      () => {
        const dir = writeProducer([], {
          "windows-e6q.jsonl": "not json\n[1,2]\n",
        });
        const p = pack(dir);
        return (
          p.status === 1 &&
          p.packed === null &&
          /ag-q pack rejected: malformed=2\b/.test(p.stderr)
        );
      },
    ],
    [
      "T04",
      "undecodable-output-rejected",
      () => {
        const packed = packAll(clone(valid));
        const truncated = packed.outputs["windows-cleanup"];
        const result = aggregate(
          needsOf({
            ...packed.outputs,
            "windows-qualification": "%%not-base64%%",
            "windows-cleanup":
              typeof truncated === "string"
                ? truncated.slice(0, truncated.length - 8)
                : truncated,
          }),
        );
        return rejectedWith(result, "transport-malformed");
      },
    ],
    [
      "T05",
      "decoded-malformed-row-rejected",
      () => {
        // A damaged row inside an otherwise decodable output (bypassing the
        // producer check) still reaches --ag-q and is rejected there.
        const packed = packAll(clone(valid));
        const list = clone(valid).filter(
          (r) => r.job === "windows-qualification",
        );
        const text = `${list.map((r) => JSON.stringify(r)).join("\n")}\n{"schema":`;
        const damaged = gzipSync(Buffer.from(text, "utf8")).toString("base64");
        const result = aggregate(
          needsOf({ ...packed.outputs, "windows-qualification": damaged }),
        );
        return rejectedWith(result, "malformed");
      },
    ],
    [
      "T06",
      "missing-output-rejected",
      () => {
        const packed = packAll(clone(valid));
        const empty = pack(writeProducer([]));
        const result = aggregate(
          needsOf({ ...packed.outputs, "pose-lane-worker": null }),
        );
        return (
          empty.status === 1 &&
          empty.packed === null &&
          /no evidence records/.test(empty.stderr) &&
          rejectedWith(result, "missing")
        );
      },
    ],
    [
      "T07",
      "duplicate-and-stale-rejected",
      () => {
        const records = clone(valid);
        const twice = records.find((r) => r.suite === "windows-e6q");
        const duplicated = aggregate(
          needsOf(packAll([...records, { ...twice }]).outputs),
        );
        const stale = clone(valid);
        stale.find((r) => r.suite === "v1-golden").sha = "c".repeat(40);
        const staleResult = aggregate(needsOf(packAll(stale).outputs));
        return (
          rejectedWith(duplicated, "duplicate") &&
          rejectedWith(staleResult, "stale-sha")
        );
      },
    ],
    [
      "T08",
      "failed-producer-rejected",
      () => {
        const packed = packAll(clone(valid));
        const result = aggregate(
          needsOf(packed.outputs, {
            ...allSuccess,
            "multi-region-coordinator": "failure",
          }),
        );
        return rejectedWith(result, "producer-not-success");
      },
    ],
    [
      "T09",
      "pack-rejects-missing-directory",
      () => {
        const p = pack(join(root, "never-created"));
        return (
          p.status === 1 &&
          p.packed === null &&
          /the evidence directory is missing/.test(p.stderr)
        );
      },
    ],
  ];
  let failures = 0;
  try {
    for (const [id, name, run] of vectors) {
      const ok = run();
      if (!ok) failures += 1;
      console.log(
        `${PREFIX} ag-q-transport ${id} ${name} ${ok ? "ok" : "FAILED"}`,
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  if (vectors.length !== TRANSPORT_VECTOR_COUNT) failures += 1;
  return failures;
}

const args = process.argv.slice(2);
if (args[0] === "--list-mutations") {
  for (const [id, m] of Object.entries(MUTATIONS)) {
    console.log(`${id} static=${m.static} (${m.property})`);
  }
  for (const [id, m] of Object.entries(PREREQUISITE_MUTATIONS)) {
    console.log(`${id} runtime=${m.detector} (${m.property})`);
  }
  for (const [id, property] of Object.entries(E6Q_COORDINATOR_CONTROLS)) {
    console.log(`${id} runtime=test-53 (${property})`);
  }
  for (const [id, m] of Object.entries(GOLDEN_MUTATIONS)) {
    console.log(`${id} runtime=${m.detector} (${m.property})`);
  }
  for (const [id, m] of Object.entries(TRANSPORT_MUTATIONS)) {
    console.log(`${id} self-test=${m.detector} (${m.property})`);
  }
  process.exit(0);
}
if (args[0] === "--apply-golden-mutation") {
  const mutation = GOLDEN_MUTATIONS[args[1]];
  if (!mutation) fail(`unknown golden mutation ${args[1]}`);
  applyEdits(args[1], mutation.edits, args[2]);
  console.log(
    `${PREFIX} applied mutation ${args[1]} (${mutation.property}) to the isolated tree`,
  );
  process.exit(0);
}
if (args[0] === "--expect-golden-detected") {
  expectGoldenDetected(args[1], args[2]);
  process.exit(0);
}
if (args[0] === "--apply-transport-mutation") {
  const mutation = TRANSPORT_MUTATIONS[args[1]];
  if (!mutation) fail(`unknown transport mutation ${args[1]}`);
  applyEdits(args[1], mutation.edits, args[2]);
  console.log(
    `${PREFIX} applied mutation ${args[1]} (${mutation.property}) to the isolated tree`,
  );
  process.exit(0);
}
if (args[0] === "--expect-transport-detected") {
  expectTransportDetected(args[1], args[2]);
  process.exit(0);
}
if (args[0] === "--apply-prerequisite-mutation") {
  const mutation = PREREQUISITE_MUTATIONS[args[1]];
  if (!mutation) fail(`unknown prerequisite mutation ${args[1]}`);
  applyEdits(args[1], mutation.edits, args[2]);
  console.log(
    `${PREFIX} applied mutation ${args[1]} (${mutation.property}) to the isolated tree`,
  );
  process.exit(0);
}
if (args[0] === "--expect-prerequisite-detected") {
  expectPrerequisiteDetected(args[1], args[2]);
  process.exit(0);
}
if (args[0] === "--expect-e6q-detected") {
  expectE6qDetected(args[1], args[2]);
  process.exit(0);
}
if (args[0] === "--ag-q-exec") runAgQExec(args.slice(1));
if (args[0] === "--ag-q-pack") {
  packEvidence(resolve(args[1] ?? ""));
  process.exit(0);
}
if (args[0] === "--ag-q-unpack-needs") {
  unpackNeeds(resolve(args[1] ?? ""));
  process.exit(0);
}
if (args[0] === "--ag-q") {
  runAgQ(args.slice(1));
  process.exit(0);
}
if (args[0] === "--ag-q-self-test") {
  runAgQSelfTest();
  process.exit(0);
}
if (args[0] === "--apply-mutation") {
  applyMutation(args[1], args[2]);
  process.exit(0);
}
const staticOnly = args[0] === "--static";
const rootIndex = args.indexOf("--root");
const root = rootIndex >= 0 ? resolve(args[rootIndex + 1]) : repoRoot;
const results = runStatic(root);
for (const r of results) {
  console.log(
    `${PREFIX} ${r.id} ${r.name} ${r.ok ? "ok" : "FAILED"}${r.detail ? ` ${r.detail}` : ""}`,
  );
}
const failed = results.filter((r) => !r.ok).map((r) => r.id);
const detectIndex = args.indexOf("--expect-detected");
if (detectIndex >= 0) {
  const id = args[detectIndex + 1];
  const mutation = MUTATIONS[id];
  if (!mutation) fail(`unknown mutation ${id}`);
  if (!failed.includes(mutation.static)) {
    fail(`${id}: not detected by its intended check ${mutation.static}`);
  }
  console.log(
    `${PREFIX} OK mutation=${id} detected-by=${mutation.static} (${mutation.property})`,
  );
  process.exit(0);
}
if (failed.length > 0) fail(`static checks failed: ${failed.join(",")}`);
let runtimeChecks = 0;
if (!staticOnly && args[0]) {
  const binary = resolve(args[0]);
  if (!existsSync(binary)) fail("the tracker binary does not exist");
  runtimeChecks = runBinary(binary);
}
console.log(
  `${PREFIX} OK static=${results.length} runtime-checks=${runtimeChecks}${staticOnly || !args[0] ? " (runtime NOT RUN: no binary)" : ""}`,
);
