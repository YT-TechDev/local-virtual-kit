#!/usr/bin/env node
// MediaPipe helper route configuration checker (v0.13.0, #570; v0.16.0
// Phase E / E4c adds the dormant Pose route factory under Phase C R4).
//
// Two responsibilities:
//   A. Static source guard (always runs): confirms the new configuration
//      header/source/smoke files and CMake wiring hold the required
//      contract markers and never call a forbidden process/filesystem/
//      network operation.
//   B. Runtime smoke (runs when the dedicated smoke binary is available):
//      spawns lvk-mediapipe-helper-route-config-smoke with no arguments and
//      requires its exact success stdout/stderr contract.
//
// Never prints executable paths, source snippets, subprocess stdout/stderr,
// which assertion failed, synthetic path fixtures, or exception text.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

// Always prints the same generic line: never the executable path, source
// snippets, subprocess stdout/stderr, which assertion failed, synthetic path
// fixtures, or exception text.
const fail = () => {
  console.error("Native MediaPipe helper route configuration check failed.");
  process.exit(1);
};

const headerPath = join(
  repoRoot,
  "native",
  "tracker-core",
  "src",
  "mediapipe_helper_route_config.h",
);
const sourcePath = join(
  repoRoot,
  "native",
  "tracker-core",
  "src",
  "mediapipe_helper_route_config.cpp",
);
const smokePath = join(
  repoRoot,
  "native",
  "tracker-core",
  "src",
  "mediapipe_helper_route_config_smoke.cpp",
);
const cmakePath = join(repoRoot, "native", "tracker-core", "CMakeLists.txt");

// v0.13.0 (#580): the closed stderr-policy selector lives in the shared helper
// session header; the two generic production entry points must never select
// the opaque policy (that ownership belongs solely to the two route
// factories, see A1c).
const sessionHeaderPath = join(
  repoRoot,
  "native",
  "tracker-core",
  "src",
  "helper_process_session.h",
);
const mainPath = join(repoRoot, "native", "tracker-core", "src", "main.cpp");
const trackingBackendPath = join(
  repoRoot,
  "native",
  "tracker-core",
  "src",
  "tracking_backend.cpp",
);

function readRequired(path) {
  if (!existsSync(path)) {
    fail("missing required source file");
  }
  try {
    return readFileSync(path, "utf8");
  } catch {
    fail("could not read required source file");
    return "";
  }
}

function stripCppComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
}

const headerText = readRequired(headerPath);
const sourceText = readRequired(sourcePath);
const smokeText = readRequired(smokePath);
const cmakeText = readRequired(cmakePath);

const headerStripped = stripCppComments(headerText);
const sourceStripped = stripCppComments(sourceText);
const smokeStripped = stripCppComments(smokeText);

// --- A1: required contract markers -----------------------------------------

const requiredInHeader = [
  "kMediaPipeHelperRoutePathMaxBytes",
  "4096",
  "MediaPipeHelperRouteConfigInput",
  "createMediaPipeHelperRouteConfig",
  "HelperSessionConfig",
  // v0.13.0 (#582): the route-owned fixed, bounded startup ready-timeout.
  "kMediaPipeHelperRouteReadyTimeoutMs",
  "10000",
  // P2-C: platform-fixed library filenames and the Native Core-owned path
  // derivation/resolution boundary.
  "nativeFnvLibraryPath",
  "kMediaPipeHelperNativeFnvLibraryFileName",
  '"lvk-fnv1a32.dll"',
  '"liblvk-fnv1a32.so"',
  "deriveMediaPipeHelperNativeFnvLibraryPath",
  "resolveMediaPipeHelperNativeFnvLibraryPath",
  // E4c: the dormant Pose route factory (Phase C R4).
  "createMediaPipePoseHelperRouteConfig",
];
for (const marker of requiredInHeader) {
  if (!headerStripped.includes(marker)) {
    fail("missing required header contract marker");
  }
}

