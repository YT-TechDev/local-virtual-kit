// v0.13.0 (#570): deterministic, standard-library-only smoke for
// createMediaPipeHelperRouteConfig() and (v0.16.0 Phase E / E4c, Phase C R4)
// the dormant createMediaPipePoseHelperRouteConfig(). Never spawns a child,
// touches the filesystem beyond a lexical path parse inside the production
// code under test, opens a camera, or uses the network. P2-C adds the native FNV
// library path checks; the only OS query is the running-executable path
// lookup inside resolveMediaPipeHelperNativeFnvLibraryPath() (never a load
// or existence check of the library). Every assertion folds into one
// aggregate boolean so no private synthetic path value can ever reach
// stdout/stderr -- only the two fixed generic lines below are ever printed.
#include "mediapipe_helper_route_config.h"

#include <cstdio>
#include <optional>
#include <string>
#include <vector>

#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#ifndef NOMINMAX
#define NOMINMAX
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#endif

namespace {

using lvk::tracker::CleanupLane;
using lvk::tracker::createMediaPipeHelperRouteConfig;
using lvk::tracker::createMediaPipePoseHelperRouteConfig;
using lvk::tracker::HelperInvocationMode;
using lvk::tracker::HelperResultKind;
using lvk::tracker::HelperSessionConfig;
using lvk::tracker::HelperStderrPolicy;
using lvk::tracker::kMediaPipeFaceLandmarkerReadySource;
using lvk::tracker::kMediaPipeHelperRoutePathMaxBytes;
using lvk::tracker::kMediaPipeHelperRouteReadyTimeoutMs;
using lvk::tracker::kMediaPipePoseLandmarkerReadySource;
using lvk::tracker::kSyntheticHelperReadySource;
using lvk::tracker::MediaPipeHelperRouteConfigInput;

#ifdef _WIN32
const std::string kValidInterpreter = "C:\\lvk test\\python.exe";
const std::string kValidScript =
    "D:\\lvk helpers\\face_landmarker_helper_session.py";
const std::string kValidModel = "E:\\lvk models\\face landmarker.task";
const std::string kValidLibrary = "F:\\lvk build\\Release\\lvk-fnv1a32.dll";
const std::string kDottedInterpreter = "C:\\lvk test\\.\\sub\\..\\python.exe";
const std::string kDottedScript =
    "D:\\lvk helpers\\.\\sub\\..\\face_landmarker_helper_session.py";
const std::string kDottedModel =
    "E:\\lvk models\\.\\sub\\..\\face landmarker.task";
const std::string kBoundaryAbsolutePrefix = "C:\\";
const std::string kLibrarySuffix = "\\lvk-fnv1a32.dll";
#else
const std::string kValidInterpreter = "/lvk test/python";
const std::string kValidScript =
    "/lvk helpers/face_landmarker_helper_session.py";
const std::string kValidModel = "/lvk models/face landmarker.task";
const std::string kValidLibrary = "/lvk build/liblvk-fnv1a32.so";
const std::string kDottedInterpreter = "/lvk test/./sub/../python";
const std::string kDottedScript =
    "/lvk helpers/./sub/../face_landmarker_helper_session.py";
const std::string kDottedModel =
    "/lvk models/./sub/../face landmarker.task";
const std::string kBoundaryAbsolutePrefix = "/";
const std::string kLibrarySuffix = "/liblvk-fnv1a32.so";
#endif

const std::string kRelativePath = "relative/path/example";

// P2-C: every input carries an explicit native FNV library path; a test that
// omits it would only ever exercise the empty-library rejection.
MediaPipeHelperRouteConfigInput makeInput(
    const std::string& interpreter,
    const std::string& script,
    const std::string& model,
    const std::string& library = kValidLibrary) {
  MediaPipeHelperRouteConfigInput input;
  input.pythonInterpreterPath = interpreter;
  input.helperScriptPath = script;
  input.modelAssetPath = model;
  input.nativeFnvLibraryPath = library;
  return input;
}

std::string makeAbsoluteStringOfSize(std::size_t totalBytes) {
  std::string value = kBoundaryAbsolutePrefix;
  value.append(totalBytes - value.size(), 'a');
  return value;
}

// An absolute, correctly named library path of exactly totalBytes bytes.
std::string makeLibraryPathOfSize(std::size_t totalBytes) {
  std::string value = kBoundaryAbsolutePrefix;
  value.append(totalBytes - value.size() - kLibrarySuffix.size(), 'a');
  value += kLibrarySuffix;
  return value;
}

std::string withEmbeddedByte(const std::string& base, char byte) {
  std::string tainted = base;
  tainted.insert(tainted.size() / 2, 1, byte);
  return tainted;
}

bool checkValidConfiguration() {
  MediaPipeHelperRouteConfigInput input = makeInput(kValidInterpreter, kValidScript, kValidModel);
  auto result = createMediaPipeHelperRouteConfig(input);
  if (!result.has_value()) {
    return false;
  }

  const HelperSessionConfig& config = *result;
  bool ok = true;
  ok = ok && (config.executablePath == kValidInterpreter);
  ok = ok && (config.invocationMode == HelperInvocationMode::ExactArguments);
  ok = ok && (config.exactArguments.size() == 6);
  if (config.exactArguments.size() == 6) {
    ok = ok && (config.exactArguments[0] == "-B");
    ok = ok && (config.exactArguments[1] == kValidScript);
    ok = ok && (config.exactArguments[2] == "--model-asset-path");
    ok = ok && (config.exactArguments[3] == kValidModel);
    ok = ok && (config.exactArguments[4] == "--native-fnv-library-path");
    ok = ok && (config.exactArguments[5] == kValidLibrary);
  } else {
    ok = false;
  }
  ok = ok &&
       (config.expectedReadySource == kMediaPipeFaceLandmarkerReadySource);
  ok = ok && (config.enableFrameTransport == true);
  // v0.13.0 (#580): the MediaPipe route is the sole owner that selects the
  // bounded opaque discard stderr policy for genuine native-library
  // diagnostics.
  ok = ok && (config.stderrPolicy == HelperStderrPolicy::BoundedOpaqueDiscard);
  ok = ok && config.extraArgs.empty();
  return ok;
}

// v0.13.0 (#580): a default-constructed HelperSessionConfig must keep the
// strict prefixed-diagnostics policy, proving the route factory explicitly
// overrides the default rather than the default having changed for all
// sessions.
bool checkDefaultStderrPolicyStrict() {
  HelperSessionConfig defaults;
  return defaults.stderrPolicy == HelperStderrPolicy::StrictPrefixedDiagnostics;
}

bool checkDefaultPreservation() {
  MediaPipeHelperRouteConfigInput input = makeInput(kValidInterpreter, kValidScript, kValidModel);
  auto result = createMediaPipeHelperRouteConfig(input);
  if (!result.has_value()) {
    return false;
  }

  // v0.13.0 (#582): readyTimeoutMs is the one deliberate exception -- proven
  // separately by checkReadyTimeoutOverride() below -- every other bounded
  // wait stays byte-for-byte at the generic HelperSessionConfig default.
  const HelperSessionConfig& config = *result;
  HelperSessionConfig defaults;
  bool ok = true;
  ok = ok && (config.resultTimeoutMs == defaults.resultTimeoutMs);
  ok = ok && (config.stopTimeoutMs == defaults.stopTimeoutMs);
  ok = ok && (config.frameTimeoutMs == defaults.frameTimeoutMs);
  ok = ok && (config.frameCancelTimeoutMs == defaults.frameCancelTimeoutMs);
  ok = ok && (config.launchTimeoutMs == defaults.launchTimeoutMs);
  return ok;
}

// v0.13.0 (#582 review correction): locks the exact generic
// HelperSessionConfig::readyTimeoutMs default (2000ms) independently from
// the deliberate MediaPipe-route override proven by
// checkReadyTimeoutOverride() below. checkDefaultPreservation() above
// intentionally excludes readyTimeoutMs from its equality checks -- this is
// the dedicated proof that the excluded default itself has not silently
// drifted.
bool checkGenericReadyTimeoutDefault() {
  HelperSessionConfig defaults;
  return defaults.readyTimeoutMs == 2000;
}

// v0.13.0 (#582): the route factory is the sole selector of the fixed,
// bounded MediaPipe-route ready timeout; the generic HelperSessionConfig
// default (asserted separately above/elsewhere) must stay unchanged for
// every other caller.
bool checkReadyTimeoutOverride() {
  MediaPipeHelperRouteConfigInput input = makeInput(kValidInterpreter, kValidScript, kValidModel);
  auto result = createMediaPipeHelperRouteConfig(input);
  if (!result.has_value()) {
    return false;
  }

  const HelperSessionConfig& config = *result;
  HelperSessionConfig defaults;
  bool ok = true;
  ok = ok && (config.readyTimeoutMs == kMediaPipeHelperRouteReadyTimeoutMs);
  ok = ok && (config.readyTimeoutMs != defaults.readyTimeoutMs);
  return ok;
}

bool checkMissingValues() {
  bool ok = true;
  ok = ok &&
       !createMediaPipeHelperRouteConfig(makeInput("", kValidScript, kValidModel))
            .has_value();
  ok = ok &&
       !createMediaPipeHelperRouteConfig(makeInput(kValidInterpreter, "", kValidModel))
            .has_value();
  ok = ok &&
       !createMediaPipeHelperRouteConfig(makeInput(kValidInterpreter, kValidScript, ""))
            .has_value();
  return ok;
}

bool checkRelativeValues() {
  bool ok = true;
  ok = ok && !createMediaPipeHelperRouteConfig(makeInput(kRelativePath, kValidScript, kValidModel))
                  .has_value();
  ok = ok && !createMediaPipeHelperRouteConfig(makeInput(kValidInterpreter, kRelativePath, kValidModel))
                  .has_value();
  ok = ok && !createMediaPipeHelperRouteConfig(makeInput(kValidInterpreter, kValidScript, kRelativePath))
                  .has_value();
  return ok;
}

bool checkControlBytes() {
  constexpr char kControlBytes[] = {0x00, 0x0D, 0x0A, 0x09, 0x7F};
  bool ok = true;
  for (char byte : kControlBytes) {
    ok = ok && !createMediaPipeHelperRouteConfig(makeInput(withEmbeddedByte(kValidInterpreter, byte), kValidScript, kValidModel))
                    .has_value();
  }
  for (char byte : kControlBytes) {
    ok = ok && !createMediaPipeHelperRouteConfig(makeInput(kValidInterpreter, withEmbeddedByte(kValidScript, byte), kValidModel))
                    .has_value();
  }
  for (char byte : kControlBytes) {
    ok = ok && !createMediaPipeHelperRouteConfig(makeInput(kValidInterpreter, kValidScript, withEmbeddedByte(kValidModel, byte)))
                    .has_value();
  }
  return ok;
}

bool checkExactBound() {
  const std::string big = makeAbsoluteStringOfSize(
      kMediaPipeHelperRoutePathMaxBytes);
  bool ok = true;

  {
    auto result =
        createMediaPipeHelperRouteConfig(makeInput(big, kValidScript, kValidModel));
    ok = ok && result.has_value();
    ok = ok && result.has_value() && (result->executablePath == big);
  }
  {
    auto result =
        createMediaPipeHelperRouteConfig(makeInput(kValidInterpreter, big, kValidModel));
    ok = ok && result.has_value();
    ok = ok && result.has_value() && (result->exactArguments.size() == 6);
    ok = ok && result.has_value() && (result->exactArguments.size() == 6) &&
        (result->exactArguments[1] == big);
  }
  {
    auto result = createMediaPipeHelperRouteConfig(makeInput(kValidInterpreter, kValidScript, big));
    ok = ok && result.has_value();
    ok = ok && result.has_value() && (result->exactArguments.size() == 6);
    ok = ok && result.has_value() && (result->exactArguments.size() == 6) &&
        (result->exactArguments[3] == big);
  }

  return ok;
}

bool checkBoundPlusOne() {
  const std::string tooBig = makeAbsoluteStringOfSize(
      kMediaPipeHelperRoutePathMaxBytes + 1);
  bool ok = true;
  ok = ok &&
       !createMediaPipeHelperRouteConfig(makeInput(tooBig, kValidScript, kValidModel))
            .has_value();
  ok = ok && !createMediaPipeHelperRouteConfig(makeInput(kValidInterpreter, tooBig, kValidModel))
                  .has_value();
  ok = ok && !createMediaPipeHelperRouteConfig(makeInput(kValidInterpreter, kValidScript, tooBig))
                  .has_value();
  return ok;
}

bool checkNoNormalization() {
  auto result = createMediaPipeHelperRouteConfig(makeInput(kDottedInterpreter, kDottedScript, kDottedModel));
  if (!result.has_value()) {
    return false;
  }

  bool ok = true;
  ok = ok && (result->executablePath == kDottedInterpreter);
  ok = ok && (result->exactArguments.size() == 6);
  if (result->exactArguments.size() == 6) {
    ok = ok && (result->exactArguments[1] == kDottedScript);
    ok = ok && (result->exactArguments[3] == kDottedModel);
  } else {
    ok = false;
  }
  return ok;
}

bool checkNoSyntheticArgv() {
  auto result = createMediaPipeHelperRouteConfig(makeInput(kValidInterpreter, kValidScript, kValidModel));
  if (!result.has_value()) {
    return false;
  }

  for (const std::string& argument : result->exactArguments) {
    if (argument == "--session" || argument == "--session-frame-mode") {
      return false;
    }
  }
  return true;
}

// --- P2-C: native FNV-1a32 library path --------------------------------------

bool checkNativeFnvLibraryMissingRelativeControl() {
  bool ok = true;
  ok = ok && !createMediaPipeHelperRouteConfig(
                 makeInput(kValidInterpreter, kValidScript, kValidModel, ""))
                  .has_value();
  ok = ok && !createMediaPipeHelperRouteConfig(
                 makeInput(kValidInterpreter, kValidScript, kValidModel,
                           kRelativePath))
                  .has_value();
  ok = ok && !createMediaPipeHelperRouteConfig(
                 makeInput(kValidInterpreter, kValidScript, kValidModel,
                           kLibrarySuffix.substr(1)))
                  .has_value();
  constexpr char kControlBytes[] = {0x00, 0x0D, 0x0A, 0x09, 0x7F};
  for (char byte : kControlBytes) {
    ok = ok && !createMediaPipeHelperRouteConfig(
                   makeInput(kValidInterpreter, kValidScript, kValidModel,
                             withEmbeddedByte(kValidLibrary, byte)))
                    .has_value();
  }
  return ok;
}

bool checkNativeFnvLibraryBound() {
  bool ok = true;
  const std::string exact =
      makeLibraryPathOfSize(kMediaPipeHelperRoutePathMaxBytes);
  auto result = createMediaPipeHelperRouteConfig(
      makeInput(kValidInterpreter, kValidScript, kValidModel, exact));
  ok = ok && result.has_value() && (result->exactArguments.size() == 6) &&
       (result->exactArguments[5] == exact);

  const std::string tooBig =
      makeLibraryPathOfSize(kMediaPipeHelperRoutePathMaxBytes + 1);
  ok = ok && !createMediaPipeHelperRouteConfig(
                 makeInput(kValidInterpreter, kValidScript, kValidModel, tooBig))
                  .has_value();
  return ok;
}

// The library must be named exactly by the platform-fixed filename and be
// shaped the way the helper's loader accepts it.
bool checkNativeFnvLibraryShape() {
#ifdef _WIN32
  const std::string rejected[] = {
      "F:\\lvk build\\Release\\other.dll",
      "F:\\lvk build\\Release\\xlvk-fnv1a32.dll",
      "F:\\lvk build\\Release\\lvk-fnv1a32.dll.bak",
      "F:\\lvk build\\Release\\LVK-FNV1A32.DLL",
      "F:\\lvk build\\Release\\liblvk-fnv1a32.so",
      "F:/lvk build/Release/lvk-fnv1a32.dll",
      "F:\\lvk build/Release\\lvk-fnv1a32.dll",
      "\\\\server\\share\\lvk-fnv1a32.dll",
      "\\\\?\\F:\\lvk build\\lvk-fnv1a32.dll",
      "\\\\.\\F:\\lvk build\\lvk-fnv1a32.dll",
      "\\lvk build\\lvk-fnv1a32.dll",
      "F:lvk-fnv1a32.dll",
      "1:\\lvk build\\lvk-fnv1a32.dll",
  };
  const std::string accepted[] = {
      "C:\\lvk-fnv1a32.dll",
      "f:\\lvk build\\Debug\\lvk-fnv1a32.dll",
  };
#else
  const std::string rejected[] = {
      "/lvk build/other.so",
      "/lvk build/xliblvk-fnv1a32.so",
      "/lvk build/liblvk-fnv1a32.so.1",
      "/lvk build/lvk-fnv1a32.dll",
      "/lvk build/LIBLVK-FNV1A32.SO",
      "/lvk build/liblvk-fnv1a32.so/",
  };
  const std::string accepted[] = {
      "/liblvk-fnv1a32.so",
      "/lvk build/Debug/liblvk-fnv1a32.so",
  };
#endif
  bool ok = true;
  for (const std::string& value : rejected) {
    ok = ok && !createMediaPipeHelperRouteConfig(
                   makeInput(kValidInterpreter, kValidScript, kValidModel, value))
                    .has_value();
  }
  for (const std::string& value : accepted) {
    auto result = createMediaPipeHelperRouteConfig(
        makeInput(kValidInterpreter, kValidScript, kValidModel, value));
    ok = ok && result.has_value() && (result->exactArguments.size() == 6) &&
         (result->exactArguments[5] == value);
  }
  return ok;
}

#ifdef _WIN32

// Independent reference conversion (ACP -> UTF-16) used only to prove that a
// derived narrow path decodes back to the exact expected UTF-16 path, i.e.
// that CreateProcessA hands the child the identical path.
std::optional<std::wstring> decodeActiveCodePage(const std::string& narrow) {
  const int length = MultiByteToWideChar(
      CP_ACP, MB_ERR_INVALID_CHARS, narrow.data(),
      static_cast<int>(narrow.size()), nullptr, 0);
  if (length <= 0) {
    return std::nullopt;
  }
  std::wstring wide(static_cast<std::size_t>(length), L'\0');
  if (MultiByteToWideChar(CP_ACP, MB_ERR_INVALID_CHARS, narrow.data(),
                          static_cast<int>(narrow.size()), wide.data(),
                          length) != length) {
    return std::nullopt;
  }
  return wide;
}

bool derivesExactly(const std::wstring& executable, const std::string& expected) {
  const auto derived =
      lvk::tracker::deriveMediaPipeHelperNativeFnvLibraryPath(executable);
  return derived.has_value() && *derived == expected;
}

// When derivation succeeds, its narrow result must round-trip to exactly the
// expected UTF-16 library path.
bool derivedRoundTripsOrFailsClosed(const std::wstring& executable,
                                    const std::wstring& expectedLibrary,
                                    bool& derivedOut) {
  const auto derived =
      lvk::tracker::deriveMediaPipeHelperNativeFnvLibraryPath(executable);
  derivedOut = derived.has_value();
  if (!derived.has_value()) {
    return true;
  }
  const auto decoded = decodeActiveCodePage(*derived);
  return decoded.has_value() && *decoded == expectedLibrary;
}

bool checkNativeFnvLibraryDerivation() {
  bool ok = true;
  ok = ok && derivesExactly(L"C:\\lvk build\\Release\\lvk-tracker-core.exe",
                            "C:\\lvk build\\Release\\lvk-fnv1a32.dll");
  ok = ok && derivesExactly(L"C:\\lvk-tracker-core.exe", "C:\\lvk-fnv1a32.dll");
  ok = ok && derivesExactly(L"d:\\a\\b c\\d\\any-name.exe",
                            "d:\\a\\b c\\d\\lvk-fnv1a32.dll");

  const std::wstring rejected[] = {
      L"",
      L"lvk-tracker-core.exe",
      L"C:lvk-tracker-core.exe",
      L"\\lvk build\\lvk-tracker-core.exe",
      L"\\\\server\\share\\lvk-tracker-core.exe",
      L"\\\\?\\C:\\lvk build\\lvk-tracker-core.exe",
      L"\\\\.\\C:\\lvk build\\lvk-tracker-core.exe",
      L"C:/lvk build/lvk-tracker-core.exe",
      L"C:\\lvk build/Release\\lvk-tracker-core.exe",
      L"C:\\lvk build\\",
      L"C:\\lvk\tbuild\\lvk-tracker-core.exe",
      L"C:\\lvk\nbuild\\lvk-tracker-core.exe",
  };
  for (const std::wstring& value : rejected) {
    ok = ok &&
         !lvk::tracker::deriveMediaPipeHelperNativeFnvLibraryPath(value)
              .has_value();
  }

  // Unicode: U+30BD (KATAKANA SO) encodes as 0x83 0x5C in CP932 -- its trail
  // byte equals '\\'. Splitting in the UTF-16 domain keeps it intact.
  bool sawKatakana = false;
  ok = ok && derivedRoundTripsOrFailsClosed(
                 L"C:\\lvk \u30BD build\\Release\\lvk-tracker-core.exe",
                 L"C:\\lvk \u30BD build\\Release\\lvk-fnv1a32.dll", sawKatakana);
  // U+00E9 has a CP932 best-fit mapping to 'e'; no best-fit is allowed.
  bool sawAcute = false;
  ok = ok && derivedRoundTripsOrFailsClosed(
                 L"C:\\caf\u00E9\\lvk-tracker-core.exe",
                 L"C:\\caf\u00E9\\lvk-fnv1a32.dll", sawAcute);
  // U+1F600 (surrogate pair) is representable only in a UTF-8 ANSI code
  // page.
  bool sawEmoji = false;
  ok = ok && derivedRoundTripsOrFailsClosed(
                 L"C:\\lvk \U0001F600\\lvk-tracker-core.exe",
                 L"C:\\lvk \U0001F600\\lvk-fnv1a32.dll", sawEmoji);
  // An unpaired surrogate is never representable.
  ok = ok && !lvk::tracker::deriveMediaPipeHelperNativeFnvLibraryPath(
                  std::wstring(L"C:\\lvk \xD800\\lvk-tracker-core.exe"))
                  .has_value();

  const UINT codePage = GetACP();
  if (codePage == CP_UTF8) {
    ok = ok && sawKatakana && sawAcute && sawEmoji;
  } else {
    ok = ok && !sawEmoji;
  }
  if (codePage == 932) {
    ok = ok && sawKatakana && !sawAcute;
    const auto derived = lvk::tracker::deriveMediaPipeHelperNativeFnvLibraryPath(
        L"C:\\\u30BD\\lvk-tracker-core.exe");
    ok = ok && derived.has_value() &&
         *derived == std::string("C:\\\x83\x5C\\lvk-fnv1a32.dll");
  }
  if (codePage == 1252) {
    ok = ok && sawAcute && !sawKatakana;
  }
  return ok;
}

#elif defined(__linux__)

bool derivesExactly(const std::string& executable, const std::string& expected) {
  const auto derived =
      lvk::tracker::deriveMediaPipeHelperNativeFnvLibraryPath(executable);
  return derived.has_value() && *derived == expected;
}

bool checkNativeFnvLibraryDerivation() {
  bool ok = true;
  ok = ok && derivesExactly("/opt/lvk build/lvk-tracker-core",
                            "/opt/lvk build/liblvk-fnv1a32.so");
  ok = ok && derivesExactly("/lvk-tracker-core", "/liblvk-fnv1a32.so");
  // Raw bytes pass through unchanged (UTF-8 U+30BD).
  ok = ok && derivesExactly("/opt/\xE3\x82\xBD/lvk-tracker-core",
                            "/opt/\xE3\x82\xBD/liblvk-fnv1a32.so");

  std::string tooLong = "/";
  tooLong.append(kMediaPipeHelperRoutePathMaxBytes, 'a');
  const std::string rejected[] = {
      "",
      "lvk-tracker-core",
      "relative/lvk-tracker-core",
      "/opt/lvk build/",
      "/opt/lvk build/lvk-tracker-core (deleted)",
      "/opt/lvk\tbuild/lvk-tracker-core",
      tooLong,
  };
  for (const std::string& value : rejected) {
    ok = ok &&
         !lvk::tracker::deriveMediaPipeHelperNativeFnvLibraryPath(value)
              .has_value();
  }
  return ok;
}

#else

bool checkNativeFnvLibraryDerivation() {
  return !lvk::tracker::resolveMediaPipeHelperNativeFnvLibraryPath()
              .has_value();
}

#endif

// The real OS query for this running smoke executable: must succeed on a
// supported platform, name the fixed filename, and satisfy the factory.
// (The bridge smoke separately proves the resolved path is the actually
// built library by loading it in a real helper child.)
bool checkNativeFnvLibraryResolution() {
#if LVK_MEDIAPIPE_HELPER_NATIVE_FNV_SUPPORTED
  const auto resolved =
      lvk::tracker::resolveMediaPipeHelperNativeFnvLibraryPath();
  if (!resolved.has_value()) {
    return false;
  }
  bool ok = true;
  ok = ok && resolved->size() > kLibrarySuffix.size();
  ok = ok && resolved->compare(resolved->size() - kLibrarySuffix.size(),
                               kLibrarySuffix.size(), kLibrarySuffix) == 0;
  auto result = createMediaPipeHelperRouteConfig(
      makeInput(kValidInterpreter, kValidScript, kValidModel, *resolved));
  ok = ok && result.has_value() && (result->exactArguments.size() == 6) &&
       (result->exactArguments[5] == *resolved);
  return ok;
#else
  return !lvk::tracker::resolveMediaPipeHelperNativeFnvLibraryPath()
              .has_value();
#endif
}

// --- v0.16.0 Phase E / E4c: Pose route factory (Phase C R4) -----------------
//
// Labels A01-A30 refer to the E4c deterministic acceptance matrix. Every case
// drives the real factory; A12's "never touches the filesystem" half and A30
// are enforced statically by tools/check-native-mediapipe-helper-route-config.mjs
// and tools/check-native-pose-envelope.mjs.

#ifdef _WIN32
const std::string kPoseScript =
    "D:\\lvk helpers\\pose_landmarker_helper_session.py";
const std::string kPoseModel = "E:\\lvk models\\pose landmarker.task";
const std::string kPoseLeaf = "\\pose.py";
#else
const std::string kPoseScript =
    "/lvk helpers/pose_landmarker_helper_session.py";
const std::string kPoseModel = "/lvk models/pose landmarker.task";
const std::string kPoseLeaf = "/pose.py";
#endif

enum class PoseSlot { Interpreter, Script, Model, Library };
constexpr PoseSlot kPoseSlots[] = {PoseSlot::Interpreter, PoseSlot::Script,
                                   PoseSlot::Model, PoseSlot::Library};
constexpr PoseSlot kPoseGenericSlots[] = {
    PoseSlot::Interpreter, PoseSlot::Script, PoseSlot::Model};

MediaPipeHelperRouteConfigInput poseInput() {
  return makeInput(kValidInterpreter, kPoseScript, kPoseModel, kValidLibrary);
}

MediaPipeHelperRouteConfigInput poseInputWith(
    PoseSlot slot, const std::string& value) {
  MediaPipeHelperRouteConfigInput input = poseInput();
  if (slot == PoseSlot::Interpreter) {
    input.pythonInterpreterPath = value;
  } else if (slot == PoseSlot::Script) {
    input.helperScriptPath = value;
  } else if (slot == PoseSlot::Model) {
    input.modelAssetPath = value;
  } else {
    input.nativeFnvLibraryPath = value;
  }
  return input;
}

// Where a slot's value must land, verbatim, in a successful configuration.
const std::string* poseSlotOutput(
    const HelperSessionConfig& config, PoseSlot slot) {
  if (slot == PoseSlot::Interpreter) {
    return &config.executablePath;
  }
  if (config.exactArguments.size() != 6) {
    return nullptr;
  }
  if (slot == PoseSlot::Script) {
    return &config.exactArguments[1];
  }
  if (slot == PoseSlot::Model) {
    return &config.exactArguments[3];
  }
  return &config.exactArguments[5];
}

bool poseRejects(PoseSlot slot, const std::string& value) {
  return !createMediaPipePoseHelperRouteConfig(poseInputWith(slot, value))
              .has_value();
}

bool poseKeepsVerbatim(PoseSlot slot, const std::string& value) {
  const auto result =
      createMediaPipePoseHelperRouteConfig(poseInputWith(slot, value));
  if (!result.has_value()) {
    return false;
  }
  const std::string* output = poseSlotOutput(*result, slot);
  return output != nullptr && *output == value;
}

// Appends a leaf that is valid for the slot, so a rejected value differs from
// an accepted one only in the directory form under test (the library slot
// keeps its exact platform filename).
std::string shapedFor(PoseSlot slot, const std::string& directory) {
  return directory + (slot == PoseSlot::Library ? kLibrarySuffix : kPoseLeaf);
}

bool poseRejectsShapedEverywhere(const std::string& directory) {
  bool ok = true;
  for (PoseSlot slot : kPoseSlots) {
    ok = ok && poseRejects(slot, shapedFor(slot, directory));
  }
  return ok;
}

// A01-A09.
bool checkPoseConfiguration() {
  const auto result = createMediaPipePoseHelperRouteConfig(poseInput());
  if (!result.has_value()) {
    return false;  // A01
  }
  const HelperSessionConfig& config = *result;
  const std::vector<std::string> expectedArguments = {
      "-B", kPoseScript, "--model-asset-path", kPoseModel,
      "--native-fnv-library-path", kValidLibrary};
  bool ok = true;
  ok = ok && config.executablePath == kValidInterpreter;  // A01
  ok = ok && config.expectedReadySource ==
                 std::string(kMediaPipePoseLandmarkerReadySource);  // A02
  ok = ok && config.resultKind == HelperResultKind::Pose;  // A03
  ok = ok && config.transportLane == CleanupLane::UpperBody;  // A04
  ok = ok && config.enableFrameTransport;  // A05
  ok = ok &&
       config.invocationMode == HelperInvocationMode::ExactArguments;  // A06
  ok = ok && config.exactArguments == expectedArguments;  // A06
  ok = ok && config.extraArgs.empty();  // A07
  ok = ok && config.readyTimeoutMs == kMediaPipeHelperRouteReadyTimeoutMs &&
       config.readyTimeoutMs == 10000;  // A08
  ok = ok &&
       config.stderrPolicy == HelperStderrPolicy::BoundedOpaqueDiscard;  // A09
  return ok;
}

// A10: every setting the factory does not own stays at the baseline default.
// R4 parity: for the same input the Pose and Face factories agree on every
// field except the three Pose-owned ones (ready identity, result kind, lane).
bool checkPoseOtherSettingsAndR4Parity() {
  const auto pose = createMediaPipePoseHelperRouteConfig(poseInput());
  const auto face = createMediaPipeHelperRouteConfig(poseInput());
  if (!pose.has_value() || !face.has_value()) {
    return false;
  }
  HelperSessionConfig defaults;
  bool ok = true;
  ok = ok && pose->resultTimeoutMs == defaults.resultTimeoutMs;
  ok = ok && pose->stopTimeoutMs == defaults.stopTimeoutMs;
  ok = ok && pose->frameTimeoutMs == defaults.frameTimeoutMs;
  ok = ok && pose->frameCancelTimeoutMs == defaults.frameCancelTimeoutMs;
  ok = ok && pose->launchTimeoutMs == defaults.launchTimeoutMs;

  ok = ok && pose->executablePath == face->executablePath;
  ok = ok && pose->extraArgs == face->extraArgs;
  ok = ok && pose->invocationMode == face->invocationMode;
  ok = ok && pose->exactArguments == face->exactArguments;
  ok = ok && pose->stderrPolicy == face->stderrPolicy;
  ok = ok && pose->readyTimeoutMs == face->readyTimeoutMs;
  ok = ok && pose->resultTimeoutMs == face->resultTimeoutMs;
  ok = ok && pose->stopTimeoutMs == face->stopTimeoutMs;
  ok = ok && pose->enableFrameTransport == face->enableFrameTransport;
  ok = ok && pose->frameTimeoutMs == face->frameTimeoutMs;
  ok = ok && pose->frameCancelTimeoutMs == face->frameCancelTimeoutMs;
  ok = ok && pose->launchTimeoutMs == face->launchTimeoutMs;
  ok = ok && pose->expectedReadySource != face->expectedReadySource;
  ok = ok && pose->resultKind != face->resultKind;
  ok = ok && pose->transportLane != face->transportLane;
  return ok;
}

// A11: bytes are preserved exactly, including spaces, both Windows
// separators, dot segments (never normalized), and non-ASCII bytes. On
// Windows "\x83\x5C" is CP932 U+30BD, whose trail byte equals '\'.
bool checkPosePathsVerbatim() {
#ifdef _WIN32
  const std::string generic[] = {
      "C:\\lvk test\\python.exe",
      "C:/lvk test/python.exe",
      "C:\\lvk test/sub dir\\python.exe",
      "C:\\lvk test\\.\\sub\\..\\python.exe",
      "c:\\lvk \x83\x5C test\\python.exe",
      "C:\\\\lvk test\\python.exe",
  };
  const std::string library[] = {
      "F:\\lvk build\\Release\\lvk-fnv1a32.dll",
      "f:\\lvk build\\.\\sub\\..\\lvk-fnv1a32.dll",
      "C:\\lvk \x83\x5C build\\lvk-fnv1a32.dll",
  };
#else
  const std::string generic[] = {
      "/lvk test/python3",
      "/lvk test/./sub/../python3",
      "/opt/\xE3\x82\xBD/python3",
      "/lvk test\\sub/python3",
  };
  const std::string library[] = {
      "/lvk build/liblvk-fnv1a32.so",
      "/lvk build/./sub/../liblvk-fnv1a32.so",
      "/opt/\xE3\x82\xBD/liblvk-fnv1a32.so",
  };
#endif
  bool ok = true;
  for (PoseSlot slot : kPoseGenericSlots) {
    for (const std::string& value : generic) {
      ok = ok && poseKeepsVerbatim(slot, value);
    }
  }
  for (const std::string& value : library) {
    ok = ok && poseKeepsVerbatim(PoseSlot::Library, value);
  }
  return ok;
}

// A12: lexically valid paths that cannot exist are still accepted (the
// factory never asks the filesystem).
bool checkPoseAcceptsNonexistentPaths() {
#ifdef _WIN32
  const std::string root = "Z:\\lvk-e4c-nonexistent-7b1d";
#else
  const std::string root = "/lvk-e4c-nonexistent-7b1d";
#endif
  const auto result = createMediaPipePoseHelperRouteConfig(
      makeInput(root + kPoseLeaf, root + kPoseLeaf, root + kPoseLeaf,
                root + kLibrarySuffix));
  return result.has_value() && result->executablePath == root + kPoseLeaf &&
         result->exactArguments.size() == 6 &&
         result->exactArguments[5] == root + kLibrarySuffix;
}

// A13-A15, applied to every path independently.
bool checkPoseEmptyRelativeControl() {
#ifdef _WIN32
  const std::string relativeDirectories[] = {
      "relative\\dir", "relative/dir", ".", "..", "~", "lvk test"};
  const std::string validDirectory = "C:\\lvk dir";
#else
  const std::string relativeDirectories[] = {
      "relative/dir", ".", "..", "~", "lvk test"};
  const std::string validDirectory = "/lvk dir";
#endif
  constexpr char kControlBytes[] = {0x00, 0x01, 0x09, 0x0A, 0x0D, 0x1F, 0x7F};
  bool ok = true;
  for (PoseSlot slot : kPoseSlots) {
    ok = ok && poseRejects(slot, "");  // A13
    // A bare leaf with no directory at all.
    ok = ok && poseRejects(slot, shapedFor(slot, "").substr(1));  // A14
    for (const std::string& directory : relativeDirectories) {
      ok = ok && poseRejects(slot, shapedFor(slot, directory));  // A14
    }
    // Control-free baseline must be accepted, so each rejection below is
    // caused by the embedded byte alone.
    ok = ok && poseKeepsVerbatim(slot, shapedFor(slot, validDirectory));
    for (char byte : kControlBytes) {
      ok = ok && poseRejects(
                     slot, shapedFor(slot, withEmbeddedByte(validDirectory,
                                                            byte)));  // A15
    }
  }
  return ok;
}

// A16-A17, applied to every path independently.
bool checkPoseLengthBound() {
  bool ok = true;
  for (PoseSlot slot : kPoseSlots) {
    const bool library = slot == PoseSlot::Library;
    const std::string exact =
        library ? makeLibraryPathOfSize(kMediaPipeHelperRoutePathMaxBytes)
                : makeAbsoluteStringOfSize(kMediaPipeHelperRoutePathMaxBytes);
    const std::string tooBig =
        library
            ? makeLibraryPathOfSize(kMediaPipeHelperRoutePathMaxBytes + 1)
            : makeAbsoluteStringOfSize(kMediaPipeHelperRoutePathMaxBytes + 1);
    ok = ok && exact.size() == 4096 && tooBig.size() == 4097;
    ok = ok && poseKeepsVerbatim(slot, exact);  // A16
    ok = ok && poseRejects(slot, tooBig);  // A17
  }
  return ok;
}

// A18-A21, applied to every path independently.
bool checkPoseNonLocalForms() {
  bool ok = true;
#ifdef _WIN32
  // A18: UNC and double-leading-separator forms, every separator mix.
  for (const char* directory :
       {"\\\\server\\share", "//server/share", "\\\\server/share",
        "/\\server\\share", "\\/server/share"}) {
    ok = ok && poseRejectsShapedEverywhere(directory);
  }
  // A19: drive-relative ("C:" without a separator) and root-relative forms.
  for (const char* directory :
       {"C:lvk dir", "C:.", "C:..", "", "\\lvk dir", "/lvk dir"}) {
    ok = ok && poseRejectsShapedEverywhere(directory);
  }
  // A20: Win32 device and NT namespace prefixes.
  for (const char* directory :
       {"\\\\?\\C:", "\\\\.\\C:", "\\??\\C:", "//?/C:", "//./C:",
        "\\\\?\\UNC\\server\\share", "\\\\.\\pipe",
        "\\\\?\\GLOBALROOT\\Device\\HarddiskVolume1"}) {
    ok = ok && poseRejectsShapedEverywhere(directory);
  }
#else
  // A18: a leading "//" (implementation-defined; a network share on some
  // systems) and any longer run.
  for (const char* directory : {"//server/share", "//lvk dir", "///lvk dir"}) {
    ok = ok && poseRejectsShapedEverywhere(directory);
  }
  // A20: Windows device and NT forms are never local-absolute on Linux.
  for (const char* directory :
       {"\\\\?\\C:", "\\\\.\\C:", "\\??\\C:", "//?/C:", "//./C:"}) {
    ok = ok && poseRejectsShapedEverywhere(directory);
  }
#endif
  // A21: only an ASCII letter is a drive. 0x40/0x5B/0x60/0x7B bracket the
  // letter ranges; "\xC3\x81" is a UTF-8 letter that is not ASCII.
  for (const char* directory :
       {"1:", "@:", "[:", "`:", "{:", ":", "CC:", "\xC3\x81:"}) {
    ok = ok && poseRejectsShapedEverywhere(directory);
  }
  return ok;
}

// A22-A23: the library keeps the stricter native-loader rule.
bool checkPoseNativeLibraryRule() {
#ifdef _WIN32
  const std::string wrongName[] = {
      "F:\\lvk build\\Release\\other.dll",
      "F:\\lvk build\\Release\\xlvk-fnv1a32.dll",
      "F:\\lvk build\\Release\\lvk-fnv1a32.dll.bak",
      "F:\\lvk build\\Release\\LVK-FNV1A32.DLL",
      "F:\\lvk build\\Release\\liblvk-fnv1a32.so",
      "F:\\lvk build\\Release\\lvk-fnv1a32.dll\\",
      "F:\\lvk build\\Release\\",
  };
  // Lexically local-absolute for the generic paths, but the native loader
  // accepts only backslash separators.
  const std::string wrongSeparator[] = {
      "F:/lvk build/Release/lvk-fnv1a32.dll",
      "F:\\lvk build/Release\\lvk-fnv1a32.dll",
      "F:\\lvk build\\Release/lvk-fnv1a32.dll",
      "F:/lvk-fnv1a32.dll",
  };
#else
  const std::string wrongName[] = {
      "/lvk build/other.so",
      "/lvk build/xliblvk-fnv1a32.so",
      "/lvk build/liblvk-fnv1a32.so.1",
      "/lvk build/lvk-fnv1a32.dll",
      "/lvk build/LIBLVK-FNV1A32.SO",
      "/lvk build/liblvk-fnv1a32.so/",
      "/lvk build/",
  };
  // '\' is an ordinary filename byte on Linux, so this names a different
  // file, never liblvk-fnv1a32.so.
  const std::string wrongSeparator[] = {
      "/lvk build\\liblvk-fnv1a32.so",
  };
#endif
  bool ok = true;
  for (const std::string& value : wrongName) {
    ok = ok && poseRejects(PoseSlot::Library, value);  // A22
  }
  for (const std::string& value : wrongSeparator) {
    ok = ok && poseRejects(PoseSlot::Library, value);  // A23
  }
#ifdef _WIN32
  // The forward-slash form itself is a valid generic Pose path: only the
  // native rule rejects it above.
  ok = ok && poseKeepsVerbatim(PoseSlot::Model, wrongSeparator[0]);
#endif
  return ok;
}

// A24: an unsupported platform fails closed. Executed only where
// LVK_MEDIAPIPE_HELPER_NATIVE_FNV_SUPPORTED is 0; elsewhere this is
// source-qualified.
bool checkPoseUnsupportedPlatform() {
#if LVK_MEDIAPIPE_HELPER_NATIVE_FNV_SUPPORTED
  return true;
#else
  return !createMediaPipePoseHelperRouteConfig(poseInput()).has_value();
#endif
}

// A25: agreement with the E4a-R1 Python rule (pose_landmarker_helper_session.py
// _are_valid_session_paths) on the generic paths, and the documented stricter
// native-route rules (any control byte, not just NUL/CR/LF; the 4096-byte
// bound) that reject forms E4a-R1 alone would accept.
struct LexicalCase {
  const char* value;
  bool e4aAccepts;
};

bool checkPoseAgreesWithE4aR1() {
#ifdef _WIN32
  const LexicalCase cases[] = {
      {"C:\\x", true},          {"C:/x", true},
      {"c:\\x", true},          {"z:/x", true},
      {"C:\\", true},           {"C:/", true},
      {"C://server/share", true}, {"C:\\\\x", true},
      {"C:", false},            {"C:x", false},
      {"\\x", false},           {"/x", false},
      {"\\\\server\\share\\x", false}, {"//server/share/x", false},
      {"\\\\?\\C:\\x", false},  {"\\\\.\\C:\\x", false},
      {"\\??\\C:\\x", false},   {"1:\\x", false},
      {"@:\\x", false},         {"[:\\x", false},
      {"`:\\x", false},         {"{:\\x", false},
      {"x", false},             {"", false},
  };
  const std::string stricter[] = {
      "C:\\a\tb", "C:\\a\x01" "b", "C:\\a\x1F" "b", "C:\\a\x7F" "b",
      makeAbsoluteStringOfSize(kMediaPipeHelperRoutePathMaxBytes + 1),
  };
#else
  const LexicalCase cases[] = {
      {"/x", true},     {"/", true},       {"/a b/c", true},
      {"/C:/x", true},  {"//x", false},    {"///x", false},
      {"x", false},     {"./x", false},    {"", false},
      {"~/x", false},   {"C:\\x", false},  {"\\\\server\\share\\x", false},
  };
  const std::string stricter[] = {
      "/a\tb", "/a\x01" "b", "/a\x1F" "b", "/a\x7F" "b",
      makeAbsoluteStringOfSize(kMediaPipeHelperRoutePathMaxBytes + 1),
  };
#endif
  bool ok = true;
  for (PoseSlot slot : kPoseGenericSlots) {
    for (const LexicalCase& entry : cases) {
      const std::string value = entry.value;
      ok = ok && (poseRejects(slot, value) == !entry.e4aAccepts);
      if (entry.e4aAccepts) {
        ok = ok && poseKeepsVerbatim(slot, value);
      }
    }
    for (const std::string& value : stricter) {
      ok = ok && poseRejects(slot, value);
    }
  }
  return ok;
}

// A26: the Face factory output, field for field, at the merged baseline
// values (an independent baseline-binary differential is run separately).
bool checkFaceFactoryFieldForField() {
  const auto result = createMediaPipeHelperRouteConfig(
      makeInput(kValidInterpreter, kValidScript, kValidModel));
  if (!result.has_value()) {
    return false;
  }
  const HelperSessionConfig& config = *result;
  const std::vector<std::string> expectedArguments = {
      "-B", kValidScript, "--model-asset-path", kValidModel,
      "--native-fnv-library-path", kValidLibrary};
  bool ok = true;
  ok = ok && config.executablePath == kValidInterpreter;
  ok = ok && config.extraArgs.empty();
  ok = ok && config.invocationMode == HelperInvocationMode::ExactArguments;
  ok = ok && config.exactArguments == expectedArguments;
  ok = ok && config.expectedReadySource ==
                 std::string(kMediaPipeFaceLandmarkerReadySource);
  ok = ok && config.stderrPolicy == HelperStderrPolicy::BoundedOpaqueDiscard;
  ok = ok && config.readyTimeoutMs == 10000;
  ok = ok && config.resultTimeoutMs == 2000;
  ok = ok && config.stopTimeoutMs == 1000;
  ok = ok && config.enableFrameTransport;
  ok = ok && config.frameTimeoutMs == 2000;
  ok = ok && config.frameCancelTimeoutMs == 2000;
  ok = ok && config.launchTimeoutMs == 2000;
  ok = ok && config.transportLane == CleanupLane::Face;
  ok = ok && config.resultKind == HelperResultKind::FaceV1;
  return ok;
}

// A27: every generic HelperSessionConfig default, pinned to its literal value.
bool checkGenericSessionDefaultsLiteral() {
  HelperSessionConfig defaults;
  bool ok = true;
  ok = ok && defaults.executablePath.empty();
  ok = ok && defaults.extraArgs.empty();
  ok = ok &&
       defaults.invocationMode == HelperInvocationMode::SyntheticSession;
  ok = ok && defaults.exactArguments.empty();
  ok = ok && defaults.expectedReadySource ==
                 std::string(kSyntheticHelperReadySource);
  ok = ok && defaults.stderrPolicy ==
                 HelperStderrPolicy::StrictPrefixedDiagnostics;
  ok = ok && defaults.readyTimeoutMs == 2000;
  ok = ok && defaults.resultTimeoutMs == 2000;
  ok = ok && defaults.stopTimeoutMs == 1000;
  ok = ok && !defaults.enableFrameTransport;
  ok = ok && defaults.frameTimeoutMs == 2000;
  ok = ok && defaults.frameCancelTimeoutMs == 2000;
  ok = ok && defaults.launchTimeoutMs == 2000;
  ok = ok && defaults.transportLane == CleanupLane::Face;
  ok = ok && defaults.resultKind == HelperResultKind::FaceV1;
  return ok;
}

// A28: the Face path acceptance set is unchanged. These forms are accepted by
// the Face route (std::filesystem::is_absolute) at the merged baseline and
// rejected only by the Pose route's E4a-R1 rule.
bool checkFacePathSetUnchanged() {
#ifdef _WIN32
  const std::string faceOnly[] = {
      "\\\\server\\share\\x.py", "//server/share/x.py",
      "\\\\?\\C:\\x.py", "\\\\.\\C:\\x.py", "\\??\\C:\\x.py",
  };
#else
  const std::string faceOnly[] = {"//server/share/x.py", "//x.py"};
#endif
  bool ok = true;
  for (const std::string& value : faceOnly) {
    const auto face = createMediaPipeHelperRouteConfig(
        makeInput(kValidInterpreter, value, kValidModel));
    ok = ok && face.has_value() && face->exactArguments.size() == 6 &&
         face->exactArguments[1] == value;
    ok = ok && poseRejects(PoseSlot::Script, value);
  }
#ifdef __linux__
  // The Face library rule accepts a leading "//"; the Pose route does not.
  const std::string faceOnlyLibrary = "//lvk build/liblvk-fnv1a32.so";
  ok = ok && createMediaPipeHelperRouteConfig(
                 makeInput(kValidInterpreter, kValidScript, kValidModel,
                           faceOnlyLibrary))
                 .has_value();
  ok = ok && poseRejects(PoseSlot::Library, faceOnlyLibrary);
#endif
  return ok;
}

// A29: the Native Core-derived library path, unchanged, is accepted verbatim
// by the Pose route (the derivation and resolution checks above are
// unchanged).
bool checkPoseAcceptsResolvedLibrary() {
#if LVK_MEDIAPIPE_HELPER_NATIVE_FNV_SUPPORTED
  const auto resolved =
      lvk::tracker::resolveMediaPipeHelperNativeFnvLibraryPath();
  return resolved.has_value() &&
         poseKeepsVerbatim(PoseSlot::Library, *resolved);
#else
  return !lvk::tracker::resolveMediaPipeHelperNativeFnvLibraryPath()
              .has_value();
#endif
}

}  // namespace

