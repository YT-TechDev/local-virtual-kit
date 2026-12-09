// Bounded helper result-timeout recovery smoke (#589).
//
// Deterministic, behavioral native smoke that drives the REAL production owner
// path:
//
//   MediaPipeFaceLandmarkerHelperTrackingBackend
//     -> FrameHelperTrackingBackend
//       -> HelperProcessSession::trackWithFrame()
//
// with a small in-memory synthetic cv::Mat. It proves the single, bounded,
// MediaPipe-route-only recovery approved for #589: after the current
// successfully-started helper generation reaches terminal ResultTimeout on the
// normal track() path (returning LOST and emitting its one #587 line), exactly
// one lifetime recovery attempt reconstructs a fresh HelperProcessSession from
// the retained config, on the FOLLOWING track() entry.
//
// It compiles with real OpenCV enabled (LVK_HAS_OPENCV_CAMERA=1 /
// LVK_HAS_OPENCV_IMAGE=1) but never opens a camera, never loads MediaPipe,
// Python, or a model, and never uses the network, sockets, temp files, or
// persisted frames/MotionFrames. Like the #587 smoke it re-execs itself (via
// the existing, already-approved HelperInvocationMode::ExactArguments
// caller-owned-argv path) as a minimal, self-contained frame-transport session
// responder -- see runRecoveryTestChild() below -- that speaks only the
// existing ready / request+frame / result(+frameAck) / stop contract. It adds
// no flag or fault behavior to lvk-synthetic-helper or any production helper
// code.
//
// The child is stateless across generations (a fresh child is spawned for each
// generation, with identical argv), so which frame times out / is no-face /
// is malformed is selected entirely by the CALLER-CONTROLLED frame timestamp
// (a small set of sentinel values), never by filesystem/env persistence across
// children. This makes each generation's behavior deterministic without a
// wall-clock assertion: the child's fixed slow-frame delay only has to outlast
// the smoke-only result-timeout, and it is force-terminated mid-sleep, so it
// costs no measured latency.
//
// The smoke-only timeouts live exclusively in the smoke's local
// HelperSessionConfig and never touch any production default.

#include "tracking_backend.h"

#include "containment_integrity.h"
#include "containment_setup.h"
#include "helper_frame_packet.h"
#include "helper_message.h"
#include "helper_process_cleanup_registry.h"
#include "helper_process_session.h"
#include "mediapipe_helper_route_config.h"
#include "motion_frame_writer.h"
#include "multi_region_coordinator.h"
#include "pose_lane_worker.h"

#include <algorithm>
#include <chrono>
#include <climits>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <iomanip>
#include <iostream>
#include <limits>
#include <memory>
#include <mutex>
#include <optional>
#include <regex>
#include <sstream>
#include <string>
#include <thread>
#include <vector>

#include <opencv2/core.hpp>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#else
#include <cerrno>
#include <unistd.h>
#endif

namespace {

int gFailures = 0;

// Reports through std::clog, never std::cout/std::cerr: most assertions here
// run while a StreamCapture has this process's cout/cerr redirected, so
// reporting on either would be swallowed into the buffer under test. std::clog
// reaches the real stderr and is never captured.
void expect(bool condition, const std::string& what) {
  if (!condition) {
    ++gFailures;
    std::clog << "[recovery-smoke] FAILED: " << what << "\n";
  }
}

using lvk::tracker::CameraFrame;
using lvk::tracker::CapturedFramePreparer;
using lvk::tracker::HelperInvocationMode;
using lvk::tracker::HelperProcessCleanupRegistry;
using lvk::tracker::HelperSessionConfig;
using lvk::tracker::kHelperTimingSaturationCap;
using lvk::tracker::kMediaPipeFaceLandmarkerReadySource;
using lvk::tracker::kSyntheticHelperReadySource;
using lvk::tracker::MediaPipeFaceLandmarkerHelperTrackingBackend;
using lvk::tracker::PreprocessedFrame;
using lvk::tracker::saturateHelperTimingCount;
using lvk::tracker::saturateHelperTimingDouble;
using lvk::tracker::saturateHelperTimingValue;
using lvk::tracker::SyntheticFrameHelperTrackingBackend;
using lvk::tracker::TrackingSample;
using lvk::tracker::TrackingStatus;
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
namespace test_seam = lvk::tracker::test_seam;
#endif

// Marker argument identifying the self-exec test-child mode. Smoke-local only:
// never a production helper flag, never parsed by lvk-synthetic-helper or
// HelperProcessSession.
constexpr const char* kRecoveryChildArg = "--lvk-589-recovery-smoke-child";

// The exact, fixed #587 terminal lines, keyed only on the diagnostic category
// (the backend label never appears in this line). No private/injected bytes.
constexpr const char* kResultTimeoutLine =
    "[helper-session] session failed (category=result-timeout)\n";
constexpr const char* kMalformedMessageLine =
    "[helper-session] session failed (category=malformed-message)\n";
constexpr const char* kTerminalFailurePrefix =
    "[helper-session] session failed";

// The exact, fixed #589 recovery-outcome lines (owner-approved contract).
// kRecoveryOutcomePrefix distinguishes these from the #587 terminal-failure
// line above (kTerminalFailurePrefix) so absence/presence checks never
// conflate the two independent one-line contracts.
constexpr const char* kRecoverySucceededLine =
    "[helper-session] recovery succeeded\n";
constexpr const char* kRecoveryFailedLaunchFailureLine =
    "[helper-session] recovery failed (category=launch-failure)\n";
constexpr const char* kRecoveryFailedReadyTimeoutLine =
    "[helper-session] recovery failed (category=ready-timeout)\n";
constexpr const char* kRecoveryFailedMalformedMessageLine =
    "[helper-session] recovery failed (category=malformed-message)\n";
constexpr const char* kRecoveryFailedNoneLine =
    "[helper-session] recovery failed (category=none)\n";
constexpr const char* kRecoveryOutcomePrefix = "[helper-session] recovery";

// The #616 diagnostic-only timing line prefix. Distinct from both
// kTerminalFailurePrefix and kRecoveryOutcomePrefix, so every existing
// presence/absence/count check above keeps its exact meaning.
constexpr const char* kFailureTimingPrefix = "[helper-session] failure timing";

// The exact, fixed #592 gen1-cleanup disposition lines (owner-approved
// contract). Each always precedes -- and is asserted immediately adjacent
// to -- the unchanged #591 recovery-outcome line above, since both share the
// "[helper-session] recovery" prefix and are emitted within the same
// recovery attempt.
constexpr const char* kRecoveryGen1CleanupConfirmedReleaseLine =
    "[helper-session] recovery gen1-cleanup (disposition=confirmed-release)\n";
constexpr const char* kRecoveryGen1CleanupUnknownLine =
    "[helper-session] recovery gen1-cleanup (disposition=unknown)\n";
constexpr const char* kRecoveryGen1CleanupDeferredRegistryTransferLine =
    "[helper-session] recovery gen1-cleanup "
    "(disposition=deferred-registry-transfer)\n";

// Caller-controlled frame-timestamp sentinels selecting the child's per-frame
// behavior. Any timestamp not listed here is an ordinary tracking frame.
constexpr long long kSlowFrameTs = 900001;       // delayed result -> ResultTimeout
constexpr long long kNoFaceFrameTs = 900002;     // ok==true, status==lost
constexpr long long kMalformedFrameTs = 900003;  // unparseable result
// #616: explicit helper diag.inferenceMs values, so the timing line's inference
// fields are deterministic. Each is an ordinary successful (ok==true) result.
constexpr long long kInference12FrameTs = 900004;        // tracking, 12.4 -> 12
constexpr long long kNoFaceInference8FrameTs = 900005;   // no-face, 7.6 -> 8
constexpr long long kNoDiagFrameTs = 900006;             // diag omitted -> 0
constexpr long long kNegativeInferenceFrameTs = 900007;  // -5.0 -> 0
constexpr long long kHugeInferenceFrameTs = 900008;      // 5e12 -> cap
// E6-QW-A-R2 (F02): the MotionFrame v1 golden frames. Timestamps in
// [kGoldenTsBase, kGoldenTsEnd) answer with values derived only from the
// frame's position in the sequence and the checksum of its private frame
// payload, so equal inputs give equal Face samples and the samples vary per
// frame (one legitimate no-face frame).
constexpr long long kGoldenTsBase = 5000000;
constexpr long long kGoldenTsEnd = 5100000;
constexpr long long kGoldenTsStep = 16;
constexpr long long kGoldenLostFrame = 9;

// Smoke-only injection budgets. Deliberately separate from, and far below, the
// production defaults this change never touches (resultTimeoutMs 2000 /
// stopTimeoutMs 1000). kChildSlowSleepMs (child side) outlasts
// kSmokeResultTimeoutMs (parent side) by a wide margin, so the parent's result
// wait always fires first; no assertion measures the delay, and the child is
// force-terminated mid-sleep so the delay costs no smoke latency.
constexpr int kSmokeResultTimeoutMs = 80;
constexpr int kSmokeStopTimeoutMs = 40;
constexpr int kChildSlowSleepMs = 600;

// ---------------------------------------------------------------------------
// Self-exec frame-transport test child. A minimal, synthetic-only session
// responder that consumes the existing private frame packet and answers with a
// correct frameAck. Behavior per frame is chosen only from the caller-supplied
// frameTimestampMs. It is NOT lvk-synthetic-helper and is never reached by
// production code -- only this smoke, via HelperInvocationMode::ExactArguments.
// It touches no camera, file, model, or network.
// ---------------------------------------------------------------------------

#ifdef _WIN32
using FrameHandle = HANDLE;
constexpr FrameHandle kInvalidFrameHandle = nullptr;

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

bool readExactFrameBytes(
    FrameHandle handle, std::uint8_t* buffer, std::size_t length) {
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
constexpr FrameHandle kInvalidFrameHandle = -1;
constexpr int kFrameTransportChildFd = 3;

FrameHandle resolveFrameHandle() { return kFrameTransportChildFd; }

bool readExactFrameBytes(
    FrameHandle handle, std::uint8_t* buffer, std::size_t length) {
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
    return false;  // EOF or hard error
  }
  return true;
}
#endif

long long extractLongField(
    const std::string& line, const std::string& key, long long fallback) {
  const std::string token = "\"" + key + "\":";
  const std::size_t position = line.find(token);
  if (position == std::string::npos) {
    return fallback;
  }
  return std::strtoll(line.c_str() + position + token.size(), nullptr, 10);
}

// Writes a strictly-parseable session result envelope (tracking or lost) with a
// correct frameAck appended. Modeled exactly on the accepted synthetic-helper
// session/frame format; carries no raw data, path, secret, pixel, tensor, or
// model content.
void writeResultLine(
    long long requestId,
    long long frameTimestampMs,
    const char* status,
    double confidence,
    unsigned long long ackSequence,
    unsigned long long ackPayloadBytes,
    std::uint32_t ackChecksum,
    double inferenceMs = 0.0,
    bool includeDiag = true) {
  std::cout << std::fixed << std::setprecision(6);
  std::cout << "{\"type\":\"result\",\"schemaVersion\":1,\"requestId\":"
            << requestId << ",\"frameTimestampMs\":" << frameTimestampMs
            << ",\"status\":\"" << status << "\",\"confidence\":" << confidence
            << ",\"faceRotation\":{\"pitch\":" << 0.0 << ",\"yaw\":" << 0.0
            << ",\"roll\":" << 0.0 << "},\"eyes\":{\"leftOpen\":" << 1.0
            << ",\"rightOpen\":" << 1.0 << "},\"mouth\":{\"open\":" << 0.0
            << ",\"smile\":" << 0.0 << "}";
  if (includeDiag) {
    std::cout << ",\"diag\":{\"inferenceMs\":" << inferenceMs << "}";
  }
  std::cout << ",\"frameAck\":{\"sequence\":" << ackSequence
            << ",\"payloadBytes\":" << ackPayloadBytes
            << ",\"checksum\":" << ackChecksum << "}}\n";
  std::cout.flush();
}

// E6-QW-A-R2 (F02): one golden result. The same envelope as
// writeResultLine, with per-frame values.
void writeGoldenResultLine(long long requestId, long long frameTimestampMs,
                           unsigned long long ackSequence,
                           unsigned long long ackPayloadBytes,
                           std::uint32_t ackChecksum) {
  const long long k = (frameTimestampMs - kGoldenTsBase) / kGoldenTsStep;
  const long long c = static_cast<long long>(ackChecksum % 1000u);
  std::cout << std::fixed << std::setprecision(6);
  std::cout << "{\"type\":\"result\",\"schemaVersion\":1,\"requestId\":"
            << requestId << ",\"frameTimestampMs\":" << frameTimestampMs
            << ",\"status\":\"tracking\",\"confidence\":"
            << 0.55 + static_cast<double>(k % 9) * 0.05
            << ",\"faceRotation\":{\"pitch\":"
            << -0.9 + static_cast<double>(k % 11) * 0.18
            << ",\"yaw\":" << -0.8 + static_cast<double>(c % 41) * 0.04
            << ",\"roll\":" << -0.6 + static_cast<double>(k % 7) * 0.2
            << "},\"eyes\":{\"leftOpen\":" << static_cast<double>(k % 10) * 0.1
            << ",\"rightOpen\":" << static_cast<double>((k + 4) % 10) * 0.1
            << "},\"mouth\":{\"open\":" << static_cast<double>(c % 97) / 100.0
            << ",\"smile\":" << static_cast<double>((k * 13) % 100) / 100.0
            << "},\"diag\":{\"inferenceMs\":" << static_cast<double>(k % 5)
            << "},\"frameAck\":{\"sequence\":" << ackSequence
            << ",\"payloadBytes\":" << ackPayloadBytes
            << ",\"checksum\":" << ackChecksum << "}}\n";
  std::cout.flush();
}

int runRecoveryTestChild() {
  const FrameHandle frameHandle = resolveFrameHandle();
  if (frameHandle == kInvalidFrameHandle) {
    // Frame mode requested but no private endpoint inherited: fail closed
    // without ever emitting ready, exactly like the production helper.
    return 1;
  }

  // Ready line using the MediaPipe route identity (this smoke's config expects
  // it). Synthetic-only string; no MediaPipe package, model, or path involved.
  std::cout << "{\"type\":\"ready\",\"schemaVersion\":1,\"source\":\""
            << kMediaPipeFaceLandmarkerReadySource << "\"}\n";
  std::cout.flush();

  std::string line;
  while (std::getline(std::cin, line)) {
    if (!line.empty() && line.back() == '\r') {
      line.pop_back();
    }
    if (line.empty()) {
      continue;
    }
    if (line.find("\"type\":\"stop\"") != std::string::npos) {
      std::cout << "{\"type\":\"stopping\",\"schemaVersion\":1,\"reason\":"
                   "\"session-stop\"}\n";
      std::cout.flush();
      std::cout << "{\"type\":\"stopped\",\"schemaVersion\":1,\"reason\":"
                   "\"session-stop\"}\n";
      std::cout.flush();
      return 0;
    }
    if (line.find("\"type\":\"request\"") == std::string::npos) {
      continue;  // tolerate unknown control lines
    }

    const long long requestId = extractLongField(line, "requestId", 0);
    const long long frameTimestampMs =
        extractLongField(line, "frameTimestampMs", 0);

    // Always consume the private frame packet first so the parent's bounded
    // frame write completes and no bytes are left straddling generations.
    std::uint8_t headerBytes[lvk::tracker::kFramePacketHeaderBytes];
    if (!readExactFrameBytes(frameHandle, headerBytes, sizeof(headerBytes))) {
      return 1;
    }
    lvk::tracker::FramePacketHeader header;
    if (lvk::tracker::decodeFramePacketHeader(
            headerBytes, sizeof(headerBytes), header) !=
        lvk::tracker::FramePacketDecodeStatus::Ok) {
      return 1;
    }
    std::vector<std::uint8_t> payload(
        static_cast<std::size_t>(header.payloadBytes));
    if (!payload.empty() &&
        !readExactFrameBytes(frameHandle, payload.data(), payload.size())) {
      return 1;
    }
    const std::uint32_t checksum =
        lvk::tracker::fnv1a32(payload.data(), payload.size());
    const unsigned long long ackPayloadBytes =
        static_cast<unsigned long long>(payload.size());
    const unsigned long long ackSequence =
        static_cast<unsigned long long>(requestId);

    if (frameTimestampMs == kMalformedFrameTs) {
      // Unparseable result envelope -> the parent's strict parse fails closed
      // with a track-path MalformedMessage terminal category.
      std::cout << "{\"type\":\"result\",\"schemaVersion\":1,\"requestId\":"
                << requestId << " this-is-not-valid-session-json\n";
      std::cout.flush();
      continue;
    }
    if (frameTimestampMs == kSlowFrameTs) {
      // Outlast the parent's small result wait so it observes ResultTimeout.
      // The result written afterward can never arrive within that wait; the
      // child is normally force-terminated mid-sleep during teardown.
      std::this_thread::sleep_for(std::chrono::milliseconds(kChildSlowSleepMs));
      writeResultLine(
          requestId, frameTimestampMs, "tracking", 1.0, ackSequence,
          ackPayloadBytes, checksum);
      continue;
    }
    // #616 explicit inference values (and diag omission).
    if (frameTimestampMs == kInference12FrameTs) {
      writeResultLine(
          requestId, frameTimestampMs, "tracking", 1.0, ackSequence,
          ackPayloadBytes, checksum, 12.4);
      continue;
    }
    if (frameTimestampMs == kNoFaceInference8FrameTs) {
      writeResultLine(
          requestId, frameTimestampMs, "lost", 0.0, ackSequence,
          ackPayloadBytes, checksum, 7.6);
      continue;
    }
    if (frameTimestampMs == kNoDiagFrameTs) {
      writeResultLine(
          requestId, frameTimestampMs, "tracking", 1.0, ackSequence,
          ackPayloadBytes, checksum, 0.0, false);
      continue;
    }
    if (frameTimestampMs == kNegativeInferenceFrameTs) {
      writeResultLine(
          requestId, frameTimestampMs, "tracking", 1.0, ackSequence,
          ackPayloadBytes, checksum, -5.0);
      continue;
    }
    if (frameTimestampMs == kHugeInferenceFrameTs) {
      writeResultLine(
          requestId, frameTimestampMs, "tracking", 1.0, ackSequence,
          ackPayloadBytes, checksum, 5.0e12);
      continue;
    }
    if (frameTimestampMs == kNoFaceFrameTs) {
      // Legitimate no-face: a successful (ok==true) result with status lost.
      writeResultLine(
          requestId, frameTimestampMs, "lost", 0.0, ackSequence,
          ackPayloadBytes, checksum);
      continue;
    }
    if (frameTimestampMs >= kGoldenTsBase && frameTimestampMs < kGoldenTsEnd) {
      if ((frameTimestampMs - kGoldenTsBase) / kGoldenTsStep ==
          kGoldenLostFrame) {
        writeResultLine(requestId, frameTimestampMs, "lost", 0.0, ackSequence,
                        ackPayloadBytes, checksum);
      } else {
        writeGoldenResultLine(requestId, frameTimestampMs, ackSequence,
                              ackPayloadBytes, checksum);
      }
      continue;
    }
    // Ordinary tracking frame.
    writeResultLine(
        requestId, frameTimestampMs, "tracking", 1.0, ackSequence,
        ackPayloadBytes, checksum);
  }

  std::cout << "{\"type\":\"stopped\",\"schemaVersion\":1,\"reason\":"
               "\"session-eof\"}\n";
  std::cout.flush();
  return 0;
}

// ---------------------------------------------------------------------------
// Test scaffolding.
// ---------------------------------------------------------------------------

// Captures a std::ostream's stream buffer for the object's lifetime, so
// stdout/stderr can be observed deterministically in-process.
class StreamCapture {
 public:
  explicit StreamCapture(std::ostream& stream)
      : stream_(stream), original_(stream.rdbuf(buffer_.rdbuf())) {}
  ~StreamCapture() { stream_.rdbuf(original_); }

  StreamCapture(const StreamCapture&) = delete;
  StreamCapture& operator=(const StreamCapture&) = delete;

  std::string str() const { return buffer_.str(); }

