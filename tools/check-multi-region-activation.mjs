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
// Output holds fixed tokens and counts only.
import { spawnSync } from "node:child_process";
import {
  existsSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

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
        find: "  qualification.platformPrerequisiteMet = false;\n",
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

  // MA-S02: the only production qualification evidence denies the
  // prerequisite; no environment, file, registry, or remote input feeds it.
  const host = functionBody(
    coordinator,
    "ContainmentQualification multiRegionQualificationForHost() noexcept",
  );
  check(
    "MA-S02",
    "host-qualification-denies",
    host !== null &&
      /qualification\.platformPrerequisiteMet = false;/.test(host) &&
      /qualification\.platformQualified =\s+isMultiRegionQualifiedPlatform\(hostContainmentPlatform\(\)\);/.test(
        host,
      ) &&
      !/getenv|_wgetenv|GetEnvironmentVariable|fopen|ifstream|RegOpenKey|RegGetValue|socket|connect\s*\(/.test(
        header + coordinator,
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

const args = process.argv.slice(2);
if (args[0] === "--list-mutations") {
  for (const [id, m] of Object.entries(MUTATIONS)) {
    console.log(`${id} static=${m.static} (${m.property})`);
  }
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
