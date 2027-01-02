#!/usr/bin/env node
// v0.16.0 Phase E / E4b: private Pose envelope and session identity checker.
//
// Usage:
//   node tools/check-native-pose-envelope.mjs \
//     [<lvk-helper-pose-envelope-smoke>] [<lvk-helper-pose-session-smoke>] \
//     [<python>]
//
// 1. Static checks (always run, no build required):
//    - AL-0 dormancy: no production source outside the private parser and
//      session (helper_message.*, helper_process_session.*) and the E4c Pose
//      route factory (mediapipe_helper_route_config.cpp) references the Pose
//      result kind, the Pose ready identity, or the Pose parse/track entry
//      points; the Pose route factory has no caller outside its own
//      qualification smokes (no native production entry point, LVK Studio,
//      Web Preview, or public protocol package); lvk-tracker-core compiles
//      no E4b smoke source;
//    - the test-only fixture reuses the E4a production entry points, never
//      replaces the native FNV loader, and uses no file, process, network,
//      thread, or environment facility.
// 2. Runs the parser smoke (PP1-PP3, PN0-PN19, PV tables, framing, E3
//    agreement, pinned Face corpus): exit 0, empty stderr, exact summary with
//    per-group floors.
// 3. Runs the session smoke (S01-S19, plus E4c S21: the R4 ready timeout and
//    opaque stderr policy through the actual Pose route factory, plus #675
//    S22: a parent stall across the result deadline): exit 0, empty stderr,
//    exact summary.
// 4. With a Python interpreter: Python-to-C++ parity through the real E4a
//    composer, then S20 (the real E4a helper, configured by the actual Pose
//    route factory, with fake NumPy/MediaPipe and the real lvk-fnv1a32
//    library). An explicit interpreter (argument or
//    LVK_TEST_PYTHON) is strict; otherwise python3/python are tried and the
//    Python stages are skipped only when neither command exists.
//
// No camera, model, network, or MediaPipe installation is involved. Failure
// output never includes a protocol line, path, or helper output.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const trackerRoot = join(repoRoot, "native", "tracker-core");
const srcRoot = join(trackerRoot, "src");
const fixturePath = join(
  trackerRoot,
  "tests",
  "fixtures",
  "pose_helper_session_fixture.py",
);
// Lexical marker only: never created, opened, or inspected by anyone.
const modelMarkerPath = join(
  trackerRoot,
  "tests",
  "fixtures",
  "lvk-pose-session-synthetic-model-marker-e4b.task",
);

const fail = (message) => {
  console.error(`Pose envelope check failed: ${message}`);
  process.exit(1);
};

const stripCppComments = (text) =>
  text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, " ");

// --- 1. Static checks ---------------------------------------------------------