 private:
  std::ostream& stream_;
  std::ostringstream buffer_;
  std::streambuf* original_;
};

std::size_t countOccurrences(
    const std::string& haystack, const std::string& needle) {
  std::size_t count = 0;
  std::size_t pos = 0;
  while ((pos = haystack.find(needle, pos)) != std::string::npos) {
    ++count;
    pos += needle.size();
  }
  return count;
}

// ---------------------------------------------------------------------------
// #616 timing-line helpers. The pattern below is the exact closed grammar
// from #616 (and the Electron preservation matcher): fixed keys, order,
// ", " delimiters, generation 1|2, U = 0|[1-9][0-9]{0,8}, V = U|na, and
// whole-line anchors.
// ---------------------------------------------------------------------------

struct ParsedTiming {
  int generation = 0;
  unsigned long long exchanges = 0;
  unsigned long long ageMs = 0;
  unsigned long long writeMs = 0;
  unsigned long long maxGapMs = 0;
  unsigned long long overshootMs = 0;
  bool lastWaitKnown = false;
  unsigned long long lastWaitMs = 0;
  bool maxWaitKnown = false;
  unsigned long long maxWaitMs = 0;
  unsigned long long slowWaits = 0;
  bool lastInferenceKnown = false;
  unsigned long long lastInferenceMs = 0;
  bool maxInferenceKnown = false;
  unsigned long long maxInferenceMs = 0;
};

bool parseTimingLine(const std::string& line, ParsedTiming& out) {
  static const std::string kU = "(0|[1-9][0-9]{0,8})";
  static const std::string kV = "(0|[1-9][0-9]{0,8}|na)";
  static const std::regex kPattern(
      "^\\[helper-session\\] failure timing \\(generation=([12]), exchanges=" +
      kU + ", ageMs=" + kU + ", writeMs=" + kU + ", maxGapMs=" + kU +
      ", overshootMs=" + kU + ", lastWaitMs=" + kV + ", maxWaitMs=" + kV +
      ", slowWaits=" + kU + ", lastInferenceMs=" + kV +
      ", maxInferenceMs=" + kV + "\\)$");
  std::smatch match;
  if (!std::regex_match(line, match, kPattern)) {
    return false;
  }
  const auto u = [&match](std::size_t index) {
    return std::stoull(match[index].str());
  };
  const auto v = [&match](std::size_t index, bool& known) {
    known = match[index].str() != "na";
    return known ? std::stoull(match[index].str()) : 0ull;
  };
  out.generation = static_cast<int>(u(1));
  out.exchanges = u(2);
  out.ageMs = u(3);
  out.writeMs = u(4);
  out.maxGapMs = u(5);
  out.overshootMs = u(6);
  out.lastWaitMs = v(7, out.lastWaitKnown);
  out.maxWaitMs = v(8, out.maxWaitKnown);
  out.slowWaits = u(9);
  out.lastInferenceMs = v(10, out.lastInferenceKnown);
  out.maxInferenceMs = v(11, out.maxInferenceKnown);
  return true;
}

// Splits captured stderr into lines. Every captured diagnostic must be
// '\n'-terminated; a trailing partial line is reported as a failure.
std::vector<std::string> splitLines(
    const std::string& text, const std::string& label) {
  std::vector<std::string> lines;
  std::size_t begin = 0;
  while (begin < text.size()) {
    const std::size_t end = text.find('\n', begin);
    if (end == std::string::npos) {
      expect(false, label + ": captured stderr ends with a complete line");
      lines.push_back(text.substr(begin));
      break;
    }
    lines.push_back(text.substr(begin, end - begin));
    begin = end + 1;
  }
  return lines;
}

// Schema semantics and relations that must hold for EVERY timing line. Never
// asserts that a successful wait is <= resultTimeoutMs (the existing
// scan-before-deadline ordering can accept a complete line after the
// deadline). The age relation is exact integer arithmetic on the same
// monotonic samples: detection = deadline + overshoot, deadline = wait start
// + resultTimeoutMs, wait start = write start + writeMs, write start >= ready.
void expectTimingRelations(
    const ParsedTiming& timing, int resultTimeoutMs, const std::string& label) {
  const bool hasExchange = timing.exchanges > 0;
  expect(
      timing.lastWaitKnown == hasExchange &&
          timing.maxWaitKnown == hasExchange &&
          timing.lastInferenceKnown == hasExchange &&
          timing.maxInferenceKnown == hasExchange,
      label + ": successful-exchange fields are na exactly when exchanges=0");
  expect(
      timing.maxWaitMs >= timing.lastWaitMs,
      label + ": maxWaitMs >= lastWaitMs");
  expect(
      timing.maxInferenceMs >= timing.lastInferenceMs,
      label + ": maxInferenceMs >= lastInferenceMs");
  expect(
      timing.slowWaits <= timing.exchanges, label + ": slowWaits <= exchanges");
  expect(
      timing.maxGapMs >= timing.overshootMs,
      label + ": maxGapMs >= overshootMs (the final gap spans the deadline)");
  expect(
      timing.ageMs >= timing.writeMs + timing.overshootMs +
              static_cast<unsigned long long>(resultTimeoutMs),
      label + ": ageMs >= writeMs + resultTimeoutMs + overshootMs");
}

// Asserts `lines[index]` is a strictly valid timing line for `generation` that
// satisfies every relation above, and returns it parsed.
ParsedTiming expectTimingLineAt(
    const std::vector<std::string>& lines,
    std::size_t index,
    int generation,
    const std::string& label) {
  ParsedTiming timing;
  const bool present = index < lines.size();
  expect(
      present, label + ": a timing line is present at the expected position");
  if (!present) {
    return timing;
  }
  const bool parsed = parseTimingLine(lines[index], timing);
  expect(parsed, label + ": the timing line matches the exact closed grammar");
  if (!parsed) {
    return timing;
  }
  expect(
      timing.generation == generation,
      label + ": generation=" + std::to_string(generation));
  expectTimingRelations(timing, kSmokeResultTimeoutMs, label);
  return timing;
}

// The terminal ResultTimeout frame's whole stderr: exactly the unchanged #587
// result-timeout line immediately followed by exactly one timing line.
ParsedTiming expectResultTimeoutWithTiming(
    const std::string& stderrText, int generation, const std::string& label) {
  const std::vector<std::string> lines = splitLines(stderrText, label);
  expect(
      lines.size() == 2,
      label + ": exactly two diagnostic lines on the timed-out frame");
  expect(
      !lines.empty() && lines[0] + "\n" == kResultTimeoutLine,
      label + ": the first line is exactly the approved result-timeout line");
  return expectTimingLineAt(lines, 1, generation, label);
}

// v0.16.0 Phase E / E1: every fixture frame goes through the production
// capture-owned preparation boundary, exactly as main.cpp's frame-helper
// routes do, so the backend sees only an immutable prepared frame. One
// preparer for the whole smoke, like one capture loop per process.
CapturedFramePreparer& fixturePreparer() {
  static CapturedFramePreparer preparer;
  return preparer;
}

// A small valid BGR24 frame (CV_8UC3). Never a camera frame.
PreprocessedFrame makeValidFrame(long long timestampMs) {
  CameraFrame captured{
      0, timestampMs, 4, 3, 30.0,
      cv::Mat(3, 4, CV_8UC3, cv::Scalar(10, 20, 30))};
  return fixturePreparer().prepare(captured, std::chrono::steady_clock::now());
}

// An invalid (empty) image: eligible for nothing, must fail closed to LOST
// without ever touching the helper for that frame.
PreprocessedFrame makeInvalidFrame(long long timestampMs) {
  CameraFrame captured{0, timestampMs, 4, 3, 30.0, cv::Mat()};  // empty
  return fixturePreparer().prepare(captured, std::chrono::steady_clock::now());
}

HelperSessionConfig baseChildConfig(const std::string& selfPath) {
  HelperSessionConfig config;
  config.executablePath = selfPath;
  config.invocationMode = HelperInvocationMode::ExactArguments;
  config.exactArguments = {kRecoveryChildArg};
  config.enableFrameTransport = true;
  config.expectedReadySource = kMediaPipeFaceLandmarkerReadySource;
  config.resultTimeoutMs = kSmokeResultTimeoutMs;
  config.stopTimeoutMs = kSmokeStopTimeoutMs;
  return config;
}

// A config that fails the ready handshake deterministically: the child emits
// the MediaPipe ready source, but the session is told to expect the synthetic
// source, so parseHelperReadyLine rejects it and start() fails closed with a
// start-path category (never a track-path #587 line).
HelperSessionConfig startFailureConfig(const std::string& selfPath) {
  HelperSessionConfig config = baseChildConfig(selfPath);
  config.expectedReadySource = kSyntheticHelperReadySource;
  return config;
}

// Case 1: healthy baseline -- several valid frames return Tracking, no terminal
// line, and the backend writes nothing to stdout.
void testHealthyBaseline(const std::string& selfPath) {
  MediaPipeFaceLandmarkerHelperTrackingBackend backend(baseChildConfig(selfPath));
  expect(backend.start(), "healthy: backend starts");
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  expect(
      backend.testOnlyDirectlyOwnsChild(),
      "healthy: backend directly owns a live child after start");
  expect(
      backend.testOnlyRemainingRecoveryBudget() == 1,
      "healthy: lifetime recovery budget starts at exactly 1");
#endif

  StreamCapture stdoutCapture(std::cout);
  StreamCapture stderrCapture(std::cerr);
  for (int i = 0; i < 3; ++i) {
    const TrackingSample sample = backend.track(makeValidFrame(1000 + i));
    expect(
        sample.status == TrackingStatus::Tracking,
        "healthy: valid frame " + std::to_string(i) + " returns Tracking");
  }
  expect(
      stderrCapture.str().find(kTerminalFailurePrefix) == std::string::npos,
      "healthy: no terminal-failure diagnostic on a healthy session");
  expect(
      stderrCapture.str().find(kRecoveryOutcomePrefix) == std::string::npos,
      "healthy: no recovery-outcome line without a recovery attempt");
  expect(
      stderrCapture.str().find(kFailureTimingPrefix) == std::string::npos,
      "healthy: no #616 timing line for a healthy");
  expect(
      stdoutCapture.str().empty(),
      "healthy (stream boundary): stdout stays empty during backend operation");
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  expect(
      backend.testOnlyRemainingRecoveryBudget() == 1,
      "healthy: budget is never spent on a healthy session");
#endif

  backend.stop();
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  expect(
      !backend.testOnlyDirectlyOwnsChild(),
      "healthy: no child directly owned after a clean stop (reaped)");
#endif
}

// Case 2: exact one-time recovery. gen1 is healthy, then one designated slow
// frame times out (LOST + exactly one result-timeout line, no recovery inside
// the failing frame); the NEXT track() entry reconstructs, the replacement
// starts, and a valid frame returns Tracking through the replacement.
void testExactOneTimeRecovery(const std::string& selfPath) {
  MediaPipeFaceLandmarkerHelperTrackingBackend backend(baseChildConfig(selfPath));
  expect(backend.start(), "recovery: backend starts");

  // gen1 healthy frame.
  {
    StreamCapture stderrCapture(std::cerr);
    const TrackingSample healthy = backend.track(makeValidFrame(1000));
    expect(
        healthy.status == TrackingStatus::Tracking,
        "recovery: gen1 healthy frame returns Tracking");
    expect(
        stderrCapture.str().empty(),
        "recovery: no diagnostic before the timeout");
  }

  // The timeout-triggering frame: LOST, exactly one #587 line, NO recovery yet.
  {
    StreamCapture stdoutCapture(std::cout);
    StreamCapture stderrCapture(std::cerr);
    const TrackingSample timedOut = backend.track(makeValidFrame(kSlowFrameTs));
    expect(
        timedOut.status == TrackingStatus::Lost,
        "recovery: the timed-out frame returns the safe LOST fallback");
    // #616: the unchanged #587 line, immediately followed by exactly one
    // generation=1 timing line (one prior successful exchange).
    const ParsedTiming gen1Timing = expectResultTimeoutWithTiming(
        stderrCapture.str(), 1,
        "recovery: gen1 emits exactly the one approved result-timeout line");
    expect(
        gen1Timing.exchanges == 1,
        "recovery: gen1 timing counts its one successful exchange");
    expect(
        stdoutCapture.str().empty(),
        "recovery (stream boundary): stdout stays empty on the failing frame");
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    expect(
        backend.testOnlyRemainingRecoveryBudget() == 1,
        "recovery: budget is NOT spent inside the failing frame");
#endif
  }

  // The following track() entry reconstructs and exchanges through gen2.
  {
    StreamCapture stdoutCapture(std::cout);
    StreamCapture stderrCapture(std::cerr);
    const TrackingSample recovered = backend.track(makeValidFrame(1001));
    expect(
        recovered.status == TrackingStatus::Tracking,
        "recovery: a valid frame returns Tracking through the replacement");
    expect(
        stderrCapture.str().find(kTerminalFailurePrefix) == std::string::npos,
        "recovery: the successful replacement exchange emits no diagnostic");
    expect(
        stderrCapture.str() ==
            std::string(kRecoveryGen1CleanupConfirmedReleaseLine) +
                kRecoverySucceededLine,
        "recovery: the successful replacement emits exactly the "
        "confirmed-release gen1-cleanup line immediately followed by the "
        "unchanged recovery-succeeded line");
    expect(
        stdoutCapture.str().empty(),
        "recovery (stream boundary): stdout stays empty through the "
        "replacement");
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    expect(
        backend.testOnlyRemainingRecoveryBudget() == 0,
        "recovery: the single lifetime attempt is now spent (budget 0)");
    expect(
        backend.testOnlyDirectlyOwnsChild(),
        "recovery: the backend directly owns the fresh replacement child");
#endif
  }

  backend.stop();
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  expect(
      !backend.testOnlyDirectlyOwnsChild(),
      "recovery: no child directly owned after the replacement is stopped");
#endif
}

// Case 3: per-generation #587 and exhausted budget. gen1 times out (line 1) and
// recovers; the replacement gen2 later reaches a second ResultTimeout and emits
// its own one line (proving per-generation reporting); the budget is exhausted,
// so no second reconstruction occurs and later valid frames stay LOST.
void testExhaustedBudgetPerGeneration(const std::string& selfPath) {
  MediaPipeFaceLandmarkerHelperTrackingBackend backend(baseChildConfig(selfPath));
  expect(backend.start(), "exhausted: backend starts");

  StreamCapture stderrCapture(std::cerr);

  // gen1: timeout -> LOST + line 1.
  const TrackingSample gen1Timeout = backend.track(makeValidFrame(kSlowFrameTs));
  expect(
      gen1Timeout.status == TrackingStatus::Lost,
      "exhausted: gen1 timeout returns LOST");

  // Reconstruct on the next entry; gen2 is healthy for one frame.
  const TrackingSample gen2Healthy = backend.track(makeValidFrame(2000));
  expect(
      gen2Healthy.status == TrackingStatus::Tracking,
      "exhausted: gen2 returns Tracking after reconstruction");
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  expect(
      backend.testOnlyRemainingRecoveryBudget() == 0,
      "exhausted: budget is spent after the single reconstruction");
#endif

  // gen2: second timeout -> LOST + line 2 (its own generation's line).
  const TrackingSample gen2Timeout = backend.track(makeValidFrame(kSlowFrameTs));
  expect(
      gen2Timeout.status == TrackingStatus::Lost,
      "exhausted: gen2 second timeout returns LOST");

  // Next entry: budget is exhausted, so NO second reconstruction. The failed
  // gen2 is not replaced; later otherwise-valid frames stay LOST.
  const TrackingSample afterBudget = backend.track(makeValidFrame(2001));
  expect(
      afterBudget.status == TrackingStatus::Lost,
      "exhausted: no second reconstruction -- frame stays LOST after the "
      "budget is exhausted");
  const TrackingSample afterBudget2 = backend.track(makeValidFrame(2002));
  expect(
      afterBudget2.status == TrackingStatus::Lost,
      "exhausted: the failed replacement stays LOST permanently");

  const std::string diagnostics = stderrCapture.str();
  expect(
      countOccurrences(diagnostics, kTerminalFailurePrefix) == 2,
      "exhausted: exactly two terminal lines -- one per successfully-started "
      "generation");
  expect(
      countOccurrences(diagnostics, kResultTimeoutLine) == 2,
      "exhausted: both lines are the fixed result-timeout category");
  expect(
      countOccurrences(diagnostics, kRecoverySucceededLine) == 1,
      "exhausted: exactly one recovery-succeeded line (the single "
      "reconstruction)");
  expect(
      countOccurrences(
          diagnostics, kRecoveryGen1CleanupConfirmedReleaseLine) == 1,
      "exhausted: exactly one gen1-cleanup line (the single reconstruction's "
      "gen1 cleanup)");
  expect(
      countOccurrences(diagnostics, kRecoveryOutcomePrefix) == 2,
      "exhausted: exactly the two lines of the single reconstruction "
      "(gen1-cleanup + recovery-succeeded) -- no third line once the budget "
      "is spent (gen2's own terminal timeout is a #587 line, not a new "
      "attempt)");

  // #616: exactly one timing line per failed generation, each immediately
  // after its own #587 line, and nothing after the budget is exhausted:
  // RT, timing(1), gen1-cleanup, succeeded, RT, timing(2).
  expect(
      countOccurrences(diagnostics, kFailureTimingPrefix) == 2,
      "exhausted: exactly two timing lines -- one per failed generation");
  const std::vector<std::string> lines =
      splitLines(diagnostics, "exhausted");
  expect(lines.size() == 6, "exhausted: exactly six diagnostic lines in total");
  if (lines.size() == 6) {
    expect(
        lines[0] + "\n" == kResultTimeoutLine &&
            lines[2] + "\n" == kRecoveryGen1CleanupConfirmedReleaseLine &&
            lines[3] + "\n" == kRecoverySucceededLine &&
            lines[4] + "\n" == kResultTimeoutLine,
        "exhausted: the existing #587/#589/#592 lines keep their order");
    const ParsedTiming gen1Timing =
        expectTimingLineAt(lines, 1, 1, "exhausted: gen1 timing");
    expect(
        gen1Timing.exchanges == 0,
        "exhausted: gen1 timed out on its first exchange (exchanges=0)");
    const ParsedTiming gen2Timing =
        expectTimingLineAt(lines, 5, 2, "exhausted: gen2 timing");
    expect(
        gen2Timing.exchanges == 1,
        "exhausted: gen2 counts only its own one successful exchange");
  }

  backend.stop();
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  expect(
      !backend.testOnlyDirectlyOwnsChild(),
      "exhausted: no child directly owned after stop");
#endif
}

// Case 4: legitimate no-face. A strict ok==true / status==lost response stays
// LOST while the session remains usable; a later valid frame returns Tracking
// from the same generation. No terminal line, no reconstruction.
void testLegitimateNoFace(const std::string& selfPath) {
  MediaPipeFaceLandmarkerHelperTrackingBackend backend(baseChildConfig(selfPath));
  expect(backend.start(), "no-face: backend starts");

  StreamCapture stdoutCapture(std::cout);
  StreamCapture stderrCapture(std::cerr);

  const TrackingSample noFace = backend.track(makeValidFrame(kNoFaceFrameTs));
  expect(
      noFace.status == TrackingStatus::Lost,
      "no-face: a legitimate no-face result returns LOST");
  const TrackingSample stillUsable = backend.track(makeValidFrame(3000));
  expect(
      stillUsable.status == TrackingStatus::Tracking,
      "no-face: the same generation remains usable (Tracking afterward)");

  expect(
      stderrCapture.str().find(kTerminalFailurePrefix) == std::string::npos,
      "no-face: no terminal line for a legitimate no-face result");
  expect(
      stderrCapture.str().find(kRecoveryOutcomePrefix) == std::string::npos,
      "no-face: no recovery-outcome line without a recovery attempt");
  expect(
      stderrCapture.str().find(kFailureTimingPrefix) == std::string::npos,
      "no-face: no #616 timing line for a legitimate no-face");
  expect(
      stdoutCapture.str().empty(),
      "no-face (stream boundary): stdout stays empty");
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  expect(
      backend.testOnlyRemainingRecoveryBudget() == 1,
      "no-face: budget is never touched (no reconstruction)");
#endif

  backend.stop();
}

// Case 5: non-terminal invalid image. An invalid image fails closed to LOST
// without touching or replacing the healthy session; a later valid frame proves
// the same generation is still usable. No terminal line, no reconstruction.
void testInvalidImageNonTerminal(const std::string& selfPath) {
  MediaPipeFaceLandmarkerHelperTrackingBackend backend(baseChildConfig(selfPath));
  expect(backend.start(), "invalid-image: backend starts");

  StreamCapture stdoutCapture(std::cout);
  StreamCapture stderrCapture(std::cerr);

  const TrackingSample invalid = backend.track(makeInvalidFrame(4000));
  expect(
      invalid.status == TrackingStatus::Lost,
      "invalid-image: an invalid image fails closed to LOST");
  const TrackingSample stillUsable = backend.track(makeValidFrame(4001));
  expect(
      stillUsable.status == TrackingStatus::Tracking,
      "invalid-image: the healthy session is untouched (Tracking afterward)");

  expect(
      stderrCapture.str().find(kTerminalFailurePrefix) == std::string::npos,
      "invalid-image: no terminal line for a non-terminal invalid image");
  expect(
      stderrCapture.str().find(kRecoveryOutcomePrefix) == std::string::npos,
      "invalid-image: no recovery-outcome line without a recovery attempt");
  expect(
      stderrCapture.str().find(kFailureTimingPrefix) == std::string::npos,
      "invalid-image: no #616 timing line for a non-terminal invalid image");
  expect(
      stdoutCapture.str().empty(),
      "invalid-image (stream boundary): stdout stays empty");
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  expect(
      backend.testOnlyRemainingRecoveryBudget() == 1,
      "invalid-image: budget is never touched (no reconstruction)");
#endif

  backend.stop();
}

// Case 6: other terminal category. A deterministic MalformedMessage terminal
// failure emits one correct #587 category line but must NOT reconstruct; the
// generation stays permanently LOST and the recovery budget is untouched.
void testOtherTerminalCategoryNoRecovery(const std::string& selfPath) {
  MediaPipeFaceLandmarkerHelperTrackingBackend backend(baseChildConfig(selfPath));
  expect(backend.start(), "other-terminal: backend starts");

  StreamCapture stderrCapture(std::cerr);

  const TrackingSample malformed = backend.track(makeValidFrame(kMalformedFrameTs));
  expect(
      malformed.status == TrackingStatus::Lost,
      "other-terminal: a malformed result returns LOST");
  expect(
      stderrCapture.str() == kMalformedMessageLine,
      "other-terminal: exactly one malformed-message category line");

  // The next entry must NOT reconstruct (category != ResultTimeout); the
  // generation stays permanently LOST.
  const TrackingSample afterMalformed = backend.track(makeValidFrame(5000));
  expect(
      afterMalformed.status == TrackingStatus::Lost,
      "other-terminal: no reconstruction for a non-ResultTimeout category");
  const TrackingSample afterMalformed2 = backend.track(makeValidFrame(5001));
  expect(
      afterMalformed2.status == TrackingStatus::Lost,
      "other-terminal: the failed generation stays LOST permanently");

  expect(
      countOccurrences(stderrCapture.str(), kTerminalFailurePrefix) == 1,
      "other-terminal: still exactly one terminal line (no reconstruction)");
  expect(
      stderrCapture.str().find(kRecoveryOutcomePrefix) == std::string::npos,
      "other-terminal: no recovery-outcome line for a non-ResultTimeout "
      "category");
  expect(
      stderrCapture.str().find(kFailureTimingPrefix) == std::string::npos,
      "other-terminal: no #616 timing line for a non-ResultTimeout terminal category");
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  expect(
      backend.testOnlyRemainingRecoveryBudget() == 1,
      "other-terminal: the recovery budget is untouched by a non-ResultTimeout "
      "category");
#endif

  backend.stop();
}

// Case 7: start/ready failure. A failed initial ready handshake stays outside
// #587 and cannot trigger recovery; a defensive track() afterward returns LOST,
// emits no track-path terminal line, and never enters a restart loop.
void testStartFailureExcluded(const std::string& selfPath) {
  MediaPipeFaceLandmarkerHelperTrackingBackend backend(
      startFailureConfig(selfPath));

  StreamCapture stdoutCapture(std::cout);
  StreamCapture stderrCapture(std::cerr);

  expect(!backend.start(), "start-failure: backend start() fails closed");
  const TrackingSample defensive = backend.track(makeValidFrame(6000));
  expect(
      defensive.status == TrackingStatus::Lost,
      "start-failure: a defensive track() after a failed start returns LOST");
  const TrackingSample defensive2 = backend.track(makeValidFrame(6001));
  expect(
      defensive2.status == TrackingStatus::Lost,
      "start-failure: repeated track() stays LOST (no restart loop)");

  expect(
      stderrCapture.str().find(kTerminalFailurePrefix) == std::string::npos,
      "start-failure: a start/ready failure never emits a track-path terminal "
      "line");
  expect(
      stderrCapture.str().find(kRecoveryOutcomePrefix) == std::string::npos,
      "start-failure: no recovery-outcome line without a Reported track-path "
      "failure");
  expect(
      stderrCapture.str().find(kFailureTimingPrefix) == std::string::npos,
      "start-failure: no #616 timing line for a start/ready failure");
  expect(
      stdoutCapture.str().empty(),
      "start-failure (stream boundary): stdout stays empty");
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  expect(
      backend.testOnlyRemainingRecoveryBudget() == 1,
      "start-failure: budget is untouched (recovery requires a successful "
      "start and a Reported track-path failure)");
#endif

  backend.stop();
}

// Synthetic frame-helper route: Disabled policy. The SAME timing-out child
// drives a SyntheticFrameHelperTrackingBackend: it must emit its one #587 line
// on the timeout but NEVER reconstruct, so a later valid frame stays LOST.
void testSyntheticRouteDoesNotRecover(const std::string& selfPath) {
  SyntheticFrameHelperTrackingBackend backend(baseChildConfig(selfPath));
  expect(backend.start(), "synthetic-route: backend starts");

  StreamCapture stderrCapture(std::cerr);

  const TrackingSample timedOut = backend.track(makeValidFrame(kSlowFrameTs));
  expect(
      timedOut.status == TrackingStatus::Lost,
      "synthetic-route: the timed-out frame returns LOST");

  // No reconstruction on the Disabled route: the failed session is not
  // replaced, so a later otherwise-valid frame stays LOST.
  const TrackingSample afterFailure = backend.track(makeValidFrame(7000));
  expect(
      afterFailure.status == TrackingStatus::Lost,
      "synthetic-route: Disabled policy never reconstructs -- frame stays LOST");
  const TrackingSample afterFailure2 = backend.track(makeValidFrame(7001));
  expect(
      afterFailure2.status == TrackingStatus::Lost,
      "synthetic-route: the failed session stays LOST permanently");

  expect(
      countOccurrences(stderrCapture.str(), kTerminalFailurePrefix) == 1,
      "synthetic-route: exactly one terminal line and no reconstruction");
  expect(
      countOccurrences(stderrCapture.str(), kResultTimeoutLine) == 1,
      "synthetic-route: the line is the fixed result-timeout category");
  expect(
      stderrCapture.str().find(kRecoveryOutcomePrefix) == std::string::npos,
      "synthetic-route: the Disabled policy never attempts recovery, so no "
      "recovery-outcome line is ever emitted");
  // #616: the synthetic frame-helper wrapper shares the timing diagnostic:
  // exactly one generation=1 line total, right after its #587 line.
  expectResultTimeoutWithTiming(
      stderrCapture.str(), 1,
      "synthetic-route: one result-timeout line plus one timing line total");

  backend.stop();
}

// Cases 9-12: the four deterministic replacement-failure outcomes (#589
// recovery-outcome observability). Each drives gen1 into the SAME natural
// ResultTimeout as testExactOneTimeRecovery, then uses the fixed, test-seam-
// only RecoveryTestOverride to force one specific outcome for the single
// approved REPLACEMENT construction/start only -- gen1 is always the same
// real, healthy, unmodified child. Never modifies HelperProcessSession,
// production defaults, or the trigger/budget/state-machine.

// Case 9: forced replacement launch failure -> exactly one
// "recovery failed (category=launch-failure)" line, then permanent LOST.
void testReplacementLaunchFailure(const std::string& selfPath) {
  MediaPipeFaceLandmarkerHelperTrackingBackend backend(baseChildConfig(selfPath));
  expect(backend.start(), "replacement-launch-failure: backend starts");
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  backend.testOnlySetRecoveryOverride(
      MediaPipeFaceLandmarkerHelperTrackingBackend::RecoveryTestOverride::
          ForceLaunchFailure);
#endif

  {
    StreamCapture stderrCapture(std::cerr);
    const TrackingSample timedOut = backend.track(makeValidFrame(kSlowFrameTs));
    expect(
        timedOut.status == TrackingStatus::Lost,
        "replacement-launch-failure: gen1 timeout returns LOST");
    // #616: the unchanged #587 line, immediately followed by exactly
    // one generation=1 timing line (no prior successful exchange).
    const ParsedTiming gen1Timing = expectResultTimeoutWithTiming(
        stderrCapture.str(), 1,
        "replacement-launch-failure: gen1 emits exactly the result-timeout "
        "line");
    expect(
        gen1Timing.exchanges == 0 && !gen1Timing.lastWaitKnown,
        "replacement-launch-failure: gen1 timing reports exchanges=0 "
        "with na wait fields");
  }

  {
    StreamCapture stdoutCapture(std::cout);
    StreamCapture stderrCapture(std::cerr);
    const TrackingSample afterAttempt = backend.track(makeValidFrame(8000));
    expect(
        afterAttempt.status == TrackingStatus::Lost,
        "replacement-launch-failure: the failed replacement returns LOST");
    expect(
        stderrCapture.str() ==
            std::string(kRecoveryGen1CleanupConfirmedReleaseLine) +
                kRecoveryFailedLaunchFailureLine,
        "replacement-launch-failure: exactly the confirmed-release "
        "gen1-cleanup line immediately followed by the unchanged "
        "recovery-failed launch-failure line");
    expect(
        stdoutCapture.str().empty(),
        "replacement-launch-failure (stream boundary): stdout stays empty");
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    expect(
        backend.testOnlyRemainingRecoveryBudget() == 0,
        "replacement-launch-failure: the single lifetime attempt is spent");
#endif
  }

  {
    StreamCapture stderrCapture(std::cerr);
    const TrackingSample afterBudget = backend.track(makeValidFrame(8001));
    expect(
        afterBudget.status == TrackingStatus::Lost,
        "replacement-launch-failure: stays LOST after the budget is spent");
    expect(
        stderrCapture.str().empty(),
        "replacement-launch-failure: no further diagnostic once the budget "
        "is spent");
  }

  backend.stop();
}

// Case 10: forced replacement ready timeout -> exactly one
// "recovery failed (category=ready-timeout)" line, then permanent LOST.
void testReplacementReadyTimeout(const std::string& selfPath) {
  MediaPipeFaceLandmarkerHelperTrackingBackend backend(baseChildConfig(selfPath));
  expect(backend.start(), "replacement-ready-timeout: backend starts");
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  backend.testOnlySetRecoveryOverride(
      MediaPipeFaceLandmarkerHelperTrackingBackend::RecoveryTestOverride::
          ForceReadyTimeout);
#endif

  {
    StreamCapture stderrCapture(std::cerr);
    const TrackingSample timedOut = backend.track(makeValidFrame(kSlowFrameTs));
    expect(
        timedOut.status == TrackingStatus::Lost,
        "replacement-ready-timeout: gen1 timeout returns LOST");
    // #616: the unchanged #587 line, immediately followed by exactly
    // one generation=1 timing line (no prior successful exchange).
    const ParsedTiming gen1Timing = expectResultTimeoutWithTiming(
        stderrCapture.str(), 1,
        "replacement-ready-timeout: gen1 emits exactly the result-timeout "
        "line");
    expect(
        gen1Timing.exchanges == 0 && !gen1Timing.lastWaitKnown,
        "replacement-ready-timeout: gen1 timing reports exchanges=0 "
        "with na wait fields");
  }

  {
    StreamCapture stdoutCapture(std::cout);
    StreamCapture stderrCapture(std::cerr);
    const TrackingSample afterAttempt = backend.track(makeValidFrame(8100));
    expect(
        afterAttempt.status == TrackingStatus::Lost,
        "replacement-ready-timeout: the failed replacement returns LOST");
    expect(
        stderrCapture.str() ==
            std::string(kRecoveryGen1CleanupConfirmedReleaseLine) +
                kRecoveryFailedReadyTimeoutLine,
        "replacement-ready-timeout: exactly the confirmed-release "
        "gen1-cleanup line immediately followed by the unchanged "
        "recovery-failed ready-timeout line");
    expect(
        stdoutCapture.str().empty(),
        "replacement-ready-timeout (stream boundary): stdout stays empty");
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    expect(
        backend.testOnlyRemainingRecoveryBudget() == 0,
        "replacement-ready-timeout: the single lifetime attempt is spent");
#endif
  }

  {
    StreamCapture stderrCapture(std::cerr);
    const TrackingSample afterBudget = backend.track(makeValidFrame(8101));
    expect(
        afterBudget.status == TrackingStatus::Lost,
        "replacement-ready-timeout: stays LOST after the budget is spent");
    expect(
        stderrCapture.str().empty(),
        "replacement-ready-timeout: no further diagnostic once the budget "
        "is spent");
  }

  backend.stop();
}

// Case 11: forced replacement malformed ready -> exactly one
// "recovery failed (category=malformed-message)" line, then permanent LOST.
void testReplacementMalformedReady(const std::string& selfPath) {
  MediaPipeFaceLandmarkerHelperTrackingBackend backend(baseChildConfig(selfPath));
  expect(backend.start(), "replacement-malformed-ready: backend starts");
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  backend.testOnlySetRecoveryOverride(
      MediaPipeFaceLandmarkerHelperTrackingBackend::RecoveryTestOverride::
          ForceMalformedReady);
#endif

  {
    StreamCapture stderrCapture(std::cerr);
    const TrackingSample timedOut = backend.track(makeValidFrame(kSlowFrameTs));
    expect(
        timedOut.status == TrackingStatus::Lost,
        "replacement-malformed-ready: gen1 timeout returns LOST");
    // #616: the unchanged #587 line, immediately followed by exactly
    // one generation=1 timing line (no prior successful exchange).
    const ParsedTiming gen1Timing = expectResultTimeoutWithTiming(
        stderrCapture.str(), 1,
        "replacement-malformed-ready: gen1 emits exactly the result-timeout "
        "line");
    expect(
        gen1Timing.exchanges == 0 && !gen1Timing.lastWaitKnown,
        "replacement-malformed-ready: gen1 timing reports exchanges=0 "
        "with na wait fields");
  }

  {
    StreamCapture stdoutCapture(std::cout);
    StreamCapture stderrCapture(std::cerr);
    const TrackingSample afterAttempt = backend.track(makeValidFrame(8200));
    expect(
        afterAttempt.status == TrackingStatus::Lost,
        "replacement-malformed-ready: the failed replacement returns LOST");
    expect(
        stderrCapture.str() ==
            std::string(kRecoveryGen1CleanupConfirmedReleaseLine) +
                kRecoveryFailedMalformedMessageLine,
        "replacement-malformed-ready: exactly the confirmed-release "
        "gen1-cleanup line immediately followed by the unchanged "
        "recovery-failed malformed-message line");
    expect(
        stdoutCapture.str().empty(),
        "replacement-malformed-ready (stream boundary): stdout stays empty");
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    expect(
        backend.testOnlyRemainingRecoveryBudget() == 0,
        "replacement-malformed-ready: the single lifetime attempt is spent");
#endif
  }

  {
    StreamCapture stderrCapture(std::cerr);
    const TrackingSample afterBudget = backend.track(makeValidFrame(8201));
    expect(
        afterBudget.status == TrackingStatus::Lost,
        "replacement-malformed-ready: stays LOST after the budget is spent");
    expect(
        stderrCapture.str().empty(),
        "replacement-malformed-ready: no further diagnostic once the budget "
        "is spent");
  }

  backend.stop();
}

// Case 12: deterministic test-only replacement construction exception ->
// session_ left null, exactly one "recovery failed (category=none)" line,
// then permanent LOST. Proves the exception/null path never leaks raw
// exception text and always maps to the fixed "none" label.
void testReplacementConstructThrow(const std::string& selfPath) {
  MediaPipeFaceLandmarkerHelperTrackingBackend backend(baseChildConfig(selfPath));
  expect(backend.start(), "replacement-none: backend starts");
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  backend.testOnlySetRecoveryOverride(
      MediaPipeFaceLandmarkerHelperTrackingBackend::RecoveryTestOverride::
          ForceConstructThrow);
#endif

  {
    StreamCapture stderrCapture(std::cerr);
    const TrackingSample timedOut = backend.track(makeValidFrame(kSlowFrameTs));
    expect(
        timedOut.status == TrackingStatus::Lost,
        "replacement-none: gen1 timeout returns LOST");
    // #616: the unchanged #587 line, immediately followed by exactly
    // one generation=1 timing line (no prior successful exchange).
    const ParsedTiming gen1Timing = expectResultTimeoutWithTiming(
        stderrCapture.str(), 1,
        "replacement-none: gen1 emits exactly the result-timeout line");
    expect(
        gen1Timing.exchanges == 0 && !gen1Timing.lastWaitKnown,
        "replacement-none: gen1 timing reports exchanges=0 "
        "with na wait fields");
  }

  {
    StreamCapture stdoutCapture(std::cout);
    StreamCapture stderrCapture(std::cerr);
    const TrackingSample afterAttempt = backend.track(makeValidFrame(8300));
    expect(
        afterAttempt.status == TrackingStatus::Lost,
        "replacement-none: the forced construction failure returns LOST");
    expect(
        stderrCapture.str() ==
            std::string(kRecoveryGen1CleanupConfirmedReleaseLine) +
                kRecoveryFailedNoneLine,
        "replacement-none: exactly the confirmed-release gen1-cleanup line "
        "immediately followed by the unchanged recovery-failed none line, "
        "never raw exception text");
    expect(
        stdoutCapture.str().empty(),
        "replacement-none (stream boundary): stdout stays empty");
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    expect(
        backend.testOnlyRemainingRecoveryBudget() == 0,
        "replacement-none: the single lifetime attempt is spent");
    expect(
        !backend.testOnlyDirectlyOwnsChild(),
        "replacement-none: no child owned after a forced construction "
        "failure (session_ left null)");
#endif
  }

  {
    StreamCapture stderrCapture(std::cerr);
    const TrackingSample afterBudget = backend.track(makeValidFrame(8301));
    expect(
        afterBudget.status == TrackingStatus::Lost,
        "replacement-none: stays LOST after the budget is spent");
    expect(
        stderrCapture.str().empty(),
        "replacement-none: no further diagnostic once the budget is spent");
  }

  backend.stop();
}

// ---------------------------------------------------------------------------
// #616 diagnostic-only ResultTimeout timing cases.
// ---------------------------------------------------------------------------

// Case 15: the shared saturation/rounding clamps behind every timing value.
// Boundaries only; no process, clock, or child involved.
void testTimingSaturation() {
  constexpr unsigned long long cap = kHelperTimingSaturationCap;
  static_assert(cap == 999999999ull, "the #616 cap is exactly 999999999");
  expect(saturateHelperTimingValue(LLONG_MIN) == 0, "saturate: LLONG_MIN -> 0");
  expect(saturateHelperTimingValue(-1LL) == 0, "saturate: -1 -> 0");
  expect(saturateHelperTimingValue(0LL) == 0, "saturate: 0 -> 0");
  expect(saturateHelperTimingValue(1LL) == 1, "saturate: 1 -> 1");
  expect(
      saturateHelperTimingValue(static_cast<long long>(cap) - 1) == cap - 1,
      "saturate: cap-1 is kept");
  expect(
      saturateHelperTimingValue(static_cast<long long>(cap)) == cap,
      "saturate: cap is kept");
  expect(
      saturateHelperTimingValue(static_cast<long long>(cap) + 1) == cap,
      "saturate: cap+1 -> cap");
  expect(saturateHelperTimingValue(LLONG_MAX) == cap, "saturate: LLONG_MAX -> cap");
  expect(saturateHelperTimingCount(0ull) == 0, "saturate count: 0 -> 0");
  expect(saturateHelperTimingCount(cap) == cap, "saturate count: cap is kept");
  expect(
      saturateHelperTimingCount(ULLONG_MAX) == cap,
      "saturate count: ULLONG_MAX -> cap (no wraparound)");
  expect(
      saturateHelperTimingDouble(std::numeric_limits<double>::quiet_NaN()) == 0,
      "saturate double: NaN -> 0");
  expect(
      saturateHelperTimingDouble(-std::numeric_limits<double>::infinity()) == 0,
      "saturate double: -inf -> 0");
  expect(
      saturateHelperTimingDouble(std::numeric_limits<double>::infinity()) == cap,
      "saturate double: +inf -> cap");
  expect(saturateHelperTimingDouble(-0.0) == 0, "saturate double: -0.0 -> 0");
  expect(saturateHelperTimingDouble(-5.0) == 0, "saturate double: -5 -> 0");
  expect(saturateHelperTimingDouble(0.49) == 0, "saturate double: 0.49 -> 0");
  expect(saturateHelperTimingDouble(0.5) == 1, "saturate double: 0.5 -> 1");
  expect(saturateHelperTimingDouble(7.6) == 8, "saturate double: 7.6 -> 8");
  expect(saturateHelperTimingDouble(12.4) == 12, "saturate double: 12.4 -> 12");
  expect(
      saturateHelperTimingDouble(999999998.6) == cap,
      "saturate double: rounding up to the cap stays at the cap");
  expect(saturateHelperTimingDouble(1.0e300) == cap, "saturate double: 1e300 -> cap");
}

// Case 16: the full two-generation sequence with explicit helper inference
// values. gen1 has three successful exchanges (including a legitimate no-face
// result and a diag-less envelope) before its terminal ResultTimeout; gen2 has
// two (a saturating value, then a negative one) before its own. Proves
// per-generation counts, inference rounding/saturation/omission-to-zero,
// exact line ordering, the unchanged single-attempt budget, clean stdout, and
// no orphaned child.
void testFailureTimingTwoGenerations(const std::string& selfPath) {
  MediaPipeFaceLandmarkerHelperTrackingBackend backend(baseChildConfig(selfPath));
  expect(backend.start(), "timing-two-gen: backend starts");

  StreamCapture stdoutCapture(std::cout);
  StreamCapture stderrCapture(std::cerr);

  expect(
      backend.track(makeValidFrame(kInference12FrameTs)).status ==
          TrackingStatus::Tracking,
      "timing-two-gen: gen1 explicit-inference frame returns Tracking");
  expect(
      backend.track(makeValidFrame(kNoFaceInference8FrameTs)).status ==
          TrackingStatus::Lost,
      "timing-two-gen: gen1 legitimate no-face frame returns LOST");
  expect(
      backend.track(makeValidFrame(kNoDiagFrameTs)).status ==
          TrackingStatus::Tracking,
      "timing-two-gen: gen1 diag-less frame returns Tracking");
  expect(
      stderrCapture.str().empty(),
      "timing-two-gen: no diagnostic for healthy/no-face exchanges");
  expect(
      backend.track(makeValidFrame(kSlowFrameTs)).status == TrackingStatus::Lost,
      "timing-two-gen: gen1 timeout returns LOST");

  // Next entry recovers; gen2 exchanges twice, then times out.
  expect(
      backend.track(makeValidFrame(kHugeInferenceFrameTs)).status ==
          TrackingStatus::Tracking,
      "timing-two-gen: gen2 saturating-inference frame returns Tracking");
  expect(
      backend.track(makeValidFrame(kNegativeInferenceFrameTs)).status ==
          TrackingStatus::Tracking,
      "timing-two-gen: gen2 negative-inference frame returns Tracking");
  expect(
      backend.track(makeValidFrame(kSlowFrameTs)).status == TrackingStatus::Lost,
      "timing-two-gen: gen2 timeout returns LOST");

  // Budget exhausted: no reconstruction and no further line of any kind.
  expect(
      backend.track(makeValidFrame(9000)).status == TrackingStatus::Lost,
      "timing-two-gen: stays LOST once the budget is spent");
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  expect(
      backend.testOnlyRemainingRecoveryBudget() == 0,
      "timing-two-gen: the single-attempt budget is unchanged (spent once)");
#endif

  const std::vector<std::string> lines =
      splitLines(stderrCapture.str(), "timing-two-gen");
  expect(lines.size() == 6, "timing-two-gen: exactly six diagnostic lines");
  if (lines.size() == 6) {
    expect(
        lines[0] + "\n" == kResultTimeoutLine &&
            lines[2] + "\n" == kRecoveryGen1CleanupConfirmedReleaseLine &&
            lines[3] + "\n" == kRecoverySucceededLine &&
            lines[4] + "\n" == kResultTimeoutLine,
        "timing-two-gen: RT, timing, gen1-cleanup, succeeded, RT, timing");
    const ParsedTiming gen1 =
        expectTimingLineAt(lines, 1, 1, "timing-two-gen: gen1 timing");
    expect(
        gen1.exchanges == 3,
        "timing-two-gen: gen1 counts all three successful exchanges, "
        "including the no-face result");
    expect(
        gen1.lastInferenceMs == 0 && gen1.maxInferenceMs == 12,
        "timing-two-gen: gen1 inference is last=0 (diag omitted) / max=12 "
        "(12.4 and 7.6 rounded)");
    const ParsedTiming gen2 =
        expectTimingLineAt(lines, 5, 2, "timing-two-gen: gen2 timing");
    expect(
        gen2.exchanges == 2,
        "timing-two-gen: gen2 counts only its own two successful exchanges");
    expect(
        gen2.lastInferenceMs == 0 && gen2.maxInferenceMs == kHelperTimingSaturationCap,
        "timing-two-gen: gen2 inference is last=0 (negative clamped) / "
        "max=999999999 (saturated)");
  }
  expect(
      stdoutCapture.str().empty(),
      "timing-two-gen (stream boundary): stdout stays empty");

  backend.stop();
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  expect(
      !backend.testOnlyDirectlyOwnsChild(),
      "timing-two-gen: no child directly owned after stop");
#endif
}

// Case 17: the replacement's FIRST attempted exchange times out. The recovery
// and gen2's terminal timeout happen in the same track() call, so its timing
// line reports generation=2, exchanges=0, and every successful-exchange field
// na -- proving failure on the first replacement exchange, not its cause.
void testReplacementFirstExchangeTimesOut(const std::string& selfPath) {
  MediaPipeFaceLandmarkerHelperTrackingBackend backend(baseChildConfig(selfPath));
  expect(backend.start(), "timing-gen2-first: backend starts");

  {
    StreamCapture stderrCapture(std::cerr);
    backend.track(makeValidFrame(9100));
    backend.track(makeValidFrame(9101));
    backend.track(makeValidFrame(kSlowFrameTs));
    const ParsedTiming gen1 = expectResultTimeoutWithTiming(
        stderrCapture.str(), 1, "timing-gen2-first: gen1 timeout");
    expect(gen1.exchanges == 2, "timing-gen2-first: gen1 exchanges=2");
  }

  {
    StreamCapture stdoutCapture(std::cout);
    StreamCapture stderrCapture(std::cerr);
    const TrackingSample sample = backend.track(makeValidFrame(kSlowFrameTs));
    expect(
        sample.status == TrackingStatus::Lost,
        "timing-gen2-first: the replacement's first exchange returns LOST");
    const std::vector<std::string> lines =
        splitLines(stderrCapture.str(), "timing-gen2-first");
    expect(
        lines.size() == 4,
        "timing-gen2-first: exactly gen1-cleanup, succeeded, RT, timing");
    if (lines.size() == 4) {
      expect(
          lines[0] + "\n" == kRecoveryGen1CleanupConfirmedReleaseLine &&
              lines[1] + "\n" == kRecoverySucceededLine &&
              lines[2] + "\n" == kResultTimeoutLine,
          "timing-gen2-first: the existing lines keep their order");
      const ParsedTiming gen2 =
          expectTimingLineAt(lines, 3, 2, "timing-gen2-first: gen2 timing");
      expect(
          gen2.exchanges == 0 && !gen2.lastWaitKnown && !gen2.maxWaitKnown &&
              !gen2.lastInferenceKnown && !gen2.maxInferenceKnown &&
              gen2.slowWaits == 0,
          "timing-gen2-first: generation=2, exchanges=0, all "
          "successful-exchange fields na");
    }
    expect(
        stdoutCapture.str().empty(),
        "timing-gen2-first (stream boundary): stdout stays empty");
  }

  {
    StreamCapture stderrCapture(std::cerr);
    expect(
        backend.track(makeValidFrame(9102)).status == TrackingStatus::Lost,
        "timing-gen2-first: stays LOST after the budget is spent");
    expect(
        stderrCapture.str().empty(),
        "timing-gen2-first: no further diagnostic once the budget is spent");
  }

  backend.stop();
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  expect(
      !backend.testOnlyDirectlyOwnsChild(),
      "timing-gen2-first: no child directly owned after stop");
#endif
}

#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
// Stall length for the #616 one-shot result-wait stall seam: three result
// timeouts, so every assertion below is a relation against the config, never
// an absolute wall-clock threshold.
constexpr int kTimingStallMs = 3 * kSmokeResultTimeoutMs;

// Case 18: a controlled stall after the failed wait's first pump. The child's
// slow-frame delay (kChildSlowSleepMs) outlasts result timeout + stall, so the
// timeout is guaranteed; the stall must then show up as overshoot beyond the
// whole result timeout, and the maximum check-to-check gap must cover it.
void testFailureTimingStallAfterFirstPump(const std::string& selfPath) {
  static_assert(
      kChildSlowSleepMs > kSmokeResultTimeoutMs + kTimingStallMs,
      "the slow child must outlast the result wait plus the stall");
  MediaPipeFaceLandmarkerHelperTrackingBackend backend(baseChildConfig(selfPath));
  expect(backend.start(), "timing-stall-first-pump: backend starts");

  StreamCapture stdoutCapture(std::cout);
  StreamCapture stderrCapture(std::cerr);
  test_seam::setNextResultWaitStall(
      test_seam::ResultWaitStallMode::AfterFirstPump, kTimingStallMs);
  expect(
      backend.track(makeValidFrame(kSlowFrameTs)).status == TrackingStatus::Lost,
      "timing-stall-first-pump: the timed-out frame returns LOST");
  expect(
      !test_seam::resultWaitStallArmedForTest(),
      "timing-stall-first-pump: the one-shot stall fired");
  const ParsedTiming timing = expectResultTimeoutWithTiming(
      stderrCapture.str(), 1, "timing-stall-first-pump");
  // overshoot >= (pump return + stall) - deadline >= stall - resultTimeout.
  expect(
      timing.overshootMs > static_cast<unsigned long long>(kSmokeResultTimeoutMs),
      "timing-stall-first-pump: overshootMs exceeds the whole result timeout");
  expect(
      timing.maxGapMs >= timing.overshootMs,
      "timing-stall-first-pump: maxGapMs covers the stalled interval");
  expect(
      stdoutCapture.str().empty(),
      "timing-stall-first-pump (stream boundary): stdout stays empty");

  backend.stop();
  expect(
      !backend.testOnlyDirectlyOwnsChild(),
      "timing-stall-first-pump: no child directly owned after stop");
}

// Case 19: the existing scan-before-deadline ordering. The stall fires only
// once a COMPLETE response line is already buffered, then outlasts the result
// deadline; the next scan still accepts that line, so the exchange succeeds
// after its deadline. A later natural timeout's timing line must then report
// that successful wait as longer than resultTimeoutMs and as a slow wait.
void testSuccessfulWaitAcceptedAfterDeadline(const std::string& selfPath) {
  MediaPipeFaceLandmarkerHelperTrackingBackend backend(baseChildConfig(selfPath));
  expect(backend.start(), "timing-late-accept: backend starts");

  StreamCapture stdoutCapture(std::cout);
  StreamCapture stderrCapture(std::cerr);
  test_seam::setNextResultWaitStall(
      test_seam::ResultWaitStallMode::AfterCompleteLineBuffered, kTimingStallMs);
  expect(
      backend.track(makeValidFrame(9200)).status == TrackingStatus::Tracking,
      "timing-late-accept: a complete line buffered before the deadline is "
      "accepted after it");
  expect(
      !test_seam::resultWaitStallArmedForTest(),
      "timing-late-accept: the stall fired with a complete line buffered");
  expect(
      stderrCapture.str().empty(),
      "timing-late-accept: the late successful exchange emits no diagnostic");

  expect(
      backend.track(makeValidFrame(kSlowFrameTs)).status == TrackingStatus::Lost,
      "timing-late-accept: the following slow frame times out");
  const ParsedTiming timing = expectResultTimeoutWithTiming(
      stderrCapture.str(), 1, "timing-late-accept");
  expect(timing.exchanges == 1, "timing-late-accept: exactly one exchange");
  expect(
      timing.lastWaitMs == timing.maxWaitMs,
      "timing-late-accept: last and max wait are the single successful wait");
  expect(
      timing.lastWaitMs > static_cast<unsigned long long>(kSmokeResultTimeoutMs),
      "timing-late-accept: the successful wait exceeded resultTimeoutMs");
  expect(
      timing.slowWaits == 1,
      "timing-late-accept: the late wait counts as one slow wait");
  expect(
      timing.lastInferenceMs == 0 && timing.maxInferenceMs == 0,
      "timing-late-accept: a reported 0.0 inference reads as 0");
  expect(
      stdoutCapture.str().empty(),
      "timing-late-accept (stream boundary): stdout stays empty");

  backend.stop();
  expect(
      !backend.testOnlyDirectlyOwnsChild(),
      "timing-late-accept: no child directly owned after stop");
  expect(
      HelperProcessCleanupRegistry::instance().pendingCount() == 0,
      "timing-late-accept: no durable registry entry left behind");
}
#endif

#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
// Pumps the durable cleanup registry until it drains or the bounded deadline
// elapses, returning the final pending count. Mirrors the equivalent helper
// in the frame-transport smoke: the transferred real child is reaped only
// once its already-issued terminate request is actually confirmed by a
// later poll(), so a short bounded poll loop is used rather than assuming
// instantaneous resolution.
std::size_t pumpRegistryUntilEmptyOrDeadline(int deadlineMs) {
  auto& registry = HelperProcessCleanupRegistry::instance();
  const auto start = std::chrono::steady_clock::now();
  std::size_t remaining = registry.pump();
  while (remaining > 0) {
    const auto elapsed =
        std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::steady_clock::now() - start)
            .count();
    if (elapsed >= deadlineMs) {
      break;
    }
    std::this_thread::sleep_for(std::chrono::milliseconds(5));
    remaining = registry.pump();
  }
  return remaining;
}