int main() {
#ifdef _WIN32
  // Ensures the fixed success/failure lines below stay exactly one literal
  // '\n' byte instead of being translated to CRLF by a text-mode stdout.
  _setmode(_fileno(stdout), _O_BINARY);
  _setmode(_fileno(stderr), _O_BINARY);
#endif

  bool ok = true;
  ok = checkValidConfiguration() && ok;
  ok = checkDefaultStderrPolicyStrict() && ok;
  ok = checkDefaultPreservation() && ok;
  ok = checkGenericReadyTimeoutDefault() && ok;
  ok = checkReadyTimeoutOverride() && ok;
  ok = checkMissingValues() && ok;
  ok = checkRelativeValues() && ok;
  ok = checkControlBytes() && ok;
  ok = checkExactBound() && ok;
  ok = checkBoundPlusOne() && ok;
  ok = checkNoNormalization() && ok;
  ok = checkNoSyntheticArgv() && ok;
  ok = checkNativeFnvLibraryMissingRelativeControl() && ok;
  ok = checkNativeFnvLibraryBound() && ok;
  ok = checkNativeFnvLibraryShape() && ok;
  ok = checkNativeFnvLibraryDerivation() && ok;
  ok = checkNativeFnvLibraryResolution() && ok;
  // v0.16.0 Phase E / E4c (Phase C R4).
  ok = checkPoseConfiguration() && ok;
  ok = checkPoseOtherSettingsAndR4Parity() && ok;
  ok = checkPosePathsVerbatim() && ok;
  ok = checkPoseAcceptsNonexistentPaths() && ok;
  ok = checkPoseEmptyRelativeControl() && ok;
  ok = checkPoseLengthBound() && ok;
  ok = checkPoseNonLocalForms() && ok;
  ok = checkPoseNativeLibraryRule() && ok;
  ok = checkPoseUnsupportedPlatform() && ok;
  ok = checkPoseAgreesWithE4aR1() && ok;
  ok = checkFaceFactoryFieldForField() && ok;
  ok = checkGenericSessionDefaultsLiteral() && ok;
  ok = checkFacePathSetUnchanged() && ok;
  ok = checkPoseAcceptsResolvedLibrary() && ok;

  if (ok) {
    std::fputs("mediapipe-helper-route-config smoke OK\n", stdout);
    return 0;
  }

  std::fputs("mediapipe-helper-route-config smoke failed.\n", stderr);
  return 1;
}
