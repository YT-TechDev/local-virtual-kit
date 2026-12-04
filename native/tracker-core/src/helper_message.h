#pragma once

#include "helper_tracking_result.h"
#include "region_observation.h"

#include <array>
#include <cstddef>
#include <cstdint>
#include <optional>
#include <string>

namespace lvk::tracker {

// v0.13.0 reusable Native Core helper IPC message boundary (#533).
//
// This is the single strict, dependency-free parser for the private, newline-
// delimited helper contract used by the reusable production helper session
// (helper_process_session.*). It is Native Core-internal: the parsed result is
// mapped into MotionFrame by createTrackingSampleFromHelperResult, is NOT
// MotionFrame, and is NOT part of packages/motion-protocol. It adds no JSON
// dependency.
//
// The smoke-only helper_runtime_smoke.cpp keeps its established substring-based
// parser unchanged: those H2 smoke checkers assert its specific tolerant
// behavior and diagnostic strings, so reusing this stricter parser there would
// change smoke semantics. This strict parser is therefore the production/session
// parser only (documented in the PR).

// One explicit maximum size (bytes) for a single newline-delimited helper
// message line on any private helper stream (parent->child stdin control lines,
// child->parent stdout lifecycle/result lines, child->parent stderr
// diagnostics). The session enforces this bound WHILE accumulating a partial
// line, so a pathological unterminated line can never grow a read buffer without
// bound. It sits comfortably above the compact result envelope (a few hundred
// bytes) and below any multi-KB payload, so an oversized line is genuinely
// rejected.
constexpr std::size_t kHelperMaxLineBytes = 2048;

// v0.13.0 (#556): the exact, approved private helper "ready" source
// identities. The synthetic route is the existing default; the MediaPipe
// route is opt-in through HelperSessionConfig::expectedReadySource (#557).
// No other source value is ever accepted -- no wildcard, prefix, substring,
// case-folded, whitespace-trimmed, or arbitrary configured value.
inline constexpr char kSyntheticHelperReadySource[] = "synthetic-helper";
inline constexpr char kMediaPipeFaceLandmarkerReadySource[] =
    "mediapipe-face-landmarker";
// v0.16.0 Phase E / E4b (Phase C R2): the private Pose helper identity. It is
// valid only for a session configured with HelperResultKind::Pose (see
// helper_process_session.h); it authorizes no production launch route.
inline constexpr char kMediaPipePoseLandmarkerReadySource[] =
    "mediapipe-pose-landmarker";

enum class HelperLineType {
  Ready,
  Result,
  Stopping,
  Stopped,
  Unknown,
};

// Result of scanning a bounded newline-delimited line out of an accumulation
// buffer. Oversized is reported as soon as the un-terminated run exceeds
// kHelperMaxLineBytes (i.e. during accumulation, before any newline arrives),
// so a pathological unterminated line can never grow a read buffer without
// bound.
enum class HelperLineScan {
  Line,
  NeedMore,
  Oversized,
};

// Extracts one bounded line (content only, trailing "\r" stripped) from the
// front of `buffer`, erasing it through the newline. Returns:
//   - Line: a complete line no longer than kHelperMaxLineBytes was extracted;
//   - NeedMore: no newline yet and the buffered run is within the bound;
//   - Oversized: the line content exceeds kHelperMaxLineBytes (whether or not a
//     newline has arrived) -- caller must reject and stop reading.
HelperLineScan scanBoundedLine(std::string& buffer, std::string& lineOut);

// Transport-level result envelope for the session request/result exchange. The
// requestId correlates a result with the outstanding request; requestId and
// frameTimestampMs are helper-IPC-internal transport concerns and never enter
// MotionFrame or HelperTrackingResult. The payload is the unchanged Native
// Core-internal result mapped by createTrackingSampleFromHelperResult.
struct ParsedHelperResult {
  std::uint64_t requestId = 0;
  long long frameTimestampMs = 0;
  HelperTrackingResult payload;
};

// Classify a helper stdout line by its "type" field using the strict parser.
// Returns Unknown for any malformed line or unrecognized/absent type.
HelperLineType classifyHelperLine(const std::string& line);

// True only for the exact three approved ready source identities
// (kSyntheticHelperReadySource / kMediaPipeFaceLandmarkerReadySource /
// kMediaPipePoseLandmarkerReadySource). No wildcard, prefix, substring,
// case-folded, or whitespace-trimmed match.
bool isSupportedHelperReadySource(const std::string& source);

// Strictly parse a "ready" lifecycle line against an explicit expected
// source. Requires an object with exactly a recognized shape: type=="ready",
// schemaVersion==1, and source==expectedSource. `expectedSource` itself must
// be one of the approved identities (see isSupportedHelperReadySource);
// an unsupported expected source is rejected before the line is even
// inspected. Returns false + reason on any deviation. Reasons are bounded and
// generic ("invalid expected ready source", "unexpected ready source", or an
// existing structural reason) and never include the expected or received
// source text.
bool parseHelperReadyLine(
    const std::string& line,
    const std::string& expectedSource,
    std::string& reason);

// Strictly parse a "ready" lifecycle line against the default synthetic
// route. Equivalent to parseHelperReadyLine(line, kSyntheticHelperReadySource,
// reason); preserves every existing caller's default behavior.
bool parseHelperReadyLine(const std::string& line, std::string& reason);

// Strictly parse a "stopped" lifecycle line: type=="stopped" and
// schemaVersion==1. Returns false + reason on any deviation.
bool parseHelperStoppedLine(const std::string& line, std::string& reason);

// Strictly parse a session "result" envelope line and its tracking payload.
// Requires type=="result", exact schemaVersion==1, a non-negative integer
// requestId, an integer frameTimestampMs, and a complete tracking payload
// (status, confidence, faceRotation{pitch,yaw,roll}, eyes{leftOpen,rightOpen},
// mouth{open,smile}; optional diag{inferenceMs}). All numeric payload fields
// must be finite: a non-finite (NaN/Infinity) value REJECTS the result (it never
// becomes a neutralized tracking sample). Finite out-of-range values are left
// for createTrackingSampleFromHelperResult to clamp. The payload timestampMs is
// set from the echoed frameTimestampMs. Returns false + reason on any deviation.
bool parseHelperResultEnvelope(
    const std::string& line, ParsedHelperResult& out, std::string& reason);

// v0.13.0 (#534): transport-level acknowledgement for the private frame pipe.
// Present only in the result envelope of a frame-mode exchange; the #533
// result-only envelope never carries it. sequence/payloadBytes/checksum are
// helper-IPC-internal transport concerns, exactly like requestId and
// frameTimestampMs: they never enter MotionFrame or HelperTrackingResult.
struct ParsedFrameAck {
  std::uint64_t sequence = 0;
  std::uint64_t payloadBytes = 0;
  std::uint32_t checksum = 0;
};

// Strictly parses the required "frameAck" sub-object from a session result
// line: { "sequence": <uint>, "payloadBytes": <uint>, "checksum": <uint> }.
// Returns false + reason if the "frameAck" object is absent or any of its
// three fields is missing, non-integer, negative, or (for checksum) out of
// 32-bit range. Only used by frame-transport sessions; never affects the
// #533 result-only parse path.
bool parseHelperFrameAck(
    const std::string& line, ParsedFrameAck& out, std::string& reason);

// ---------------------------------------------------------------------------
// v0.16.0 Phase E / E4b (Phase C R3, Phase D-R1 section 5.3 Option A): the private
// Pose result envelope. Native Core-internal and dormant (AL-0): never
// MotionFrame, never published, and selected only by a session configured
// with HelperResultKind::Pose.
// ---------------------------------------------------------------------------

// One validated, transport-correlatable Pose result. It carries only the
// helper-reported content and transport identity: no capture identity, lane
// generation, completion time, or freshness (those belong to the later lane
// worker, E5). An absent part is an empty optional; NoDetection carries no
// values. inferenceMs is diagnostic-only and never public freshness.
struct ParsedPoseResult {
  std::uint64_t requestId = 0;
  long long frameTimestampMs = 0;
  // Observed, PartialObserved, or NoDetection once accepted; None only in a
  // default (never accepted) value.
  RegionDetection detection = RegionDetection::None;
  // Indexed by UpperBodyPart (region_observation.h).
  std::array<std::optional<UnitDirection3>, kUpperBodyPartCount> parts{};
  ParsedFrameAck frameAck;
  std::optional<double> inferenceMs;
};

// Strictly parse one private "poseResult" line (content only, no LF). Applies
// Phase D-R1 PV-1 to PV-12 in order, except the comparisons against the
// outstanding request and frame, which correlatePoseResult() performs:
//   PV-1  content <= kHelperMaxLineBytes, checked before parsing;
//   PV-2  the existing strict grammar (duplicate keys at every level; no
//         arrays, null, booleans, or \u escapes);
//   PV-3  top-level object with exactly the required keys {type,
//         schemaVersion, requestId, frameTimestampMs, outcome, frameAck} and
//         optional {parts, diag}; any other key is rejected;
//   PV-4  type == "poseResult"; schemaVersion is the integer 1;
//   PV-5  requestId is an integer in [1, INT64_MAX];
//   PV-6  frameTimestampMs is a signed 64-bit integer;
//   PV-7  outcome in {observed, partialObserved, noDetection};
//   PV-8  noDetection <=> parts absent; observed <=> exactly five parts;
//         partialObserved <=> one to four parts; names in the closed set;
//   PV-9  each part is an object with exactly {x, y, z}, each a finite
//         number, satisfying V-DIR (isValidUnitDirection);
//   PV-10 V-HEMI (shoulderLine.x > 0) and V-DEP (forearm needs the same-side
//         upper arm);
//   PV-11 frameAck has exactly {sequence, payloadBytes, checksum}: integers in
//         the existing non-negative signed 64-bit domain, checksum <=
//         4294967295;
//   PV-12 diag, if present, is an object with keys within {inferenceMs};
//         inferenceMs, if present, is a finite number.
// Directions are never clamped, normalized, repaired, or sign-flipped.
//
// On success, `out` receives the complete result. On failure, `out` is reset
// to a default-constructed value, so neither a partially validated result nor
// a previous result is ever observable. `reason` is a fixed, bounded string
// naming the first failing rule ("PV-n: ..."); it never contains any text from
// the input line.
bool parsePoseResultEnvelope(
    const std::string& line, ParsedPoseResult& out, std::string& reason);

// The outstanding exchange a parsed Pose result must match. payloadBytes and
// checksum are the values Native Core actually sent (its own FNV-1a32 of the
// original BGR24 payload).
struct PoseResultExpectation {
  std::uint64_t requestId = 0;
  long long frameTimestampMs = 0;
  std::uint64_t payloadBytes = 0;
  std::uint32_t checksum = 0;
};

enum class PoseResultCorrelation {
  Match,
  // requestId or frameTimestampMs differs from the outstanding request
  // (PV-5/PV-6 correlation; the session reports MalformedMessage).
  IdentityMismatch,
  // The structurally valid frameAck does not match the outstanding frame:
  // sequence != requestId, or payloadBytes/checksum differ from what was sent
  // (PV-11 correlation; the session reports FrameAckMismatch).
  FrameAckMismatch,
};

// Pure comparison of a successfully parsed result against the outstanding
// exchange. Identity is checked before the frame acknowledgement.
PoseResultCorrelation correlatePoseResult(
    const ParsedPoseResult& result, const PoseResultExpectation& expected);

}  // namespace lvk::tracker