// Case 13 (#592): the dedicated Failed-state-reachable one-shot cleanup-
// resolve throw seam forces resolveChildCleanup()'s catch path during gen1's
// recovery cleanup, proving it reports the fixed "unknown" disposition, runs
// the existing bounded noexcept emergencyResolveChildOwnership(), and leaves
// no directly owned child, prepared fallback, or durable registry entry
// behind -- and that the later destructor call performs no second cleanup
// attempt and emits nothing extra.
void testGen1CleanupUnknownDisposition(const std::string& selfPath) {
  MediaPipeFaceLandmarkerHelperTrackingBackend backend(
      baseChildConfig(selfPath));
  expect(backend.start(), "gen1-cleanup-unknown: backend starts");

  {
    StreamCapture stderrCapture(std::cerr);
    const TrackingSample timedOut = backend.track(makeValidFrame(kSlowFrameTs));
    expect(
        timedOut.status == TrackingStatus::Lost,
        "gen1-cleanup-unknown: gen1 timeout returns LOST");
    // #616: the unchanged #587 line, immediately followed by exactly
    // one generation=1 timing line (no prior successful exchange).
    const ParsedTiming gen1Timing = expectResultTimeoutWithTiming(
        stderrCapture.str(), 1,
        "gen1-cleanup-unknown: gen1 emits exactly the result-timeout line");
    expect(
        gen1Timing.exchanges == 0 && !gen1Timing.lastWaitKnown,
        "gen1-cleanup-unknown: gen1 timing reports exchanges=0 "
        "with na wait fields");
  }

  // Arm the Failed-state-reachable one-shot throw seam AFTER the terminal
  // ResultTimeout frame and BEFORE the recovery track() call, so it fires
  // inside the recovery attempt's resolveChildCleanup() -> stop() while gen1
  // is already Failed -- never reachable through the existing graceful-
  // stop-only setForceNextGracefulStopThrow seam.
  test_seam::setForceNextCleanupResolveThrow(true);

  {
    StreamCapture stdoutCapture(std::cout);
    StreamCapture stderrCapture(std::cerr);
    const TrackingSample recovered = backend.track(makeValidFrame(8400));
    expect(
        recovered.status == TrackingStatus::Tracking,
        "gen1-cleanup-unknown: a valid frame returns Tracking through the "
        "replacement");
    expect(
        stderrCapture.str() ==
            std::string(kRecoveryGen1CleanupUnknownLine) +
                kRecoverySucceededLine,
        "gen1-cleanup-unknown: exactly the unknown gen1-cleanup line "
        "immediately followed by the unchanged recovery-succeeded line");
    expect(
        stdoutCapture.str().empty(),
        "gen1-cleanup-unknown (stream boundary): stdout stays empty");
  }

  expect(
      HelperProcessCleanupRegistry::instance().pendingCount() == 0,
      "gen1-cleanup-unknown: the emergency ownership path leaves no durable "
      "registry entry (no directly owned child or prepared fallback "
      "survives)");

  // The replacement generation (gen2) is healthy and still running at this
  // point, so it legitimately holds its own outstanding child-fallback
  // reservation for its whole lifetime -- the reservation baseline is only
  // meaningful once gen2 itself is stopped below.
  backend.stop();

  expect(
      HelperProcessCleanupRegistry::instance()
              .childFallbackReservationCountForTest() == 0,
      "gen1-cleanup-unknown: the child-fallback reservation returns to "
      "baseline once the replacement generation is stopped");
}

