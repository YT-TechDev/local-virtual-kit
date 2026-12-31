// v0.16.0 Phase E / E5 (dormant, AL-0): native Pose lane worker
// qualification.
//
// Usage:
//   lvk-pose-lane-worker-smoke <synthetic-helper> --case <name>
//
// Every case runs in its own process (the E0d containment decision is
// process-wide and final); tools/check-native-pose-lane-worker.mjs runs each
// one under a finite watchdog. Component cases drive the mailbox and the
// synchronized slot directly. Integrated cases establish the real E0d
// decision, build the real E4c Pose route configuration with this executable
// as the route "interpreter" (a self-exec, synthetic-only Pose child: it reads
// the private LVKF packet, computes the real FNV-1a32 checksum, and answers
// with a private poseResult line), and run the real worker, session, registry,
// and containment launch. No camera, OpenCV, model, network, or MotionFrame.
//
// Output: one summary line on stdout per case,
//   [pose-lane-worker] case=<name> ok checks=<n> <key>=<value> ...
// and "[pose-lane-worker-smoke] FAILED: <label>" lines on stderr for failed
// assertions. Exit 0 (pass), 1 (failed assertion), 3 (not applicable on this
// host). No path, pid, handle, frame byte, or helper output is ever printed.

#include "captured_frame.h"
#include "containment_setup.h"
#include "helper_frame_packet.h"
#include "helper_message.h"
#include "helper_process_cleanup_registry.h"
#include "helper_process_session.h"
#include "containment_integrity.h"
#include "mediapipe_helper_route_config.h"
#include "pose_lane_worker.h"
#include "pose_recovery_policy.h"
#include "region_fusion.h"

#include <algorithm>
#include <atomic>
#include <cerrno>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <functional>
#include <iostream>
#include <memory>
#include <mutex>
#include <optional>
#include <random>
#include <set>
#include <sstream>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#else
#include <dirent.h>
#include <sys/wait.h>
#include <unistd.h>
#endif

namespace {

using namespace lvk::tracker;
using Clock = std::chrono::steady_clock;
using std::chrono::milliseconds;

constexpr const char* kFailPrefix = "[pose-lane-worker-smoke] FAILED: ";
constexpr const char* kReportPrefix = "[pose-lane-worker] ";
constexpr int kExitNotApplicable = 3;

// Bounded waits used by every case (watchdogs inside the smoke; the checker
// adds an outer one).
constexpr int kWaitMs = 20000;
constexpr int kShortWaitMs = 5000;

// ---------------------------------------------------------------------------
// Assertions (thread-safe: hooks run on the worker thread).

std::mutex gExpectMutex;
long long gChecks = 0;
long long gFailures = 0;

void expect(bool condition, const std::string& label) {
  std::lock_guard<std::mutex> lock(gExpectMutex);
  ++gChecks;
  if (!condition) {
    ++gFailures;
    std::cerr << kFailPrefix << label << "\n";
  }
}

// ---------------------------------------------------------------------------
// Frame lifetime accounting. Each CapturedFrame is owned by exactly one
// holder, and every FrameRef handed out aliases that holder, so the holder's
// destructor runs exactly when the CapturedFrame is destroyed (on whichever
// thread releases the last reference). Thread-safe; E1's single-threaded
// test seam is not used.

std::atomic<long long> gFramesLive{0};
std::atomic<long long> gFramesPeak{0};
std::atomic<long long> gFramesCreated{0};
std::atomic<long long> gFramesDestroyed{0};
std::mutex gDestroyedMutex;
std::set<std::uint64_t> gDestroyedSequences;

struct FrameHolder {
  FrameRef inner;
  std::uint64_t sequence = 0;
  ~FrameHolder() {
    {
      std::lock_guard<std::mutex> lock(gDestroyedMutex);
      gDestroyedSequences.insert(sequence);
    }
    gFramesDestroyed.fetch_add(1);
    gFramesLive.fetch_sub(1);
  }
};

constexpr std::uint32_t kFrameWidth = 8;
constexpr std::uint32_t kFrameHeight = 6;

FrameRef makeFrame(std::uint64_t sequence, std::int64_t readDoneNs,
                   long long legacyTimestampMs) {
  std::vector<std::uint8_t> pixels(
      static_cast<std::size_t>(kFrameWidth) * kFrameHeight * 3u);
  for (std::size_t i = 0; i < pixels.size(); ++i) {
    pixels[i] = static_cast<std::uint8_t>((i + sequence) & 0xFF);
  }
  CaptureIdentity identity;
  identity.captureSeq = sequence;
  identity.captureReadDoneNs = readDoneNs;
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
  holder->sequence = sequence;
  const long long live = gFramesLive.fetch_add(1) + 1;
  gFramesCreated.fetch_add(1);
  long long peak = gFramesPeak.load();
  while (live > peak && !gFramesPeak.compare_exchange_weak(peak, live)) {
  }
  const CapturedFrame* frame = holder->inner.get();
  return FrameRef(holder, frame);
}

bool frameDestroyed(std::uint64_t sequence) {
  std::lock_guard<std::mutex> lock(gDestroyedMutex);
  return gDestroyedSequences.count(sequence) != 0;
}

// ---------------------------------------------------------------------------
// Synchronization helpers (bounded).

class Event {
 public:
  void signal() {
    {
      std::lock_guard<std::mutex> lock(mutex_);
      set_ = true;
    }
    cv_.notify_all();
  }
  bool wait(int timeoutMs) {
    std::unique_lock<std::mutex> lock(mutex_);
    return cv_.wait_for(lock, milliseconds(timeoutMs), [this] { return set_; });
  }
  bool isSet() {
    std::lock_guard<std::mutex> lock(mutex_);
    return set_;
  }

