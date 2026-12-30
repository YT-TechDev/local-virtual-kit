// v0.16.0 Phase E / E4b: private Pose session identity qualification.
//
// Drives the production HelperProcessSession (helper_process_session.cpp)
// through its explicit, test-only HelperResultKind selector. Production code
// never selects HelperResultKind::Pose at AL-0; only this smoke does.
//
// Default mode runs S01-S19 sequentially (never concurrently) against a
// self-exec, synthetic-only child of this executable
// ("--lvk-pose-session-smoke-child <ready>"). The child reads the private
// LVKF v1 frame packet, computes the real FNV-1a32 checksum, and answers
// according to the parent-chosen frameTimestampMs only. It touches no
// camera, file, model, or network.
//
// E4c (Phase C R4) adds S21 to the default mode: the same self-exec child,
// launched with the unmodified configuration returned by the actual
// createMediaPipePoseHelperRouteConfig() (this executable as the
// "interpreter", a synthetic script marker selecting the R4 behavior). It
// witnesses the approved ready timeout and bounded opaque stderr policy at
// runtime.
//
// #675 adds S22 to the default mode: what the result wait does with a response
// when the parent is stalled across the result deadline. Two empty marker files
// in a private temporary directory order the self-exec child's write against
// that stall; they are the only files involved.
//
// "--s20 <python> <fixture> <model-marker>" runs S20: the actual E4a Pose
// helper session (pose_landmarker_helper_session.py) launched with the
// unmodified configuration returned by createMediaPipePoseHelperRouteConfig()
// (E4c), with fake NumPy/MediaPipe (test fixture
// pose_helper_session_fixture.py) and the real compiled lvk-fnv1a32 library
// resolved exactly like lvk-tracker-core resolves it.
//
// Output: on success exactly one summary line on stdout and nothing on
// stderr. Failure lines name only authored labels; no path, argument,
// protocol line, frame byte, or helper output is ever printed.

#include "helper_frame_packet.h"
#include "helper_message.h"
#include "helper_process_session.h"
#include "mediapipe_helper_route_config.h"

#include <cerrno>
#include <chrono>
#include <climits>
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <limits>
#include <optional>
#include <sstream>
#include <string>
#include <thread>
#include <vector>

#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#else
#include <unistd.h>
#endif

namespace {

using lvk::tracker::CleanupLane;
using lvk::tracker::createMediaPipePoseHelperRouteConfig;
using lvk::tracker::kHelperOpaqueStderrMaxBytes;
using lvk::tracker::MediaPipeHelperRouteConfigInput;
using lvk::tracker::FramePixelView;
using lvk::tracker::HelperDiagnosticCategory;
using lvk::tracker::HelperInvocationMode;
using lvk::tracker::HelperPoseTrackOutcome;
using lvk::tracker::HelperProcessSession;
using lvk::tracker::HelperResultKind;
using lvk::tracker::HelperSessionConfig;
using lvk::tracker::HelperSessionState;
using lvk::tracker::HelperStderrPolicy;
using lvk::tracker::HelperTrackingStatus;
using lvk::tracker::kMediaPipeFaceLandmarkerReadySource;
using lvk::tracker::kMediaPipePoseLandmarkerReadySource;
using lvk::tracker::kSyntheticHelperReadySource;
using lvk::tracker::kUpperBodyPartCount;
using lvk::tracker::ParsedPoseResult;
using lvk::tracker::RegionDetection;
using lvk::tracker::UnitDirection3;

constexpr const char* kChildArg = "--lvk-pose-session-smoke-child";
constexpr const char* kS20Arg = "--s20";

// Sensitive sentinel: emitted only by the child inside rejected lines. It
// must never reach any parent-visible diagnostic or this smoke's output.
constexpr const char* kSentinel = "LVK_E4B_SESSION_SENTINEL_5d81";

// Parent-chosen frame timestamps select the child's response.
constexpr long long kTsObserved = 440001;
constexpr long long kTsPartial = 440002;
constexpr long long kTsNoDetection = 440003;
constexpr long long kTsFaceResult = 440004;
constexpr long long kTsWrongRequestId = 440005;
constexpr long long kTsWrongTimestamp = 440006;
constexpr long long kTsMissingAck = 440007;
constexpr long long kTsMalformedAck = 440008;
constexpr long long kTsWrongSequence = 440009;
constexpr long long kTsWrongPayload = 440010;
constexpr long long kTsWrongChecksum = 440011;
constexpr long long kTsSlow = 440012;
constexpr long long kTsSentinelOutcome = 440013;
constexpr long long kTsOversized = 440014;
constexpr long long kTsSentinelKey = 440015;
constexpr long long kTsFaceValid = 440020;
// S22: written only after the parent process released the response.
constexpr long long kTsHeldResult = 440030;
constexpr long long kTsHeldPartial = 440031;
constexpr long long kTsHeldMalformed = 440032;

// Rejected results carry this inference value: it must never reach the
// successful-exchange timing aggregates.
constexpr const char* kRejectedInference = "777.000";

constexpr int kChildSlowSleepMs = 600;
constexpr int kChildOverflowSleepMs = 1500;
constexpr int kSmokeResultTimeoutMs = 2000;
constexpr int kSlowResultTimeoutMs = 200;
constexpr int kExhaustionResultTimeoutMs = 300;
constexpr int kSmokeStopTimeoutMs = 1000;

constexpr std::uint64_t kInt64Max =
    static_cast<std::uint64_t>(std::numeric_limits<long long>::max());

int gFailures = 0;
int gChecks = 0;

void expect(bool condition, const std::string& label) {
  ++gChecks;
  if (!condition) {
    std::cerr << "[pose-session-smoke] FAILED: " << label << "\n";
    ++gFailures;
  }
}

// ---------------------------------------------------------------------------
// Self-exec child.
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

FrameHandle resolveFrameHandle() { return 3; }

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
    return false;
  }
  return true;
}
#endif