const privatePoseTokens = [
  "HelperResultKind::Pose",
  "trackPoseWithFrame",
  "parsePoseResultEnvelope",
  "correlatePoseResult",
  "kMediaPipePoseLandmarkerReadySource",
  "mediapipe-pose-landmarker",
];
const privatePoseOwners = new Set([
  "helper_message.h",
  "helper_message.cpp",
  "helper_process_session.h",
  "helper_process_session.cpp",
  "helper_pose_envelope_smoke.cpp",
  "helper_pose_session_smoke.cpp",
  // E4c (Phase C R4): the dormant Pose route factory and its smoke.
  "mediapipe_helper_route_config.cpp",
  "mediapipe_helper_route_config_smoke.cpp",
  // E0d-F01: the containment qualification smoke (test-only target
  // lvk-helper-containment-setup-smoke) probes legacy Pose refusal.
  "helper_containment_setup_smoke.cpp",
  // E5: the dormant Pose lane worker (compiled only into the test-only
  // target lvk-pose-lane-worker-smoke) and its qualification smoke.
  "pose_lane_worker.cpp",
  "pose_lane_worker_smoke.cpp",
  // E6-D: the coordinator qualification smoke (test-only target
  // lvk-multi-region-coordinator-smoke) self-execs a synthetic Pose child.
  "multi_region_coordinator_smoke.cpp",
  // E6-QW-A: the OpenCV recovery smoke (test-only target
  // lvk-tracking-backend-result-timeout-recovery-smoke) runs D-R2 tests
  // 53/54 inside the coordinator with a self-exec synthetic Pose child.
  "tracking_backend_result_timeout_recovery_smoke.cpp",
]);
// Production files that must stay Pose-free at AL-0 even if the owner set
// above ever grows. The route-config header only declares the Pose factory;
// it never selects or consumes the Pose result kind.
const mustStayPoseFree = [
  "main.cpp",
  "tracking_backend.cpp",
  "tracking_backend.h",
  "mediapipe_helper_route_config.h",
];
// E4c: the Pose route factory may be named only where it is declared,
// defined, and qualified. Any other native source (main.cpp, the tracking
// backends, any future entry point) would be a production caller (AL-0).
const poseFactoryToken = "createMediaPipePoseHelperRouteConfig";
const poseFactoryOwners = new Set([
  "mediapipe_helper_route_config.h",
  "mediapipe_helper_route_config.cpp",
  "mediapipe_helper_route_config_smoke.cpp",
  "helper_pose_session_smoke.cpp",
  // E5: the worker qualification smoke builds its synthetic Pose route with
  // the factory (the worker itself takes an authorized configuration).
  "pose_lane_worker_smoke.cpp",
  // E6-D: the coordinator qualification smoke, and main.cpp's contained
  // multi-region branch (runDevMultiRegion), reachable only after the
  // activation gate yields Contained, which the empty compiled
  // qualified-platform set never does at AL-0
  // (tools/check-multi-region-activation.mjs). main.cpp is further limited
  // to exactly one call inside runDevMultiRegion (checked below).
  "multi_region_coordinator_smoke.cpp",
  "main.cpp",
  // E6-QW-A: the integrated Windows qualification cases (test target only).
  "tracking_backend_result_timeout_recovery_smoke.cpp",
]);
// LVK Studio, Web Preview, and the public protocol package must never name the
// Pose route factory or the private Pose ready identity.
const nonNativeRoots = [join(repoRoot, "apps"), join(repoRoot, "packages")];
const nonNativeSkippedDirectories = new Set([
  "node_modules",
  "dist",
  "build",
  "out",
  "release",
  ".turbo",
]);
const nonNativePoseTokens = [poseFactoryToken, "mediapipe-pose-landmarker"];

function listNonNativeSources(directory, found = []) {
  if (!existsSync(directory)) {
    return found;
  }
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!nonNativeSkippedDirectories.has(entry.name)) {
        listNonNativeSources(join(directory, entry.name), found);
      }
    } else if (/\.(?:ts|tsx|js|jsx|mjs|cjs)$/.test(entry.name)) {
      found.push(join(directory, entry.name));
    }
  }
  return found;
}

function checkPoseFactoryCallers() {
  let ownersNamingFactory = 0;
  for (const name of readdirSync(srcRoot)) {
    if (!/\.(?:h|hpp|cpp|cc)$/.test(name)) {
      continue;
    }
    const code = stripCppComments(readFileSync(join(srcRoot, name), "utf8"));
    if (!code.includes(poseFactoryToken)) {
      continue;
    }
    if (!poseFactoryOwners.has(name)) {
      fail(`${name} calls the Pose route factory (AL-0)`);
    }
    ownersNamingFactory += 1;
  }
  {
    const mainCode = stripCppComments(
      readFileSync(join(srcRoot, "main.cpp"), "utf8"),
    );
    const branchAt = mainCode.indexOf("int runDevMultiRegion(");
    const mainAt = mainCode.indexOf("int main(");
    const callAt = mainCode.indexOf(poseFactoryToken);
    if (
      mainCode.split(poseFactoryToken).length - 1 !== 1 ||
      branchAt < 0 ||
      mainAt < 0 ||
      !(branchAt < callAt && callAt < mainAt)
    ) {
      fail(
        "main.cpp may name the Pose route factory only once, inside the contained multi-region branch",
      );
    }
  }
  if (ownersNamingFactory !== poseFactoryOwners.size) {
    fail(
      "the Pose route factory or one of its qualification smokes is missing",
    );
  }
  const sources = nonNativeRoots.flatMap((root) => listNonNativeSources(root));
  if (sources.length === 0) {
    fail("no LVK Studio, Web Preview, or protocol sources found to scan");
  }
  for (const path of sources) {
    const text = readFileSync(path, "utf8");
    for (const token of nonNativePoseTokens) {
      if (text.includes(token)) {
        fail(`a non-native source names private Pose surface "${token}"`);
      }
    }
  }
}

