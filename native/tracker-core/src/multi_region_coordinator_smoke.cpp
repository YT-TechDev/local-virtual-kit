// v0.16.0 Phase E / E6-D (dormant, AL-0): multi-region coordinator and
// containment-integrity qualification.
//
// Usage:
//   lvk-multi-region-coordinator-smoke <synthetic-helper> --case <name>
//
// Every case runs in its own process (the E0d decision and the integrity
// latch P are process-wide and final); tools/check-multi-region-coordinator.mjs
// runs each one under a finite watchdog and checks the event stream.
//
// Evidence classes:
//   component   EE admission, the activation boundary (no launch at all)
//   session     real contained HelperProcessSession launches of the synthetic
//               helper with the existing launch fault seams (classification)
//   integrated  runMultiRegionCoordinator() with a real contained Face
//               session (synthetic helper), the real E5 Pose worker (this
//               executable self-execs as a synthetic Pose child), synthetic
//               E1 frames, the real write-admission path, and the injected
//               coordinator clock. No camera, OpenCV, model, or network.
//
// Output (stdout, unbuffered, written before any fast exit):
//   [mr-event] <point> <frameIndex>
//   [mr-v2] <label> <frame>   (E7a v2 cases only: one MotionFrame v2 line,
//                             parsed by tools/check-native-motion-frame-v2.mjs)
//   [mr-coordinator] case=<name> ok checks=<n> <key>=<value> ...
// Failed assertions: "[mr-coordinator-smoke] FAILED: <label>" on stderr.
// Exit 0 (pass), 1 (failed assertion, or the coordinator's own exit 1 where
// the case expects it; the checker distinguishes them by the event stream),
// 3 (not applicable on this host). No path, pid, handle, frame byte, or
// helper output is printed.

#include "captured_frame.h"
#include "containment_integrity.h"
#include "containment_setup.h"
#include "helper_frame_packet.h"
#include "helper_process_cleanup_registry.h"
#include "helper_process_session.h"
#include "mediapipe_helper_route_config.h"
#include "motion_frame_writer.h"
#include "multi_region_coordinator.h"
#include "pose_lane_worker.h"
#include "pose_runtime_diagnostics.h"
#include "region_fusion.h"
#include "windows_multi_region_prerequisite.h"

#include <atomic>
#include <cerrno>
#include <chrono>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <functional>
#include <iostream>
#include <limits>
#include <memory>
#include <mutex>
#include <optional>
#include <sstream>
#include <string>
#include <thread>
#include <vector>

#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#else
#include <fcntl.h>
#include <unistd.h>
#endif