const requiredInSource = [
  "createMediaPipeHelperRouteConfig",
  "HelperInvocationMode::ExactArguments",
  '"-B"',
  '"--model-asset-path"',
  "kMediaPipeFaceLandmarkerReadySource",
  "enableFrameTransport = true",
  // v0.13.0 (#580) / E4c (R4): the two MediaPipe route factories are the
  // only selectors of the bounded opaque discard stderr policy (A1c).
  "stderrPolicy = HelperStderrPolicy::BoundedOpaqueDiscard",
  // v0.13.0 (#582) / E4c (R4): and of the fixed, bounded ready timeout.
  "readyTimeoutMs = kMediaPipeHelperRouteReadyTimeoutMs",
  // P2-C: private startup argument, executable-relative resolution only
  // (never argv[0]/cwd/PATH/environment), lossless ANSI-code-page handoff
  // for the existing CreateProcessA launch path.
  '"--native-fnv-library-path"',
  "input.nativeFnvLibraryPath",
  "GetModuleFileNameW(nullptr",
  '"/proc/self/exe"',
  "WC_NO_BEST_FIT_CHARS",
  "MB_ERR_INVALID_CHARS",
];
for (const marker of requiredInSource) {
  if (!sourceStripped.includes(marker)) {
    fail("missing required production source contract marker");
  }
}

// --- A1c: exactly two R4 factories (E4c) -------------------------------------
//
// The two overrides (opaque stderr policy, fixed ready timeout) are selected
// exactly once each inside the Face factory and the Pose factory, and nowhere
// else in the route source. Each factory keeps its own identity, and the Pose
// factory leaves every setting it does not own at its default.

function functionBody(text, signature) {
  const start = text.indexOf(signature);
  if (start < 0 || text.indexOf(signature, start + 1) >= 0) {
    fail("route factory definition missing or duplicated");
  }
  const open = text.indexOf("{", start);
  let depth = 0;
  for (let index = open; index < text.length; index += 1) {
    if (text[index] === "{") {
      depth += 1;
    } else if (text[index] === "}") {
      depth -= 1;
      if (depth === 0) {
        return text.slice(open, index + 1);
      }
    }
  }
  fail("unterminated route factory definition");
  return "";
}

function countOccurrences(text, needle) {
  return text.split(needle).length - 1;
}

const faceFactoryBody = functionBody(
  sourceStripped,
  "std::optional<HelperSessionConfig> createMediaPipeHelperRouteConfig(",
);
const poseFactoryBody = functionBody(
  sourceStripped,
  "std::optional<HelperSessionConfig> createMediaPipePoseHelperRouteConfig(",
);
for (const override of [
  "stderrPolicy = HelperStderrPolicy::BoundedOpaqueDiscard",
  "readyTimeoutMs = kMediaPipeHelperRouteReadyTimeoutMs",
]) {
  if (
    countOccurrences(sourceStripped, override) !== 2 ||
    countOccurrences(faceFactoryBody, override) !== 1 ||
    countOccurrences(poseFactoryBody, override) !== 1
  ) {
    fail("an R4 override is not owned by exactly the two route factories");
  }
}
for (const marker of [
  "kMediaPipeFaceLandmarkerReadySource",
  "isValidHelperRoutePath(input.pythonInterpreterPath)",
  "isValidNativeFnvLibraryPath(input.nativeFnvLibraryPath)",
]) {
  if (!faceFactoryBody.includes(marker)) {
    fail("Face route factory lost a required marker");
  }
}
for (const forbidden of [
  "Pose",
  "HelperResultKind",
  "CleanupLane",
  "resultKind",
  "transportLane",
]) {
  if (faceFactoryBody.includes(forbidden)) {
    fail("Face route factory selects a Pose-owned setting");
  }
}
for (const marker of [
  "isValidPoseRoutePath(input.pythonInterpreterPath)",
  "isValidPoseRoutePath(input.helperScriptPath)",
  "isValidPoseRoutePath(input.modelAssetPath)",
  "isValidPoseNativeFnvLibraryPath(input.nativeFnvLibraryPath)",
  "HelperInvocationMode::ExactArguments",
  '"-B"',
  '"--model-asset-path"',
  '"--native-fnv-library-path"',
  "expectedReadySource = kMediaPipePoseLandmarkerReadySource",
  "resultKind = HelperResultKind::Pose",
  "transportLane = CleanupLane::UpperBody",
  "enableFrameTransport = true",
]) {
  if (!poseFactoryBody.includes(marker)) {
    fail("Pose route factory lost a required marker");
  }
}
for (const forbidden of [
  "kMediaPipeFaceLandmarkerReadySource",
  "extraArgs",
  "resultTimeoutMs",
  "stopTimeoutMs",
  "frameTimeoutMs",
  "frameCancelTimeoutMs",
  "launchTimeoutMs",
  "StrictPrefixedDiagnostics",
]) {
  if (poseFactoryBody.includes(forbidden)) {
    fail("Pose route factory selects a setting it does not own");
  }
}
// Not a generic configurable factory: the shared input carries exactly the
// four paths, never a result kind, lane, identity, or policy.
{
  const inputMatch = headerStripped.match(
    /struct MediaPipeHelperRouteConfigInput\s*\{([^}]*)\}/,
  );
  if (!inputMatch) {
    fail("route input type missing");
  }
  const members = inputMatch[1]
    .split(";")
    .map((member) => member.trim().replace(/\s+/g, " "))
    .filter(Boolean);
  const expectedMembers = [
    "std::string pythonInterpreterPath",
    "std::string helperScriptPath",
    "std::string modelAssetPath",
    "std::string nativeFnvLibraryPath",
  ];
  if (
    members.length !== expectedMembers.length ||
    members.some((member, index) => member !== expectedMembers[index])
  ) {
    fail("route input type must carry exactly the four path fields");
  }
}