function checkDormancy() {
  for (const name of readdirSync(srcRoot)) {
    if (!/\.(?:h|hpp|cpp|cc)$/.test(name)) {
      continue;
    }
    const code = stripCppComments(readFileSync(join(srcRoot, name), "utf8"));
    for (const token of privatePoseTokens) {
      if (code.includes(token) && !privatePoseOwners.has(name)) {
        fail(`${name} references private Pose surface "${token}" (AL-0)`);
      }
    }
  }
  for (const name of mustStayPoseFree) {
    const path = join(srcRoot, name);
    if (!existsSync(path)) {
      fail(`missing production source ${name}`);
    }
    const code = stripCppComments(readFileSync(path, "utf8"));
    if (/\bPose\b|poseResult|HelperResultKind/.test(code)) {
      fail(`${name} must not select or consume the Pose result kind`);
    }
  }

  const cmake = readFileSync(join(trackerRoot, "CMakeLists.txt"), "utf8");
  const targets = [
    ...cmake.matchAll(/add_(?:executable|library)\(\s*([\w-]+)([^)]*)\)/g),
  ].map((match) => ({ target: match[1], body: match[2] }));
  const find = (name) => targets.find((entry) => entry.target === name);
  const core = find("lvk-tracker-core");
  if (!core) {
    fail("lvk-tracker-core target not found");
  }
  if (/helper_pose_\w+_smoke\.cpp/.test(core.body)) {
    fail("lvk-tracker-core must not compile an E4b smoke source");
  }
  for (const target of targets) {
    for (const smoke of [
      "helper_pose_envelope_smoke.cpp",
      "helper_pose_session_smoke.cpp",
    ]) {
      const owner = smoke.startsWith("helper_pose_envelope")
        ? "lvk-helper-pose-envelope-smoke"
        : "lvk-helper-pose-session-smoke";
      if (target.body.includes(smoke) && target.target !== owner) {
        fail(`${target.target} must not compile ${smoke}`);
      }
    }
  }
  if (!find("lvk-helper-pose-envelope-smoke")) {
    fail("lvk-helper-pose-envelope-smoke target not found");
  }
  if (!find("lvk-helper-pose-session-smoke")) {
    fail("lvk-helper-pose-session-smoke target not found");
  }
  const seamDefinitions = [
    ...cmake.matchAll(
      /target_compile_definitions\(\s*([\w-]+)\s+PRIVATE\s+LVK_HELPER_LIFECYCLE_TEST_SEAM/g,
    ),
  ].map((match) => match[1]);
  if (seamDefinitions.includes("lvk-tracker-core")) {
    fail("lvk-tracker-core must not enable the lifecycle test seam");
  }
  if (!seamDefinitions.includes("lvk-helper-pose-session-smoke")) {
    fail("lvk-helper-pose-session-smoke must enable the lifecycle test seam");
  }
}