namespace {

using namespace lvk::tracker;
namespace seam = lvk::tracker::multi_region_test_seam;
namespace integrity_seam = lvk::tracker::containment_integrity_test_seam;
using Clock = std::chrono::steady_clock;
using std::chrono::milliseconds;

constexpr const char* kFailPrefix = "[mr-coordinator-smoke] FAILED: ";
constexpr int kExitNotApplicable = 3;
constexpr int kWaitMs = 20000;

// ---------------------------------------------------------------------------
// Unbuffered event output (survives _exit / TerminateProcess).

void rawOut(const std::string& text) {
#ifdef _WIN32
  HANDLE out = GetStdHandle(STD_OUTPUT_HANDLE);
  DWORD written = 0;
  WriteFile(out, text.data(), static_cast<DWORD>(text.size()), &written,
            nullptr);
#else
  std::size_t offset = 0;
  while (offset < text.size()) {
    const ssize_t n = write(STDOUT_FILENO, text.data() + offset,
                            text.size() - offset);
    if (n > 0) {
      offset += static_cast<std::size_t>(n);
    } else if (n < 0 && errno == EINTR) {
      continue;
    } else {
      break;
    }
  }
#endif
}

std::mutex gExpectMutex;
long long gChecks = 0;
long long gFailures = 0;

void expect(bool condition, const std::string& label) {
  std::lock_guard<std::mutex> lock(gExpectMutex);
  ++gChecks;
  if (!condition) {
    ++gFailures;
    std::cerr << kFailPrefix << label << "\n";
    std::cerr.flush();
  }
}

// Fast exit skips both; the checker asserts their presence or absence.
struct StaticTeardownWitness {
  ~StaticTeardownWitness() { rawOut("[mr-event] StaticDestructor -1\n"); }
};
StaticTeardownWitness gStaticTeardownWitness;

void atexitWitness() { rawOut("[mr-event] AtExit -1\n"); }

const char* pointName(seam::Point point) {
  switch (point) {
    case seam::Point::FaceStartReturned: return "FaceStartReturned";
    case seam::Point::PoseStarted: return "PoseStarted";
    case seam::Point::CameraStarted: return "CameraStarted";
    case seam::Point::IterationBoundary: return "IterationBoundary";
    case seam::Point::FaceTrackReturned: return "FaceTrackReturned";
    case seam::Point::PoseOffered: return "PoseOffered";
    case seam::Point::WriteBeforeP1: return "WriteBeforeP1";
    case seam::Point::WriteAfterP1: return "WriteAfterP1";
    case seam::Point::WriteAfterSnapshot: return "WriteAfterSnapshot";
    case seam::Point::WriteAfterSerialize: return "WriteAfterSerialize";
    case seam::Point::WriteAfterP2: return "WriteAfterP2";
    case seam::Point::WriteAfterFlush: return "WriteAfterFlush";
    case seam::Point::ShutdownT0: return "ShutdownT0";
    case seam::Point::C0Done: return "C0Done";
    case seam::Point::C1: return "C1";
    case seam::Point::CameraStopReturned: return "CameraStopReturned";
    case seam::Point::C2: return "C2";
    case seam::Point::FaceStopReturned: return "FaceStopReturned";
    case seam::Point::C3: return "C3";
    case seam::Point::C3Joined: return "C3Joined";
    case seam::Point::C3NotJoined: return "C3NotJoined";
    case seam::Point::HoldEnter: return "HoldEnter";
    case seam::Point::HoldSlice: return "HoldSlice";
    case seam::Point::HoldExit: return "HoldExit";
    case seam::Point::FastExit: return "FastExit";
    case seam::Point::NormalReturn: return "NormalReturn";
    case seam::Point::EndObserved: return "EndObserved";
    case seam::Point::FaceDirectCleanupReturned:
      return "FaceDirectCleanupReturned";
    case seam::Point::FaceStartException:
      return "FaceStartException";
  }
  return "Unknown";
}

// ---------------------------------------------------------------------------
// Frames (thread-safe live accounting, as in the E5 smoke).

std::atomic<long long> gFramesLive{0};
std::atomic<long long> gFramesPeak{0};

struct FrameHolder {
  FrameRef inner;
  ~FrameHolder() { gFramesLive.fetch_sub(1); }
};

// #676: advances the Pose lane's clock and the capture times it is compared
// with, so that a case need not wait out a recovery delay.
std::atomic<std::int64_t> gLaneOffsetNs{0};

constexpr std::uint32_t kFrameWidth = 8;
constexpr std::uint32_t kFrameHeight = 6;

FrameRef makeFrame(std::uint64_t sequence, long long legacyTimestampMs) {
  std::vector<std::uint8_t> pixels(
      static_cast<std::size_t>(kFrameWidth) * kFrameHeight * 3u);
  for (std::size_t i = 0; i < pixels.size(); ++i) {
    pixels[i] = static_cast<std::uint8_t>((i + sequence) & 0xFF);
  }
  CaptureIdentity identity;
  identity.captureSeq = sequence;
  identity.captureReadDoneNs =
      steadyClockNanoseconds(Clock::now()) + gLaneOffsetNs.load();
  identity.legacyTimestampMs = legacyTimestampMs;
  Bgr24SourceRows rows;
  rows.data = pixels.data();
  rows.width = kFrameWidth;
  rows.height = kFrameHeight;
  rows.rowStrideBytes = static_cast<std::size_t>(kFrameWidth) * 3u;
  CapturedFrameResult created = createCapturedFrame(identity, rows);
  if (created.status != CapturedFrameStatus::Ok || !created.frame) {
    expect(false, "fixture: a synthetic captured frame is created");
    return nullptr;
  }
  auto holder = std::make_shared<FrameHolder>();
  holder->inner = std::move(created.frame);
  const long long live = gFramesLive.fetch_add(1) + 1;
  long long peak = gFramesPeak.load();
  while (live > peak && !gFramesPeak.compare_exchange_weak(peak, live)) {
  }
  const CapturedFrame* frame = holder->inner.get();
  return FrameRef(holder, frame);
}

// ---------------------------------------------------------------------------
// Self-exec synthetic Pose child (the E5 smoke's contract).

#ifdef _WIN32
#define LVK_E6_MARKER_ROOT "C:\\lvk-e6-synthetic\\"
#else
#define LVK_E6_MARKER_ROOT "/lvk-e6-synthetic/"
#endif
constexpr const char* kScriptNormal = LVK_E6_MARKER_ROOT "e6-normal.py";
constexpr const char* kScriptSlow = LVK_E6_MARKER_ROOT "e6-slow.py";
constexpr const char* kScriptExitBeforeReady =
    LVK_E6_MARKER_ROOT "e6-exit-before-ready.py";
constexpr const char* kScriptIgnoreStop = LVK_E6_MARKER_ROOT "e6-ignore-stop.py";
// E6-D-R1: an exec'd Pose child that never emits READY (bounded linger).
constexpr const char* kScriptHangBeforeReady =
    LVK_E6_MARKER_ROOT "e6-hang-before-ready.py";
// #676: answers two requests and never the third, unless kHealthyVariable is
// set when it is launched.
constexpr const char* kScriptTimeoutThird =
    LVK_E6_MARKER_ROOT "e6-timeout-third.py";
constexpr const char* kHealthyVariable = "LVK_E6_HEALTHY";
constexpr const char* kModelMarker = LVK_E6_MARKER_ROOT "pose.task";
constexpr int kSlowResultMs = 500;
constexpr int kIgnoreStopMaxLingerMs = 60000;

void makeNextPoseChildrenHealthy() {
#ifdef _WIN32
  SetEnvironmentVariableA(kHealthyVariable, "1");
#else
  setenv(kHealthyVariable, "1", 1);
#endif
}

bool healthyPoseChild() {
#ifdef _WIN32
  return GetEnvironmentVariableA(kHealthyVariable, nullptr, 0) != 0;
#else
  return std::getenv(kHealthyVariable) != nullptr;
#endif
}

#ifdef _WIN32
using FrameHandle = HANDLE;
const FrameHandle kInvalidFrameHandle = nullptr;
FrameHandle resolveFrameHandle() {
  char* value = nullptr;
  std::size_t valueLength = 0;
  if (_dupenv_s(&value, &valueLength, "LVK_FRAME_PIPE_HANDLE") != 0 ||
      value == nullptr) {
    free(value);
    return kInvalidFrameHandle;
  }
  char* end = nullptr;
  const long long raw = std::strtoll(value, &end, 10);
  const bool valid = end != value && *end == '\0';
  free(value);
  return valid ? reinterpret_cast<HANDLE>(static_cast<std::intptr_t>(raw))
               : kInvalidFrameHandle;
}
bool readExactFrameBytes(FrameHandle handle, std::uint8_t* buffer,
                         std::size_t length) {
  std::size_t total = 0;
  while (total < length) {
    DWORD chunk = 0;
    if (!ReadFile(handle, buffer + total, static_cast<DWORD>(length - total),
                  &chunk, nullptr) ||
        chunk == 0) {
      return false;
    }
    total += chunk;
  }
  return true;
}
#else
using FrameHandle = int;
const FrameHandle kInvalidFrameHandle = -1;
FrameHandle resolveFrameHandle() { return 3; }
bool readExactFrameBytes(FrameHandle handle, std::uint8_t* buffer,
                         std::size_t length) {
  std::size_t total = 0;
  while (total < length) {
    const ssize_t chunk = read(handle, buffer + total, length - total);
    if (chunk > 0) {
      total += static_cast<std::size_t>(chunk);
    } else if (chunk < 0 && errno == EINTR) {
      continue;
    } else {
      return false;
    }
  }
  return true;
}
#endif

bool extractField(const std::string& line, const std::string& key,
                  long long& out) {
  const std::string token = "\"" + key + "\":";
  const std::size_t at = line.find(token);
  if (at == std::string::npos) return false;
  char* end = nullptr;
  const char* begin = line.c_str() + at + token.size();
  out = std::strtoll(begin, &end, 10);
  return end != begin;
}

void childLine(const std::string& line) {
  std::cout << line << "\n";
  std::cout.flush();
}

bool endsWith(const std::string& value, const std::string& suffix) {
  return value.size() >= suffix.size() &&
         value.compare(value.size() - suffix.size(), suffix.size(), suffix) ==
             0;
}

int runPoseChild(char** argv) {
  if (std::string(argv[3]) != "--model-asset-path" ||
      std::string(argv[4]) != kModelMarker ||
      std::string(argv[5]) != "--native-fnv-library-path" ||
      !endsWith(argv[6], kMediaPipeHelperNativeFnvLibraryFileName)) {
    return 2;
  }
  const std::string script = argv[2];
  if (script == kScriptExitBeforeReady) return 1;
  if (script == kScriptHangBeforeReady) {
    std::this_thread::sleep_for(milliseconds(kIgnoreStopMaxLingerMs));
    return 0;
  }
  const bool slow = script == kScriptSlow;
  const bool ignoreStop = script == kScriptIgnoreStop;
  const bool timeoutThird =
      script == kScriptTimeoutThird && !healthyPoseChild();
  if (!slow && !ignoreStop && script != kScriptTimeoutThird &&
      script != kScriptNormal) {
    return 2;
  }
  const FrameHandle frameHandle = resolveFrameHandle();
  if (frameHandle == kInvalidFrameHandle) return 1;
  childLine(std::string("{\"type\":\"ready\",\"schemaVersion\":1,\"source\":\"") +
            kMediaPipePoseLandmarkerReadySource + "\"}");
  long long received = 0;
  std::string line;
  while (std::getline(std::cin, line)) {
    if (!line.empty() && line.back() == '\r') line.pop_back();
    if (line.empty()) continue;
    if (line.find("\"type\":\"stop\"") != std::string::npos) {
      if (ignoreStop) {
        while (std::getline(std::cin, line)) {
        }
        std::this_thread::sleep_for(milliseconds(kIgnoreStopMaxLingerMs));
        return 0;
      }
      childLine("{\"type\":\"stopping\",\"schemaVersion\":1,\"reason\":"
                "\"session-stop\"}");
      childLine("{\"type\":\"stopped\",\"schemaVersion\":1,\"reason\":"
                "\"session-stop\"}");
      return 0;
    }
    if (line.find("\"type\":\"request\"") == std::string::npos) continue;
    long long requestId = 0;
    long long ts = 0;
    if (!extractField(line, "requestId", requestId) ||
        !extractField(line, "frameTimestampMs", ts)) {
      return 1;
    }
    std::uint8_t headerBytes[kFramePacketHeaderBytes];
    if (!readExactFrameBytes(frameHandle, headerBytes, sizeof(headerBytes))) {
      return 1;
    }
    FramePacketHeader header;
    if (decodeFramePacketHeader(headerBytes, sizeof(headerBytes), header) !=
        FramePacketDecodeStatus::Ok) {
      return 1;
    }
    std::vector<std::uint8_t> payload(
        static_cast<std::size_t>(header.payloadBytes));
    if (!payload.empty() &&
        !readExactFrameBytes(frameHandle, payload.data(), payload.size())) {
      return 1;
    }
    ++received;
    if (timeoutThird && received == 3) continue;
    if (slow) std::this_thread::sleep_for(milliseconds(kSlowResultMs));
    const std::uint32_t checksum = fnv1a32(payload.data(), payload.size());
    childLine(
        "{\"type\":\"poseResult\",\"schemaVersion\":1,\"requestId\":" +
        std::to_string(requestId) + ",\"frameTimestampMs\":" +
        std::to_string(ts) +
        ",\"outcome\":\"observed\",\"parts\":{\"shoulderLine\":{\"x\":1.0,"
        "\"y\":0.0,\"z\":0.0},\"leftUpperArm\":{\"x\":0.0,\"y\":-1.0,\"z\":0.0},"
        "\"leftForearm\":{\"x\":0.0,\"y\":0.0,\"z\":1.0},\"rightUpperArm\":{"
        "\"x\":0.0,\"y\":-1.0,\"z\":0.0},\"rightForearm\":{\"x\":-1.0,\"y\":"
        "0.0,\"z\":0.0}},\"frameAck\":{\"sequence\":" +
        std::to_string(requestId) + ",\"payloadBytes\":" +
        std::to_string(payload.size()) + ",\"checksum\":" +
        std::to_string(checksum) + "},\"diag\":{\"inferenceMs\":" +
        std::to_string(received) + ".000}}");
  }
  return 0;
}

// ---------------------------------------------------------------------------
// Fixtures.

std::string selfExecutablePath() {
#ifdef _WIN32
  char buffer[MAX_PATH * 4];
  const DWORD length =
      GetModuleFileNameA(nullptr, buffer, static_cast<DWORD>(sizeof(buffer)));
  if (length == 0 || length >= sizeof(buffer)) return std::string();
  return std::string(buffer, length);
#else
  char buffer[4096];
  const ssize_t length = readlink("/proc/self/exe", buffer, sizeof(buffer) - 1);
  if (length <= 0) return std::string();
  return std::string(buffer, static_cast<std::size_t>(length));
#endif
}

struct Harness {
  std::string self;
  std::string syntheticHelper;
};
Harness gHarness;

bool hostHasContainment() {
#if defined(_WIN32) || defined(__linux__)
  return true;
#else
  return false;
#endif
}

std::optional<ContainmentDecision> establishContained() {
  ContainmentQualification qualification;
  qualification.platformQualified = true;
  qualification.platformPrerequisiteMet = true;
  const ContainmentDecision decision = establishContainmentDecision(
      ContainmentStartupRequest::MultiRegion, qualification);
  expect(decision.kind() == ContainmentDecisionKind::Contained,
         "fixture: the qualification decision is Contained");
  if (decision.kind() != ContainmentDecisionKind::Contained) {
    return std::nullopt;
  }
  return decision;
}

std::optional<HelperSessionConfig> poseRoute(const char* script) {
  const std::optional<std::string> library =
      resolveMediaPipeHelperNativeFnvLibraryPath();
  if (!library) return std::nullopt;
  MediaPipeHelperRouteConfigInput input;
  input.pythonInterpreterPath = gHarness.self;
  input.helperScriptPath = script;
  input.modelAssetPath = kModelMarker;
  input.nativeFnvLibraryPath = *library;
  return createMediaPipePoseHelperRouteConfig(input);
}

HelperSessionConfig plainFaceConfig(bool frames) {
  HelperSessionConfig face;
  face.executablePath = gHarness.syntheticHelper;
  face.enableFrameTransport = frames;
  return face;
}

const char* integrityName(HelperLaunchIntegrity value) {
  switch (value) {
    case HelperLaunchIntegrity::NotContained: return "NotContained";
    case HelperLaunchIntegrity::FailedBeforeChild: return "FailedBeforeChild";
    case HelperLaunchIntegrity::Verified: return "Verified";
    case HelperLaunchIntegrity::UnverifiedReleased: return "UnverifiedReleased";
    case HelperLaunchIntegrity::UnverifiedUnresolved:
      return "UnverifiedUnresolved";
    case HelperLaunchIntegrity::UnverifiedUnknown: return "UnverifiedUnknown";
  }
  return "Invalid";
}

bool integrityIntact() {
  return loadProcessIntegrity() == ProcessIntegrity::Intact;
}

// Arms the platform's "membership unverified" evidence for the next contained
// launch on `lane` (Windows: IsProcessInJob reports not-in-job; Linux: the
// exec status is ambiguous, so the child never proved it armed its checked
// PR_SET_PDEATHSIG).
void armUnverifiedMembership(CleanupLane lane) {
#ifdef _WIN32
  test_seam::setNextWindowsJobMembershipFault(
      test_seam::WindowsJobMembershipFault::NotInJob, lane);
#else
  test_seam::setNextExecStatusInjectionForLane(
      test_seam::ExecStatusInjection::Timeout, lane);
#endif
}

bool pumpUntilReleased(std::size_t released) {
  const auto deadline = Clock::now() + milliseconds(kWaitMs);
  while (Clock::now() < deadline) {
    HelperProcessCleanupRegistry::instance().pump();
    if (integrity_seam::snapshot().releasedChildren >= released) return true;
    std::this_thread::sleep_for(milliseconds(5));
  }
  return integrity_seam::snapshot().releasedChildren >= released;
}

int report(const char* name, const std::string& details) {
  std::cout << "[mr-coordinator] case=" << name << (gFailures == 0 ? " ok" : " failed")
            << " checks=" << gChecks << " " << details << "\n";
  std::cout.flush();
  return gFailures == 0 ? 0 : 1;
}

int notApplicable(const char* name) {
  std::cout << "[mr-coordinator] case=" << name << " not-applicable\n";
  std::cout.flush();
  return kExitNotApplicable;
}

// ---------------------------------------------------------------------------
// Component: activation boundary (AL-0) and EE admission.

int caseActivation() {
  const char* name = "activation";
  expect(kMultiRegionQualifiedPlatforms.size() == 0,
         "activation: the compiled qualified-platform set is empty");
  for (const ContainmentPlatform platform :
       {ContainmentPlatform::Windows, ContainmentPlatform::Linux,
        ContainmentPlatform::MacOS, ContainmentPlatform::Unsupported}) {
    expect(!isMultiRegionQualifiedPlatform(platform),
           "activation: no platform is qualified");
    expect(isMultiRegionExperimentalPlatform(platform) ==
               (platform == ContainmentPlatform::Windows),
           "activation: only Windows is enabled for experimental development");
  }
  const ContainmentQualification host = multiRegionQualificationForHost();
  expect(!host.platformQualified,
         "activation: host evidence never reports qualification");
#ifdef _WIN32
  // Experimental eligibility is separate and keeps the observed prerequisite.
  const bool prerequisiteMet = windowsMultiRegionPrerequisiteMet();
  expect(host.platformExperimental &&
             host.platformPrerequisiteMet == prerequisiteMet,
         "activation: Windows is experimental and bound to its prerequisite");
#else
  const bool prerequisiteMet = false;
  expect(!host.platformEligible() && !host.platformPrerequisiteMet,
         "activation: a non-Windows host is not eligible");
#endif
  // Default evidence denies on every host.
  const ContainmentDecision decision = establishContainmentDecision(
      ContainmentStartupRequest::MultiRegion, ContainmentQualification{});
  expect(decision.kind() == ContainmentDecisionKind::Rejected,
         "activation: a request without eligibility is Rejected");
  const auto abort = decision.startupAbort();
  expect(abort && std::string(abort->diagnostic) ==
                      kContainmentStartupAbortDiagnostic &&
             abort->exitCode == 1,
         "activation: the OD-17(b) abort is the fixed line and exit 1");
  expect(!decision.authorizeLaunch(plainFaceConfig(false)).has_value(),
         "activation: a Rejected decision authorizes no launch");
  // The coordinator refuses a non-Contained decision before any lane.
  std::ostringstream out;
  std::ostringstream err;
  MultiRegionCoordinatorInputs inputs;
  inputs.decision = &decision;
  inputs.out = &out;
  inputs.err = &err;
  MultiRegionCoordinatorOptions options;
  const int status = runMultiRegionCoordinator(inputs, options);
  expect(status == 1 && out.str().empty() &&
             err.str() == std::string(kContainmentStartupAbortDiagnostic) +
                              "\n",
         "activation: the coordinator never runs without Contained");
  const integrity_seam::IntegritySnapshot s = integrity_seam::snapshot();
  expect(s.launchesInFlight == 0 && s.compromisedChildren == 0 &&
             s.integrity == ProcessIntegrity::Intact,
         "activation: no launch and no integrity change");
  expect(multiRegionShutdownBudgetMs() ==
#ifdef _WIN32
             15000,
#else
             17000,
#endif
         "activation: J_lane derives to the adopted platform value");
  return report(name, std::string("qualified=0 host-prerequisite=") +
                          (prerequisiteMet ? "met" : "not-met") +
                          " experimental=" +
                          (host.platformExperimental ? "1" : "0"));
}

int caseEeAdmission() {
  const char* name = "ee-admission";
  // Deterministic linearization.
  expect(containedExitEligible(), "ee: eligible with nothing recorded");
  expect(beginContainedLaunch(), "ee: a launch is admitted before exit");
  expect(!tryAdmitContainedExit(),
         "ee: an in-flight launch blocks exit admission");
  endContainedLaunch();
  CompromisedChildWitness* witness = recordContainmentCompromise();
  expect(loadProcessIntegrity() == ProcessIntegrity::Compromised,
         "ee: recording a compromise stores P");
  expect(!tryAdmitContainedExit(),
         "ee: an unreleased compromised child blocks exit admission");
  witness->confirmRelease();
  expect(loadProcessIntegrity() == ProcessIntegrity::Compromised,
         "ee: P never resets after release");
  // Randomized race: launch admission vs. exit admission.
  std::atomic<bool> go{false};
  std::atomic<bool> admitted{false};
  std::atomic<long long> launchesAfterAdmission{0};
  std::atomic<long long> launches{0};
  std::atomic<int> launchersDone{0};
  std::vector<std::thread> launchers;
  for (int t = 0; t < 4; ++t) {
    launchers.emplace_back([&] {
      while (!go.load()) {
      }
      for (int i = 0; i < 20000; ++i) {
        const bool exitSeenBefore = admitted.load(std::memory_order_acquire);
        if (beginContainedLaunch()) {
          if (exitSeenBefore) launchesAfterAdmission.fetch_add(1);
          launches.fetch_add(1);
          endContainedLaunch();
        }
      }
      launchersDone.fetch_add(1);
    });
  }
  go.store(true);
  // Let launches run before contending for exit admission. Bounded by the
  // launchers finishing, so a broken admission (every launch refused)
  // fails the race assertion below instead of hanging.
  while (launches.load() < 2000 && launchersDone.load() < 4) {
  }
  long long attempts = 0;
  while (!admitted.load()) {
    ++attempts;
    if (tryAdmitContainedExit()) {
      // At the admission instant no launch was in flight; every later launch
      // must be refused.
      admitted.store(true, std::memory_order_release);
    }
  }
  for (std::thread& thread : launchers) thread.join();
  const integrity_seam::IntegritySnapshot s = integrity_seam::snapshot();
  expect(launchesAfterAdmission.load() == 0,
         "ee: no contained launch is admitted after exit admission");
  expect(s.exitAdmitted && s.launchesInFlight == 0,
         "ee: admission recorded with nothing in flight");
  expect(!beginContainedLaunch(), "ee: launch admission stays closed");
  expect(launches.load() >= 2000 && attempts >= 1,
         "ee: the race exercised concurrent launches");
  return report(name, "launches=" + std::to_string(launches.load()) +
                          " refusedAfterExit=" +
                          std::to_string(s.launchesRefusedAfterExit));
}

// ---------------------------------------------------------------------------
// Session: Phase D-R2 section 4.2 classification (T-R2-04 / tests 52, 54).

struct ClassCase {
  const char* name;
  bool contained;
  bool unverified;
  bool cleanupTimeout;
  bool transferFault;  // POSIX only
  bool beforeChild;
  HelperLaunchIntegrity expected;
  bool compromise;
};

int caseClassification(const ClassCase& c) {
  if (!hostHasContainment()) return notApplicable(c.name);
#ifdef _WIN32
  if (c.transferFault) {
    // Windows: a prepared entry makes the transfer infallible; the unknown
    // disposition is unreachable (helper_process_session.cpp).
    return notApplicable(c.name);
  }
#endif
  // Deterministic release ordering: no background registry worker; entries
  // are resolved only by this thread's explicit pump() calls (and session
  // operations), so "pending" and "EE false before release" are observed
  // without racing an asynchronous reap (seen under ThreadSanitizer).
  HelperProcessCleanupRegistry::instance().disableAutoWorkerForTest();
  std::optional<HelperSessionConfig> config;
  if (c.contained) {
    const std::optional<ContainmentDecision> decision = establishContained();
    if (!decision) return report(c.name, "decision=unavailable");
    config = decision->authorizeLaunch(plainFaceConfig(false));
  } else {
    const ContainmentDecision legacy = establishContainmentDecision(
        ContainmentStartupRequest::FaceOnly, ContainmentQualification{});
    config = legacy.authorizeLaunch(plainFaceConfig(false));
  }
  expect(config.has_value(), std::string(c.name) + ": authorized config");
  if (!config) return report(c.name, "config=none");

  // Multiple registry entries and unrelated cleanup: an ordinary contained
  // child transferred to the registry before the classified launch.
  std::size_t unrelated = 0;
  if (c.contained && c.compromise) {
    HelperSessionConfig ignoring = *config;
    ignoring.extraArgs = {"--session-ignore-stop"};
    HelperProcessSession ordinary(ignoring, 7);
    expect(ordinary.start(), std::string(c.name) + ": unrelated session");
    test_seam::setForceNextChildCleanupTimeout(true);
    ordinary.stop();
    unrelated = HelperProcessCleanupRegistry::instance().pendingCount();
    expect(unrelated >= 1, std::string(c.name) + ": unrelated entry pending");
    expect(ordinary.launchIntegrity() == HelperLaunchIntegrity::Verified &&
               integrityIntact(),
           std::string(c.name) + ": an ordinary transfer is never compromise");
  }

  if (c.unverified) armUnverifiedMembership(CleanupLane::Face);
  if (c.cleanupTimeout) {
    test_seam::setForceNextLaunchFailureCleanupTimeout(CleanupLane::Face);
  }
#ifndef _WIN32
  if (c.transferFault) {
    test_seam::setNextRegistryTransferFault(
        test_seam::RegistryTransferFault::CommitUnconfirmed);
  }
  if (c.beforeChild) {
    test_seam::setNextLaunchDescriptorFailure(
        test_seam::LaunchDescriptorFailure::StdoutPipe);
  }
#else
  if (c.beforeChild) {
    test_seam::setNextWindowsAttributeListFault(
        test_seam::WindowsAttributeListFault::InitializeFailure,
        CleanupLane::Face);
  }
#endif
  auto session = std::make_unique<HelperProcessSession>(*config, 9);
  const bool started = session->start();
  // Linearization: the classification (and any P store) is complete when
  // the launching call returns.
  const HelperLaunchIntegrity got = session->launchIntegrity();
  const bool compromisedAtReturn = !integrityIntact();
  const integrity_seam::IntegritySnapshot atReturn = integrity_seam::snapshot();
  expect(got == c.expected, std::string(c.name) + ": classified " +
                                integrityName(got) + ", expected " +
                                integrityName(c.expected));
  expect(started == (c.expected == HelperLaunchIntegrity::Verified ||
                     c.expected == HelperLaunchIntegrity::NotContained),
         std::string(c.name) + ": launch outcome");
  expect(compromisedAtReturn == c.compromise,
         std::string(c.name) + ": P is stored exactly for a compromise, "
                               "before the launching call returns");
  expect(atReturn.compromisedChildren == (c.compromise ? 1u : 0u),
         std::string(c.name) + ": one witness per compromised child");
  expect(atReturn.launchesInFlight == 0,
         std::string(c.name) + ": the launch is no longer in flight");
  std::string extra;
  if (c.compromise) {
    expect(atReturn.releasedChildren == 0,
           std::string(c.name) +
               ": registry transfer or retention is never release");
    expect(!containedExitEligible(),
           std::string(c.name) + ": EE is false before release");
    expect(pumpUntilReleased(1),
           std::string(c.name) +
               ": the registry entry's confirmed release is recorded");
    if (c.transferFault) {
      // CommitUnconfirmed: the commit happened but was reported false, so the
      // registry (never the session) owns and reaps this child. Its own
      // entry's confirmed reap releases the witness exactly once; the
      // unrelated entry carries no witness, and the session's later stop()
      // has nothing left to confirm.
      HelperProcessCleanupRegistry::instance().pump();
      session->stop();
      expect(integrity_seam::snapshot().releasedChildren == 1,
             std::string(c.name) +
                 ": exactly one release; no double confirmation");
    }
    expect(containedExitEligible(),
           std::string(c.name) + ": EE holds only after confirmed release");
    expect(!integrityIntact(), std::string(c.name) + ": P never resets");
    extra = " released=" +
            std::to_string(integrity_seam::snapshot().releasedChildren);
  } else {
    expect(containedExitEligible(),
           std::string(c.name) + ": EE holds without a compromise");
  }
  session.reset();
  HelperProcessCleanupRegistry::instance().pump();
  return report(c.name, std::string("integrity=") + integrityName(got) +
                            " P=" + (integrityIntact() ? "Intact" : "Compromised") +
                            extra);
}


// ---------------------------------------------------------------------------
// Session: E6-D-R1 (F01) -- "no setup failure reported" is not affirmative
// verification. Linux: a clean exec-status EOF leaves the launch unclassified
// (and in flight) until READY; READY success is Verified, a READY failure is
// classified from the release outcome. Windows: membership is affirmed by
// IsProcessInJob before READY, so a later READY failure is an ordinary
// contained-session failure of a Verified launch.

enum class ReadyChild { Normal, ExitBeforeReady, SkipReady };

struct ReadyCase {
  const char* name;
  ReadyChild child;
  bool cleanupTimeout;      // the READY-failure resolution's release unconfirmed
  bool transferFault;       // POSIX: CommitUnconfirmed
  bool descriptorFault;     // POSIX: the post-EOF frame O_NONBLOCK setup fails
  bool posixOnly;
  HelperLaunchIntegrity expectedLinux;
};

constexpr int kShortReadyTimeoutMs = 300;
constexpr int kShortStopTimeoutMs = 300;

std::optional<HelperSessionConfig> readyConfig(ReadyChild child, bool frames) {
  const std::optional<ContainmentDecision> decision = establishContained();
  if (!decision) return std::nullopt;
  std::optional<HelperSessionConfig> config =
      decision->authorizeLaunch(plainFaceConfig(frames));
  if (!config) return std::nullopt;
  if (child == ReadyChild::ExitBeforeReady) {
    config->extraArgs = {"--session-exit-before-ready"};
  } else if (child == ReadyChild::SkipReady) {
    config->extraArgs = {"--session-skip-ready"};
    config->readyTimeoutMs = kShortReadyTimeoutMs;
  }
  config->stopTimeoutMs = kShortStopTimeoutMs;
  return config;
}

int caseReady(const ReadyCase& c) {
  if (!hostHasContainment()) return notApplicable(c.name);
#ifdef _WIN32
  if (c.posixOnly) return notApplicable(c.name);
#endif
  HelperProcessCleanupRegistry::instance().disableAutoWorkerForTest();
  const std::optional<HelperSessionConfig> config =
      readyConfig(c.child, c.descriptorFault);
  expect(config.has_value(), std::string(c.name) + ": authorized config");
  if (!config) return report(c.name, "config=none");
#ifdef _WIN32
  const HelperLaunchIntegrity expected = HelperLaunchIntegrity::Verified;
  const bool compromise = false;
#else
  const HelperLaunchIntegrity expected = c.expectedLinux;
  const bool compromise = isContainmentCompromise(expected);
  const long long eofBefore =
      test_seam::posixLaunchCountersForTest().execNoFailureReported;
  if (c.transferFault) {
    test_seam::setNextRegistryTransferFault(
        test_seam::RegistryTransferFault::CommitUnconfirmed);
  }
  if (c.descriptorFault) {
    test_seam::setNextLaunchDescriptorFailure(
        test_seam::LaunchDescriptorFailure::FrameNonBlock);
  }
#endif
  if (c.cleanupTimeout) {
    test_seam::setForceNextLaunchFailureCleanupTimeout(CleanupLane::Face);
  }
  auto session = std::make_unique<HelperProcessSession>(*config, 11);
  const bool started = session->start();
  // Linearization: the classification (and any P store) is complete when
  // the launching call returns.
  const HelperLaunchIntegrity got = session->launchIntegrity();
  const integrity_seam::IntegritySnapshot atReturn = integrity_seam::snapshot();
  const bool compromisedAtReturn = !integrityIntact();
  expect(got == expected, std::string(c.name) + ": classified " +
                              integrityName(got) + ", expected " +
                              integrityName(expected));
#ifndef _WIN32
  expect(test_seam::posixLaunchCountersForTest().execNoFailureReported ==
             eofBefore + 1,
         std::string(c.name) + ": the launch saw a clean exec-status EOF");
  if (c.child != ReadyChild::Normal) {
    expect(got != HelperLaunchIntegrity::Verified,
           std::string(c.name) +
               ": never Verified without an affirmative READY");
  }
#endif
  expect(started == (c.child == ReadyChild::Normal && !c.descriptorFault),
         std::string(c.name) + ": launch outcome");
  expect(compromisedAtReturn == compromise,
         std::string(c.name) + ": P is stored exactly for a compromise, "
                               "before the launching call returns");
  expect(atReturn.compromisedChildren == (compromise ? 1u : 0u),
         std::string(c.name) + ": one witness per compromised child");
  expect(atReturn.launchesInFlight == 0,
         std::string(c.name) + ": the launch is no longer in flight");
  std::string extra;
  if (compromise) {
    expect(atReturn.releasedChildren == 0,
           std::string(c.name) + ": registry transfer is never release");
    expect(!containedExitEligible(),
           std::string(c.name) + ": EE is false before release");
    expect(pumpUntilReleased(1),
           std::string(c.name) +
               ": the registry entry's confirmed release is recorded");
    session->stop();  // inert (resolved inside start) or nothing left
    HelperProcessCleanupRegistry::instance().pump();
    expect(integrity_seam::snapshot().releasedChildren == 1,
           std::string(c.name) + ": exactly one release; no double confirmation");
    expect(containedExitEligible(),
           std::string(c.name) + ": EE holds only after confirmed release");
    expect(!integrityIntact(), std::string(c.name) + ": P never resets");
    extra = " released=" +
            std::to_string(integrity_seam::snapshot().releasedChildren);
  } else {
    expect(containedExitEligible(),
           std::string(c.name) + ": EE holds without a compromise");
  }
  const HelperChildCleanupDisposition disposition =
      session->resolveChildCleanup();
  extra += std::string(" disposition=") +
           helperChildCleanupDispositionLabel(disposition);
  session.reset();
  HelperProcessCleanupRegistry::instance().pump();
  return report(c.name, std::string("integrity=") + integrityName(got) +
                            " P=" +
                            (integrityIntact() ? "Intact" : "Compromised") +
                            extra);
}

// Linux: exit admission stays closed for the whole unresolved
// classification (through the READY wait), and opens after it.
int caseReadyPendingAdmission() {
  const char* name = "class-ready-pending-admission";
#ifdef _WIN32
  // Windows classifies before READY (IsProcessInJob), so the launch is no
  // longer in flight during the READY wait by design.
  return notApplicable(name);
#else
  if (!hostHasContainment()) return notApplicable(name);
  HelperProcessCleanupRegistry::instance().disableAutoWorkerForTest();
  std::optional<HelperSessionConfig> config =
      readyConfig(ReadyChild::SkipReady, false);
  expect(config.has_value(), "pending: authorized config");
  if (!config) return report(name, "config=none");
  config->readyTimeoutMs = 1500;
  const long long eofBefore =
      test_seam::posixLaunchCountersForTest().execNoFailureReported;
  HelperProcessSession session(*config, 12);
  std::atomic<bool> done{false};
  bool started = true;
  std::thread starter([&] {
    started = session.start();
    done.store(true, std::memory_order_release);
  });
  // The child exists and its exec status read a clean EOF: the launch is now
  // in (or about to enter) its READY wait.
  const auto launchedBy = Clock::now() + milliseconds(kWaitMs);
  while (test_seam::posixLaunchCountersForTest().execNoFailureReported ==
             eofBefore &&
         !done.load(std::memory_order_acquire) && Clock::now() < launchedBy) {
    std::this_thread::sleep_for(milliseconds(1));
  }
  expect(test_seam::posixLaunchCountersForTest().execNoFailureReported ==
             eofBefore + 1,
         "pending: the child launched with a clean exec-status EOF");
  long long probes = 0;
  long long admittedWhilePending = 0;
  long long inFlightSeen = 0;
  while (!done.load(std::memory_order_acquire)) {
    ++probes;
    if (integrity_seam::snapshot().launchesInFlight == 1) ++inFlightSeen;
    if (tryAdmitContainedExit()) {
      ++admittedWhilePending;
      break;
    }
    std::this_thread::sleep_for(milliseconds(2));
  }
  starter.join();
  expect(admittedWhilePending == 0,
         "ee: exit admission stays closed while the launch is unclassified");
  expect(probes >= 10 && inFlightSeen >= 10,
         "pending: the READY wait was probed while the launch was in flight");
  expect(!started && session.launchIntegrity() ==
                         HelperLaunchIntegrity::UnverifiedReleased,
         std::string("pending: classified ") +
             integrityName(session.launchIntegrity()) +
             " after the READY failure (expected UnverifiedReleased)");
  expect(integrityIntact(), "pending: confirmed release is never a compromise");
  expect(admittedWhilePending > 0 || tryAdmitContainedExit(),
         "pending: exit admission opens once the launch is classified");
  return report(name, "probes=" + std::to_string(probes) +
                          " inFlight=" + std::to_string(inFlightSeen));
#endif
}

// ---------------------------------------------------------------------------
// Integrated coordinator.

struct CaseControl {
  // Compromise injection at a coordinator point (frame-qualified).
  std::optional<seam::Point> injectAt;
  long long injectFrame = -1;
  bool injected = false;
  CompromisedChildWitness* witness = nullptr;
  int confirmAfterHoldSlices = -1;  // -1: never confirm
  long long holdSlices = 0;
  // Clock: offset added to the real steady clock.
  std::atomic<std::int64_t> clockOffsetNs{0};
  std::optional<seam::Point> exhaustBudgetAt;
  // Stop flag.
  volatile std::sig_atomic_t stop = 0;
  long long stopAtFrame = -1;
  // Stop only once the Pose lane is Available (its launch classified), so a
  // case observes the intended checkpoint rather than an in-flight launch.
  bool stopWhenPoseAvailable = false;
  PoseLaneWorker* worker = nullptr;
  // The lane terminal outcome and P as observed at C0 (worker still alive).
  LaneTerminalOutcome laneTerminalAtC0 = LaneTerminalOutcome::None;
  // The lane terminal outcome after the confirmed join (C3Joined). P is stored
  // before the lane latch by contract (Phase D-R2 section 4.3), so a P-driven
  // shutdown can pass C0 while the worker is still between the two; only the
  // join orders the worker's latch before the observation.
  LaneTerminalOutcome laneTerminalAtJoin = LaneTerminalOutcome::None;
  // Bookkeeping.
  std::vector<seam::Point> points;
  long long writtenAfterInject = 0;
  // Worker hook installation.
  bool blockAfterCompletion = false;
  bool joinFault = false;
  std::atomic<bool> releaseCompletion{false};
  // completion-not-termination: the completion is signaled (the worker is
  // blocked after it) before C3, deterministically (bounded wait at C2).
  std::atomic<bool> completionReached{false};
  bool awaitCompletionAtC2 = false;
  // E6-D-R1 (F02): confirm the injected witness at the first end
  // observation (so EE holds at C1).
  bool confirmAtEndObserved = false;
  // E6-D-R1 (F01): a bounded hold for a case whose release must come from
  // the direct owner before the hold; exceeding it fails the case through
  // its intended assertion instead of a watchdog expiry.
  long long failAfterHoldSlices = -1;
  const char* holdBoundLabel = nullptr;
  // #673: a case's own step at a coordinator point (coordinator thread), and
  // the Pose lane's clock in nanoseconds (0: the steady clock).
  std::function<void(seam::Point point, long long frameIndex)> step;
  std::atomic<std::int64_t>* laneClockNs = nullptr;
  // #676: a case's own step at a Pose worker point (worker thread).
  PoseLaneTestHook workerStep;
};
CaseControl gControl;

std::int64_t controlledLaneClock(void* context) noexcept {
  const std::int64_t fixed =
      static_cast<std::atomic<std::int64_t>*>(context)->load();
  return fixed != 0 ? fixed
                    : steadyClockNanoseconds(Clock::now()) +
                          gLaneOffsetNs.load();
}

// E7a: the schema version of this case's producer session, and the live
// options object (a case changes it mid-run to prove the version is fixed).
MotionFrameOutputVersion gOutputVersion = MotionFrameOutputVersion::V1;
MultiRegionCoordinatorOptions* gRunOptions = nullptr;
long long gFlipVersionAtFrame = -1;

std::int64_t controlledClock(void*) noexcept {
  return steadyClockNanoseconds(Clock::now()) +
         gControl.clockOffsetNs.load(std::memory_order_acquire);
}

void exhaustBudget() {
  gControl.clockOffsetNs.fetch_add(
      (multiRegionShutdownBudgetMs() + 1) * 1000000);
}

void onPoint(seam::Point point, const seam::Context& context, void*) {
  gControl.points.push_back(point);
  if (point != seam::Point::HoldSlice) {
    rawOut(std::string("[mr-event] ") + pointName(point) + " " +
           std::to_string(context.frameIndex) + "\n");
  }
  if (gControl.step) gControl.step(point, context.frameIndex);
  if (gControl.injected && point == seam::Point::WriteAfterFlush) {
    ++gControl.writtenAfterInject;
  }
  if (gControl.injectAt && !gControl.injected && point == *gControl.injectAt &&
      (gControl.injectFrame < 0 || context.frameIndex == gControl.injectFrame)) {
    gControl.injected = true;
    gControl.witness = recordContainmentCompromise();
    rawOut("[mr-event] Inject " + std::to_string(context.frameIndex) + "\n");
  }
  if (point == seam::Point::EndObserved && gControl.confirmAtEndObserved &&
      gControl.witness != nullptr) {
    rawOut("[mr-event] ConfirmWitness -1\n");
    gControl.witness->confirmRelease();
  }
  if (gControl.exhaustBudgetAt && point == *gControl.exhaustBudgetAt) {
    gControl.exhaustBudgetAt.reset();
    exhaustBudget();
  }
  if (point == seam::Point::IterationBoundary && gFlipVersionAtFrame >= 0 &&
      context.frameIndex == gFlipVersionAtFrame) {
    gRunOptions->outputVersion = MotionFrameOutputVersion::V1;
  }
  if (point == seam::Point::IterationBoundary && gControl.stopAtFrame >= 0 &&
      context.frameIndex >= gControl.stopAtFrame &&
      (!gControl.stopWhenPoseAvailable ||
       (gControl.worker != nullptr &&
        gControl.worker->statusMirror() == LaneStatus::Available))) {
    gControl.stop = 1;
  }
  if (point == seam::Point::C2 && gControl.awaitCompletionAtC2) {
    const auto deadline = Clock::now() + milliseconds(kWaitMs);
    while (!gControl.completionReached.load() && Clock::now() < deadline) {
      std::this_thread::sleep_for(milliseconds(1));
    }
  }
  if (point == seam::Point::C0Done && gControl.worker != nullptr) {
    gControl.laneTerminalAtC0 = gControl.worker->terminalOutcomeMirror();
  }
  if (point == seam::Point::C3Joined && gControl.worker != nullptr) {
    gControl.laneTerminalAtJoin = gControl.worker->terminalOutcomeMirror();
  }
  if (point == seam::Point::HoldSlice) {
    ++gControl.holdSlices;
    if (gControl.witness != nullptr &&
        gControl.holdSlices == gControl.confirmAfterHoldSlices) {
      rawOut("[mr-event] ConfirmWitness -1\n");
      gControl.witness->confirmRelease();
    }
    if (gControl.holdSlices % 20 == 0) {
      rawOut("[mr-event] HoldSlice " + std::to_string(gControl.holdSlices) +
             "\n");
    }
    if (gControl.blockAfterCompletion) {
      gControl.releaseCompletion.store(true);
    }
    if (gControl.failAfterHoldSlices > 0 &&
        gControl.holdSlices >= gControl.failAfterHoldSlices) {
      expect(false, gControl.holdBoundLabel != nullptr
                        ? gControl.holdBoundLabel
                        : "hold: bounded hold exceeded");
      rawOut("[mr-event] HoldBoundExceeded -1\n");
      std::cout.flush();
      std::_Exit(1);
    }
  }
}

void onWorkerCreated(PoseLaneWorker& worker, void*) {
  gControl.worker = &worker;
  if (gControl.laneClockNs != nullptr) {
    worker.testOnlyInstallClock(&controlledLaneClock, gControl.laneClockNs);
  }
  if (gControl.workerStep) {
    worker.testOnlyInstallHook(gControl.workerStep);
  }
  if (gControl.joinFault) {
    worker.testOnlyInjectNextJoinFault(
        PoseLaneWorker::JoinFault::NativeJoinFailure);
  }
  if (gControl.blockAfterCompletion) {
    worker.testOnlyInstallHook([](PoseLaneTestPoint point,
                                  const PoseLaneTestContext&) {
      if (point == PoseLaneTestPoint::AfterCompletion) {
        rawOut("[mr-event] PoseCompletionBlocked -1\n");
        gControl.completionReached.store(true);
        const auto deadline = Clock::now() + milliseconds(kWaitMs);
        while (!gControl.releaseCompletion.load() && Clock::now() < deadline) {
          std::this_thread::sleep_for(milliseconds(1));
        }
      }
    });
  }
}

// The Face lane: a real contained HelperProcessSession (synthetic helper,
// frame transport) behind the existing TrackingBackend interface. The frame
// it exchanges is the same immutable FrameRef the coordinator offers to Pose
// (handed over by the capture fixture). Optionally performs one replacement
// launch (#589 shape) with armed faults.
FrameRef gFaceFrame;  // capture thread only (the coordinator thread)

class SessionFace final : public TrackingBackend {
 public:
  explicit SessionFace(std::optional<HelperSessionConfig> config)
      : config_(std::move(config)) {}