// Case 14 (#592): the existing fixed one-shot child-cleanup-timeout seam
// forces gen1's directly owned real child to be committed to the durable
// cleanup registry instead of confirmed-released, proving the
// "deferred-registry-transfer" disposition. Run LAST: disableAutoWorkerForTest()
// is process-global, so every earlier test in this binary must keep relying
// on the registry's normal (worker-driven or immediately-confirmed) behavior
// undisturbed.
void testGen1CleanupDeferredRegistryTransfer(const std::string& selfPath) {
  auto& registry = HelperProcessCleanupRegistry::instance();
  expect(
      registry.pendingCount() == 0,
      "gen1-cleanup-deferred: the initial registry baseline is zero");
  registry.disableAutoWorkerForTest();

  MediaPipeFaceLandmarkerHelperTrackingBackend backend(
      baseChildConfig(selfPath));
  expect(backend.start(), "gen1-cleanup-deferred: backend starts");

  {
    StreamCapture stderrCapture(std::cerr);
    const TrackingSample timedOut = backend.track(makeValidFrame(kSlowFrameTs));
    expect(
        timedOut.status == TrackingStatus::Lost,
        "gen1-cleanup-deferred: gen1 timeout returns LOST");
    // #616: the unchanged #587 line, immediately followed by exactly
    // one generation=1 timing line (no prior successful exchange).
    const ParsedTiming gen1Timing = expectResultTimeoutWithTiming(
        stderrCapture.str(), 1,
        "gen1-cleanup-deferred: gen1 emits exactly the result-timeout line");
    expect(
        gen1Timing.exchanges == 0 && !gen1Timing.lastWaitKnown,
        "gen1-cleanup-deferred: gen1 timing reports exchanges=0 "
        "with na wait fields");
  }

  // Force the next bounded termination to report unresolved (the request is
  // still actually issued -- see setForceNextChildCleanupTimeout), so gen1's
  // recovery cleanup commits the already-prepared fallback to the durable
  // registry instead of confirming release.
  test_seam::setForceNextChildCleanupTimeout(true);

  {
    StreamCapture stdoutCapture(std::cout);
    StreamCapture stderrCapture(std::cerr);
    const TrackingSample recovered = backend.track(makeValidFrame(8500));
    expect(
        recovered.status == TrackingStatus::Tracking,
        "gen1-cleanup-deferred: a valid frame returns Tracking through the "
        "replacement");
    expect(
        stderrCapture.str() ==
            std::string(kRecoveryGen1CleanupDeferredRegistryTransferLine) +
                kRecoverySucceededLine,
        "gen1-cleanup-deferred: exactly the deferred-registry-transfer "
        "gen1-cleanup line immediately followed by the unchanged "
        "recovery-succeeded line");
    expect(
        stdoutCapture.str().empty(),
        "gen1-cleanup-deferred (stream boundary): stdout stays empty");
  }

  // The transferred entry may already be opportunistically resolved by this
  // point: the SAME recovery track() call above also exchanges a frame
  // through the healthy replacement (gen2), and gen2's own frame-transport
  // write reserves the registry's independent writer slot via tryReserve(),
  // which pumps (and can therefore reap) any already-resolvable entry as a
  // side effect -- including gen1's real, already-terminated child. Either
  // way there is never more than the one transferred entry, and the bounded
  // drain below is the authoritative proof that it returns to baseline.
  expect(
      registry.pendingCount() <= 1,
      "gen1-cleanup-deferred: at most the single transferred entry is ever "
      "pending immediately after the recovery attempt");
  expect(
      pumpRegistryUntilEmptyOrDeadline(5000) == 0,
      "gen1-cleanup-deferred: bounded pump() calls drain the transferred "
      "entry back to the captured zero baseline");

  // gen2 is healthy and still running at this point, so it legitimately
  // holds its own outstanding child-fallback reservation for its whole
  // lifetime -- the reservation baseline is only meaningful once gen2 itself
  // is stopped below.
  backend.stop();

  expect(
      registry.childFallbackReservationCountForTest() == 0,
      "gen1-cleanup-deferred: the child-fallback reservation returns to "
      "baseline once the replacement generation is stopped");
}
#endif