function checkFixture() {
  if (!existsSync(fixturePath)) {
    fail("missing test-only Pose fixture");
  }
  const fixture = readFileSync(fixturePath, "utf8");
  for (const marker of [
    "run_pose_landmarker_helper_session(",
    "compose_pose_result_line(",
    "parse_startup_arguments(",
    "_configure_lf_output(",
    "module_importer=",
    "--emit-parity-lines",
    "sys.stdin.buffer",
  ]) {
    if (!fixture.includes(marker)) {
      fail(`fixture is missing contract marker ${marker}`);
    }
  }
  for (const pattern of [
    /\bunittest\b/,
    /\bmock\b/,
    /\bpatch\b/,
    /\btempfile\b/,
    /\bopen\s*\(/,
    /\bsubprocess\b/,
    /\bmultiprocessing\b/,
    /\bsocket\b/,
    /\burllib\b/,
    /http\.client/,
    /\bthreading\b/,
    /\basyncio\b/,
    /os\.environ/,
    /\bgetenv\s*\(/,
    /os\.path\.exists\s*\(/,
    /os\.listdir\s*\(/,
    /native_fnv_loader/,
    /load_native_fnv1a32/,
    /\bctypes\b/,
    /16777619/,
    /2166136261/,
  ]) {
    if (pattern.test(fixture)) {
      fail(`fixture uses a forbidden facility (${pattern})`);
    }
  }
  const helperDir = join(trackerRoot, "helpers", "mediapipe_face_landmarker");
  for (const name of readdirSync(helperDir)) {
    if (
      name.endsWith(".py") &&
      readFileSync(join(helperDir, name), "utf8").includes(
        "pose_helper_session_fixture",
      )
    ) {
      fail(`production helper ${name} references the test fixture`);
    }
  }
}

checkDormancy();
checkPoseFactoryCallers();
checkFixture();
console.log("Pose envelope dormancy checks passed.");

// --- 2-4. Runtime checks ------------------------------------------------------

const forbiddenOutput = [
  "LVK_E4B_SENTINEL_7f3a",
  "LVK_E4B_SESSION_SENTINEL_5d81",
  // E4c S21: opaque native-style stderr content and its synthetic markers.
  "LVK_E4C_R4_SENTINEL_9c27",
  "native_stub.cc",
  "lvk-e4c-synthetic",
  "poseResult",
  '"type"',
  "--model-asset-path",
  "--native-fnv-library-path",
  "LVK_FRAME_PIPE_HANDLE",
  "lvk-fnv1a32",
  fixturePath,
  modelMarkerPath,
  "pose_helper_session_fixture",
];

function checkOutputHygiene(result, extra = []) {
  const combined = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  for (const needle of [...forbiddenOutput, ...extra]) {
    if (needle && combined.includes(needle)) {
      fail("smoke output exposed protocol text, a path, or a sentinel");
    }
  }
}

function run(executable, args, label, timeout = 180000) {
  const result = spawnSync(executable, args, {
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
    timeout,
    shell: false,
  });
  if (result.error) {
    fail(`${label}: could not run (${result.error.code ?? "error"})`);
  }
  return result;
}

function expectClean(result, label) {
  if (result.status !== 0) {
    // Smoke failure labels are authored text only; safe to show.
    console.error((result.stderr ?? "").trim());
    fail(`${label}: exit status ${result.status ?? "unknown"}`);
  }
  if ((result.stderr ?? "") !== "") {
    fail(`${label}: expected empty stderr`);
  }
}

function resolveBinary(provided, name) {
  if (provided) {
    if (!existsSync(provided)) {
      fail(`${name} not found at the given path`);
    }
    return provided;
  }
  const buildRoot = join(trackerRoot, "build");
  return (
    [
      join(buildRoot, "Debug", `${name}.exe`),
      join(buildRoot, "Release", `${name}.exe`),
      join(buildRoot, name),
    ].find((candidate) => existsSync(candidate)) ?? null
  );
}

const envelopeFloors = {
  pp: 31,
  pn: 77,
  pv: 1235,
  framing: 92,
  e3: 248,
  face: 271,
};
const envelopeTotalFloor = 1954;
const envelopePattern =
  /^\[pose-envelope-smoke\] ok checks=(\d+) pp=(\d+) pn=(\d+) pv=(\d+) framing=(\d+) e3=(\d+) face=(\d+)\r?\n$/;

function runEnvelopeSmoke(executable) {
  const result = run(executable, [], "parser smoke");
  expectClean(result, "parser smoke");
  checkOutputHygiene(result);
  const match = envelopePattern.exec(result.stdout ?? "");
  if (!match) {
    fail("parser smoke: expected exactly one summary line");
  }
  const [total, ...groups] = match.slice(1).map(Number);
  if (groups.reduce((sum, count) => sum + count, 0) !== total) {
    fail("parser smoke: group counts do not add up");
  }
  if (total < envelopeTotalFloor) {
    fail(`parser smoke: expected at least ${envelopeTotalFloor} checks`);
  }
  Object.entries(envelopeFloors).forEach(([name, floor], index) => {
    if (groups[index] < floor) {
      fail(`parser smoke: expected at least ${floor} ${name} checks`);
    }
  });
  return total;
}

const sessionChecksFloor = 314;
const sessionPattern = /^\[pose-session-smoke\] ok cases=21 checks=(\d+)\r?\n$/;

function runSessionSmoke(executable) {
  const result = run(executable, [], "session smoke");
  expectClean(result, "session smoke");
  checkOutputHygiene(result);
  const match = sessionPattern.exec(result.stdout ?? "");
  if (!match) {
    fail("session smoke: expected exactly one summary line");
  }
  if (Number(match[1]) < sessionChecksFloor) {
    fail(`session smoke: expected at least ${sessionChecksFloor} checks`);
  }
  return Number(match[1]);
}

function isSafeAbsolutePathText(text) {
  if (typeof text !== "string" || text.length === 0) {
    return false;
  }
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) {
      return false;
    }
  }
  return isAbsolute(text);
}

function resolvePython(explicit) {
  const strictCandidate = explicit || process.env.LVK_TEST_PYTHON;
  const candidates = strictCandidate
    ? [strictCandidate]
    : ["python3", "python"];
  for (let index = 0; index < candidates.length; index += 1) {
    const result = spawnSync(
      candidates[index],
      ["-B", "-c", "import sys; sys.stdout.write(sys.executable)"],
      { encoding: "utf8", timeout: 10000, maxBuffer: 1024 * 1024 },
    );
    if (result.error) {
      if (!strictCandidate && result.error.code === "ENOENT") {
        continue;
      }
      fail("could not run the Python interpreter");
    }
    if (result.status !== 0 || (result.stderr ?? "") !== "") {
      if (!strictCandidate) {
        continue;
      }
      fail("the Python interpreter did not report its executable");
    }
    if (!isSafeAbsolutePathText(result.stdout ?? "")) {
      fail("the Python interpreter reported an unusable executable path");
    }
    return result.stdout;
  }
  return null;
}

const parityCases = [
  "observed-axes",
  "partial-pp1",
  "partial-right-arm",
  "partial-small-shoulder",
  "no-detection",
  "no-detection-diag",
  "maximum-composable",
  "timestamp-max",
  "inference-clamped-low",
  "inference-clamped-high",
];

function runParity(python, envelopeSmoke) {
  const composed = run(
    python,
    ["-B", fixturePath, "--emit-parity-lines"],
    "parity composer",
    60000,
  );
  if (composed.status !== 0 || (composed.stderr ?? "") !== "") {
    fail("parity composer: the E4a composer did not produce every case");
  }
  const text = composed.stdout ?? "";
  if (text.includes("\r") || !text.endsWith("\n")) {
    fail("parity composer: records must be LF-terminated");
  }
  const records = text.slice(0, -1).split("\n");
  if (records.length !== parityCases.length) {
    fail("parity composer: unexpected record count");
  }
  const args = ["--pose-parity"];
  records.forEach((record, index) => {
    const tab = record.indexOf("\t");
    const id = record.slice(0, tab);
    const line = record.slice(tab + 1);
    if (tab <= 0 || id !== parityCases[index]) {
      fail("parity composer: unexpected case order");
    }
    if (!/^[\x20-\x7e]+$/.test(line) || Buffer.byteLength(line) > 2047) {
      fail(`parity composer: case ${id} violates the emission grammar`);
    }
    args.push(id, line);
  });
  const parsed = run(envelopeSmoke, args, "parity parser");
  expectClean(parsed, "parity parser");
  checkOutputHygiene(parsed, [python]);
  if (
    !new RegExp(
      `^\\[pose-envelope-smoke\\] parity ok cases=${parityCases.length}\\r?\\n$`,
    ).test(parsed.stdout ?? "")
  ) {
    fail("parity parser: expected exactly one summary line");
  }
}

function runS20(python, sessionSmoke) {
  const result = run(
    sessionSmoke,
    ["--s20", python, fixturePath, modelMarkerPath],
    "S20",
    120000,
  );
  expectClean(result, "S20");
  checkOutputHygiene(result, [python]);
  if (
    !/^\[pose-session-smoke\] s20 ok route=factory exchanges=3 strict-continuity=ok\r?\n$/.test(
      result.stdout ?? "",
    )
  ) {
    fail("S20: expected exactly one summary line");
  }
}

const envelopeSmoke = resolveBinary(
  process.argv[2],
  "lvk-helper-pose-envelope-smoke",
);
const sessionSmoke = resolveBinary(
  process.argv[3],
  "lvk-helper-pose-session-smoke",
);
if (!envelopeSmoke || !sessionSmoke) {
  console.log(
    "Pose envelope smoke runs skipped: native binaries not found. Build " +
      "lvk-helper-pose-envelope-smoke and lvk-helper-pose-session-smoke " +
      "first, or pass their paths.",
  );
  process.exit(0);
}

const envelopeChecks = runEnvelopeSmoke(envelopeSmoke);
console.log(`Pose envelope parser smoke passed (${envelopeChecks} checks).`);
const sessionChecks = runSessionSmoke(sessionSmoke);
console.log(
  `Pose session smoke passed (S01-S19, S21, S22, ${sessionChecks} checks).`,
);

const python = resolvePython(process.argv[4]);
if (!python) {
  console.log(
    "Pose parity and S20 skipped: no Python interpreter found. Pass one " +
      "explicitly to make these stages mandatory.",
  );
  process.exit(0);
}
runParity(python, envelopeSmoke);
console.log(
  `Pose composer/parser parity passed (${parityCases.length} cases).`,
);
runS20(python, sessionSmoke);
console.log(
  "Pose session S20 (real E4a helper through the Pose route factory) passed.",
);