  bool start() override {
    ++starts;
    if (!config_) return false;
    session_ = std::make_unique<HelperProcessSession>(*config_, 1);
    return session_->start();
  }
  void stop() override {
    ++stops;
    if (session_) session_->stop();
  }
  TrackingSample track(const PreprocessedFrame& frame) override {
    const long long index = frame.cameraFrame.sequenceNumber;
    FrameRef captured = std::move(gFaceFrame);
    if (index == replaceAtFrame && session_) {
      session_->stop();
      if (replacementUnverified) {
        armUnverifiedMembership(CleanupLane::Face);
        test_seam::setForceNextLaunchFailureCleanupTimeout(CleanupLane::Face);
      }
      session_ = std::make_unique<HelperProcessSession>(
          replacementConfig ? *replacementConfig : *config_, 2);
      if (replacementReadyUnresolved) {
        test_seam::setForceNextLaunchFailureCleanupTimeout(CleanupLane::Face);
      }
      replacementStarted = session_->start();
      replacementIntegrity = session_->launchIntegrity();
      replacementPolicy = config_->launchContainment;
    }
    TrackingSample sample{};
    sample.timestampMs = frame.cameraFrame.timestampMs;
    sample.status = TrackingStatus::Lost;
    if (session_ && captured) {
      FramePixelView view;
      view.data = captured->pixels();
      view.width = captured->width();
      view.height = captured->height();
      const auto began = Clock::now();
      const HelperTrackOutcome out =
          session_->trackWithFrame(captured->legacyTimestampMs(), view);
      const auto took = Clock::now() - began;
      if (took > maxTrack) maxTrack = took;
      if (out.ok) {
        ++faceOk;
        if (loseFromFrame < 0 || index < loseFromFrame) {
          sample.status = TrackingStatus::Tracking;
          sample.confidence = 1.0;
        }
      }
    }
    return sample;
  }
  const FaceDetectionDiagnostics& lastDetectionDiagnostics() const override {
    return diagnostics_;
  }

  int starts = 0;
  int stops = 0;
  long long faceOk = 0;
  Clock::duration maxTrack{};
  long long loseFromFrame = -1;  // E7a: report Face Lost from this frame on
  long long replaceAtFrame = -1;
  bool replacementUnverified = false;
  // E6-D-R1: the replacement uses this config (e.g. a child without READY)
  // and, optionally, an unconfirmed release of its READY-failure cleanup.
  std::optional<HelperSessionConfig> replacementConfig;
  bool replacementReadyUnresolved = false;
  bool replacementStarted = false;
  HelperLaunchIntegrity replacementIntegrity = HelperLaunchIntegrity::NotContained;
  HelperLaunchContainment replacementPolicy = HelperLaunchContainment::None;

 private:
  std::optional<HelperSessionConfig> config_;
  std::unique_ptr<HelperProcessSession> session_;
  FaceDetectionDiagnostics diagnostics_{};
};

class SyntheticCapture final : public CoordinatorCaptureSource {
 public:
  bool start() override {
    ++starts;
    if (awaitPoseAvailable) {
      // Fixture precondition (bounded), before any end observation: the
      // Pose lane's contained launch has been classified and left flight,
      // so exit admission is decided by the case's own scenario and not by
      // the helper's READY timing (E6-D-R1: a POSIX launch stays in flight
      // through READY).
      const auto deadline = Clock::now() + milliseconds(kWaitMs);
      while (!(gControl.worker != nullptr &&
               gControl.worker->statusMirror() == LaneStatus::Available) &&
             Clock::now() < deadline) {
        std::this_thread::sleep_for(milliseconds(1));
      }
      expect(gControl.worker != nullptr &&
                 gControl.worker->statusMirror() == LaneStatus::Available,
             "fixture: the Pose lane is Available before the camera starts");
    }
    return startOk;
  }
  bool next(CoordinatorFrame& out) override {
    if (failAtFrame >= 0 && produced == failAtFrame) return false;
    if (periodMs > 0) std::this_thread::sleep_for(milliseconds(periodMs));
    const long long index = produced++;
    out.preprocessed.cameraFrame.sequenceNumber = static_cast<int>(index);
    out.preprocessed.cameraFrame.timestampMs = 1000 + index * 16;
    out.preprocessed.cameraFrame.width = static_cast<int>(kFrameWidth);
    out.preprocessed.cameraFrame.height = static_cast<int>(kFrameHeight);
    out.preprocessed.cameraFrame.nominalFps = 60.0;
    out.preprocessed.width = static_cast<int>(kFrameWidth);
    out.preprocessed.height = static_cast<int>(kFrameHeight);
    out.frame = makeFrame(static_cast<std::uint64_t>(index) + 1,
                          7000000 + index);
    if (out.frame) lastReadDoneNs = out.frame->captureReadDoneNs();
    gFaceFrame = out.frame;  // the same immutable frame for Face
    return true;
  }
  void stop() override {
    ++stops;
    if (exhaustBudgetInStop) exhaustBudget();  // "blocked past the deadline"
  }