// --- A1b: closed stderr-policy selector + ownership boundary (#580) ---------

const sessionHeaderStripped = stripCppComments(readRequired(sessionHeaderPath));
const requiredInSessionHeader = [
  "HelperStderrPolicy",
  "StrictPrefixedDiagnostics",
  "BoundedOpaqueDiscard",
  "kHelperOpaqueStderrMaxBytes",
  // The fixed 64 KiB bound and the strict default must both be present.
  "64ull * 1024ull",
  "stderrPolicy = HelperStderrPolicy::StrictPrefixedDiagnostics",
];
for (const marker of requiredInSessionHeader) {
  if (!sessionHeaderStripped.includes(marker)) {
    fail("missing required stderr-policy contract marker in session header");
  }
}

// The bounded opaque discard policy must never be selected by the generic
// production entry points -- only by the route factory validated above.
for (const boundaryPath of [mainPath, trackingBackendPath]) {
  if (
    stripCppComments(readRequired(boundaryPath)).includes(
      "BoundedOpaqueDiscard",
    )
  ) {
    fail("bounded opaque discard policy selected outside the route factory");
  }
}

// v0.13.0 (#582): the fixed, bounded MediaPipe-route ready timeout must never
// be selected by the generic production entry points either -- only by the
// route factory validated above.
for (const boundaryPath of [mainPath, trackingBackendPath]) {
  if (
    stripCppComments(readRequired(boundaryPath)).includes(
      "kMediaPipeHelperRouteReadyTimeoutMs",
    )
  ) {
    fail("mediapipe route ready timeout selected outside the route factory");
  }
}

const requiredInSmoke = [
  "createMediaPipeHelperRouteConfig",
  "mediapipe-helper-route-config smoke OK",
  "mediapipe-helper-route-config smoke failed.",
  // v0.13.0 (#582 review correction): the generic HelperSessionConfig
  // ready-timeout default (2000ms) must be locked by an independent,
  // executable assertion -- not merely a comment -- distinct from the
  // deliberate MediaPipe-route override proof. smokeStripped below is
  // already comment-stripped, so these markers can only be satisfied by
  // real source, not a comment.
  "checkGenericReadyTimeoutDefault",
  "defaults.readyTimeoutMs == 2000",
  // E4c: the Pose factory cases and the Face/default compatibility locks.
  "createMediaPipePoseHelperRouteConfig",
  "checkPoseConfiguration()",
  "checkPoseOtherSettingsAndR4Parity()",
  "checkPoseNonLocalForms()",
  "checkPoseNativeLibraryRule()",
  "checkPoseAgreesWithE4aR1()",
  "checkFaceFactoryFieldForField()",
  "checkGenericSessionDefaultsLiteral()",
  "checkFacePathSetUnchanged()",
];
for (const marker of requiredInSmoke) {
  if (!smokeStripped.includes(marker)) {
    fail("missing required smoke contract marker");
  }
}