#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
// v0.16.0 Phase E / E6-D (Phase D-R2 test 53): the #589 replacement under a
// Contained decision. Each mode runs in its own process (the E0d decision and
// the integrity latch are process-wide and final); the default run above is
// unchanged and never establishes a decision.
constexpr const char* kContainedModeArg = "--e6d-contained-replacement";

using lvk::tracker::CleanupLane;
using lvk::tracker::containedExitEligible;
using lvk::tracker::ContainmentDecision;
using lvk::tracker::ContainmentDecisionKind;
using lvk::tracker::ContainmentQualification;
using lvk::tracker::ContainmentStartupRequest;
using lvk::tracker::establishContainmentDecision;
using lvk::tracker::HelperLaunchContainment;
using lvk::tracker::HelperLaunchIntegrity;
using lvk::tracker::loadProcessIntegrity;
using lvk::tracker::ProcessIntegrity;
namespace test_seam = lvk::tracker::test_seam;

std::optional<HelperSessionConfig> containedChildConfig(
    const std::string& selfPath) {
  ContainmentQualification qualification;
  qualification.platformQualified = true;
  qualification.platformPrerequisiteMet = true;
  const ContainmentDecision decision = establishContainmentDecision(
      ContainmentStartupRequest::MultiRegion, qualification);
  expect(decision.kind() == ContainmentDecisionKind::Contained,
         "contained: the qualification decision is Contained");
  return decision.authorizeLaunch(baseChildConfig(selfPath));
}

void armReplacementUnverified() {
#ifdef _WIN32
  test_seam::setNextWindowsJobMembershipFault(
      test_seam::WindowsJobMembershipFault::NotInJob, CleanupLane::Face);
#else
  test_seam::setNextExecStatusInjectionForLane(
      test_seam::ExecStatusInjection::Timeout, CleanupLane::Face);
#endif
  test_seam::setForceNextLaunchFailureCleanupTimeout(CleanupLane::Face);
}

int runContainedReplacement(const std::string& selfPath,
                            const std::string& mode) {
  const bool compromise = mode == "compromise";
  // E6-D-R2: the replacement's start throws at READY; the existing #589
  // catch contains it (session_ reset, budget spent). Linux: the release is
  // unconfirmed, so the start() scope guard stored P and the child's witness
  // before the exception reached that catch. Windows: membership was affirmed
  // before READY, so P stays intact.
  const bool exception = mode == "exception";
  if (!compromise && !exception && mode != "inherit") return 2;
  const std::optional<HelperSessionConfig> config =
      containedChildConfig(selfPath);
  expect(config.has_value() &&
             config->launchContainment != HelperLaunchContainment::None,
         "contained: the Face configuration is authorized with a policy");
  if (!config) return 1;
  const HelperLaunchContainment policy = config->launchContainment;
  MediaPipeFaceLandmarkerHelperTrackingBackend backend(*config);
  expect(backend.start(), "contained: initial Face starts");
  expect(backend.testOnlySessionLaunchIntegrity() ==
             HelperLaunchIntegrity::Verified,
         "contained: initial Face containment verified");
  {
    StreamCapture stderrCapture(std::cerr);
    expect(backend.track(makeValidFrame(1000)).status ==
               TrackingStatus::Tracking,
           "contained: gen1 healthy");
    expect(backend.track(makeValidFrame(kSlowFrameTs)).status ==
               TrackingStatus::Lost,
           "contained: gen1 times out");
  }
  if (compromise) armReplacementUnverified();
  if (exception) {
    test_seam::setNextReadyWaitException(CleanupLane::Face);
#ifndef _WIN32
    test_seam::setForceNextLaunchFailureCleanupTimeout(CleanupLane::Face);
#endif
  }
  TrackingSample replacementFrame{};
  {
    StreamCapture stderrCapture(std::cerr);
    replacementFrame = backend.track(makeValidFrame(1001));
  }
  expect(backend.testOnlyRemainingRecoveryBudget() == 0,
         "contained: exactly one replacement attempt");
  expect(backend.testOnlyRetainedContainment() == policy,
         "contained: the replacement inherits the decided policy (no "
         "downgrade to None)");
  if (exception) {
    expect(replacementFrame.status == TrackingStatus::Lost,
           "contained-exception: the replacement exception is contained by "
           "the #589 catch; the affected frame falls back to LOST");
    {
      StreamCapture stderrCapture(std::cerr);
      expect(backend.track(makeValidFrame(1002)).status ==
                 TrackingStatus::Lost,
             "contained-exception: no second recovery attempt");
    }
#ifdef _WIN32
    expect(loadProcessIntegrity() == ProcessIntegrity::Intact &&
               containedExitEligible(),
           "contained-exception: an affirmed replacement's exception keeps P "
           "intact and EE");
#else
    expect(loadProcessIntegrity() == ProcessIntegrity::Compromised,
           "contained-exception: P is stored before the replacement's "
           "exception reaches the #589 catch");
    expect(!containedExitEligible(),
           "contained-exception: EE false until the replacement child's "
           "release");
    pumpRegistryUntilEmptyOrDeadline(20000);
    expect(containedExitEligible(),
           "contained-exception: EE after the registry confirms the release");
#endif
  } else if (!compromise) {
    expect(replacementFrame.status == TrackingStatus::Tracking,
           "contained: the replacement exchanges");
    expect(backend.testOnlySessionLaunchIntegrity() ==
               HelperLaunchIntegrity::Verified,
           "contained: the replacement launch is contained and verified");
    expect(loadProcessIntegrity() == ProcessIntegrity::Intact,
           "contained: P intact after a verified replacement");
  } else {
    expect(replacementFrame.status == TrackingStatus::Lost,
           "contained: the affected frame falls back to LOST");
    expect(backend.testOnlySessionLaunchIntegrity() ==
               HelperLaunchIntegrity::UnverifiedUnresolved,
           "contained: replacement verification failure is classified by "
           "the integrity contract");
    expect(loadProcessIntegrity() == ProcessIntegrity::Compromised,
           "contained: P is stored by the replacement launch");
    {
      StreamCapture stderrCapture(std::cerr);
      expect(backend.track(makeValidFrame(1002)).status ==
                 TrackingStatus::Lost,
             "contained: no second recovery attempt");
    }
    expect(!containedExitEligible(),
           "contained: EE false until the replacement child's release");
    pumpRegistryUntilEmptyOrDeadline(20000);
    expect(containedExitEligible(),
           "contained: EE after the registry confirms the release");
  }
  backend.stop();
  if (gFailures != 0) {
    std::cerr << "[recovery-smoke] " << gFailures
              << " assertion(s) failed.\n";
    return 1;
  }
  std::cout << "tracking-backend contained replacement (" << mode
            << ") OK\n";
  return 0;
}
#endif

#if defined(LVK_HELPER_LIFECYCLE_TEST_SEAM) && defined(_WIN32)
// ===========================================================================
// v0.16.0 Phase E / E6-QW-A (AL-0): Windows qualification of the actual #589
// replacement path (FrameHelperTrackingBackend) under a Contained decision.
//
//   --windows-e6q                runs every case below in its own process
//   --windows-e6q <case>         one case in this process
//
// Cases:
//   t-r2-01-5   replacement Face blocking: gen-1 hangs (ResultTimeout), the
//               one #589 replacement starts contained and blocks natively
//               (never reads stdin), the owned parent (this executable,
//               "--e6q-parent-role") is terminated externally, and gen-2 must
//               be gone within one absolute 2000 ms deadline, observed through
//               exact process handles the harness opened while the parent
//               still held them. Cleanup is verified separately.
//   t-r2-01-7   JobListFailure injected into the replacement generation: no
//               CreateProcess for it, the existing recovery-failed line, Face
//               Lost, budget spent once, no uncontained fallback.
//   test-53     runMultiRegionCoordinator() with the real backend as Face, the
//               real E5 Pose worker (self-exec Pose child), and OpenCV-
//               prepared frames: gen-1 ResultTimeout, then the replacement's
//               verification fails (not-in-job) with an unconfirmed release.
//               No prior Pose terminal latch. Controlled delayed release: the
//               registry's Face-lane polling is held until hold slice 10.
//   test-54     the same with an ordinary Pose terminal latch established
//               first (Pose child exits before READY).
//
// Output: "[windows-e6q] case=<id> ok|FAILED evidence=<type> ..." on stdout,
// failures as "[recovery-smoke] FAILED: ..." on stderr (std::clog). No pid,
// HANDLE, path, or helper output is printed (pids cross the private parent
// pipe only).
// ===========================================================================
constexpr const char* kWindowsE6qArg = "--windows-e6q";
constexpr const char* kE6qParentRoleArg = "--e6q-parent-role";
constexpr const char* kNativeBlockChildArg = "--lvk-e6q-native-block-child";
constexpr const char* kE6qPrefix = "[windows-e6q] ";
constexpr int kE6qContainmentDeadlineMs = 2000;
constexpr int kE6qParentLineTimeoutMs = 30000;
constexpr int kE6qCleanupConfirmMs = 5000;
constexpr int kNativeBlockMaxMs = 120000;
constexpr int kE6qParentLingerMs = 60000;
constexpr long long kE6qAffectedFrame = 6;  // frame N (the replacement frame)
constexpr long long kE6qSlowFrame = 5;      // gen-1 ResultTimeout frame
constexpr long long kE6qReleaseAtSlice = 10;
constexpr long long kE6qHoldBound = 4000;   // slices (~100 s) before _Exit(1)

using lvk::tracker::CleanupKind;
using lvk::tracker::CoordinatorCaptureSource;
using lvk::tracker::CoordinatorFrame;
using lvk::tracker::LaneTerminalOutcome;
using lvk::tracker::MultiRegionCoordinatorInputs;
using lvk::tracker::MultiRegionCoordinatorOptions;
using lvk::tracker::PoseLaneWorker;
using lvk::tracker::runMultiRegionCoordinator;
namespace mr_seam = lvk::tracker::multi_region_test_seam;
namespace integrity_seam = lvk::tracker::containment_integrity_test_seam;

const char* e6qYesNo(bool value) { return value ? "yes" : "no"; }

int e6qReport(const char* name, const char* evidence,
              const std::string& details) {
  std::cout << kE6qPrefix << "case=" << name << " evidence=" << evidence
            << (gFailures == 0 ? " ok " : " FAILED ") << details << "\n";
  std::cout.flush();
  return gFailures == 0 ? 0 : 1;
}

// The gen-2 blocking fixture child: emits READY with the MediaPipe route
// identity, then blocks natively. It never reads stdin, its frame endpoint,
// or a stop request, so it cannot leave on stdin EOF when its parent dies;
// only containment (or its bounded linger) ends it.
int runNativeBlockChild() {
  std::cout << "{\"type\":\"ready\",\"schemaVersion\":1,\"source\":\""
            << kMediaPipeFaceLandmarkerReadySource << "\"}\n";
  std::cout.flush();
  Sleep(kNativeBlockMaxMs);
  return 0;
}

// --- Self-exec synthetic Pose child (the E6-D coordinator smoke contract) --
#define LVK_E6Q_MARKER_ROOT "C:\\lvk-e6q-synthetic\\"
constexpr const char* kE6qPoseNormal = LVK_E6Q_MARKER_ROOT "e6q-normal.py";
// E6-QW-A-R2 (F02): a Pose child whose observed directions differ per
// request (the golden varying-Pose case).
constexpr const char* kE6qPoseVarying = LVK_E6Q_MARKER_ROOT "e6q-varying.py";
constexpr const char* kE6qPoseExitBeforeReady =
    LVK_E6Q_MARKER_ROOT "e6q-exit-before-ready.py";
constexpr const char* kE6qPoseModel = LVK_E6Q_MARKER_ROOT "pose.task";

bool e6qExtract(const std::string& line, const std::string& key,
                long long& out) {
  const std::string token = "\"" + key + "\":";
  const std::size_t at = line.find(token);
  if (at == std::string::npos) return false;
  char* end = nullptr;
  const char* begin = line.c_str() + at + token.size();
  out = std::strtoll(begin, &end, 10);
  return end != begin;
}

int runE6qPoseChild(char** argv) {
  const std::string library = argv[6];
  const std::string suffix = lvk::tracker::kMediaPipeHelperNativeFnvLibraryFileName;
  if (std::string(argv[3]) != "--model-asset-path" ||
      std::string(argv[4]) != kE6qPoseModel ||
      std::string(argv[5]) != "--native-fnv-library-path" ||
      library.size() < suffix.size() ||
      library.compare(library.size() - suffix.size(), suffix.size(), suffix) !=
          0) {
    return 2;
  }
  const std::string script = argv[2];
  if (script == kE6qPoseExitBeforeReady) return 1;
  if (script != kE6qPoseNormal && script != kE6qPoseVarying) return 2;
  const bool varying = script == kE6qPoseVarying;
  const FrameHandle frameHandle = resolveFrameHandle();
  if (frameHandle == kInvalidFrameHandle) return 1;
  std::cout << "{\"type\":\"ready\",\"schemaVersion\":1,\"source\":\""
            << lvk::tracker::kMediaPipePoseLandmarkerReadySource << "\"}\n";
  std::cout.flush();
  std::string line;
  while (std::getline(std::cin, line)) {
    if (!line.empty() && line.back() == '\r') line.pop_back();
    if (line.empty()) continue;
    if (line.find("\"type\":\"stop\"") != std::string::npos) {
      std::cout << "{\"type\":\"stopping\",\"schemaVersion\":1,\"reason\":"
                   "\"session-stop\"}\n{\"type\":\"stopped\",\"schemaVersion\":"
                   "1,\"reason\":\"session-stop\"}\n";
      std::cout.flush();
      return 0;
    }
    if (line.find("\"type\":\"request\"") == std::string::npos) continue;
    long long requestId = 0;
    long long ts = 0;
    if (!e6qExtract(line, "requestId", requestId) ||
        !e6qExtract(line, "frameTimestampMs", ts)) {
      return 1;
    }
    std::uint8_t headerBytes[lvk::tracker::kFramePacketHeaderBytes];
    if (!readExactFrameBytes(frameHandle, headerBytes, sizeof(headerBytes))) {
      return 1;
    }
    lvk::tracker::FramePacketHeader header;
    if (lvk::tracker::decodeFramePacketHeader(headerBytes, sizeof(headerBytes),
                                              header) !=
        lvk::tracker::FramePacketDecodeStatus::Ok) {
      return 1;
    }
    std::vector<std::uint8_t> payload(
        static_cast<std::size_t>(header.payloadBytes));
    if (!payload.empty() &&
        !readExactFrameBytes(frameHandle, payload.data(), payload.size())) {
      return 1;
    }
    const std::uint32_t checksum =
        lvk::tracker::fnv1a32(payload.data(), payload.size());
    // The fixed shoulder direction, or (varying) a unit direction that
    // changes with the request.
    std::ostringstream shoulder;
    shoulder << std::fixed << std::setprecision(6);
    if (varying) {
      // A small arc keeps x > 0 (the parser's shoulder-line rule).
      const double angle = static_cast<double>(requestId % 9) * 0.1;
      shoulder << "{\"x\":" << std::cos(angle) << ",\"y\":" << std::sin(angle)
               << ",\"z\":0.0}";
    } else {
      shoulder << "{\"x\":1.0,\"y\":0.0,\"z\":0.0}";
    }
    std::cout << "{\"type\":\"poseResult\",\"schemaVersion\":1,\"requestId\":"
              << requestId << ",\"frameTimestampMs\":" << ts
              << ",\"outcome\":\"observed\",\"parts\":{\"shoulderLine\":"
              << shoulder.str()
              << ",\"leftUpperArm\":{\"x\":0.0,\"y\":"
                 "-1.0,\"z\":0.0},\"leftForearm\":{\"x\":0.0,\"y\":0.0,\"z\":"
                 "1.0},\"rightUpperArm\":{\"x\":0.0,\"y\":-1.0,\"z\":0.0},"
                 "\"rightForearm\":{\"x\":-1.0,\"y\":0.0,\"z\":0.0}},"
                 "\"frameAck\":{\"sequence\":"
              << requestId << ",\"payloadBytes\":" << payload.size()
              << ",\"checksum\":" << checksum
              << "},\"diag\":{\"inferenceMs\":1.000}}\n";
    std::cout.flush();
  }
  return 0;
}

std::string e6qSelfPath() {
  char buffer[MAX_PATH * 4];
  const DWORD length =
      GetModuleFileNameA(nullptr, buffer, static_cast<DWORD>(sizeof(buffer)));
  if (length == 0 || length >= sizeof(buffer)) return std::string();
  return std::string(buffer, length);
}

std::optional<HelperSessionConfig> e6qPoseRoute(const std::string& self,
                                                const char* script) {
  const std::optional<std::string> library =
      lvk::tracker::resolveMediaPipeHelperNativeFnvLibraryPath();
  if (!library) return std::nullopt;
  lvk::tracker::MediaPipeHelperRouteConfigInput input;
  input.pythonInterpreterPath = self;
  input.helperScriptPath = script;
  input.modelAssetPath = kE6qPoseModel;
  input.nativeFnvLibraryPath = *library;
  return lvk::tracker::createMediaPipePoseHelperRouteConfig(input);
}

// ---------------------------------------------------------------------------
// T-R2-01-5: owned parent role (the fixture Native Core).

void parentLine(const std::string& line) {
  std::cout << "[parent] " << line << "\n";
  std::cout.flush();
}

int runE6qParentRole(const std::string& selfPath) {
  HelperSessionConfig base = baseChildConfig(selfPath);
  base.exactArguments = {kNativeBlockChildArg};
  ContainmentQualification qualification;
  qualification.platformQualified = true;
  qualification.platformPrerequisiteMet = true;
  const ContainmentDecision decision = establishContainmentDecision(
      ContainmentStartupRequest::MultiRegion, qualification);
  const std::optional<HelperSessionConfig> config =
      decision.kind() == ContainmentDecisionKind::Contained
          ? decision.authorizeLaunch(base)
          : std::nullopt;
  if (!config) {
    parentLine("failed stage=decision");
    return 1;
  }
  MediaPipeFaceLandmarkerHelperTrackingBackend backend(*config);
  if (!backend.start()) {
    parentLine("failed stage=start");
    return 1;
  }
  const unsigned long gen1 = backend.testOnlyWindowsChildProcessId();
  parentLine("gen1 pid=" + std::to_string(gen1) + " in-job=" +
             e6qYesNo(backend.testOnlyChildInWindowsJob()) + " integrity=" +
             (backend.testOnlySessionLaunchIntegrity() ==
                      HelperLaunchIntegrity::Verified
                  ? "verified"
                  : "other"));
  // The harness opens its exact gen-1 handle while this process still holds
  // the child, then acknowledges.
  std::string ack;
  if (!std::getline(std::cin, ack) || ack.rfind("go", 0) != 0) {
    parentLine("failed stage=ack");
    return 1;
  }
  bool resultTimeout = false;
  std::string diagnostics;
  {
    StreamCapture stderrCapture(std::cerr);
    // gen-1 blocks natively after READY: its result never arrives.
    const TrackingSample timedOut = backend.track(makeValidFrame(5000));
    resultTimeout = timedOut.status == TrackingStatus::Lost &&
                    countOccurrences(stderrCapture.str(), kResultTimeoutLine) ==
                        1;
    // The following entry performs the single #589 replacement. The frame
    // carries no image, so no exchange is attempted with gen-2: gen-2 stays
    // in its native block, owned by this process.
    backend.track(makeInvalidFrame(5001));
    diagnostics = stderrCapture.str();
  }
  const bool cleanupConfirmed =
      diagnostics.find(kRecoveryGen1CleanupConfirmedReleaseLine) !=
      std::string::npos;
  const bool recovered =
      diagnostics.find(kRecoverySucceededLine) != std::string::npos;
  parentLine(
      "replacement gen2 pid=" +
      std::to_string(backend.testOnlyWindowsChildProcessId()) + " in-job=" +
      e6qYesNo(backend.testOnlyChildInWindowsJob()) + " integrity=" +
      (backend.testOnlySessionLaunchIntegrity() ==
               HelperLaunchIntegrity::Verified
           ? "verified"
           : "other") +
      " budget=" + std::to_string(backend.testOnlyRemainingRecoveryBudget()) +
      " result-timeout=" + e6qYesNo(resultTimeout) +
      " recovery=" + (recovered ? "succeeded" : "other") +
      " gen1-cleanup=" + (cleanupConfirmed ? "confirmed-release" : "other"));
  // Hold every owned handle until terminated (bounded linger).
  Sleep(kE6qParentLingerMs);
  parentLine("failed stage=not-terminated");
  return 1;
}