  bool startOk = true;
  bool awaitPoseAvailable = false;
  long long failAtFrame = -1;
  int periodMs = 0;
  bool exhaustBudgetInStop = false;
  int starts = 0;
  int stops = 0;
  long long produced = 0;
  std::int64_t lastReadDoneNs = 0;
};

struct RunSetup {
  const char* poseScript = kScriptNormal;
  bool faceValid = true;
  int frames = 20;
  bool poseUnverified = false;  // compromise on the Pose launch
  PoseDiagnosticsSink* poseDiagnostics = nullptr;
};

struct RunResult {
  int status = -1;
  std::vector<std::string> lines;
  std::string err;
};

bool allLinesComplete(const std::vector<std::string>& lines) {
  for (const std::string& line : lines) {
    if (line.empty() || line.front() != '{' || line.back() != '}') {
      return false;
    }
  }
  return true;
}

std::vector<std::string> splitLines(const std::string& text) {
  std::vector<std::string> lines;
  std::string current;
  for (const char ch : text) {
    if (ch == '\n') {
      lines.push_back(current);
      current.clear();
    } else {
      current.push_back(ch);
    }
  }
  expect(current.empty(), "output: no partial trailing line");
  return lines;
}

std::optional<ContainmentDecision> gDecision;

RunResult runCoordinator(const RunSetup& setup, SessionFace& face,
                         SyntheticCapture& capture,
                         const std::optional<HelperSessionConfig>& pose) {
  std::ostringstream out;
  std::ostringstream err;
  MultiRegionCoordinatorInputs inputs;
  inputs.decision = &*gDecision;
  inputs.capture = &capture;
  inputs.face = &face;
  inputs.faceBackendLabel = "synthetic-face";
  inputs.cameraSourceLabel = "synthetic";
  if (pose) inputs.poseRouteConfig = *pose;
  inputs.poseDiagnostics = setup.poseDiagnostics;
  inputs.out = &out;
  inputs.err = &err;
  MultiRegionCoordinatorOptions options;
  options.frameCount = setup.frames;
  options.stopFlag = &gControl.stop;
  options.outputVersion = gOutputVersion;
  gRunOptions = &options;
  seam::install(&onPoint, nullptr, &controlledClock, nullptr,
                &onWorkerCreated);
  if (setup.poseUnverified) {
    armUnverifiedMembership(CleanupLane::UpperBody);
    test_seam::setForceNextLaunchFailureCleanupTimeout(CleanupLane::UpperBody);
  }
  RunResult result;
  result.status = runMultiRegionCoordinator(inputs, options);
  gRunOptions = nullptr;
  result.lines = splitLines(out.str());
  if (gOutputVersion == MotionFrameOutputVersion::V2) {
    for (const std::string& line : result.lines) {
      rawOut("[mr-v2] frame " + line + "\n");
    }
  }
  result.err = err.str();
  return result;
}

std::optional<HelperSessionConfig> containedFaceConfig() {
  return gDecision->authorizeLaunch(plainFaceConfig(true));
}

std::size_t indexOf(seam::Point point) {
  for (std::size_t i = 0; i < gControl.points.size(); ++i) {
    if (gControl.points[i] == point) return i;
  }
  return static_cast<std::size_t>(-1);
}

bool reached(seam::Point point) {
  return indexOf(point) != static_cast<std::size_t>(-1);
}

std::string countsText(const RunResult& r) {
  const seam::Counters c = seam::counters();
  return "status=" + std::to_string(r.status) +
         " lines=" + std::to_string(r.lines.size()) +
         " admitted=" + std::to_string(c.framesAdmitted) +
         " faceExchanges=" + std::to_string(c.faceExchanges) +
         " poseOffers=" + std::to_string(c.poseOffers) +
         " framesPeak=" + std::to_string(gFramesPeak.load());
}

bool setupIntegrated(const char* name) {
  if (!hostHasContainment()) return false;
  gDecision = establishContained();
  expect(gDecision.has_value(), std::string(name) + ": Contained decision");
  return gDecision.has_value();
}

// Test 50 / T-R2-01-3 / T-F05-3 / flag-on v1 equality.
int caseStartupOrder() {
  const char* name = "startup-order";
  if (!setupIntegrated(name)) return notApplicable(name);
  SessionFace face(containedFaceConfig());
  SyntheticCapture capture;
  capture.periodMs = 5;
  RunSetup setup;
  const RunResult r = runCoordinator(setup, face, capture, poseRoute(kScriptNormal));
  expect(r.status == 0, "startup: normal completion returns 0");
  expect(indexOf(seam::Point::FaceStartReturned) <
                 indexOf(seam::Point::PoseStarted) &&
             indexOf(seam::Point::PoseStarted) <
                 indexOf(seam::Point::CameraStarted) &&
             indexOf(seam::Point::CameraStarted) <
                 indexOf(seam::Point::IterationBoundary),
         "startup: Face start -> Pose worker -> camera -> capture");
  expect(face.starts == 1 && capture.starts == 1 && face.stops == 1 &&
             capture.stops == 1,
         "startup: one start and one stop per lane");
  expect(static_cast<int>(r.lines.size()) == setup.frames &&
             allLinesComplete(r.lines),
         "startup: one complete v1 line per captured frame");
  expect(face.faceOk == setup.frames,
         "startup: one synchronous Face exchange per frame");
  // Flag-on v1 equality: every line is exactly what the v1 writer produces
  // for the Face sample (no added field).
  for (const std::string& line : r.lines) {
    expect(line.find("upperBody") == std::string::npos &&
               line.find("integrity") == std::string::npos &&
               line.find("\"schemaVersion\":1") != std::string::npos,
           "startup: MotionFrame v1 only, no new public field");
  }
  expect(gFramesPeak.load() <= 3, "capture: at most three live CapturedFrames");
  const seam::Counters c = seam::counters();
  expect(c.poseOffers == setup.frames && c.faceExchanges == setup.frames,
         "capture: the same frame is offered to Pose after each Face exchange");
  expect(reached(seam::Point::C3Joined) && reached(seam::Point::NormalReturn) &&
             !reached(seam::Point::HoldEnter) && !reached(seam::Point::FastExit),
         "shutdown: confirmed join, normal return, no hold");
  expect(indexOf(seam::Point::C0Done) < indexOf(seam::Point::C1) &&
             indexOf(seam::Point::C1) < indexOf(seam::Point::CameraStopReturned) &&
             indexOf(seam::Point::CameraStopReturned) < indexOf(seam::Point::C2) &&
             indexOf(seam::Point::C2) < indexOf(seam::Point::FaceStopReturned) &&
             indexOf(seam::Point::FaceStopReturned) < indexOf(seam::Point::C3),
         "shutdown: C0 -> C1 -> camera stop -> C2 -> Face stop -> C3");
  expect(integrityIntact() && integrity_seam::snapshot().exitAdmitted,
         "startup: EE admitted with P intact");
  return report(name, countsText(r));
}

int caseFaceStartFailure() {
  const char* name = "face-start-failure";
  if (!setupIntegrated(name)) return notApplicable(name);
  SessionFace face(std::nullopt);
  SyntheticCapture capture;
  const RunResult r = runCoordinator(RunSetup{}, face, capture, poseRoute(kScriptNormal));
  expect(r.status == 1, "face-start: exit 1");
  expect(capture.starts == 0 && !reached(seam::Point::PoseStarted),
         "face-start: no Pose worker and no camera after a Face failure");
  expect(r.lines.empty(), "face-start: no MotionFrame");
  expect(r.err == "Failed to start tracking backend: synthetic-face.\n",
         "face-start: the existing fixed diagnostic");
  return report(name, countsText(r));
}

int caseCameraStartFailure() {
  const char* name = "camera-start-failure";
  if (!setupIntegrated(name)) return notApplicable(name);
  SessionFace face(containedFaceConfig());
  SyntheticCapture capture;
  capture.startOk = false;
  const RunResult r = runCoordinator(RunSetup{}, face, capture, poseRoute(kScriptNormal));
  expect(r.status == 1 && r.lines.empty(), "camera-start: exit 1, no output");
  expect(capture.stops == 0 && face.stops == 1,
         "camera-start: Face stopped, the unstarted camera not stopped");
  expect(reached(seam::Point::C3Joined) && reached(seam::Point::NormalReturn),
         "camera-start: the Pose worker is confirmed before return");
  expect(r.err == "Failed to start local camera source: synthetic.\n",
         "camera-start: the existing fixed diagnostic");
  return report(name, countsText(r));
}

int caseCaptureFailure() {
  const char* name = "capture-failure";
  if (!setupIntegrated(name)) return notApplicable(name);
  SessionFace face(containedFaceConfig());
  SyntheticCapture capture;
  capture.failAtFrame = 5;
  const RunResult r = runCoordinator(RunSetup{}, face, capture, poseRoute(kScriptNormal));
  expect(r.status == 1 && r.lines.size() == 5,
         "capture-failure: exit 1 after the frames already emitted");
  expect(capture.stops == 1 && face.stops == 1 &&
             reached(seam::Point::C3Joined),
         "capture-failure: ordered shutdown with a confirmed join");
  return report(name, countsText(r));
}

// OD-2: an ordinary Pose failure never stops healthy contained Face.
int casePoseOrdinaryFailure() {
  const char* name = "pose-ordinary-failure";
  if (!setupIntegrated(name)) return notApplicable(name);
  SessionFace face(containedFaceConfig());
  SyntheticCapture capture;
  capture.periodMs = 20;
  RunSetup setup;
  setup.frames = 30;
  const RunResult r =
      runCoordinator(setup, face, capture, poseRoute(kScriptExitBeforeReady));
  expect(r.status == 0 && static_cast<int>(r.lines.size()) == setup.frames,
         "pose-ordinary: Face output continues for every frame");
  expect(face.faceOk == setup.frames, "pose-ordinary: Face healthy");
  expect(integrityIntact() && integrity_seam::snapshot().compromisedChildren == 0,
         "pose-ordinary: an ordinary failure is never a compromise");
  return report(name, countsText(r));
}

// Test 52 (Pose path): unverified membership + unresolved release on the Pose
// launch.
int casePoseCompromise(const char* name) {
  if (!setupIntegrated(name)) return notApplicable(name);
  SessionFace face(containedFaceConfig());
  SyntheticCapture capture;
  capture.periodMs = 20;
  RunSetup setup;
  setup.frames = 200;
  setup.poseUnverified = true;
  const RunResult r = runCoordinator(setup, face, capture, poseRoute(kScriptNormal));
  const integrity_seam::IntegritySnapshot s = integrity_seam::snapshot();
  expect(r.status == 1, "pose-compromise: exit 1");
  expect(!integrityIntact() && s.compromisedChildren == 1,
         "pose-compromise: P stored, one compromised child");
  expect(gControl.laneTerminalAtJoin ==
             LaneTerminalOutcome::ContainmentIntegrityFailure,
         "pose-compromise: the worker latches ContainmentIntegrityFailure "
         "(never OrdinaryFailure) for its compromised launch");
  expect(s.releasedChildren == 1 && s.exitAdmitted,
         "pose-compromise: return only after the child's confirmed release");
  expect(static_cast<int>(r.lines.size()) < setup.frames &&
             allLinesComplete(r.lines),
         "pose-compromise: output stops, no partial line");
  return report(name, countsText(r));
}

// E6-QW-A, T-R2-01-4 (integrated, Windows): the Pose launch's post-create
// verification reports not-in-job (IsProcessInJob succeeded with FALSE). The
// session's bounded termination confirms the exact child's exit, so the
// launch is UnverifiedReleased: an ordinary Pose lane failure (OD-2), never a
// compromise. Face continues contained for every frame, the decision and its
// policy are unchanged, and no further Pose launch (no recovery, no weaker
// containment) occurs.
int casePoseNotInJob() {
  const char* name = "pose-not-in-job";
#ifndef _WIN32
  return notApplicable(name);
#else
  if (!setupIntegrated(name)) return notApplicable(name);
  const test_seam::WindowsJobCounters before =
      test_seam::windowsJobCountersForTest();
  const ContainmentDecisionKind kindBefore = gDecision->kind();
  const std::optional<HelperLaunchContainment> policyBefore =
      gDecision->launchContainment();
  SessionFace face(containedFaceConfig());
  SyntheticCapture capture;
  capture.periodMs = 20;
  capture.awaitPoseAvailable = false;
  RunSetup setup;
  setup.frames = 30;
  // Arm only the membership fault: the real bounded termination runs and is
  // confirmed (no cleanup-timeout seam).
  test_seam::setNextWindowsJobMembershipFault(
      test_seam::WindowsJobMembershipFault::NotInJob, CleanupLane::UpperBody);
  const RunResult r = runCoordinator(setup, face, capture, poseRoute(kScriptNormal));
  const test_seam::WindowsJobCounters after =
      test_seam::windowsJobCountersForTest();
  const integrity_seam::IntegritySnapshot s = integrity_seam::snapshot();
  expect(after.membershipNotInJob - before.membershipNotInJob == 1,
         "t-r2-01-4: the Pose launch's IsProcessInJob reported not-in-job");
  expect(after.verificationFailuresReleased -
                 before.verificationFailuresReleased == 1 &&
             after.verificationFailuresTransferred ==
                 before.verificationFailuresTransferred &&
             after.verificationFailuresUnconfirmed ==
                 before.verificationFailuresUnconfirmed,
         "t-r2-01-4: the exact child's release was confirmed by the session "
         "(no registry transfer)");
  expect(gControl.laneTerminalAtC0 == LaneTerminalOutcome::OrdinaryFailure,
         "t-r2-01-4: the Pose lane latched an ordinary failure");
  expect(integrityIntact() && s.compromisedChildren == 0,
         "t-r2-01-4: a confirmed release is never a compromise (P intact)");
  expect(r.status == 0 && static_cast<int>(r.lines.size()) == setup.frames &&
             allLinesComplete(r.lines) && face.faceOk == setup.frames,
         "t-r2-01-4: Face continues contained for every frame");
  const std::optional<ContainmentDecision> established =
      establishedContainmentDecision();
  expect(gDecision->kind() == kindBefore &&
             gDecision->launchContainment() == policyBefore &&
             established.has_value() &&
             established->kind() == ContainmentDecisionKind::Contained &&
             established->launchContainment() == policyBefore,
         "t-r2-01-4: the contained mode is unchanged");
  // Exactly two contained launches (Face, the failed Pose); no fallback and
  // no recovery launch with weaker or no containment.
  expect(after.launches - before.launches == 2 &&
             after.containedLaunches - before.containedLaunches == 2 &&
             after.containedCreateWithoutJobList ==
                 before.containedCreateWithoutJobList,
         "t-r2-01-4: no Pose fallback or retry, and no uncontained launch");
  expect(reached(seam::Point::C3Joined) && reached(seam::Point::NormalReturn) &&
             !reached(seam::Point::HoldEnter) && s.exitAdmitted,
         "t-r2-01-4: ordinary shutdown with a confirmed join, no hold");
  return report(name, countsText(r) + " not-in-job=1 released=1");
#endif
}

// Ordinary Pose latch first, later Face compromise (#589 replacement shape):
// the lane latch never conceals P.
int caseOrdinaryThenFaceCompromise() {
  const char* name = "ordinary-then-face-compromise";
  if (!setupIntegrated(name)) return notApplicable(name);
  SessionFace face(containedFaceConfig());
  face.replaceAtFrame = 15;
  face.replacementUnverified = true;
  SyntheticCapture capture;
  capture.periodMs = 20;
  RunSetup setup;
  setup.frames = 40;
  const RunResult r =
      runCoordinator(setup, face, capture, poseRoute(kScriptExitBeforeReady));
  expect(gControl.laneTerminalAtC0 == LaneTerminalOutcome::OrdinaryFailure,
         "face-compromise: the Pose lane latched OrdinaryFailure first");
  expect(face.replacementIntegrity == HelperLaunchIntegrity::UnverifiedUnresolved,
         "face-compromise: the replacement is classified unresolved");
  expect(face.replacementPolicy == *gDecision->launchContainment(),
         "face-compromise: the replacement keeps the decided policy");
  expect(!integrityIntact(), "face-compromise: P stored");
  expect(r.lines.size() == 15u,
         "face-compromise: the affected frame and every later frame are "
         "suppressed despite the earlier ordinary Pose latch");
  expect(r.status == 1 && integrity_seam::snapshot().releasedChildren == 1,
         "face-compromise: exit 1 after confirmed release");
  return report(name, countsText(r));
}

// Test 61 (E6-D portion): P stored at each of six publication positions.
int caseLpInt(seam::Point position, const char* name, bool frameWritten) {
  if (!setupIntegrated(name)) return notApplicable(name);
  SessionFace face(containedFaceConfig());
  SyntheticCapture capture;
  RunSetup setup;
  setup.frames = 20;
  gControl.injectAt = position;
  gControl.injectFrame = 7;
  gControl.confirmAfterHoldSlices = 3;
  const RunResult r = runCoordinator(setup, face, capture, poseRoute(kScriptNormal));
  const seam::Counters c = seam::counters();
  expect(gControl.injected, std::string(name) + ": injected");
  expect(allLinesComplete(r.lines), std::string(name) + ": no line aborted");
  expect(r.lines.size() == (frameWritten ? 8u : 7u),
         std::string(name) + ": frames 0-6 written; frame 7 " +
             (frameWritten ? "completes (admitted before the store)"
                           : "is discarded"));
  expect(gControl.writtenAfterInject <= 1,
         std::string(name) + ": at most one admitted frame completes after "
                             "the store");
  expect(c.framesAdmitted == static_cast<long long>(r.lines.size()),
         std::string(name) + ": admitted == written");
  expect(r.status == 1 && reached(seam::Point::HoldEnter) &&
             indexOf(seam::Point::HoldExit) < indexOf(seam::Point::NormalReturn),
         std::string(name) + ": EE false holds, then returns 1 after release");
  return report(name, countsText(r));
}

// Ownership hold that never confirms: the process must stay alive (the
// checker's watchdog ends it and observes the hold).
int caseHoldForever() {
  const char* name = "hold-forever";
  if (!setupIntegrated(name)) return notApplicable(name);
  std::atexit(&atexitWitness);
  SessionFace face(containedFaceConfig());
  SyntheticCapture capture;
  RunSetup setup;
  setup.frames = 10;
  gControl.injectAt = seam::Point::WriteBeforeP1;
  gControl.injectFrame = 3;
  gControl.confirmAfterHoldSlices = -1;
  runCoordinator(setup, face, capture, poseRoute(kScriptNormal));
  expect(false, "hold-forever: the coordinator returned without release");
  return report(name, "returned");
}

// Shutdown: deadline exhausted at the given point with EE true -> fast exit.
int caseDeadline(const char* name, seam::Point exhaustAt, bool compromise,
                 const char* poseScript, bool stallCamera, bool fillStderr) {
  if (!setupIntegrated(name)) return notApplicable(name);
  std::atexit(&atexitWitness);
  SessionFace face(containedFaceConfig());
  SyntheticCapture capture;
  capture.exhaustBudgetInStop = stallCamera;
  capture.periodMs = 5;
  RunSetup setup;
  setup.frames = 1000000;
  gControl.stopAtFrame = 5;
  gControl.stopWhenPoseAvailable = true;
  if (!stallCamera) gControl.exhaustBudgetAt = exhaustAt;
  if (compromise) {
    gControl.injectAt = seam::Point::ShutdownT0;
    gControl.confirmAfterHoldSlices = 4;
    // Deterministic C3 on every platform: the Pose thread stays alive
    // (blocked after its completion notification) until the hold begins,
    // so the zero-budget join at C3 is unconfirmed rather than racing the
    // thread's exit. (ee-false-c3 keeps the thread alive by its script.)
    if (exhaustAt != seam::Point::C3) gControl.blockAfterCompletion = true;
  }
  if (fillStderr) {
#ifdef _WIN32
    HANDLE readEnd = nullptr;
    HANDLE writeEnd = nullptr;
    if (CreatePipe(&readEnd, &writeEnd, nullptr, 4096)) {
      SetStdHandle(STD_ERROR_HANDLE, writeEnd);
      DWORD mode = PIPE_READMODE_BYTE | PIPE_NOWAIT;
      SetNamedPipeHandleState(writeEnd, &mode, nullptr, nullptr);
      char block[512];
      std::memset(block, 'x', sizeof(block));
      for (int i = 0; i < 4096; ++i) {
        DWORD written = 0;
        if (!WriteFile(writeEnd, block, sizeof(block), &written, nullptr) ||
            written == 0) {
          break;
        }
      }
      mode = PIPE_READMODE_BYTE | PIPE_WAIT;
      SetNamedPipeHandleState(writeEnd, &mode, nullptr, nullptr);
      rawOut("[mr-event] StderrFull -1\n");
    }
#else
    int fds[2];
    if (pipe(fds) == 0) {
      dup2(fds[1], STDERR_FILENO);
      const int flags = fcntl(STDERR_FILENO, F_GETFL, 0);
      fcntl(STDERR_FILENO, F_SETFL, flags | O_NONBLOCK);
      char block[512];
      std::memset(block, 'x', sizeof(block));
      while (write(STDERR_FILENO, block, sizeof(block)) > 0) {
      }
      fcntl(STDERR_FILENO, F_SETFL, flags);  // blocking again
      rawOut("[mr-event] StderrFull -1\n");
    }
#endif
  }
  runCoordinator(setup, face, capture, poseRoute(poseScript));
  rawOut("[mr-event] Returned -1\n");
  return report(name, "returned");
}

int caseJoinFault(const char* name, bool joinFault, bool blockCompletion) {
  if (!setupIntegrated(name)) return notApplicable(name);
  std::atexit(&atexitWitness);
  SessionFace face(containedFaceConfig());
  SyntheticCapture capture;
  capture.periodMs = 5;
  RunSetup setup;
  setup.frames = 1000000;
  gControl.stopAtFrame = 5;
  gControl.stopWhenPoseAvailable = true;
  gControl.joinFault = joinFault;
  gControl.blockAfterCompletion = blockCompletion;
  if (blockCompletion) {
    // The completion is signaled but the thread is held; the remaining
    // budget is exhausted at C3, so the join cannot confirm termination.
    gControl.exhaustBudgetAt = seam::Point::C3;
    gControl.awaitCompletionAtC2 = true;
  }
  runCoordinator(setup, face, capture, poseRoute(kScriptNormal));
  rawOut("[mr-event] Returned -1\n");
  return report(name, "returned");
}

// Concurrent Pose startup vs. shutdown with a late compromise classification.
int caseLateClassification() {
  const char* name = "late-classification";
  if (!setupIntegrated(name)) return notApplicable(name);
  SessionFace face(containedFaceConfig());
  SyntheticCapture capture;
  RunSetup setup;
  setup.frames = 1000;
  setup.poseUnverified = true;
#ifndef _WIN32
  test_seam::setNextPreExecStall(300, CleanupLane::UpperBody);
#endif
  gControl.stopAtFrame = 0;  // stop observed while the Pose launch is in flight
  const RunResult r = runCoordinator(setup, face, capture, poseRoute(kScriptNormal));
  const integrity_seam::IntegritySnapshot s = integrity_seam::snapshot();
  expect(s.compromisedChildren == 1 && s.releasedChildren == 1,
         "late: the late compromise is recorded and released before return");
  expect(s.exitAdmitted && s.launchesInFlight == 0,
         "late: exit admitted only with no launch in flight");
  expect(r.status == 1, "late: exit 1");
  return report(name, countsText(r));
}

// T-F02-3 / Pose stall: Face never waits for Pose.
int casePoseStall() {
  const char* name = "pose-stall";
  if (!setupIntegrated(name)) return notApplicable(name);
  SessionFace face(containedFaceConfig());
  SyntheticCapture capture;
  capture.periodMs = 10;
  RunSetup setup;
  setup.frames = 60;
  const auto began = Clock::now();
  const RunResult r = runCoordinator(setup, face, capture, poseRoute(kScriptSlow));
  const auto loopMs =
      std::chrono::duration_cast<milliseconds>(Clock::now() - began).count();
  const seam::Counters c = seam::counters();
  expect(static_cast<int>(r.lines.size()) == setup.frames &&
             face.faceOk == setup.frames,
         "stall: every frame tracked and written");
  expect(std::chrono::duration_cast<milliseconds>(face.maxTrack).count() <
             kSlowResultMs,
         "stall: no Face exchange waited for a Pose result");
  expect(c.poseOffers == setup.frames,
         "stall: every frame offered without waiting (gate/mailbox)");
  expect(gFramesPeak.load() <= 3, "stall: at most three live CapturedFrames");
  expect(loopMs < static_cast<long long>(setup.frames) * kSlowResultMs / 2,
         "stall: capture progresses at its own cadence");
  return report(name, countsText(r) + " loopMs=" + std::to_string(loopMs));
}


// ---------------------------------------------------------------------------
// E6-D-R1 (F01): integrated initial Face, Pose, and replacement paths.

// Initial Face compromise (both platforms): unverified membership and an
// unconfirmed release on the Face launch; the registry owns the child.
int caseFaceStartCompromise() {
  const char* name = "face-start-compromise";
  if (!setupIntegrated(name)) return notApplicable(name);
  SessionFace face(containedFaceConfig());
  armUnverifiedMembership(CleanupLane::Face);
  test_seam::setForceNextLaunchFailureCleanupTimeout(CleanupLane::Face);
  SyntheticCapture capture;
  const RunResult r =
      runCoordinator(RunSetup{}, face, capture, poseRoute(kScriptNormal));
  const integrity_seam::IntegritySnapshot s = integrity_seam::snapshot();
  expect(r.status == 1, "face-compromise-start: exit 1");
  expect(capture.starts == 0 && !reached(seam::Point::PoseStarted),
         "face-compromise-start: no Pose worker and no camera");
  expect(r.lines.empty() && r.err.empty(),
         "face-compromise-start: no MotionFrame and no diagnostic");
  expect(!integrityIntact() && s.compromisedChildren == 1 &&
             s.releasedChildren == 1 && s.exitAdmitted,
         "face-compromise-start: return only after the child's confirmed "
         "release");
  expect(indexOf(seam::Point::FaceDirectCleanupReturned) <
                 indexOf(seam::Point::HoldEnter) &&
             reached(seam::Point::HoldExit),
         "face-compromise-start: the direct owner's cleanup precedes the "
         "hold");
  return report(name, countsText(r));
}

// Linux: the initial Face launch fails at READY after a clean exec-status
// EOF and its release is unconfirmed -- a compromise recorded before start()
// returns. Windows: the same READY failure follows affirmed membership and
// is the ordinary Face start failure.
int caseFaceReadyUnresolved() {
  const char* name = "face-ready-unresolved";
  if (!setupIntegrated(name)) return notApplicable(name);
  std::optional<HelperSessionConfig> config = containedFaceConfig();
  if (config) {
    config->extraArgs = {"--session-skip-ready"};
    config->readyTimeoutMs = kShortReadyTimeoutMs;
    config->stopTimeoutMs = kShortStopTimeoutMs;
  }
  SessionFace face(config);
  test_seam::setForceNextLaunchFailureCleanupTimeout(CleanupLane::Face);
  SyntheticCapture capture;
  const RunResult r =
      runCoordinator(RunSetup{}, face, capture, poseRoute(kScriptNormal));
  const integrity_seam::IntegritySnapshot s = integrity_seam::snapshot();
  expect(r.status == 1, "face-ready: exit 1");
  expect(capture.starts == 0 && !reached(seam::Point::PoseStarted) &&
             r.lines.empty(),
         "face-ready: no Pose worker, no camera, no MotionFrame");
#ifdef _WIN32
  expect(integrityIntact() && s.compromisedChildren == 0,
         "face-ready: an affirmed launch's READY failure is ordinary");
  expect(r.err == "Failed to start tracking backend: synthetic-face.\n",
         "face-ready: the existing fixed diagnostic");
#else
  expect(!integrityIntact() && s.compromisedChildren == 1,
         "face-ready: a READY failure with unresolved release is a "
         "compromise (never Verified)");
  expect(r.err.empty(), "face-ready: no diagnostic while EE is false");
  expect(s.releasedChildren == 1 && s.exitAdmitted &&
             reached(seam::Point::HoldExit),
         "face-ready: return only after the child's confirmed release");
#endif
  return report(name, countsText(r));
}

// Linux: the Face session itself retains the compromised child (the launch
// transfer was rejected with the prepared node intact). The registry-only
// hold can never observe its release; the Face backend's existing stop() --
// the direct owner's authorized cleanup -- must run before the hold.
int caseFaceRetainedCompromise() {
  const char* name = "face-retained-compromise";
#ifdef _WIN32
  // Windows: a prepared entry makes the transfer infallible; a retained
  // compromised child is unreachable (helper_process_session.cpp).
  return notApplicable(name);
#else
  if (!setupIntegrated(name)) return notApplicable(name);
  SessionFace face(containedFaceConfig());
  armUnverifiedMembership(CleanupLane::Face);
  test_seam::setForceNextLaunchFailureCleanupTimeout(CleanupLane::Face);
  test_seam::setNextRegistryTransferFault(
      test_seam::RegistryTransferFault::ClaimUnavailable);
  gControl.failAfterHoldSlices = 200;  // 5 s of 25 ms slices
  gControl.holdBoundLabel =
      "face-retained: the direct owner's cleanup precedes the registry-only "
      "hold (the hold never observed the retained child's release)";
  SyntheticCapture capture;
  const long long retainedBefore =
      test_seam::posixLaunchCountersForTest().launchFailuresRetained;
  const RunResult r =
      runCoordinator(RunSetup{}, face, capture, poseRoute(kScriptNormal));
  const integrity_seam::IntegritySnapshot s = integrity_seam::snapshot();
  expect(test_seam::posixLaunchCountersForTest().launchFailuresRetained ==
             retainedBefore + 1,
         "face-retained: the Face session retained the child directly");
  expect(r.status == 1 && r.lines.empty() && r.err.empty(),
         "face-retained: exit 1, no output");
  expect(face.stops == 1 &&
             indexOf(seam::Point::FaceDirectCleanupReturned) <
                 indexOf(seam::Point::HoldEnter),
         "face-retained: the direct owner's cleanup precedes the "
         "registry-only hold");
  expect(!integrityIntact() && s.compromisedChildren == 1 &&
             s.releasedChildren == 1 && s.exitAdmitted,
         "face-retained: the exact witness is released once, by the direct "
         "owner's confirmed reap");
  return report(name, countsText(r) +
                          " holdSlices=" + std::to_string(gControl.holdSlices));
#endif
}

// The Pose launch's READY failure with an unconfirmed release (Linux: a
// compromise, the worker latches ContainmentIntegrityFailure after P;
// Windows: an ordinary Pose failure of an affirmed launch, Face continues).
int casePoseReadyUnresolved() {
  const char* name = "pose-ready-unresolved";
  if (!setupIntegrated(name)) return notApplicable(name);
  SessionFace face(containedFaceConfig());
  SyntheticCapture capture;
  capture.periodMs = 20;
  RunSetup setup;
  setup.frames = 200;
  std::optional<HelperSessionConfig> pose = poseRoute(kScriptHangBeforeReady);
  if (pose) {
    pose->readyTimeoutMs = kShortReadyTimeoutMs;
    pose->stopTimeoutMs = kShortStopTimeoutMs;
  }
  test_seam::setForceNextLaunchFailureCleanupTimeout(CleanupLane::UpperBody);
  const RunResult r = runCoordinator(setup, face, capture, pose);
  const integrity_seam::IntegritySnapshot s = integrity_seam::snapshot();
#ifdef _WIN32
  expect(r.status == 0 && static_cast<int>(r.lines.size()) == setup.frames,
         "pose-ready: Face output continues (an ordinary Pose failure)");
  expect(integrityIntact() && s.compromisedChildren == 0,
         "pose-ready: an affirmed launch's READY failure is ordinary");
#else
  expect(r.status == 1, "pose-ready: exit 1");
  expect(!integrityIntact() && s.compromisedChildren == 1,
         "pose-ready: a READY failure with unresolved release is a "
         "compromise (never Verified)");
  expect(gControl.laneTerminalAtJoin ==
             LaneTerminalOutcome::ContainmentIntegrityFailure,
         "pose-ready: the worker latches ContainmentIntegrityFailure");
  expect(s.releasedChildren == 1 && s.exitAdmitted,
         "pose-ready: return only after the child's confirmed release");
  expect(static_cast<int>(r.lines.size()) < setup.frames &&
             allLinesComplete(r.lines),
         "pose-ready: output stops, no partial line");
#endif
  return report(name, countsText(r));
}

// The #589-shape replacement fails at READY with an unconfirmed release.
int caseReplacementReadyUnresolved() {
  const char* name = "replacement-ready-unresolved";
  if (!setupIntegrated(name)) return notApplicable(name);
  SessionFace face(containedFaceConfig());
  face.replaceAtFrame = 10;
  face.replacementConfig = containedFaceConfig();
  if (face.replacementConfig) {
    face.replacementConfig->extraArgs = {"--session-skip-ready"};
    face.replacementConfig->readyTimeoutMs = kShortReadyTimeoutMs;
    face.replacementConfig->stopTimeoutMs = kShortStopTimeoutMs;
  }
  face.replacementReadyUnresolved = true;
  SyntheticCapture capture;
  capture.periodMs = 10;
  RunSetup setup;
  setup.frames = 30;
  const RunResult r =
      runCoordinator(setup, face, capture, poseRoute(kScriptNormal));
  const integrity_seam::IntegritySnapshot s = integrity_seam::snapshot();
  expect(!face.replacementStarted &&
             face.replacementPolicy == *gDecision->launchContainment(),
         "replacement-ready: one replacement, the decided policy, failed");
#ifdef _WIN32
  expect(face.replacementIntegrity == HelperLaunchIntegrity::Verified &&
             integrityIntact(),
         "replacement-ready: an affirmed launch's READY failure is ordinary");
  expect(r.status == 0 && static_cast<int>(r.lines.size()) == setup.frames,
         "replacement-ready: output continues (Face lost, not integrity)");
#else
  expect(face.replacementIntegrity ==
             HelperLaunchIntegrity::UnverifiedUnresolved,
         std::string("replacement-ready: classified ") +
             integrityName(face.replacementIntegrity) +
             " (never Verified without READY)");
  expect(!integrityIntact() && s.compromisedChildren == 1,
         "replacement-ready: P stored before the replacement returns");
  expect(r.lines.size() == 10u,
         "replacement-ready: the affected frame and every later frame are "
         "suppressed");
  expect(r.status == 1 && s.releasedChildren == 1 && s.exitAdmitted,
         "replacement-ready: exit 1 after confirmed release");
#endif
  return report(name, countsText(r));
}

// ---------------------------------------------------------------------------
// E6-D-R2 (E6-D-R1-F01 exceptional startup exit): an exception escaping the
// READY wait (test_seam::setNextReadyWaitException). The start() scope guard
// classifies a still-unclassified contained launch during unwinding --
// resolving its release first -- before the launch leaves flight; the
// observation hook sees the classification start while the launch is still
// in flight. Windows affirms membership before READY, so the same exception
// leaves a Verified launch with its child still owned by the session.
struct ClassificationProbe {
  int calls = 0;
  bool eligible = true;
  std::size_t inFlight = 0;
};
ClassificationProbe gClassificationProbe;

void onUnverifiedClassification(void*) {
  ++gClassificationProbe.calls;
  gClassificationProbe.eligible = containedExitEligible();
  gClassificationProbe.inFlight = integrity_seam::snapshot().launchesInFlight;
}

void expectAdmissionClosedDuringClassification(const std::string& label) {
#ifdef _WIN32
  expect(gClassificationProbe.calls == 0,
         label + ": Windows classified before READY (no unverified "
                 "classification on the exceptional exit)");
#else
  expect(gClassificationProbe.calls == 1 && !gClassificationProbe.eligible &&
             gClassificationProbe.inFlight == 1,
         label + ": exit admission stays closed until the exceptional "
                 "exit's classification completes");
#endif
}

int caseReadyException(const char* name, bool unresolved) {
  if (!hostHasContainment()) return notApplicable(name);
#ifdef _WIN32
  if (unresolved) return notApplicable(name);
#endif
  HelperProcessCleanupRegistry::instance().disableAutoWorkerForTest();
  const std::optional<HelperSessionConfig> config =
      readyConfig(ReadyChild::Normal, false);
  expect(config.has_value(), std::string(name) + ": authorized config");
  if (!config) return report(name, "config=none");
  test_seam::setUnverifiedClassificationHook(&onUnverifiedClassification,
                                             nullptr);
  test_seam::setNextReadyWaitException(CleanupLane::Face);
  if (unresolved) {
    test_seam::setForceNextLaunchFailureCleanupTimeout(CleanupLane::Face);
  }
  auto session = std::make_unique<HelperProcessSession>(*config, 12);
  bool threw = false;
  try {
    session->start();
  } catch (...) {
    threw = true;
  }
  test_seam::setUnverifiedClassificationHook(nullptr, nullptr);
  const HelperLaunchIntegrity got = session->launchIntegrity();
  const integrity_seam::IntegritySnapshot atReturn = integrity_seam::snapshot();
  const std::string label = "ready-exception";
  expect(threw, label + ": the exception propagates out of start() unchanged");
  expectAdmissionClosedDuringClassification(label);
  expect(atReturn.launchesInFlight == 0,
         label + ": the launch left flight only after its classification");
#ifdef _WIN32
  const HelperLaunchIntegrity expected = HelperLaunchIntegrity::Verified;
#else
  const HelperLaunchIntegrity expected =
      unresolved ? HelperLaunchIntegrity::UnverifiedUnresolved
                 : HelperLaunchIntegrity::UnverifiedReleased;
#endif
  expect(got == expected, label + ": classified " + integrityName(got) +
                              ", expected " + integrityName(expected) +
                              " (the classification established during "
                              "unwinding is kept)");
  std::string extra;
  if (unresolved) {
    expect(!integrityIntact() && atReturn.compromisedChildren == 1 &&
               atReturn.releasedChildren == 0,
           label + ": P and the child's witness are stored before the "
                   "exception leaves start()");
    expect(!containedExitEligible(),
           label + ": EE is false while the compromised child is unresolved");
    expect(pumpUntilReleased(1),
           label + ": the registry entry's confirmed release is recorded");
    expect(containedExitEligible(),
           label + ": EE holds only after the confirmed release");
  } else {
    expect(integrityIntact() && atReturn.compromisedChildren == 0,
           label + ": an exceptional exit with confirmed release (or an "
                   "affirmed launch) keeps P intact");
    expect(containedExitEligible(), label + ": EE holds without a compromise");
  }
  session->stop();  // Windows: the owned child; POSIX: inert (resolved)
  const HelperChildCleanupDisposition disposition =
      session->resolveChildCleanup();
  extra += std::string(" disposition=") +
           helperChildCleanupDispositionLabel(disposition);
  session.reset();
  HelperProcessCleanupRegistry::instance().pump();
  return report(name, std::string("integrity=") + integrityName(got) +
                          " P=" +
                          (integrityIntact() ? "Intact" : "Compromised") +
                          " hookCalls=" +
                          std::to_string(gClassificationProbe.calls) + extra);
}

// The initial Face start throws at READY. With a compromise (Linux: the
// release was not confirmed) the exception never escapes: the existing
// compromise path runs (direct owner's cleanup, hold until release, exit 1).
int caseFaceStartExceptionCompromise() {
  const char* name = "face-start-exception-compromise";
#ifdef _WIN32
  // Windows classifies before READY: an exception at READY cannot leave an
  // unverified child (see face-start-exception-ordinary).
  return notApplicable(name);
#else
  if (!setupIntegrated(name)) return notApplicable(name);
  HelperProcessCleanupRegistry::instance().disableAutoWorkerForTest();
  SessionFace face(containedFaceConfig());
  test_seam::setUnverifiedClassificationHook(&onUnverifiedClassification,
                                             nullptr);
  test_seam::setNextReadyWaitException(CleanupLane::Face);
  test_seam::setForceNextLaunchFailureCleanupTimeout(CleanupLane::Face);
  SyntheticCapture capture;
  RunResult r;
  bool escaped = false;
  try {
    r = runCoordinator(RunSetup{}, face, capture, poseRoute(kScriptNormal));
  } catch (...) {
    escaped = true;
  }
  test_seam::setUnverifiedClassificationHook(nullptr, nullptr);
  const integrity_seam::IntegritySnapshot s = integrity_seam::snapshot();
  expectAdmissionClosedDuringClassification("face-exception");
  expect(!escaped,
         "face-exception: an exception with P compromised never bypasses EE "
         "or the ownership hold (it escaped the coordinator)");
  expect(!integrityIntact() && s.compromisedChildren == 1,
         "face-exception-compromise: the exceptional READY failure with "
         "unresolved release is a compromise");
  if (!escaped) {
    expect(r.status == 1 && r.lines.empty() && r.err.empty(),
           "face-exception-compromise: exit 1, no output");
    expect(capture.starts == 0 && !reached(seam::Point::PoseStarted),
           "face-exception-compromise: no Pose worker and no camera");
    expect(indexOf(seam::Point::FaceDirectCleanupReturned) <
                   indexOf(seam::Point::HoldEnter) &&
               reached(seam::Point::HoldExit),
           "face-exception: the direct owner's cleanup precedes the hold");
    expect(s.releasedChildren == 1 && s.exitAdmitted,
           "face-exception: return only after the child's confirmed release");
  }
  return report(name, countsText(r) + " escaped=" + (escaped ? "yes" : "no"));
#endif
}

// The initial Face start throws at READY with P intact (Linux: release
// confirmed; Windows: an affirmed, Verified launch). The ordinary exception
// propagates unchanged, but only after exit admission.
int caseFaceStartExceptionOrdinary() {
  const char* name = "face-start-exception-ordinary";
  if (!setupIntegrated(name)) return notApplicable(name);
  HelperProcessCleanupRegistry::instance().disableAutoWorkerForTest();
  SessionFace face(containedFaceConfig());
  test_seam::setUnverifiedClassificationHook(&onUnverifiedClassification,
                                             nullptr);
  test_seam::setNextReadyWaitException(CleanupLane::Face);
  SyntheticCapture capture;
  bool escaped = false;
  try {
    runCoordinator(RunSetup{}, face, capture, poseRoute(kScriptNormal));
  } catch (...) {
    escaped = true;
  }
  test_seam::setUnverifiedClassificationHook(nullptr, nullptr);
  const integrity_seam::IntegritySnapshot s = integrity_seam::snapshot();
  expectAdmissionClosedDuringClassification("face-exception");
  expect(escaped,
         "face-exception-ordinary: the ordinary exception propagates "
         "unchanged (integrity intact)");
  expect(integrityIntact() && s.compromisedChildren == 0,
         "face-exception-ordinary: P stays intact");
  expect(reached(seam::Point::FaceStartException) && s.exitAdmitted,
         "face-exception: exit admission is taken before the exception "
         "propagates");
  expect(capture.starts == 0 && !reached(seam::Point::PoseStarted),
         "face-exception-ordinary: no Pose worker and no camera");
  face.stop();  // Windows: the session still owns its Verified child
  HelperProcessCleanupRegistry::instance().pump();
  std::ostringstream text;
  text << "escaped=" << (escaped ? "yes" : "no")
       << " exitAdmitted=" << (s.exitAdmitted ? "yes" : "no")
       << " hookCalls=" << gClassificationProbe.calls;
  return report(name, text.str());
}

// The Pose session's start throws at READY on the worker thread. With a
// compromise the worker latches ContainmentIntegrityFailure (never
// OrdinaryFailure); otherwise the failure stays ordinary and Face continues.
int casePoseStartException(const char* name, bool unresolved) {
#ifdef _WIN32
  if (unresolved) return notApplicable(name);
#endif
  if (!setupIntegrated(name)) return notApplicable(name);
  HelperProcessCleanupRegistry::instance().disableAutoWorkerForTest();
  SessionFace face(containedFaceConfig());
  SyntheticCapture capture;
  capture.periodMs = 20;
  RunSetup setup;
  setup.frames = 200;
  test_seam::setNextReadyWaitException(CleanupLane::UpperBody);
  if (unresolved) {
    test_seam::setForceNextLaunchFailureCleanupTimeout(CleanupLane::UpperBody);
  }
  const RunResult r =
      runCoordinator(setup, face, capture, poseRoute(kScriptNormal));
  const integrity_seam::IntegritySnapshot s = integrity_seam::snapshot();
  if (unresolved) {
    expect(!integrityIntact() && s.compromisedChildren == 1,
           "pose-exception-compromise: the exceptional READY failure with "
           "unresolved release is a compromise");
    expect(gControl.laneTerminalAtJoin ==
               LaneTerminalOutcome::ContainmentIntegrityFailure,
           "pose-exception: a compromised Pose start exception latches "
           "ContainmentIntegrityFailure (never OrdinaryFailure)");
    expect(r.status == 1, "pose-exception-compromise: exit 1");
    expect(s.releasedChildren == 1 && s.exitAdmitted,
           "pose-exception-compromise: return only after the child's "
           "confirmed release");
    expect(static_cast<int>(r.lines.size()) < setup.frames &&
               allLinesComplete(r.lines),
           "pose-exception-compromise: output stops, no partial line");
  } else {
    expect(integrityIntact() && s.compromisedChildren == 0,
           "pose-exception-ordinary: P stays intact");
    expect(gControl.laneTerminalAtC0 == LaneTerminalOutcome::OrdinaryFailure,
           "pose-exception-ordinary: the lane latches OrdinaryFailure");
    expect(r.status == 0 && static_cast<int>(r.lines.size()) == setup.frames,
           "pose-exception-ordinary: Face output continues (lane-local)");
  }
  return report(name, countsText(r));
}

// ---------------------------------------------------------------------------
// E6-D-R1 (F02): T0 is the first end observation. The injected clock
// advances past the whole budget between that observation and shutdown
// entry; C1 must use the deadline derived from the original T0 and fast-exit
// (EE holds). A T0 read at shutdown entry would not reach the deadline.
enum class EndKind { Stop, CaptureFailure, CameraStartFailure, Integrity };

int caseT0(const char* name, EndKind kind) {
  if (!setupIntegrated(name)) return notApplicable(name);
  std::atexit(&atexitWitness);
  SessionFace face(containedFaceConfig());
  SyntheticCapture capture;
  capture.periodMs = 5;
  capture.awaitPoseAvailable = true;
  RunSetup setup;
  setup.frames = 1000000;
  switch (kind) {
    case EndKind::Stop:
      gControl.stopAtFrame = 5;
      gControl.stopWhenPoseAvailable = true;
      break;
    case EndKind::CaptureFailure:
      capture.failAtFrame = 5;
      break;
    case EndKind::CameraStartFailure:
      capture.startOk = false;
      break;
    case EndKind::Integrity:
      gControl.injectAt = seam::Point::WriteBeforeP1;
      gControl.injectFrame = 5;
      gControl.confirmAtEndObserved = true;
      break;
  }
  gControl.exhaustBudgetAt = seam::Point::EndObserved;
  runCoordinator(setup, face, capture, poseRoute(kScriptNormal));
  expect(false,
         std::string(name) +
             ": C1 uses the deadline derived from the first end observation "
             "(the coordinator returned instead of fast-exiting)");
  rawOut("[mr-event] Returned -1\n");
  return report(name, "returned");
}

// ---------------------------------------------------------------------------
// E7a: MotionFrame v2 output (dormant; selected here only).

std::string motionFrameText(const TrackingSample& sample,
                            const PublicUpperBody* upperBody) {
  std::ostringstream out;
  if (upperBody != nullptr) {
    writeMotionFrameV2Json(out, sample, *upperBody);
  } else {
    writeMotionFrameJson(out, sample);
  }
  return out.str();
}

TrackingSample sampleFace(TrackingStatus status) {
  return TrackingSample{1234, status,          0.5, {0.25, -0.5, 1.0},
                        {0.1, -0.2, 0.3},      1.0, 0.75,
                        {-0.125, 0.0625},      0.4, 0.6};
}

// The public mapping over real E3 slot snapshots at explicit times, and the
// v2 writer. The checker parses every emitted line with the shared public
// parser and compares its state with the label.
int caseV2Mapping() {
  const char* name = "v2-mapping";
  using State = PublicUpperBodyState;
  constexpr std::uint32_t kLane = PoseLaneWorker::kFirstLaneGeneration;
  constexpr std::int64_t kMs = 1000000;
  constexpr std::int64_t kRead = 5000 * kMs;
  UpperBodyRegionCounters counters;

  const auto emit = [](const char* label, const PublicUpperBody& region,
                       TrackingStatus face) {
    rawOut(std::string("[mr-v2] ") + label + " " +
           motionFrameText(sampleFace(face), &region));
  };
  const auto check = [&](const std::string& what,
                         const std::optional<PublicUpperBody>& got,
                         State state, const char* label, std::uint64_t id = 0,
                         int ageMs = 0) {
    expect(got.has_value() && got->state == state &&
               got->observationId == id && got->ageMs == ageMs,
           "v2-mapping: " + what);
    if (got) emit(label, *got, TrackingStatus::Tracking);
    return got;
  };
  const auto observation = [&](std::uint64_t sequence, std::int64_t readNs,
                               RegionDetection detection) {
    UpperBodyObservation o;
    o.laneGeneration = kLane;
    o.captureSequence = sequence;
    o.captureReadDoneNs = readNs;
    o.completedNs = readNs;
    o.detection = detection;
    if (detection != RegionDetection::NoDetection) {
      o.parts[0] = UnitDirection3{0.6, 0.0, 0.8};
      o.parts[1] = UnitDirection3{0.0, -1.0, 0.0};
      o.parts[2] = UnitDirection3{0.0, 0.0, 1.0};
    }
    if (detection == RegionDetection::Observed) {
      o.parts[3] = UnitDirection3{-0.6, -0.8, 0.0};
      o.parts[4] = UnitDirection3{-1.0, 0.0, 0.0};
    }
    return o;
  };

  UpperBodyObservationSlot slot =
      *UpperBodyObservationSlot::create(UpperBodySchedulePolicy::nominal(),
                                        kLane);
  PublicUpperBodyMapper mapper;
  const auto at = [&](std::int64_t nowNs) {
    const UpperBodyConsumption snapshot = slot.consume(nowNs, counters);
    return mapper.map(snapshot, snapshot.terminalOutcome, kLane);
  };
  const auto publish = [&](const UpperBodyObservation& o) {
    expect(slot.publish(o, o.completedNs, counters) == PublishResult::Replaced,
           "v2-mapping: fixture record published");
  };

  // Lane lifecycle before any record.
  check("NotStarted is unavailable", at(kRead), State::Unavailable,
        "unavailable");
  slot.markStarting();
  check("Starting is unavailable", at(kRead), State::Unavailable,
        "unavailable");
  slot.markAvailable();
  check("Available without a record is unobserved", at(kRead),
        State::Unobserved, "unobserved");

  // Identity and age of one retained observation. The id is a session counter,
  // not the capture sequence.
  publish(observation(41, kRead, RegionDetection::Observed));
  const auto first = check("age 0, first id is 1", at(kRead), State::Observed,
                           "observed", 1, 0);
  check("ages are floored to whole milliseconds", at(kRead + 2 * kMs - 1),
        State::Observed, "observed", 1, 1);
  check("a contended snapshot is unobserved",
        mapper.map(std::nullopt, LaneTerminalOutcome::None, kLane),
        State::Unobserved, "unobserved");
  const auto last = check("400 ms exactly is published with the same id",
                          at(kRead + 400 * kMs), State::Observed, "observed", 1,
                          400);
  check("400 ms + 1 ns is unobserved", at(kRead + 400 * kMs + 1),
        State::Unobserved, "unobserved");
  if (first && last) {
    bool same = true;
    for (std::size_t i = 0; i < kPublicUpperBodyPartCount; ++i) {
      same = same && first->parts[i] && last->parts[i] &&
             first->parts[i]->x == last->parts[i]->x &&
             first->parts[i]->y == last->parts[i]->y &&
             first->parts[i]->z == last->parts[i]->z;
    }
    expect(same, "v2-mapping: a repeated observation keeps its parts");
    // Face Lost never invalidates the body.
    emit("observed", *first, TrackingStatus::Lost);
  }

  // Missing parts and no detection.
  const std::int64_t second = kRead + 500 * kMs;
  publish(observation(50, second, RegionDetection::PartialObserved));
  const auto partial = check("a partial observation takes the next id",
                             at(second + 7 * kMs), State::Partial, "partial", 2,
                             7);
  expect(partial && partial->parts[0] && partial->parts[1] &&
             partial->parts[2] && !partial->parts[3] && !partial->parts[4],
         "v2-mapping: missing parts stay missing");
  publish(observation(51, second + 200 * kMs, RegionDetection::NoDetection));
  check("no detection is a current observation", at(second + 201 * kMs),
        State::NoDetection, "no_detection", 3, 1);

  // Defensive rows: values never escape an invalid record, and it consumes no
  // id.
  publish(observation(52, second + 400 * kMs, RegionDetection::Observed));
  const UpperBodyConsumption good =
      slot.consume(second + 400 * kMs, counters);
  UpperBodyConsumption altered = good;
  altered.record->laneGeneration = kLane + 1;
  check("another lane generation is unobserved",
        mapper.map(altered, LaneTerminalOutcome::None, kLane),
        State::Unobserved, "unobserved");
  altered = good;
  altered.record->parts[1] = UnitDirection3{0.0, -0.5, 0.0};
  check("a malformed record is unobserved, never renormalized",
        mapper.map(altered, LaneTerminalOutcome::None, kLane),
        State::Unobserved, "unobserved");
  altered = good;
  altered.freshness = RegionFreshness::InconsistentTime;
  check("inconsistent time is unobserved",
        mapper.map(altered, LaneTerminalOutcome::None, kLane),
        State::Unobserved, "unobserved");
  check("rejected snapshots consume no id",
        mapper.map(good, LaneTerminalOutcome::None, kLane), State::Observed,
        "observed", 4, 0);
  altered = good;
  altered.record->captureSequence = 51;
  check("an older record is unobserved",
        mapper.map(altered, LaneTerminalOutcome::None, kLane),
        State::Unobserved, "unobserved");
  altered = good;
  altered.laneStatus = LaneStatus::Failed;
  altered.availability = RegionAvailability::Failed;
  check("a failed status without a latch is failed",
        mapper.map(altered, LaneTerminalOutcome::None, kLane), State::Failed,
        "failed");
  expect(!mapper.map(good, LaneTerminalOutcome::ContainmentIntegrityFailure,
                     kLane) &&
             !mapper.map(std::nullopt,
                         LaneTerminalOutcome::ContainmentIntegrityFailure,
                         kLane),
         "v2-mapping: an integrity failure has no public state");

  // The public bound is min(E, 400 ms), not the policy expiry alone.
  for (const std::uint32_t rateHz : {1u, 10u}) {
    const std::int64_t boundMs = rateHz == 1 ? 400 : 200;
    UpperBodyObservationSlot other = *UpperBodyObservationSlot::create(
        *UpperBodySchedulePolicy::fromRateHz(rateHz), kLane);
    other.markStarting();
    other.markAvailable();
    const UpperBodyObservation o =
        observation(1, kRead, RegionDetection::Observed);
    expect(other.publish(o, kRead, counters) == PublishResult::Replaced,
           "v2-mapping: fixture record published");
    PublicUpperBodyMapper fresh;
    const auto mapAt = [&](std::int64_t nowNs) {
      return fresh.map(other.consume(nowNs, counters),
                       LaneTerminalOutcome::None, kLane);
    };
    const std::string rate = std::to_string(rateHz) + " Hz";
    check(rate + ": published at the bound", mapAt(kRead + boundMs * kMs),
          State::Observed, "observed", 1, static_cast<int>(boundMs));
    check(rate + ": unobserved 1 ns after the bound",
          mapAt(kRead + boundMs * kMs + 1), State::Unobserved, "unobserved");
    other.beginStopping();
    check(rate + ": a stopped lane without a failure is unavailable",
          mapAt(kRead), State::Unavailable, "unavailable");
  }

  // Ordinary failure is sticky through contention and cleanup.
  slot.fail(LaneFailureKind::OrdinaryFailure, counters);
  check("an ordinary failure is failed", at(second + 401 * kMs), State::Failed,
        "failed");
  check("contention after a failure stays failed",
        mapper.map(std::nullopt, LaneTerminalOutcome::OrdinaryFailure, kLane),
        State::Failed, "failed");
  slot.beginStopping();
  check("stopping after a failure stays failed", at(second + 402 * kMs),
        State::Failed, "failed");
  slot.finishStopping(LaneStopDisposition::ConfirmedRelease);
  check("a stopped failed lane stays failed", at(second + 403 * kMs),
        State::Failed, "failed");

  // Writer: v1 bytes are pinned; v2 repeats them and appends upperBody.
  const std::string v1 =
      motionFrameText(sampleFace(TrackingStatus::Tracking), nullptr);
  const std::string v1Golden =
      "{\"schemaVersion\":1,\"timestampMs\":1234,\"source\":\"native\","
      "\"tracking\":{\"status\":\"tracking\",\"confidence\":0.500000},"
      "\"face\":{\"position\":{\"x\":0.250000,\"y\":-0.500000,"
      "\"z\":1.000000},\"rotation\":{\"pitch\":0.100000,\"yaw\":-0.200000,"
      "\"roll\":0.300000}},\"eyes\":{\"leftOpen\":1.000000,"
      "\"rightOpen\":0.750000,\"gaze\":{\"x\":-0.125000,\"y\":0.062500}},"
      "\"mouth\":{\"open\":0.400000,\"smile\":0.600000}}\n";
  expect(v1 == v1Golden, "v2-mapping: v1 output bytes are unchanged");
  std::string expected = v1Golden.substr(0, v1Golden.size() - 2) +
                         ",\"upperBody\":{\"state\":\"unobserved\"}}\n";
  expected.replace(expected.find(":1,"), 3, ":2,");
  PublicUpperBody region;
  region.state = State::Unobserved;
  expect(motionFrameText(sampleFace(TrackingStatus::Tracking), &region) ==
             expected,
         "v2-mapping: v2 keeps every v1 field byte for byte");

  // Directions at the edge of the protocol's numeric rules survive the text
  // round trip (six decimals would round them out of V-HEMI or V-DIR).
  region = PublicUpperBody{};
  region.state = State::Partial;
  region.observationId = 1;
  region.parts[0] = Vector3{1e-7, 1.0, 0.0};
  region.parts[1] = Vector3{0.0, -0.99900000001, 0.0};
  emit("partial", region, TrackingStatus::Tracking);

  // A near-worst-case line: extreme timestamp and id, every Face value at its
  // widest clamped text, and long exponent-form direction components.
  TrackingSample widest{std::numeric_limits<long long>::min(),
                        TrackingStatus::NotStarted,
                        1.0,
                        {-1.0, -1.0, -1.0},
                        {-1.0, -1.0, -1.0},
                        1.0,
                        1.0,
                        {-1.0, -1.0},
                        1.0,
                        1.0};
  region = PublicUpperBody{};
  region.state = State::Observed;
  region.observationId = 9007199254740991ull;
  region.ageMs = 400;
  region.parts.fill(Vector3{-1.2345678901234567e-10, -0.99999999999999989,
                            -1.2345678901234567e-10});
  region.parts[0]->x = 1.2345678901234567e-10;
  const std::string wide = motionFrameText(widest, &region);
  expect(wide.size() <= 2048,
         "v2-mapping: the widest frame fits the 2048-byte transport limit");
  rawOut("[mr-v2] observed " + wide);
  return report(name, "widest=" + std::to_string(wide.size()));
}

// The real coordinator, Pose worker, and contained helpers with v2 selected.
// The checker verifies the parsed sequence (identity, age, repeated parts).
int caseV2Output() {
  const char* name = "v2-output";
  if (!setupIntegrated(name)) return notApplicable(name);
  SessionFace face(containedFaceConfig());
  face.loseFromFrame = 40;
  SyntheticCapture capture;
  capture.periodMs = 10;
  capture.awaitPoseAvailable = true;
  RunSetup setup;
  setup.frames = 100;
  gFlipVersionAtFrame = 5;
  const RunResult r =
      runCoordinator(setup, face, capture, poseRoute(kScriptNormal));
  expect(r.status == 0 && static_cast<int>(r.lines.size()) == setup.frames &&
             allLinesComplete(r.lines),
         "v2-output: one complete line per captured frame");
  expect(seam::counters().faceExchanges == setup.frames &&
             seam::counters().poseOffers == setup.frames,
         "v2-output: no additional Face exchange or Pose offer");
  for (const std::string& line : r.lines) {
    expect(line.rfind("{\"schemaVersion\":2,", 0) == 0,
           "v2-output: the version is fixed for the session");
  }
  expect(reached(seam::Point::C3Joined) && !reached(seam::Point::HoldEnter),
         "v2-output: normal shutdown");
  return report(name, countsText(r));
}

int caseV2PoseFailure() {
  const char* name = "v2-pose-failure";
  if (!setupIntegrated(name)) return notApplicable(name);
  SessionFace face(containedFaceConfig());
  SyntheticCapture capture;
  capture.periodMs = 20;
  RunSetup setup;
  setup.frames = 50;
  const RunResult r =
      runCoordinator(setup, face, capture, poseRoute(kScriptExitBeforeReady));
  expect(r.status == 0 && static_cast<int>(r.lines.size()) == setup.frames &&
             face.faceOk == setup.frames,
         "v2-pose-failure: Face output continues for every frame");
  expect(!r.lines.empty() &&
             r.lines.back().find("\"upperBody\":{\"state\":\"failed\"}") !=
                 std::string::npos,
         "v2-pose-failure: an ordinary Pose failure is published as failed");
  expect(integrityIntact(), "v2-pose-failure: never a compromise");
  return report(name, countsText(r));
}

// #673: the bounded Pose report of the integrated route.
class RecordingDiagnosticsSink final : public PoseDiagnosticsSink {
 public:
  explicit RecordingDiagnosticsSink(bool accept) : accept_(accept) {}
  bool tryWriteLine(const char* line, std::size_t length) noexcept override {
    lines.emplace_back(line, length);
    at.push_back(controlledClock(nullptr));
    if (refuseRecoveryLines > 0 && lines.back().rfind("[pose-recovery]", 0) == 0) {
      --refuseRecoveryLines;
      return false;
    }
    return accept_;
  }
  int refuseRecoveryLines = 0;  // #676
  std::vector<std::string> lines;
  std::vector<std::int64_t> at;  // on the coordinator's clock (nanoseconds)