// Returns false when the field is missing or outside the signed 64-bit
// domain (the request id the parent must never send).
bool extractSignedField(
    const std::string& line, const std::string& key, long long& out) {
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

std::string ackJson(
    long long sequence, unsigned long long payloadBytes,
    unsigned long long checksum) {
  return "{\"sequence\":" + std::to_string(sequence) +
      ",\"payloadBytes\":" + std::to_string(payloadBytes) +
      ",\"checksum\":" + std::to_string(checksum) + "}";
}

std::string poseLine(
    long long requestId,
    long long frameTimestampMs,
    const std::string& outcome,
    const std::string& parts,
    const std::string& ack,
    const std::string& inference,
    const std::string& extra = std::string()) {
  std::string line = "{\"type\":\"poseResult\",\"schemaVersion\":1,"
                     "\"requestId\":" +
      std::to_string(requestId) +
      ",\"frameTimestampMs\":" + std::to_string(frameTimestampMs) +
      ",\"outcome\":\"" + outcome + "\"";
  if (!parts.empty()) {
    line += ",\"parts\":" + parts;
  }
  if (!ack.empty()) {
    line += ",\"frameAck\":" + ack;
  }
  if (!inference.empty()) {
    line += ",\"diag\":{\"inferenceMs\":" + inference + "}";
  }
  line += extra;
  line += "}";
  return line;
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

// Successful results report the request ordinal as inferenceMs so the parent
// can prove which request id was used.
std::string ordinalInference(long long requestId) {
  const long long capped = requestId > 999999 ? 999999 : requestId;
  return std::to_string(capped) + ".000";
}

std::string faceLine(
    long long requestId, long long frameTimestampMs, const std::string& ack,
    const std::string& inference) {
  return "{\"type\":\"result\",\"schemaVersion\":1,\"requestId\":" +
      std::to_string(requestId) +
      ",\"frameTimestampMs\":" + std::to_string(frameTimestampMs) +
      ",\"status\":\"tracking\",\"confidence\":1.000000,\"faceRotation\":{"
      "\"pitch\":0.000000,\"yaw\":0.000000,\"roll\":0.000000},\"eyes\":{"
      "\"leftOpen\":1.000000,\"rightOpen\":1.000000},\"mouth\":{\"open\":"
      "0.000000,\"smile\":0.000000},\"diag\":{\"inferenceMs\":" +
      inference + "},\"frameAck\":" + ack + "}";
}

// S22 markers. Their creation orders two processes; no content is ever read.
constexpr const char* kReleaseMarker = "release";  // parent: write now
constexpr const char* kWrittenMarker = "written";  // child: bytes are written
constexpr int kHeldChildBoundMs = 10000;

bool setMarker(const std::filesystem::path& marker) {
  return std::ofstream(marker).good();
}

bool awaitMarker(
    const std::filesystem::path& marker,
    std::chrono::steady_clock::time_point limit) {
  std::error_code ignored;
  while (!std::filesystem::exists(marker, ignored)) {
    if (std::chrono::steady_clock::now() >= limit) {
      return false;
    }
    std::this_thread::sleep_for(std::chrono::milliseconds(1));
  }
  return true;
}

// Writes the response for `ts` once released, and confirms it only after the
// flushed write returned, i.e. with every byte in the stdout pipe.
bool writeHeldResponse(
    const std::string& markerDirectory, long long ts, const std::string& line) {
  const std::filesystem::path directory(markerDirectory);
  if (markerDirectory.empty() ||
      !awaitMarker(
          directory / kReleaseMarker,
          std::chrono::steady_clock::now() +
              std::chrono::milliseconds(kHeldChildBoundMs))) {
    return false;
  }
  if (ts == kTsHeldPartial) {
    std::cout << line.substr(0, line.size() / 2);
    std::cout.flush();
  } else if (ts == kTsHeldMalformed) {
    writeLine("{\"type\":\"poseResult\"");
  } else {
    writeLine(line);
  }
  return std::cout.good() && setMarker(directory / kWrittenMarker);
}

int runChild(
    const std::string& ready, const std::string& markerDirectory = {}) {
  const FrameHandle frameHandle = resolveFrameHandle();
  if (frameHandle == kInvalidFrameHandle) {
    return 1;
  }
  std::string source;
  if (ready == "pose") {
    source = kMediaPipePoseLandmarkerReadySource;
  } else if (ready == "face") {
    source = kMediaPipeFaceLandmarkerReadySource;
  } else if (ready == "synthetic") {
    source = kSyntheticHelperReadySource;
  } else if (ready == "pose-suffix") {
    source = std::string(kMediaPipePoseLandmarkerReadySource) + "-v2";
  } else if (ready == "pose-case") {
    source = "MediaPipe-Pose-Landmarker";
  } else {
    return 1;
  }
  writeLine(
      "{\"type\":\"ready\",\"schemaVersion\":1,\"source\":\"" + source + "\"}");

  std::string line;
  while (std::getline(std::cin, line)) {
    if (!line.empty() && line.back() == '\r') {
      line.pop_back();
    }
    if (line.empty()) {
      continue;
    }
    if (line.find("\"type\":\"stop\"") != std::string::npos) {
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
    if (!extractSignedField(line, "requestId", requestId)) {
      // A request id outside the signed 64-bit domain must never be sent.
      // Stall without reading the frame so a missing parent guard shows up
      // as a result timeout instead of a parse rejection.
      std::this_thread::sleep_for(
          std::chrono::milliseconds(kChildOverflowSleepMs));
      return 1;
    }
    if (!extractSignedField(line, "frameTimestampMs", ts)) {
      return 1;
    }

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
    const unsigned long long bytes = payload.size();
    const std::string ack = ackJson(requestId, bytes, checksum);

    switch (ts) {
      case kTsPartial:
        writeLine(poseLine(
            requestId, ts, "partialObserved", kPartialParts, ack,
            ordinalInference(requestId)));
        break;
      case kTsNoDetection:
        writeLine(poseLine(requestId, ts, "noDetection", "", ack, ""));
        break;
      case kTsFaceResult:
      case kTsFaceValid:
        writeLine(faceLine(requestId, ts, ack, ordinalInference(requestId)));
        break;
      case kTsWrongRequestId:
        // Self-consistent but stale: echoed id and sequence both differ.
        writeLine(poseLine(
            requestId + 1, ts, "observed", kObservedParts,
            ackJson(requestId + 1, bytes, checksum), kRejectedInference));
        break;
      case kTsWrongTimestamp:
        writeLine(poseLine(
            requestId, ts + 1, "observed", kObservedParts, ack,
            kRejectedInference));
        break;
      case kTsMissingAck:
        writeLine(poseLine(
            requestId, ts, "observed", kObservedParts, "", kRejectedInference));
        break;
      case kTsMalformedAck:
        writeLine(poseLine(
            requestId, ts, "observed", kObservedParts,
            "{\"sequence\":" + std::to_string(requestId) +
                ",\"payloadBytes\":" + std::to_string(bytes) +
                ",\"checksum\":" + std::to_string(checksum) + ",\"extra\":1}",
            kRejectedInference));
        break;
      case kTsWrongSequence:
        writeLine(poseLine(
            requestId, ts, "observed", kObservedParts,
            ackJson(requestId + 1, bytes, checksum), kRejectedInference));
        break;
      case kTsWrongPayload:
        writeLine(poseLine(
            requestId, ts, "observed", kObservedParts,
            ackJson(requestId, bytes + 1, checksum), kRejectedInference));
        break;
      case kTsWrongChecksum:
        writeLine(poseLine(
            requestId, ts, "observed", kObservedParts,
            ackJson(requestId, bytes, checksum ^ 1u), kRejectedInference));
        break;
      case kTsSlow:
        std::this_thread::sleep_for(
            std::chrono::milliseconds(kChildSlowSleepMs));
        writeLine(poseLine(
            requestId, ts, "observed", kObservedParts, ack,
            ordinalInference(requestId)));
        break;
      case kTsSentinelOutcome:
        writeLine(poseLine(
            requestId, ts, kSentinel, kObservedParts, ack, kRejectedInference));
        break;
      case kTsSentinelKey:
        writeLine(poseLine(
            requestId, ts, "observed", kObservedParts, ack, kRejectedInference,
            std::string(",\"note\":\"") + kSentinel + "\""));
        break;
      case kTsOversized:
        writeLine(poseLine(
            requestId, ts, "observed", kObservedParts, ack, kRejectedInference,
            ",\"pad\":\"" + std::string(3000, 'p') + kSentinel + "\""));
        break;
      case kTsHeldResult:
      case kTsHeldPartial:
      case kTsHeldMalformed:
        if (!writeHeldResponse(
                markerDirectory, ts,
                poseLine(
                    requestId, ts, "observed", kObservedParts, ack,
                    ordinalInference(requestId)))) {
          return 1;
        }
        break;
      default:
        writeLine(poseLine(
            requestId, ts, "observed", kObservedParts, ack,
            ordinalInference(requestId)));
        break;
    }
  }
  writeLine(
      "{\"type\":\"stopped\",\"schemaVersion\":1,\"reason\":\"session-eof\"}");
  return 0;
}

// ---------------------------------------------------------------------------
// S21 child: launched through the actual Pose route factory (E4c, R4).
// ---------------------------------------------------------------------------
//
// createMediaPipePoseHelperRouteConfig() yields the argv
//   <interpreter> -B <script> --model-asset-path <model>
//       --native-fnv-library-path <library>
// S21 passes this executable as the interpreter and a synthetic script marker
// that selects the behavior below. The marker, model, and library paths are
// compared as text only; nothing is ever opened or loaded.

// Strictly between the generic 2000 ms ready budget and the R4 10000 ms one.
constexpr int kR4DelayedReadyMs = 2500;
constexpr std::size_t kR4PreReadyOpaqueBytes = 16384;
constexpr std::size_t kR4OpaqueMaxBytes =
    static_cast<std::size_t>(kHelperOpaqueStderrMaxBytes);
// Sensitive sentinel inside the child's opaque stderr bytes. It must never
// reach any parent-visible diagnostic or this smoke's output.
constexpr const char* kR4Sentinel = "LVK_E4C_R4_SENTINEL_9c27";
constexpr long long kTsR4First = 450001;
constexpr long long kTsR4Second = 450002;

#ifdef _WIN32
constexpr const char* kR4AcceptScript = "C:\\lvk-e4c-synthetic\\r4-accept.py";
constexpr const char* kR4BoundaryScript =
    "C:\\lvk-e4c-synthetic\\r4-boundary.py";
constexpr const char* kR4OverflowScript =
    "C:\\lvk-e4c-synthetic\\r4-overflow.py";
constexpr const char* kR4ModelMarker = "C:\\lvk-e4c-synthetic\\pose.task";
#else
constexpr const char* kR4AcceptScript = "/lvk-e4c-synthetic/r4-accept.py";
constexpr const char* kR4BoundaryScript = "/lvk-e4c-synthetic/r4-boundary.py";
constexpr const char* kR4OverflowScript = "/lvk-e4c-synthetic/r4-overflow.py";
constexpr const char* kR4ModelMarker = "/lvk-e4c-synthetic/pose.task";
#endif

// Unprefixed, native-library-style diagnostic bytes (no "[helper] " prefix),
// exactly byteCount of them. stderr is in binary mode, so the count is exact.
void emitR4OpaqueStderr(std::size_t byteCount) {
  const std::string chunk =
      std::string("W1205 00:00:00.000000 4242 native_stub.cc:17] ") +
      kR4Sentinel + " opaque native diagnostic\n";
  std::size_t remaining = byteCount;
  while (remaining > 0) {
    const std::size_t take =
        remaining < chunk.size() ? remaining : chunk.size();
    if (std::fwrite(chunk.data(), 1, take, stderr) != take) {
      return;
    }
    remaining -= take;
  }
  std::fflush(stderr);
}

bool endsWithText(const std::string& value, const std::string& suffix) {
  return value.size() >= suffix.size() &&
      value.compare(value.size() - suffix.size(), suffix.size(), suffix) == 0;
}

// accept:   16384 opaque bytes, READY after 2500 ms, then 49152 more bytes
//           (65536 cumulative) and an observed result; later requests get
//           noDetection.
// boundary: 16384 bytes, READY, then 49152 more (65536 cumulative) and the
//           result is withheld.
// overflow: as boundary, with one additional byte (65537 cumulative).
int runR4RouteChild(char** argv) {
  if (std::string(argv[3]) != "--model-asset-path" ||
      std::string(argv[4]) != kR4ModelMarker ||
      std::string(argv[5]) != "--native-fnv-library-path" ||
      !endsWithText(
          argv[6], lvk::tracker::kMediaPipeHelperNativeFnvLibraryFileName)) {
    return 1;
  }
  const std::string script = argv[2];
  std::size_t requestOpaqueBytes = kR4OpaqueMaxBytes - kR4PreReadyOpaqueBytes;
  bool delayReady = false;
  bool withholdResult = true;
  if (script == kR4AcceptScript) {
    delayReady = true;
    withholdResult = false;
  } else if (script == kR4OverflowScript) {
    requestOpaqueBytes += 1;
  } else if (script != kR4BoundaryScript) {
    return 1;
  }
#ifdef _WIN32
  _setmode(_fileno(stderr), _O_BINARY);
#endif
  const FrameHandle frameHandle = resolveFrameHandle();
  if (frameHandle == kInvalidFrameHandle) {
    return 1;
  }
  emitR4OpaqueStderr(kR4PreReadyOpaqueBytes);
  if (delayReady) {
    std::this_thread::sleep_for(std::chrono::milliseconds(kR4DelayedReadyMs));
  }
  writeLine(
      std::string("{\"type\":\"ready\",\"schemaVersion\":1,\"source\":\"") +
      kMediaPipePoseLandmarkerReadySource + "\"}");

  long long served = 0;
  std::string line;
  while (std::getline(std::cin, line)) {
    if (!line.empty() && line.back() == '\r') {
      line.pop_back();
    }
    if (line.find("\"type\":\"stop\"") != std::string::npos) {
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
    const std::string ack = ackJson(
        requestId, payload.size(),
        lvk::tracker::fnv1a32(payload.data(), payload.size()));
    ++served;
    if (served == 1) {
      emitR4OpaqueStderr(requestOpaqueBytes);
      if (withholdResult) {
        continue;  // never answered; wait for STOP or EOF
      }
      writeLine(poseLine(
          requestId, ts, "observed", kObservedParts, ack,
          ordinalInference(requestId)));
    } else {
      writeLine(poseLine(requestId, ts, "noDetection", "", ack, ""));
    }
  }
  writeLine(
      "{\"type\":\"stopped\",\"schemaVersion\":1,\"reason\":\"session-eof\"}");
  return 0;
}

// ---------------------------------------------------------------------------
// Parent helpers.
// ---------------------------------------------------------------------------

std::string selfExecutablePath() {
#ifdef _WIN32
  char buffer[4096];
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

// A path that never exists: a configuration that reaches launch fails with
// LaunchFailure, so MalformedMessage proves a pre-launch rejection.
std::string missingExecutablePath(const std::string& selfPath) {
  return selfPath + ".lvk-e4b-missing-executable";
}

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

struct TestFrame {
  std::vector<std::uint8_t> bytes;
  FramePixelView view;
  std::uint32_t checksum = 0;
};

TestFrame makeFrame(std::uint32_t width, std::uint32_t height) {
  TestFrame frame;
  frame.bytes.resize(static_cast<std::size_t>(width) * height * 3u);
  for (std::size_t i = 0; i < frame.bytes.size(); ++i) {
    frame.bytes[i] = static_cast<std::uint8_t>((i * 7u + 3u) & 0xFFu);
  }
  frame.view.data = frame.bytes.data();
  frame.view.width = width;
  frame.view.height = height;
  frame.checksum = lvk::tracker::fnv1a32(frame.bytes.data(), frame.bytes.size());
  return frame;
}

HelperSessionConfig childConfig(
    const std::string& selfPath, const char* ready, HelperResultKind kind) {
  HelperSessionConfig config;
  config.executablePath = selfPath;
  config.invocationMode = HelperInvocationMode::ExactArguments;
  config.exactArguments = {kChildArg, ready};
  config.enableFrameTransport = true;
  config.resultTimeoutMs = kSmokeResultTimeoutMs;
  config.stopTimeoutMs = kSmokeStopTimeoutMs;
  config.resultKind = kind;
  if (kind == HelperResultKind::Pose) {
    config.expectedReadySource = kMediaPipePoseLandmarkerReadySource;
    config.transportLane = CleanupLane::UpperBody;
  } else {
    config.expectedReadySource = kMediaPipeFaceLandmarkerReadySource;
  }
  return config;
}

HelperSessionConfig poseConfig(const std::string& selfPath) {
  return childConfig(selfPath, "pose", HelperResultKind::Pose);
}

HelperSessionConfig faceConfig(const std::string& selfPath) {
  HelperSessionConfig config;
  config.executablePath = selfPath;
  config.invocationMode = HelperInvocationMode::ExactArguments;
  config.exactArguments = {kChildArg, "face"};
  config.enableFrameTransport = true;
  config.expectedReadySource = kMediaPipeFaceLandmarkerReadySource;
  config.resultTimeoutMs = kSmokeResultTimeoutMs;
  config.stopTimeoutMs = kSmokeStopTimeoutMs;
  // resultKind deliberately left at its default.
  return config;
}

bool sameDirection(
    const std::optional<UnitDirection3>& actual, double x, double y, double z) {
  return actual.has_value() && actual->x == x && actual->y == y &&
      actual->z == z;
}

bool hasNoParts(const ParsedPoseResult& result) {
  for (const auto& part : result.parts) {
    if (part.has_value()) {
      return false;
    }
  }
  return true;
}

bool isDefaultPoseResult(const ParsedPoseResult& result) {
  return result.requestId == 0 && result.frameTimestampMs == 0 &&
      result.detection == RegionDetection::None && hasNoParts(result) &&
      result.frameAck.sequence == 0 && result.frameAck.payloadBytes == 0 &&
      result.frameAck.checksum == 0 && !result.inferenceMs.has_value();
}

bool isObservedFixture(const ParsedPoseResult& r) {
  return r.detection == RegionDetection::Observed &&
      sameDirection(r.parts[0], 1.0, 0.0, 0.0) &&
      sameDirection(r.parts[1], 0.0, -1.0, 0.0) &&
      sameDirection(r.parts[2], 0.0, 0.0, 1.0) &&
      sameDirection(r.parts[3], 0.0, -1.0, 0.0) &&
      sameDirection(r.parts[4], -1.0, 0.0, 0.0);
}

void stopAndExpectClean(HelperProcessSession& session, const std::string& label) {
  session.stop();
  expect(session.state() == HelperSessionState::Stopped, label + ": stopped");
  expect(
      session.shutdownDiagnostic() == HelperDiagnosticCategory::None,
      label + ": graceful shutdown");
  expect(!session.testOnlyDirectlyOwnsChild(), label + ": child released");
}

void stopAfterFailure(HelperProcessSession& session, const std::string& label) {
  session.stop();
  expect(!session.testOnlyDirectlyOwnsChild(), label + ": child released");
}

// A Pose session whose single exchange is rejected with `category`. Proves the
// failure is terminal, exposes nothing, and never updates timing.
void expectPoseRejection(
    const std::string& selfPath,
    long long ts,
    HelperDiagnosticCategory category,
    const std::string& label) {
  const TestFrame frame = makeFrame(4, 3);
  HelperProcessSession session(poseConfig(selfPath));
  expect(session.start(), label + ": starts");
  HelperPoseTrackOutcome outcome;
  std::string outText;
  std::string errText;
  {
    // Captures only the exchange itself, so assertion messages below still
    // reach the real stderr.
    StreamCapture out(std::cout);
    StreamCapture err(std::cerr);
    outcome = session.trackPoseWithFrame(ts, frame.view);
    outText = out.str();
    errText = err.str();
  }
  expect(!outcome.ok, label + ": rejected");
  expect(isDefaultPoseResult(outcome.result), label + ": nothing exposed");
  expect(session.lastDiagnostic() == category, label + ": category");
  expect(session.state() == HelperSessionState::Failed, label + ": terminal");
  expect(
      session.timingSnapshot().exchanges == 0 &&
          session.timingSnapshot().lastInferenceMs == 0,
      label + ": no timing update");
  expect(outText.empty() && errText.empty(), label + ": no parent output");
  stopAfterFailure(session, label);
}

// ---------------------------------------------------------------------------
// S01-S19.
// ---------------------------------------------------------------------------

void s01FaceDefaultUnchanged(const std::string& selfPath) {
  expect(
      HelperSessionConfig{}.resultKind == HelperResultKind::FaceV1,
      "S01: FaceV1 is the default result kind");
  const TestFrame frame = makeFrame(4, 3);
  HelperProcessSession session(faceConfig(selfPath));
  expect(session.start(), "S01: Face session starts");
  for (int i = 0; i < 2; ++i) {
    const auto outcome = session.trackWithFrame(kTsFaceValid, frame.view);
    expect(
        outcome.ok && outcome.result.status == HelperTrackingStatus::Tracking &&
            outcome.result.timestampMs == kTsFaceValid &&
            outcome.result.confidence == 1.0 &&
            outcome.result.inferenceMs == static_cast<double>(i + 1),
        "S01: Face exchange " + std::to_string(i + 1));
  }
  expect(session.timingSnapshot().exchanges == 2, "S01: Face timing counted");
  stopAndExpectClean(session, "S01");
}

void s02PoseReadyIdentity(const std::string& selfPath) {
  {
    HelperProcessSession session(poseConfig(selfPath));
    expect(session.start(), "S02: Pose identity accepted");
    expect(session.state() == HelperSessionState::Ready, "S02: Ready");
    stopAndExpectClean(session, "S02 pose");
  }
  for (const char* ready : {"face", "synthetic", "pose-suffix", "pose-case"}) {
    HelperProcessSession session(
        childConfig(selfPath, ready, HelperResultKind::Pose));
    const std::string label = std::string("S02: Pose session rejects ") + ready;
    expect(!session.start(), label);
    expect(
        session.state() == HelperSessionState::Failed &&
            session.lastDiagnostic() == HelperDiagnosticCategory::MalformedMessage,
        label + " as MalformedMessage");
    stopAfterFailure(session, label);
  }
  {
    // The Face route never accepts the Pose identity.
    HelperSessionConfig config = faceConfig(selfPath);
    config.exactArguments = {kChildArg, "pose"};
    HelperProcessSession session(config);
    expect(!session.start(), "S02: Face session rejects the Pose identity");
    expect(
        session.lastDiagnostic() == HelperDiagnosticCategory::MalformedMessage,
        "S02: Face rejection category");
    stopAfterFailure(session, "S02 face");
  }
}

void expectPreLaunchRejection(
    HelperSessionConfig config, const std::string& label) {
  HelperProcessSession session(config);
  expect(!session.start(), label + ": start fails");
  expect(
      session.lastDiagnostic() == HelperDiagnosticCategory::MalformedMessage,
      label + ": rejected before launch");
  expect(session.state() == HelperSessionState::Failed, label + ": Failed");
  expect(
      !session.testOnlyDirectlyOwnsChild() &&
          session.testOnlyRetainedChildPid() <= 0,
      label + ": no child");
  const TestFrame frame = makeFrame(4, 3);
  expect(
      !session.trackPoseWithFrame(kTsObserved, frame.view).ok &&
          !session.trackWithFrame(kTsFaceValid, frame.view).ok,
      label + ": no exchange afterwards");
}

void s03InvalidResultKind(const std::string& selfPath) {
  const std::string missing = missingExecutablePath(selfPath);
  {
    // Control: a consistent Pose configuration reaches launch.
    HelperSessionConfig config = poseConfig(selfPath);
    config.executablePath = missing;
    HelperProcessSession session(config);
    expect(!session.start(), "S03 control: missing executable fails");
    expect(
        session.lastDiagnostic() == HelperDiagnosticCategory::LaunchFailure,
        "S03 control: a consistent configuration reaches launch");
  }
  for (int raw : {2, 7, 255, -1}) {
    HelperSessionConfig config = poseConfig(selfPath);
    config.executablePath = missing;
    config.resultKind = static_cast<HelperResultKind>(raw);
    expectPreLaunchRejection(config, "S03 selector " + std::to_string(raw));
  }
}

void s04InconsistentIdentity(const std::string& selfPath) {
  const std::string missing = missingExecutablePath(selfPath);
  struct Case {
    HelperResultKind kind;
    const char* source;
    const char* label;
  };
  const Case cases[] = {
      {HelperResultKind::Pose, kMediaPipeFaceLandmarkerReadySource,
       "S04 Pose with Face identity"},
      {HelperResultKind::Pose, kSyntheticHelperReadySource,
       "S04 Pose with synthetic identity"},
      {HelperResultKind::FaceV1, kMediaPipePoseLandmarkerReadySource,
       "S04 FaceV1 with Pose identity"},
  };
  for (const Case& c : cases) {
    HelperSessionConfig config = poseConfig(selfPath);
    config.executablePath = missing;
    config.resultKind = c.kind;
    config.expectedReadySource = c.source;
    expectPreLaunchRejection(config, c.label);
  }
  {
    HelperSessionConfig config = poseConfig(selfPath);
    config.executablePath = missing;
    config.resultKind = HelperResultKind::FaceV1;
    config.expectedReadySource = kMediaPipePoseLandmarkerReadySource;
    config.enableFrameTransport = false;
    expectPreLaunchRejection(config, "S04 FaceV1 with Pose identity, no frames");
  }
  {
    // Control: the Face and synthetic identities still reach launch on the
    // default kind.
    for (const char* source :
         {kMediaPipeFaceLandmarkerReadySource, kSyntheticHelperReadySource}) {
      HelperSessionConfig config = faceConfig(selfPath);
      config.executablePath = missing;
      config.expectedReadySource = source;
      HelperProcessSession session(config);
      expect(
          !session.start() &&
              session.lastDiagnostic() == HelperDiagnosticCategory::LaunchFailure,
          std::string("S04 control: FaceV1 with ") + source + " reaches launch");
    }
  }
}

void s05PoseRequiresFrames(const std::string& selfPath) {
  HelperSessionConfig config = poseConfig(selfPath);
  config.executablePath = missingExecutablePath(selfPath);
  config.enableFrameTransport = false;
  expectPreLaunchRejection(config, "S05 Pose without frame transport");
}

void s06FaceReceivesPose(const std::string& selfPath) {
  const TestFrame frame = makeFrame(4, 3);
  HelperProcessSession session(faceConfig(selfPath));
  expect(session.start(), "S06: Face session starts");
  const auto outcome = session.trackWithFrame(kTsObserved, frame.view);
  expect(!outcome.ok, "S06: poseResult rejected by FaceV1");
  expect(
      session.lastDiagnostic() == HelperDiagnosticCategory::MalformedMessage &&
          session.state() == HelperSessionState::Failed,
      "S06: MalformedMessage, terminal");
  expect(session.timingSnapshot().exchanges == 0, "S06: no timing update");
  stopAfterFailure(session, "S06");
}

void s07PoseReceivesFace(const std::string& selfPath) {
  expectPoseRejection(
      selfPath, kTsFaceResult, HelperDiagnosticCategory::MalformedMessage,
      "S07 Face result on a Pose session");
}

void s08ValidExchange(const std::string& selfPath) {
  const TestFrame frame = makeFrame(4, 3);
  HelperProcessSession session(poseConfig(selfPath));
  expect(session.start(), "S08: starts");
  const HelperPoseTrackOutcome outcome =
      session.trackPoseWithFrame(kTsObserved, frame.view);
  expect(outcome.ok, "S08: ok");
  const ParsedPoseResult& r = outcome.result;
  expect(r.requestId == 1 && r.frameTimestampMs == kTsObserved, "S08: identity");
  expect(isObservedFixture(r), "S08: typed observation");
  expect(
      r.frameAck.sequence == 1 && r.frameAck.payloadBytes == 36 &&
          r.frameAck.checksum == frame.checksum,
      "S08: frameAck");
  expect(r.inferenceMs && *r.inferenceMs == 1.0, "S08: diag");
  expect(
      session.state() == HelperSessionState::Running &&
          session.lastDiagnostic() == HelperDiagnosticCategory::None,
      "S08: session healthy");
  const auto timing = session.timingSnapshot();
  expect(
      timing.exchanges == 1 && timing.lastInferenceMs == 1 &&
          !timing.hasResultTimeout,
      "S08: timing recorded after success");
  stopAndExpectClean(session, "S08");
}

void s09OutcomeSequence(const std::string& selfPath) {
  const TestFrame frame = makeFrame(4, 3);
  HelperProcessSession session(poseConfig(selfPath));
  expect(session.start(), "S09: starts");
  const auto first = session.trackPoseWithFrame(kTsObserved, frame.view);
  expect(first.ok && isObservedFixture(first.result), "S09: observed");
  const auto second = session.trackPoseWithFrame(kTsPartial, frame.view);
  expect(
      second.ok && second.result.requestId == 2 &&
          second.result.detection == RegionDetection::PartialObserved &&
          sameDirection(second.result.parts[0], 1.0, 0.0, 0.0) &&
          !second.result.parts[1] && !second.result.parts[2] &&
          sameDirection(second.result.parts[3], 0.0, -1.0, 0.0) &&
          !second.result.parts[4] && second.result.inferenceMs &&
          *second.result.inferenceMs == 2.0,
      "S09: partialObserved carries only its own parts");
  const auto third = session.trackPoseWithFrame(kTsNoDetection, frame.view);
  expect(
      third.ok && third.result.requestId == 3 &&
          third.result.detection == RegionDetection::NoDetection &&
          hasNoParts(third.result) && !third.result.inferenceMs,
      "S09: noDetection retains no parts or diag");
  const auto timing = session.timingSnapshot();
  expect(
      timing.exchanges == 3 && timing.maxInferenceMs == 2 &&
          timing.lastInferenceMs == 0,
      "S09: timing over three successes");
  stopAndExpectClean(session, "S09");
}

void s10Identity(const std::string& selfPath) {
  expectPoseRejection(
      selfPath, kTsWrongRequestId, HelperDiagnosticCategory::MalformedMessage,
      "S10 wrong requestId");
  expectPoseRejection(
      selfPath, kTsWrongTimestamp, HelperDiagnosticCategory::MalformedMessage,
      "S10 wrong frameTimestampMs");
}

void s11FrameAckShape(const std::string& selfPath) {
  expectPoseRejection(
      selfPath, kTsMissingAck, HelperDiagnosticCategory::MalformedMessage,
      "S11 missing frameAck");
  expectPoseRejection(
      selfPath, kTsMalformedAck, HelperDiagnosticCategory::MalformedMessage,
      "S11 malformed frameAck");
}

void s12FrameAckValues(const std::string& selfPath) {
  expectPoseRejection(
      selfPath, kTsWrongSequence, HelperDiagnosticCategory::FrameAckMismatch,
      "S12 wrong sequence");
  expectPoseRejection(
      selfPath, kTsWrongPayload, HelperDiagnosticCategory::FrameAckMismatch,
      "S12 wrong payload length");
  expectPoseRejection(
      selfPath, kTsWrongChecksum, HelperDiagnosticCategory::FrameAckMismatch,
      "S12 wrong checksum");
}

void s13RejectionIsTerminal(const std::string& selfPath) {
  const TestFrame frame = makeFrame(4, 3);
  HelperProcessSession session(poseConfig(selfPath));
  expect(session.start(), "S13: starts");
  expect(
      session.trackPoseWithFrame(kTsObserved, frame.view).ok,
      "S13: first exchange ok");
  expect(
      !session.trackPoseWithFrame(kTsWrongChecksum, frame.view).ok,
      "S13: rejection");
  for (long long ts : {kTsObserved, kTsPartial}) {
    const auto later = session.trackPoseWithFrame(ts, frame.view);
    expect(
        !later.ok && isDefaultPoseResult(later.result),
        "S13: no later exchange (" + std::to_string(ts) + ")");
  }
  expect(
      session.lastDiagnostic() == HelperDiagnosticCategory::FrameAckMismatch &&
          session.state() == HelperSessionState::Failed,
      "S13: the first failure category is retained");
  expect(session.timingSnapshot().exchanges == 1, "S13: only the success counted");
  stopAfterFailure(session, "S13");
}

void s14ResultTimeout(const std::string& selfPath) {
  const TestFrame frame = makeFrame(4, 3);
  HelperSessionConfig config = poseConfig(selfPath);
  config.resultTimeoutMs = kSlowResultTimeoutMs;
  HelperProcessSession session(config);
  expect(session.start(), "S14: starts");
  const auto outcome = session.trackPoseWithFrame(kTsSlow, frame.view);
  expect(!outcome.ok && isDefaultPoseResult(outcome.result), "S14: timed out");
  expect(
      session.lastDiagnostic() == HelperDiagnosticCategory::ResultTimeout &&
          session.state() == HelperSessionState::Failed,
      "S14: ResultTimeout, terminal");
  const auto timing = session.timingSnapshot();
  expect(
      timing.hasResultTimeout && timing.exchanges == 0,
      "S14: failed-exchange timing captured, no success counted");
  stopAfterFailure(session, "S14");
}

void s15GracefulStop(const std::string& selfPath) {
  const TestFrame frame = makeFrame(4, 3);
  {
    HelperProcessSession session(poseConfig(selfPath));
    expect(session.start(), "S15: starts");
    stopAndExpectClean(session, "S15 idle");
  }
  {
    HelperProcessSession session(poseConfig(selfPath));
    expect(session.start(), "S15: starts");
    expect(
        session.trackPoseWithFrame(kTsObserved, frame.view).ok,
        "S15: exchange before stop");
    stopAndExpectClean(session, "S15 after exchange");
    expect(
        !session.trackPoseWithFrame(kTsObserved, frame.view).ok,
        "S15: no exchange after stop");
  }
  {
    // Destructor-only cleanup of a running Pose session.
    HelperProcessSession session(poseConfig(selfPath));
    expect(session.start(), "S15: starts");
    expect(
        session.trackPoseWithFrame(kTsObserved, frame.view).ok,
        "S15: exchange before destruction");
  }
}

void s16NoTimingOnRejection(const std::string& selfPath) {
  const TestFrame frame = makeFrame(4, 3);
  for (long long ts : {kTsWrongChecksum, kTsWrongTimestamp, kTsSentinelKey}) {
    HelperProcessSession session(poseConfig(selfPath));
    expect(session.start(), "S16: starts");
    expect(
        session.trackPoseWithFrame(kTsObserved, frame.view).ok,
        "S16: success");
    const auto before = session.timingSnapshot();
    expect(
        !session.trackPoseWithFrame(ts, frame.view).ok, "S16: rejection");
    const auto after = session.timingSnapshot();
    const std::string label = "S16 (" + std::to_string(ts) + ")";
    expect(
        before.exchanges == 1 && after.exchanges == 1, label + ": exchanges");
    expect(
        after.lastInferenceMs == 1 && after.maxInferenceMs == 1,
        label + ": rejected inference never recorded");
    expect(
        after.lastWaitMs == before.lastWaitMs &&
            after.maxWaitMs == before.maxWaitMs &&
            after.slowWaits == before.slowWaits,
        label + ": wait aggregates unchanged");
    stopAfterFailure(session, label);
  }
}

void s17WrongKindInvocation(const std::string& selfPath) {
  const TestFrame frame = makeFrame(4, 3);
  {
    HelperProcessSession session(poseConfig(selfPath));
    expect(session.start(), "S17: Pose session starts");
    expect(!session.track(kTsObserved).ok, "S17: track() refused on Pose");
    expect(
        !session.trackWithFrame(kTsObserved, frame.view).ok,
        "S17: trackWithFrame() refused on Pose");
    expect(
        session.state() == HelperSessionState::Ready &&
            session.lastDiagnostic() == HelperDiagnosticCategory::None,
        "S17: Pose session unchanged");
    const auto outcome = session.trackPoseWithFrame(kTsObserved, frame.view);
    expect(
        outcome.ok && outcome.result.requestId == 1 &&
            outcome.result.inferenceMs && *outcome.result.inferenceMs == 1.0,
        "S17: no request id consumed and nothing dispatched");
    stopAndExpectClean(session, "S17 pose");
  }
  {
    HelperProcessSession session(faceConfig(selfPath));
    expect(session.start(), "S17: Face session starts");
    const auto refused = session.trackPoseWithFrame(kTsObserved, frame.view);
    expect(
        !refused.ok && isDefaultPoseResult(refused.result),
        "S17: trackPoseWithFrame() refused on FaceV1");
    expect(
        session.state() == HelperSessionState::Ready &&
            session.lastDiagnostic() == HelperDiagnosticCategory::None,
        "S17: Face session unchanged");
    const auto face = session.trackWithFrame(kTsFaceValid, frame.view);
    expect(
        face.ok && face.result.inferenceMs == 1.0,
        "S17: Face request id 1 still unused");
    stopAndExpectClean(session, "S17 face");
  }
  {
    HelperProcessSession session(poseConfig(selfPath));
    expect(
        !session.trackPoseWithFrame(kTsObserved, frame.view).ok &&
            session.state() == HelperSessionState::NotStarted,
        "S17: not-started Pose session refuses");
  }
}

void s18RequestIdExhaustion(const std::string& selfPath) {
  const TestFrame frame = makeFrame(4, 3);
  {
    HelperSessionConfig config = poseConfig(selfPath);
    config.resultTimeoutMs = kExhaustionResultTimeoutMs;
    HelperProcessSession session(config);
    expect(session.start(), "S18: starts");
    session.testOnlySetLastRequestId(kInt64Max - 1);
    const auto last = session.trackPoseWithFrame(kTsObserved, frame.view);
    expect(
        last.ok && last.result.requestId == kInt64Max &&
            last.result.frameAck.sequence == kInt64Max,
        "S18: the int64 maximum request id is still usable");
    const auto exhausted = session.trackPoseWithFrame(kTsObserved, frame.view);
    expect(!exhausted.ok, "S18: exhausted id refused");
    expect(
        session.lastDiagnostic() == HelperDiagnosticCategory::MalformedMessage &&
            session.state() == HelperSessionState::Failed,
        "S18: fails closed as MalformedMessage");
    expect(
        !session.timingSnapshot().hasResultTimeout &&
            session.timingSnapshot().exchanges == 1,
        "S18: nothing was sent (no result wait)");
    stopAfterFailure(session, "S18");
  }
  {
    HelperSessionConfig config = poseConfig(selfPath);
    config.resultTimeoutMs = kExhaustionResultTimeoutMs;
    HelperProcessSession session(config);
    expect(session.start(), "S18: starts at the limit");
    session.testOnlySetLastRequestId(kInt64Max);
    expect(
        !session.trackPoseWithFrame(kTsObserved, frame.view).ok &&
            session.lastDiagnostic() ==
                HelperDiagnosticCategory::MalformedMessage &&
            !session.timingSnapshot().hasResultTimeout,
        "S18: first exchange past the limit refused before sending");
    stopAfterFailure(session, "S18 limit");
  }
}

void s19SentinelHygiene(const std::string& selfPath) {
  for (long long ts : {kTsSentinelOutcome, kTsSentinelKey, kTsOversized}) {
    expectPoseRejection(
        selfPath, ts, HelperDiagnosticCategory::MalformedMessage,
        "S19 sentinel (" + std::to_string(ts) + ")");
  }
  for (HelperDiagnosticCategory category :
       {HelperDiagnosticCategory::MalformedMessage,
        HelperDiagnosticCategory::FrameAckMismatch,
        HelperDiagnosticCategory::ResultTimeout}) {
    const std::string label =
        lvk::tracker::helperDiagnosticCategoryLabel(category);
    expect(
        label.find(kSentinel) == std::string::npos && !label.empty(),
        "S19: fixed category label");
  }
}

// ---------------------------------------------------------------------------
// S21: R4 policy through the actual Pose route factory (E4c).
// ---------------------------------------------------------------------------

// The unmodified factory configuration for this executable as the route's
// "interpreter", with the real Native Core-resolved library path.
std::optional<HelperSessionConfig> r4RouteConfig(
    const std::string& selfPath, const char* scriptMarker) {
  const std::optional<std::string> library =
      lvk::tracker::resolveMediaPipeHelperNativeFnvLibraryPath();
  if (!library) {
    return std::nullopt;
  }
  MediaPipeHelperRouteConfigInput input;
  input.pythonInterpreterPath = selfPath;
  input.helperScriptPath = scriptMarker;
  input.modelAssetPath = kR4ModelMarker;
  input.nativeFnvLibraryPath = *library;
  return createMediaPipePoseHelperRouteConfig(input);
}

// One withheld-result session: `expected` is ResultTimeout when the
// cumulative opaque total stays within the bound, MalformedMessage when it
// exceeds it.
void expectR4WithheldResult(
    const std::string& selfPath, const char* scriptMarker,
    HelperDiagnosticCategory expected, const std::string& label) {
  const std::optional<HelperSessionConfig> config =
      r4RouteConfig(selfPath, scriptMarker);
  expect(config.has_value(), label + ": factory configuration");
  if (!config) {
    return;
  }
  const TestFrame frame = makeFrame(4, 3);
  HelperProcessSession session(*config);
  bool started = false;
  HelperPoseTrackOutcome outcome;
  std::string outText;
  std::string errText;
  {
    StreamCapture out(std::cout);
    StreamCapture err(std::cerr);
    started = session.start();
    if (started) {
      outcome = session.trackPoseWithFrame(kTsR4First, frame.view);
    }
    outText = out.str();
    errText = err.str();
  }
  expect(started, label + ": starts after 16384 opaque bytes");
  expect(!outcome.ok && isDefaultPoseResult(outcome.result),
         label + ": nothing exposed");
  expect(session.lastDiagnostic() == expected, label + ": category");
  expect(session.state() == HelperSessionState::Failed, label + ": terminal");
  expect(session.timingSnapshot().exchanges == 0, label + ": no timing");
  expect(outText.empty() && errText.empty(), label + ": no parent output");
  stopAfterFailure(session, label);
}

void s21FactoryR4Policy(const std::string& selfPath) {
  HelperSessionConfig generic;
  {
    const std::optional<HelperSessionConfig> config =
        r4RouteConfig(selfPath, kR4AcceptScript);
    expect(config.has_value(), "S21: factory accepts the route paths");
    if (config) {
      // The delayed READY separates the two budgets at runtime.
      expect(generic.readyTimeoutMs < kR4DelayedReadyMs &&
                 kR4DelayedReadyMs < config->readyTimeoutMs,
             "S21: delayed READY lies between the generic and R4 budgets");
      const TestFrame frame = makeFrame(4, 3);
      HelperProcessSession session(*config);
      bool started = false;
      HelperPoseTrackOutcome first;
      HelperPoseTrackOutcome second;
      std::string outText;
      std::string errText;
      {
        StreamCapture out(std::cout);
        StreamCapture err(std::cerr);
        started = session.start();
        if (started) {
          first = session.trackPoseWithFrame(kTsR4First, frame.view);
          second = session.trackPoseWithFrame(kTsR4Second, frame.view);
        }
        outText = out.str();
        errText = err.str();
      }
      expect(started && session.lastDiagnostic() == HelperDiagnosticCategory::None,
             "S21: READY after 2500 ms and 16384 opaque bytes is accepted");
      expect(
          first.ok && first.result.requestId == 1 &&
              first.result.frameTimestampMs == kTsR4First &&
              isObservedFixture(first.result) &&
              first.result.frameAck.sequence == 1 &&
              first.result.frameAck.checksum == frame.checksum,
          "S21: exchange after 65536 cumulative opaque bytes");
      expect(
          second.ok && second.result.requestId == 2 &&
              second.result.detection == RegionDetection::NoDetection &&
              hasNoParts(second.result),
          "S21: later exchange after reaching the bound");
      expect(session.timingSnapshot().exchanges == 2, "S21: two successes");
      expect(outText.empty() && errText.empty(), "S21: no parent output");
      stopAndExpectClean(session, "S21 accept");
    }
  }
  // The same 65536 cumulative bytes with the result withheld: the parent
  // drains everything for the whole result wait and still never exceeds the
  // bound, so the exchange ends as ResultTimeout. One more byte fails closed.
  expectR4WithheldResult(
      selfPath, kR4BoundaryScript, HelperDiagnosticCategory::ResultTimeout,
      "S21 boundary 65536");
  expectR4WithheldResult(
      selfPath, kR4OverflowScript, HelperDiagnosticCategory::MalformedMessage,
      "S21 overflow 65537");
}

// ---------------------------------------------------------------------------
// S22 (#675): a parent stall across the result deadline.
// ---------------------------------------------------------------------------
//
// The result wait reads the pipe only while its deadline is ahead: a complete
// line already in the parent's buffer is accepted whenever it is scanned, and
// no pump starts at or after the deadline. The #616 one-shot stall holds the
// parent between two pumps until the deadline is over, while a second thread
// releases the child's response and observes when it was written.
//
// A response written before the deadline and one written after it leave the
// resumed parent with the same state: a readable pipe and an expired deadline.
// The pipe carries no write time, so accepting the first would also accept the
// second. S22 locks that both stay ResultTimeout, on both platform pumps.

constexpr int kHeldResultTimeoutMs = 600;
constexpr int kHeldStallMs = 1500;
constexpr int kHeldAttempts = 3;
// The session clock is truncated to whole milliseconds.
constexpr int kHeldClockMarginMs = 1;

using lvk::tracker::HelperSessionTimingSnapshot;
using lvk::tracker::test_seam::resultWaitStallArmedForTest;
using lvk::tracker::test_seam::ResultWaitStallMode;
using lvk::tracker::test_seam::setNextResultWaitStall;

class MarkerDirectory {
 public:
  MarkerDirectory() {
    std::error_code error;
    const std::filesystem::path root =
        std::filesystem::temp_directory_path(error);
    for (int i = 0; !error && !created_ && i < 100; ++i) {
      path_ = root /
          ("lvk-pose-session-smoke-" +
           std::to_string(
               std::chrono::steady_clock::now().time_since_epoch().count()));
      created_ = std::filesystem::create_directory(path_, error);
    }
  }
  ~MarkerDirectory() {
    if (created_) {
      std::error_code ignored;
      std::filesystem::remove(path_ / kReleaseMarker, ignored);
      std::filesystem::remove(path_ / kWrittenMarker, ignored);
      std::filesystem::remove(path_, ignored);
    }
  }
  MarkerDirectory(const MarkerDirectory&) = delete;
  MarkerDirectory& operator=(const MarkerDirectory&) = delete;
  bool created() const { return created_; }
  const std::filesystem::path& path() const { return path_; }

 private:
  std::filesystem::path path_;
  bool created_ = false;
};

enum class HeldOrder {
  BufferedBeforeDeadline,  // read into the parent's buffer, then the stall
  WrittenBeforeDeadline,   // stall, then written while the deadline is ahead
  WrittenAfterDeadline,    // stall, then written once the deadline is over
};

struct HeldExchange {
  // The intended order was observed on this attempt, not merely requested.
  bool ordered = false;
  bool released = false;  // the child was released by stop()
  HelperPoseTrackOutcome outcome;
  HelperSessionState state = HelperSessionState::NotStarted;
  HelperDiagnosticCategory diagnostic = HelperDiagnosticCategory::None;
  HelperSessionTimingSnapshot timing;
};

HeldExchange attemptHeldExchange(
    const std::string& selfPath, long long ts, HeldOrder order) {
  using Clock = std::chrono::steady_clock;
  using std::chrono::milliseconds;
  HeldExchange held;
  const TestFrame frame = makeFrame(4, 3);
  const MarkerDirectory markers;
  HelperSessionConfig config = poseConfig(selfPath);
  config.exactArguments.push_back(markers.path().string());
  config.resultTimeoutMs = kHeldResultTimeoutMs;
  HelperProcessSession session(config);
  if (!markers.created() || !session.start()) {
    return held;
  }

  const bool buffered = order == HeldOrder::BufferedBeforeDeadline;
  setNextResultWaitStall(
      buffered ? ResultWaitStallMode::AfterCompleteLineBuffered
               : ResultWaitStallMode::AfterFirstPump,
      kHeldStallMs);
  // The result wait starts after `begin`, so its deadline is not before
  // begin + timeout and its stall does not end before begin + stall.
  const Clock::time_point begin = Clock::now();
  const Clock::time_point stallEnd = begin + milliseconds(kHeldStallMs);
  const Clock::time_point earliestDeadline =
      begin + milliseconds(kHeldResultTimeoutMs - kHeldClockMarginMs);
  bool ordered = false;  // read only after the join
  std::thread controller([&] {
    const auto awaitStall = [&] {
      while (resultWaitStallArmedForTest()) {
        if (Clock::now() >= stallEnd) {
          return false;
        }
        std::this_thread::sleep_for(milliseconds(1));
      }
      return true;
    };
    if (!buffered && !awaitStall()) {
      return;
    }
    if (order == HeldOrder::WrittenAfterDeadline) {
      // The stalled wait started before now, so this is past its deadline.
      std::this_thread::sleep_for(
          milliseconds(kHeldResultTimeoutMs + kHeldClockMarginMs));
    }
    if (!setMarker(markers.path() / kReleaseMarker) ||
        !awaitMarker(markers.path() / kWrittenMarker, stallEnd) ||
        (buffered && !awaitStall())) {
      return;
    }
    ordered = Clock::now() <
        (order == HeldOrder::WrittenAfterDeadline ? stallEnd
                                                  : earliestDeadline);
  });
  held.outcome = session.trackPoseWithFrame(ts, frame.view);
  controller.join();
  setNextResultWaitStall(ResultWaitStallMode::None, 0);
  held.ordered = ordered;
  held.state = session.state();
  held.diagnostic = session.lastDiagnostic();
  held.timing = session.timingSnapshot();
  session.stop();
  held.released = !session.testOnlyDirectlyOwnsChild();
  return held;
}

// Repeats only an attempt whose order the scheduler prevented. The first
// attempt with the intended order is the one that is judged.
HeldExchange runHeldExchange(
    const std::string& selfPath, long long ts, HeldOrder order,
    const std::string& label) {
  HeldExchange held;
  for (int i = 0; i < kHeldAttempts && !held.ordered; ++i) {
    held = attemptHeldExchange(selfPath, ts, order);
  }
  expect(held.ordered, label + ": intended order observed");
  expect(held.released, label + ": child released");
  return held;
}

void expectExpiredUnread(const HeldExchange& held, const std::string& label) {
  expect(
      !held.outcome.ok && isDefaultPoseResult(held.outcome.result),
      label + ": nothing accepted");
  expect(
      held.state == HelperSessionState::Failed &&
          held.diagnostic == HelperDiagnosticCategory::ResultTimeout,
      label + ": ResultTimeout, terminal");
  expect(
      held.timing.hasResultTimeout && held.timing.exchanges == 0 &&
          held.timing.overshootMs > 0 &&
          held.timing.maxGapMs >= held.timing.overshootMs,
      label + ": the stall is recorded as overshoot, no success counted");
}

void s22ResultDeadlineBoundary(const std::string& selfPath) {
  const HeldExchange buffered = runHeldExchange(
      selfPath, kTsHeldResult, HeldOrder::BufferedBeforeDeadline,
      "S22 buffered");
  expect(
      buffered.outcome.ok && buffered.outcome.result.requestId == 1 &&
          buffered.outcome.result.detection == RegionDetection::Observed,
      "S22 buffered: accepted");
  expect(
      buffered.state == HelperSessionState::Running &&
          buffered.diagnostic == HelperDiagnosticCategory::None,
      "S22 buffered: session keeps running");
  expect(
      !buffered.timing.hasResultTimeout && buffered.timing.exchanges == 1 &&
          buffered.timing.maxWaitMs >
              static_cast<unsigned long long>(kHeldResultTimeoutMs),
      "S22 buffered: the accepted wait outlasted its deadline");

  expectExpiredUnread(
      runHeldExchange(
          selfPath, kTsHeldResult, HeldOrder::WrittenBeforeDeadline,
          "S22 in pipe before deadline"),
      "S22 in pipe before deadline");
  expectExpiredUnread(
      runHeldExchange(
          selfPath, kTsHeldResult, HeldOrder::WrittenAfterDeadline,
          "S22 written after deadline"),
      "S22 written after deadline");
  expectExpiredUnread(
      runHeldExchange(
          selfPath, kTsHeldPartial, HeldOrder::WrittenBeforeDeadline,
          "S22 partial"),
      "S22 partial");
  // Unread input is never classified: not MalformedMessage.
  expectExpiredUnread(
      runHeldExchange(
          selfPath, kTsHeldMalformed, HeldOrder::WrittenBeforeDeadline,
          "S22 malformed"),
      "S22 malformed");
}

int runSessionCases(const std::string& selfPath) {
  if (selfPath.empty()) {
    std::cerr << "[pose-session-smoke] could not resolve its own executable\n";
    return 1;
  }
  s01FaceDefaultUnchanged(selfPath);
  s02PoseReadyIdentity(selfPath);
  s03InvalidResultKind(selfPath);
  s04InconsistentIdentity(selfPath);
  s05PoseRequiresFrames(selfPath);
  s06FaceReceivesPose(selfPath);
  s07PoseReceivesFace(selfPath);
  s08ValidExchange(selfPath);
  s09OutcomeSequence(selfPath);
  s10Identity(selfPath);
  s11FrameAckShape(selfPath);
  s12FrameAckValues(selfPath);
  s13RejectionIsTerminal(selfPath);
  s14ResultTimeout(selfPath);
  s15GracefulStop(selfPath);
  s16NoTimingOnRejection(selfPath);
  s17WrongKindInvocation(selfPath);
  s18RequestIdExhaustion(selfPath);
  s19SentinelHygiene(selfPath);
  s21FactoryR4Policy(selfPath);
  s22ResultDeadlineBoundary(selfPath);
  if (gFailures != 0) {
    std::cerr << "[pose-session-smoke] " << gFailures
              << " assertion(s) failed.\n";
    return 1;
  }
  std::cout << "[pose-session-smoke] ok cases=21 checks=" << gChecks << "\n";
  return 0;
}

// ---------------------------------------------------------------------------
// S20: actual E4a helper (fake NumPy/MediaPipe, real native FNV library).
// ---------------------------------------------------------------------------

bool correlatedWithFrame(
    const HelperPoseTrackOutcome& outcome, std::uint64_t requestId,
    long long frameTimestampMs, const TestFrame& frame) {
  return outcome.ok && outcome.result.requestId == requestId &&
      outcome.result.frameTimestampMs == frameTimestampMs &&
      outcome.result.frameAck.sequence == requestId &&
      outcome.result.frameAck.payloadBytes == frame.bytes.size() &&
      outcome.result.frameAck.checksum == frame.checksum;
}

// One full S20 session (observed, partialObserved, noDetection, STOP) with
// the given configuration.
void runS20Session(const HelperSessionConfig& config, const std::string& label) {
  const TestFrame frame = makeFrame(8, 6);
  HelperProcessSession session(config);
  expect(session.start() && session.state() == HelperSessionState::Ready,
         label + ": real Pose helper reaches READY");
  const auto observed = session.trackPoseWithFrame(1000, frame.view);
  expect(
      observed.ok && observed.result.detection == RegionDetection::Observed &&
          sameDirection(observed.result.parts[0], 1.0, 0.0, 0.0) &&
          sameDirection(observed.result.parts[1], 0.0, -1.0, 0.0) &&
          sameDirection(observed.result.parts[2], 0.0, -1.0, 0.0) &&
          sameDirection(observed.result.parts[3], 0.0, -1.0, 0.0) &&
          sameDirection(observed.result.parts[4], 0.0, -1.0, 0.0),
      label + ": observed exchange");
  expect(
      correlatedWithFrame(observed, 1, 1000, frame) &&
          observed.result.frameAck.payloadBytes == 144 &&
          observed.result.inferenceMs.has_value(),
      label + ": observed correlation (real native checksum)");
  const auto partial = session.trackPoseWithFrame(1033, frame.view);
  expect(
      partial.ok &&
          partial.result.detection == RegionDetection::PartialObserved &&
          sameDirection(partial.result.parts[0], 1.0, 0.0, 0.0) &&
          !partial.result.parts[1] && !partial.result.parts[2] &&
          sameDirection(partial.result.parts[3], 0.0, -1.0, 0.0) &&
          sameDirection(partial.result.parts[4], 0.0, -1.0, 0.0),
      label + ": partialObserved exchange (no retained parts)");
  expect(correlatedWithFrame(partial, 2, 1033, frame),
         label + ": partialObserved correlation");
  const auto none = session.trackPoseWithFrame(1066, frame.view);
  expect(
      none.ok && none.result.detection == RegionDetection::NoDetection &&
          hasNoParts(none.result),
      label + ": noDetection exchange (no retained parts)");
  expect(correlatedWithFrame(none, 3, 1066, frame),
         label + ": noDetection correlation");

  const auto timing = session.timingSnapshot();
  const auto saturated = [](const HelperPoseTrackOutcome& outcome) {
    return lvk::tracker::saturateHelperTimingDouble(
        outcome.result.inferenceMs.value_or(0.0));
  };
  unsigned long long maxInference = saturated(observed);
  if (saturated(partial) > maxInference) {
    maxInference = saturated(partial);
  }
  if (saturated(none) > maxInference) {
    maxInference = saturated(none);
  }
  expect(
      timing.exchanges == 3 && !timing.hasResultTimeout &&
          timing.lastInferenceMs == saturated(none) &&
          timing.maxInferenceMs == maxInference &&
          timing.lastWaitMs <= timing.maxWaitMs,
      label + ": timing accounting");
  expect(session.lastDiagnostic() == HelperDiagnosticCategory::None,
         label + ": no diagnostic");
  session.stop();
  expect(
      session.state() == HelperSessionState::Stopped &&
          session.shutdownDiagnostic() == HelperDiagnosticCategory::None,
      label + ": graceful STOP");
  expect(!session.testOnlyDirectlyOwnsChild(), label + ": child released");
}

int runS20(
    const std::string& python, const std::string& fixture,
    const std::string& modelMarker) {
  const std::optional<std::string> library =
      lvk::tracker::resolveMediaPipeHelperNativeFnvLibraryPath();
  if (!library) {
    std::cerr << "[pose-session-smoke] S20: native library path unresolved\n";
    return 1;
  }
  // E4c: the configuration comes only from the actual Pose route factory.
  MediaPipeHelperRouteConfigInput input;
  input.pythonInterpreterPath = python;
  input.helperScriptPath = fixture;
  input.modelAssetPath = modelMarker;
  input.nativeFnvLibraryPath = *library;
  const std::optional<HelperSessionConfig> config =
      createMediaPipePoseHelperRouteConfig(input);
  if (!config) {
    std::cerr << "[pose-session-smoke] S20: Pose route factory rejected the "
                 "qualification paths\n";
    return 1;
  }
  expect(
      config->resultKind == HelperResultKind::Pose &&
          config->transportLane == CleanupLane::UpperBody &&
          config->expectedReadySource == kMediaPipePoseLandmarkerReadySource &&
          config->stderrPolicy == HelperStderrPolicy::BoundedOpaqueDiscard &&
          config->readyTimeoutMs == 10000 &&
          config->invocationMode == HelperInvocationMode::ExactArguments,
      "S20: factory selected the Pose route policy");

  // Primary witness: the factory configuration, unmodified.
  runS20Session(*config, "S20 factory");

  // Continuity with E4b's S20, derived from the factory result: the strict
  // stderr policy shows that the E4a helper itself still writes only
  // "[helper] "-prefixed diagnostics on this path. Not the primary witness.
  HelperSessionConfig strictContinuity = *config;
  strictContinuity.stderrPolicy = HelperStderrPolicy::StrictPrefixedDiagnostics;
  runS20Session(strictContinuity, "S20 strict continuity");

  if (gFailures != 0) {
    std::cerr << "[pose-session-smoke] S20: " << gFailures
              << " assertion(s) failed.\n";
    return 1;
  }
  std::cout << "[pose-session-smoke] s20 ok route=factory exchanges=3 "
               "strict-continuity=ok\n";
  return 0;
}

}  // namespace

int main(int argc, char** argv) {
  if (argc == 3 && std::string(argv[1]) == kChildArg) {
    return runChild(argv[2]);
  }
  if (argc == 4 && std::string(argv[1]) == kChildArg) {
    return runChild(argv[2], argv[3]);  // S22: with a marker directory
  }
  if (argc == 5 && std::string(argv[1]) == kS20Arg) {
    return runS20(argv[2], argv[3], argv[4]);
  }
  // S21 child: the exact argv shape the Pose route factory produces.
  if (argc == 7 && std::string(argv[1]) == "-B") {
    return runR4RouteChild(argv);
  }
  if (argc != 1) {
    std::cerr << "[pose-session-smoke] unknown arguments\n";
    return 1;
  }
  return runSessionCases(selfExecutablePath());
}