// --- Harness ----------------------------------------------------------------

using E6qClock = std::chrono::steady_clock;

struct E6qParent {
  HANDLE process = nullptr;
  HANDLE thread = nullptr;
  HANDLE output = nullptr;
  HANDLE input = nullptr;
  std::string buffer;
};

void closeE6qParent(E6qParent& parent) {
  for (HANDLE* handle :
       {&parent.process, &parent.thread, &parent.output, &parent.input}) {
    if (*handle != nullptr) {
      CloseHandle(*handle);
      *handle = nullptr;
    }
  }
}

HANDLE createE6qHostJob() {
  HANDLE job = CreateJobObjectW(nullptr, nullptr);
  if (job == nullptr) return nullptr;
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
  limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
  if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits,
                               sizeof(limits))) {
    CloseHandle(job);
    return nullptr;
  }
  return job;
}

// The owned parent is created directly inside the harness job (JOB_LIST) with
// an exact HANDLE_LIST (its stdin read end and merged output write end).
bool launchE6qParent(HANDLE hostJob, const std::string& selfPath,
                     E6qParent& parent) {
  SECURITY_ATTRIBUTES inherit{sizeof(SECURITY_ATTRIBUTES), nullptr, TRUE};
  HANDLE outRead = nullptr;
  HANDLE outWrite = nullptr;
  HANDLE inRead = nullptr;
  HANDLE inWrite = nullptr;
  if (!CreatePipe(&outRead, &outWrite, &inherit, 0)) return false;
  if (!CreatePipe(&inRead, &inWrite, &inherit, 0)) {
    CloseHandle(outRead);
    CloseHandle(outWrite);
    return false;
  }
  SetHandleInformation(outRead, HANDLE_FLAG_INHERIT, 0);
  SetHandleInformation(inWrite, HANDLE_FLAG_INHERIT, 0);
  SIZE_T size = 0;
  InitializeProcThreadAttributeList(nullptr, 2, 0, &size);
  std::vector<char> storage(size);
  auto* attributes =
      reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(storage.data());
  HANDLE inherited[2] = {inRead, outWrite};
  HANDLE jobs[1] = {hostJob};
  bool ok =
      InitializeProcThreadAttributeList(attributes, 2, 0, &size) != FALSE &&
      UpdateProcThreadAttribute(attributes, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                                inherited, sizeof(inherited), nullptr,
                                nullptr) != FALSE &&
      UpdateProcThreadAttribute(attributes, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST,
                                jobs, sizeof(jobs), nullptr, nullptr) != FALSE;
  PROCESS_INFORMATION info{};
  if (ok) {
    STARTUPINFOEXA startup{};
    startup.StartupInfo.cb = sizeof(startup);
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    startup.StartupInfo.hStdInput = inRead;
    startup.StartupInfo.hStdOutput = outWrite;
    startup.StartupInfo.hStdError = outWrite;
    startup.lpAttributeList = attributes;
    std::string commandLine =
        "\"" + selfPath + "\" " + kE6qParentRoleArg;
    std::vector<char> buffer(commandLine.begin(), commandLine.end());
    buffer.push_back('\0');
    ok = CreateProcessA(nullptr, buffer.data(), nullptr, nullptr, TRUE,
                        EXTENDED_STARTUPINFO_PRESENT, nullptr, nullptr,
                        &startup.StartupInfo, &info) != FALSE;
    DeleteProcThreadAttributeList(attributes);
  }
  CloseHandle(inRead);
  CloseHandle(outWrite);
  if (!ok) {
    CloseHandle(outRead);
    CloseHandle(inWrite);
    return false;
  }
  parent.process = info.hProcess;
  parent.thread = info.hThread;
  parent.output = outRead;
  parent.input = inWrite;
  return true;
}

// Reads lines until one starting with "[parent] <prefix>" (bounded).
bool awaitE6qParentLine(E6qParent& parent, const std::string& prefix,
                        std::string& line) {
  const auto start = E6qClock::now();
  const std::string wanted = "[parent] " + prefix;
  for (;;) {
    std::size_t newline = parent.buffer.find('\n');
    while (newline != std::string::npos) {
      std::string next = parent.buffer.substr(0, newline);
      parent.buffer.erase(0, newline + 1);
      if (!next.empty() && next.back() == '\r') next.pop_back();
      if (next.rfind("[parent] failed", 0) == 0) {
        expect(false, "t-r2-01-5: parent " + next.substr(9));
        return false;
      }
      if (next.rfind(wanted, 0) == 0) {
        line = next.substr(9);
        return true;
      }
      newline = parent.buffer.find('\n');
    }
    DWORD available = 0;
    if (!PeekNamedPipe(parent.output, nullptr, 0, nullptr, &available,
                       nullptr)) {
      return false;
    }
    if (available > 0) {
      char chunk[1024];
      DWORD read = 0;
      const DWORD want = available < sizeof(chunk) ? available : sizeof(chunk);
      if (!ReadFile(parent.output, chunk, want, &read, nullptr) || read == 0) {
        return false;
      }
      parent.buffer.append(chunk, read);
      continue;
    }
    if (std::chrono::duration_cast<std::chrono::milliseconds>(
            E6qClock::now() - start)
            .count() > kE6qParentLineTimeoutMs) {
      return false;
    }
    Sleep(1);
  }
}

std::string e6qField(const std::string& line, const std::string& key) {
  const std::string token = " " + key + "=";
  const std::size_t at = line.find(token);
  if (at == std::string::npos) return {};
  const std::size_t begin = at + token.size();
  const std::size_t end = line.find(' ', begin);
  return line.substr(begin, end == std::string::npos ? std::string::npos
                                                     : end - begin);
}

// True only when a wait that started strictly before `deadline` returned
// WAIT_OBJECT_0 and completed no later than it (full steady_clock precision,
// the E0c-W acceptance rule).
bool e6qWaitUntil(HANDLE handle, E6qClock::time_point deadline) {
  for (;;) {
    const auto start = E6qClock::now();
    if (!(start < deadline)) return false;
    const auto remaining =
        std::chrono::ceil<std::chrono::milliseconds>(deadline - start);
    const DWORD result =
        WaitForSingleObject(handle, static_cast<DWORD>(remaining.count()));
    const auto completed = E6qClock::now();
    if (result == WAIT_OBJECT_0) return completed <= deadline;
    if (result != WAIT_TIMEOUT) return false;
  }
}

HANDLE openExactChild(unsigned long pid) {
  if (pid == 0) return nullptr;
  return OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE,
                     pid);
}

bool inHostJob(HANDLE process, HANDLE hostJob) {
  BOOL member = FALSE;
  return process != nullptr && IsProcessInJob(process, hostJob, &member) &&
         member == TRUE;
}

long long hostJobActiveProcesses(HANDLE job) {
  JOBOBJECT_BASIC_ACCOUNTING_INFORMATION accounting{};
  if (!QueryInformationJobObject(job, JobObjectBasicAccountingInformation,
                                 &accounting, sizeof(accounting), nullptr)) {
    return -1;
  }
  return static_cast<long long>(accounting.ActiveProcesses);
}

int caseE6qReplacementBlock(const std::string& selfPath) {
  const char* name = "t-r2-01-5";
  HANDLE hostJob = createE6qHostJob();
  expect(hostJob != nullptr, "t-r2-01-5: the harness job is created");
  if (hostJob == nullptr) return e6qReport(name, "integrated-harness", "");
  E6qParent parent;
  const bool launched = launchE6qParent(hostJob, selfPath, parent);
  expect(launched, "t-r2-01-5: the owned parent starts");
  std::string line;
  HANDLE gen1 = nullptr;
  HANDLE gen2 = nullptr;
  unsigned long gen1Pid = 0;
  unsigned long gen2Pid = 0;
  bool reachedReplacement = false;
  if (launched && awaitE6qParentLine(parent, "gen1 ", line)) {
    gen1Pid = std::strtoul(e6qField(line, "pid").c_str(), nullptr, 10);
    gen1 = openExactChild(gen1Pid);
    expect(gen1 != nullptr && inHostJob(gen1, hostJob),
           "t-r2-01-5: the harness holds gen-1's exact process handle");
    expect(e6qField(line, "in-job") == "yes" &&
               e6qField(line, "integrity") == "verified",
           "t-r2-01-5: gen-1 is contained and verified");
    DWORD written = 0;
    WriteFile(parent.input, "go\n", 3, &written, nullptr);
    if (awaitE6qParentLine(parent, "replacement ", line)) {
      gen2Pid = std::strtoul(e6qField(line, "pid").c_str(), nullptr, 10);
      // The parent still holds gen-2's handle, so its pid cannot have been
      // reused; harness-job membership re-confirms the identity.
      gen2 = openExactChild(gen2Pid);
      reachedReplacement = gen2 != nullptr && gen2Pid != gen1Pid &&
                           e6qField(line, "budget") == "0" &&
                           e6qField(line, "recovery") == "succeeded";
      expect(reachedReplacement,
             "t-r2-01-5: the replacement generation was reached (a new gen-2 "
             "child; the single recovery spent and succeeded)");
      expect(e6qField(line, "result-timeout") == "yes" &&
                 e6qField(line, "gen1-cleanup") == "confirmed-release",
             "t-r2-01-5: gen-1 reached ResultTimeout and its release was "
             "confirmed before the replacement");
      expect(e6qField(line, "in-job") == "yes" &&
                 e6qField(line, "integrity") == "verified",
             "t-r2-01-5: gen-2 has exact holder-Job membership "
             "(IsProcessInJob, verified before READY)");
      expect(inHostJob(gen2, hostJob),
             "t-r2-01-5: the harness holds gen-2's exact process handle");
    }
  }
  expect(reachedReplacement || gen2 != nullptr,
         "t-r2-01-5: the parent reports its blocking replacement generation");
  bool gen2Gone = false;
  bool gen1Gone = false;
  bool parentGone = false;
  long long msToGen2 = -1;
  if (gen2 != nullptr) {
    expect(WaitForSingleObject(gen2, 200) == WAIT_TIMEOUT,
           "t-r2-01-5: gen-2 is blocking (alive) before the parent "
           "termination");
    const bool gen1AlreadyGone =
        gen1 != nullptr && WaitForSingleObject(gen1, 0) == WAIT_OBJECT_0;
    // One absolute deadline from immediately before the termination request.
    const auto requestedAt = E6qClock::now();
    const auto deadline =
        requestedAt + std::chrono::milliseconds(kE6qContainmentDeadlineMs);
    TerminateProcess(parent.process, 9);
    parentGone = e6qWaitUntil(parent.process, deadline);
    gen2Gone = parentGone && e6qWaitUntil(gen2, deadline);
    if (gen2Gone) {
      msToGen2 = std::chrono::duration_cast<std::chrono::milliseconds>(
                     E6qClock::now() - requestedAt)
                     .count();
    }
    gen1Gone = gen1 != nullptr && e6qWaitUntil(gen1, deadline);
    expect(parentGone,
           "t-r2-01-5: the parent's termination is confirmed within the "
           "deadline");
    expect(gen2Gone,
           "t-r2-01-5: the replacement generation exits within 2000 ms after "
           "the parent termination request (exact handle)");
    expect(gen1Gone,
           "t-r2-01-5: gen-1 is confirmed gone within the same deadline "
           "(exact handle)");
    std::cout << kE6qPrefix << "t-r2-01-5 gen1-gone-before-kill="
              << e6qYesNo(gen1AlreadyGone) << "\n";
  }
  // Fixture cleanup, verified separately (never part of the verdict above).
  TerminateJobObject(hostJob, 1);
  bool cleaned = false;
  const auto cleanupStart = E6qClock::now();
  while (std::chrono::duration_cast<std::chrono::milliseconds>(
             E6qClock::now() - cleanupStart)
             .count() < kE6qCleanupConfirmMs) {
    if (hostJobActiveProcesses(hostJob) == 0) {
      cleaned = true;
      break;
    }
    Sleep(2);
  }
  expect(cleaned, "t-r2-01-5 cleanup: every owned fixture is confirmed gone");
  for (HANDLE handle : {gen1, gen2}) {
    if (handle != nullptr) CloseHandle(handle);
  }
  closeE6qParent(parent);
  CloseHandle(hostJob);
  return e6qReport(
      name, "integrated-harness",
      std::string("replacement-reached=") + e6qYesNo(reachedReplacement) +
          " parent-confirmed=" + e6qYesNo(parentGone) +
          " gen2-exited=" + e6qYesNo(gen2Gone) +
          " gen1-gone=" + e6qYesNo(gen1Gone) +
          " ms-to-gen2=" + std::to_string(msToGen2) +
          " deadline-ms=" + std::to_string(kE6qContainmentDeadlineMs) +
          " cleanup=" + (cleaned ? "confirmed" : "FAILED"));
}

// ---------------------------------------------------------------------------
// T-R2-01-7: JobListFailure on the replacement generation.

int caseE6qJobListFailure(const std::string& selfPath) {
  const char* name = "t-r2-01-7";
  const std::optional<HelperSessionConfig> config =
      containedChildConfig(selfPath);
  expect(config.has_value(), "t-r2-01-7: the Face configuration is authorized");
  if (!config) return e6qReport(name, "integrated", "");
  const HelperLaunchContainment policy = config->launchContainment;
  MediaPipeFaceLandmarkerHelperTrackingBackend backend(*config);
  expect(backend.start(), "t-r2-01-7: initial Face starts contained");
  {
    StreamCapture stderrCapture(std::cerr);
    expect(backend.track(makeValidFrame(1000)).status ==
               TrackingStatus::Tracking,
           "t-r2-01-7: gen-1 healthy");
    expect(backend.track(makeValidFrame(kSlowFrameTs)).status ==
               TrackingStatus::Lost,
           "t-r2-01-7: gen-1 reaches ResultTimeout");
  }
  volatile long phase[2] = {0, 0};
  test_seam::setWindowsLaunchPhaseObserver(phase);
  const test_seam::WindowsJobCounters before =
      test_seam::windowsJobCountersForTest();
  test_seam::setNextWindowsAttributeListFault(
      test_seam::WindowsAttributeListFault::JobListFailure, CleanupLane::Face);
  std::string diagnostics;
  TrackingSample replacementFrame{};
  {
    StreamCapture stderrCapture(std::cerr);
    replacementFrame = backend.track(makeValidFrame(1001));
    diagnostics = stderrCapture.str();
  }
  const test_seam::WindowsJobCounters after =
      test_seam::windowsJobCountersForTest();
  const long createAttempts = phase[1];
  expect(after.attributeListFailures - before.attributeListFailures == 1,
         "t-r2-01-7: the JobListFailure is consumed by the replacement launch");
  expect(createAttempts == 0 &&
             after.containedLaunches == before.containedLaunches &&
             after.createProcessFailures == before.createProcessFailures &&
             after.membershipVerified == before.membershipVerified,
         "t-r2-01-7: no CreateProcess for the rejected replacement");
  expect(after.launches - before.launches == 1 &&
             after.containedCreateWithoutJobList ==
                 before.containedCreateWithoutJobList,
         "t-r2-01-7: no uncontained fallback (one rejected attempt, no "
         "launch without JOB_LIST)");
  expect(diagnostics ==
             std::string(kRecoveryGen1CleanupConfirmedReleaseLine) +
                 kRecoveryFailedLaunchFailureLine,
         "t-r2-01-7: the existing recovery-failed diagnostic");
  expect(replacementFrame.status == TrackingStatus::Lost,
         "t-r2-01-7: Face transitions to Lost");
  expect(backend.testOnlyRemainingRecoveryBudget() == 0 &&
             backend.testOnlySessionLaunchIntegrity() ==
                 HelperLaunchIntegrity::FailedBeforeChild,
         "t-r2-01-7: the recovery budget is spent and the replacement failed "
         "before any child");
  std::string laterDiagnostics;
  {
    StreamCapture stderrCapture(std::cerr);
    for (int i = 0; i < 3; ++i) {
      expect(backend.track(makeValidFrame(1002 + i)).status ==
                 TrackingStatus::Lost,
             "t-r2-01-7: Face stays Lost");
    }
    laterDiagnostics = stderrCapture.str();
  }
  const test_seam::WindowsJobCounters later =
      test_seam::windowsJobCountersForTest();
  test_seam::setWindowsLaunchPhaseObserver(nullptr);
  expect(later.launches == after.launches && phase[1] == 0 &&
             laterDiagnostics.find(kRecoveryOutcomePrefix) == std::string::npos,
         "t-r2-01-7: the recovery budget was spent exactly once (no second "
         "attempt)");
  expect(backend.testOnlyRetainedContainment() == policy,
         "t-r2-01-7: the retained policy is unchanged (no downgrade)");
  expect(loadProcessIntegrity() == ProcessIntegrity::Intact &&
             containedExitEligible(),
         "t-r2-01-7: a launch rejected before any child is not a compromise");
  backend.stop();
  return e6qReport(name, "integrated",
                   "create-attempts=" + std::to_string(createAttempts) +
                       " attribute-failures=" +
                       std::to_string(after.attributeListFailures -
                                      before.attributeListFailures) +
                       " budget=" +
                       std::to_string(backend.testOnlyRemainingRecoveryBudget()));
}

// ---------------------------------------------------------------------------
// Phase D-R2 tests 53 and 54 through the actual replacement path inside the
// coordinator.

struct E6qEvent {
  mr_seam::Point point;
  long long frame;
};

struct E6qControl {
  std::vector<E6qEvent> events;
  PoseLaneWorker* worker = nullptr;
  bool requireOrdinaryFirst = false;
  bool armed = false;
  LaneTerminalOutcome laneAtArm = LaneTerminalOutcome::None;
  LaneTerminalOutcome laneAtC0 = LaneTerminalOutcome::None;
  // State observed when the affected frame's Face exchange returned.
  bool affectedObserved = false;
  bool compromisedAtAffected = false;
  std::size_t compromisedChildrenAtAffected = 0;
  std::size_t releasedChildrenAtAffected = 0;
  std::size_t registryPendingAtAffected = 0;
  long long transferredAtAffected = 0;
  // Ownership hold.
  long long holdSlices = 0;
  bool released = false;
  bool eeBeforeRelease = false;
  std::uint64_t refusalsBeforeRelease = 0;
};
E6qControl gE6q;
test_seam::WindowsJobCounters gE6qJobBefore{};

std::size_t facePendingChildren() {
  const HelperProcessCleanupRegistry::Snapshot snapshot =
      HelperProcessCleanupRegistry::instance().snapshotForTest();
  return snapshot.lanes[static_cast<std::size_t>(CleanupLane::Face)]
      .pendingChildren;
}