 private:
  const bool accept_;
};

bool contains(const std::string& text, const std::string& part) {
  return text.find(part) != std::string::npos;
}

// The Pose worker has handled every offered frame and is waiting for the next
// one, so it cannot hold the observation slot: a snapshot now is uncontended.
bool awaitIdlePoseWorker() {
  UpperBodyFrameMailbox& box = gControl.worker->testOnlyMailbox();
  const auto deadline = Clock::now() + milliseconds(kWaitMs);
  while (box.testOnlyHasPending() || box.testOnlyWaitingTakers() != 1) {
    if (Clock::now() >= deadline) return false;
    std::this_thread::sleep_for(milliseconds(1));
  }
  return true;
}

int casePoseDiagnostics() {
  const char* name = "pose-diagnostics";
  if (!setupIntegrated(name)) return notApplicable(name);
  SessionFace face(containedFaceConfig());
  SyntheticCapture capture;
  capture.periodMs = 25;
  capture.awaitPoseAvailable = true;
  RecordingDiagnosticsSink sink(true);
  RunSetup setup;
  setup.frames = 100;  // at least 2.5 s
  setup.poseDiagnostics = &sink;

  // R1 F02: the first four frames share the record of frame 0 and report one
  // frame each. A fixed lane clock makes their ages exact, and the snapshot of
  // frame 2 finds the slot held by another thread. (45 ms is never seen.)
  constexpr long long kAgeFrames = 4;
  constexpr long long kContendedFrame = 2;
  constexpr std::int64_t kAgesNs[kAgeFrames] = {0, 30000000, 45000000,
                                                60000000};
  std::atomic<std::int64_t> laneClock{0};
  std::int64_t recordCaptureNs = 0;
  std::atomic<bool> slotHeld{false};
  std::thread holder;
  bool idle = true;
  gControl.laneClockNs = &laneClock;
  gControl.step = [&](seam::Point point, long long frame) {
    if (point == seam::Point::IterationBoundary && frame < kAgeFrames) {
      gControl.clockOffsetNs.fetch_add(1000000000);  // the next report is due
    } else if (point == seam::Point::FaceTrackReturned && frame == 0) {
      idle = awaitIdlePoseWorker() && idle;  // so that its offer is accepted
      recordCaptureNs = capture.lastReadDoneNs;
      laneClock.store(recordCaptureNs);
    } else if (point == seam::Point::WriteAfterP1 && frame < kAgeFrames) {
      // The 5 Hz grid offers none of the next three frames; on a slow host a
      // later one is ahead of the lane clock and is never dispatched.
      idle = awaitIdlePoseWorker() && idle;
      laneClock.store(recordCaptureNs + kAgesNs[frame]);
      if (frame == kContendedFrame) {
        holder = std::thread([&] {
          std::lock_guard<std::mutex> lock(
              gControl.worker->testOnlySlot().testOnlyMutex());
          slotHeld.store(true);
          const auto deadline = Clock::now() + milliseconds(kWaitMs);
          while (slotHeld.load() && Clock::now() < deadline) {
            std::this_thread::sleep_for(milliseconds(1));
          }
        });
        while (!slotHeld.load()) {
          std::this_thread::sleep_for(milliseconds(1));
        }
      }
    } else if (point == seam::Point::WriteAfterSnapshot &&
               frame == kContendedFrame) {
      slotHeld.store(false);
      holder.join();
    } else if (point == seam::Point::IterationBoundary && frame == kAgeFrames) {
      laneClock.store(0);  // the steady clock for the rest of the run
    } else if (point == seam::Point::WriteAfterP1 && frame >= setup.frames / 2) {
      // The last report's frame reads an uncontended slot, so it has an age.
      idle = awaitIdlePoseWorker() && idle;
    }
  };
  const RunResult r =
      runCoordinator(setup, face, capture, poseRoute(kScriptNormal));
  gControl.step = nullptr;
  gControl.laneClockNs = nullptr;
  expect(idle, "fixture: the Pose worker becomes idle");
  expect(r.status == 0 && static_cast<int>(r.lines.size()) == setup.frames &&
             allLinesComplete(r.lines) && r.err.empty(),
         "pose-diagnostics: MotionFrame output and stderr are unchanged");
  expect(sink.lines.size() >= kAgeFrames + 2,
         "pose-diagnostics: a report while running");
  bool spaced = true;
  for (std::size_t i = 1; i < sink.at.size(); ++i) {
    spaced = spaced && sink.at[i] - sink.at[i - 1] >= 990000000;
  }
  expect(spaced, "pose-diagnostics: at most one report per second");
  bool safe = true;
  for (const std::string& line : sink.lines) {
    safe = safe && line.rfind("[pose-diag] v=1 lane=", 0) == 0 &&
           endsWith(line, " end\n") && line.find('\n') == line.size() - 1 &&
           line.size() <= kPoseDiagnosticsMaxLineBytes &&
           !contains(line, LVK_E6_MARKER_ROOT) && !contains(line, "\"");
  }
  expect(safe, "pose-diagnostics: every report is one bounded grammar line");
  const std::string first = sink.lines.empty() ? "" : sink.lines.front();
  expect(contains(first, " lane=available reason=none frames=1 ") &&
             contains(first, " frame-interval=-/-/- ") &&
             contains(first, " observation-interval=-/-/- "),
         "pose-diagnostics: the first report leaves unmeasured values "
         "unavailable");
  const std::string last = sink.lines.empty() ? "" : sink.lines.back();
  expect(!contains(last, " observed=0 ") && !contains(last, " offered=0 ") &&
             contains(last, " partial=0 no-detection=0 "),
         "pose-diagnostics: observations are counted");
  expect(!last.empty() && !contains(last, "-/"),
         "pose-diagnostics: every duration was measured in a healthy run");

  std::vector<std::string> aged = sink.lines;
  aged.resize(kAgeFrames);
  expect(contains(aged[0], " snapshot-contention=0 ") &&
             contains(aged[0], " observation-age=0/0/0 end"),
         "pose-diagnostics age: a measured zero is 0");
  expect(contains(aged[1], " snapshot-contention=0 ") &&
             contains(aged[1], " observation-age=30/15/30 end"),
         "pose-diagnostics age: a valid observation has its current age");
  expect(contains(aged[2], " snapshot-contention=1 ") &&
             contains(aged[2], " observation-age=-/15/30 end"),
         "pose-diagnostics age: a contended snapshot leaves the current age "
         "unavailable and keeps the mean and maximum");
  expect(contains(aged[3], " snapshot-contention=1 ") &&
             contains(aged[3], " observation-age=60/30/60 end"),
         "pose-diagnostics age: the next snapshot restores the current age");
  const auto workerPart = [](const std::string& line) {
    const std::size_t from = line.find(" capture-dispatch=");
    const std::size_t to = line.find(" observation-age=");
    return from < to && to != std::string::npos ? line.substr(from, to - from)
                                                : std::string();
  };
  expect(contains(workerPart(aged[1]), " capture-dispatch=0/0/0 exchange=0/0/0 ") &&
             workerPart(aged[2]) == workerPart(aged[1]) &&
             workerPart(aged[3]) == workerPart(aged[1]),
         "pose-diagnostics age: the worker's aggregates stay intact");
  return report(name, "reports=" + std::to_string(sink.lines.size()));
}

int casePoseDiagnosticsFailure() {
  const char* name = "pose-diagnostics-failure";
  if (!setupIntegrated(name)) return notApplicable(name);
  SessionFace face(containedFaceConfig());
  SyntheticCapture capture;
  capture.periodMs = 25;
  RecordingDiagnosticsSink sink(false);  // the reader never keeps up
  RunSetup setup;
  setup.frames = 90;
  setup.poseDiagnostics = &sink;
  const RunResult r =
      runCoordinator(setup, face, capture, poseRoute(kScriptExitBeforeReady));
  expect(r.status == 0 && static_cast<int>(r.lines.size()) == setup.frames &&
             face.faceOk == setup.frames,
         "pose-diagnostics-failure: Face output continues for every frame");
  bool spaced = sink.lines.size() >= 2;
  for (std::size_t i = 1; i < sink.at.size(); ++i) {
    spaced = spaced && sink.at[i] - sink.at[i - 1] >= 990000000;
  }
  expect(spaced,
         "pose-diagnostics-failure: a refused report is not retried per frame");
  // This fixture's exiting child prints its static-teardown event before EOF,
  // which is not a protocol line: exactly that is the session's category.
  const std::string last = sink.lines.empty() ? "" : sink.lines.back();
  expect(contains(last, " lane=failed reason=malformed-message ") &&
             contains(last, " dispatched=0 completed=0 ") &&
             contains(last,
                      " exchange=-/-/- result-wait=-/-/- inference=-/-/- ") &&
             contains(last, " observation-age=-/-/- end"),
         "pose-diagnostics-failure: the failed lane, its reason, and no "
         "measured value");
  return report(name, "reports=" + std::to_string(sink.lines.size()));
}

// #676: bounded Pose recovery inside one unchanged camera and Face session.
// The lines of each kind, checked for the shared bounds of the private channel.
struct RecoveryReports {
  std::vector<std::string> pose;
  std::vector<std::string> recovery;
};

RecoveryReports recoveryReports(const RecordingDiagnosticsSink& sink,
                                const std::string& name) {
  RecoveryReports out;
  bool bounded = true;
  std::int64_t lastSlot = std::numeric_limits<std::int64_t>::min();
  for (std::size_t i = 0; i < sink.lines.size(); ++i) {
    const std::string& line = sink.lines[i];
    const bool recovery = line.rfind("[pose-recovery] v=1 state=", 0) == 0;
    bounded = bounded &&
              (recovery || line.rfind("[pose-diag] v=1 lane=", 0) == 0) &&
              endsWith(line, " end\n") && line.find('\n') == line.size() - 1 &&
              line.size() <= kPoseDiagnosticsMaxLineBytes &&
              !contains(line, LVK_E6_MARKER_ROOT) && !contains(line, "\"");
    if (recovery) {
      // At most one, directly before the report of its own slot.
      bounded = bounded && i + 1 < sink.lines.size() &&
                sink.lines[i + 1].rfind("[pose-diag] ", 0) == 0;
    } else {
      bounded = bounded && (lastSlot == std::numeric_limits<std::int64_t>::min() ||
                            sink.at[i] - lastSlot >= 990000000);
      lastSlot = sink.at[i];
    }
    (recovery ? out.recovery : out.pose).push_back(line);
  }
  expect(bounded, name + ": at most one bounded recovery line, in the slot of "
                         "a Pose report");
  return out;
}

std::string upperBodyState(const std::string& line) {
  const std::string key = "\"upperBody\":{\"state\":\"";
  const std::size_t at = line.find(key);
  if (at == std::string::npos) return std::string();
  const std::size_t from = at + key.size();
  return line.substr(from, line.find('"', from) - from);
}

std::optional<HelperSessionConfig> timeoutPoseRoute() {
  std::optional<HelperSessionConfig> config = poseRoute(kScriptTimeoutThird);
  if (config) config->resultTimeoutMs = 300;
  return config;
}

// One timeout, one replacement after the real one-second delay, and tracking
// again, while Face, the camera, and the MotionFrame output never notice.
int casePoseRecovery() {
  const char* name = "pose-recovery";
  if (!setupIntegrated(name)) return notApplicable(name);
  SessionFace face(containedFaceConfig());
  SyntheticCapture capture;
  capture.periodMs = 20;
  capture.awaitPoseAvailable = true;
  RecordingDiagnosticsSink sink(true);
  RunSetup setup;
  setup.frames = 2000;  // a bound; the case stops long before
  setup.poseDiagnostics = &sink;
  long long resumedFrames = 0;
  std::int64_t failedAtNs = 0;
  std::int64_t admittedAtNs = 0;
  gControl.workerStep = [&](PoseLaneTestPoint point,
                            const PoseLaneTestContext& context) {
    if (point == PoseLaneTestPoint::AfterExchange && !context.outcome->ok) {
      failedAtNs = steadyClockNanoseconds(Clock::now());
    } else if (point == PoseLaneTestPoint::BeforeAdmission) {
      admittedAtNs = steadyClockNanoseconds(Clock::now());
      makeNextPoseChildrenHealthy();
    }
  };
  gControl.step = [&](seam::Point point, long long) {
    if (point != seam::Point::IterationBoundary) return;
    gControl.clockOffsetNs.fetch_add(1000000000);  // a report for every frame
    // Longer than the first session lived: three requests at 5 Hz.
    if (gControl.worker->latestDiagnostics().recovery.recovered > 0 &&
        ++resumedFrames == 50) {
      gControl.stop = 1;
    }
  };
  const RunResult r = runCoordinator(setup, face, capture, timeoutPoseRoute());
  gControl.step = nullptr;
  gControl.workerStep = nullptr;
  const long long frames = static_cast<long long>(r.lines.size());
  expect(r.status == 0 && frames < setup.frames && allLinesComplete(r.lines) &&
             r.err.empty(),
         "pose-recovery: the session runs on and stops normally");
  expect(face.starts == 1 && face.stops == 1 && face.faceOk == frames &&
             capture.starts == 1 && capture.stops == 1,
         "pose-recovery: one Face session and one camera session throughout");
  expect(admittedAtNs - failedAtNs >= 1000000000,
         "pose-recovery: the replacement waits its real delay");
  long long before = 0;
  long long during = 0;
  long long after = 0;
  bool ordered = true;
  for (const std::string& line : r.lines) {
    const std::string state = upperBodyState(line);
    if (state == "observed") {
      ++(during == 0 ? before : after);
    } else if (state == "unavailable") {
      ordered = ordered && before > 0 && after == 0;
      ++during;
    } else {
      ordered = ordered && state == "unobserved";
    }
  }
  expect(before > 0 && after > 0 && ordered,
         "pose-recovery: observed, then unavailable, then observed again; "
         "never failed");
  expect(during >= 10,
         "pose-recovery: Face frames are written throughout the recovery");
  expect(std::chrono::duration_cast<milliseconds>(face.maxTrack).count() < 1000,
         "pose-recovery: no Face exchange waited for the recovery");
  expect(gFramesPeak.load() <= 3,
         "pose-recovery: at most three live CapturedFrames");

  const RecoveryReports reports = recoveryReports(sink, name);
  bool lanes = true;
  for (const std::string& line : reports.pose) {
    lanes = lanes && contains(line, " reason=none ") &&
            (contains(line, " lane=available ") ||
             contains(line, " lane=starting "));
  }
  expect(lanes, "pose-recovery: the Pose report shows a lane starting again, "
                "never a failure");
  const std::vector<std::string>& recovery = reports.recovery;
  expect(recovery.size() >= 2 && recovery.size() <= 3 &&
             recovery.front() ==
                 "[pose-recovery] v=1 state=backoff attempt=1 limit=3 "
                 "failure=result-timeout timeouts=1 launched=0 recovered=0 "
                 "resets=0 end\n" &&
             recovery.back() ==
                 "[pose-recovery] v=1 state=recovered attempt=1 limit=3 "
                 "failure=result-timeout timeouts=1 launched=1 recovered=1 "
                 "resets=0 end\n",
         "pose-recovery: the recovery is reported once per change");
  expect(gControl.laneTerminalAtJoin == LaneTerminalOutcome::None &&
             integrityIntact() &&
             integrity_seam::snapshot().compromisedChildren == 0,
         "pose-recovery: no terminal outcome and no compromise");
  expect(reached(seam::Point::C3Joined) && !reached(seam::Point::HoldEnter) &&
             !reached(seam::Point::FastExit),
         "pose-recovery: normal shutdown");
  return report(name, countsText(r) + " unavailable=" + std::to_string(during));
}

// Every session times out: three replacements, then the terminal failure.
int casePoseRecoveryExhausted() {
  const char* name = "pose-recovery-exhausted";
  if (!setupIntegrated(name)) return notApplicable(name);
  SessionFace face(containedFaceConfig());
  SyntheticCapture capture;
  capture.periodMs = 20;
  capture.awaitPoseAvailable = true;
  RecordingDiagnosticsSink sink(true);
  sink.refuseRecoveryLines = 1;
  RunSetup setup;
  setup.frames = 2000;  // a bound; the case stops long before
  setup.poseDiagnostics = &sink;
  std::atomic<std::int64_t> laneClock{0};  // the offset clock
  gControl.laneClockNs = &laneClock;
  long long failedFrames = 0;
  gControl.step = [&](seam::Point point, long long) {
    if (point != seam::Point::IterationBoundary) return;
    gControl.clockOffsetNs.fetch_add(1000000000);  // a report for every frame
    if (gControl.worker->statusMirror() == LaneStatus::Recovering) {
      gLaneOffsetNs.fetch_add(100000000);
      gControl.worker->testOnlyMailbox().testOnlyWake();
    }
    if (gControl.worker->terminalOutcomeMirror() != LaneTerminalOutcome::None &&
        ++failedFrames == 30) {
      gControl.stop = 1;
    }
  };
  const RunResult r = runCoordinator(setup, face, capture, timeoutPoseRoute());
  gControl.step = nullptr;
  gControl.laneClockNs = nullptr;
  const long long frames = static_cast<long long>(r.lines.size());
  expect(r.status == 0 && frames < setup.frames && allLinesComplete(r.lines),
         "pose-recovery-exhausted: the session runs on and stops normally");
  expect(face.starts == 1 && face.faceOk == frames && capture.starts == 1,
         "pose-recovery-exhausted: Face tracks every frame of one camera session");
  long long failed = 0;
  int outages = 0;
  bool sticky = true;
  std::string previous;
  for (const std::string& line : r.lines) {
    const std::string state = upperBodyState(line);
    failed += state == "failed" ? 1 : 0;
    sticky = sticky && (previous != "failed" || state == "failed");
    outages += state == "unavailable" && previous != "unavailable" ? 1 : 0;
    previous = state;
  }
  expect(outages == 3 && failed >= 29 && sticky,
         "pose-recovery-exhausted: three recoveries, then failed until the end");
  const RecoveryReports reports = recoveryReports(sink, name);
  expect(reports.recovery.size() >= 8 &&
             reports.recovery[0] == reports.recovery[1] &&
             reports.recovery[1] != reports.recovery[2],
         "pose-recovery-exhausted: a refused recovery line is offered once more");
  expect(!reports.recovery.empty() &&
             reports.recovery.back() ==
                 "[pose-recovery] v=1 state=exhausted attempt=3 limit=3 "
                 "failure=result-timeout timeouts=4 launched=3 recovered=3 "
                 "resets=0 end\n",
         "pose-recovery-exhausted: the exhausted budget is reported");
  expect(!reports.pose.empty() &&
             contains(reports.pose.back(),
                      " lane=failed reason=result-timeout "),
         "pose-recovery-exhausted: the Pose report keeps the failure reason");
  expect(gControl.laneTerminalAtJoin == LaneTerminalOutcome::OrdinaryFailure &&
             integrityIntact() && reached(seam::Point::C3Joined) &&
             !reached(seam::Point::HoldEnter),
         "pose-recovery-exhausted: an ordinary failure and a normal shutdown");
  return report(name, countsText(r) + " failed=" + std::to_string(failed));
}

// The session ends while a replacement waits for a delay that never elapses.
int casePoseRecoveryStop() {
  const char* name = "pose-recovery-stop";
  if (!setupIntegrated(name)) return notApplicable(name);
  SessionFace face(containedFaceConfig());
  SyntheticCapture capture;
  capture.periodMs = 20;
  capture.awaitPoseAvailable = true;
  RunSetup setup;
  setup.frames = 2000;  // a bound; the case stops long before
  std::atomic<std::int64_t> laneClock{0};
  gControl.laneClockNs = &laneClock;
  gControl.workerStep = [&](PoseLaneTestPoint point, const PoseLaneTestContext&) {
    if (point == PoseLaneTestPoint::BeforeBackoff) {
      laneClock.store(steadyClockNanoseconds(Clock::now()));
    }
  };
  Clock::time_point stoppedAt{};
  std::uint64_t launched = 1;
  PoseRecoveryState state = PoseRecoveryState::Idle;
  gControl.step = [&](seam::Point point, long long) {
    if (point == seam::Point::IterationBoundary &&
        gControl.worker->testOnlyMailbox().testOnlyDueWaits() > 0) {
      gControl.stop = 1;
    } else if (point == seam::Point::ShutdownT0) {
      stoppedAt = Clock::now();
    } else if (point == seam::Point::C3Joined) {
      launched = gControl.worker->latestDiagnostics().recovery.launched;
      state = gControl.worker->latestDiagnostics().recovery.state;
    }
  };
  const RunResult r = runCoordinator(setup, face, capture, timeoutPoseRoute());
  const auto shutdownMs = std::chrono::duration_cast<milliseconds>(
                              Clock::now() - stoppedAt)
                              .count();
  gControl.step = nullptr;
  gControl.workerStep = nullptr;
  gControl.laneClockNs = nullptr;
  expect(r.status == 0 && allLinesComplete(r.lines) &&
             static_cast<long long>(r.lines.size()) < setup.frames,
         "pose-recovery-stop: the stop ends the session normally");
  expect(state == PoseRecoveryState::Backoff && launched == 0 &&
             gControl.laneTerminalAtJoin == LaneTerminalOutcome::None,
         "pose-recovery-stop: the pending replacement is never launched");
  expect(shutdownMs < multiRegionShutdownBudgetMs() / 2,
         "pose-recovery-stop: the delay does not hold up the shutdown");
  expect(face.stops == 1 && capture.stops == 1 &&
             reached(seam::Point::C3Joined) &&
             reached(seam::Point::NormalReturn) &&
             !reached(seam::Point::C3NotJoined) &&
             !reached(seam::Point::HoldEnter),
         "pose-recovery-stop: the worker is joined within the budget");
  return report(name, countsText(r));
}

int usage() {
  std::cerr << "usage: lvk-multi-region-coordinator-smoke <synthetic-helper> "
               "--case <name>\n";
  return 2;
}

}  // namespace