 private:
  std::mutex mutex_;
  std::condition_variable cv_;
  bool set_ = false;
};

template <typename Predicate>
bool waitUntil(Predicate predicate, int timeoutMs) {
  const auto deadline = Clock::now() + milliseconds(timeoutMs);
  while (!predicate()) {
    if (Clock::now() >= deadline) {
      return predicate();
    }
    std::this_thread::sleep_for(milliseconds(1));
  }
  return true;
}

std::int64_t steadyNow() { return steadyClockNanoseconds(Clock::now()); }

struct TestClock {
  std::atomic<std::int64_t> now{0};
};

std::int64_t testClockNow(void* context) noexcept {
  return static_cast<TestClock*>(context)->now.load(std::memory_order_acquire);
}

// ---------------------------------------------------------------------------
// Snapshot audit (Phase C-R2 section 7.2 coherence; T-R2-05-7 invariant).

bool coherent(const UpperBodyConsumption& c) {
  const bool hasRecord = c.record.has_value();
  if (hasRecord && c.laneStatus != LaneStatus::Available) return false;
  if (hasRecord != (c.detection != RegionDetection::None)) return false;
  if (c.availability != regionAvailabilityFromLaneStatus(c.laneStatus)) {
    return false;
  }
  if ((c.laneStatus == LaneStatus::NotStarted ||
       c.laneStatus == LaneStatus::Starting ||
       c.laneStatus == LaneStatus::Available ||
       c.laneStatus == LaneStatus::Recovering) &&
      c.terminalOutcome != LaneTerminalOutcome::None) {
    return false;
  }
  if (hasRecord && c.record->laneGeneration != c.laneGeneration) return false;
  if (c.usablePartMask != 0) {
    if (!hasRecord) return false;
    if (c.freshness != RegionFreshness::Fresh &&
        c.freshness != RegionFreshness::Retained) {
      return false;
    }
    if ((c.usablePartMask & ~presentUpperBodyPartMask(*c.record)) != 0) {
      return false;
    }
  }
  return true;
}

struct SnapshotAudit {
  long long checked = 0;
  long long violations = 0;
  void check(const std::optional<UpperBodyConsumption>& snapshot) {
    if (!snapshot) return;
    ++checked;
    if (!coherent(*snapshot)) ++violations;
  }
};

// ---------------------------------------------------------------------------
// Fixed synthetic content.

UpperBodyObservation observedObservation(std::uint64_t sequence,
                                         std::int64_t readDoneNs,
                                         std::int64_t completedNs) {
  UpperBodyObservation o;
  o.laneGeneration = PoseLaneWorker::kFirstLaneGeneration;
  o.captureSequence = sequence;
  o.captureReadDoneNs = readDoneNs;
  o.completedNs = completedNs;
  o.detection = RegionDetection::Observed;
  o.parts[0] = UnitDirection3{1.0, 0.0, 0.0};
  o.parts[1] = UnitDirection3{0.0, -1.0, 0.0};
  o.parts[2] = UnitDirection3{0.0, 0.0, 1.0};
  o.parts[3] = UnitDirection3{0.0, -1.0, 0.0};
  o.parts[4] = UnitDirection3{-1.0, 0.0, 0.0};
  return o;
}

// ---------------------------------------------------------------------------
// Self-exec synthetic Pose child.
//
// createMediaPipePoseHelperRouteConfig() yields
//   <interpreter> -B <script> --model-asset-path <model>
//       --native-fnv-library-path <library>
// This executable is the interpreter; the script marker selects a mode. The
// marker, model, and library paths are compared as text only and never
// opened or loaded.

#ifdef _WIN32
#define LVK_E5_MARKER_ROOT "C:\\lvk-e5-synthetic\\"
#else
#define LVK_E5_MARKER_ROOT "/lvk-e5-synthetic/"
#endif
constexpr const char* kScriptNormal = LVK_E5_MARKER_ROOT "e5-normal.py";
constexpr const char* kScriptSlow = LVK_E5_MARKER_ROOT "e5-slow.py";
constexpr const char* kScriptExitBeforeReady =
    LVK_E5_MARKER_ROOT "e5-exit-before-ready.py";
constexpr const char* kScriptFailOnSecond =
    LVK_E5_MARKER_ROOT "e5-fail-on-second.py";
constexpr const char* kScriptIgnoreStop = LVK_E5_MARKER_ROOT "e5-ignore-stop.py";
// #673: one unsuccessful first exchange each.
constexpr const char* kScriptNoResult = LVK_E5_MARKER_ROOT "e5-no-result.py";
constexpr const char* kScriptMalformed = LVK_E5_MARKER_ROOT "e5-malformed.py";
constexpr const char* kScriptAckMismatch =
    LVK_E5_MARKER_ROOT "e5-ack-mismatch.py";
constexpr const char* kScriptStderrFlood =
    LVK_E5_MARKER_ROOT "e5-stderr-flood.py";
// #676: answers like the normal child, but a frame's legacy timestamp can
// also select a fault (kTsNoResult and later), and a replacement launch can be
// told not to become ready (kReplacementVariable).
constexpr const char* kScriptFaultByFrame =
    LVK_E5_MARKER_ROOT "e5-fault-by-frame.py";
constexpr const char* kReplacementVariable = "LVK_E5_REPLACEMENT";
constexpr const char* kModelMarker = LVK_E5_MARKER_ROOT "pose.task";

constexpr int kSlowResultMs = 500;
constexpr int kIgnoreStopMaxLingerMs = 120000;

// Legacy timestamps select the child's answer (mod 10).
constexpr long long kTsObserved = 5000001;
constexpr long long kTsPartial = 5000002;
constexpr long long kTsNoDetection = 5000003;
constexpr long long kTsNoInference = 5000004;  // observed, no inferenceMs
// kScriptFaultByFrame only.
constexpr long long kTsNoResult = 5000005;
constexpr long long kTsMalformed = 5000006;
constexpr long long kTsExit = 5000007;
constexpr long long kTsStderrFlood = 5000008;
constexpr long long kTsAckMismatch = 5000009;
constexpr long long kTsOversized = 5000010;

// What the next replacement child does before READY: "exit", "silent",
// "slow", or empty. Inherited by the child; read by nothing else.
void setReplacementMode(const char* mode) {
#ifdef _WIN32
  SetEnvironmentVariableA(kReplacementVariable, *mode == '\0' ? nullptr : mode);
#else
  if (*mode == '\0') {
    unsetenv(kReplacementVariable);
  } else {
    setenv(kReplacementVariable, mode, 1);
  }
#endif
}

std::string replacementMode() {
#ifdef _WIN32
  char buffer[32];
  const DWORD length = GetEnvironmentVariableA(
      kReplacementVariable, buffer, static_cast<DWORD>(sizeof(buffer)));
  return length > 0 && length < sizeof(buffer) ? std::string(buffer, length)
                                               : std::string();
#else
  const char* value = std::getenv(kReplacementVariable);
  return value != nullptr ? value : "";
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
  if (!valid) {
    return kInvalidFrameHandle;
  }
  return reinterpret_cast<HANDLE>(static_cast<std::intptr_t>(raw));
}

bool readExactFrameBytes(FrameHandle handle, std::uint8_t* buffer,
                         std::size_t length) {
  std::size_t readTotal = 0;
  while (readTotal < length) {
    DWORD chunk = 0;
    const DWORD toRead = static_cast<DWORD>(length - readTotal);
    if (!ReadFile(handle, buffer + readTotal, toRead, &chunk, nullptr) ||
        chunk == 0) {
      return false;
    }
    readTotal += chunk;
  }
  return true;
}
#else
using FrameHandle = int;
const FrameHandle kInvalidFrameHandle = -1;

FrameHandle resolveFrameHandle() { return 3; }

bool readExactFrameBytes(FrameHandle handle, std::uint8_t* buffer,
                         std::size_t length) {
  std::size_t readTotal = 0;
  while (readTotal < length) {
    const ssize_t chunk = read(handle, buffer + readTotal, length - readTotal);
    if (chunk > 0) {
      readTotal += static_cast<std::size_t>(chunk);
      continue;
    }
    if (chunk < 0 && errno == EINTR) {
      continue;
    }
    return false;
  }
  return true;
}
#endif

bool extractSignedField(const std::string& line, const std::string& key,
                        long long& out) {
  const std::string token = "\"" + key + "\":";
  const std::size_t position = line.find(token);
  if (position == std::string::npos) {
    return false;
  }
  errno = 0;
  char* end = nullptr;
  const char* begin = line.c_str() + position + token.size();
  const long long value = std::strtoll(begin, &end, 10);
  if (end == begin || errno == ERANGE) {
    return false;
  }
  out = value;
  return true;
}

void writeLine(const std::string& line) {
  std::cout << line << "\n";
  std::cout.flush();
}

const char* const kObservedParts =
    "{\"shoulderLine\":{\"x\":1.000000,\"y\":0.000000,\"z\":0.000000},"
    "\"leftUpperArm\":{\"x\":0.000000,\"y\":-1.000000,\"z\":0.000000},"
    "\"leftForearm\":{\"x\":0.000000,\"y\":0.000000,\"z\":1.000000},"
    "\"rightUpperArm\":{\"x\":0.000000,\"y\":-1.000000,\"z\":0.000000},"
    "\"rightForearm\":{\"x\":-1.000000,\"y\":0.000000,\"z\":0.000000}}";

const char* const kPartialParts =
    "{\"shoulderLine\":{\"x\":1.000000,\"y\":0.000000,\"z\":0.000000},"
    "\"rightUpperArm\":{\"x\":0.000000,\"y\":-1.000000,\"z\":0.000000}}";

bool endsWithText(const std::string& value, const std::string& suffix) {
  return value.size() >= suffix.size() &&
         value.compare(value.size() - suffix.size(), suffix.size(), suffix) ==
             0;
}

int runChild(char** argv) {
  if (std::string(argv[3]) != "--model-asset-path" ||
      std::string(argv[4]) != kModelMarker ||
      std::string(argv[5]) != "--native-fnv-library-path" ||
      !endsWithText(argv[6], kMediaPipeHelperNativeFnvLibraryFileName)) {
    return 2;
  }
  const std::string script = argv[2];
  const bool slow = script == kScriptSlow;
  const bool failOnSecond = script == kScriptFailOnSecond;
  const bool ignoreStop = script == kScriptIgnoreStop;
  if (script == kScriptExitBeforeReady) {
    return 1;
  }
  const bool noResult = script == kScriptNoResult;
  const bool malformed = script == kScriptMalformed;
  const bool ackMismatch = script == kScriptAckMismatch;
  const bool stderrFlood = script == kScriptStderrFlood;
  const bool faultByFrame = script == kScriptFaultByFrame;
  if (!slow && !failOnSecond && !ignoreStop && !noResult && !malformed &&
      !ackMismatch && !stderrFlood && !faultByFrame && script != kScriptNormal) {
    return 2;
  }
  if (faultByFrame) {
    const std::string mode = replacementMode();
    if (mode == "exit") return 1;
    if (mode == "silent") {
      std::string ignored;
      while (std::getline(std::cin, ignored)) {
      }
      return 0;
    }
    if (mode == "slow") {
      std::this_thread::sleep_for(milliseconds(kSlowResultMs));
    }
  }
  const FrameHandle frameHandle = resolveFrameHandle();
  if (frameHandle == kInvalidFrameHandle) {
    return 1;
  }
  writeLine(std::string("{\"type\":\"ready\",\"schemaVersion\":1,\"source\":\"") +
            kMediaPipePoseLandmarkerReadySource + "\"}");

  long long received = 0;
  std::string line;
  while (std::getline(std::cin, line)) {
    if (!line.empty() && line.back() == '\r') {
      line.pop_back();
    }
    if (line.empty()) {
      continue;
    }
    if (line.find("\"type\":\"stop\"") != std::string::npos) {
      if (ignoreStop) {
        // Never acknowledge; outlive stdin EOF until terminated (bounded so
        // an uncontained leak could never be permanent).
        while (std::getline(std::cin, line)) {
        }
        std::this_thread::sleep_for(milliseconds(kIgnoreStopMaxLingerMs));
        return 0;
      }
      writeLine(
          "{\"type\":\"stopping\",\"schemaVersion\":1,\"reason\":"
          "\"session-stop\"}");
      writeLine(
          "{\"type\":\"stopped\",\"schemaVersion\":1,\"reason\":"
          "\"session-stop\"}");
      return 0;
    }
    if (line.find("\"type\":\"request\"") == std::string::npos) {
      continue;
    }
    long long requestId = 0;
    long long ts = 0;
    if (!extractSignedField(line, "requestId", requestId) ||
        !extractSignedField(line, "frameTimestampMs", ts)) {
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
    if (failOnSecond && received == 2) {
      return 1;  // exits with the request outstanding (ChildExit)
    }
    if (slow) {
      std::this_thread::sleep_for(milliseconds(kSlowResultMs));
    }
    const long long fault = faultByFrame ? ts : 0;
    if (fault == kTsExit) {
      return 1;
    }
    if (noResult || fault == kTsNoResult) {
      continue;
    }
    if (malformed || fault == kTsMalformed) {
      writeLine("not a pose result");
      continue;
    }
    if (fault == kTsOversized) {
      writeLine(std::string(kHelperMaxLineBytes + 1, 'x'));
      continue;
    }
    if (stderrFlood || fault == kTsStderrFlood) {
      std::cerr << std::string(kHelperOpaqueStderrMaxBytes + 1, 's');
      std::cerr.flush();
      continue;
    }
    const std::uint32_t checksum =
        fnv1a32(payload.data(), payload.size()) +
        (ackMismatch || fault == kTsAckMismatch ? 1u : 0u);
    const std::string ack = "{\"sequence\":" + std::to_string(requestId) +
                            ",\"payloadBytes\":" +
                            std::to_string(payload.size()) +
                            ",\"checksum\":" + std::to_string(checksum) + "}";
    std::string outcome = "observed";
    std::string parts = kObservedParts;
    if (ts % 10 == 2) {
      outcome = "partialObserved";
      parts = kPartialParts;
    } else if (ts % 10 == 3) {
      outcome = "noDetection";
      parts.clear();
    }
    std::string response =
        "{\"type\":\"poseResult\",\"schemaVersion\":1,\"requestId\":" +
        std::to_string(requestId) +
        ",\"frameTimestampMs\":" + std::to_string(ts) + ",\"outcome\":\"" +
        outcome + "\"";
    if (!parts.empty()) {
      response += ",\"parts\":" + parts;
    }
    response += ",\"frameAck\":" + ack;
    if (ts % 10 != 4) {
      response += ",\"diag\":{\"inferenceMs\":" + std::to_string(received) +
                  ".000}";
    }
    response += "}";
    writeLine(response);
  }
  return 0;
}

// ---------------------------------------------------------------------------
// Parent fixtures.

std::string selfExecutablePath() {
#ifdef _WIN32
  char buffer[MAX_PATH * 4];
  const DWORD length =
      GetModuleFileNameA(nullptr, buffer, static_cast<DWORD>(sizeof(buffer)));
  if (length == 0 || length >= sizeof(buffer)) {
    return std::string();
  }
  return std::string(buffer, length);
#else
  char buffer[4096];
  const ssize_t length = readlink("/proc/self/exe", buffer, sizeof(buffer) - 1);
  if (length <= 0) {
    return std::string();
  }
  return std::string(buffer, static_cast<std::size_t>(length));
#endif
}

struct Harness {
  std::string self;
  std::string syntheticHelper;
};

std::optional<HelperSessionConfig> poseRoute(const Harness& h,
                                             const char* script) {
  const std::optional<std::string> library =
      resolveMediaPipeHelperNativeFnvLibraryPath();
  if (!library) {
    return std::nullopt;
  }
  MediaPipeHelperRouteConfigInput input;
  input.pythonInterpreterPath = h.self;
  input.helperScriptPath = script;
  input.modelAssetPath = kModelMarker;
  input.nativeFnvLibraryPath = *library;
  return createMediaPipePoseHelperRouteConfig(input);
}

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

std::unique_ptr<PoseLaneWorker> createWorker(
    const ContainmentDecision& decision, const Harness& h, const char* script,
    const std::string& label,
    const UpperBodySchedulePolicy& policy = UpperBodySchedulePolicy::nominal()) {
  const std::optional<HelperSessionConfig> config = poseRoute(h, script);
  expect(config.has_value(), label + ": Pose route configuration");
  if (!config) {
    return nullptr;
  }
  PoseLaneWorker::CreateResult created =
      PoseLaneWorker::create(decision, *config, policy);
  expect(created.worker != nullptr &&
             created.refusal == PoseLaneWorkerRefusal::None,
         label + ": worker created under a Contained decision");
  return std::move(created.worker);
}

bool waitStatus(PoseLaneWorker& worker, LaneStatus status,
                const std::string& label) {
  const bool reached = waitUntil(
      [&] { return worker.statusMirror() == status; }, kWaitMs);
  expect(reached, label);
  return reached;
}

bool stopAndJoin(PoseLaneWorker& worker, const std::string& label) {
  worker.requestStop();
  const bool done =
      worker.waitForCompletion(Clock::now() + milliseconds(kWaitMs));
  expect(done, label + ": completion signaled after stop");
  const PoseLaneJoinResult joined = worker.timedJoin(milliseconds(kWaitMs));
  expect(joined == PoseLaneJoinResult::Joined,
         label + ": OS thread termination confirmed by timed join");
  return joined == PoseLaneJoinResult::Joined;
}

bool isAccepted(const std::optional<MailboxOfferOutcome>& outcome) {
  return outcome && (*outcome == MailboxOfferOutcome::Accepted ||
                     *outcome == MailboxOfferOutcome::AcceptedDisplacingPending);
}

// Real-clock capture: offers fresh frames until the grid gate offers one and
// the mailbox accepts it. Returns its capture sequence, or 0.
std::uint64_t offerUntilAccepted(PoseLaneWorker& worker,
                                 std::uint64_t& nextSequence,
                                 long long legacyTimestampMs,
                                 SnapshotAudit& audit) {
  const auto deadline = Clock::now() + milliseconds(kWaitMs);
  while (Clock::now() < deadline) {
    const std::uint64_t sequence = nextSequence++;
    const PoseLaneWorker::CaptureOffer offer = worker.offerCapturedFrame(
        makeFrame(sequence, steadyNow(), legacyTimestampMs));
    audit.check(worker.trySnapshot());
    if (isAccepted(offer.mailbox)) {
      return sequence;
    }
    std::this_thread::sleep_for(milliseconds(5));
  }
  return 0;
}

std::optional<UpperBodyConsumption> waitForRecord(PoseLaneWorker& worker,
                                                  std::uint64_t sequence,
                                                  SnapshotAudit& audit) {
  std::optional<UpperBodyConsumption> found;
  waitUntil(
      [&] {
        std::optional<UpperBodyConsumption> s = worker.trySnapshot();
        audit.check(s);
        if (s && s->record && s->record->captureSequence == sequence) {
          found = s;
          return true;
        }
        return false;
      },
      kWaitMs);
  return found;
}

// The worker has taken every offered frame and is waiting in take() again,
// so the last frame's dispatch decision is complete.
bool waitWorkerIdle(PoseLaneWorker& worker) {
  return waitUntil(
      [&] {
        UpperBodyFrameMailbox& box = worker.testOnlyMailbox();
        return !box.testOnlyHasPending() && box.testOnlyWaitingTakers() == 1;
      },
      kWaitMs);
}

const char* gateDecisionName(GridGateDecision decision) {
  switch (decision) {
    case GridGateDecision::Offer: return "Offer";
    case GridGateDecision::SkipLaneUnavailable: return "SkipLaneUnavailable";
    case GridGateDecision::SkipRate: return "SkipRate";
  }
  return "?";
}

const char* mailboxOutcomeName(const std::optional<MailboxOfferOutcome>& outcome) {
  if (!outcome) return "not-offered";
  switch (*outcome) {
    case MailboxOfferOutcome::Accepted: return "Accepted";
    case MailboxOfferOutcome::AcceptedDisplacingPending:
      return "AcceptedDisplacingPending";
    case MailboxOfferOutcome::SkippedContention: return "SkippedContention";
    case MailboxOfferOutcome::SkippedClosed: return "SkippedClosed";
  }
  return "?";
}

// Gate decision / mailbox outcome of each offerWhenIdle() in this process
// (one case per process), reported with the case.
std::string gOfferOutcomes;

// E6-D-R2 (E5 fixture): an offer a case requires to be accepted. Available
// does not mean the worker has released the mailbox mutex -- after
// markAvailable() it enters take(), which holds the mutex until the condition
// wait releases it -- and a non-blocking offer that meets that lock is a valid
// SkippedContention. The fixture therefore first waits (bounded) until the
// worker is idle in take() with nothing pending, then offers exactly once and
// records the actual gate decision and mailbox outcome. No retry.
PoseLaneWorker::CaptureOffer offerWhenIdle(PoseLaneWorker& worker,
                                           FrameRef frame,
                                           const std::string& label) {
  expect(waitWorkerIdle(worker),
         label + ": fixture: the worker is idle in take() before the offer");
  PoseLaneWorker::CaptureOffer offer = worker.offerCapturedFrame(std::move(frame));
  const std::string outcome = std::string(gateDecisionName(offer.gate.decision)) +
                              "/" + mailboxOutcomeName(offer.mailbox);
  if (!gOfferOutcomes.empty()) gOfferOutcomes += ",";
  gOfferOutcomes += outcome;
  expect(isAccepted(offer.mailbox),
         label + ": accepted after the idle wait (gate/mailbox=" + outcome + ")");
  return offer;
}

const char* statusName(LaneStatus status) {
  switch (status) {
    case LaneStatus::NotStarted: return "NotStarted";
    case LaneStatus::Starting: return "Starting";
    case LaneStatus::Available: return "Available";
    case LaneStatus::Failed: return "Failed";
    case LaneStatus::Stopping: return "Stopping";
    case LaneStatus::Stopped: return "Stopped";
    case LaneStatus::StopDeferred: return "StopDeferred";
    case LaneStatus::StopUnknown: return "StopUnknown";
    case LaneStatus::Recovering: return "Recovering";
  }
  return "Invalid";
}

const char* terminalName(LaneTerminalOutcome outcome) {
  switch (outcome) {
    case LaneTerminalOutcome::None: return "None";
    case LaneTerminalOutcome::OrdinaryFailure: return "Ordinary";
    case LaneTerminalOutcome::ContainmentIntegrityFailure: return "Integrity";
  }
  return "Invalid";
}

// ===========================================================================
// Component case: mailbox (Phase C-R2 section 7.3; T-R2-05-1, T-R2-05-2, T-F05-1,
// T-F05-4).

void mailboxWakeOnOffer() {
  UpperBodyFrameMailbox box;
  std::atomic<bool> returned{false};
  FrameRef got;
  std::thread taker([&] {
    got = box.take();
    returned.store(true);
  });
  const bool waiting =
      waitUntil([&] { return box.testOnlyWaitingTakers() == 1; }, kShortWaitMs);
  expect(waiting, "mailbox: the taker waits on an empty mailbox");
  const MailboxOfferOutcome outcome = box.offer(makeFrame(1, 1000, kTsObserved));
  expect(outcome == MailboxOfferOutcome::Accepted,
         "mailbox: an offer to an empty mailbox is Accepted");
  const bool woke = waitUntil([&] { return returned.load(); }, kShortWaitMs);
  expect(woke, "t-r2-05-1: a waiting taker wakes after an accepted offer");
  if (!woke) {
    box.close();  // close notifies all, so the taker always returns
  }
  taker.join();
  expect(woke && got && got->captureSeq() == 1,
         "t-r2-05-1: the woken taker receives the offered frame");
  got.reset();
}

void mailboxCloseWakesAndDrains() {
  {
    UpperBodyFrameMailbox box;
    std::atomic<bool> returned{false};
    FrameRef got = makeFrame(9, 1, kTsObserved);  // overwritten by take()
    std::thread taker([&] {
      got = box.take();
      returned.store(true);
    });
    expect(waitUntil([&] { return box.testOnlyWaitingTakers() == 1; },
                     kShortWaitMs),
           "mailbox: the taker waits before close");
    expect(box.close(), "t-f05-4: the first close closes");
    const bool woke = waitUntil([&] { return returned.load(); }, kShortWaitMs);
    expect(woke, "t-r2-05-2: close wakes a waiting taker");
    taker.join();
    expect(!got, "t-r2-05-2: the woken taker receives null after close");
  }
  {
    UpperBodyFrameMailbox box;
    const long long before = gFramesLive.load();
    expect(box.offer(makeFrame(10, 1, kTsObserved)) ==
               MailboxOfferOutcome::Accepted,
           "mailbox: pending frame placed");
    expect(gFramesLive.load() == before + 1, "mailbox: pending frame is live");
    expect(box.close(), "t-f05-4: close with a pending frame closes");
    expect(gFramesLive.load() == before && frameDestroyed(10),
           "t-r2-05-2: close drains and destroys the pending frame");
    expect(!box.close(), "t-f05-4: a second close is idempotent");
    expect(!box.take(), "t-f05-4: no take returns a frame after close");
    const long long beforeOffer = gFramesLive.load();
    expect(box.offer(makeFrame(11, 1, kTsObserved)) ==
               MailboxOfferOutcome::SkippedClosed,
           "t-f05-4: an offer after close is SkippedClosed");
    expect(gFramesLive.load() == beforeOffer && frameDestroyed(11),
           "t-f05-4: a frame offered after close is released");
    expect(!box.testOnlyHasPending(), "t-f05-4: nothing pending after close");
  }
}

void mailboxContention() {
  UpperBodyFrameMailbox box;
  Event locked;
  Event release;
  std::atomic<bool> unlocked{false};
  std::thread holder([&] {
    std::unique_lock<std::mutex> lock(box.testOnlyMutex());
    locked.signal();
    release.wait(3000);  // bounded: a blocking offer is released here
    unlocked.store(true);
    lock.unlock();
  });
  expect(locked.wait(kShortWaitMs), "mailbox: the seam holds the mailbox lock");
  const long long before = gFramesLive.load();
  const MailboxOfferOutcome outcome =
      box.offer(makeFrame(20, 1, kTsObserved));
  const bool stillHeld = !unlocked.load();
  release.signal();
  holder.join();
  expect(stillHeld,
         "t-f05-1: offer returns without waiting while the mailbox lock is held");
  expect(outcome == MailboxOfferOutcome::SkippedContention,
         "t-f05-1: a contended offer is SkippedContention");
  expect(gFramesLive.load() == before && frameDestroyed(20),
         "t-f05-1: the contended frame is released by the capture thread");
  expect(!box.testOnlyHasPending(), "t-f05-1: a contended offer places nothing");
}

void mailboxReplacement() {
  UpperBodyFrameMailbox box;
  const long long before = gFramesLive.load();
  expect(box.offer(makeFrame(30, 1, kTsObserved)) ==
             MailboxOfferOutcome::Accepted,
         "replace: first offer Accepted");
  expect(box.offer(makeFrame(31, 2, kTsObserved)) ==
             MailboxOfferOutcome::AcceptedDisplacingPending,
         "replace: second offer displaces the pending frame");
  expect(frameDestroyed(30) && gFramesLive.load() == before + 1,
         "replace: the displaced frame is released when offer returns "
         "(pending capacity is one)");
  expect(box.offer(makeFrame(32, 3, kTsObserved)) ==
             MailboxOfferOutcome::AcceptedDisplacingPending,
         "replace: third offer displaces again");
  expect(frameDestroyed(31) && gFramesLive.load() == before + 1,
         "replace: at most one frame is ever pending (pending capacity is one)");
  FrameRef taken = box.take();
  expect(taken && taken->captureSeq() == 32,
         "replace: take returns the newest frame (no queueing)");
  expect(!box.testOnlyHasPending(),
         "replace: nothing remains pending after one take (pending capacity "
         "is one)");
  taken.reset();
  expect(gFramesLive.load() == before, "replace: every frame released");
  box.close();
}

void mailboxRaces(int iterations) {
  std::atomic<long long> violations{0};
  std::atomic<long long> taken{0};
  std::atomic<long long> closeWins{0};
  const long long liveBefore = gFramesLive.load();
  std::atomic<std::uint64_t> sequence{100000};
  for (int i = 0; i < iterations; ++i) {
    UpperBodyFrameMailbox box;
    std::atomic<bool> closeReturned{false};
    std::atomic<int> wins{0};
    const unsigned seed = 0xE5000u + static_cast<unsigned>(i);
    std::thread taker([&] {
      std::minstd_rand rng(seed);
      for (;;) {
        const bool closedBefore = closeReturned.load(std::memory_order_acquire);
        FrameRef frame = box.take();
        if (!frame) break;
        taken.fetch_add(1);
        if (closedBefore) violations.fetch_add(1);
        if (rng() % 2) std::this_thread::yield();
      }
    });
    std::thread offerer([&] {
      std::minstd_rand rng(seed * 7u + 1u);
      const int offers = 1 + static_cast<int>(rng() % 6);
      for (int k = 0; k < offers; ++k) {
        const bool closedBefore = closeReturned.load(std::memory_order_acquire);
        const MailboxOfferOutcome outcome =
            box.offer(makeFrame(sequence.fetch_add(1), 1, kTsObserved));
        if (closedBefore &&
            (outcome == MailboxOfferOutcome::Accepted ||
             outcome == MailboxOfferOutcome::AcceptedDisplacingPending)) {
          violations.fetch_add(1);
        }
        if (rng() % 2) std::this_thread::yield();
      }
    });
    auto closer = [&](unsigned salt) {
      std::minstd_rand rng(seed * 13u + salt);
      const int spins = static_cast<int>(rng() % 4);
      for (int s = 0; s < spins; ++s) std::this_thread::yield();
      if (box.close()) wins.fetch_add(1);
      closeReturned.store(true, std::memory_order_release);
    };
    std::thread closerA(closer, 1u);
    std::thread closerB(closer, 2u);
    closerA.join();
    closerB.join();
    offerer.join();
    taker.join();
    if (wins.load() != 1) violations.fetch_add(1);
    closeWins.fetch_add(wins.load());
    if (box.take()) violations.fetch_add(1);
  }
  expect(violations.load() == 0,
         "t-f05-4: close/offer/take races: no take or acceptance after close, "
         "exactly one closing call");
  expect(gFramesLive.load() == liveBefore,
         "t-f05-4: close/offer/take races: every frame released (no leak)");
  expect(closeWins.load() == iterations, "t-f05-4: close is idempotent");
  (void)taken;
}

int caseMailbox() {
  mailboxWakeOnOffer();
  mailboxCloseWakesAndDrains();
  mailboxContention();
  mailboxReplacement();
  mailboxRaces(2000);
  expect(gFramesLive.load() == 0, "mailbox: no frame outlives the case");
  std::ostringstream report;
  report << "frames-created=" << gFramesCreated.load()
         << " frames-live=" << gFramesLive.load() << " race-iterations=2000";
  std::cout << kReportPrefix << "case=mailbox "
            << (gFailures == 0 ? "ok" : "failed") << " checks=" << gChecks
            << " " << report.str() << "\n";
  return gFailures == 0 ? 0 : 1;
}

// ===========================================================================
// Component case: synchronized slot (Phase C-R2 section 7.2, section 7.5; Phase D-R2 section 6.3;
// T-R2-05-4/5/7 component form, T-F05-7, terminal latch).

SynchronizedUpperBodySlot* makeAvailableSlot(
    std::unique_ptr<SynchronizedUpperBodySlot>& owner) {
  owner.reset(new SynchronizedUpperBodySlot(*UpperBodyObservationSlot::create(
      UpperBodySchedulePolicy::nominal(), PoseLaneWorker::kFirstLaneGeneration)));
  owner->markStarting();
  owner->markAvailable();
  return owner.get();
}

void slotTransitionsAndLatch() {
  std::unique_ptr<SynchronizedUpperBodySlot> owner(new SynchronizedUpperBodySlot(
      *UpperBodyObservationSlot::create(UpperBodySchedulePolicy::nominal(), 1)));
  SynchronizedUpperBodySlot& slot = *owner;
  TestClock clock;
  clock.now = 1000000000;
  UpperBodyRegionCounters w;
  UpperBodyRegionCounters c;
  expect(slot.statusMirror() == LaneStatus::NotStarted, "slot: mirror NotStarted");
  slot.markStarting();
  expect(slot.statusMirror() == LaneStatus::Starting, "slot: mirror Starting");
  slot.markAvailable();
  expect(slot.statusMirror() == LaneStatus::Available, "slot: mirror Available");
  expect(slot.publish(observedObservation(1, 999999000, 999999500),
                      &testClockNow, &clock, w) == PublishResult::Replaced,
         "slot: publication replaces the record");
  std::optional<UpperBodyConsumption> s =
      slot.trySnapshot(&testClockNow, &clock, c);
  expect(s && s->record && s->usablePartMask == kAllUpperBodyPartsMask,
         "slot: published record usable while fresh");
  expect(slot.fail(LaneFailureKind::ContainmentIntegrityFailure, w) ==
             LaneTransitionResult::Applied,
         "slot: integrity failure applied");
  expect(slot.statusMirror() == LaneStatus::Failed &&
             slot.terminalOutcomeMirror() ==
                 LaneTerminalOutcome::ContainmentIntegrityFailure,
         "latch: ContainmentIntegrityFailure kept distinct in the mirror");
  s = slot.trySnapshot(&testClockNow, &clock, c);
  expect(s && !s->record && s->laneStatus == LaneStatus::Failed,
         "slot: failure clears the record together with the status");
  expect(slot.fail(LaneFailureKind::OrdinaryFailure, w) ==
             LaneTransitionResult::AlreadyApplied,
         "latch: a later failure is idempotent");
  expect(slot.terminalOutcomeMirror() ==
             LaneTerminalOutcome::ContainmentIntegrityFailure,
         "latch: first writer wins (mirror never overwritten)");
  expect(w.sessionFailed == 1, "latch: sessionFailed counted once");
  slot.beginStopping();
  slot.finishStopping(LaneStopDisposition::Unknown);
  expect(slot.statusMirror() == LaneStatus::StopUnknown,
         "slot: Unknown disposition yields StopUnknown");
  expect(slot.terminalOutcomeMirror() ==
             LaneTerminalOutcome::ContainmentIntegrityFailure,
         "latch: never reset by stop (mirror persists)");
  s = slot.trySnapshot(&testClockNow, &clock, c);
  expect(s && s->terminalOutcome ==
                  LaneTerminalOutcome::ContainmentIntegrityFailure,
         "latch: snapshot carries the persisted terminal outcome");

  std::unique_ptr<SynchronizedUpperBodySlot> second;
  SynchronizedUpperBodySlot& ordinary = *makeAvailableSlot(second);
  ordinary.fail(LaneFailureKind::OrdinaryFailure, w);
  ordinary.fail(LaneFailureKind::ContainmentIntegrityFailure, w);
  expect(ordinary.terminalOutcomeMirror() ==
             LaneTerminalOutcome::OrdinaryFailure,
         "latch: first writer wins (Ordinary then Integrity stays Ordinary)");
  ordinary.beginStopping();
  ordinary.finishStopping(LaneStopDisposition::ConfirmedRelease);
  expect(ordinary.terminalOutcomeMirror() == LaneTerminalOutcome::OrdinaryFailure,
         "latch: never reset by stop (Ordinary persists)");
}

void slotLatchRace(int iterations) {
  long long violations = 0;
  long long integrityFirst = 0;
  for (int i = 0; i < iterations; ++i) {
    std::unique_ptr<SynchronizedUpperBodySlot> owner;
    SynchronizedUpperBodySlot& slot = *makeAvailableSlot(owner);
    UpperBodyRegionCounters a;
    UpperBodyRegionCounters b;
    std::atomic<int> ready{0};
    LaneTransitionResult ra = LaneTransitionResult::Rejected;
    LaneTransitionResult rb = LaneTransitionResult::Rejected;
    std::thread ta([&] {
      ready.fetch_add(1);
      while (ready.load() < 2) std::this_thread::yield();
      ra = slot.fail(LaneFailureKind::OrdinaryFailure, a);
    });
    std::thread tb([&] {
      ready.fetch_add(1);
      while (ready.load() < 2) std::this_thread::yield();
      rb = slot.fail(LaneFailureKind::ContainmentIntegrityFailure, b);
    });
    ta.join();
    tb.join();
    const LaneTerminalOutcome latched = slot.terminalOutcomeMirror();
    const bool oneApplied =
        (ra == LaneTransitionResult::Applied) != (rb == LaneTransitionResult::Applied);
    const LaneTerminalOutcome expected =
        ra == LaneTransitionResult::Applied
            ? LaneTerminalOutcome::OrdinaryFailure
            : LaneTerminalOutcome::ContainmentIntegrityFailure;
    if (!oneApplied || latched != expected ||
        a.sessionFailed + b.sessionFailed != 1) {
      ++violations;
    }
    if (latched == LaneTerminalOutcome::ContainmentIntegrityFailure) {
      ++integrityFirst;
    }
    slot.beginStopping();
    slot.finishStopping(LaneStopDisposition::DeferredRegistryTransfer);
    if (slot.terminalOutcomeMirror() != latched) ++violations;
  }
  expect(violations == 0,
         "latch: concurrent failures latch exactly the first writer and persist");
  (void)integrityFirst;
}

void slotPublishAfterStop() {
  std::unique_ptr<SynchronizedUpperBodySlot> owner;
  SynchronizedUpperBodySlot& slot = *makeAvailableSlot(owner);
  TestClock clock;
  clock.now = 2000000000;
  UpperBodyRegionCounters w;
  slot.beginStopping();
  const PublishResult result = slot.publish(
      observedObservation(1, 1999999000, 1999999500), &testClockNow, &clock, w);
  expect(result == PublishResult::RejectedAfterStop &&
             w.publishRejectedAfterStop == 1,
         "t-r2-05-4 (component): publication after beginStopping is rejected");
  UpperBodyRegionCounters c;
  std::optional<UpperBodyConsumption> s =
      slot.trySnapshot(&testClockNow, &clock, c);
  expect(s && !s->record && s->laneStatus == LaneStatus::Stopping,
         "t-r2-05-4 (component): the record stays cleared");
}

void slotExpiryAtPublication() {
  const UpperBodySchedulePolicy policy = UpperBodySchedulePolicy::nominal();
  const std::int64_t e = policy.expiryNs();
  std::unique_ptr<SynchronizedUpperBodySlot> owner;
  SynchronizedUpperBodySlot& slot = *makeAvailableSlot(owner);
  TestClock clock;
  const std::int64_t t = 3000000000;
  clock.now = t;  // the completion-time age is 0
  std::atomic<std::int64_t> atPublication{t + e + 1};
  slot.testOnlySetHook([&](PoseLaneTestPoint point, const PoseLaneTestContext&) {
    if (point == PoseLaneTestPoint::PublishLocked) {
      clock.now.store(atPublication.load());
    }
  });
  UpperBodyRegionCounters w;
  expect(slot.publish(observedObservation(1, t, t), &testClockNow, &clock, w) ==
                 PublishResult::RejectedExpired &&
             w.expiredAtPublication == 1,
         "t-r2-05-5: expiry is judged at the actual publication time "
         "(completion age 0, publication age E+1)");
  clock.now = t + 10;
  atPublication = t + 10 + e;
  expect(slot.publish(observedObservation(2, t + 10, t + 10), &testClockNow,
                      &clock, w) == PublishResult::Replaced &&
             w.lateAccepted == 1,
         "t-r2-05-5: publication age exactly E is accepted (late)");
}

void slotContention() {
  std::unique_ptr<SynchronizedUpperBodySlot> owner;
  SynchronizedUpperBodySlot& slot = *makeAvailableSlot(owner);
  TestClock clock;
  clock.now = 4000000000;
  UpperBodyRegionCounters w;
  slot.publish(observedObservation(1, 3999999000, 3999999500), &testClockNow,
               &clock, w);
  Event locked;
  Event release;
  std::atomic<bool> unlocked{false};
  std::thread holder([&] {
    std::unique_lock<std::mutex> lock(slot.testOnlyMutex());
    locked.signal();
    release.wait(3000);
    unlocked.store(true);
    lock.unlock();
  });
  expect(locked.wait(kShortWaitMs), "slot: the seam holds the slot lock");
  UpperBodyRegionCounters c;
  const std::optional<UpperBodyConsumption> s =
      slot.trySnapshot(&testClockNow, &clock, c);
  const bool stillHeld = !unlocked.load();
  release.signal();
  holder.join();
  expect(!s && stillHeld,
         "t-f05-7: a contended snapshot returns without waiting");
  const std::optional<UpperBodyConsumption> after =
      slot.trySnapshot(&testClockNow, &clock, c);
  expect(after && after->record && after->record->captureSequence == 1,
         "t-f05-7: the slot is unchanged by a contended snapshot");
}

void slotSnapshotRacingStop() {
  std::unique_ptr<SynchronizedUpperBodySlot> owner;
  SynchronizedUpperBodySlot& slot = *makeAvailableSlot(owner);
  TestClock clock;
  clock.now = 5000000000;
  UpperBodyRegionCounters w;
  slot.publish(observedObservation(1, 4999999000, 4999999500), &testClockNow,
               &clock, w);
  bool fired = false;
  slot.testOnlySetHook([&](PoseLaneTestPoint point, const PoseLaneTestContext&) {
    if (point == PoseLaneTestPoint::SnapshotReleased && !fired) {
      fired = true;
      slot.beginStopping();  // a stop that lands right after the snapshot
    }
  });
  UpperBodyRegionCounters c;
  const std::optional<UpperBodyConsumption> s =
      slot.trySnapshot(&testClockNow, &clock, c);
  expect(fired && s && coherent(*s),
         "t-r2-05-7: a snapshot is one critical section (stop racing the "
         "snapshot never yields a record with a non-Available status)");
  expect(s && s->laneStatus == LaneStatus::Available && s->record,
         "t-r2-05-7: the snapshot reflects the state before the stop");
  expect(slot.statusMirror() == LaneStatus::Stopping,
         "slot: the racing stop applied afterwards");
}

void slotRandomized(int iterations, long long& checked, long long& contended) {
  long long violations = 0;
  TestClock clock;
  clock.now = 6000000000;
  for (int i = 0; i < iterations; ++i) {
    std::unique_ptr<SynchronizedUpperBodySlot> owner;
    SynchronizedUpperBodySlot& slot = *makeAvailableSlot(owner);
    std::atomic<bool> writerDone{false};
    const unsigned seed = 0x7E5u + static_cast<unsigned>(i) * 31u;
    std::thread writer([&] {
      std::minstd_rand rng(seed);
      UpperBodyRegionCounters w;
      std::uint64_t sequence = 1;
      const int steps = 1 + static_cast<int>(rng() % 8);
      for (int s = 0; s < steps; ++s) {
        switch (rng() % 10) {
          case 6:
            slot.fail(rng() % 2 ? LaneFailureKind::OrdinaryFailure
                                : LaneFailureKind::ContainmentIntegrityFailure,
                      w);
            break;
          case 7:
            slot.beginStopping();
            break;
          case 8:
            slot.finishStopping(static_cast<LaneStopDisposition>(rng() % 3));
            break;
          case 9:
            std::this_thread::yield();
            break;
          default:
            slot.publish(observedObservation(sequence++, clock.now - 1000,
                                             clock.now - 500),
                         &testClockNow, &clock, w);
            break;
        }
        if (rng() % 2) std::this_thread::yield();
      }
      writerDone.store(true, std::memory_order_release);
    });
    UpperBodyRegionCounters c;
    bool finalTaken = false;
    while (!finalTaken) {
      const bool doneBefore = writerDone.load(std::memory_order_acquire);
      const std::optional<UpperBodyConsumption> s =
          slot.trySnapshot(&testClockNow, &clock, c);
      if (s) {
        ++checked;
        if (!coherent(*s)) ++violations;
        if (doneBefore) finalTaken = true;
      } else {
        ++contended;
      }
    }
    writer.join();
  }
  expect(violations == 0,
         "t-r2-05-7: coherent snapshots across randomized interleavings "
         "(no record with a non-Available status)");
}

int caseSlot() {
  slotTransitionsAndLatch();
  slotLatchRace(2000);
  slotPublishAfterStop();
  slotExpiryAtPublication();
  slotContention();
  slotSnapshotRacingStop();
  long long checked = 0;
  long long contended = 0;
  slotRandomized(10000, checked, contended);
  expect(checked >= 10000, "t-r2-05-7: at least one snapshot per iteration");
  // Disposition mapping (Phase C-R2 section 7.4).
  expect(laneStopDispositionFromCleanup(
             HelperChildCleanupDisposition::ConfirmedRelease) ==
             LaneStopDisposition::ConfirmedRelease,
         "mapping: ConfirmedRelease -> Stopped");
  expect(laneStopDispositionFromCleanup(
             HelperChildCleanupDisposition::DeferredRegistryTransfer) ==
             LaneStopDisposition::DeferredRegistryTransfer,
         "mapping: DeferredRegistryTransfer -> StopDeferred");
  expect(laneStopDispositionFromCleanup(HelperChildCleanupDisposition::Unknown) ==
             LaneStopDisposition::Unknown,
         "t-r2-05-6: mapping Unknown -> StopUnknown (never Stopped)");
  expect(laneStopDispositionFromCleanup(
             HelperChildCleanupDisposition::NotApplicable) ==
             LaneStopDisposition::Unknown,
         "t-r2-05-6: mapping NotApplicable -> StopUnknown (never Stopped)");
  std::cout << kReportPrefix << "case=slot "
            << (gFailures == 0 ? "ok" : "failed") << " checks=" << gChecks
            << " interleavings=10000 snapshots=" << checked
            << " contended=" << contended << " latch-races=2000\n";
  return gFailures == 0 ? 0 : 1;
}

// ===========================================================================
// Integrated cases (real decision, route, session, containment launch).

int notApplicable(const char* name) {
  std::cout << kReportPrefix << "case=" << name
            << " not-applicable (no containment primitive on this host)\n";
  return kExitNotApplicable;
}

int report(const char* name, const std::string& details) {
  std::cout << kReportPrefix << "case=" << name << " "
            << (gFailures == 0 ? "ok" : "failed") << " checks=" << gChecks
            << " " << details << "\n";
  return gFailures == 0 ? 0 : 1;
}

int caseLifecycle(const Harness& h) {
  if (!hostHasContainment()) return notApplicable("lifecycle");
  const std::optional<ContainmentDecision> decision = establishContained();
  if (!decision) return report("lifecycle", "decision=unavailable");
  std::unique_ptr<PoseLaneWorker> worker =
      createWorker(*decision, h, kScriptNormal, "lifecycle");
  if (!worker) return report("lifecycle", "worker=none");

  // A copy: the summary below is written after the worker is destroyed.
  const HelperSessionConfig authorized = worker->authorizedConfig();
  expect(decision->launchContainment().has_value() &&
             authorized.launchContainment == *decision->launchContainment() &&
             authorized.launchContainment != HelperLaunchContainment::None,
         "containment: the authorized Pose policy is the decided policy (never "
         "None)");
  expect(authorized.transportLane == CleanupLane::UpperBody &&
             authorized.resultKind == HelperResultKind::Pose,
         "containment: UpperBody lane and Pose result kind kept");
  expect(worker->statusMirror() == LaneStatus::NotStarted,
         "lane: NotStarted before start");
  expect(worker->timedJoin(milliseconds(10)) == PoseLaneJoinResult::NotStarted,
         "lane: no thread before start");

  std::atomic<int> inJob{-1};
  std::atomic<int> exchanges{0};
  std::atomic<int> releasedBeforePublish{0};
  std::atomic<int> startThreadMatches{-1};
  std::atomic<std::uint64_t> startThreadHash{0};
  worker->testOnlyInstallHook(
      [&](PoseLaneTestPoint point, const PoseLaneTestContext& context) {
        const std::uint64_t self = static_cast<std::uint64_t>(
            std::hash<std::thread::id>()(std::this_thread::get_id()));
        if (point == PoseLaneTestPoint::AfterSessionStart && context.session) {
          startThreadHash.store(self);
#ifdef _WIN32
          inJob.store(context.session->testOnlyChildInWindowsJob() ? 1 : 0);
#endif
        } else if (point == PoseLaneTestPoint::AfterExchange) {
          exchanges.fetch_add(1);
          if (frameDestroyed(context.captureSequence)) {
            releasedBeforePublish.fetch_add(1);
          }
        } else if (point == PoseLaneTestPoint::BeforeCleanup) {
          startThreadMatches.store(startThreadHash.load() == self ? 1 : 0);
        }
      });
  const std::uint64_t mainHash = static_cast<std::uint64_t>(
      std::hash<std::thread::id>()(std::this_thread::get_id()));

  expect(worker->start(), "lane: native worker thread started");
  expect(!worker->start(), "lane: start is not repeatable");
  waitStatus(*worker, LaneStatus::Available, "lane: Starting -> Available");
  expect(startThreadHash.load() != 0 && startThreadHash.load() != mainHash,
         "ownership: the session is launched on the worker thread");

  SnapshotAudit audit;
  std::uint64_t next = 1;
  const std::uint64_t s1 = offerUntilAccepted(*worker, next, kTsObserved, audit);
  expect(s1 != 0, "lifecycle: observed frame offered");
  const std::optional<UpperBodyConsumption> r1 = waitForRecord(*worker, s1, audit);
  expect(r1 && r1->detection == RegionDetection::Observed &&
             r1->usablePartMask == kAllUpperBodyPartsMask,
         "lifecycle: Observed record published and usable");
  const std::uint64_t s2 = offerUntilAccepted(*worker, next, kTsPartial, audit);
  const std::optional<UpperBodyConsumption> r2 = waitForRecord(*worker, s2, audit);
  expect(r2 && r2->detection == RegionDetection::PartialObserved &&
             r2->usablePartMask == presentUpperBodyPartMask(*r2->record) &&
             r2->usablePartMask != kAllUpperBodyPartsMask,
         "lifecycle: PartialObserved replaces the record whole (no part merge)");
  const std::uint64_t s3 =
      offerUntilAccepted(*worker, next, kTsNoDetection, audit);
  const std::optional<UpperBodyConsumption> r3 = waitForRecord(*worker, s3, audit);
  expect(r3 && r3->detection == RegionDetection::NoDetection &&
             r3->usablePartMask == 0,
         "lifecycle: NoDetection replaces the record; no stale body motion");
  expect(r3 && r3->record && r3->record->captureReadDoneNs > 0 &&
             r3->record->completedNs >= r3->record->captureReadDoneNs,
         "t-f05-2: the record carries the copied capture identity and timing");
  const std::optional<UpperBodyConsumption> again = waitForRecord(*worker, s3, audit);
  expect(r3 && again && again->record &&
             again->record->captureReadDoneNs == r3->record->captureReadDoneNs &&
             again->record->completedNs == r3->record->completedNs,
         "consumption: no timestamp renewal across snapshots");

  stopAndJoin(*worker, "lifecycle");
  expect(worker->statusMirror() == LaneStatus::Stopped,
         "lifecycle: clean stop ends Stopped (ConfirmedRelease)");
  expect(worker->terminalOutcomeMirror() == LaneTerminalOutcome::None,
         "lifecycle: no terminal failure latched");
  expect(startThreadMatches.load() == 1,
         "ownership: cleanup runs on the thread that launched the session");
  expect(exchanges.load() == 3 && releasedBeforePublish.load() == 3,
         "t-f05-2: every frame is released before its publication");
#ifdef _WIN32
  expect(inJob.load() == 1,
         "containment: the Pose child is a member of the decided Job");
#endif
  const std::optional<UpperBodyRegionCounters> wc =
      worker->workerCountersAfterJoin();
  expect(wc && wc->dispatched == 3 && wc->completedObserved == 1 &&
             wc->completedPartial == 1 && wc->completedNoDetection == 1 &&
             wc->onTime + wc->lateAccepted == 3 && wc->sessionFailed == 0,
         "lifecycle: worker counters match three exchanges");
  expect(audit.violations == 0 && audit.checked > 0,
         "t-r2-05-7: every integrated snapshot is coherent");
  const std::optional<UpperBodyConsumption> last = worker->trySnapshot();
  expect(last && !last->record && last->laneStatus == LaneStatus::Stopped,
         "lifecycle: no record after stop");
  worker.reset();
  expect(gFramesLive.load() == 0, "lifecycle: no frame outlives the worker");
  std::ostringstream details;
  details << "policy=" << (authorized.launchContainment ==
                                   HelperLaunchContainment::WindowsJobObject
                               ? "WindowsJobObject"
                               : "LinuxParentDeathSignal")
          << " exchanges=" << exchanges.load()
          << " snapshots=" << audit.checked;
  return report("lifecycle", details.str());
}

int caseStopBeforeDispatch(const Harness& h) {
  if (!hostHasContainment()) return notApplicable("stop-before-dispatch");
  const std::optional<ContainmentDecision> decision = establishContained();
  if (!decision) return report("stop-before-dispatch", "decision=unavailable");
  std::unique_ptr<PoseLaneWorker> worker =
      createWorker(*decision, h, kScriptNormal, "stop-before-dispatch");
  if (!worker) return report("stop-before-dispatch", "worker=none");
  Event paused;
  Event go;
  std::atomic<int> takes{0};
  std::atomic<unsigned long long> exchangesAtCleanup{999};
  worker->testOnlyInstallHook(
      [&](PoseLaneTestPoint point, const PoseLaneTestContext& context) {
        if (point == PoseLaneTestPoint::AfterTake && takes.fetch_add(1) == 1) {
          paused.signal();
          expect(go.wait(kWaitMs), "stop-before-dispatch: pause released");
        } else if (point == PoseLaneTestPoint::BeforeCleanup && context.session) {
          exchangesAtCleanup.store(context.session->timingSnapshot().exchanges);
        }
      });
  expect(worker->start(), "stop-before-dispatch: started");
  waitStatus(*worker, LaneStatus::Available, "stop-before-dispatch: Available");
  SnapshotAudit audit;
  std::uint64_t next = 1;
  const std::uint64_t s1 = offerUntilAccepted(*worker, next, kTsObserved, audit);
  expect(waitForRecord(*worker, s1, audit).has_value(),
         "stop-before-dispatch: first exchange published");
  const std::uint64_t s2 = offerUntilAccepted(*worker, next, kTsObserved, audit);
  expect(s2 != 0 && paused.wait(kWaitMs),
         "stop-before-dispatch: worker paused between take and dispatch");
  worker->requestStop();
  go.signal();
  stopAndJoin(*worker, "stop-before-dispatch");
  const std::optional<UpperBodyRegionCounters> wc =
      worker->workerCountersAfterJoin();
  expect(wc && wc->unfinishedAtStop == 1 && wc->dispatched == 1,
         "t-r2-05-3: a frame taken before stop is counted unfinishedAtStop, "
         "not dispatched");
  expect(exchangesAtCleanup.load() == 1,
         "t-r2-05-3: no exchange after stop was observed (session exchange "
         "count unchanged)");
  expect(frameDestroyed(s2), "t-r2-05-3: the undispatched frame is released");
  expect(worker->statusMirror() == LaneStatus::Stopped,
         "stop-before-dispatch: Stopped");
  expect(audit.violations == 0, "t-r2-05-7: snapshots coherent");
  worker.reset();
  expect(gFramesLive.load() == 0, "stop-before-dispatch: no frame leaked");
  std::ostringstream details;
  details << "unfinished=" << (wc ? wc->unfinishedAtStop : 0)
          << " dispatched=" << (wc ? wc->dispatched : 0)
          << " exchanges=" << exchangesAtCleanup.load();
  return report("stop-before-dispatch", details.str());
}

int casePublishAfterStop(const Harness& h) {
  if (!hostHasContainment()) return notApplicable("publish-after-stop");
  const std::optional<ContainmentDecision> decision = establishContained();
  if (!decision) return report("publish-after-stop", "decision=unavailable");
  std::unique_ptr<PoseLaneWorker> worker =
      createWorker(*decision, h, kScriptNormal, "publish-after-stop");
  if (!worker) return report("publish-after-stop", "worker=none");
  Event exchanged;
  Event go;
  std::atomic<int> outcomeOk{-1};
  worker->testOnlyInstallHook(
      [&](PoseLaneTestPoint point, const PoseLaneTestContext& context) {
        if (point == PoseLaneTestPoint::AfterExchange && !exchanged.isSet()) {
          outcomeOk.store(context.outcome && context.outcome->ok ? 1 : 0);
          exchanged.signal();
          expect(go.wait(kWaitMs), "publish-after-stop: pause released");
        }
      });
  expect(worker->start(), "publish-after-stop: started");
  waitStatus(*worker, LaneStatus::Available, "publish-after-stop: Available");
  SnapshotAudit audit;
  std::uint64_t next = 1;
  const std::uint64_t s1 = offerUntilAccepted(*worker, next, kTsObserved, audit);
  expect(s1 != 0 && exchanged.wait(kWaitMs),
         "publish-after-stop: exchange completed, publication pending");
  worker->requestStop();
  const std::optional<UpperBodyConsumption> during = worker->trySnapshot();
  expect(during && during->laneStatus == LaneStatus::Stopping && !during->record,
         "publish-after-stop: the coordinator stop closed the slot first");
  go.signal();
  stopAndJoin(*worker, "publish-after-stop");
  const std::optional<UpperBodyRegionCounters> wc =
      worker->workerCountersAfterJoin();
  expect(outcomeOk.load() == 1 && wc && wc->publishRejectedAfterStop == 1 &&
             wc->completedObserved == 0 && wc->dispatched == 1,
         "t-r2-05-4: a publication after beginStopping is rejected "
         "(publishRejectedAfterStop +1)");
  const std::optional<UpperBodyConsumption> after = worker->trySnapshot();
  expect(after && !after->record, "t-r2-05-4: the record stays cleared");
  expect(worker->statusMirror() == LaneStatus::Stopped,
         "publish-after-stop: Stopped");
  worker.reset();
  expect(gFramesLive.load() == 0, "publish-after-stop: no frame leaked");
  std::ostringstream details;
  details << "rejected-after-stop=" << (wc ? wc->publishRejectedAfterStop : 0);
  return report("publish-after-stop", details.str());
}

int casePublicationExpiry(const Harness& h) {
  if (!hostHasContainment()) return notApplicable("publication-expiry");
  const std::optional<ContainmentDecision> decision = establishContained();
  if (!decision) return report("publication-expiry", "decision=unavailable");
  std::unique_ptr<PoseLaneWorker> worker =
      createWorker(*decision, h, kScriptNormal, "publication-expiry");
  if (!worker) return report("publication-expiry", "worker=none");
  const UpperBodySchedulePolicy policy = worker->policy();
  const std::int64_t p = policy.periodNs();
  const std::int64_t e = policy.expiryNs();
  TestClock clock;
  const std::int64_t t0 = 1000000000000LL;
  clock.now = t0;
  // Publication time for each capture sequence (0: leave the clock alone).
  std::mutex targetMutex;
  std::uint64_t targetSequence = 0;
  std::int64_t targetNow = 0;
  std::atomic<std::uint64_t> lastExchanged{0};
  std::atomic<unsigned long long> exchangesAtCleanup{0};
  expect(worker->testOnlyInstallClock(&testClockNow, &clock),
         "publication-expiry: injected clock installed");
  worker->testOnlyInstallHook(
      [&](PoseLaneTestPoint point, const PoseLaneTestContext& context) {
        if (point == PoseLaneTestPoint::AfterExchange) {
          lastExchanged.store(context.captureSequence);
        } else if (point == PoseLaneTestPoint::PublishLocked) {
          std::lock_guard<std::mutex> lock(targetMutex);
          if (targetSequence != 0 && lastExchanged.load() == targetSequence) {
            clock.now.store(targetNow);
          }
        } else if (point == PoseLaneTestPoint::BeforeCleanup && context.session) {
          exchangesAtCleanup.store(context.session->timingSnapshot().exchanges);
        }
      });
  auto setTarget = [&](std::uint64_t sequence, std::int64_t at) {
    std::lock_guard<std::mutex> lock(targetMutex);
    targetSequence = sequence;
    targetNow = at;
  };
  expect(worker->start(), "publication-expiry: started");
  waitStatus(*worker, LaneStatus::Available, "publication-expiry: Available");
  SnapshotAudit audit;

  // Frame 1: completion age 0, publication age E + 1 -> expired.
  setTarget(1, t0 + e + 1);
  PoseLaneWorker::CaptureOffer o1 = offerWhenIdle(
      *worker, makeFrame(1, t0, kTsObserved), "publication-expiry: frame 1");
  expect(isAccepted(o1.mailbox), "publication-expiry: frame 1 offered");
  expect(waitUntil([&] { return lastExchanged.load() == 1; }, kWaitMs),
         "publication-expiry: frame 1 exchanged");
  // Frame 2 (after frame 1's publication): publication age exactly E.
  const std::int64_t t2 = t0 + e + 1 + p;
  expect(waitUntil([&] { return clock.now.load() == t0 + e + 1; }, kWaitMs),
         "publication-expiry: frame 1 publication sampled");
  clock.now = t2;
  setTarget(2, t2 + e);
  PoseLaneWorker::CaptureOffer o2 = offerWhenIdle(
      *worker, makeFrame(2, t2, kTsObserved), "publication-expiry: frame 2");
  expect(isAccepted(o2.mailbox), "publication-expiry: frame 2 offered");
  const std::optional<UpperBodyConsumption> r2 = waitForRecord(*worker, 2, audit);
  expect(r2.has_value(),
         "t-r2-05-5: frame 1 (completion age 0) was not published; frame 2 at "
         "publication age exactly E was");
  expect(r2 && r2->freshness == RegionFreshness::Retained &&
             r2->usablePartMask == kAllUpperBodyPartsMask,
         "consumption: age E is Retained and usable");
  clock.now = t2 + e + 1;
  std::optional<UpperBodyConsumption> stale = worker->trySnapshot();
  expect(stale && stale->freshness == RegionFreshness::Stale &&
             stale->usablePartMask == 0 && stale->record &&
             stale->record->captureSequence == 2 &&
             stale->record->captureReadDoneNs == t2,
         "consumption: past E the record is Stale and unusable, never "
         "re-stamped");
  clock.now = t2 + e - 1;  // earlier than the accepted publication time
  std::optional<UpperBodyConsumption> early = worker->trySnapshot();
  expect(early && early->freshness == RegionFreshness::InconsistentTime &&
             early->usablePartMask == 0,
         "consumption: before publication is InconsistentTime, never usable");

  // Frame 3: expired before dispatch (age E + 1 at dispatch).
  const std::int64_t t3 = t2 + 4 * p;
  clock.now = t3 + e + 1;
  setTarget(0, 0);
  PoseLaneWorker::CaptureOffer o3 = offerWhenIdle(
      *worker, makeFrame(3, t3, kTsObserved), "publication-expiry: frame 3");
  expect(isAccepted(o3.mailbox), "publication-expiry: frame 3 offered");
  // Frame 4 (normal) proves frame 3 was processed (single FIFO worker).
  const std::int64_t t4 = t3 + e + 1 + p;
  expect(waitWorkerIdle(*worker),
         "publication-expiry: frame 3 decided (worker back in take)");
  clock.now = t4;
  PoseLaneWorker::CaptureOffer o4 =
      worker->offerCapturedFrame(makeFrame(4, t4, kTsObserved));
  expect(isAccepted(o4.mailbox), "publication-expiry: frame 4 offered");
  expect(waitForRecord(*worker, 4, audit).has_value(),
         "publication-expiry: frame 4 published");
  // Frame 5: capture time later than the worker clock (inconsistent time).
  const std::int64_t t5 = t4 + p;
  clock.now = t5 - 10;
  PoseLaneWorker::CaptureOffer o5 = offerWhenIdle(
      *worker, makeFrame(5, t5, kTsObserved), "publication-expiry: frame 5");
  expect(isAccepted(o5.mailbox), "publication-expiry: frame 5 offered");
  expect(waitWorkerIdle(*worker),
         "publication-expiry: frame 5 decided (worker back in take)");
  const std::int64_t t6 = t5 + p;
  clock.now = t6;
  PoseLaneWorker::CaptureOffer o6 =
      worker->offerCapturedFrame(makeFrame(6, t6, kTsObserved));
  expect(isAccepted(o6.mailbox), "publication-expiry: frame 6 offered");
  expect(waitForRecord(*worker, 6, audit).has_value(),
         "publication-expiry: frame 6 published");

  stopAndJoin(*worker, "publication-expiry");
  const std::optional<UpperBodyRegionCounters> wc =
      worker->workerCountersAfterJoin();
  expect(wc && wc->expiredAtPublication == 1,
         "t-r2-05-5: expiry is evaluated at actual publication, not at "
         "exchange completion (expiredAtPublication == 1)");
  expect(wc && wc->expiredBeforeDispatch == 1,
         "expiry: a frame older than E at dispatch is not dispatched");
  expect(wc && wc->dispatched == 4 && exchangesAtCleanup.load() == 4,
         "expiry: dispatches 1, 2, 4, 6 only (no counter double counting)");
  expect(wc && wc->lateAccepted >= 1 && wc->completedObserved == 3,
         "expiry: frames 2, 4, 6 published");
  expect(audit.violations == 0, "t-r2-05-7: snapshots coherent");
  worker.reset();
  expect(gFramesLive.load() == 0, "publication-expiry: no frame leaked");
  std::ostringstream details;
  details << "expired-at-publication=" << (wc ? wc->expiredAtPublication : 0)
          << " expired-before-dispatch=" << (wc ? wc->expiredBeforeDispatch : 0)
          << " dispatched=" << (wc ? wc->dispatched : 0)
          << " offers=" << gOfferOutcomes;
  return report("publication-expiry", details.str());
}

int caseCleanupUnknown(const Harness& h) {
  if (!hostHasContainment()) return notApplicable("cleanup-unknown");
  const std::optional<ContainmentDecision> decision = establishContained();
  if (!decision) return report("cleanup-unknown", "decision=unavailable");
  std::unique_ptr<PoseLaneWorker> worker =
      createWorker(*decision, h, kScriptNormal, "cleanup-unknown");
  if (!worker) return report("cleanup-unknown", "worker=none");
  expect(worker->start(), "cleanup-unknown: started");
  waitStatus(*worker, LaneStatus::Available, "cleanup-unknown: Available");
  SnapshotAudit audit;
  std::uint64_t next = 1;
  const std::uint64_t s1 = offerUntilAccepted(*worker, next, kTsObserved, audit);
  expect(waitForRecord(*worker, s1, audit).has_value(),
         "cleanup-unknown: one exchange published");
  test_seam::setForceNextCleanupResolveThrow(true);
  stopAndJoin(*worker, "cleanup-unknown");
  expect(worker->statusMirror() == LaneStatus::StopUnknown,
         "t-r2-05-6: cleanup Unknown produces StopUnknown, never Stopped");
  expect(worker->terminalOutcomeMirror() == LaneTerminalOutcome::None,
         "cleanup-unknown: Unknown cleanup is not a terminal failure");
  worker.reset();
  expect(gFramesLive.load() == 0, "cleanup-unknown: no frame leaked");
  return report("cleanup-unknown", "final=StopUnknown");
}

int caseLaunchFailure(const Harness& h) {
  if (!hostHasContainment()) return notApplicable("launch-failure");
  const std::optional<ContainmentDecision> decision = establishContained();
  if (!decision) return report("launch-failure", "decision=unavailable");
  std::unique_ptr<PoseLaneWorker> worker =
      createWorker(*decision, h, kScriptExitBeforeReady, "launch-failure");
  if (!worker) return report("launch-failure", "worker=none");
  std::atomic<int> sawAvailable{0};
  expect(worker->start(), "launch-failure: started");
  SnapshotAudit audit;
  std::uint64_t next = 1;
  long long laneUnavailableSkips = 0;
  const bool done = waitUntil(
      [&] {
        if (worker->statusMirror() == LaneStatus::Available) sawAvailable = 1;
        const PoseLaneWorker::CaptureOffer offer = worker->offerCapturedFrame(
            makeFrame(next++, steadyNow(), kTsObserved));
        if (offer.gate.decision == GridGateDecision::SkipLaneUnavailable) {
          ++laneUnavailableSkips;
        }
        audit.check(worker->trySnapshot());
        return worker->completionSignaled();
      },
      kWaitMs);
  expect(done, "launch-failure: the lane finished after a failed start");
  stopAndJoin(*worker, "launch-failure");
  expect(sawAvailable.load() == 0, "launch-failure: never Available");
  expect(worker->terminalOutcomeMirror() == LaneTerminalOutcome::OrdinaryFailure,
         "failure: a launch failure latches OrdinaryFailure");
  const LaneStatus final = worker->statusMirror();
  expect(final == LaneStatus::Stopped || final == LaneStatus::StopDeferred,
         "launch-failure: the exited child is released or transferred");
  const std::optional<UpperBodyRegionCounters> wc =
      worker->workerCountersAfterJoin();
  expect(wc && wc->sessionFailed == 1 && wc->dispatched == 0,
         "launch-failure: one session failure, no dispatch");
  expect(worker->captureCounters().offered == 0 && laneUnavailableSkips > 0,
         "launch-failure: the gate never offers to an unavailable lane");
  expect(audit.violations == 0, "t-r2-05-7: snapshots coherent");
  worker.reset();
  expect(gFramesLive.load() == 0, "launch-failure: no frame leaked");
  std::ostringstream details;
  details << "final=" << statusName(final)
          << " terminal=" << terminalName(LaneTerminalOutcome::OrdinaryFailure);
  return report("launch-failure", details.str());
}

int caseExchangeFailure(const Harness& h) {
  if (!hostHasContainment()) return notApplicable("exchange-failure");
  const std::optional<ContainmentDecision> decision = establishContained();
  if (!decision) return report("exchange-failure", "decision=unavailable");
  std::unique_ptr<PoseLaneWorker> worker =
      createWorker(*decision, h, kScriptFailOnSecond, "exchange-failure");
  if (!worker) return report("exchange-failure", "worker=none");
  expect(worker->start(), "exchange-failure: started");
  waitStatus(*worker, LaneStatus::Available, "exchange-failure: Available");
  SnapshotAudit audit;
  std::uint64_t next = 1;
  const std::uint64_t s1 = offerUntilAccepted(*worker, next, kTsObserved, audit);
  expect(waitForRecord(*worker, s1, audit).has_value(),
         "exchange-failure: first exchange published");
  const std::uint64_t s2 = offerUntilAccepted(*worker, next, kTsObserved, audit);
  expect(s2 != 0, "exchange-failure: second frame offered");
  const bool failed = waitUntil(
      [&] {
        audit.check(worker->trySnapshot());
        return worker->terminalOutcomeMirror() != LaneTerminalOutcome::None;
      },
      kWaitMs);
  expect(failed, "exchange-failure: the session failure latched");
  std::optional<UpperBodyConsumption> afterFailure;
  waitUntil(
      [&] {
        afterFailure = worker->trySnapshot();
        return afterFailure.has_value();
      },
      kShortWaitMs);
  expect(afterFailure && !afterFailure->record &&
             afterFailure->availability != RegionAvailability::Available,
         "failure: the record is cleared with the failed status");
  stopAndJoin(*worker, "exchange-failure");
  expect(worker->terminalOutcomeMirror() == LaneTerminalOutcome::OrdinaryFailure,
         "latch: OrdinaryFailure persists after stop");
  const std::optional<UpperBodyRegionCounters> wc =
      worker->workerCountersAfterJoin();
  expect(wc && wc->sessionFailed == 1 && wc->dispatched == 2 &&
             wc->completedObserved == 1,
         "exchange-failure: one success, one failed exchange");
  const LaneStatus final = worker->statusMirror();
  expect(final == LaneStatus::Stopped || final == LaneStatus::StopDeferred,
         "exchange-failure: the exited child is released or transferred");
  expect(frameDestroyed(s2), "exchange-failure: the failed frame is released");
  expect(audit.violations == 0, "t-r2-05-7: snapshots coherent");
  worker.reset();
  expect(gFramesLive.load() == 0, "exchange-failure: no frame leaked");
  std::ostringstream details;
  details << "final=" << statusName(final) << " terminal="
          << terminalName(LaneTerminalOutcome::OrdinaryFailure);
  return report("exchange-failure", details.str());
}

int caseCompletionTermination(const Harness& h) {
  if (!hostHasContainment()) return notApplicable("completion-termination");
  const std::optional<ContainmentDecision> decision = establishContained();
  if (!decision) return report("completion-termination", "decision=unavailable");
  {
    // No launch after stop; no thread before start.
    std::unique_ptr<PoseLaneWorker> idle =
        createWorker(*decision, h, kScriptNormal, "completion-termination");
    if (idle) {
      idle->requestStop();
      expect(!idle->start(), "lane: no thread is created after requestStop");
      expect(idle->timedJoin(milliseconds(10)) == PoseLaneJoinResult::NotStarted &&
                 idle->statusMirror() == LaneStatus::NotStarted,
             "lane: never started, nothing to join");
    }
  }
  std::unique_ptr<PoseLaneWorker> worker =
      createWorker(*decision, h, kScriptNormal, "completion-termination");
  if (!worker) return report("completion-termination", "worker=none");
  Event entered;
  Event release;
  worker->testOnlyInstallHook(
      [&](PoseLaneTestPoint point, const PoseLaneTestContext&) {
        if (point == PoseLaneTestPoint::AfterCompletion) {
          entered.signal();
          expect(release.wait(kWaitMs), "completion-termination: released");
        }
      });
  expect(worker->start(), "completion-termination: started");
  waitStatus(*worker, LaneStatus::Available, "completion-termination: Available");
  worker->requestStop();
  expect(worker->waitForCompletion(Clock::now() + milliseconds(kWaitMs)),
         "completion-termination: completion notified");
  expect(entered.wait(kWaitMs),
         "completion-termination: the thread is still running after completion");
  const PoseLaneJoinResult early = worker->timedJoin(milliseconds(200));
  expect(early == PoseLaneJoinResult::TimedOut && !worker->terminationConfirmed(),
         "termination: completion notification is not confirmed thread "
         "termination");
  expect(!worker->workerCountersAfterJoin().has_value(),
         "counters: worker counters are unreadable before a confirmed join");
  release.signal();
  const PoseLaneJoinResult joined = worker->timedJoin(milliseconds(kWaitMs));
  expect(joined == PoseLaneJoinResult::Joined && worker->terminationConfirmed(),
         "termination: a later bounded join confirms termination");
  expect(worker->workerCountersAfterJoin().has_value(),
         "counters: worker counters readable after the confirmed join");
  expect(worker->timedJoin(milliseconds(0)) == PoseLaneJoinResult::Joined,
         "termination: join is idempotent after confirmation");
  worker.reset();
  return report("completion-termination", "early-join=TimedOut join=Joined");
}

// ===========================================================================
// E5-R1: thread-termination ownership (Phase C-R2 section 6.4).

// Fixture guard (test-only): when an ownership assertion shows that worker
// state may already be gone while this test still blocks the worker thread,
// the process ends here, after the assertion was reported, without
// releasing that thread into freed state.
[[noreturn]] void endAfterOwnershipViolation(const char* name) {
  std::cout << kReportPrefix << "case=" << name << " failed checks=" << gChecks
            << " ownership-violation\n";
  std::cout.flush();
  std::cerr.flush();
  std::_Exit(1);
}

// Starts a worker whose thread then blocks after its completion
// notification (AfterCompletion) until `release` is signaled (bounded).
bool startBlockedAtCompletion(PoseLaneWorker& worker, Event& entered,
                              Event& release, const std::string& label) {
  worker.testOnlyInstallHook(
      [&entered, &release](PoseLaneTestPoint point, const PoseLaneTestContext&) {
        if (point == PoseLaneTestPoint::AfterCompletion) {
          entered.signal();
          release.wait(kWaitMs);
        }
      });
  expect(worker.start(), label + ": started");
  waitStatus(worker, LaneStatus::Available, label + ": Available");
  worker.requestStop();
  expect(worker.waitForCompletion(Clock::now() + milliseconds(kWaitMs)),
         label + ": completion notified");
  const bool blocked = entered.wait(kWaitMs);
  expect(blocked, label + ": the thread is still running after completion");
  return blocked;
}

int caseJoinError(const Harness& h) {
  const char* name = "join-error";
  if (!hostHasContainment()) return notApplicable(name);
  const std::optional<ContainmentDecision> decision = establishContained();
  if (!decision) return report(name, "decision=unavailable");
  std::unique_ptr<PoseLaneWorker> worker =
      createWorker(*decision, h, kScriptNormal, name);
  if (!worker) return report(name, "worker=none");
  static Event entered;
  static Event release;
  if (!startBlockedAtCompletion(*worker, entered, release, name)) {
    endAfterOwnershipViolation(name);
  }
  const std::size_t destroyedBefore = PoseLaneWorker::testOnlyStatesDestroyed();

  // Native wait timeout.
  expect(worker->timedJoin(milliseconds(100)) == PoseLaneJoinResult::TimedOut,
         "ownership: a native wait timeout is TimedOut, never Joined");
  expect(!worker->terminationConfirmed() && worker->testOnlyNativeThreadOwned(),
         "ownership: after a wait timeout the native thread and its handle "
         "stay owned");
  if (worker->terminationConfirmed()) endAfterOwnershipViolation(name);

  // Native join failure (Windows WAIT_FAILED / POSIX EINVAL), injected as
  // the native result.
  worker->testOnlyInjectNextJoinFault(
      PoseLaneWorker::JoinFault::NativeJoinFailure);
  const auto t = Clock::now();
  const PoseLaneJoinResult failed = worker->timedJoin(milliseconds(kWaitMs));
  const long long elapsedMs = static_cast<long long>(
      std::chrono::duration_cast<milliseconds>(Clock::now() - t).count());
  expect(failed == PoseLaneJoinResult::JoinError,
#ifdef _WIN32
         "ownership: a Windows wait failure is JoinError, never Joined"
#else
         "ownership: a POSIX join error is JoinError, never Joined"
#endif
  );
  expect(!worker->terminationConfirmed() && worker->testOnlyNativeThreadOwned(),
         "ownership: after a join failure the native thread and its handle "
         "stay owned (not closed, not detached)");
  expect(!worker->workerCountersAfterJoin().has_value(),
         "ownership: worker counters stay unreadable without confirmed "
         "termination");
  expect(PoseLaneWorker::testOnlyStatesDestroyed() == destroyedBefore,
         "ownership: no worker state is destroyed on a join failure");
  expect(worker->completionSignaled() &&
             worker->statusMirror() == LaneStatus::Stopped,
         "ownership: worker state stays valid after a join failure");
  expect(elapsedMs < 2000, "join-error: the injected failure did not wait");
  if (worker->terminationConfirmed()) endAfterOwnershipViolation(name);

  // Fixture cleanup: release the thread, then one bounded join.
  release.signal();
  expect(worker->timedJoin(milliseconds(kWaitMs)) == PoseLaneJoinResult::Joined,
         "termination: a later bounded join confirms termination");
  expect(worker->terminationConfirmed() && !worker->testOnlyNativeThreadOwned() &&
             worker->workerCountersAfterJoin().has_value(),
         "termination: Joined releases the native thread and exposes counters");
  expect(worker->timedJoin(milliseconds(0)) == PoseLaneJoinResult::Joined &&
             worker->timedJoin(milliseconds(kWaitMs)) ==
                 PoseLaneJoinResult::Joined,
         "termination: Joined is idempotent");
  worker.reset();
  expect(PoseLaneWorker::testOnlyStatesDestroyed() == destroyedBefore + 1,
         "ownership: the state is destroyed once, after confirmed termination");
  std::ostringstream details;
  details << "timeout=TimedOut injected="
#ifdef _WIN32
          << "WAIT_FAILED"
#else
          << "EINVAL"
#endif
          << " result=JoinError cleanup=Joined";
  return report(name, details.str());
}

int caseDestroyUnconfirmed(const Harness& h) {
  const char* name = "destroy-unconfirmed";
  if (!hostHasContainment()) return notApplicable(name);
  const std::optional<ContainmentDecision> decision = establishContained();
  if (!decision) return report(name, "decision=unavailable");
  std::unique_ptr<PoseLaneWorker> worker =
      createWorker(*decision, h, kScriptNormal, name);
  if (!worker) return report(name, "worker=none");
  static Event entered;
  static Event release;
  if (!startBlockedAtCompletion(*worker, entered, release, name)) {
    endAfterOwnershipViolation(name);
  }
  const std::size_t destroyedBefore = PoseLaneWorker::testOnlyStatesDestroyed();
  const std::size_t retainedBefore =
      PoseLaneWorker::testOnlyRetainedUnconfirmedCount();
  const auto t = Clock::now();
  worker.reset();  // the thread is still blocked: termination unconfirmed
  const long long elapsedMs = static_cast<long long>(
      std::chrono::duration_cast<milliseconds>(Clock::now() - t).count());
  expect(elapsedMs < 2000,
         "ownership: destruction never waits for an unconfirmed thread (no "
         "unbounded join fallback)");
  const bool destroyed =
      PoseLaneWorker::testOnlyStatesDestroyed() != destroyedBefore;
  expect(!destroyed,
         "ownership: worker state is not destroyed before confirmed "
         "termination");
  expect(PoseLaneWorker::testOnlyRetainedUnconfirmedCount() ==
             retainedBefore + 1,
         "ownership: an unconfirmed worker stays owned by the process");
  if (destroyed) endAfterOwnershipViolation(name);

  // Fixture cleanup only: release the thread, then one bounded termination
  // confirmation per retained State.
  release.signal();
  const std::size_t remaining =
      PoseLaneWorker::testOnlyReclaimRetained(milliseconds(kWaitMs));
  expect(remaining == 0 && PoseLaneWorker::testOnlyRetainedUnconfirmedCount() ==
                               retainedBefore,
         "destroy-unconfirmed: bounded fixture cleanup confirms termination");
  expect(PoseLaneWorker::testOnlyStatesDestroyed() == destroyedBefore + 1,
         "ownership: the retained state is destroyed only after confirmed "
         "termination");
  expect(gFramesLive.load() == 0, "destroy-unconfirmed: no frame leaked");
  std::ostringstream details;
  details << "destroy-ms=" << elapsedMs << " retained=1 reclaimed=1";
  return report(name, details.str());
}

int caseDestroyConfirmed(const Harness& h) {
  const char* name = "destroy-confirmed";
  if (!hostHasContainment()) return notApplicable(name);
  const std::optional<ContainmentDecision> decision = establishContained();
  if (!decision) return report(name, "decision=unavailable");
  const std::size_t retainedBefore =
      PoseLaneWorker::testOnlyRetainedUnconfirmedCount();
  {
    std::unique_ptr<PoseLaneWorker> idle =
        createWorker(*decision, h, kScriptNormal, name);
    const std::size_t before = PoseLaneWorker::testOnlyStatesDestroyed();
    idle.reset();
    expect(PoseLaneWorker::testOnlyStatesDestroyed() == before + 1,
           "ownership: a never-started worker is destroyed (no thread exists)");
  }
  std::unique_ptr<PoseLaneWorker> worker =
      createWorker(*decision, h, kScriptNormal, name);
  if (!worker) return report(name, "worker=none");
  expect(worker->start(), "destroy-confirmed: started");
  waitStatus(*worker, LaneStatus::Available, "destroy-confirmed: Available");
  stopAndJoin(*worker, name);
  expect(worker->timedJoin(milliseconds(0)) == PoseLaneJoinResult::Joined,
         "termination: Joined is idempotent");
  const std::size_t before = PoseLaneWorker::testOnlyStatesDestroyed();
  worker.reset();
  expect(PoseLaneWorker::testOnlyStatesDestroyed() == before + 1 &&
             PoseLaneWorker::testOnlyRetainedUnconfirmedCount() ==
                 retainedBefore,
         "ownership: a confirmed worker's state is destroyed with the worker");
  return report(name, "joined=yes destroyed=yes retained=0");
}

// E5-N01: natural exchange failure with one more frame pending.
int caseExchangeFailurePending(const Harness& h) {
  const char* name = "exchange-failure-pending";
  if (!hostHasContainment()) return notApplicable(name);
  const std::optional<ContainmentDecision> decision = establishContained();
  if (!decision) return report(name, "decision=unavailable");
  std::unique_ptr<PoseLaneWorker> worker =
      createWorker(*decision, h, kScriptFailOnSecond, name);
  if (!worker) return report(name, "worker=none");
  TestClock clock;
  const std::int64_t t0 = 3000000000000LL;
  clock.now = t0;
  worker->testOnlyInstallClock(&testClockNow, &clock);
  Event failedExchange;
  Event go;
  std::atomic<int> exchanges{0};
  worker->testOnlyInstallHook(
      [&](PoseLaneTestPoint point, const PoseLaneTestContext&) {
        if (point == PoseLaneTestPoint::AfterExchange &&
            exchanges.fetch_add(1) == 1) {
          failedExchange.signal();
          expect(go.wait(kWaitMs), "e5-n01 fixture: pause released");
        }
      });
  expect(worker->start(), "e5-n01 fixture: started");
  waitStatus(*worker, LaneStatus::Available, "e5-n01 fixture: Available");
  const std::int64_t p = worker->policy().periodNs();
  SnapshotAudit audit;
  gFramesPeak.store(gFramesLive.load());
  expect(isAccepted(offerWhenIdle(*worker, makeFrame(1, t0, kTsObserved),
                                  "e5-n01 fixture: frame 1")
                        .mailbox),
         "e5-n01 fixture: frame 1 offered");
  expect(waitForRecord(*worker, 1, audit).has_value(),
         "e5-n01 fixture: frame 1 published");
  clock.now = t0 + p;
  expect(isAccepted(offerWhenIdle(*worker, makeFrame(2, t0 + p, kTsObserved),
                                  "e5-n01 fixture: frame 2")
                        .mailbox),
         "e5-n01 fixture: frame 2 offered");
  expect(failedExchange.wait(kWaitMs),
         "e5-n01 fixture: the second exchange failed; the lane is not yet "
         "marked failed");
  // One more frame is accepted while the failed exchange is being reported.
  clock.now = t0 + 2 * p;
  const PoseLaneWorker::CaptureOffer pending =
      worker->offerCapturedFrame(makeFrame(3, t0 + 2 * p, kTsObserved));
  expect(isAccepted(pending.mailbox) &&
             worker->testOnlyMailbox().testOnlyHasPending(),
         "e5-n01 fixture: frame 3 is pending in the mailbox");
  go.signal();
  expect(worker->waitForCompletion(Clock::now() + milliseconds(kWaitMs)),
         "e5-n01 fixture: the worker finished after the failure");
  // Before any coordinator stop:
  expect(worker->testOnlyMailbox().testOnlyClosed(),
         "e5-n01: the mailbox is closed when the worker finishes");
  expect(!worker->testOnlyMailbox().testOnlyHasPending() && frameDestroyed(3),
         "e5-n01: the pending frame is released by worker completion, not "
         "retained until stop");
  expect(gFramesLive.load() == 0, "e5-n01: no live frame after completion");
  clock.now = t0 + 3 * p;
  const PoseLaneWorker::CaptureOffer late =
      worker->offerCapturedFrame(makeFrame(4, t0 + 3 * p, kTsObserved));
  expect(late.gate.decision == GridGateDecision::SkipLaneUnavailable &&
             !late.mailbox && frameDestroyed(4),
         "e5-n01: no offer is made to a finished lane");
  const MailboxOfferOutcome stale = worker->testOnlyMailbox().offer(
      makeFrame(5, t0 + 3 * p, kTsObserved));
  expect(stale == MailboxOfferOutcome::SkippedClosed && frameDestroyed(5),
         "e5-n01: a stale offer after completion is never accepted");
  expect(gFramesPeak.load() <= 3, "e5-n01: at most three live frames");
  stopAndJoin(*worker, name);
  const std::optional<UpperBodyRegionCounters> wc =
      worker->workerCountersAfterJoin();
  expect(wc && wc->dispatched == 2 && wc->sessionFailed == 1 &&
             worker->terminalOutcomeMirror() ==
                 LaneTerminalOutcome::OrdinaryFailure,
         "e5-n01: one success, one failed exchange, OrdinaryFailure latched");
  expect(audit.violations == 0, "t-r2-05-7: snapshots coherent");
  worker.reset();
  expect(gFramesLive.load() == 0, "e5-n01: no frame leaked");
  std::ostringstream details;
  details << "pending-released-at-completion=" << (frameDestroyed(3) ? 1 : 0)
          << " peak-live=" << gFramesPeak.load();
  return report(name, details.str());
}

int caseFrameLifetime(const Harness& h) {
  if (!hostHasContainment()) return notApplicable("frame-lifetime");
  const std::optional<ContainmentDecision> decision = establishContained();
  if (!decision) return report("frame-lifetime", "decision=unavailable");
  std::unique_ptr<PoseLaneWorker> worker =
      createWorker(*decision, h, kScriptSlow, "frame-lifetime");
  if (!worker) return report("frame-lifetime", "worker=none");
  expect(worker->start(), "frame-lifetime: started");
  waitStatus(*worker, LaneStatus::Available, "frame-lifetime: Available");
  SnapshotAudit audit;
  gFramesPeak.store(gFramesLive.load());
  constexpr int kIterations = 10000;
  for (int i = 0; i < kIterations; ++i) {
    // Unpaced capture: the capture side never waits for the worker; a short
    // busy delay spreads the run over several result delays.
    worker->offerCapturedFrame(makeFrame(static_cast<std::uint64_t>(i + 1),
                                         steadyNow(), kTsObserved));
    audit.check(worker->trySnapshot());
    const auto until = Clock::now() + std::chrono::microseconds(300);
    while (Clock::now() < until) {
    }
  }
  stopAndJoin(*worker, "frame-lifetime");
  const long long peak = gFramesPeak.load();
  expect(peak <= 3,
         "t-f05-3: at most three live CapturedFrames (capture, pending, "
         "in-flight)");
  const UpperBodyRegionCounters cc = worker->captureCounters();
  const std::optional<UpperBodyRegionCounters> wc =
      worker->workerCountersAfterJoin();
  expect(cc.superseded > 0, "t-f05-3: pending replacement was exercised");
  expect(wc && wc->dispatched >= 2, "t-f05-3: exchanges overlapped capture");
  expect(wc && wc->expiredAtPublication >= 1,
         "t-f05-3: a 500 ms result exceeds E and is expired at publication");
  expect(audit.violations == 0, "t-r2-05-7: snapshots coherent");
  worker.reset();
  expect(gFramesLive.load() == 0, "t-f05-3: zero live frames after join");
  std::ostringstream details;
  details << "iterations=" << kIterations << " peak-live=" << peak
          << " offered=" << cc.offered << " superseded=" << cc.superseded
          << " dispatched=" << (wc ? wc->dispatched : 0)
          << " expired-at-publication=" << (wc ? wc->expiredAtPublication : 0)
          << " scope=component(no-camera-mat)";
  return report("frame-lifetime", details.str());
}

// Independent reference of the literal E3 gate formula (Phase C original
// section 8.2) for small non-negative offsets.
struct ReferenceGate {
  std::int64_t origin;
  std::int64_t period;
  std::int64_t nextDue;
  bool evaluate(std::int64_t t, std::uint64_t& missed) {
    if (t < nextDue) return false;
    missed = static_cast<std::uint64_t>((t - nextDue) / period);
    nextDue = origin + ((t - origin) / period + 1) * period;
    return true;
  }
};

int caseGrid(const Harness& h) {
  if (!hostHasContainment()) return notApplicable("grid");
  const std::optional<ContainmentDecision> decision = establishContained();
  if (!decision) return report("grid", "decision=unavailable");
  std::unique_ptr<PoseLaneWorker> worker =
      createWorker(*decision, h, kScriptNormal, "grid");
  if (!worker) return report("grid", "worker=none");
  TestClock clock;
  const std::int64_t t0 = 2000000000000LL;
  clock.now = t0;
  worker->testOnlyInstallClock(&testClockNow, &clock);
  expect(worker->start(), "grid: started");
  waitStatus(*worker, LaneStatus::Available, "grid: Available");
  const std::int64_t p = worker->policy().periodNs();
  // The worker fixes the grid origin at the first evaluated capture.
  std::optional<ReferenceGate> reference;
  std::minstd_rand rng(0x6E1Du);
  std::int64_t t = t0;
  std::uint64_t expectedMissed = 0;
  std::uint64_t expectedOffers = 0;
  std::uint64_t expectedRateSkips = 0;
  long long mismatches = 0;
  long long multiOfferIntervals = 0;
  long long shortIntervals = 0;
  std::optional<std::int64_t> lastOffer;
  std::set<std::int64_t> offeredIntervals;
  SnapshotAudit audit;
  for (std::uint64_t i = 1; i <= 2000; ++i) {
    // Bursty capture: mostly small steps, sometimes long gaps (missed ticks),
    // and offers straddling a grid point.
    const unsigned r = rng() % 100;
    std::int64_t step = 1000000 + static_cast<std::int64_t>(rng() % 30000000);
    if (r < 5) step = p * (2 + static_cast<std::int64_t>(rng() % 4)) + 7;
    t += step;
    clock.now = t;
    if (!reference) reference = ReferenceGate{t, p, t};
    std::uint64_t missed = 0;
    const bool referenceOffer = reference->evaluate(t, missed);
    const PoseLaneWorker::CaptureOffer offer =
        worker->offerCapturedFrame(makeFrame(i, t, kTsObserved));
    audit.check(worker->trySnapshot());
    const bool offered = offer.gate.decision == GridGateDecision::Offer;
    if (offered != referenceOffer ||
        (offered && offer.gate.missedTicks != missed)) {
      ++mismatches;
    }
    if (offered) {
      ++expectedOffers;
      expectedMissed += missed;
      const std::int64_t interval = (t - reference->origin) / p;
      if (!offeredIntervals.insert(interval).second) ++multiOfferIntervals;
      if (lastOffer && t - *lastOffer < p) ++shortIntervals;
      lastOffer = t;
    } else {
      ++expectedRateSkips;
    }
  }
  const UpperBodyRegionCounters cc = worker->captureCounters();
  expect(mismatches == 0,
         "t-f05-5: every gate decision and missedTicks equals the literal "
         "grid formula");
  expect(multiOfferIntervals == 0,
         "t-f05-5: at most one offer per grid interval (no catch-up)");
  expect(shortIntervals > 0,
         "t-f05-5: offers closer than P occur (no minimum spacing is "
         "asserted)");
  expect(cc.missedTicks == expectedMissed && cc.skippedRate == expectedRateSkips,
         "t-f05-5: missedTicks and skippedRate counted exactly");
  expect(cc.offered + cc.skippedContention + cc.skippedLaneUnavailable ==
             expectedOffers,
         "t-f05-5: every gate offer reaches exactly one mailbox outcome");
  stopAndJoin(*worker, "grid");
  expect(audit.violations == 0, "t-r2-05-7: snapshots coherent");
  worker.reset();
  expect(gFramesLive.load() == 0, "grid: no frame leaked");
  std::ostringstream details;
  details << "evaluations=2000 offers=" << expectedOffers
          << " missed-ticks=" << expectedMissed
          << " short-intervals=" << shortIntervals;
  return report("grid", details.str());
}

int caseSaturation(const Harness& h) {
  if (!hostHasContainment()) return notApplicable("saturation");
  const std::optional<ContainmentDecision> decision = establishContained();
  if (!decision) return report("saturation", "decision=unavailable");
  std::unique_ptr<PoseLaneWorker> worker =
      createWorker(*decision, h, kScriptNormal, "saturation");
  if (!worker) return report("saturation", "worker=none");
  constexpr std::uint64_t cap = kRegionCounterSaturationCap;
  static_assert(kRegionCounterSaturationCap == kHelperTimingSaturationCap,
                "E3 cap equals the #616 cap");
  UpperBodyRegionCounters capture;
  capture.offered = cap - 1;
  capture.skippedRate = cap - 1;
  capture.missedTicks = cap - 2;
  UpperBodyRegionCounters workerPreset;
  workerPreset.dispatched = cap - 1;
  workerPreset.completedObserved = cap - 1;
  workerPreset.onTime = cap - 1;
  workerPreset.lateAccepted = cap - 1;
  expect(worker->testOnlyPresetCounters(capture, workerPreset),
         "saturation: counters preset before start");
  expect(worker->start(), "saturation: started");
  expect(!worker->testOnlyPresetCounters(capture, workerPreset),
         "saturation: counters cannot be preset after start");
  waitStatus(*worker, LaneStatus::Available, "saturation: Available");
  SnapshotAudit audit;
  std::uint64_t next = 1;
  for (int i = 0; i < 3; ++i) {
    const std::uint64_t s = offerUntilAccepted(*worker, next, kTsObserved, audit);
    expect(waitForRecord(*worker, s, audit).has_value(),
           "saturation: exchange published");
  }
  stopAndJoin(*worker, "saturation");
  const UpperBodyRegionCounters cc = worker->captureCounters();
  const std::optional<UpperBodyRegionCounters> wc =
      worker->workerCountersAfterJoin();
  expect(cc.offered == cap && cc.skippedRate == cap,
         "t-f05-6: capture counters saturate at the cap (single writer)");
  expect(cc.missedTicks <= cap, "t-f05-6: missedTicks never exceeds the cap");
  expect(wc && wc->dispatched == cap && wc->completedObserved == cap &&
             wc->onTime + wc->lateAccepted >= cap && wc->onTime <= cap &&
             wc->lateAccepted <= cap,
         "t-f05-6: worker counters saturate at the cap (single writer)");
  worker.reset();
  return report("saturation", "cap=999999999");
}

int caseFacePoseIsolation(const Harness& h) {
  if (!hostHasContainment()) return notApplicable("face-pose-isolation");
  const std::optional<ContainmentDecision> decision = establishContained();
  if (!decision) return report("face-pose-isolation", "decision=unavailable");
  HelperSessionConfig face;
  face.executablePath = h.syntheticHelper;
  face.enableFrameTransport = true;
  const std::optional<HelperSessionConfig> faceAuthorized =
      decision->authorizeLaunch(face);
  expect(faceAuthorized && faceAuthorized->transportLane == CleanupLane::Face &&
             faceAuthorized->launchContainment ==
                 *decision->launchContainment(),
         "isolation: Face authorized under the same decision");
  if (!faceAuthorized) return report("face-pose-isolation", "face=none");
  HelperProcessSession faceSession(*faceAuthorized, 1);
  expect(faceSession.start(), "isolation: Face session started");

  std::unique_ptr<PoseLaneWorker> worker =
      createWorker(*decision, h, kScriptIgnoreStop, "face-pose-isolation");
  if (!worker) return report("face-pose-isolation", "worker=none");
  expect(worker->start(), "isolation: Pose worker started");
  waitStatus(*worker, LaneStatus::Available, "isolation: Pose Available");

  SnapshotAudit audit;
  std::uint64_t next = 1;
  long long faceOkConcurrent = 0;
  std::uint64_t lastAccepted = 0;
  for (int i = 0; i < 50; ++i) {
    FrameRef frame = makeFrame(next++, steadyNow(), 7000000 + i);
    FramePixelView view;
    view.data = frame->pixels();
    view.width = frame->width();
    view.height = frame->height();
    const HelperTrackOutcome out =
        faceSession.trackWithFrame(frame->legacyTimestampMs(), view);
    if (out.ok) ++faceOkConcurrent;
    const PoseLaneWorker::CaptureOffer offer =
        worker->offerCapturedFrame(std::move(frame));
    if (isAccepted(offer.mailbox)) lastAccepted = next - 1;
    audit.check(worker->trySnapshot());
    std::this_thread::sleep_for(milliseconds(10));
  }
  expect(faceOkConcurrent == 50,
         "isolation: Face exchanges succeed while the Pose lane exchanges");
  expect(lastAccepted != 0, "isolation: Pose frames offered concurrently");

  HelperProcessCleanupRegistry& registry = HelperProcessCleanupRegistry::instance();
  registry.holdCleanupForTest(CleanupLane::UpperBody, true);
  test_seam::setForceNextChildCleanupTimeout(true);
  stopAndJoin(*worker, "isolation");
  expect(worker->statusMirror() == LaneStatus::StopDeferred,
         "t-f02-3: an unresolved Pose child is transferred (StopDeferred)");
  expect(registry.pendingCountForTest(CleanupLane::UpperBody,
                                      CleanupKind::ChildProcess,
                                      PoseLaneWorker::kFirstLaneGeneration) == 1,
         "t-f02-3: the pending Pose child is an UpperBody ChildProcess entry");

  long long faceOkAfter = 0;
  for (int i = 0; i < 100; ++i) {
    FrameRef frame = makeFrame(next++, steadyNow(), 7100000 + i);
    FramePixelView view;
    view.data = frame->pixels();
    view.width = frame->width();
    view.height = frame->height();
    if (faceSession.trackWithFrame(frame->legacyTimestampMs(), view).ok) {
      ++faceOkAfter;
    }
  }
  expect(faceOkAfter == 100,
         "t-f02-3: 100 Face exchanges succeed with a pending Pose child");
  expect(registry.pendingCountForTest(CleanupLane::Face, CleanupKind::Writer, 1) ==
                 0 &&
             registry.pendingCountForTest(CleanupLane::Face,
                                          CleanupKind::ChildProcess, 1) == 0,
         "t-f02-3: the Face lane has no pending entry");
  registry.holdCleanupForTest(CleanupLane::UpperBody, false);
  const bool resolved = waitUntil(
      [&] {
        registry.pump();
        return registry.pendingCountForTest(CleanupLane::UpperBody,
                                            CleanupKind::ChildProcess,
                                            PoseLaneWorker::kFirstLaneGeneration) ==
               0;
      },
      kWaitMs);
  expect(resolved, "isolation: the Pose registry entry resolves after release");
  const HelperChildCleanupDisposition faceCleanup =
      faceSession.resolveChildCleanup();
  expect(faceCleanup == HelperChildCleanupDisposition::ConfirmedRelease,
         "isolation: Face stops with confirmed release");
  expect(audit.violations == 0, "t-r2-05-7: snapshots coherent");
  worker.reset();
  expect(gFramesLive.load() == 0, "isolation: no frame leaked");
  std::ostringstream details;
  details << "face-concurrent=" << faceOkConcurrent
          << " face-after=" << faceOkAfter << " pose-final=StopDeferred";
  return report("face-pose-isolation", details.str());
}

// T-F04-4 at the worker level: a Pose child that never acknowledges stop.
// The worker's cleanup resolves the child (confirmed or transferred), and its
// completion falls within J_lane (Phase C-R1 section 6.5; coordinator-side
// enforcement and fast exit are E6-D). Windows also asserts the session stop
// bound S_run + 250 ms; POSIX records elapsed only (sleep-count path).
int caseStopIgnored(const Harness& h) {
  if (!hostHasContainment()) return notApplicable("stop-ignored");
  const std::optional<ContainmentDecision> decision = establishContained();
  if (!decision) return report("stop-ignored", "decision=unavailable");
  std::unique_ptr<PoseLaneWorker> worker =
      createWorker(*decision, h, kScriptIgnoreStop, "stop-ignored");
  if (!worker) return report("stop-ignored", "worker=none");
  expect(worker->start(), "stop-ignored: started");
  waitStatus(*worker, LaneStatus::Available, "stop-ignored: Available");
  SnapshotAudit audit;
  std::uint64_t next = 1;
  const std::uint64_t s1 = offerUntilAccepted(*worker, next, kTsObserved, audit);
  expect(waitForRecord(*worker, s1, audit).has_value(),
         "stop-ignored: one exchange published");
#ifdef _WIN32
  constexpr long long kLaneJoinDeadlineMs = 15000;
  constexpr long long kStopRunBoundMs = 4000 + 250;
#else
  constexpr long long kLaneJoinDeadlineMs = 17000;
#endif
  const auto stopAt = Clock::now();
  worker->requestStop();
  const bool done = worker->waitForCompletion(
      stopAt + milliseconds(kLaneJoinDeadlineMs));
  const long long elapsedMs = static_cast<long long>(
      std::chrono::duration_cast<milliseconds>(Clock::now() - stopAt).count());
  expect(done, "t-f04-4: worker completion within J_lane after stop");
#ifdef _WIN32
  expect(elapsedMs <= kStopRunBoundMs,
         "t-f04-4: Windows stop of an ignoring child within S_run + 250 ms");
#endif
  expect(worker->timedJoin(milliseconds(kWaitMs)) == PoseLaneJoinResult::Joined,
         "stop-ignored: termination confirmed");
  const LaneStatus final = worker->statusMirror();
  expect(final == LaneStatus::Stopped || final == LaneStatus::StopDeferred,
         "t-f04-4: an ignoring child is confirmed released or transferred");
  expect(worker->terminalOutcomeMirror() == LaneTerminalOutcome::None,
         "stop-ignored: an ignored stop is not a lane failure");
  worker.reset();
  expect(gFramesLive.load() == 0, "stop-ignored: no frame leaked");
  std::ostringstream details;
  details << "final=" << statusName(final) << " elapsed-ms=" << elapsedMs;
  return report("stop-ignored", details.str());
}

int caseContainmentRefusal(const Harness& h, bool legacy) {
  const char* name = legacy ? "containment-legacy" : "containment-rejected";
  ContainmentDecision decision =
      legacy ? establishContainmentDecision(ContainmentStartupRequest::FaceOnly,
                                            ContainmentQualification{})
             : establishContainmentDecision(
                   ContainmentStartupRequest::MultiRegion,
                   ContainmentQualification{});
  expect(decision.kind() == (legacy ? ContainmentDecisionKind::LegacyFaceOnly
                                    : ContainmentDecisionKind::Rejected),
         std::string(name) + ": fixture decision");
  const std::optional<HelperSessionConfig> config = poseRoute(h, kScriptNormal);
  expect(config.has_value(), std::string(name) + ": Pose route configuration");
  if (!config) return report(name, "route=none");
  const PoseLaneWorker::CreateResult created = PoseLaneWorker::create(
      decision, *config, UpperBodySchedulePolicy::nominal());
  expect(created.worker == nullptr,
         legacy ? "containment: no Pose worker is created under LegacyFaceOnly"
                : "containment: no Pose worker is created under a Rejected "
                  "decision");
  expect(created.refusal == PoseLaneWorkerRefusal::DecisionNotContained,
         std::string(name) + ": refused as not Contained");
  return report(name, "worker=none");
}

int caseContainmentRoute(const Harness& h) {
  if (!hostHasContainment()) return notApplicable("containment-route");
  const std::optional<ContainmentDecision> decision = establishContained();
  if (!decision) return report("containment-route", "decision=unavailable");
  const std::optional<HelperSessionConfig> pose = poseRoute(h, kScriptNormal);
  if (!pose) return report("containment-route", "route=none");
  HelperSessionConfig faceConfig;
  faceConfig.executablePath = h.syntheticHelper;
  PoseLaneWorker::CreateResult faceResult = PoseLaneWorker::create(
      *decision, faceConfig, UpperBodySchedulePolicy::nominal());
  expect(!faceResult.worker &&
             faceResult.refusal == PoseLaneWorkerRefusal::NotPoseRoute,
         "containment: a Face configuration is never a Pose worker");
  HelperSessionConfig wrongLane = *pose;
  wrongLane.transportLane = CleanupLane::Face;
  PoseLaneWorker::CreateResult laneResult = PoseLaneWorker::create(
      *decision, wrongLane, UpperBodySchedulePolicy::nominal());
  expect(!laneResult.worker &&
             laneResult.refusal == PoseLaneWorkerRefusal::NotPoseRoute,
         "containment: the Pose worker keeps the UpperBody lane");
  HelperSessionConfig preset = *pose;
  preset.launchContainment = HelperLaunchContainment::None;
  PoseLaneWorker::CreateResult presetResult = PoseLaneWorker::create(
      *decision, preset, UpperBodySchedulePolicy::nominal());
  expect(presetResult.worker &&
             presetResult.worker->authorizedConfig().launchContainment ==
                 *decision->launchContainment(),
         "containment: a caller-chosen None policy is overwritten by the "
         "decision (never downgraded)");
  return report("containment-route", "refusals=2");
}

// ===========================================================================
// #673: the worker's published diagnostics.

std::optional<PoseWorkerDiagnostics> diagnosticsOf(PoseLaneWorker& worker) {
  return worker.latestDiagnostics();
}

// One worker on a fixed clock whose diagnostics reader can be held between
// taking the published copy and reading it, as if the capture thread had been
// descheduled there. While it is held, nothing else reads the diagnostics.
class DiagnosticsReaderFixture {
 public:
  DiagnosticsReaderFixture(const ContainmentDecision& decision,
                           const Harness& h, const char* script,
                           std::string label)
      : label_(std::move(label)),
        worker_(createWorker(decision, h, script, label_)) {
    if (!worker_) return;
    worker_->testOnlyInstallClock(&testClockNow, &clock_);
    worker_->testOnlyInstallHook(
        [this](PoseLaneTestPoint point, const PoseLaneTestContext&) {
          if (point == PoseLaneTestPoint::AfterExchange) {
            exchanges_.fetch_add(1);
          } else if (point == PoseLaneTestPoint::DiagnosticsTaken &&
                     holdNext_.exchange(false)) {
            held_.store(true);
            waitUntil([this] { return !held_.load(); }, 3 * kWaitMs);
          }
        });
    expect(worker_->start(), label_ + ": started");
    waitStatus(*worker_, LaneStatus::Available, label_ + ": Available");
  }
  ~DiagnosticsReaderFixture() {
    if (reader_.joinable()) releaseReader();
  }

  bool ready() const {
    return worker_ && worker_->statusMirror() == LaneStatus::Available;
  }
  PoseLaneWorker& worker() { return *worker_; }

  void offer() {
    captureNs_ += 4 * worker_->policy().periodNs();
    clock_.now.store(captureNs_);
    offerWhenIdle(*worker_, makeFrame(++offered_, captureNs_, kTsObserved),
                  label_);
  }
  // Every offered frame's exchange has returned.
  bool exchanged() {
    return waitUntil([this] { return exchanges_.load() == offered_; },
                     kShortWaitMs);
  }
  // ... and the worker is waiting for the next one.
  bool processed() {
    return exchanged() &&
           waitUntil(
               [this] {
                 return worker_->testOnlyMailbox().testOnlyWaitingTakers() == 1;
               },
               kShortWaitMs);
  }
  void holdReader() {
    holdNext_.store(true);
    reader_ = std::thread([this] { copy_ = worker_->latestDiagnostics(); });
    expect(waitUntil([this] { return held_.load(); }, kWaitMs),
           label_ + ": fixture: the diagnostics reader is held");
  }
  PoseWorkerDiagnostics releaseReader() {
    held_.store(false);
    reader_.join();
    return copy_;
  }

 private:
  const std::string label_;
  TestClock clock_;
  std::int64_t captureNs_ = 1000000000000LL;
  std::uint64_t offered_ = 0;
  std::atomic<std::uint64_t> exchanges_{0};
  std::atomic<bool> holdNext_{false};
  std::atomic<bool> held_{false};
  PoseWorkerDiagnostics copy_;
  std::thread reader_;
  std::unique_ptr<PoseLaneWorker> worker_;
};

bool isWholeCopy(const PoseWorkerDiagnostics& d, std::uint64_t exchanges) {
  return d.completed == exchanges && d.counters.dispatched == exchanges &&
         d.counters.completedObserved == exchanges &&
         d.captureToDispatch.samples == exchanges &&
         d.exchange.samples == exchanges &&
         d.captureToResult.samples == exchanges &&
         d.failureReason == PoseFailureReason::None;
}

// R1 F01: a held diagnostics reader never delays the worker.
void diagnosticsReaderContention(const ContainmentDecision& decision,
                                 const Harness& h) {
  {
    const std::string label = "diagnostics contention";
    DiagnosticsReaderFixture f(decision, h, kScriptNormal, label);
    if (!f.ready()) return;
    f.offer();
    expect(f.processed(), label + ": one exchange before the contention");
    f.holdReader();
    bool processed = true;
    for (int i = 0; processed && i < 3; ++i) {
      f.offer();
      processed = f.processed();
    }
    expect(processed, label + ": dispatch and processing continue while the "
                              "reader is held");
    const std::optional<UpperBodyConsumption> s = f.worker().trySnapshot();
    expect(s && s->record && s->record->captureSequence == 4,
           label + ": observations are published while the reader is held");
    expect(isWholeCopy(f.releaseReader(), 1),
           label + ": the held copy is whole and was not overwritten");
    expect(isWholeCopy(f.worker().latestDiagnostics(), 4),
           label + ": the newest publication is read once the reader resumes");
    f.offer();
    expect(f.processed() && isWholeCopy(f.worker().latestDiagnostics(), 5),
           label + ": later publications arrive as before");
    stopAndJoin(f.worker(), label);
  }
  {
    const std::string label = "diagnostics contention stop";
    DiagnosticsReaderFixture f(decision, h, kScriptNormal, label);
    if (!f.ready()) return;
    f.holdReader();
    f.offer();
    expect(f.exchanged(), label + ": the frame is dispatched");
    f.worker().requestStop();
    expect(f.worker().waitForCompletion(Clock::now() +
                                        milliseconds(kShortWaitMs)),
           label + ": the worker stops while the reader is held");
    expect(isWholeCopy(f.releaseReader(), 0),
           label + ": the held copy is the one taken");
    stopAndJoin(f.worker(), label);
    expect(f.worker().latestDiagnostics().counters.dispatched == 1,
           label + ": the last publication is read after the stop");
  }
  {
    const std::string label = "diagnostics contention failure";
    DiagnosticsReaderFixture f(decision, h, kScriptFailOnSecond, label);
    if (!f.ready()) return;
    f.offer();
    expect(f.processed(), label + ": one exchange before the contention");
    f.holdReader();
    f.offer();
    expect(waitUntil(
               [&] {
                 return f.worker().terminalOutcomeMirror() ==
                        LaneTerminalOutcome::OrdinaryFailure;
               },
               kShortWaitMs),
           label + ": the failure is terminal while the reader is held");
    expect(f.worker().waitForCompletion(Clock::now() +
                                        milliseconds(kShortWaitMs)),
           label + ": cleanup completes while the reader is held");
    expect(isWholeCopy(f.releaseReader(), 1),
           label + ": the held copy is the one taken");
    const PoseWorkerDiagnostics last = f.worker().latestDiagnostics();
    expect(last.failureReason == PoseFailureReason::ChildExit &&
               last.counters.dispatched == 2 && last.completed == 1,
           label + ": the reason and the final counts are kept for the reader");
    stopAndJoin(f.worker(), label);
  }
}

int caseDiagnostics(const Harness& h) {
  const char* name = "diagnostics";
  if (!hostHasContainment()) return notApplicable(name);
  const std::optional<ContainmentDecision> decision = establishContained();
  if (!decision) return report(name, "decision=unavailable");
  std::unique_ptr<PoseLaneWorker> worker =
      createWorker(*decision, h, kScriptNormal, name);
  if (!worker) return report(name, "worker=none");
  const std::int64_t p = worker->policy().periodNs();
  const std::int64_t e = worker->policy().expiryNs();
  constexpr std::int64_t kMs = 1000000;
  // A fixed clock: it moves only to each frame's dispatch time and, for one
  // frame, inside its publication.
  TestClock clock;
  std::atomic<std::int64_t> dispatchAt{0};
  std::atomic<std::int64_t> publishAt{0};
  worker->testOnlyInstallClock(&testClockNow, &clock);
  worker->testOnlyInstallHook(
      [&](PoseLaneTestPoint point, const PoseLaneTestContext&) {
        if (point == PoseLaneTestPoint::AfterTake) {
          clock.now.store(dispatchAt.load());
        } else if (point == PoseLaneTestPoint::PublishLocked &&
                   publishAt.load() != 0) {
          clock.now.store(publishAt.load());
        }
      });
  const std::optional<PoseWorkerDiagnostics> before = diagnosticsOf(*worker);
  expect(before && before->completed == 0 &&
             before->captureToDispatch.samples == 0 &&
             before->failureReason == PoseFailureReason::None,
         "diagnostics: nothing is measured before the first frame");
  expect(worker->start(), "diagnostics: started");
  waitStatus(*worker, LaneStatus::Available, "diagnostics: Available");

  std::uint64_t sequence = 0;
  std::int64_t captureNs = 1000000000000LL;
  const auto exchange = [&](long long ts, std::int64_t dispatchAgeNs,
                            std::int64_t publishAgeNs) {
    captureNs += 4 * p;
    dispatchAt.store(captureNs + dispatchAgeNs);
    publishAt.store(publishAgeNs == 0 ? 0 : captureNs + publishAgeNs);
    offerWhenIdle(*worker, makeFrame(++sequence, captureNs, ts), name);
    // Concurrent reads while the worker publishes (the TSan build's subject).
    waitUntil(
        [&] {
          worker->latestDiagnostics();
          UpperBodyFrameMailbox& box = worker->testOnlyMailbox();
          return !box.testOnlyHasPending() && box.testOnlyWaitingTakers() == 1;
        },
        kWaitMs);
    return diagnosticsOf(*worker);
  };

  std::optional<PoseWorkerDiagnostics> d = exchange(kTsObserved, 30 * kMs, 0);
  expect(d && d->counters.dispatched == 1 && d->completed == 1 &&
             d->counters.completedObserved == 1,
         "diagnostics: a successful observation");
  expect(d && d->captureToDispatch.lastUs == 30000 &&
             d->captureToResult.lastUs == 30000,
         "diagnostics: capture-to-dispatch and capture-to-result");
  expect(d && d->exchange.samples == 1 && d->exchange.lastUs == 0 &&
             d->resultWait.samples == 1,
         "diagnostics: a measured zero is a sample");
  expect(d && d->observationInterval.samples == 0,
         "diagnostics: one observation has no interval");
  expect(d && d->inference.samples == 1 && d->inference.lastUs == 1000,
         "diagnostics: the helper's inference time");
  d = exchange(kTsPartial, 50 * kMs, 0);
  expect(d && d->counters.completedPartial == 1 &&
             d->observationInterval.samples == 1 &&
             d->observationInterval.lastUs ==
                 static_cast<std::uint64_t>((4 * p + 20 * kMs) / 1000),
         "diagnostics: a partial observation and the observation interval");
  d = exchange(kTsNoDetection, 10 * kMs, 0);
  expect(d && d->counters.completedNoDetection == 1 && d->completed == 3 &&
             d->failureReason == PoseFailureReason::None,
         "diagnostics: no detection is an outcome, never a failure");
  d = exchange(kTsNoInference, 0, 0);
  expect(d && d->completed == 4 && d->inference.samples == 3 &&
             d->inference.lastUs == 3000,
         "diagnostics: a missing inference time is not recorded as 0");
  d = exchange(kTsObserved, e + kMs, 0);
  expect(d && d->counters.expiredBeforeDispatch == 1 && d->completed == 4 &&
             d->counters.dispatched == 4 &&
             d->captureToDispatch.lastUs ==
                 static_cast<std::uint64_t>((e + kMs) / 1000),
         "diagnostics: an expired frame keeps the delay that expired it");
  d = exchange(kTsObserved, 5 * kMs, e + kMs);
  expect(d && d->counters.expiredAtPublication == 1 && d->completed == 5 &&
             d->observationInterval.samples == 3,
         "diagnostics: a result expired at publication is completed, not "
         "observed");
  stopAndJoin(*worker, name);
  const std::optional<UpperBodyRegionCounters> wc =
      worker->workerCountersAfterJoin();
  const std::optional<PoseWorkerDiagnostics> after = diagnosticsOf(*worker);
  expect(wc && after && after->counters.dispatched == wc->dispatched &&
             after->counters.completedObserved == wc->completedObserved &&
             after->counters.onTime == wc->onTime &&
             after->counters.lateAccepted == wc->lateAccepted &&
             after->failureReason == PoseFailureReason::None &&
             worker->terminalOutcomeMirror() == LaneTerminalOutcome::None,
         "diagnostics: the copy equals the worker's own counters; a stop is "
         "not a failure");
  worker.reset();
  diagnosticsReaderContention(*decision, h);
  expect(gFramesLive.load() == 0, "diagnostics: no frame leaked");
  return report(name, "exchanges=5");
}

int caseDiagnosticsFailure(const Harness& h) {
  const char* name = "diagnostics-failure";
  if (!hostHasContainment()) return notApplicable(name);
  const std::optional<ContainmentDecision> decision = establishContained();
  if (!decision) return report(name, "decision=unavailable");
  Harness missing = h;
#ifdef _WIN32
  missing.self = "C:\\lvk-e5-synthetic\\missing\\python.exe";
#else
  missing.self = "/lvk-e5-synthetic/missing/python3";
#endif
  struct FailureCase {
    const char* label;
    const Harness& harness;
    const char* script;
    PoseFailureReason reason;
    std::uint64_t dispatched;
    std::uint64_t completed;
    bool throwAfterStart;
  };
  const FailureCase cases[] = {
      {"launch-failure", missing, kScriptNormal,
       PoseFailureReason::LaunchFailure, 0, 0, false},
      {"exit-before-ready", h, kScriptExitBeforeReady,
       PoseFailureReason::ChildExit, 0, 0, false},
      {"child-exit", h, kScriptFailOnSecond, PoseFailureReason::ChildExit, 2, 1,
       false},
      {"result-timeout", h, kScriptNoResult, PoseFailureReason::ResultTimeout,
       1, 0, false},
      {"malformed-message", h, kScriptMalformed,
       PoseFailureReason::MalformedMessage, 1, 0, false},
      {"frame-ack-mismatch", h, kScriptAckMismatch,
       PoseFailureReason::FrameAckMismatch, 1, 0, false},
      {"stderr-limit", h, kScriptStderrFlood, PoseFailureReason::StderrLimit, 1,
       0, false},
      {"exception", h, kScriptNormal, PoseFailureReason::Unknown, 0, 0, true},
  };
  for (const FailureCase& c : cases) {
    const std::string label = std::string("diagnostics-failure ") + c.label;
    std::unique_ptr<PoseLaneWorker> worker =
        createWorker(*decision, c.harness, c.script, label);
    if (!worker) continue;
    if (c.throwAfterStart) {
      worker->testOnlyInstallHook(
          [](PoseLaneTestPoint point, const PoseLaneTestContext&) {
            if (point == PoseLaneTestPoint::AfterSessionStart) {
              throw std::runtime_error("synthetic");
            }
          });
    }
    expect(worker->start(), label + ": started");
    std::uint64_t next = 1;
    std::optional<PoseWorkerDiagnostics> atOutcome;
    const bool failed = waitUntil(
        [&] {
          if (worker->terminalOutcomeMirror() != LaneTerminalOutcome::None) {
            atOutcome = diagnosticsOf(*worker);
            return true;
          }
          worker->offerCapturedFrame(
              makeFrame(next++, steadyNow(), kTsObserved));
          return false;
        },
        kWaitMs);
    expect(failed && worker->terminalOutcomeMirror() ==
                         LaneTerminalOutcome::OrdinaryFailure,
           label + ": the lane failed as an ordinary failure");
    expect(atOutcome && atOutcome->failureReason == c.reason,
           label + ": the reason is known as soon as the outcome is (got " +
               (atOutcome ? std::to_string(
                                static_cast<int>(atOutcome->failureReason))
                          : std::string("no copy")) +
               ")");
    expect(atOutcome && atOutcome->counters.dispatched == c.dispatched &&
               atOutcome->completed == c.completed &&
               atOutcome->exchange.samples == c.completed,
           label + ": a failed exchange is dispatched, never completed or "
                   "timed");
    stopAndJoin(*worker, label);
    const std::optional<PoseWorkerDiagnostics> after = diagnosticsOf(*worker);
    expect(after && after->failureReason == c.reason,
           label + ": cleanup and stop keep the first reason");
  }
  // Categories that name no launch or exchange failure are never explained.
  using Category = HelperDiagnosticCategory;
  expect(poseFailureReasonFromSession(Category::None, false) ==
                 PoseFailureReason::Unknown &&
             poseFailureReasonFromSession(Category::ShutdownTimeout, false) ==
                 PoseFailureReason::Unknown &&
             poseFailureReasonFromSession(static_cast<Category>(99), true) ==
                 PoseFailureReason::Unknown,
         "diagnostics-failure: an ambiguous category is unknown");
  expect(poseFailureReasonFromSession(Category::ReadyTimeout, false) ==
                 PoseFailureReason::ReadyTimeout &&
             poseFailureReasonFromSession(Category::FrameWriteTimeout, false) ==
                 PoseFailureReason::FrameWriteTimeout &&
             poseFailureReasonFromSession(Category::ResultTimeout, true) ==
                 PoseFailureReason::ResultTimeout,
         "diagnostics-failure: the stderr limit explains only its own "
         "category");
  return report(name, "reasons=8");
}

// ===========================================================================
// #676: bounded automatic replacement of a timed-out Pose session
// (docs/TRACKING_SPEC.md section 18.8). Every delay and the healthy period run
// on an injected lane clock; only the session's own result deadline is real.

constexpr std::int64_t kNsPerMs = 1000000;
constexpr int kRecoveryResultTimeoutMs = 1000;
constexpr int kRecoveryReadyTimeoutMs = 3000;

// No child of this process exists, running or unreaped (Linux: every kind of
// child), and no process is left in the containment Job (Windows).
bool noHelperChild() {
#ifdef _WIN32
  return test_seam::inspectWindowsJobHolderForTest().activeProcesses == 0;
#else
  siginfo_t info{};
  return waitid(P_ALL, 0, &info, WEXITED | WNOHANG | WNOWAIT) == -1 &&
         errno == ECHILD;
#endif
}

bool nothingRetained() {
  HelperProcessCleanupRegistry& registry =
      HelperProcessCleanupRegistry::instance();
  return registry.snapshotForTest().pending == 0 &&
         registry.childFallbackReservationCountForTest() == 0;
}

int openDescriptors() {
#ifdef _WIN32
  return 0;  // the Job and the registry are the Windows evidence
#else
  int count = 0;
  if (DIR* dir = opendir("/proc/self/fd")) {
    while (readdir(dir) != nullptr) ++count;
    closedir(dir);
  }
  return count;
#endif
}

struct RecoveryRig {
  RecoveryRig(const ContainmentDecision& decision, const Harness& h,
              std::string caseLabel)
      : label(std::move(caseLabel)) {
    clock.now = 1000000 * kNsPerMs;
    std::optional<HelperSessionConfig> config =
        poseRoute(h, kScriptFaultByFrame);
    expect(config.has_value(), label + ": Pose route configuration");
    if (!config) return;
    config->resultTimeoutMs = kRecoveryResultTimeoutMs;
    config->readyTimeoutMs = kRecoveryReadyTimeoutMs;
    PoseLaneWorker::CreateResult created = PoseLaneWorker::create(
        decision, *config, UpperBodySchedulePolicy::nominal());
    expect(created.worker != nullptr, label + ": worker created");
    worker = std::move(created.worker);
    if (!worker) return;
    period = worker->policy().periodNs();
    worker->testOnlyInstallClock(&testClockNow, &clock);
    worker->testOnlyInstallHook(
        [this](PoseLaneTestPoint point, const PoseLaneTestContext& context) {
          if (point == PoseLaneTestPoint::AfterSessionStart) {
            sessions.fetch_add(1);
          } else if (point == PoseLaneTestPoint::BeforeAdmission) {
            // The replacement does not exist yet: a child now is the old one.
            // (Bounded wait: Job accounting may trail a confirmed exit.)
            if (!waitUntil([] { return noHelperChild(); }, kShortWaitMs) ||
                !nothingRetained()) {
              overlaps.fetch_add(1);
            }
            admittedAtNs.store(clock.now.load());
            admissions.fetch_add(1);
          }
          if (at) at(point, context);
        });
  }
  ~RecoveryRig() { worker.reset(); }

  UpperBodyFrameMailbox& box() { return worker->testOnlyMailbox(); }
  PoseWorkerDiagnostics diag() { return worker->latestDiagnostics(); }
  LaneStatus status() { return worker->statusMirror(); }

  void start() {
    expect(worker->start(), label + ": started");
    waitStatus(*worker, LaneStatus::Available, label + ": Available");
  }

  // Offers a frame captured `stepNs` after the previous clock value.
  std::uint64_t offer(long long ts, std::int64_t stepNs = 0) {
    clock.now.fetch_add(stepNs > 0 ? stepNs : period);
    offerWhenIdle(*worker, makeFrame(++sequence, clock.now.load(), ts), label);
    return sequence;
  }

  // One successful exchange.
  void exchange(long long ts, std::int64_t stepNs = 0) {
    const std::uint64_t before = diag().completed;
    offer(ts, stepNs);
    expect(waitUntil([&] { return diag().completed == before + 1; }, kWaitMs),
           label + ": the exchange completes");
  }

  // One exchange that ends the session; returns the status it led to.
  LaneStatus fail(long long ts) {
    const std::size_t waits = box().testOnlyDueWaits();
    const int before = admissions.load();
    offer(ts);
    waitUntil(
        [&] {
          return worker->completionSignaled() || admissions.load() != before ||
                 (status() == LaneStatus::Recovering &&
                  box().testOnlyDueWaits() > waits);
        },
        kWaitMs);
    return status();
  }

  // Advances the lane clock while the worker waits out a delay. True if it is
  // still waiting after it read the new time.
  bool stillWaitingAfter(std::int64_t ns) {
    const std::size_t waits = box().testOnlyDueWaits();
    const int before = admissions.load();
    clock.now.fetch_add(ns);
    box().testOnlyWake();
    waitUntil(
        [&] {
          return box().testOnlyDueWaits() > waits ||
                 admissions.load() != before ||
                 status() != LaneStatus::Recovering;
        },
        kWaitMs);
    return status() == LaneStatus::Recovering &&
           box().testOnlyDueWaits() > waits;
  }

  // One recoverable timeout through to the replacement's readiness, with the
  // delay it must have waited. False ends the case: the lane did not recover.
  bool recover(std::int64_t delayMs) {
    const std::string text = label + " (" + std::to_string(delayMs) + " ms)";
    const std::uint64_t generation = 1u + diag().recovery.launched;
    const int before = admissions.load();
    const bool recovering = fail(kTsNoResult) == LaneStatus::Recovering ||
                            admissions.load() != before;
    expect(recovering,
           text + ": a result timeout after a valid exchange is recoverable");
    if (!recovering) {
      stopAndJoin(*worker, text);
      return false;
    }
    const std::int64_t failedAt = clock.now.load();
    const PoseWorkerDiagnostics d = diag();
    expect(d.recovery.state == PoseRecoveryState::Backoff &&
               d.recovery.failure == PoseFailureReason::ResultTimeout &&
               d.failureReason == PoseFailureReason::None &&
               worker->terminalOutcomeMirror() == LaneTerminalOutcome::None,
           text + ": the failure is reported as recovering, not as terminal");
    const std::optional<UpperBodyConsumption> s = worker->trySnapshot();
    audit.check(s);
    expect(s && !s->record && s->laneGeneration == generation + 1 &&
               s->availability == RegionAvailability::Unavailable,
           text + ": the old record is gone and its generation has ended");
    const PoseLaneWorker::CaptureOffer refused = worker->offerCapturedFrame(
        makeFrame(++sequence, clock.now.load(), kTsObserved));
    expect(refused.gate.decision == GridGateDecision::SkipLaneUnavailable,
           text + ": no frame is scheduled while recovering");
    expect(stillWaitingAfter(delayMs * kNsPerMs - 1) &&
               admissions.load() == before,
           text + ": nothing is launched before the delay is over");
    stillWaitingAfter(1);
    waitStatus(*worker, LaneStatus::Available,
               text + ": the replacement becomes Available");
    expect(admissions.load() == before + 1 &&
               admittedAtNs.load() == failedAt + delayMs * kNsPerMs,
           text + ": the replacement is admitted exactly at its delay");
    return true;
  }

  // A stop already requested: bounded completion and nothing left behind.
  void finish(LaneStatus final, LaneTerminalOutcome terminal,
              std::uint64_t launched, const std::string& text) {
    stopAndJoin(*worker, text);
    expect(status() == final && worker->terminalOutcomeMirror() == terminal,
           text + ": final status " + statusName(final) + ", terminal " +
               terminalName(terminal) + " (got " + statusName(status()) + ", " +
               terminalName(worker->terminalOutcomeMirror()) + ")");
    expect(diag().recovery.launched == launched,
           text + ": exactly " + std::to_string(launched) + " replacement(s)");
    expect(overlaps.load() == 0,
           text + ": no replacement is admitted while an old child exists");
    if (final == LaneStatus::Stopped) {
      expect(waitUntil([] { return noHelperChild(); }, kShortWaitMs) &&
                 nothingRetained(),
             text + ": no surviving child and nothing retained");
    }
    expect(audit.violations == 0, text + ": every snapshot is coherent");
    expect(gFramesLive.load() == 0, text + ": no frame is held");
  }

  std::string label;
  TestClock clock;
  std::int64_t period = 0;
  std::uint64_t sequence = 0;
  SnapshotAudit audit;
  std::atomic<int> sessions{0};
  std::atomic<int> admissions{0};
  std::atomic<int> overlaps{0};
  std::atomic<std::int64_t> admittedAtNs{0};
  PoseLaneTestHook at;  // a case's own step; set before start()
  std::unique_ptr<PoseLaneWorker> worker;  // destroyed first
};

// The budget and the eligibility rule, without a worker.
int caseRecoveryPolicy() {
  constexpr std::int64_t kSecond = 1000000000;
  constexpr std::int64_t kStart = 500 * kSecond;
  using Budget = PoseRecoveryBudget;

  Budget streak;
  bool delays = true;
  for (const std::int64_t delay : {1 * kSecond, 3 * kSecond, 5 * kSecond}) {
    delays = delays && !streak.exhausted() && streak.consumeAttempt() == delay;
  }
  expect(delays && streak.attemptsUsed() == 3,
         "budget: three attempts after 1, 3, and 5 seconds");
  expect(streak.exhausted() && !streak.consumeAttempt() &&
             streak.attemptsUsed() == 3,
         "budget: a fourth attempt does not exist");

  // Successful exchanges every `step`, from `from` until just past `span`.
  const auto exchanges = [](Budget& budget, std::int64_t from,
                            std::int64_t span, std::int64_t step) {
    int resets = 0;
    for (std::int64_t t = 0; t <= span; t += step) {
      resets += budget.recordExchange(from + t) ? 1 : 0;
    }
    return resets;
  };
  const auto used = [](std::size_t attempts) {
    Budget budget;
    for (std::size_t i = 0; i < attempts; ++i) budget.consumeAttempt();
    return budget;
  };

  Budget idle;
  expect(exchanges(idle, kStart, 120 * kSecond, kSecond / 5) == 0 &&
             idle.attemptsUsed() == 0,
         "budget: healthy operation outside a streak resets nothing");

  Budget healthy = used(3);
  expect(exchanges(healthy, kStart, 60 * kSecond - 1, kSecond / 5) == 0 &&
             healthy.attemptsUsed() == 3,
         "budget: just under 60 s of healthy exchanges restores nothing");
  expect(healthy.recordExchange(kStart + 60 * kSecond) &&
             healthy.attemptsUsed() == 0 &&
             healthy.consumeAttempt() == 1 * kSecond,
         "budget: 60 s of healthy exchanges restores every attempt");

  Budget once = used(1);
  expect(!once.recordExchange(kStart) && once.attemptsUsed() == 1,
         "budget: one successful exchange restores nothing");
  expect(!once.recordExchange(kStart + 3600 * kSecond) &&
             once.attemptsUsed() == 1,
         "budget: elapsed time alone restores nothing");
  expect(exchanges(once, kStart + 3601 * kSecond, 58 * kSecond, kSecond) == 0 &&
             once.recordExchange(kStart + 3660 * kSecond),
         "budget: a long gap restarts the period at the exchange after it");

  Budget gaps = used(1);
  expect(exchanges(gaps, kStart, 60 * kSecond, Budget::kMaxExchangeGapNs) == 1,
         "budget: exchanges exactly the longest allowed gap apart are "
         "continuous");
  Budget stalled = used(1);
  expect(exchanges(stalled, kStart, 600 * kSecond,
                   Budget::kMaxExchangeGapNs + 1) == 0 &&
             stalled.attemptsUsed() == 1,
         "budget: exchanges further apart than that never accumulate");

  Budget interrupted = used(1);
  exchanges(interrupted, kStart, 59 * kSecond, kSecond);
  expect(interrupted.consumeAttempt() == 3 * kSecond &&
             !interrupted.recordExchange(kStart + 60 * kSecond) &&
             interrupted.attemptsUsed() == 2,
         "budget: another failure ends the healthy period");
  Budget backwards = used(1);
  exchanges(backwards, kStart, 59 * kSecond, kSecond);
  expect(!backwards.recordExchange(kStart - 1) &&
             !backwards.recordExchange(kStart + 1) &&
             backwards.attemptsUsed() == 1,
         "budget: an earlier time restarts the period");

  // Eligibility: exactly one combination of the evidence qualifies.
  using Category = HelperDiagnosticCategory;
  using Integrity = HelperLaunchIntegrity;
  int eligible = 0;
  int judged = 0;
  for (const Category category :
       {Category::None, Category::LaunchFailure, Category::ReadyTimeout,
        Category::MalformedMessage, Category::ResultTimeout,
        Category::ChildExit, Category::ShutdownTimeout,
        Category::FrameWriteTimeout, Category::FrameAckMismatch,
        static_cast<Category>(99)}) {
    for (const Integrity integrity :
         {Integrity::NotContained, Integrity::FailedBeforeChild,
          Integrity::Verified, Integrity::UnverifiedReleased,
          Integrity::UnverifiedUnresolved, Integrity::UnverifiedUnknown,
          static_cast<Integrity>(99)}) {
      for (const bool stderrLimit : {false, true}) {
        for (const bool exchangedBefore : {false, true}) {
          ++judged;
          const bool got = isRecoverablePoseFailure(category, stderrLimit,
                                                    integrity, exchangedBefore);
          eligible += got ? 1 : 0;
          const bool want = category == Category::ResultTimeout &&
                            integrity == Integrity::Verified && !stderrLimit &&
                            exchangedBefore;
          expect(got == want,
                 "eligibility: category " +
                     std::to_string(static_cast<int>(category)) +
                     ", integrity " +
                     std::to_string(static_cast<int>(integrity)) +
                     (stderrLimit ? ", stderr limit" : "") +
                     (exchangedBefore ? ", exchanged before"
                                      : ", never exchanged"));
        }
      }
    }
  }
  expect(judged == 280 && eligible == 1,
         "eligibility: one of 280 combinations is recoverable");
  return report("recovery-policy", "combinations=" + std::to_string(judged));
}

// Generation, mailbox, and stop fencing on the synchronized parts.
int caseRecoveryFencing() {
  TestClock clock;
  clock.now = 1000000000;
  UpperBodyRegionCounters w;
  UpperBodyRegionCounters c;
  {
    std::unique_ptr<SynchronizedUpperBodySlot> owner;
    SynchronizedUpperBodySlot& slot = *makeAvailableSlot(owner);
    slot.publish(observedObservation(1, 999999000, 999999500), &testClockNow,
                 &clock, w);
    expect(slot.beginRecovery() == std::optional<std::uint32_t>(2),
           "fencing: recovery begins the next lane generation");
    std::optional<UpperBodyConsumption> s =
        slot.trySnapshot(&testClockNow, &clock, c);
    expect(s && coherent(*s) && !s->record && s->laneGeneration == 2 &&
               s->laneStatus == LaneStatus::Recovering &&
               slot.statusMirror() == LaneStatus::Recovering &&
               slot.terminalOutcomeMirror() == LaneTerminalOutcome::None,
           "fencing: the old record is gone at once, without a failure");
    expect(slot.publish(observedObservation(2, 999999600, 999999700),
                        &testClockNow, &clock,
                        w) == PublishResult::RejectedNotAvailable,
           "fencing: nothing is published while recovering");
    slot.markStarting();
    slot.markAvailable();
    expect(slot.publish(observedObservation(3, 999999800, 999999900),
                        &testClockNow, &clock,
                        w) == PublishResult::RejectedPreviousGeneration &&
               w.rejectedPreviousGeneration == 1,
           "fencing: a result of the ended generation is rejected");
    UpperBodyObservation current = observedObservation(4, 999999800, 999999900);
    current.laneGeneration = 2;
    expect(slot.publish(current, &testClockNow, &clock, w) ==
               PublishResult::Replaced,
           "fencing: a result of the current generation is published");
    slot.beginStopping();
    expect(!slot.beginRecovery() &&
               slot.markStarting() == LaneTransitionResult::Rejected &&
               slot.statusMirror() == LaneStatus::Stopping,
           "fencing: no recovery and no admission after a stop");
  }

  // The admission linearization: of a stop and an admission racing for a
  // recovering lane, exactly one happens.
  constexpr int kRaces = 2000;
  int violations = 0;
  int stopsFirst = 0;
  for (int i = 0; i < kRaces; ++i) {
    std::unique_ptr<SynchronizedUpperBodySlot> owner;
    SynchronizedUpperBodySlot& slot = *makeAvailableSlot(owner);
    slot.beginRecovery();
    std::atomic<int> ready{0};
    LaneTransitionResult admitted = LaneTransitionResult::Rejected;
    LaneTransitionResult stopped = LaneTransitionResult::Rejected;
    const auto together = [&ready] {
      ready.fetch_add(1);
      while (ready.load() < 2) std::this_thread::yield();
    };
    std::thread worker([&] {
      together();
      admitted = slot.markStarting();
    });
    std::thread coordinator([&] {
      together();
      stopped = slot.beginStopping();
    });
    worker.join();
    coordinator.join();
    const bool stopWon = stopped == LaneTransitionResult::Applied;
    stopsFirst += stopWon ? 1 : 0;
    if (stopWon == (admitted == LaneTransitionResult::Applied) ||
        slot.statusMirror() !=
            (stopWon ? LaneStatus::Stopping : LaneStatus::Starting)) {
      ++violations;
    }
  }
  expect(violations == 0,
         "fencing: a stop and a replacement admission exclude each other");

  // The mailbox between two sessions.
  {
    UpperBodyFrameMailbox box;
    box.resume(500);
    expect(box.offer(makeFrame(1, 100, kTsObserved)) ==
               MailboxOfferOutcome::Accepted,
           "fencing: the first session accepts every frame");
    box.suspend();
    expect(frameDestroyed(1) && !box.testOnlyHasPending(),
           "fencing: the pending frame of the ended session is released");
    const MailboxOfferOutcome between =
        box.offer(makeFrame(2, 200, kTsObserved));
    expect(between == MailboxOfferOutcome::SkippedClosed && frameDestroyed(2),
           "fencing: no frame is accepted between two sessions");
    box.resume(300);
    expect(box.offer(makeFrame(3, 299, kTsObserved)) ==
               MailboxOfferOutcome::SkippedClosed,
           "fencing: a frame captured before the replacement was ready is "
           "refused");
    expect(box.offer(makeFrame(4, 300, kTsObserved)) ==
               MailboxOfferOutcome::Accepted,
           "fencing: a frame captured since then is accepted");
    const FrameRef taken = box.take();
    expect(taken && taken->captureSeq() == 4,
           "fencing: the replacement takes the fresh frame");
  }

  // The delay: due, woken by a stop, and never entered after one.
  {
    UpperBodyFrameMailbox box;
    clock.now = 1000;
    expect(box.waitUntil(1000, &testClockNow, &clock) &&
               box.testOnlyDueWaits() == 0,
           "fencing: a delay already over does not wait");
    std::atomic<int> result{-1};
    std::thread waiter([&] {
      result = box.waitUntil(1000 + 5000 * kNsPerMs, &testClockNow, &clock) ? 1
                                                                            : 0;
    });
    expect(waitUntil([&] { return box.testOnlyDueWaits() == 1; }, kShortWaitMs),
           "fencing: a delay waits");
    const auto closedAt = Clock::now();
    box.close();
    waiter.join();
    expect(result == 0 && Clock::now() - closedAt < milliseconds(2000),
           "fencing: a stop ends the delay at once");
    expect(!box.waitUntil(0, &testClockNow, &clock),
           "fencing: a stopped lane never reports its delay as over");
  }
  expect(gFramesLive.load() == 0, "fencing: no frame leaked");
  return report("recovery-fencing",
                "races=" + std::to_string(kRaces) +
                    " stop-first=" + std::to_string(stopsFirst));
}

// One failure streak: three replacements at 1, 3, and 5 seconds, none of the
// budget returned by a start or a few results, and a terminal fourth timeout.
int caseRecoveryStreak(const Harness& h) {
  const char* name = "recovery-streak";
  if (!hostHasContainment()) return notApplicable(name);
  const std::optional<ContainmentDecision> decision = establishContained();
  if (!decision) return report(name, "decision=unavailable");
  RecoveryRig rig(*decision, h, "recovery");
  if (!rig.worker) return report(name, "worker=none");
  rig.start();
  rig.exchange(kTsObserved);
  expect(rig.diag().recovery == PoseRecoveryDiagnostics{} &&
             rig.sessions.load() == 1,
         "recovery: normal startup and a first exchange use no attempt");

  std::uint64_t attempt = 0;
  for (const std::int64_t delayMs : {1000, 3000, 5000}) {
    const std::int64_t beforeRecovery = rig.clock.now.load();
    if (!rig.recover(delayMs)) return report(name, "recovery=none");
    ++attempt;
    expect(rig.diag().recovery.state == PoseRecoveryState::Starting &&
               rig.diag().recovery.attempt == attempt &&
               rig.sessions.load() == static_cast<int>(1 + attempt),
           "recovery: a ready replacement has not restored its attempt");
    // A capture thread that had judged its frame before the timeout.
    expect(rig.box().offer(makeFrame(++rig.sequence, beforeRecovery,
                                     kTsObserved)) ==
               MailboxOfferOutcome::SkippedClosed,
           "recovery: a frame of the ended session is never dispatched");
    rig.exchange(kTsObserved);
    const std::optional<UpperBodyConsumption> s =
        waitForRecord(*rig.worker, rig.sequence, rig.audit);
    expect(s && s->laneGeneration == 1 + attempt &&
               s->record->laneGeneration == 1 + attempt &&
               s->usablePartMask == kAllUpperBodyPartsMask,
           "recovery: the replacement's own observation is current");
    const PoseRecoveryDiagnostics r = rig.diag().recovery;
    expect(r.state == PoseRecoveryState::Recovered && r.attempt == attempt &&
               r.timeouts == attempt && r.launched == attempt &&
               r.recovered == attempt && r.resets == 0,
           "recovery: a result reports the recovery and restores no attempt");
  }

  // The frame pending behind the last exchange is released with it.
  rig.offer(kTsNoResult);
  expect(waitUntil([&] { return !rig.box().testOnlyHasPending(); }, kWaitMs),
         "recovery: the last timeout's frame is taken");
  rig.clock.now.fetch_add(rig.period);
  const std::uint64_t pending = ++rig.sequence;
  rig.worker->offerCapturedFrame(
      makeFrame(pending, rig.clock.now.load(), kTsObserved));
  expect(waitUntil([&] { return rig.worker->completionSignaled(); }, kWaitMs),
         "recovery: a fourth timeout ends the lane by itself");
  const PoseWorkerDiagnostics d = rig.diag();
  expect(d.recovery.state == PoseRecoveryState::Exhausted &&
             d.recovery.attempt == 3 && d.recovery.timeouts == 4 &&
             d.failureReason == PoseFailureReason::ResultTimeout,
         "recovery: the exhausted budget and its cause are reported");
  expect(frameDestroyed(pending), "recovery: the pending frame is released");
  const std::optional<UpperBodyConsumption> after = rig.worker->trySnapshot();
  expect(after && !after->record &&
             after->terminalOutcome == LaneTerminalOutcome::OrdinaryFailure,
         "recovery: the lane is terminally failed and stays so");
  rig.finish(LaneStatus::Stopped, LaneTerminalOutcome::OrdinaryFailure, 3,
             "recovery");
  const std::optional<UpperBodyRegionCounters> wc =
      rig.worker->workerCountersAfterJoin();
  expect(wc && wc->sessionFailed == 1 && wc->dispatched == 8 &&
             wc->completedObserved == 4 && wc->rejectedPreviousGeneration == 0,
         "recovery: one terminal failure in eight exchanges");
  expect(rig.sessions.load() == 4, "recovery: four sessions in all");
  return report(name, "sessions=" + std::to_string(rig.sessions.load()));
}

// The healthy reset, and that nothing else is one.
int caseRecoveryReset(const Harness& h) {
  const char* name = "recovery-reset";
  if (!hostHasContainment()) return notApplicable(name);
  const std::optional<ContainmentDecision> decision = establishContained();
  if (!decision) return report(name, "decision=unavailable");
  RecoveryRig rig(*decision, h, "reset");
  if (!rig.worker) return report(name, "worker=none");
  rig.start();
  rig.exchange(kTsObserved);
  if (!rig.recover(1000)) return report(name, "recovery=none");

  const std::int64_t step = PoseRecoveryBudget::kMaxExchangeGapNs;
  constexpr long long kKinds[] = {kTsObserved, kTsPartial, kTsNoDetection};
  // Healthy exchanges of every kind, `count` steps after the first.
  const auto healthy = [&](int count) {
    for (int i = 0; i < count; ++i) rig.exchange(kKinds[i % 3], step);
  };
  rig.exchange(kTsNoDetection);
  healthy(29);
  expect(rig.diag().recovery.attempt == 1 && rig.diag().recovery.resets == 0,
         "reset: 58 s of healthy exchanges restore nothing");
  rig.exchange(kTsObserved, 3600 * 1000 * kNsPerMs);
  expect(rig.diag().recovery.attempt == 1 && rig.diag().recovery.resets == 0,
         "reset: an idle hour between two exchanges restores nothing");
  healthy(29);
  expect(rig.diag().recovery.resets == 0,
         "reset: the period restarted at the exchange after the gap");
  healthy(1);
  const PoseRecoveryDiagnostics r = rig.diag().recovery;
  expect(r.state == PoseRecoveryState::Idle && r.attempt == 0 && r.resets == 1 &&
             r.timeouts == 1 && r.launched == 1,
         "reset: 60 s of observed, partial, and no-detection exchanges restore "
         "the budget");
  if (!rig.recover(1000)) return report(name, "recovery=none");
  expect(rig.diag().recovery.attempt == 1 &&
             rig.diag().recovery.launched == 2,
         "reset: the next streak starts again at the first delay");
  rig.exchange(kTsObserved);
  rig.finish(LaneStatus::Stopped, LaneTerminalOutcome::None, 2, "reset");
  return report(name, "sessions=" + std::to_string(rig.sessions.load()));
}

// Losing the person, or a frame, is never a reason to replace the helper.
int caseRecoveryOrdinaryLoss(const Harness& h) {
  const char* name = "recovery-ordinary-loss";
  if (!hostHasContainment()) return notApplicable(name);
  const std::optional<ContainmentDecision> decision = establishContained();
  if (!decision) return report(name, "decision=unavailable");
  RecoveryRig rig(*decision, h, "loss");
  if (!rig.worker) return report(name, "worker=none");
  rig.start();
  rig.exchange(kTsObserved);
  for (int i = 0; i < 20; ++i) rig.exchange(kTsNoDetection);
  rig.exchange(kTsPartial);
  // The published pose goes stale and stays so for an hour.
  rig.clock.now.fetch_add(3600 * 1000 * kNsPerMs);
  std::optional<UpperBodyConsumption> s = rig.worker->trySnapshot();
  expect(s && s->freshness == RegionFreshness::Stale && s->usablePartMask == 0 &&
             s->laneStatus == LaneStatus::Available,
         "loss: an expired pose leaves the lane Available");
  // Scheduling skips, and a frame that expired before its dispatch.
  rig.exchange(kTsObserved);
  for (int i = 0; i < 5; ++i) {
    const PoseLaneWorker::CaptureOffer offer = rig.worker->offerCapturedFrame(
        makeFrame(++rig.sequence, rig.clock.now.load(), kTsObserved));
    expect(offer.gate.decision == GridGateDecision::SkipRate,
           "loss: a frame inside the same grid period is skipped");
  }
  rig.clock.now.fetch_add(rig.period + rig.worker->policy().expiryNs() + 1);
  offerWhenIdle(*rig.worker,
                makeFrame(++rig.sequence,
                          rig.clock.now.load() -
                              rig.worker->policy().expiryNs() - 1,
                          kTsObserved),
                "loss");
  expect(waitWorkerIdle(*rig.worker), "loss: the expired frame is decided");
  rig.exchange(kTsObserved);
  s = waitForRecord(*rig.worker, rig.sequence, rig.audit);
  expect(s && s->laneGeneration == 1 &&
             rig.diag().recovery == PoseRecoveryDiagnostics{} &&
             rig.diag().counters.expiredBeforeDispatch == 1,
         "loss: the person returns in the same session, with no recovery");
  rig.finish(LaneStatus::Stopped, LaneTerminalOutcome::None, 0, "loss");
  expect(rig.sessions.load() == 1, "loss: one session in all");
  return report(name, "exchanges=" + std::to_string(rig.diag().completed));
}

// Every other failure stays terminal, in a lane that was healthy before and
// has its whole budget.
int caseRecoveryUnrecoverable(const Harness& h) {
  const char* name = "recovery-unrecoverable";
  if (!hostHasContainment()) return notApplicable(name);
  const std::optional<ContainmentDecision> decision = establishContained();
  if (!decision) return report(name, "decision=unavailable");
  struct TerminalCase {
    const char* label;
    long long ts;
    PoseFailureReason reason;
    bool healthyFirst;
  };
  const TerminalCase cases[] = {
      {"malformed", kTsMalformed, PoseFailureReason::MalformedMessage, true},
      {"oversized", kTsOversized, PoseFailureReason::MalformedMessage, true},
      {"ack-mismatch", kTsAckMismatch, PoseFailureReason::FrameAckMismatch,
       true},
      {"child-exit", kTsExit, PoseFailureReason::ChildExit, true},
      {"stderr-limit", kTsStderrFlood, PoseFailureReason::StderrLimit, true},
      {"timeout-without-exchange", kTsNoResult,
       PoseFailureReason::ResultTimeout, false},
  };
  for (const TerminalCase& c : cases) {
    RecoveryRig rig(*decision, h, std::string("terminal ") + c.label);
    if (!rig.worker) continue;
    rig.start();
    if (c.healthyFirst) rig.exchange(kTsObserved);
    rig.fail(c.ts);
    const PoseWorkerDiagnostics d = rig.diag();
    expect(rig.worker->completionSignaled() && d.failureReason == c.reason &&
               d.recovery.state == PoseRecoveryState::Unrecoverable &&
               d.recovery.failure == c.reason && d.recovery.attempt == 0 &&
               d.recovery.timeouts == 0,
           rig.label + ": terminal at once, with its own reason and no attempt");
    rig.finish(LaneStatus::Stopped, LaneTerminalOutcome::OrdinaryFailure, 0,
               rig.label);
    expect(rig.sessions.load() == 1, rig.label + ": no second session");
  }
  return report(name, "reasons=6");
}

// A replacement that does not start is terminal, whatever is left.
int caseRecoveryReplacementStart(const Harness& h) {
  const char* name = "recovery-replacement-start";
  if (!hostHasContainment()) return notApplicable(name);
  const std::optional<ContainmentDecision> decision = establishContained();
  if (!decision) return report(name, "decision=unavailable");
  struct StartCase {
    const char* label;
    const char* mode;
    PoseFailureReason reason;
  };
  const StartCase cases[] = {
      {"exit-before-ready", "exit", PoseFailureReason::ChildExit},
      {"ready-timeout", "silent", PoseFailureReason::ReadyTimeout},
      {"exception", "throw", PoseFailureReason::Unknown},
  };
  for (const StartCase& c : cases) {
    RecoveryRig rig(*decision, h, std::string("replacement ") + c.label);
    if (!rig.worker) continue;
    rig.at = [&c](PoseLaneTestPoint point, const PoseLaneTestContext&) {
      if (point != PoseLaneTestPoint::BeforeAdmission) return;
      if (std::string(c.mode) == "throw") {
        test_seam::setNextReadyWaitException(CleanupLane::UpperBody);
      } else {
        setReplacementMode(c.mode);
      }
    };
    rig.start();
    rig.exchange(kTsObserved);
    expect(rig.fail(kTsNoResult) == LaneStatus::Recovering,
           rig.label + ": the timeout itself is recoverable");
    rig.stillWaitingAfter(1000 * kNsPerMs);
    expect(waitUntil([&] { return rig.worker->completionSignaled(); }, kWaitMs),
           rig.label + ": the lane ends");
    setReplacementMode("");
    const PoseWorkerDiagnostics d = rig.diag();
    expect(d.failureReason == c.reason &&
               d.recovery.state == PoseRecoveryState::Unrecoverable &&
               d.recovery.failure == c.reason && d.recovery.attempt == 1 &&
               d.recovery.recovered == 0,
           rig.label + ": terminal with the start's own reason (got " +
               std::to_string(static_cast<int>(d.failureReason)) + ")");
    rig.finish(LaneStatus::Stopped, LaneTerminalOutcome::OrdinaryFailure, 1,
               rig.label);
    expect(rig.sessions.load() == 1 && rig.admissions.load() == 1,
           rig.label + ": no further attempt");
  }
  return report(name, "reasons=3");
}

// A child handed to the registry, or lost sight of, may still be running.
int caseRecoveryCleanup(const Harness& h) {
  const char* name = "recovery-cleanup-unconfirmed";
  if (!hostHasContainment()) return notApplicable(name);
  const std::optional<ContainmentDecision> decision = establishContained();
  if (!decision) return report(name, "decision=unavailable");
  HelperProcessCleanupRegistry& registry =
      HelperProcessCleanupRegistry::instance();
  const auto pendingChildren = [&registry] {
    return registry.pendingCountForTest(CleanupLane::UpperBody,
                                        CleanupKind::ChildProcess,
                                        PoseLaneWorker::kFirstLaneGeneration);
  };
  for (const bool deferred : {true, false}) {
    RecoveryRig rig(*decision, h,
                    deferred ? "cleanup deferred" : "cleanup unknown");
    if (!rig.worker) continue;
    rig.at = [&](PoseLaneTestPoint point, const PoseLaneTestContext&) {
      if (point != PoseLaneTestPoint::BeforeCleanup ||
          rig.worker->statusMirror() != LaneStatus::Recovering) {
        return;
      }
      if (deferred) {
        registry.holdCleanupForTest(CleanupLane::UpperBody, true);
        test_seam::setForceNextChildCleanupTimeout(true);
      } else {
        test_seam::setForceNextCleanupResolveThrow(true);
      }
    };
    rig.start();
    rig.exchange(kTsObserved);
    rig.fail(kTsNoResult);
    const PoseWorkerDiagnostics d = rig.diag();
    expect(rig.worker->completionSignaled() &&
               d.failureReason == PoseFailureReason::ResultTimeout &&
               d.recovery.state == PoseRecoveryState::Unrecoverable &&
               d.recovery.attempt == 1 && rig.admissions.load() == 0,
           rig.label + ": no replacement without a confirmed release");
    expect(pendingChildren() == (deferred ? 1u : 0u),
           rig.label + ": the cleanup keeps its owner");
    rig.finish(deferred ? LaneStatus::StopDeferred : LaneStatus::StopUnknown,
               LaneTerminalOutcome::OrdinaryFailure, 0, rig.label);
    registry.holdCleanupForTest(CleanupLane::UpperBody, false);
    expect(waitUntil(
               [&] {
                 registry.pump();
                 return pendingChildren() == 0 && noHelperChild();
               },
               kWaitMs),
           rig.label + ": the existing owner releases the child");
  }
  return report(name, "dispositions=2");
}

// A containment compromise of the process is never answered with a launch.
int caseRecoveryCompromise(const Harness& h) {
  const char* name = "recovery-compromise";
  if (!hostHasContainment()) return notApplicable(name);
  const std::optional<ContainmentDecision> decision = establishContained();
  if (!decision) return report(name, "decision=unavailable");
  CompromisedChildWitness* witness = nullptr;
  {
    RecoveryRig rig(*decision, h, "compromise during recovery");
    if (!rig.worker) return report(name, "worker=none");
    rig.at = [&witness](PoseLaneTestPoint point, const PoseLaneTestContext&) {
      if (point == PoseLaneTestPoint::BeforeBackoff) {
        witness = recordContainmentCompromise();
      }
    };
    rig.start();
    rig.exchange(kTsObserved);
    expect(rig.fail(kTsNoResult) == LaneStatus::Recovering,
           rig.label + ": recovering before the compromise is known");
    rig.stillWaitingAfter(1000 * kNsPerMs);
    expect(waitUntil([&] { return rig.worker->completionSignaled(); }, kWaitMs),
           rig.label + ": the lane ends");
    expect(rig.admissions.load() == 0 &&
               rig.diag().recovery.state == PoseRecoveryState::Unrecoverable,
           rig.label + ": no replacement is admitted");
    rig.finish(LaneStatus::Stopped, LaneTerminalOutcome::OrdinaryFailure, 0,
               rig.label);
  }
  {
    RecoveryRig rig(*decision, h, "compromise before the timeout");
    if (!rig.worker) return report(name, "worker=none");
    rig.start();
    rig.exchange(kTsObserved);
    rig.fail(kTsNoResult);
    expect(rig.worker->completionSignaled() &&
               rig.diag().recovery.attempt == 0,
           rig.label + ": the timeout is terminal and uses no attempt");
    rig.finish(LaneStatus::Stopped, LaneTerminalOutcome::OrdinaryFailure, 0,
               rig.label);
  }
  expect(loadProcessIntegrity() == ProcessIntegrity::Compromised,
         "compromise: the process latch is untouched by the lane");
  if (witness != nullptr) witness->confirmRelease();
  return report(name, "workers=2");
}

// A stop at every stage of a recovery.
int caseRecoveryStop(const Harness& h) {
  const char* name = "recovery-stop";
  if (!hostHasContainment()) return notApplicable(name);
  const std::optional<ContainmentDecision> decision = establishContained();
  if (!decision) return report(name, "decision=unavailable");
  using P = PoseLaneTestPoint;
  enum class Stage {
    FailureHandling,
    Cleanup,
    Released,
    Delay,
    Admission,
    ReplacementStart,
    ReplacementReady,
    ReplacementTake,
    ReplacementExchange,
    ReplacementPublication,
    HealthyReset,
  };
  struct StopCase {
    const char* label;
    Stage stage;
    std::uint64_t launched;
  };
  const StopCase cases[] = {
      {"before failure handling", Stage::FailureHandling, 0},
      {"during cleanup", Stage::Cleanup, 0},
      {"before the delay", Stage::Released, 0},
      {"during the delay", Stage::Delay, 0},
      {"just before admission", Stage::Admission, 0},
      {"during the replacement's start", Stage::ReplacementStart, 1},
      {"just after the replacement's start", Stage::ReplacementReady, 1},
      {"before the replacement's dispatch", Stage::ReplacementTake, 1},
      {"during the replacement's exchange", Stage::ReplacementExchange, 1},
      {"during the replacement's publication", Stage::ReplacementPublication,
       1},
      {"at the healthy reset", Stage::HealthyReset, 1},
  };
  long long longestMs = 0;
  for (const StopCase& c : cases) {
    RecoveryRig rig(*decision, h, std::string("stop ") + c.label);
    if (!rig.worker) continue;
    Event reached;
    Event go;
    std::atomic<bool> armed{false};
    rig.at = [&](P point, const PoseLaneTestContext& context) {
      const bool replacement = rig.admissions.load() == 1;
      bool here = false;
      switch (c.stage) {
        case Stage::FailureHandling:
          here = point == P::AfterExchange && !context.outcome->ok;
          break;
        case Stage::Cleanup:
          here = point == P::BeforeCleanup &&
                 rig.worker->statusMirror() == LaneStatus::Recovering;
          break;
        case Stage::Released: here = point == P::BeforeBackoff; break;
        case Stage::Admission: here = point == P::BeforeAdmission; break;
        case Stage::ReplacementReady:
          here = point == P::AfterSessionStart && replacement;
          break;
        case Stage::ReplacementTake:
          here = point == P::AfterTake && replacement;
          break;
        case Stage::ReplacementExchange:
          here = point == P::AfterExchange && replacement;
          break;
        case Stage::ReplacementPublication:
          here = point == P::PublishLocked && replacement;
          break;
        case Stage::HealthyReset:
          here = point == P::AfterExchange && armed.load();
          break;
        case Stage::ReplacementStart:
          if (point == P::BeforeAdmission) setReplacementMode("slow");
          break;
        case Stage::Delay: break;
      }
      if (here && !reached.isSet()) {
        reached.signal();
        expect(go.wait(kWaitMs), rig.label + ": released");
      }
    };
    rig.start();
    rig.exchange(kTsObserved);
    if (c.stage <= Stage::Released) {
      rig.offer(kTsNoResult);
    } else {
      expect(rig.fail(kTsNoResult) == LaneStatus::Recovering,
             rig.label + ": recovering");
    }
    if (c.stage >= Stage::Admission) {
      rig.stillWaitingAfter(1000 * kNsPerMs);
    }
    if (c.stage == Stage::ReplacementStart) {
      waitStatus(*rig.worker, LaneStatus::Starting, rig.label + ": starting");
    } else if (c.stage >= Stage::ReplacementTake) {
      waitStatus(*rig.worker, LaneStatus::Available, rig.label + ": ready");
      if (c.stage == Stage::HealthyReset) {
        const std::int64_t step = PoseRecoveryBudget::kMaxExchangeGapNs;
        rig.exchange(kTsObserved);
        for (int i = 0; i < 29; ++i) rig.exchange(kTsObserved, step);
        armed.store(true);
        rig.offer(kTsObserved, step);
      } else {
        rig.offer(kTsObserved);
      }
    }
    if (c.stage != Stage::Delay && c.stage != Stage::ReplacementStart) {
      expect(reached.wait(kWaitMs), rig.label + ": the stage is reached");
    }
    const auto stopAt = Clock::now();
    std::thread stopper([&rig] { rig.worker->requestStop(); });
    if (c.stage == Stage::ReplacementPublication) {
      go.signal();  // the publication holds the slot the stop needs
      stopper.join();
    } else {
      stopper.join();
      go.signal();
    }
    rig.finish(LaneStatus::Stopped, LaneTerminalOutcome::None, c.launched,
               rig.label);
    longestMs = std::max(
        longestMs, static_cast<long long>(
                       std::chrono::duration_cast<milliseconds>(Clock::now() -
                                                                stopAt)
                           .count()));
    setReplacementMode("");
    const bool started = c.stage >= Stage::ReplacementStart;
    expect(rig.sessions.load() == (started ? 2 : 1),
           rig.label + ": no session starts after the stop");
    const std::optional<UpperBodyConsumption> last = rig.worker->trySnapshot();
    expect(last && !last->record, rig.label + ": no observation remains");
    if (c.stage == Stage::HealthyReset) {
      expect(rig.diag().recovery.resets == 1,
             rig.label + ": the reset and the stop do not disturb each other");
    }
  }
  // Far below J_lane: no stage adds a wait of its own.
  expect(longestMs < 10000, "stop: every stage ends within the lane's budget");
  return report(name, "stages=11 longest-ms=" + std::to_string(longestMs));
}

// Whole workers and whole streaks, over and over, leave nothing behind.
int caseRecoveryCycles(const Harness& h) {
  const char* name = "recovery-cycles";
  if (!hostHasContainment()) return notApplicable(name);
  const std::optional<ContainmentDecision> decision = establishContained();
  if (!decision) return report(name, "decision=unavailable");
  constexpr int kWorkers = 4;
  const std::size_t destroyed = PoseLaneWorker::testOnlyStatesDestroyed();
  int descriptors = -1;
  for (int i = 0; i < kWorkers; ++i) {
    {
      RecoveryRig rig(*decision, h, "cycle " + std::to_string(i));
      if (!rig.worker) continue;
      rig.start();
      rig.exchange(kTsObserved);
      // A new worker never inherits a used budget.
      if (!rig.recover(1000)) return report(name, "recovery=none");
      if (i % 2 == 0) rig.exchange(kTsObserved);
      // Also after a replacement without any result of its own.
      if (!rig.recover(3000)) return report(name, "recovery=none");
      expect(rig.diag().recovery.recovered == (i % 2 == 0 ? 1u : 0u),
             rig.label + ": only a result counts as recovered");
      rig.finish(LaneStatus::Stopped, LaneTerminalOutcome::None, 2, rig.label);
    }
    const int open = openDescriptors();
    if (i == 0) descriptors = open;
    expect(open == descriptors, "cycles: no descriptor is left open");
  }
  expect(PoseLaneWorker::testOnlyStatesDestroyed() == destroyed + kWorkers &&
             PoseLaneWorker::testOnlyRetainedUnconfirmedCount() == 0,
         "cycles: every worker state is destroyed");
  expect(test_seam::durableChildProcessHandleCountForTest() == 0,
         "cycles: no child handle is retained");
  return report(name, "workers=" + std::to_string(kWorkers) + " replacements=" +
                          std::to_string(2 * kWorkers));
}

int usage() {
  std::cerr << "usage: lvk-pose-lane-worker-smoke <synthetic-helper> --case "
               "<name>\n";
  return 2;
}

}  // namespace

int main(int argc, char** argv) {
  if (argc == 7 && std::string(argv[1]) == "-B") {
    return runChild(argv);
  }
  if (argc != 4 || std::string(argv[2]) != "--case") {
    return usage();
  }
  Harness h;
  h.self = selfExecutablePath();
  h.syntheticHelper = argv[1];
  if (h.self.empty()) {
    std::cerr << kFailPrefix << "fixture: own executable path\n";
    return 1;
  }
  const std::string name = argv[3];
  int status = 2;
  if (name == "mailbox") status = caseMailbox();
  else if (name == "slot") status = caseSlot();
  else if (name == "lifecycle") status = caseLifecycle(h);
  else if (name == "stop-before-dispatch") status = caseStopBeforeDispatch(h);
  else if (name == "publish-after-stop") status = casePublishAfterStop(h);
  else if (name == "publication-expiry") status = casePublicationExpiry(h);
  else if (name == "cleanup-unknown") status = caseCleanupUnknown(h);
  else if (name == "launch-failure") status = caseLaunchFailure(h);
  else if (name == "exchange-failure") status = caseExchangeFailure(h);
  else if (name == "completion-termination") status = caseCompletionTermination(h);
  else if (name == "frame-lifetime") status = caseFrameLifetime(h);
  else if (name == "grid") status = caseGrid(h);
  else if (name == "saturation") status = caseSaturation(h);
  else if (name == "face-pose-isolation") status = caseFacePoseIsolation(h);
  else if (name == "stop-ignored") status = caseStopIgnored(h);
  else if (name == "join-error") status = caseJoinError(h);
  else if (name == "destroy-unconfirmed") status = caseDestroyUnconfirmed(h);
  else if (name == "destroy-confirmed") status = caseDestroyConfirmed(h);
  else if (name == "exchange-failure-pending")
    status = caseExchangeFailurePending(h);
  else if (name == "diagnostics") status = caseDiagnostics(h);
  else if (name == "diagnostics-failure") status = caseDiagnosticsFailure(h);
  else if (name == "recovery-policy") status = caseRecoveryPolicy();
  else if (name == "recovery-fencing") status = caseRecoveryFencing();
  else if (name == "recovery-streak") status = caseRecoveryStreak(h);
  else if (name == "recovery-reset") status = caseRecoveryReset(h);
  else if (name == "recovery-ordinary-loss") status = caseRecoveryOrdinaryLoss(h);
  else if (name == "recovery-unrecoverable") status = caseRecoveryUnrecoverable(h);
  else if (name == "recovery-replacement-start")
    status = caseRecoveryReplacementStart(h);
  else if (name == "recovery-cleanup-unconfirmed") status = caseRecoveryCleanup(h);
  else if (name == "recovery-compromise") status = caseRecoveryCompromise(h);
  else if (name == "recovery-stop") status = caseRecoveryStop(h);
  else if (name == "recovery-cycles") status = caseRecoveryCycles(h);
  else if (name == "containment-legacy") status = caseContainmentRefusal(h, true);
  else if (name == "containment-rejected") status = caseContainmentRefusal(h, false);
  else if (name == "containment-route") status = caseContainmentRoute(h);
  else return usage();
  std::cout.flush();
  return status;
}