void e6qOnPoint(mr_seam::Point point, const mr_seam::Context& context, void*) {
  if (point != mr_seam::Point::HoldSlice) {
    gE6q.events.push_back({point, context.frameIndex});
  }
  if (point == mr_seam::Point::FaceTrackReturned &&
      context.frameIndex == kE6qSlowFrame && !gE6q.armed) {
    // gen-1 has reached ResultTimeout in this frame. Before the following
    // entry (the replacement), optionally wait for the ordinary Pose latch,
    // then hold the registry's Face-lane polling and arm the replacement's
    // unverified membership with an unconfirmed release.
    if (gE6q.requireOrdinaryFirst) {
      const auto deadline =
          std::chrono::steady_clock::now() + std::chrono::milliseconds(20000);
      while (gE6q.worker != nullptr &&
             gE6q.worker->terminalOutcomeMirror() !=
                 LaneTerminalOutcome::OrdinaryFailure &&
             std::chrono::steady_clock::now() < deadline) {
        std::this_thread::sleep_for(std::chrono::milliseconds(2));
      }
    }
    gE6q.laneAtArm = gE6q.worker != nullptr
                         ? gE6q.worker->terminalOutcomeMirror()
                         : LaneTerminalOutcome::None;
    HelperProcessCleanupRegistry::instance().holdCleanupForTest(
        CleanupLane::Face, true);
    armReplacementUnverified();
    gE6qJobBefore = test_seam::windowsJobCountersForTest();
    gE6q.armed = true;
  }
  if (point == mr_seam::Point::FaceTrackReturned &&
      context.frameIndex == kE6qAffectedFrame) {
    const integrity_seam::IntegritySnapshot s = integrity_seam::snapshot();
    gE6q.affectedObserved = true;
    gE6q.compromisedAtAffected =
        loadProcessIntegrity() == ProcessIntegrity::Compromised;
    gE6q.compromisedChildrenAtAffected = s.compromisedChildren;
    gE6q.releasedChildrenAtAffected = s.releasedChildren;
    gE6q.registryPendingAtAffected = facePendingChildren();
    gE6q.transferredAtAffected =
        test_seam::windowsJobCountersForTest().verificationFailuresTransferred -
        gE6qJobBefore.verificationFailuresTransferred;
  }
  if (point == mr_seam::Point::C0Done && gE6q.worker != nullptr) {
    gE6q.laneAtC0 = gE6q.worker->terminalOutcomeMirror();
  }
  if (point == mr_seam::Point::HoldSlice) {
    ++gE6q.holdSlices;
    if (!gE6q.released) {
      if (containedExitEligible()) gE6q.eeBeforeRelease = true;
      if (gE6q.holdSlices == kE6qReleaseAtSlice) {
        // Controlled delayed release: the existing registry pump confirms
        // the exact child on its next poll.
        gE6q.refusalsBeforeRelease =
            integrity_seam::snapshot().admissionRefusals;
        gE6q.released = true;
        HelperProcessCleanupRegistry::instance().holdCleanupForTest(
            CleanupLane::Face, false);
      }
    }
    if (gE6q.holdSlices >= kE6qHoldBound) {
      expect(false, "test-53/54: the hold ended after the controlled release");
      std::clog.flush();
      std::_Exit(1);
    }
  }
}

void e6qOnWorkerCreated(PoseLaneWorker& worker, void*) {
  gE6q.worker = &worker;
}

class E6qCapture final : public CoordinatorCaptureSource {
 public:
  bool start() override {
    ++starts;
    return true;
  }
  bool next(CoordinatorFrame& out) override {
    const long long index = produced++;
    const long long ts = index == kE6qSlowFrame ? kSlowFrameTs : 3000 + index;
    out.preprocessed = makeValidFrame(ts);
    out.preprocessed.cameraFrame.sequenceNumber = static_cast<int>(index);
    out.frame = out.preprocessed.capturedFrame;
    return true;
  }
  void stop() override { ++stops; }
  int starts = 0;
  int stops = 0;
  long long produced = 0;
};

std::size_t e6qIndexOf(mr_seam::Point point, long long frame = -2) {
  for (std::size_t i = 0; i < gE6q.events.size(); ++i) {
    if (gE6q.events[i].point == point &&
        (frame == -2 || gE6q.events[i].frame == frame)) {
      return i;
    }
  }
  return static_cast<std::size_t>(-1);
}

bool e6qReached(mr_seam::Point point, long long frame = -2) {
  return e6qIndexOf(point, frame) != static_cast<std::size_t>(-1);
}

std::vector<std::string> e6qLines(const std::string& text) {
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
  expect(current.empty(), "test-53/54: no partial trailing MotionFrame line");
  return lines;
}

int caseE6qCoordinatorReplacement(const std::string& selfPath, bool test54) {
  const char* name = test54 ? "test-54" : "test-53";
  const std::string label = name;
  const std::optional<HelperSessionConfig> config =
      containedChildConfig(selfPath);
  const std::optional<ContainmentDecision> decision =
      lvk::tracker::establishedContainmentDecision();
  expect(config.has_value() && decision.has_value() &&
             decision->kind() == ContainmentDecisionKind::Contained,
         label + ": Contained decision and authorized Face configuration");
  if (!config || !decision) return e6qReport(name, "integrated", "");
  const HelperLaunchContainment policy = config->launchContainment;
  MediaPipeFaceLandmarkerHelperTrackingBackend face(*config);
  E6qCapture capture;
  gE6q.requireOrdinaryFirst = test54;
  std::ostringstream out;
  std::ostringstream err;
  MultiRegionCoordinatorInputs inputs;
  inputs.decision = &*decision;
  inputs.capture = &capture;
  inputs.face = &face;
  inputs.faceBackendLabel = "mediapipe-face-landmarker";
  inputs.cameraSourceLabel = "synthetic";
  const std::optional<HelperSessionConfig> pose = e6qPoseRoute(
      e6qSelfPath(), test54 ? kE6qPoseExitBeforeReady : kE6qPoseNormal);
  expect(pose.has_value(), label + ": the Pose route is authorized input");
  if (pose) inputs.poseRouteConfig = *pose;
  inputs.out = &out;
  inputs.err = &err;
  MultiRegionCoordinatorOptions options;
  options.frameCount = 40;
  mr_seam::install(&e6qOnPoint, nullptr, nullptr, nullptr, &e6qOnWorkerCreated);
  int status = -1;
  bool escaped = false;
  {
    StreamCapture stderrCapture(std::cerr);
    try {
      status = runMultiRegionCoordinator(inputs, options);
    } catch (...) {
      escaped = true;
    }
  }
  const std::vector<std::string> lines = e6qLines(out.str());
  const integrity_seam::IntegritySnapshot s = integrity_seam::snapshot();
  const mr_seam::Counters c = mr_seam::counters();
  const test_seam::WindowsJobCounters job =
      test_seam::windowsJobCountersForTest();

  expect(!escaped, label + ": no exception escapes the coordinator");
  expect(status == 1, label + ": exit status 1");
  if (test54) {
    expect(gE6q.laneAtArm == LaneTerminalOutcome::OrdinaryFailure &&
               gE6q.laneAtC0 == LaneTerminalOutcome::OrdinaryFailure,
           label + ": an ordinary Pose terminal latch existed before the "
                   "replacement and is never rewritten");
  } else {
    expect(gE6q.laneAtArm == LaneTerminalOutcome::None &&
               gE6q.laneAtC0 == LaneTerminalOutcome::None,
           label + ": no Pose terminal latch before or after the replacement");
  }
  expect(face.testOnlyRemainingRecoveryBudget() == 0 &&
             face.testOnlyRetainedContainment() == policy &&
             face.testOnlySessionLaunchIntegrity() ==
                 HelperLaunchIntegrity::UnverifiedUnresolved,
         label + ": the actual #589 replacement (one attempt, decided "
                 "policy) is classified UnverifiedUnresolved");
  expect(job.membershipNotInJob - gE6qJobBefore.membershipNotInJob == 1 &&
             job.verificationFailuresTransferred -
                     gE6qJobBefore.verificationFailuresTransferred ==
                 1,
         label + ": the replacement's not-in-job child was transferred to "
                 "the registry (release unconfirmed)");
  expect(gE6q.affectedObserved && gE6q.compromisedAtAffected &&
             gE6q.compromisedChildrenAtAffected == 1 &&
             gE6q.releasedChildrenAtAffected == 0 &&
             gE6q.registryPendingAtAffected == 1 &&
             gE6q.transferredAtAffected == 1,
         label + ": P and the exact witness are stored, the transferred "
                 "child is owned by the registry, and unreleased when the "
                 "replacement call returns");
  expect(e6qReached(mr_seam::Point::WriteBeforeP1, kE6qAffectedFrame) &&
             !e6qReached(mr_seam::Point::WriteAfterP1, kE6qAffectedFrame) &&
             c.framesSuppressedP1 == 1,
         label + ": the affected frame N is suppressed at P1");
  bool linesOk = static_cast<long long>(lines.size()) == kE6qAffectedFrame &&
                 c.framesAdmitted == kE6qAffectedFrame;
  for (const std::string& line : lines) {
    linesOk = linesOk && !line.empty() && line.front() == '{' &&
              line.back() == '}' &&
              line.find("\"schemaVersion\":1") != std::string::npos &&
              line.find("upperBody") == std::string::npos;
  }
  expect(linesOk, label + ": the previous public MotionFrame v1 lines are "
                          "complete and nothing follows them");
  const std::size_t c0 = e6qIndexOf(mr_seam::Point::C0Done);
  const std::size_t c1 = e6qIndexOf(mr_seam::Point::C1);
  const std::size_t cam = e6qIndexOf(mr_seam::Point::CameraStopReturned);
  const std::size_t c2 = e6qIndexOf(mr_seam::Point::C2);
  const std::size_t faceStop = e6qIndexOf(mr_seam::Point::FaceStopReturned);
  const std::size_t c3 = e6qIndexOf(mr_seam::Point::C3);
  const std::size_t joined = e6qIndexOf(mr_seam::Point::C3Joined);
  const std::size_t holdEnter = e6qIndexOf(mr_seam::Point::HoldEnter);
  const std::size_t holdExit = e6qIndexOf(mr_seam::Point::HoldExit);
  const std::size_t ret = e6qIndexOf(mr_seam::Point::NormalReturn);
  const std::size_t none = static_cast<std::size_t>(-1);
  expect(c0 != none && c0 < c1 && c1 < cam && cam < c2 && c2 < faceStop &&
             faceStop < c3 && c3 < joined,
         label + ": the existing C0-C3 shutdown order (Pose stopped and its "
                 "thread confirmed)");
  expect(holdEnter != none && joined < holdEnter && holdEnter < holdExit &&
             holdExit < ret && !e6qReached(mr_seam::Point::FastExit),
         label + ": the ownership hold is entered after C3 and the exit "
                 "returns normally after it");
  expect(gE6q.released && !gE6q.eeBeforeRelease &&
             gE6q.holdSlices >= kE6qReleaseAtSlice &&
             gE6q.refusalsBeforeRelease >=
                 static_cast<std::uint64_t>(kE6qReleaseAtSlice),
         label + ": exit admission is denied while the release remains "
                 "unconfirmed");
  expect(s.compromisedChildren == 1 && s.releasedChildren == 1 &&
             s.exitAdmitted && facePendingChildren() == 0,
         label + ": exact release confirmation of the one compromised child "
                 "precedes the admitted exit");
  expect(capture.starts == 1 && capture.stops == 1,
         label + ": one camera start and stop");
  return e6qReport(
      name, "integrated",
      "status=" + std::to_string(status) +
          " lines=" + std::to_string(lines.size()) +
          " suppressedP1=" + std::to_string(c.framesSuppressedP1) +
          " hold-slices=" + std::to_string(gE6q.holdSlices) +
          " release-at-slice=" + std::to_string(kE6qReleaseAtSlice) +
          " compromised=" + std::to_string(s.compromisedChildren) +
          " released=" + std::to_string(s.releasedChildren));
}

// ---------------------------------------------------------------------------
// E6-QW-A-R2 (F02): MotionFrame v1 golden. Face-only and multi-region
// executions of the same Face route under controlled identical inputs must
// publish byte-identical public MotionFrame v1 output.
//
//   --windows-e6q-golden            every golden case, each in its own process
//   --windows-e6q golden-<case>     one golden case in this process
//
// Each case runs two arms as separate processes of this executable (the
// decision latch is process-wide and must precede any helper launch):
//   face-only     the main.cpp frame-helper Face loop: backend start, camera
//                 start, per frame nextFrame -> CapturedFramePreparer.prepare
//                 -> track -> writeMotionFrameJson(std::cout) -> flush, then
//                 camera stop and backend stop. Uncontained (policy None), as
//                 the Face-only route launches.
//   multi-region  runMultiRegionCoordinator() under a Contained decision with
//                 the same Face backend class and configuration (authorized
//                 by the decision), the production capture owner
//                 (createPreparedCoordinatorCapture), the real E5 Pose worker
//                 and route, and std::cout as its output.
// Both arms read the same deterministic GoldenCamera (pixels, timestamps,
// frame sequence, nominal rate, and pacing) and answer through the same
// self-exec Face child, whose results depend only on the frame. The driver
// compares the arms' raw stdout bytes. Assertion IDs (stderr):
//   G-RUN      both arms completed normally with status 0
//   G-COUNT    equal frame count, one line per captured frame
//   G-ORDER    capture order: the controlled timestamps, strictly increasing
//   G-COMPLETE every line is one complete JSON object
//   G-V1       public MotionFrame v1 only (no v2 emission)
//   G-PRIVATE  no upper-body, Pose, helper, or integrity data
//   G-FACE     the controlled Face samples vary (tracking and lost frames)
//   G-POSE     the case's Pose condition held (available, ordinary failure,
//              or differing observations)
//   G-BYTES    multi-region stdout equals Face-only stdout byte for byte
// Containment compromise is outside golden equivalence (LP-INT suppression
// keeps its own tests: test-53/54 and the coordinator smoke).
// ---------------------------------------------------------------------------
constexpr const char* kWindowsE6qGoldenArg = "--windows-e6q-golden";
constexpr const char* kGoldenArmArg = "--windows-e6q-golden-arm";
constexpr int kGoldenFrames = 30;
constexpr int kGoldenFramePeriodMs = 50;
constexpr int kGoldenResultTimeoutMs = 5000;
constexpr int kGoldenStopTimeoutMs = 2000;
constexpr int kGoldenPoseReadyMs = 20000;
constexpr DWORD kGoldenArmTimeoutMs = 180000;

using lvk::tracker::CameraSource;
using lvk::tracker::CameraSourceDiagnostics;
using lvk::tracker::LaneStatus;
using lvk::tracker::PoseLaneTestContext;
using lvk::tracker::PoseLaneTestPoint;
using lvk::tracker::UpperBodyRegionCounters;

void goldenExpect(bool condition, const char* id, const std::string& what) {
  expect(condition, std::string("[golden:") + id + "] " + what);
}

HelperSessionConfig goldenFaceConfig(const std::string& selfPath) {
  HelperSessionConfig config = baseChildConfig(selfPath);
  config.resultTimeoutMs = kGoldenResultTimeoutMs;
  config.stopTimeoutMs = kGoldenStopTimeoutMs;
  return config;
}

PoseLaneWorker* gGoldenWorker = nullptr;
std::mutex gGoldenPoseMutex;
std::vector<std::string> gGoldenPoseObservations;
long long gGoldenPoseFailedExchanges = 0;
LaneTerminalOutcome gGoldenPoseTerminal = LaneTerminalOutcome::None;
bool gGoldenJoined = false;

// The controlled camera: deterministic BGR24 pixels, timestamps, sequence,
// nominal rate, and pacing; identical in both arms. Never a device.
class GoldenCamera final : public CameraSource {
 public:
  bool start() override {
    if (awaitPoseAvailable) {
      // Fixture precondition (bounded): the Pose lane is Available before
      // the first frame, so the case's Pose condition is established.
      const auto deadline = std::chrono::steady_clock::now() +
                            std::chrono::milliseconds(kGoldenPoseReadyMs);
      while (!(gGoldenWorker != nullptr &&
               gGoldenWorker->statusMirror() == LaneStatus::Available) &&
             std::chrono::steady_clock::now() < deadline) {
        std::this_thread::sleep_for(std::chrono::milliseconds(2));
      }
      poseReady = gGoldenWorker != nullptr &&
                  gGoldenWorker->statusMirror() == LaneStatus::Available;
    }
    running_ = true;
    return true;
  }
  void stop() override { running_ = false; }
  bool nextFrame(CameraFrame& frame) override {
    if (!running_) return false;
    if (produced_ > 0) {
      std::this_thread::sleep_for(
          std::chrono::milliseconds(kGoldenFramePeriodMs));
    }
    const int index = produced_++;
    cv::Mat image(6, 8, CV_8UC3);
    for (int y = 0; y < image.rows; ++y) {
      for (int x = 0; x < image.cols; ++x) {
        image.at<cv::Vec3b>(y, x) =
            cv::Vec3b(static_cast<unsigned char>((x * 29 + index * 7) & 0xFF),
                      static_cast<unsigned char>((y * 53 + index * 11) & 0xFF),
                      static_cast<unsigned char>((x * y + index * 3) & 0xFF));
      }
    }
    frame = CameraFrame{index, kGoldenTsBase + index * kGoldenTsStep,
                        image.cols, image.rows, 60.0, image};
    return true;
  }
  CameraSourceDiagnostics diagnostics() const override {
    return CameraSourceDiagnostics{};
  }

  bool awaitPoseAvailable = false;
  bool poseReady = false;

 private:
  bool running_ = false;
  int produced_ = 0;
};

// Arm 1: the Face-only output path of main.cpp (frame-helper route).
int runGoldenFaceOnlyArm(const std::string& selfPath) {
  MediaPipeFaceLandmarkerHelperTrackingBackend face(goldenFaceConfig(selfPath));
  GoldenCamera camera;
  CapturedFramePreparer preparer;
  if (!face.start()) {
    std::clog << "[golden-arm] arm=face-only status=1 reason=face-start\n";
    return 1;
  }
  if (!camera.start()) {
    face.stop();
    std::clog << "[golden-arm] arm=face-only status=1 reason=camera-start\n";
    return 1;
  }
  int written = 0;
  for (long long frameIndex = 0; frameIndex < kGoldenFrames; ++frameIndex) {
    CameraFrame cameraFrame{};
    if (!camera.nextFrame(cameraFrame)) {
      camera.stop();
      face.stop();
      std::clog << "[golden-arm] arm=face-only status=1 reason=capture\n";
      return 1;
    }
    const auto captureStoppedAt = std::chrono::steady_clock::now();
    const PreprocessedFrame prepared =
        preparer.prepare(cameraFrame, captureStoppedAt);
    const TrackingSample sample = face.track(prepared);
    lvk::tracker::writeMotionFrameJson(std::cout, sample);
    std::cout.flush();
    ++written;
  }
  camera.stop();
  face.stop();
  std::clog << "[golden-arm] arm=face-only status=0 frames=" << written
            << "\n";
  return 0;
}

void goldenOnPoint(mr_seam::Point point, const mr_seam::Context&, void*) {
  if (point == mr_seam::Point::C3Joined && gGoldenWorker != nullptr) {
    gGoldenJoined = true;
    gGoldenPoseTerminal = gGoldenWorker->terminalOutcomeMirror();
  }
}

void goldenOnWorkerCreated(PoseLaneWorker& worker, void*) {
  gGoldenWorker = &worker;
  // Records each Pose exchange the worker completes (worker thread).
  worker.testOnlyInstallHook(
      [](PoseLaneTestPoint point, const PoseLaneTestContext& context) {
        if (point != PoseLaneTestPoint::AfterExchange ||
            context.outcome == nullptr) {
          return;
        }
        std::lock_guard<std::mutex> lock(gGoldenPoseMutex);
        if (!context.outcome->ok) {
          ++gGoldenPoseFailedExchanges;
          return;
        }
        std::ostringstream observed;
        observed << std::fixed << std::setprecision(6);
        for (const auto& part : context.outcome->result.parts) {
          if (part) {
            observed << part->x << "," << part->y << "," << part->z << ";";
          } else {
            observed << "-;";
          }
        }
        gGoldenPoseObservations.push_back(observed.str());
      });
}

const char* goldenTerminalName(LaneTerminalOutcome outcome) {
  switch (outcome) {
    case LaneTerminalOutcome::None: return "none";
    case LaneTerminalOutcome::OrdinaryFailure: return "ordinary";
    case LaneTerminalOutcome::ContainmentIntegrityFailure: return "integrity";
  }
  return "unknown";
}

