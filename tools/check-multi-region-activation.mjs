#!/usr/bin/env node
// v0.16.0 Phase E / E6-D: AL-0 activation guard for the multi-region
// coordinator.
//
// Usage:
//   node tools/check-multi-region-activation.mjs [<lvk-tracker-core>]
//   node tools/check-multi-region-activation.mjs --static [--root <tree>] [--expect-detected <MAxx>]
//   node tools/check-multi-region-activation.mjs --apply-mutation <MAxx> <isolated-tree-root>
//   node tools/check-multi-region-activation.mjs --list-mutations
//
// Static (always): the compiled qualified-platform set is empty and pinned
// by a static_assert; the only production qualification evidence denies the
// platform prerequisite; the gate is main()'s first statement after the
// signal handlers and consults no environment, file, or remote input; the
// test seam is never defined for lvk-tracker-core; no Electron, Web Preview,
// package, or packaging file passes the dev flag; the coordinator emits
// MotionFrame v1 only; --help does not document the flag. E6-D-R1 (F03):
// the dev flag is recognized only as an option token; the scanner's table of
// value-taking options equals the parser's value-consuming branches (MA-S07).
//
// Runtime (with the production binary): every --dev-multi-region request,
// on every host, writes exactly the fixed OD-17(b) line to stderr, nothing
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
// for a host in the (empty) compiled set; MA-S08 pins the Windows
// RtlGetVersion predicate; MA-S09 pins the integrated Windows qualification
// cases (T-R2-01-5, T-R2-01-7, D-R2 tests 53/54); MA-S10 pins the AG-Q CI
// wiring. --ag-q validates run-bound evidence against
// tools/ag-q-windows-manifest.json and reports AL-0 infrastructure
// (VALIDATED/FAILED) separately from full activation qualification
// (QUALIFIED/BLOCKED); it never accepts a residual risk.
//
// Output holds fixed tokens and counts only.
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { release as osRelease } from "node:os";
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
        find: "  qualification.platformPrerequisiteMet =\n      qualification.platformQualified && hostRuntimePrerequisiteMet(host);\n",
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
        find: '    if (decision.kind() != lvk::tracker::ContainmentDecisionKind::Contained) {\n      std::cerr << lvk::tracker::kContainmentStartupAbortDiagnostic << "\\n";\n      return lvk::tracker::kContainmentStartupAbortExitCode;\n    }\n',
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
        find: "  return evaluateWindowsMultiRegionPrerequisite(\n             observeWindowsVersion(), windowsSdkHasJobListCapability()) ==\n         WindowsPrerequisiteVerdict::Met;\n",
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
};

function fail(message) {
  console.error(`${PREFIX} FAILED: ${message}`);
  process.exit(1);
}

function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, " ");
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

function listFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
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
      /\.(c|cc|cpp|h|hpp|ts|tsx|js|mjs|cjs|json|ya?ml|toml|bat|cmd|ps1|sh)$/.test(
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

  // MA-S01: the set is empty, pinned by a static_assert, and is the only
  // membership source.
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
      coordinator.split("kMultiRegionQualifiedPlatforms").length - 1 === 1,
  );

  // MA-S02: the production qualification evidence evaluates the runtime
  // prerequisite only for a host in the compiled set (E6-QW-A), so with the
  // empty set it denies; no environment, file, registry, or remote input
  // feeds it.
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
    "host-qualification-denies",
    host !== null &&
      hostPrerequisite !== null &&
      host.replace(/\s+/g, " ").trim() ===
        "ContainmentQualification qualification; const ContainmentPlatform host = hostContainmentPlatform(); qualification.platformQualified = isMultiRegionQualifiedPlatform(host); qualification.platformPrerequisiteMet = qualification.platformQualified && hostRuntimePrerequisiteMet(host); return qualification;" &&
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
  const gate =
    'if (requestsDevMultiRegion(argc, argv)) { const lvk::tracker::ContainmentDecision decision = lvk::tracker::establishContainmentDecision( lvk::tracker::ContainmentStartupRequest::MultiRegion, lvk::tracker::multiRegionQualificationForHost()); if (decision.kind() != lvk::tracker::ContainmentDecisionKind::Contained) { std::cerr << lvk::tracker::kContainmentStartupAbortDiagnostic << "\\n"; return lvk::tracker::kContainmentStartupAbortExitCode; } return runDevMultiRegion(argc, argv, decision); }';
  const flat = mainBody.replace(/\s+/g, " ").trim();
  check(
    "MA-S03",
    "gate-first",
    flat.startsWith(
      `std::signal(SIGINT, handleStopSignal); std::signal(SIGTERM, handleStopSignal); ${gate}`,
    ) &&
      main.split("runDevMultiRegion(").length - 1 === 2 &&
      main.split("establishContainmentDecision(").length - 1 === 1 &&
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

  // MA-S05: no Electron, Web Preview, package, packaging, or workflow file
  // other than the qualification CI jobs passes the dev flag.
  const offenders = [];
  for (const dir of ["apps", "packages", "scripts"]) {
    for (const file of listFiles(join(root, dir))) {
      if (readFileSync(file, "utf8").includes("dev-multi-region")) {
        offenders.push(relative(root, file).replaceAll("\\", "/"));
      }
    }
  }
  for (const name of [
    "package.json",
    "electron-builder.yml",
    "electron-builder.json",
  ]) {
    const path = join(root, name);
    if (
      existsSync(path) &&
      readFileSync(path, "utf8").includes("dev-multi-region")
    ) {
      offenders.push(name);
    }
  }
  check(
    "MA-S05",
    "no-shell-wiring",
    offenders.length === 0,
    `offending-files=${offenders.length}`,
  );

  // MA-S06: MotionFrame v1 only; the dev flag is not documented in --help.
  const usage =
    functionBody(main, "void printUsage(std::ostream &output)") ?? "";
  check(
    "MA-S06",
    "v1-only-undocumented",
    !/upperBody|MotionFrameV2|writeMotionFrameV2|schemaVersion/.test(
      coordinator,
    ) &&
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
  // decision order and minimums, no manifest-dependent API, no override
  // input, the test seam only under its guard, and only the coordinator
  // (inside hostRuntimePrerequisiteMet) calls the production entry.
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
  const atLeastBody = flatOf(
    functionBody(preH, "constexpr bool windowsVersionAtLeast("),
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
  ]);
  const prereqSmokeAt = cmake.indexOf(
    "add_executable(lvk-windows-prerequisite-smoke",
  );
  const winBlockAt = cmake.lastIndexOf("if(WIN32)", prereqSmokeAt);
  check(
    "MA-S08",
    "windows-prerequisite-predicate",
    evaluateBody ===
      "if (!sdkJobListCapability) { return WindowsPrerequisiteVerdict::SdkCapabilityMissing; } if (!observation.apiResolved) { return WindowsPrerequisiteVerdict::ApiUnavailable; } if (!observation.queried || observation.status != 0) { return WindowsPrerequisiteVerdict::QueryFailed; } if (observation.platformId != kWindowsPlatformWin32Nt) { return WindowsPrerequisiteVerdict::NotNtPlatform; } const bool workstation = observation.productType == kWindowsProductWorkstation; const bool server = observation.productType == kWindowsProductServer || observation.productType == kWindowsProductDomainController; if (!workstation && !server) { return WindowsPrerequisiteVerdict::UnknownProductType; } if (observation.build == 0) { return WindowsPrerequisiteVerdict::ZeroBuild; } const WindowsVersionTuple version{observation.major, observation.minor, observation.build}; if (workstation) { return windowsVersionAtLeast(version, kWindowsWorkstationMinimum) ? WindowsPrerequisiteVerdict::Met : WindowsPrerequisiteVerdict::BelowWorkstationMinimum; } return windowsVersionAtLeast(version, kWindowsServerMinimum) ? WindowsPrerequisiteVerdict::Met : WindowsPrerequisiteVerdict::BelowServerMinimum;" &&
      entryBody ===
        "#ifdef _WIN32 return evaluateWindowsMultiRegionPrerequisite( observeWindowsVersion(), windowsSdkHasJobListCapability()) == WindowsPrerequisiteVerdict::Met; #else return false; #endif" &&
      atLeastBody ===
        "return value.major != minimum.major ? value.major > minimum.major : value.minor != minimum.minor ? value.minor > minimum.minor : value.build >= minimum.build;" &&
      preH.includes(
        "inline constexpr WindowsVersionTuple kWindowsWorkstationMinimum{10, 0, 10240};",
      ) &&
      preH.includes(
        "inline constexpr WindowsVersionTuple kWindowsServerMinimum{10, 0, 14393};",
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
      preC.includes(
        "#if defined(_WIN32) && defined(PROC_THREAD_ATTRIBUTE_JOB_LIST)",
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
        find: "  if (!sdkJobListCapability) {\n    return WindowsPrerequisiteVerdict::SdkCapabilityMissing;\n  }\n",
        replace:
          "  if (sdkJobListCapability || !sdkJobListCapability) {\n    return WindowsPrerequisiteVerdict::Met;\n  }\n",
      },
    ],
  },
  MP02: {
    property: "an unsupported (below-minimum) workstation version is rejected",
    detector: "P03-boundaries",
    edits: [
      {
        file: FILES.prerequisiteHeader,
        find: "kWindowsWorkstationMinimum{10, 0, 10240};",
        replace: "kWindowsWorkstationMinimum{10, 0, 10000};",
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
        find: "  if (!workstation && !server) {\n",
        replace: "  if (false) {\n",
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

// Each parser reads only the producer's fixed result lines; the evidence
// type comes from the producer's own label where it prints one.
function parseSuiteOutput(parser, stdout) {
  const lines = stdout.replaceAll("\r\n", "\n").split("\n");
  const records = new Map();
  const add = (kase, result, evidence) => {
    const prior = records.get(kase);
    if (prior) {
      // Repeated result lines of one case in one run fold into one record.
      if (result !== "pass") prior.result = result;
      if (prior.evidence !== evidence) prior.evidence = "inconsistent";
      return;
    }
    records.set(kase, { case: kase, result, evidence });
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
        /^\[(?:windows-prerequisite|windows-e6q)\] case=(\S+) evidence=(\S+) (ok|FAILED)\b/,
      );
      if (m) add(m[1], resultOf(m[3]), m[2]);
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

function readEvidenceDir(dir) {
  const records = [];
  const malformed = [];
  if (!existsSync(dir)) return { records, malformed };
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith(".jsonl")) continue;
    const text = readFileSync(join(dir, name), "utf8").replaceAll("\r\n", "\n");
    for (const line of text.split("\n")) {
      if (line.trim() === "") continue;
      try {
        records.push(JSON.parse(line));
      } catch {
        malformed.push(name);
      }
    }
  }
  return { records, malformed };
}

function packEvidence(dir) {
  const { records } = readEvidenceDir(dir);
  const text = records.map((r) => JSON.stringify(r)).join("\n");
  const packed = gzipSync(Buffer.from(text, "utf8")).toString("base64");
  // One output line for $GITHUB_OUTPUT.
  console.log(`windows=${packed}`);
}

function unpackNeeds(dir) {
  const raw = process.env.LVK_AG_Q_NEEDS;
  if (!raw) fail("LVK_AG_Q_NEEDS is not set");
  const needs = JSON.parse(raw);
  mkdirSync(dir, { recursive: true });
  const results = {};
  for (const [job, value] of Object.entries(needs)) {
    results[job] = value?.result ?? "missing";
    const packed = value?.outputs?.[AGQ_OUTPUT_KEY];
    if (typeof packed === "string" && packed.length > 0) {
      const text = gunzipSync(Buffer.from(packed, "base64")).toString("utf8");
      writeFileSync(join(dir, `${job}.jsonl`), `${text}\n`);
    }
  }
  writeFileSync(join(dir, "needs.json"), JSON.stringify(results));
  console.log(
    `${PREFIX} ag-q unpacked jobs=${Object.keys(results).length} into the evidence directory`,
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

// The aggregation. Pure: the self-test drives it with synthetic vectors.
function evaluateAgQ(manifest, input) {
  const { records, malformed = [], expected, needs, setNonEmpty } = input;
  const reasons = [];
  const reason = (code, detail) => reasons.push({ code, detail });
  for (const name of malformed) reason("malformed", name);
  const activationProfiles = manifest.activation.profiles;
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
      r.schema !== AGQ_SCHEMA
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
    const def = manifest.suites[r.suite];
    if (!def) {
      reason("unexpected", id);
      continue;
    }
    if (r.profile !== manifest.hostedProfile) {
      if (activationProfiles[r.profile]) activationRecords.push(r);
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
  for (const [profile, p] of Object.entries(activationProfiles)) {
    const mine = activationRecords.filter((r) => r.profile === profile);
    if (mine.length === 0) {
      activation.push({ id: p.requirement, profile, status: "NOT RUN" });
      continue;
    }
    let ok = true;
    for (const suite of p.suites) {
      const def = manifest.suites[suite];
      for (const [kase, c] of Object.entries(def.cases)) {
        const r = mine.find((x) => x.suite === suite && x.case === kase);
        if (
          !r ||
          r.result !== "pass" ||
          r.evidence !== c.evidence ||
          r.job !== def.job
        ) {
          ok = false;
        }
      }
    }
    const builds = mine.map((r) => Number(r.osBuild));
    if (p.build !== undefined && builds.some((b) => b !== p.build)) ok = false;
    if (p.minBuild !== undefined && builds.some((b) => b < p.minBuild))
      ok = false;
    if (p.maxBuild !== undefined && builds.some((b) => b > p.maxBuild))
      ok = false;
    activation.push({
      id: p.requirement,
      profile,
      status: ok ? "PASS" : "FAIL",
    });
  }
  const unresolved = manifest.activation.ownerDecisions.filter(
    (d) => d.status !== "resolved",
  );
  const al0 = reasons.length === 0 ? "VALIDATED" : "FAILED";
  const activationStatus =
    al0 === "VALIDATED" &&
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
  const manifest = profile ? { ...loaded, hostedProfile: profile } : loaded;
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
  const report = evaluateAgQ(manifest, {
    records,
    malformed,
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
    osBuild: "20348",
    sha: expected.sha,
    tree: expected.tree,
    runId: expected.runId,
    attempt: expected.attempt,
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
  const jobs = [...new Set(Object.values(manifest.suites).map((s) => s.job))];
  const allSuccess = Object.fromEntries(jobs.map((j) => [j, "success"]));
  const clone = (list) => list.map((r) => ({ ...r }));
  const pick = (list, suite, kase) =>
    list.find((r) => r.suite === suite && r.case === kase);
  const activationRecords = (profile, build, override = {}) => {
    const p = manifest.activation.profiles[profile];
    const out = [];
    for (const suite of p.suites) {
      const def = manifest.suites[suite];
      for (const [kase, c] of Object.entries(def.cases)) {
        out.push({
          ...base,
          profile,
          osBuild: String(build),
          job: def.job,
          suite,
          case: kase,
          result: "pass",
          evidence: c.evidence,
          ...override,
        });
      }
    }
    return out;
  };
  const allProfiles = () => [
    ...activationRecords("win11-client", 22631),
    ...activationRecords("win10-10240", 10240),
    ...activationRecords("server-2016", 14393),
    ...activationRecords("predecessor-os", 9600),
    ...activationRecords("min-os-probes", 14393),
  ];
  const resolvedManifest = {
    ...manifest,
    activation: {
      ...manifest.activation,
      ownerDecisions: manifest.activation.ownerDecisions.map((d) => ({
        ...d,
        status: "resolved",
      })),
    },
  };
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
      () => ({ records: [...clone(valid), ...allProfiles()] }),
      { al0: "VALIDATED", activation: "BLOCKED" },
    ],
    [
      "V25 synthetic-min-os-evidence",
      () => ({
        records: [
          ...clone(valid),
          ...allProfiles().map((r) =>
            r.profile === "win10-10240" && r.case === "P06-actual-observation"
              ? { ...r, evidence: "synthetic-vector" }
              : r,
          ),
        ],
        manifest: resolvedManifest,
      }),
      { al0: "VALIDATED", activation: "BLOCKED" },
    ],
    [
      "V26 wrong-min-os-build",
      () => ({
        records: [
          ...clone(valid),
          ...allProfiles().map((r) =>
            r.profile === "server-2016" ? { ...r, osBuild: "17763" } : r,
          ),
        ],
        manifest: resolvedManifest,
      }),
      { al0: "VALIDATED", activation: "BLOCKED" },
    ],
    [
      "V27 complete-activation-control",
      () => ({
        records: [...clone(valid), ...allProfiles()],
        manifest: resolvedManifest,
      }),
      { al0: "VALIDATED", activation: "QUALIFIED" },
    ],
  ];
  let failures = 0;
  for (const [name, build, want] of vectors) {
    const v = build();
    const report = evaluateAgQ(v.manifest ?? manifest, {
      records: v.records,
      malformed: [],
      expected,
      needs: v.needs === undefined ? allSuccess : v.needs,
      setNonEmpty: v.setNonEmpty ?? false,
    });
    let ok;
    if (want.code) {
      ok =
        report.al0 === "FAILED" &&
        report.reasons.some((r) => r.code === want.code);
    } else {
      ok =
        report.al0 === want.al0 && report.activationStatus === want.activation;
    }
    if (!ok) failures += 1;
    console.log(
      `${PREFIX} ag-q-self-test ${name} ${ok ? "ok" : "FAILED"} al0=${report.al0} activation=${report.activationStatus}${want.code ? ` expected-code=${want.code}` : ""}`,
    );
  }
  if (failures > 0) fail(`ag-q-self-test failed vectors=${failures}`);
  console.log(`${PREFIX} OK ag-q-self-test vectors=${vectors.length}`);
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