// --- A2: forbidden production/smoke operations -----------------------------

const forbiddenPatterns = [
  // Process / environment.
  /\bsystem\s*\(/,
  /\bpopen\s*\(/,
  /\bfork\s*\(/,
  /\bexec[lv][pe]?\s*\(/,
  /\bexecve\s*\(/,
  /\bposix_spawn\w*\s*\(/,
  /\bspawn[lv][pe]?\s*\(/,
  /\bCreateProcess\w*\s*\(/,
  /\bShellExecute\w*\s*\(/,
  /\bgetenv\s*\(/,
  /\bsecure_getenv\s*\(/,
  /\bcurrent_path\s*\(/,
  // Filesystem operations (is_absolute is explicitly allowed; note the
  // patterns below require a preceding word boundary, so "is_absolute("
  // never matches "\babsolute\s*\(").
  /\bfstream\b/,
  /\bifstream\b/,
  /\bofstream\b/,
  /\bfopen\s*\(/,
  /\bfreopen\s*\(/,
  /\bopen\s*\(/,
  /\bread\s*\(/,
  /\bwrite\s*\(/,
  /\bfread\s*\(/,
  /\bfwrite\s*\(/,
  /\bstat\s*\(/,
  /\baccess\s*\(/,
  /\babsolute\s*\(/,
  /\bcanonical\s*\(/,
  /\bweakly_canonical\s*\(/,
  /\bexists\s*\(/,
  /\bstatus\s*\(/,
  /\bpermissions\s*\(/,
  /\bfile_size\s*\(/,
  /\bis_regular_file\s*\(/,
  /\bis_directory\s*\(/,
  /\bdirectory_iterator\b/,
  /\brecursive_directory_iterator\b/,
  /\bremove\s*\(/,
  /\brename\s*\(/,
  /\bcreate_directory\w*\s*\(/,
  /\btemp_directory_path\s*\(/,
  /\btmpfile\s*\(/,
  // Network.
  /\bsocket\s*\(/,
  /\bconnect\s*\(/,
  /\bbind\s*\(/,
  /\blisten\s*\(/,
  /\baccept\s*\(/,
  /\bWinHTTP\w*/,
  /\bWinsock\w*/,
  /\bcurl_easy_\w*/,
  /\bCURL\b/,
  // P2-C: the route boundary derives the library path but never loads,
  // probes, or searches for it, and never trusts untrusted path sources.
  /\bLoadLibrary\w*\s*\(/,
  /\bdlopen\s*\(/,
  /\bGetCommandLine\w*\s*\(/,
  /\bGetCurrentDirectory\w*\s*\(/,
  /\bSearchPath\w*\s*\(/,
  /\bGetEnvironmentVariable\w*\s*\(/,
  /\brealpath\s*\(/,
  /\bgetcwd\s*\(/,
];

function assertNoForbiddenOperations(strippedText) {
  for (const pattern of forbiddenPatterns) {
    if (pattern.test(strippedText)) {
      fail("forbidden production/smoke operation detected");
    }
  }
}

assertNoForbiddenOperations(headerStripped);
assertNoForbiddenOperations(sourceStripped);
assertNoForbiddenOperations(smokeStripped);

// Explicitly confirm the allowed lexical query is actually how the
// absolute-path check is implemented (never a broad substring rule that
// would also match the forbidden filesystem::absolute()).
if (!sourceStripped.includes(".is_absolute()")) {
  fail("missing required lexical is_absolute() usage");
}

// P2-C: --native-fnv-library-path is a private helper argument only -- never
// a Native Core CLI flag -- and main.cpp obtains the path solely from the
// route's executable-relative resolver.
{
  const mainStripped = stripCppComments(readRequired(mainPath));
  if (mainStripped.includes("--native-fnv-library-path")) {
    fail("native FNV library path exposed as a Native Core CLI flag");
  }
  if (!mainStripped.includes("resolveMediaPipeHelperNativeFnvLibraryPath()")) {
    fail("main.cpp does not use the executable-relative library resolver");
  }
  if (!mainStripped.includes("nativeFnvLibraryPath")) {
    fail("main.cpp does not supply the derived library path to the route");
  }
}

// --- A3: CMake wiring --------------------------------------------------

if (
  !new RegExp(
    "add_executable\\(lvk-tracker-core[\\s\\S]*?src/mediapipe_helper_route_config\\.cpp[\\s\\S]*?\\)",
  ).test(cmakeText)
) {
  fail("production source missing from lvk-tracker-core sources");
}

const smokeTargetMatch = cmakeText.match(
  /add_executable\(lvk-mediapipe-helper-route-config-smoke\s*([\s\S]*?)\)/,
);
if (!smokeTargetMatch) {
  fail("missing dedicated CMake smoke target");
}
const smokeTargetSources = smokeTargetMatch[1]
  .split(/\s+/)
  .map((entry) => entry.trim())
  .filter(Boolean);
if (smokeTargetSources.length !== 2) {
  fail("dedicated CMake smoke target has unexpected source count");
}
if (
  !smokeTargetSources.includes("src/mediapipe_helper_route_config.cpp") ||
  !smokeTargetSources.includes("src/mediapipe_helper_route_config_smoke.cpp")
) {
  fail("dedicated CMake smoke target has unexpected sources");
}
if (
  /target_link_libraries\(\s*lvk-mediapipe-helper-route-config-smoke\b/.test(
    cmakeText,
  )
) {
  fail("dedicated CMake smoke target must not link any library");
}
if (
  !new RegExp(
    "target_compile_features\\(\\s*lvk-mediapipe-helper-route-config-smoke\\s+PRIVATE\\s+cxx_std_17\\s*\\)",
  ).test(cmakeText)
) {
  fail("missing cxx_std_17 requirement on the dedicated smoke target");
}

// P2-C: building lvk-tracker-core builds lvk-fnv1a32 next to it, as a
// build-order dependency only -- the tracker never links the library.
if (
  !/add_dependencies\(\s*lvk-tracker-core\s+lvk-fnv1a32\s*\)/.test(cmakeText)
) {
  fail("lvk-tracker-core does not build lvk-fnv1a32");
}
for (const match of cmakeText.matchAll(
  /target_link_libraries\(\s*lvk-tracker-core\b([^)]*)\)/g,
)) {
  if (match[1].includes("lvk-fnv1a32")) {
    fail("lvk-tracker-core must not link lvk-fnv1a32");
  }
}

// --- B: runtime smoke --------------------------------------------------

function resolveExecutable() {
  const provided = process.argv[2];
  if (provided) {
    return provided;
  }

  const candidates = [
    join(
      repoRoot,
      "native",
      "tracker-core",
      "build",
      "Debug",
      "lvk-mediapipe-helper-route-config-smoke.exe",
    ),
    join(
      repoRoot,
      "native",
      "tracker-core",
      "build",
      "Release",
      "lvk-mediapipe-helper-route-config-smoke.exe",
    ),
    join(
      repoRoot,
      "native",
      "tracker-core",
      "build",
      "lvk-mediapipe-helper-route-config-smoke",
    ),
  ];

  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

const executablePath = resolveExecutable();

if (!executablePath) {
  console.log(
    "Native MediaPipe helper route configuration check skipped: native binary not found. " +
      "Build the native tracker first, or pass the binary path as the first argument.",
  );
  process.exit(0);
}

const result = spawnSync(executablePath, [], {
  encoding: "utf8",
  maxBuffer: 1024 * 1024,
});

if (result.error) {
  fail("could not run smoke executable");
}
if (result.status !== 0) {
  fail("smoke executable exited non-zero");
}
if ((result.stderr ?? "") !== "") {
  fail("smoke executable wrote to stderr");
}
if ((result.stdout ?? "") !== "mediapipe-helper-route-config smoke OK\n") {
  fail("smoke executable stdout did not match the expected contract");
}

console.log("Native MediaPipe helper route configuration check passed.");