// Arm 2: the multi-region coordinator with the same Face route.
int runGoldenMultiRegionArm(const std::string& selfPath,
                            const std::string& pose) {
  const char* script = pose == "available"          ? kE6qPoseNormal
                       : pose == "varying"          ? kE6qPoseVarying
                       : pose == "ordinary-failure" ? kE6qPoseExitBeforeReady
                                                    : nullptr;
  if (script == nullptr) return 2;
  // The Contained decision is established before any helper launch.
  static_cast<void>(containedChildConfig(selfPath));
  const std::optional<ContainmentDecision> decision =
      lvk::tracker::establishedContainmentDecision();
  if (!decision || decision->kind() != ContainmentDecisionKind::Contained) {
    std::clog << "[golden-arm] arm=multi-region status=1 reason=decision\n";
    return 1;
  }
  const std::optional<HelperSessionConfig> faceConfig =
      decision->authorizeLaunch(goldenFaceConfig(selfPath));
  const std::optional<HelperSessionConfig> poseConfig =
      e6qPoseRoute(e6qSelfPath(), script);
  if (!faceConfig || !poseConfig) {
    std::clog << "[golden-arm] arm=multi-region status=1 reason=route\n";
    return 1;
  }
  MediaPipeFaceLandmarkerHelperTrackingBackend face(*faceConfig);
  GoldenCamera camera;
  camera.awaitPoseAvailable = pose != "ordinary-failure";
  const std::unique_ptr<CoordinatorCaptureSource> capture =
      lvk::tracker::createPreparedCoordinatorCapture(camera);
  MultiRegionCoordinatorInputs inputs;
  inputs.decision = &*decision;
  inputs.capture = capture.get();
  inputs.face = &face;
  inputs.faceBackendLabel = "mediapipe-face-landmarker";
  inputs.cameraSourceLabel = "golden";
  inputs.poseRouteConfig = *poseConfig;
  inputs.out = &std::cout;
  inputs.err = &std::cerr;
  MultiRegionCoordinatorOptions options;
  options.frameCount = kGoldenFrames;
  mr_seam::install(&goldenOnPoint, nullptr, nullptr, nullptr,
                   &goldenOnWorkerCreated);
  const int status = runMultiRegionCoordinator(inputs, options);
  std::cout.flush();
  std::size_t results = 0;
  std::size_t distinct = 0;
  long long failed = 0;
  {
    std::lock_guard<std::mutex> lock(gGoldenPoseMutex);
    results = gGoldenPoseObservations.size();
    std::vector<std::string> unique = gGoldenPoseObservations;
    std::sort(unique.begin(), unique.end());
    distinct = static_cast<std::size_t>(
        std::unique(unique.begin(), unique.end()) - unique.begin());
    failed = gGoldenPoseFailedExchanges;
  }
  std::clog << "[golden-arm] arm=multi-region status=" << status
            << " pose=" << pose << " pose-ready=" << e6qYesNo(camera.poseReady)
            << " pose-joined=" << e6qYesNo(gGoldenJoined)
            << " pose-results=" << results << " pose-distinct=" << distinct
            << " pose-failed=" << failed
            << " pose-terminal=" << goldenTerminalName(gGoldenPoseTerminal)
            << " integrity="
            << (loadProcessIntegrity() == ProcessIntegrity::Compromised
                    ? "compromised"
                    : "intact")
            << "\n";
  return status;
}

int runGoldenArm(int argc, char** argv) {
  const std::string self = e6qSelfPath();
  if (argc == 3 && std::string(argv[2]) == "face-only") {
    return runGoldenFaceOnlyArm(self);
  }
  if (argc == 4 && std::string(argv[2]) == "multi-region") {
    return runGoldenMultiRegionArm(self, argv[3]);
  }
  return 2;
}

// Runs one arm as a child process; returns its raw stdout and stderr bytes.
struct GoldenArmRun {
  bool completed = false;
  DWORD exitCode = 1;
  std::string out;
  std::string err;
};

void goldenDrain(HANDLE pipe, std::string* sink) {
  char chunk[4096];
  DWORD read = 0;
  while (ReadFile(pipe, chunk, sizeof(chunk), &read, nullptr) && read > 0) {
    sink->append(chunk, read);
  }
}

GoldenArmRun runGoldenArmProcess(const std::string& selfPath,
                                 const std::string& arguments) {
  GoldenArmRun run;
  SECURITY_ATTRIBUTES inherit{sizeof(SECURITY_ATTRIBUTES), nullptr, TRUE};
  HANDLE outRead = nullptr;
  HANDLE outWrite = nullptr;
  HANDLE errRead = nullptr;
  HANDLE errWrite = nullptr;
  if (!CreatePipe(&outRead, &outWrite, &inherit, 1 << 20)) return run;
  if (!CreatePipe(&errRead, &errWrite, &inherit, 1 << 20)) {
    CloseHandle(outRead);
    CloseHandle(outWrite);
    return run;
  }
  SetHandleInformation(outRead, HANDLE_FLAG_INHERIT, 0);
  SetHandleInformation(errRead, HANDLE_FLAG_INHERIT, 0);
  SIZE_T size = 0;
  InitializeProcThreadAttributeList(nullptr, 1, 0, &size);
  std::vector<char> storage(size);
  auto* attributes =
      reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(storage.data());
  HANDLE inherited[2] = {outWrite, errWrite};
  bool ok =
      InitializeProcThreadAttributeList(attributes, 1, 0, &size) != FALSE &&
      UpdateProcThreadAttribute(attributes, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                                inherited, sizeof(inherited), nullptr,
                                nullptr) != FALSE;
  PROCESS_INFORMATION info{};
  if (ok) {
    STARTUPINFOEXA startup{};
    startup.StartupInfo.cb = sizeof(startup);
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    startup.StartupInfo.hStdInput = nullptr;
    startup.StartupInfo.hStdOutput = outWrite;
    startup.StartupInfo.hStdError = errWrite;
    startup.lpAttributeList = attributes;
    std::string commandLine = "\"" + selfPath + "\" " + arguments;
    std::vector<char> buffer(commandLine.begin(), commandLine.end());
    buffer.push_back('\0');
    ok = CreateProcessA(nullptr, buffer.data(), nullptr, nullptr, TRUE,
                        EXTENDED_STARTUPINFO_PRESENT, nullptr, nullptr,
                        &startup.StartupInfo, &info) != FALSE;
    DeleteProcThreadAttributeList(attributes);
  }
  CloseHandle(outWrite);
  CloseHandle(errWrite);
  if (!ok) {
    CloseHandle(outRead);
    CloseHandle(errRead);
    return run;
  }
  std::thread outReader(goldenDrain, outRead, &run.out);
  std::thread errReader(goldenDrain, errRead, &run.err);
  if (WaitForSingleObject(info.hProcess, kGoldenArmTimeoutMs) ==
      WAIT_OBJECT_0) {
    run.completed = GetExitCodeProcess(info.hProcess, &run.exitCode) != FALSE;
  } else {
    TerminateProcess(info.hProcess, 1);
    WaitForSingleObject(info.hProcess, 5000);
  }
  outReader.join();
  errReader.join();
  CloseHandle(outRead);
  CloseHandle(errRead);
  CloseHandle(info.hThread);
  CloseHandle(info.hProcess);
  return run;
}

// Splits raw stdout into lines. A text-mode stream ends each line with
// CR LF; the content between is compared as written.
std::vector<std::string> goldenLines(const std::string& raw, bool& complete) {
  std::vector<std::string> lines;
  complete = raw.empty() || raw.back() == '\n';
  std::size_t begin = 0;
  while (begin < raw.size()) {
    std::size_t end = raw.find('\n', begin);
    if (end == std::string::npos) end = raw.size();
    std::string line = raw.substr(begin, end - begin);
    if (!line.empty() && line.back() == '\r') line.pop_back();
    lines.push_back(line);
    begin = end + 1;
  }
  return lines;
}

std::string goldenArmField(const std::string& err, const std::string& arm,
                           const std::string& key) {
  const std::string head = "[golden-arm] arm=" + arm + " ";
  const std::size_t at = err.find(head);
  if (at == std::string::npos) return std::string();
  const std::size_t lineEnd = err.find('\n', at);
  const std::string line = err.substr(at, lineEnd - at);
  const std::string token = " " + key + "=";
  const std::size_t field = line.find(token);
  if (field == std::string::npos) return std::string();
  const std::size_t valueAt = field + token.size();
  const std::size_t valueEnd = line.find_first_of(" \r", valueAt);
  return line.substr(valueAt, valueEnd == std::string::npos
                                  ? std::string::npos
                                  : valueEnd - valueAt);
}

long long goldenNumber(const std::string& text) {
  if (text.empty()) return -1;
  char* end = nullptr;
  const long long value = std::strtoll(text.c_str(), &end, 10);
  return end != text.c_str() && *end == '\0' ? value : -1;
}

long long goldenTimestamp(const std::string& line) {
  const std::string token = "\"timestampMs\":";
  const std::size_t at = line.find(token);
  if (at == std::string::npos) return -1;
  char* end = nullptr;
  const char* begin = line.c_str() + at + token.size();
  const long long value = std::strtoll(begin, &end, 10);
  return end != begin ? value : -1;
}

int caseGolden(const std::string& selfPath, const char* name,
               const std::string& pose) {
  const GoldenArmRun faceOnly =
      runGoldenArmProcess(selfPath, std::string(kGoldenArmArg) + " face-only");
  const GoldenArmRun multi = runGoldenArmProcess(
      selfPath, std::string(kGoldenArmArg) + " multi-region " + pose);
  goldenExpect(faceOnly.completed && faceOnly.exitCode == 0 &&
                   goldenArmField(faceOnly.err, "face-only", "status") == "0",
               "G-RUN", "the Face-only arm completed with status 0");
  goldenExpect(multi.completed && multi.exitCode == 0 &&
                   goldenArmField(multi.err, "multi-region", "status") == "0",
               "G-RUN", "the multi-region arm completed with status 0");

  bool faceComplete = false;
  bool multiComplete = false;
  const std::vector<std::string> faceLines =
      goldenLines(faceOnly.out, faceComplete);
  const std::vector<std::string> multiLines =
      goldenLines(multi.out, multiComplete);
  goldenExpect(static_cast<int>(faceLines.size()) == kGoldenFrames &&
                   multiLines.size() == faceLines.size(),
               "G-COUNT",
               "equal frame count: one public line per captured frame");
  bool orderOk = true;
  for (std::size_t i = 0; i < multiLines.size(); ++i) {
    const long long expected =
        kGoldenTsBase + static_cast<long long>(i) * kGoldenTsStep;
    orderOk = orderOk && goldenTimestamp(multiLines[i]) == expected;
  }
  for (std::size_t i = 0; i < faceLines.size(); ++i) {
    const long long expected =
        kGoldenTsBase + static_cast<long long>(i) * kGoldenTsStep;
    orderOk = orderOk && goldenTimestamp(faceLines[i]) == expected;
  }
  goldenExpect(orderOk, "G-ORDER",
               "both arms publish the frames in capture order with the "
               "controlled timestamps");
  bool completeOk = faceComplete && multiComplete;
  bool v1Ok = true;
  bool privateOk = true;
  const char* const privateTokens[] = {
      "upperBody", "pose",      "Pose",       "parts",     "shoulder",
      "Arm",       "Forearm",   "laneStatus", "integrity", "requestId",
      "frameAck",  "inferenceMs", "captureSeq", "checksum",  "diag"};
  for (const std::vector<std::string>* lines : {&faceLines, &multiLines}) {
    for (const std::string& line : *lines) {
      completeOk = completeOk && !line.empty() && line.front() == '{' &&
                   line.back() == '}';
      v1Ok = v1Ok && line.rfind("{\"schemaVersion\":1,", 0) == 0 &&
             line.find("\"schemaVersion\":2") == std::string::npos;
      for (const char* token : privateTokens) {
        privateOk = privateOk && line.find(token) == std::string::npos;
      }
    }
  }
  goldenExpect(completeOk, "G-COMPLETE",
               "every line is one complete JSON object");
  goldenExpect(v1Ok, "G-V1", "public MotionFrame v1 only, no v2 emission");
  goldenExpect(privateOk, "G-PRIVATE",
               "no upper-body, Pose, helper, or integrity data is public");

  std::vector<std::string> rotations;
  std::size_t lost = 0;
  std::size_t tracking = 0;
  for (const std::string& line : faceLines) {
    if (line.find("\"status\":\"lost\"") != std::string::npos) ++lost;
    if (line.find("\"status\":\"tracking\"") != std::string::npos) ++tracking;
    const std::size_t at = line.find("\"rotation\":");
    if (at != std::string::npos) rotations.push_back(line.substr(at, 80));
  }
  std::sort(rotations.begin(), rotations.end());
  const std::size_t distinctRotations = static_cast<std::size_t>(
      std::unique(rotations.begin(), rotations.end()) - rotations.begin());
  goldenExpect(lost == 1 && tracking + 1 == faceLines.size() &&
                   distinctRotations >= 5,
               "G-FACE",
               "the controlled Face samples vary (tracking and one lost "
               "frame)");

  const std::string terminal =
      goldenArmField(multi.err, "multi-region", "pose-terminal");
  const long long results =
      goldenNumber(goldenArmField(multi.err, "multi-region", "pose-results"));
  const long long distinct =
      goldenNumber(goldenArmField(multi.err, "multi-region", "pose-distinct"));
  const long long failedExchanges =
      goldenNumber(goldenArmField(multi.err, "multi-region", "pose-failed"));
  const bool ready =
      goldenArmField(multi.err, "multi-region", "pose-ready") == "yes";
  const bool joined =
      goldenArmField(multi.err, "multi-region", "pose-joined") == "yes";
  const bool intact =
      goldenArmField(multi.err, "multi-region", "integrity") == "intact";
  bool poseOk = joined && intact;
  if (pose == "available") {
    poseOk = poseOk && ready && terminal == "none" && results >= 2 &&
             distinct == 1 && failedExchanges == 0;
  } else if (pose == "varying") {
    poseOk = poseOk && ready && terminal == "none" && results >= 3 &&
             distinct >= 3 && failedExchanges == 0;
  } else {
    poseOk = poseOk && terminal == "ordinary" && results == 0;
  }
  goldenExpect(poseOk, "G-POSE",
               "the case's Pose condition held (" + pose + ")");
  goldenExpect(!faceOnly.out.empty() && faceOnly.out == multi.out, "G-BYTES",
               "multi-region stdout equals Face-only stdout byte for byte");
  return e6qReport(
      name, "integrated",
      "frames=" + std::to_string(multiLines.size()) +
          " bytes=" + std::to_string(multi.out.size()) +
          " equal=" + e6qYesNo(faceOnly.out == multi.out) +
          " pose-terminal=" + (terminal.empty() ? "?" : terminal) +
          " pose-results=" + std::to_string(results) +
          " pose-distinct=" + std::to_string(distinct));
}

// ---------------------------------------------------------------------------
// Driver.

const char* const kE6qCases[] = {"t-r2-01-5", "t-r2-01-7", "test-53",
                                 "test-54"};

int runE6qCase(const std::string& selfPath, const std::string& name) {
  if (name == "t-r2-01-5") return caseE6qReplacementBlock(selfPath);
  if (name == "t-r2-01-7") return caseE6qJobListFailure(selfPath);
  if (name == "test-53") return caseE6qCoordinatorReplacement(selfPath, false);
  if (name == "test-54") return caseE6qCoordinatorReplacement(selfPath, true);
  // E6-QW-A-R2 (F02): the MotionFrame v1 golden cases.
  if (name == "golden-pose-available") {
    return caseGolden(selfPath, "golden-pose-available", "available");
  }
  if (name == "golden-pose-ordinary-failure") {
    return caseGolden(selfPath, "golden-pose-ordinary-failure",
                      "ordinary-failure");
  }
  if (name == "golden-pose-varying") {
    return caseGolden(selfPath, "golden-pose-varying", "varying");
  }
  std::clog << "[recovery-smoke] unknown --windows-e6q case\n";
  return 2;
}

// E6-QW-A-R2 (F02): the golden cases, run by --windows-e6q-golden only.
const char* const kE6qGoldenCases[] = {"golden-pose-available",
                                       "golden-pose-ordinary-failure",
                                       "golden-pose-varying"};

// Runs every listed case in its own process (the decision, the integrity
// latch, and the Job holder are process-wide and final) under a finite wait.
template <std::size_t N>
int runE6qList(const std::string& selfPath, const char* const (&cases)[N]) {
  int failed = 0;
  for (const char* name : cases) {
    std::string commandLine =
        "\"" + selfPath + "\" " + kWindowsE6qArg + " " + name;
    std::vector<char> buffer(commandLine.begin(), commandLine.end());
    buffer.push_back('\0');
    STARTUPINFOA startup{};
    startup.cb = sizeof(startup);
    PROCESS_INFORMATION info{};
    if (!CreateProcessA(nullptr, buffer.data(), nullptr, nullptr, FALSE, 0,
                        nullptr, nullptr, &startup, &info)) {
      std::clog << "[recovery-smoke] FAILED: " << name << " could not start\n";
      ++failed;
      continue;
    }
    DWORD code = 1;
    if (WaitForSingleObject(info.hProcess, 300000) != WAIT_OBJECT_0) {
      TerminateProcess(info.hProcess, 1);
      WaitForSingleObject(info.hProcess, 5000);
      std::clog << "[recovery-smoke] FAILED: " << name << " watchdog\n";
    }
    GetExitCodeProcess(info.hProcess, &code);
    CloseHandle(info.hThread);
    CloseHandle(info.hProcess);
    std::cout << kE6qPrefix << "result case=" << name << " exit=" << code
              << "\n";
    std::cout.flush();
    if (code != 0) ++failed;
  }
  std::cout << kE6qPrefix << (failed == 0 ? "OK" : "FAILED") << " cases="
            << N << " failed=" << failed << "\n";
  return failed == 0 ? 0 : 1;
}

int runE6qAll(const std::string& selfPath) {
  return runE6qList(selfPath, kE6qCases);
}

int runE6qGoldenAll(const std::string& selfPath) {
  return runE6qList(selfPath, kE6qGoldenCases);
}
#endif

int runTests(const std::string& selfPath) {
  testHealthyBaseline(selfPath);
  testExactOneTimeRecovery(selfPath);
  testExhaustedBudgetPerGeneration(selfPath);
  testLegitimateNoFace(selfPath);
  testInvalidImageNonTerminal(selfPath);
  testOtherTerminalCategoryNoRecovery(selfPath);
  testStartFailureExcluded(selfPath);
  testSyntheticRouteDoesNotRecover(selfPath);
  testReplacementLaunchFailure(selfPath);
  testReplacementReadyTimeout(selfPath);
  testReplacementMalformedReady(selfPath);
  testReplacementConstructThrow(selfPath);
  testTimingSaturation();
  testFailureTimingTwoGenerations(selfPath);
  testReplacementFirstExchangeTimesOut(selfPath);
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  testFailureTimingStallAfterFirstPump(selfPath);
  testSuccessfulWaitAcceptedAfterDeadline(selfPath);
  testGen1CleanupUnknownDisposition(selfPath);
  // Must run last: disableAutoWorkerForTest() is process-global.
  testGen1CleanupDeferredRegistryTransfer(selfPath);
#endif

  if (gFailures != 0) {
    std::cerr << "[recovery-smoke] " << gFailures << " assertion(s) failed.\n";
    return 1;
  }
  std::cout << "tracking-backend result-timeout recovery smoke OK\n";
  return 0;
}

}  // namespace

int main(int argc, char** argv) {
  if (argc >= 2 && std::string(argv[1]) == kRecoveryChildArg) {
    return runRecoveryTestChild();
  }
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  if (argc == 3 && std::string(argv[1]) == kContainedModeArg) {
    return runContainedReplacement(argv[0], argv[2]);
  }
#ifdef _WIN32
  // E6-QW-A (Windows qualification; test-target only).
  if (argc >= 2 && std::string(argv[1]) == kNativeBlockChildArg) {
    return runNativeBlockChild();
  }
  if (argc == 7 && std::string(argv[1]) == "-B") {
    return runE6qPoseChild(argv);
  }
  if (argc == 2 && std::string(argv[1]) == kE6qParentRoleArg) {
    return runE6qParentRole(e6qSelfPath());
  }
  if (argc == 2 && std::string(argv[1]) == kWindowsE6qArg) {
    return runE6qAll(e6qSelfPath());
  }
  if (argc == 2 && std::string(argv[1]) == kWindowsE6qGoldenArg) {
    return runE6qGoldenAll(e6qSelfPath());
  }
  if (argc >= 3 && std::string(argv[1]) == kGoldenArmArg) {
    return runGoldenArm(argc, argv);
  }
  if (argc == 3 && std::string(argv[1]) == kWindowsE6qArg) {
    return runE6qCase(e6qSelfPath(), argv[2]);
  }
#endif
#endif
  return runTests(argv[0]);
}