int main(int argc, char** argv) {
  if (argc == 7 && std::string(argv[1]) == "-B") {
    return runPoseChild(argv);
  }
  if (argc != 4 || std::string(argv[2]) != "--case") return usage();
  gHarness.self = selfExecutablePath();
  gHarness.syntheticHelper = argv[1];
  if (gHarness.self.empty()) {
    std::cerr << kFailPrefix << "fixture: own executable path\n";
    return 1;
  }
  const std::string name = argv[3];
  if (name.rfind("v2-", 0) == 0 || name == "pose-recovery" ||
      name == "pose-recovery-exhausted") {
    gOutputVersion = MotionFrameOutputVersion::V2;
  }
  using P = seam::Point;
  using I = HelperLaunchIntegrity;
  int status = 2;
  if (name == "activation") status = caseActivation();
  else if (name == "ee-admission") status = caseEeAdmission();
  else if (name == "class-verified")
    status = caseClassification({"class-verified", true, false, false, false,
                                 false, I::Verified, false});
  else if (name == "class-not-contained")
    status = caseClassification({"class-not-contained", false, false, false,
                                 false, false, I::NotContained, false});
  else if (name == "class-before-child")
    status = caseClassification({"class-before-child", true, false, false,
                                 false, true, I::FailedBeforeChild, false});
  else if (name == "class-unverified-released")
    status = caseClassification({"class-unverified-released", true, true,
                                 false, false, false, I::UnverifiedReleased,
                                 false});
  else if (name == "class-unverified-unresolved")
    status = caseClassification({"class-unverified-unresolved", true, true,
                                 true, false, false, I::UnverifiedUnresolved,
                                 true});
  else if (name == "class-unverified-unknown")
    status = caseClassification({"class-unverified-unknown", true, true, true,
                                 true, false, I::UnverifiedUnknown, true});
  else if (name == "class-ready-eof-no-ready")
    status = caseReady({"class-ready-eof-no-ready", ReadyChild::ExitBeforeReady,
                        false, false, false, false, I::UnverifiedReleased});
  else if (name == "class-ready-verified")
    status = caseReady({"class-ready-verified", ReadyChild::Normal, false,
                        false, false, false, I::Verified});
  else if (name == "class-ready-fail-released")
    status = caseReady({"class-ready-fail-released", ReadyChild::SkipReady,
                        false, false, false, false, I::UnverifiedReleased});
  else if (name == "class-ready-fail-unresolved")
    status = caseReady({"class-ready-fail-unresolved", ReadyChild::SkipReady,
                        true, false, false, false, I::UnverifiedUnresolved});
  else if (name == "class-ready-fail-unknown")
    status = caseReady({"class-ready-fail-unknown", ReadyChild::SkipReady, true,
                        true, false, true, I::UnverifiedUnknown});
  else if (name == "class-descriptor-unverified")
    status = caseReady({"class-descriptor-unverified", ReadyChild::Normal, true,
                        false, true, true, I::UnverifiedUnresolved});
  else if (name == "class-ready-pending-admission")
    status = caseReadyPendingAdmission();
  else if (name == "face-start-compromise") status = caseFaceStartCompromise();
  else if (name == "face-ready-unresolved") status = caseFaceReadyUnresolved();
  else if (name == "face-retained-compromise")
    status = caseFaceRetainedCompromise();
  else if (name == "pose-ready-unresolved") status = casePoseReadyUnresolved();
  else if (name == "replacement-ready-unresolved")
    status = caseReplacementReadyUnresolved();
  else if (name == "class-ready-exception-released")
    status = caseReadyException("class-ready-exception-released", false);
  else if (name == "class-ready-exception-unresolved")
    status = caseReadyException("class-ready-exception-unresolved", true);
  else if (name == "face-start-exception-compromise")
    status = caseFaceStartExceptionCompromise();
  else if (name == "face-start-exception-ordinary")
    status = caseFaceStartExceptionOrdinary();
  else if (name == "pose-start-exception-compromise")
    status = casePoseStartException("pose-start-exception-compromise", true);
  else if (name == "pose-start-exception-ordinary")
    status = casePoseStartException("pose-start-exception-ordinary", false);
  else if (name == "t0-stop") status = caseT0("t0-stop", EndKind::Stop);
  else if (name == "t0-capture-failure")
    status = caseT0("t0-capture-failure", EndKind::CaptureFailure);
  else if (name == "t0-camera-start-failure")
    status = caseT0("t0-camera-start-failure", EndKind::CameraStartFailure);
  else if (name == "t0-integrity")
    status = caseT0("t0-integrity", EndKind::Integrity);
  else if (name == "startup-order") status = caseStartupOrder();
  else if (name == "face-start-failure") status = caseFaceStartFailure();
  else if (name == "camera-start-failure") status = caseCameraStartFailure();
  else if (name == "capture-failure") status = caseCaptureFailure();
  else if (name == "pose-ordinary-failure") status = casePoseOrdinaryFailure();
  else if (name == "pose-compromise") status = casePoseCompromise(name.c_str());
  else if (name == "pose-not-in-job") status = casePoseNotInJob();
  else if (name == "ordinary-then-face-compromise")
    status = caseOrdinaryThenFaceCompromise();
  else if (name == "lp-int-before-p1")
    status = caseLpInt(P::WriteBeforeP1, "lp-int-before-p1", false);
  else if (name == "lp-int-after-p1")
    status = caseLpInt(P::WriteAfterP1, "lp-int-after-p1", false);
  else if (name == "lp-int-after-snapshot")
    status = caseLpInt(P::WriteAfterSnapshot, "lp-int-after-snapshot", false);
  else if (name == "lp-int-after-serialize")
    status = caseLpInt(P::WriteAfterSerialize, "lp-int-after-serialize", false);
  else if (name == "lp-int-after-p2")
    status = caseLpInt(P::WriteAfterP2, "lp-int-after-p2", true);
  else if (name == "lp-int-after-flush")
    status = caseLpInt(P::WriteAfterFlush, "lp-int-after-flush", true);
  else if (name == "hold-forever") status = caseHoldForever();
  else if (name == "deadline-c1")
    status = caseDeadline("deadline-c1", P::C1, false, kScriptNormal, false, false);
  else if (name == "deadline-c2-camera-blocked")
    status = caseDeadline("deadline-c2-camera-blocked", P::C2, false,
                          kScriptNormal, true, false);
  else if (name == "deadline-c3-join-timeout")
    status = caseDeadline("deadline-c3-join-timeout", P::C3, false,
                          kScriptIgnoreStop, false, false);
  else if (name == "deadline-full-stderr")
    status = caseDeadline("deadline-full-stderr", P::C1, false, kScriptNormal,
                          false, true);
  else if (name == "ee-false-c1")
    status = caseDeadline("ee-false-c1", P::C1, true, kScriptNormal, false, false);
  else if (name == "ee-false-c2")
    status = caseDeadline("ee-false-c2", P::C2, true, kScriptNormal, false, false);
  else if (name == "ee-false-c3")
    status = caseDeadline("ee-false-c3", P::C3, true, kScriptIgnoreStop, false,
                          false);
  else if (name == "join-error") status = caseJoinFault("join-error", true, false);
  else if (name == "completion-not-termination")
    status = caseJoinFault("completion-not-termination", false, true);
  else if (name == "late-classification") status = caseLateClassification();
  else if (name == "pose-stall") status = casePoseStall();
  else if (name == "v2-mapping") status = caseV2Mapping();
  else if (name == "v2-output") status = caseV2Output();
  else if (name == "v2-pose-failure") status = caseV2PoseFailure();
  else if (name == "pose-diagnostics") status = casePoseDiagnostics();
  else if (name == "pose-diagnostics-failure")
    status = casePoseDiagnosticsFailure();
  else if (name == "pose-recovery-stop") status = casePoseRecoveryStop();
  else if (name == "pose-recovery") status = casePoseRecovery();
  else if (name == "pose-recovery-exhausted")
    status = casePoseRecoveryExhausted();
  else if (name == "v2-pose-compromise")
    status = casePoseCompromise(name.c_str());
  else if (name == "v2-lp-int-before-p1")
    status = caseLpInt(P::WriteBeforeP1, name.c_str(), false);
  else if (name == "v2-lp-int-after-serialize")
    status = caseLpInt(P::WriteAfterSerialize, name.c_str(), false);
  else return usage();
  std::cout.flush();
  return status;
}
