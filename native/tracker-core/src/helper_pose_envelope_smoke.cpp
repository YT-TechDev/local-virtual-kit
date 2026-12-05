// v0.16.0 Phase E / E4b: private Pose result envelope parser qualification.
//
// Standalone, synthetic-only executable that drives the production
// parsePoseResultEnvelope() / correlatePoseResult() (helper_message.cpp)
// directly on hand-built lines. It spawns no process, opens no camera, reads
// no stdin, and emits no MotionFrame.
//
// Default mode (no arguments) runs, against an independent expected-result
// table:
//   - the Phase D-R1 section 7.1 fixtures PP1-PP3 and PN0-PN19, exactly;
//   - PV-1 to PV-12 boundary tables (outcomes, every part subset, keys,
//     types, duplicates, grammar tokens, integer domains, checksums,
//     non-finite values, component and norm boundaries, V-HEMI, diag);
//   - output commitment (no stale or partial values) and reason hygiene;
//   - bounded line framing (scanBoundedLine) with Pose lines;
//   - agreement with the E3 content predicate (isWellFormedUpperBodyContent);
//   - a pinned Face parser corpus whose expectations were recorded from the
//     pre-E4b baseline parser (ade4efc) and must never change.
// On success stdout is exactly one summary line and stderr is empty.
//
// Parity mode ("--pose-parity <case> <line> [<case> <line> ...]") parses
// lines composed by the real E4a Python composer (test fixture
// pose_helper_session_fixture.py --emit-parity-lines) and checks every parsed
// field against this file's own expected table. Lines are never echoed.

#include "helper_message.h"
#include "region_observation.h"

#include <cmath>
#include <cstddef>
#include <cstdint>
#include <iostream>
#include <limits>
#include <optional>
#include <string>
#include <vector>

namespace {

using lvk::tracker::correlatePoseResult;
using lvk::tracker::HelperLineScan;
using lvk::tracker::isValidUnitDirection;
using lvk::tracker::isWellFormedUpperBodyContent;
using lvk::tracker::kHelperMaxLineBytes;
using lvk::tracker::kUpperBodyPartCount;
using lvk::tracker::ParsedPoseResult;
using lvk::tracker::parsePoseResultEnvelope;
using lvk::tracker::PoseResultCorrelation;
using lvk::tracker::PoseResultExpectation;
using lvk::tracker::RegionDetection;
using lvk::tracker::scanBoundedLine;
using lvk::tracker::UnitDirection3;
using lvk::tracker::UpperBodyObservation;
using lvk::tracker::UpperBodyPart;

int gFailures = 0;
int gChecks = 0;

// Per-group counters, reported in the summary line.
enum Group { kPp, kPn, kPv, kFraming, kE3, kFace, kGroupCount };
int gGroupChecks[kGroupCount] = {};
Group gGroup = kPp;

void expect(bool condition, const std::string& label) {
  ++gChecks;
  ++gGroupChecks[gGroup];
  if (!condition) {
    // Labels are authored in this file; no input line is ever printed.
    std::cerr << "[pose-envelope-smoke] FAILED: " << label << "\n";
    ++gFailures;
  }
}

constexpr const char* kPartNames[kUpperBodyPartCount] = {
    "shoulderLine", "leftUpperArm", "leftForearm",
    "rightUpperArm", "rightForearm",
};

// --- Line builder -----------------------------------------------------------
//
// Every field is a raw JSON fragment so a test can substitute any token,
// including wrong types. std::nullopt omits the key. The render order matches
// the Phase D-R1 PP1 literal (asserted below).
struct PoseLine {
  std::optional<std::string> type{"\"poseResult\""};
  std::optional<std::string> schemaVersion{"1"};
  std::optional<std::string> requestId{"42"};
  std::optional<std::string> frameTimestampMs{"1400"};
  std::optional<std::string> outcome{"\"partialObserved\""};
  std::optional<std::string> parts;
  std::optional<std::string> frameAck{
      "{\"sequence\":42,\"payloadBytes\":921600,\"checksum\":123456789}"};
  std::optional<std::string> diag{"{\"inferenceMs\":61.250}"};
  std::string extra;  // raw text appended after the last member

  std::string render() const {
    std::string text = "{";
    bool first = true;
    const auto add = [&](const char* key,
                         const std::optional<std::string>& value) {
      if (!value) {
        return;
      }
      if (!first) {
        text += ",";
      }
      first = false;
      text += "\"";
      text += key;
      text += "\":";
      text += *value;
    };
    add("type", type);
    add("schemaVersion", schemaVersion);
    add("requestId", requestId);
    add("frameTimestampMs", frameTimestampMs);
    add("outcome", outcome);
    add("parts", parts);
    add("frameAck", frameAck);
    add("diag", diag);
    text += extra;
    text += "}";
    return text;
  }
};

std::string dir(const char* x, const char* y, const char* z) {
  return std::string("{\"x\":") + x + ",\"y\":" + y + ",\"z\":" + z + "}";
}

std::string member(const char* name, const std::string& value) {
  return std::string("\"") + name + "\":" + value;
}

const std::string kPp1Shoulder = dir("0.998001", "0.049900", "-0.039920");
const std::string kPp1LeftUpper = dir("0.100000", "-0.990000", "0.099000");
const std::string kDown = dir("0.000000", "-1.000000", "0.000000");
const std::string kRight = dir("1.000000", "0.000000", "0.000000");

std::string pp1Parts() {
  return "{" + member("shoulderLine", kPp1Shoulder) + "," +
      member("leftUpperArm", kPp1LeftUpper) + "}";
}

// Valid directions for every part, used when a test needs a part present.
std::string validPart(std::size_t index) {
  return index == 0 ? kRight : kDown;
}

std::string partsFromMask(unsigned mask) {
  std::string text = "{";
  bool first = true;
  for (std::size_t i = 0; i < kUpperBodyPartCount; ++i) {
    if ((mask & (1u << i)) == 0) {
      continue;
    }
    if (!first) {
      text += ",";
    }
    first = false;
    text += member(kPartNames[i], validPart(i));
  }
  return text + "}";
}

PoseLine pp1() {
  PoseLine line;
  line.parts = pp1Parts();
  return line;
}

const char* const kPp1Literal =
    "{\"type\":\"poseResult\",\"schemaVersion\":1,\"requestId\":42,"
    "\"frameTimestampMs\":1400,\"outcome\":\"partialObserved\",\"parts\":{"
    "\"shoulderLine\":{\"x\":0.998001,\"y\":0.049900,\"z\":-0.039920},"
    "\"leftUpperArm\":{\"x\":0.100000,\"y\":-0.990000,\"z\":0.099000}},"
    "\"frameAck\":{\"sequence\":42,\"payloadBytes\":921600,"
    "\"checksum\":123456789},\"diag\":{\"inferenceMs\":61.250}}";

const char* const kPp2Literal =
    "{\"type\":\"poseResult\",\"schemaVersion\":1,\"requestId\":43,"
    "\"frameTimestampMs\":1600,\"outcome\":\"noDetection\",\"frameAck\":{"
    "\"sequence\":43,\"payloadBytes\":921600,\"checksum\":987654321}}";

// Phase D section 8.1 original envelope, joined onto one line (PN0).
const char* const kPn0Literal =
    "{\"type\":\"poseResult\",\"schemaVersion\":1,\"requestId\":42,"
    "\"frameTimestampMs\":1400,\"outcome\":\"partialObserved\",\"parts\":{"
    "\"shoulderLine\":[0.998,0.050,-0.040],\"leftUpperArm\":[0.100,-0.990,"
    "0.099],\"leftForearm\":null,\"rightUpperArm\":null,\"rightForearm\":null},"
    "\"frameAck\":{\"sequence\":42,\"payloadBytes\":921600,"
    "\"checksum\":123456789},\"diag\":{\"inferenceMs\":61.250}}";

// PP3 (Phase D-R1 section 7.1) with a substitutable payloadBytes token. With
// 9223372036854775807 it is the 574-byte parser-domain fixture; with
// 33554432 (the LVKF payload cap) it is the 563-byte composable maximum.
std::string pp3(const char* payloadBytes) {
  const std::string limb = dir("-0.577350", "-0.577350", "-0.577350");
  PoseLine line;
  line.requestId = "9223372036854775807";
  line.frameTimestampMs = "-9223372036854775808";
  line.outcome = "\"observed\"";
  line.parts = "{" + member("shoulderLine",
                            dir("0.577350", "-0.577350", "-0.577350")) +
      "," + member("leftUpperArm", limb) + "," +
      member("leftForearm", limb) + "," + member("rightUpperArm", limb) + "," +
      member("rightForearm", limb) + "}";
  line.frameAck = std::string("{\"sequence\":9223372036854775807,") +
      "\"payloadBytes\":" + payloadBytes + ",\"checksum\":4294967295}";
  line.diag = "{\"inferenceMs\":999999999.999}";
  return line.render();
}

// --- Parse helpers ----------------------------------------------------------

bool isDefault(const ParsedPoseResult& result) {
  if (result.requestId != 0 || result.frameTimestampMs != 0 ||
      result.detection != RegionDetection::None ||
      result.frameAck.sequence != 0 || result.frameAck.payloadBytes != 0 ||
      result.frameAck.checksum != 0 || result.inferenceMs.has_value()) {
    return false;
  }
  for (const auto& part : result.parts) {
    if (part.has_value()) {
      return false;
    }
  }
  return true;
}

// The closed set of reasons the parser may return. Any other text (in
// particular any input text) is a failure.
const char* const kKnownReasons[] = {
    "PV-1: content exceeds the line cap",
    "PV-2: grammar rejected",
    "PV-3: top-level value is not an object",
    "PV-3: missing required key",
    "PV-3: unknown top-level key",
    "PV-4: type is not poseResult",
    "PV-4: schemaVersion is not the integer 1",
    "PV-5: requestId out of domain",
    "PV-6: frameTimestampMs out of domain",
    "PV-7: unknown outcome",
    "PV-8: noDetection with parts",
    "PV-8: parts missing",
    "PV-8: parts is not an object",
    "PV-8: unknown part name",
    "PV-8: outcome and part count disagree",
    "PV-9: part is not an object",
    "PV-9: part keys are not exactly x, y, z",
    "PV-9: component is not a finite number",
    "PV-9: V-DIR",
    "PV-10: V-HEMI",
    "PV-10: V-DEP",
    "PV-11: frameAck is not an object",
    "PV-11: frameAck keys are not exact",
    "PV-11: frameAck value out of domain",
    "PV-12: diag is not an object",
    "PV-12: unknown diag key",
    "PV-12: inferenceMs is not finite",
};

bool isKnownReason(const std::string& reason) {
  for (const char* known : kKnownReasons) {
    if (reason == known) {
      return true;
    }
  }
  return false;
}

// Rejection with an exact first-failing rule ("PV-8" matches "PV-8: ...",
// never "PV-80"). Also proves the output object is reset to default and the
// reason is one of the fixed literals.
void expectReject(
    const std::string& line, const std::string& rule, const std::string& label) {
  ParsedPoseResult out;
  out.requestId = 99;  // pre-populated: must be reset on failure
  out.detection = RegionDetection::Observed;
  out.parts[0] = UnitDirection3{1.0, 0.0, 0.0};
  out.inferenceMs = 5.0;
  std::string reason;
  const bool ok = parsePoseResultEnvelope(line, out, reason);
  expect(!ok, label + ": rejected");
  expect(
      reason.compare(0, rule.size() + 1, rule + ":") == 0,
      label + ": first failing rule " + rule);
  expect(isKnownReason(reason), label + ": reason is a fixed literal");
  expect(isDefault(out), label + ": output reset to default");
}

ParsedPoseResult expectAccept(const std::string& line, const std::string& label) {
  ParsedPoseResult out;
  std::string reason;
  const bool ok = parsePoseResultEnvelope(line, out, reason);
  expect(ok, label + ": accepted");
  return out;
}

bool sameDirection(
    const std::optional<UnitDirection3>& actual, double x, double y, double z) {
  return actual.has_value() && actual->x == x && actual->y == y &&
      actual->z == z;
}

// E3 content probe built in the TEST only (production never constructs an
// UpperBodyObservation in the parser).
bool e3WellFormed(const ParsedPoseResult& result) {
  UpperBodyObservation probe;
  probe.detection = result.detection;
  probe.parts = result.parts;
  return isWellFormedUpperBodyContent(probe);
}

// --- PP1-PP3 ------------------------------------------------------------------

void testPpFixtures() {
  gGroup = kPp;
  expect(pp1().render() == kPp1Literal, "PP1 builder matches the literal");
  expect(std::string(kPp1Literal).size() == 330, "PP1 is 330 bytes");

  {
    const ParsedPoseResult r = expectAccept(kPp1Literal, "PP1");
    expect(r.requestId == 42 && r.frameTimestampMs == 1400, "PP1 identity");
    expect(r.detection == RegionDetection::PartialObserved, "PP1 outcome");
    expect(
        sameDirection(r.parts[0], 0.998001, 0.049900, -0.039920),
        "PP1 shoulderLine");
    expect(
        sameDirection(r.parts[1], 0.100000, -0.990000, 0.099000),
        "PP1 leftUpperArm");
    expect(
        !r.parts[2] && !r.parts[3] && !r.parts[4], "PP1 absent parts empty");
    expect(
        r.frameAck.sequence == 42 && r.frameAck.payloadBytes == 921600 &&
            r.frameAck.checksum == 123456789u,
        "PP1 frameAck");
    expect(r.inferenceMs && *r.inferenceMs == 61.25, "PP1 inferenceMs");
    expect(e3WellFormed(r), "PP1 satisfies the E3 content predicate");
  }
  {
    const ParsedPoseResult r = expectAccept(kPp2Literal, "PP2");
    expect(r.requestId == 43 && r.frameTimestampMs == 1600, "PP2 identity");
    expect(r.detection == RegionDetection::NoDetection, "PP2 outcome");
    bool none = true;
    for (const auto& part : r.parts) {
      none = none && !part.has_value();
    }
    expect(none, "PP2 carries no values");
    expect(
        r.frameAck.sequence == 43 && r.frameAck.payloadBytes == 921600 &&
            r.frameAck.checksum == 987654321u,
        "PP2 frameAck");
    expect(!r.inferenceMs.has_value(), "PP2 has no diag");
    expect(e3WellFormed(r), "PP2 satisfies the E3 content predicate");
  }
  {
    const std::string line = pp3("9223372036854775807");
    expect(line.size() == 574, "PP3 is 574 bytes");
    const ParsedPoseResult r = expectAccept(line, "PP3");
    expect(
        r.requestId == 9223372036854775807ull &&
            r.frameTimestampMs == std::numeric_limits<long long>::min(),
        "PP3 i64-extreme identity");
    expect(r.detection == RegionDetection::Observed, "PP3 outcome");
    expect(
        sameDirection(r.parts[0], 0.577350, -0.577350, -0.577350),
        "PP3 shoulderLine");
    bool limbs = true;
    for (std::size_t i = 1; i < kUpperBodyPartCount; ++i) {
      limbs = limbs &&
          sameDirection(r.parts[i], -0.577350, -0.577350, -0.577350);
    }
    expect(limbs, "PP3 limbs");
    expect(
        r.frameAck.sequence == 9223372036854775807ull &&
            r.frameAck.payloadBytes == 9223372036854775807ull &&
            r.frameAck.checksum == 4294967295u,
        "PP3 frameAck");
    expect(r.inferenceMs && *r.inferenceMs == 999999999.999, "PP3 diag");
    expect(e3WellFormed(r), "PP3 satisfies the E3 content predicate");

    // PP3 is a parser-domain fixture only (Phase D-R2 section 7.1): its
    // payloadBytes can never equal a real LVKF payload (<= 32 MiB), so
    // correlation against any physically possible frame fails.
    PoseResultExpectation real;
    real.requestId = 9223372036854775807ull;
    real.frameTimestampMs = std::numeric_limits<long long>::min();
    real.payloadBytes = 32ull * 1024ull * 1024ull;
    real.checksum = 4294967295u;
    expect(
        correlatePoseResult(r, real) == PoseResultCorrelation::FrameAckMismatch,
        "PP3 cannot correlate with a frame at the LVKF payload cap");
  }
  {
    const std::string line = pp3("33554432");
    expect(line.size() == 563, "composable maximum is 563 bytes");
    const ParsedPoseResult r = expectAccept(line, "composable maximum");
    PoseResultExpectation real;
    real.requestId = 9223372036854775807ull;
    real.frameTimestampMs = std::numeric_limits<long long>::min();
    real.payloadBytes = 33554432ull;
    real.checksum = 4294967295u;
    expect(
        correlatePoseResult(r, real) == PoseResultCorrelation::Match,
        "composable maximum correlates with a frame at the LVKF payload cap");
  }
}

// --- PN0-PN19 -----------------------------------------------------------------

PoseResultExpectation pp1Outstanding() {
  PoseResultExpectation expected;
  expected.requestId = 42;
  expected.frameTimestampMs = 1400;
  expected.payloadBytes = 921600;
  expected.checksum = 123456789u;
  return expected;
}

void testPnFixtures() {
  gGroup = kPn;
  expectReject(kPn0Literal, "PV-2", "PN0 original array/null envelope");

  {
    PoseLine line = pp1();
    line.extra = ",\"extra\":1";
    expectReject(line.render(), "PV-3", "PN1 unknown top-level key");
  }
  {
    PoseLine line = pp1();
    line.parts = "{" + member("shoulderLine", kPp1Shoulder) + "," +
        member("neck", kPp1LeftUpper) + "}";
    expectReject(line.render(), "PV-8", "PN2 unknown part name");
  }
  {
    PoseLine line = pp1();
    line.parts = "{" +
        member(
            "shoulderLine",
            "{\"x\":0.998001,\"y\":0.049900,\"z\":-0.039920,\"w\":0.0}") +
        "," + member("leftUpperArm", kPp1LeftUpper) + "}";
    expectReject(line.render(), "PV-9", "PN3 extra component key");
  }
  {
    PoseLine line = pp1();
    line.outcome = "\"observed\"";
    line.parts = partsFromMask(0x0F);
    expectReject(line.render(), "PV-8", "PN4 observed with 4 parts");
  }
  {
    PoseLine line = pp1();
    line.parts = partsFromMask(0x1F);
    expectReject(line.render(), "PV-8", "PN5 partialObserved with 5 parts");
  }
  {
    PoseLine line = pp1();
    line.outcome = "\"noDetection\"";
    expectReject(line.render(), "PV-8", "PN6 noDetection with parts");
  }
  {
    PoseLine line = pp1();
    line.parts = "{}";
    expectReject(line.render(), "PV-8", "PN7 partialObserved with empty parts");
  }
  {
    PoseLine line = pp1();
    line.parts = "{" +
        member("shoulderLine", dir("-0.998001", "0.049900", "-0.039920")) +
        "," + member("leftUpperArm", kPp1LeftUpper) + "}";
    expectReject(line.render(), "PV-10", "PN8 shoulderLine.x <= 0");
  }
  {
    PoseLine line = pp1();
    line.parts = "{" + member("shoulderLine", kPp1Shoulder) + "," +
        member("leftForearm", kPp1LeftUpper) + "}";
    expectReject(line.render(), "PV-10", "PN9 forearm without upper arm");
  }
  {
    PoseLine line = pp1();
    line.parts = "{" +
        member("shoulderLine", dir("0.000000", "0.000000", "0.000000")) +
        "," + member("leftUpperArm", kPp1LeftUpper) + "}";
    expectReject(line.render(), "PV-9", "PN10 zero vector");
  }
  {
    PoseLine line = pp1();
    line.requestId = "0";
    expectReject(line.render(), "PV-5", "PN11 requestId 0");
  }
  {
    // PN12: a valid PP1 line against an outstanding request 41.
    const ParsedPoseResult r = expectAccept(kPp1Literal, "PN12 line");
    PoseResultExpectation outstanding = pp1Outstanding();
    outstanding.requestId = 41;
    expect(
        correlatePoseResult(r, outstanding) ==
            PoseResultCorrelation::IdentityMismatch,
        "PN12 requestId != outstanding is an identity mismatch");
  }
  {
    PoseLine line = pp1();
    line.frameAck =
        "{\"sequence\":42,\"payloadBytes\":921600,\"checksum\":123456789,"
        "\"extra\":1}";
    expectReject(line.render(), "PV-11", "PN13 extra key in frameAck");
  }
  {
    // PN14: structurally valid frameAck whose sequence != requestId.
    PoseLine line = pp1();
    line.frameAck =
        "{\"sequence\":43,\"payloadBytes\":921600,\"checksum\":123456789}";
    const ParsedPoseResult r = expectAccept(line.render(), "PN14 line");
    expect(
        correlatePoseResult(r, pp1Outstanding()) ==
            PoseResultCorrelation::FrameAckMismatch,
        "PN14 sequence != requestId is a frameAck mismatch");
  }
  {
    PoseLine line = pp1();
    line.diag = "{\"inferenceMs\":61.250,\"gpuMs\":1.0}";
    expectReject(line.render(), "PV-12", "PN15 unknown diag key");
  }
  {
    PoseLine line = pp1();
    line.outcome = "\"occluded\"";
    expectReject(line.render(), "PV-7", "PN16 unknown outcome");
  }
  {
    // PN17: PP1 padded with insignificant whitespace to 2049 bytes. The
    // padding is valid grammar, so the cap is the only defect.
    PoseLine line = pp1();
    const std::size_t base = line.render().size();
    line.extra = std::string(kHelperMaxLineBytes + 1 - base, ' ');
    const std::string text = line.render();
    expect(text.size() == kHelperMaxLineBytes + 1, "PN17 is 2049 bytes");
    expectReject(text, "PV-1", "PN17 content > 2048 bytes");
  }
  {
    PoseLine line = pp1();
    line.extra = ",\"requestId\":42";
    expectReject(line.render(), "PV-2", "PN18 duplicate key");
  }
  {
    PoseLine line = pp1();
    line.requestId = "9223372036854775808";
    expectReject(line.render(), "PV-5", "PN19 requestId 2^63");
  }
}

// --- PV-1 to PV-12 boundary tables ----------------------------------------------

void testOutcomesAndSubsets() {
  gGroup = kPv;
  // Every one of the 31 non-empty part subsets, under every outcome.
  for (unsigned mask = 1; mask <= 0x1F; ++mask) {
    const bool leftDep = (mask & 0x04) == 0 || (mask & 0x02) != 0;
    const bool rightDep = (mask & 0x10) == 0 || (mask & 0x08) != 0;
    const bool vdep = leftDep && rightDep;
    unsigned count = 0;
    for (unsigned bit = 0; bit < 5; ++bit) {
      count += (mask >> bit) & 1u;
    }
    const std::string label = "subset mask " + std::to_string(mask);

    PoseLine observed = pp1();
    observed.outcome = "\"observed\"";
    observed.parts = partsFromMask(mask);
    PoseLine partial = pp1();
    partial.parts = partsFromMask(mask);
    PoseLine none = pp1();
    none.outcome = "\"noDetection\"";
    none.parts = partsFromMask(mask);

    if (count == 5) {
      const ParsedPoseResult r = expectAccept(observed.render(), label + " observed");
      expect(r.detection == RegionDetection::Observed, label + " observed kind");
      expect(e3WellFormed(r), label + " observed E3");
      expectReject(partial.render(), "PV-8", label + " partial with five");
    } else {
      expectReject(observed.render(), "PV-8", label + " observed with fewer");
      if (vdep) {
        const ParsedPoseResult r = expectAccept(partial.render(), label + " partial");
        expect(
            r.detection == RegionDetection::PartialObserved,
            label + " partial kind");
        bool exact = true;
        for (std::size_t i = 0; i < kUpperBodyPartCount; ++i) {
          exact = exact && r.parts[i].has_value() == ((mask & (1u << i)) != 0);
        }
        expect(exact, label + " partial carries exactly the present parts");
        expect(e3WellFormed(r), label + " partial E3");
      } else {
        expectReject(partial.render(), "PV-10", label + " forearm without upper arm");
      }
    }
    expectReject(none.render(), "PV-8", label + " noDetection with parts");
  }

  // noDetection without parts: accepted; the other outcomes require parts.
  {
    PoseLine line = pp1();
    line.outcome = "\"noDetection\"";
    line.parts.reset();
    const ParsedPoseResult r = expectAccept(line.render(), "noDetection");
    expect(r.detection == RegionDetection::NoDetection, "noDetection kind");
  }
  for (const char* outcome : {"\"observed\"", "\"partialObserved\""}) {
    PoseLine line = pp1();
    line.outcome = outcome;
    line.parts.reset();
    expectReject(line.render(), "PV-8", std::string("parts missing for ") + outcome);
  }
  // Outcome vocabulary: case, whitespace, and prefix variants.
  for (const char* outcome :
       {"\"Observed\"", "\"observed \"", "\" observed\"", "\"observedX\"",
        "\"partial\"", "\"no_detection\"", "\"\"", "\"NODETECTION\""}) {
    PoseLine line = pp1();
    line.outcome = outcome;
    expectReject(line.render(), "PV-7", std::string("outcome variant ") + outcome);
  }
  // PV-7 precedes PV-8 (the Phase D-R1 model-defect ordering).
  {
    PoseLine line = pp1();
    line.outcome = "\"occluded\"";
    line.parts = "{" + member("unknownPart", kDown) + "}";
    expectReject(line.render(), "PV-7", "unknown outcome before unknown part");
  }
}

void testKeys() {
  gGroup = kPv;
  // Missing each required top-level key.
  {
    PoseLine line = pp1();
    line.type.reset();
    expectReject(line.render(), "PV-3", "missing type");
  }
  {
    PoseLine line = pp1();
    line.schemaVersion.reset();
    expectReject(line.render(), "PV-3", "missing schemaVersion");
  }
  {
    PoseLine line = pp1();
    line.requestId.reset();
    expectReject(line.render(), "PV-3", "missing requestId");
  }
  {
    PoseLine line = pp1();
    line.frameTimestampMs.reset();
    expectReject(line.render(), "PV-3", "missing frameTimestampMs");
  }
  {
    PoseLine line = pp1();
    line.outcome.reset();
    expectReject(line.render(), "PV-3", "missing outcome");
  }
  {
    PoseLine line = pp1();
    line.frameAck.reset();
    expectReject(line.render(), "PV-3", "missing frameAck");
  }
  // Extra keys at the top level, including a Face field and a Face-shaped
  // envelope (a Pose session never accepts a Face result).
  for (const char* extra :
       {",\"status\":\"tracking\"", ",\"confidence\":0.5",
        ",\"faceRotation\":{\"pitch\":0.0,\"yaw\":0.0,\"roll\":0.0}",
        ",\"Parts\":{}", ",\"source\":\"x\"", ",\"\":1"}) {
    PoseLine line = pp1();
    line.extra = extra;
    expectReject(line.render(), "PV-3", std::string("extra top-level ") + extra);
  }
  // Part level: missing and extra component keys.
  for (const char* part :
       {"{\"x\":1.0,\"y\":0.0}", "{\"y\":0.0,\"z\":0.0}", "{\"x\":1.0,\"z\":0.0}",
        "{}", "{\"x\":1.0,\"y\":0.0,\"z\":0.0,\"w\":0.0}",
        "{\"x\":1.0,\"y\":0.0,\"Z\":0.0}"}) {
    PoseLine line = pp1();
    line.parts = "{" + member("shoulderLine", part) + "}";
    expectReject(line.render(), "PV-9", std::string("part keys ") + part);
  }
  // frameAck level.
  for (const char* ack :
       {"{\"payloadBytes\":921600,\"checksum\":123456789}",
        "{\"sequence\":42,\"checksum\":123456789}",
        "{\"sequence\":42,\"payloadBytes\":921600}", "{}",
        "{\"sequence\":42,\"payloadBytes\":921600,\"checksum\":123456789,"
        "\"x\":0}"}) {
    PoseLine line = pp1();
    line.frameAck = ack;
    expectReject(line.render(), "PV-11", std::string("frameAck keys ") + ack);
  }
  // diag level.
  for (const char* diag :
       {"{\"inferenceMs\":1.0,\"other\":1.0}", "{\"other\":1.0}",
        "{\"InferenceMs\":1.0}"}) {
    PoseLine line = pp1();
    line.diag = diag;
    expectReject(line.render(), "PV-12", std::string("diag keys ") + diag);
  }
  // Key order is not significant.
  {
    const std::string line =
        "{\"frameAck\":{\"checksum\":123456789,\"payloadBytes\":921600,"
        "\"sequence\":42},\"diag\":{\"inferenceMs\":61.250},\"parts\":{"
        "\"leftUpperArm\":{\"z\":0.099000,\"y\":-0.990000,\"x\":0.100000},"
        "\"shoulderLine\":{\"y\":0.049900,\"x\":0.998001,\"z\":-0.039920}},"
        "\"outcome\":\"partialObserved\",\"frameTimestampMs\":1400,"
        "\"requestId\":42,\"schemaVersion\":1,\"type\":\"poseResult\"}";
    const ParsedPoseResult r = expectAccept(line, "reordered keys");
    expect(
        sameDirection(r.parts[0], 0.998001, 0.049900, -0.039920) &&
            r.frameAck.checksum == 123456789u,
        "reordered keys parse the same values");
  }
}

void testTypes() {
  gGroup = kPv;
  struct Case {
    const char* field;
    const char* token;
    const char* rule;
  };
  const Case cases[] = {
      {"type", "1", "PV-4"},
      {"type", "{}", "PV-4"},
      {"type", "\"result\"", "PV-4"},
      {"type", "\"PoseResult\"", "PV-4"},
      {"type", "\"poseResult \"", "PV-4"},
      {"type", "\"poseresult\"", "PV-4"},
      {"type", "\"poseResultX\"", "PV-4"},
      {"schemaVersion", "\"1\"", "PV-4"},
      {"schemaVersion", "1.0", "PV-4"},
      {"schemaVersion", "1e0", "PV-4"},
      {"schemaVersion", "0", "PV-4"},
      {"schemaVersion", "2", "PV-4"},
      {"schemaVersion", "10", "PV-4"},
      {"schemaVersion", "{}", "PV-4"},
      {"schemaVersion", "99999999999999999999", "PV-4"},
      {"requestId", "\"42\"", "PV-5"},
      {"requestId", "42.0", "PV-5"},
      {"requestId", "42.5", "PV-5"},
      {"requestId", "4.2e1", "PV-5"},
      {"requestId", "{}", "PV-5"},
      {"requestId", "-1", "PV-5"},
      {"requestId", "-9223372036854775808", "PV-5"},
      {"frameTimestampMs", "\"1400\"", "PV-6"},
      {"frameTimestampMs", "1400.0", "PV-6"},
      {"frameTimestampMs", "1.4e3", "PV-6"},
      {"frameTimestampMs", "{}", "PV-6"},
      {"frameTimestampMs", "9223372036854775808", "PV-6"},
      {"frameTimestampMs", "-9223372036854775809", "PV-6"},
      {"outcome", "1", "PV-7"},
      {"outcome", "{}", "PV-7"},
      {"parts", "1", "PV-8"},
      {"parts", "\"shoulderLine\"", "PV-8"},
      {"frameAck", "1", "PV-11"},
      {"frameAck", "\"ack\"", "PV-11"},
      {"diag", "1", "PV-12"},
      {"diag", "\"diag\"", "PV-12"},
  };
  for (const Case& c : cases) {
    PoseLine line = pp1();
    const std::string field = c.field;
    if (field == "type") line.type = c.token;
    if (field == "schemaVersion") line.schemaVersion = c.token;
    if (field == "requestId") line.requestId = c.token;
    if (field == "frameTimestampMs") line.frameTimestampMs = c.token;
    if (field == "outcome") line.outcome = c.token;
    if (field == "parts") line.parts = c.token;
    if (field == "frameAck") line.frameAck = c.token;
    if (field == "diag") line.diag = c.token;
    expectReject(
        line.render(), c.rule, std::string("type ") + c.field + "=" + c.token);
  }
  // A part that is not an object, and non-numeric components.
  for (const char* part : {"1", "\"up\"", "-1.0"}) {
    PoseLine line = pp1();
    line.parts = "{" + member("shoulderLine", part) + "}";
    expectReject(line.render(), "PV-9", std::string("part value ") + part);
  }
  for (const char* x : {"\"1.0\"", "{}", "{\"v\":1.0}"}) {
    PoseLine line = pp1();
    line.parts = "{" + member("shoulderLine", dir(x, "0.0", "0.0")) + "}";
    expectReject(line.render(), "PV-9", std::string("component ") + x);
  }
  // frameAck and diag value types.
  for (const char* ack :
       {"{\"sequence\":\"42\",\"payloadBytes\":921600,\"checksum\":123456789}",
        "{\"sequence\":42,\"payloadBytes\":\"921600\",\"checksum\":123456789}",
        "{\"sequence\":42,\"payloadBytes\":921600,\"checksum\":\"123456789\"}",
        "{\"sequence\":42.0,\"payloadBytes\":921600,\"checksum\":123456789}",
        "{\"sequence\":42,\"payloadBytes\":921600.0,\"checksum\":123456789}",
        "{\"sequence\":42,\"payloadBytes\":921600,\"checksum\":1.0}",
        "{\"sequence\":{},\"payloadBytes\":921600,\"checksum\":123456789}"}) {
    PoseLine line = pp1();
    line.frameAck = ack;
    expectReject(line.render(), "PV-11", std::string("frameAck type ") + ack);
  }
  for (const char* diag : {"{\"inferenceMs\":\"61.25\"}", "{\"inferenceMs\":{}}"}) {
    PoseLine line = pp1();
    line.diag = diag;
    expectReject(line.render(), "PV-12", std::string("diag type ") + diag);
  }
}

void testGrammar() {
  gGroup = kPv;
  // Duplicate keys at every level.
  {
    PoseLine line = pp1();
    line.extra = ",\"outcome\":\"partialObserved\"";
    expectReject(line.render(), "PV-2", "duplicate top-level outcome");
  }
  {
    PoseLine line = pp1();
    line.parts = "{" + member("shoulderLine", kPp1Shoulder) + "," +
        member("shoulderLine", kPp1Shoulder) + "}";
    expectReject(line.render(), "PV-2", "duplicate part");
  }
  {
    PoseLine line = pp1();
    line.parts = "{" +
        member("shoulderLine", "{\"x\":1.0,\"x\":1.0,\"y\":0.0,\"z\":0.0}") + "}";
    expectReject(line.render(), "PV-2", "duplicate component");
  }
  {
    PoseLine line = pp1();
    line.frameAck =
        "{\"sequence\":42,\"sequence\":42,\"payloadBytes\":921600,"
        "\"checksum\":123456789}";
    expectReject(line.render(), "PV-2", "duplicate frameAck key");
  }
  {
    PoseLine line = pp1();
    line.diag = "{\"inferenceMs\":1.0,\"inferenceMs\":1.0}";
    expectReject(line.render(), "PV-2", "duplicate diag key");
  }
  // Unsupported tokens anywhere, including as unknown-key values (which the
  // tolerant Face parser would otherwise skip).
  for (const char* token : {"true", "false", "null", "[]", "[1.0,0.0,0.0]",
                            "NaN", "Infinity", "-Infinity", "+1", ".5", "1.",
                            "01.5e", "\"\\u0041\"", "\"\\x\""}) {
    PoseLine top = pp1();
    top.extra = std::string(",\"extra\":") + token;
    expectReject(top.render(), "PV-2", std::string("token at top ") + token);
    PoseLine component = pp1();
    component.parts = "{" + member("shoulderLine", dir(token, "0.0", "0.0")) + "}";
    expectReject(
        component.render(), "PV-2", std::string("token as component ") + token);
    PoseLine ack = pp1();
    ack.frameAck =
        std::string("{\"sequence\":42,\"payloadBytes\":921600,\"checksum\":") +
        token + "}";
    expectReject(ack.render(), "PV-2", std::string("token in frameAck ") + token);
    PoseLine diag = pp1();
    diag.diag = std::string("{\"inferenceMs\":") + token + "}";
    expectReject(diag.render(), "PV-2", std::string("token in diag ") + token);
  }
  expectReject(std::string(kPp1Literal) + "x", "PV-2", "trailing garbage");
  expectReject(std::string(kPp1Literal) + "{}", "PV-2", "second object");
  expectReject("", "PV-2", "empty line");
  expectReject("{\"type\":\"poseResult\"", "PV-2", "truncated object");
  expectReject("[]", "PV-2", "top-level array");
  expectReject("1", "PV-3", "top-level number");
  expectReject("\"poseResult\"", "PV-3", "top-level string");
  // Whitespace and a trailing CR are insignificant (existing grammar).
  {
    const std::string spaced =
        " { \"type\" : \"poseResult\" , \"schemaVersion\" : 1 , \"requestId\""
        " : 43 , \"frameTimestampMs\" : 1600 , \"outcome\" : \"noDetection\""
        " , \"frameAck\" : { \"sequence\" : 43 , \"payloadBytes\" : 921600 ,"
        " \"checksum\" : 987654321 } }\r";
    expectAccept(spaced, "insignificant whitespace and trailing CR");
  }
  // Leading-zero integer tokens are inherited from the shared grammar
  // (Phase D-R1 section 5.3.3 integer-domain note): accepted, not changed.
  {
    PoseLine line = pp1();
    line.requestId = "042";
    const ParsedPoseResult r = expectAccept(line.render(), "leading-zero requestId");
    expect(r.requestId == 42, "leading-zero requestId value");
  }
}

void testIntegerDomains() {
  gGroup = kPv;
  {
    PoseLine line = pp1();
    line.requestId = "1";
    line.frameAck = "{\"sequence\":1,\"payloadBytes\":0,\"checksum\":0}";
    const ParsedPoseResult r = expectAccept(line.render(), "minimum requestId");
    expect(
        r.requestId == 1 && r.frameAck.payloadBytes == 0 &&
            r.frameAck.checksum == 0,
        "minimum domain values");
  }
  {
    PoseLine line = pp1();
    line.requestId = "9223372036854775807";
    line.frameTimestampMs = "9223372036854775807";
    const ParsedPoseResult r = expectAccept(line.render(), "maximum identity");
    expect(
        r.requestId == 9223372036854775807ull &&
            r.frameTimestampMs == std::numeric_limits<long long>::max(),
        "maximum identity values");
  }
  for (const char* ts : {"0", "-1", "-9223372036854775808"}) {
    PoseLine line = pp1();
    line.frameTimestampMs = ts;
    expectAccept(line.render(), std::string("frameTimestampMs ") + ts);
  }
  struct AckCase {
    const char* ack;
    bool accept;
  };
  const AckCase acks[] = {
      {"{\"sequence\":42,\"payloadBytes\":921600,\"checksum\":4294967295}", true},
      {"{\"sequence\":42,\"payloadBytes\":921600,\"checksum\":0}", true},
      {"{\"sequence\":0,\"payloadBytes\":921600,\"checksum\":1}", true},
      {"{\"sequence\":42,\"payloadBytes\":9223372036854775807,\"checksum\":1}",
       true},
      {"{\"sequence\":42,\"payloadBytes\":921600,\"checksum\":4294967296}", false},
      {"{\"sequence\":42,\"payloadBytes\":921600,\"checksum\":-1}", false},
      {"{\"sequence\":42,\"payloadBytes\":921600,"
       "\"checksum\":9223372036854775808}",
       false},
      {"{\"sequence\":42,\"payloadBytes\":921600,"
       "\"checksum\":-9223372036854775809}",
       false},
      {"{\"sequence\":-1,\"payloadBytes\":921600,\"checksum\":1}", false},
      {"{\"sequence\":42,\"payloadBytes\":-1,\"checksum\":1}", false},
      {"{\"sequence\":9223372036854775808,\"payloadBytes\":1,\"checksum\":1}",
       false},
      {"{\"sequence\":42,\"payloadBytes\":9223372036854775808,\"checksum\":1}",
       false},
  };
  for (const AckCase& c : acks) {
    PoseLine line = pp1();
    line.frameAck = c.ack;
    const std::string label = std::string("frameAck domain ") + c.ack;
    if (c.accept) {
      expectAccept(line.render(), label);
    } else {
      expectReject(line.render(), "PV-11", label);
    }
  }
}

void testDirections() {
  gGroup = kPv;
  struct Case {
    const char* x;
    const char* y;
    const char* z;
    bool limbValid;  // as a limb (no V-HEMI)
  };
  const Case cases[] = {
      {"1.0", "0.0", "0.0", true},
      {"-1.0", "0.0", "0.0", true},
      {"0.0", "1.0", "0.0", true},
      {"0.0", "-1.0", "0.0", true},
      {"0.0", "0.0", "1.0", true},
      {"0.0", "0.0", "-1.0", true},
      {"1", "0", "0", true},          // integer tokens are numbers
      {"1e0", "0e0", "-0E0", true},   // exponent forms
      {"-0.0", "-1.0", "-0.0", true},  // negative zeros in a limb
      {"1.0005", "0.0", "0.0", false},   // component > 1 (norm in tolerance)
      {"-1.0005", "0.0", "0.0", false},  // component < -1
      {"0.0", "1.0000001", "0.0", false},
      {"0.60054", "0.80072", "0.0", true},   // norm 1.0009
      {"0.60066", "0.80088", "0.0", false},  // norm 1.0011
      {"0.59946", "0.79928", "0.0", true},   // norm 0.9991
      {"0.59934", "0.79912", "0.0", false},  // norm 0.9989
      {"0.0", "0.0", "0.0", false},          // zero vector
      {"0.5", "0.5", "0.5", false},          // norm 0.866
      {"1e999", "0.0", "0.0", false},        // non-finite (parses as inf)
      {"-1e999", "0.0", "0.0", false},
      {"0.0", "1e999", "0.0", false},
      {"1e-999", "1.0", "0.0", true},        // underflow to zero is finite
      {"99999999999999999999", "0", "0", false},  // overflowed integer
  };
  for (const Case& c : cases) {
    PoseLine line = pp1();
    line.parts = "{" + member("shoulderLine", kRight) + "," +
        member("leftUpperArm", dir(c.x, c.y, c.z)) + "}";
    const std::string label =
        std::string("limb (") + c.x + "," + c.y + "," + c.z + ")";
    if (c.limbValid) {
      const ParsedPoseResult r = expectAccept(line.render(), label);
      expect(
          r.parts[1].has_value() && isValidUnitDirection(*r.parts[1]),
          label + " agrees with E3 V-DIR");
    } else {
      expectReject(line.render(), "PV-9", label);
    }
  }
  // Values are never clamped, normalized, or repaired.
  {
    PoseLine line = pp1();
    line.parts = "{" + member("shoulderLine", kRight) + "," +
        member("leftUpperArm", dir("0.60054", "0.80072", "0.0")) + "}";
    const ParsedPoseResult r = expectAccept(line.render(), "unnormalized limb");
    expect(
        sameDirection(r.parts[1], 0.60054, 0.80072, 0.0),
        "limb values are preserved exactly");
  }
  // The exact tolerance edge: acceptance must equal E3 V-DIR on the parsed
  // doubles, whichever way rounding falls.
  for (const char* pair : {"0.6006,0.8008", "0.5994,0.7992", "0.999,0.0",
                           "1.001,0.0", "0.6,0.8"}) {
    const std::string text(pair);
    const std::size_t comma = text.find(',');
    const std::string x = text.substr(0, comma);
    const std::string y = text.substr(comma + 1);
    PoseLine line = pp1();
    line.parts = "{" + member("shoulderLine", kRight) + "," +
        member("leftUpperArm", dir(x.c_str(), y.c_str(), "0.0")) + "}";
    ParsedPoseResult out;
    std::string reason;
    const bool ok = parsePoseResultEnvelope(line.render(), out, reason);
    const UnitDirection3 v{std::stod(x), std::stod(y), 0.0};
    expect(ok == isValidUnitDirection(v), std::string("edge agreement ") + pair);
  }
  // V-HEMI: shoulderLine.x must be strictly positive.
  struct Hemi {
    const char* x;
    const char* y;
    bool accept;
  };
  const Hemi hemis[] = {
      {"0.0", "1.0", false},
      {"-0.0", "1.0", false},
      {"0", "-1", false},
      {"-0.5", "0.866025", false},
      {"-1.0", "0.0", false},
      {"0.01", "0.99995", true},     // below cos(80 deg): producer-only policy
      {"0.173", "0.984921", true},   // just below cos(80 deg)
      {"1e-300", "1.0", true},       // tiny but strictly positive
  };
  for (const Hemi& h : hemis) {
    PoseLine line = pp1();
    line.parts = "{" + member("shoulderLine", dir(h.x, h.y, "0.0")) + "}";
    const std::string label = std::string("V-HEMI x=") + h.x;
    if (h.accept) {
      const ParsedPoseResult r = expectAccept(line.render(), label);
      expect(e3WellFormed(r), label + " E3");
    } else {
      expectReject(line.render(), "PV-10", label);
    }
  }
  // shoulderLine is not required for valid arm observations.
  {
    PoseLine line = pp1();
    line.parts = "{" + member("rightUpperArm", kDown) + "," +
        member("rightForearm", kRight) + "}";
    expectAccept(line.render(), "arms without shoulderLine");
  }
  // Every forbidden forearm dependency, each side independently.
  {
    PoseLine line = pp1();
    line.parts = "{" + member("leftForearm", kDown) + "}";
    expectReject(line.render(), "PV-10", "left forearm alone");
  }
  {
    PoseLine line = pp1();
    line.parts = "{" + member("rightForearm", kDown) + "}";
    expectReject(line.render(), "PV-10", "right forearm alone");
  }
  {
    PoseLine line = pp1();
    line.parts = "{" + member("rightUpperArm", kDown) + "," +
        member("leftForearm", kDown) + "}";
    expectReject(line.render(), "PV-10", "left forearm with right upper arm");
  }
  {
    PoseLine line = pp1();
    line.parts = "{" + member("leftUpperArm", kDown) + "," +
        member("rightForearm", kDown) + "}";
    expectReject(line.render(), "PV-10", "right forearm with left upper arm");
  }
  // PV-9 precedes PV-10.
  {
    PoseLine line = pp1();
    line.parts = "{" + member("shoulderLine", dir("-1.0", "0.0", "0.0")) +
        "," + member("leftForearm", dir("2.0", "0.0", "0.0")) + "}";
    expectReject(line.render(), "PV-9", "V-DIR before V-HEMI and V-DEP");
  }
}

void testDiag() {
  gGroup = kPv;
  {
    PoseLine line = pp1();
    line.diag.reset();
    const ParsedPoseResult r = expectAccept(line.render(), "diag absent");
    expect(!r.inferenceMs.has_value(), "diag absent has no inferenceMs");
  }
  {
    PoseLine line = pp1();
    line.diag = "{}";
    const ParsedPoseResult r = expectAccept(line.render(), "diag empty");
    expect(!r.inferenceMs.has_value(), "empty diag has no inferenceMs");
  }
  for (const char* value : {"0", "-5.0", "0.0004", "1e300", "999999999.999"}) {
    PoseLine line = pp1();
    line.diag = std::string("{\"inferenceMs\":") + value + "}";
    const ParsedPoseResult r =
        expectAccept(line.render(), std::string("finite inferenceMs ") + value);
    expect(
        r.inferenceMs && *r.inferenceMs == std::stod(value),
        std::string("inferenceMs value ") + value);
  }
  for (const char* value : {"1e999", "-1e999"}) {
    PoseLine line = pp1();
    line.diag = std::string("{\"inferenceMs\":") + value + "}";
    expectReject(
        line.render(), "PV-12", std::string("non-finite inferenceMs ") + value);
  }
}

void testOutputCommitment() {
  gGroup = kPv;
  // Repeated parsing into one object never carries stale values.
  ParsedPoseResult out;
  std::string reason;
  expect(
      parsePoseResultEnvelope(pp3("33554432"), out, reason),
      "repeat: observed parse");
  expect(
      parsePoseResultEnvelope(kPp2Literal, out, reason),
      "repeat: noDetection parse");
  bool empty = true;
  for (const auto& part : out.parts) {
    empty = empty && !part.has_value();
  }
  expect(empty, "repeat: no parts inherited from the previous result");
  expect(!out.inferenceMs.has_value(), "repeat: no diag inherited");
  expect(out.requestId == 43, "repeat: identity replaced");

  {
    PoseLine line = pp1();
    line.parts = partsFromMask(0x03);
    line.diag.reset();
    expect(parsePoseResultEnvelope(line.render(), out, reason), "repeat: partial");
    expect(
        out.parts[0] && out.parts[1] && !out.parts[2] && !out.parts[3] &&
            !out.parts[4] && !out.inferenceMs,
        "repeat: partial replaces the part set exactly");
  }

  // A failure late in validation (after parts were parsed) exposes nothing.
  ParsedPoseResult committed;
  expect(
      parsePoseResultEnvelope(kPp1Literal, committed, reason), "late: valid first");
  PoseLine late = pp1();
  late.frameAck =
      "{\"sequence\":42,\"payloadBytes\":921600,\"checksum\":4294967296}";
  expect(
      !parsePoseResultEnvelope(late.render(), committed, reason),
      "late: frameAck failure");
  expect(isDefault(committed), "late: no partial or previous value exposed");
  PoseLine lateDiag = pp1();
  lateDiag.diag = "{\"inferenceMs\":1e999}";
  expect(
      parsePoseResultEnvelope(kPp1Literal, committed, reason) &&
          !parsePoseResultEnvelope(lateDiag.render(), committed, reason) &&
          isDefault(committed),
      "late: diag failure exposes nothing");
}

void testReasonHygiene() {
  gGroup = kPv;
  // Sentinel text in every untrusted position must never reach the reason.
  const std::string sentinel = "LVK_E4B_SENTINEL_7f3a";
  std::vector<std::string> lines;
  {
    PoseLine line = pp1();
    line.type = "\"" + sentinel + "\"";
    lines.push_back(line.render());
  }
  {
    PoseLine line = pp1();
    line.extra = ",\"" + sentinel + "\":1";
    lines.push_back(line.render());
  }
  {
    PoseLine line = pp1();
    line.outcome = "\"" + sentinel + "\"";
    lines.push_back(line.render());
  }
  {
    PoseLine line = pp1();
    line.parts = "{\"" + sentinel + "\":" + kDown + "}";
    lines.push_back(line.render());
  }
  {
    PoseLine line = pp1();
    line.parts = "{\"shoulderLine\":{\"x\":1.0,\"y\":0.0,\"z\":0.0,\"" +
        sentinel + "\":0.0}}";
    lines.push_back(line.render());
  }
  {
    PoseLine line = pp1();
    line.diag = "{\"" + sentinel + "\":1.0}";
    lines.push_back(line.render());
  }
  {
    PoseLine line = pp1();
    line.frameAck = "{\"sequence\":42,\"payloadBytes\":921600,\"checksum\":1,\"" +
        sentinel + "\":1}";
    lines.push_back(line.render());
  }
  {
    PoseLine line = pp1();
    line.extra = ",\"x\":\"" + sentinel + "\\u0041\"";
    lines.push_back(line.render());
  }
  {
    PoseLine line = pp1();
    line.extra = std::string(kHelperMaxLineBytes, ' ') + sentinel;
    lines.push_back(line.render());
  }
  for (std::size_t i = 0; i < lines.size(); ++i) {
    ParsedPoseResult out;
    std::string reason;
    const bool ok = parsePoseResultEnvelope(lines[i], out, reason);
    const std::string label = "sentinel case " + std::to_string(i);
    expect(!ok, label + " rejected");
    expect(reason.find(sentinel) == std::string::npos, label + " reason omits input");
    expect(isKnownReason(reason), label + " reason is a fixed literal");
  }
}

// --- Correlation ----------------------------------------------------------------

void testCorrelation() {
  gGroup = kPv;
  ParsedPoseResult r;
  std::string reason;
  expect(parsePoseResultEnvelope(kPp1Literal, r, reason), "correlation base");
  const PoseResultExpectation base = pp1Outstanding();
  expect(
      correlatePoseResult(r, base) == PoseResultCorrelation::Match,
      "correlation match");
  PoseResultExpectation e = base;
  e.frameTimestampMs = 1401;
  expect(
      correlatePoseResult(r, e) == PoseResultCorrelation::IdentityMismatch,
      "timestamp mismatch");
  e = base;
  e.payloadBytes = 921601;
  expect(
      correlatePoseResult(r, e) == PoseResultCorrelation::FrameAckMismatch,
      "payload mismatch");
  e = base;
  e.checksum = 123456788u;
  expect(
      correlatePoseResult(r, e) == PoseResultCorrelation::FrameAckMismatch,
      "checksum mismatch");
  e = base;
  e.requestId = 41;
  e.checksum = 1;
  expect(
      correlatePoseResult(r, e) == PoseResultCorrelation::IdentityMismatch,
      "identity is checked before the frameAck");
  // sequence must equal the outstanding request id, not merely the echoed id.
  PoseLine line = pp1();
  line.requestId = "41";
  line.frameAck = "{\"sequence\":41,\"payloadBytes\":921600,\"checksum\":123456789}";
  ParsedPoseResult echoed;
  expect(parsePoseResultEnvelope(line.render(), echoed, reason), "echoed 41");
  expect(
      correlatePoseResult(echoed, base) == PoseResultCorrelation::IdentityMismatch,
      "a self-consistent stale result is still an identity mismatch");
}

// --- Line framing -----------------------------------------------------------------

std::string paddedNoDetection(std::size_t contentBytes) {
  // PP2 with insignificant spaces before the closing brace.
  std::string line = kPp2Literal;
  line.insert(line.size() - 1, std::string(contentBytes - line.size(), ' '));
  return line;
}

void testFraming() {
  gGroup = kFraming;
  for (std::size_t size : {std::size_t{2047}, std::size_t{2048}}) {
    const std::string content = paddedNoDetection(size);
    expect(content.size() == size, "framing content size " + std::to_string(size));
    std::string buffer = content + "\n";
    std::string line;
    expect(
        scanBoundedLine(buffer, line) == HelperLineScan::Line,
        "scan accepts " + std::to_string(size));
    expect(line == content && buffer.empty(), "scan extracts " + std::to_string(size));
    expectAccept(line, "parser accepts " + std::to_string(size));
  }
  {
    const std::string content = paddedNoDetection(2049);
    std::string buffer = content + "\n";
    std::string line;
    expect(
        scanBoundedLine(buffer, line) == HelperLineScan::Oversized,
        "scan rejects 2049");
    expectReject(content, "PV-1", "parser rejects 2049");
  }
  {
    // The CR is counted before it is stripped.
    std::string buffer = paddedNoDetection(2047) + "\r\n";
    std::string line;
    expect(
        scanBoundedLine(buffer, line) == HelperLineScan::Line,
        "2047 + CR is within the cap");
    expect(line.size() == 2047, "CR stripped after the cap check");
    std::string over = paddedNoDetection(2048) + "\r\n";
    expect(
        scanBoundedLine(over, line) == HelperLineScan::Oversized,
        "2048 + CR exceeds the cap");
  }
  {
    // Fragmented arrival of a valid line followed by a second line.
    const std::string first = kPp1Literal;
    const std::string stream = first + "\n" + kPp2Literal + "\n";
    std::string buffer;
    std::vector<std::string> lines;
    for (std::size_t i = 0; i < stream.size(); i += 7) {
      buffer += stream.substr(i, 7);
      std::string line;
      HelperLineScan scan = scanBoundedLine(buffer, line);
      while (scan == HelperLineScan::Line) {
        lines.push_back(line);
        scan = scanBoundedLine(buffer, line);
      }
      expect(scan == HelperLineScan::NeedMore, "fragment needs more");
    }
    expect(
        lines.size() == 2 && lines[0] == first && lines[1] == kPp2Literal,
        "fragments reassemble both lines");
    ParsedPoseResult a;
    ParsedPoseResult b;
    std::string reason;
    expect(
        lines.size() == 2 && parsePoseResultEnvelope(lines[0], a, reason) &&
            parsePoseResultEnvelope(lines[1], b, reason) &&
            a.detection == RegionDetection::PartialObserved &&
            b.detection == RegionDetection::NoDetection,
        "fragmented lines parse");
  }
  {
    // Oversized unterminated input is rejected during accumulation.
    std::string buffer = std::string(kPp1Literal) +
        std::string(kHelperMaxLineBytes + 1 - std::string(kPp1Literal).size(), ' ');
    std::string line;
    expect(
        scanBoundedLine(buffer, line) == HelperLineScan::Oversized,
        "unterminated 2049 rejected during accumulation");
    std::string atCap(kHelperMaxLineBytes, ' ');
    expect(
        scanBoundedLine(atCap, line) == HelperLineScan::NeedMore,
        "unterminated 2048 still needs more");
  }
}

// --- E3 agreement -----------------------------------------------------------------

void testE3Agreement() {
  gGroup = kE3;
  // For every subset and a set of direction variants, the parser's content
  // decision (given a structurally valid line) equals the E3 predicate.
  const char* const variants[][3] = {
      {"1.0", "0.0", "0.0"},  {"-1.0", "0.0", "0.0"}, {"0.0", "-1.0", "0.0"},
      {"0.0", "0.0", "1.0"},  {"0.0", "1.0", "0.0"},  {"0.6", "0.8", "0.0"},
      {"2.0", "0.0", "0.0"},  {"0.0", "0.0", "0.0"},
  };
  for (unsigned mask = 1; mask <= 0x1F; ++mask) {
    for (const auto& v : variants) {
      unsigned count = 0;
      std::string parts = "{";
      UpperBodyObservation probe;
      for (std::size_t i = 0; i < kUpperBodyPartCount; ++i) {
        if ((mask & (1u << i)) == 0) {
          continue;
        }
        if (count != 0) {
          parts += ",";
        }
        ++count;
        // The variant applies to the first present part; the rest are valid.
        const bool useVariant = count == 1;
        parts += member(
            kPartNames[i], useVariant ? dir(v[0], v[1], v[2]) : validPart(i));
        probe.parts[i] = useVariant
            ? UnitDirection3{std::stod(v[0]), std::stod(v[1]), std::stod(v[2])}
            : (i == 0 ? UnitDirection3{1.0, 0.0, 0.0}
                      : UnitDirection3{0.0, -1.0, 0.0});
      }
      parts += "}";
      PoseLine line = pp1();
      line.outcome = count == 5 ? "\"observed\"" : "\"partialObserved\"";
      line.parts = parts;
      probe.detection =
          count == 5 ? RegionDetection::Observed : RegionDetection::PartialObserved;
      ParsedPoseResult out;
      std::string reason;
      const bool ok = parsePoseResultEnvelope(line.render(), out, reason);
      expect(
          ok == isWellFormedUpperBodyContent(probe),
          "E3 agreement mask " + std::to_string(mask) + " variant " + v[0] +
              "," + v[1] + "," + v[2]);
    }
  }
}

// --- Pinned Face corpus -------------------------------------------------------------
//
// Expectations recorded from the pre-E4b baseline parser (ade4efc) by the
// local baseline/candidate differential. They must never change.

void testFaceCorpusPinned();

// --- Parity mode -----------------------------------------------------------------

struct ParityExpectation {
  const char* id;
  std::uint64_t requestId;
  long long frameTimestampMs;
  RegionDetection detection;
  // NaN marks an absent part.
  double parts[kUpperBodyPartCount][3];
  std::uint64_t sequence;
  std::uint64_t payloadBytes;
  std::uint32_t checksum;
  bool hasInference;
  double inferenceMs;
  std::size_t contentBytes;  // 0 = not asserted
};

constexpr double kAbsent = std::numeric_limits<double>::quiet_NaN();
constexpr std::int64_t kI64Max = std::numeric_limits<std::int64_t>::max();
constexpr long long kI64Min = std::numeric_limits<long long>::min();

const ParityExpectation kParityTable[] = {
    {"observed-axes", 42, 1400, RegionDetection::Observed,
     {{1.0, 0.0, 0.0},
      {0.0, -1.0, 0.0},
      {0.0, 0.0, 1.0},
      {0.0, 0.0, -1.0},
      {-1.0, 0.0, 0.0}},
     42, 921600, 123456789u, true, 61.25, 0},
    {"partial-pp1", 42, 1400, RegionDetection::PartialObserved,
     {{0.998001, 0.049900, -0.039920},
      {0.100000, -0.990000, 0.099000},
      {kAbsent, kAbsent, kAbsent},
      {kAbsent, kAbsent, kAbsent},
      {kAbsent, kAbsent, kAbsent}},
     42, 921600, 123456789u, true, 61.25, 330},
    {"partial-right-arm", 7, -1, RegionDetection::PartialObserved,
     {{kAbsent, kAbsent, kAbsent},
      {kAbsent, kAbsent, kAbsent},
      {kAbsent, kAbsent, kAbsent},
      {0.0, -1.0, 0.0},
      {0.707107, 0.0, 0.707107}},
     7, 12, 0u, false, 0.0, 0},
    {"partial-small-shoulder", 3, 0, RegionDetection::PartialObserved,
     {{0.010000, 0.999950, 0.0},
      {kAbsent, kAbsent, kAbsent},
      {kAbsent, kAbsent, kAbsent},
      {kAbsent, kAbsent, kAbsent},
      {kAbsent, kAbsent, kAbsent}},
     3, 1, 1u, true, 0.0, 0},
    {"no-detection", 43, 1600, RegionDetection::NoDetection,
     {{kAbsent, kAbsent, kAbsent},
      {kAbsent, kAbsent, kAbsent},
      {kAbsent, kAbsent, kAbsent},
      {kAbsent, kAbsent, kAbsent},
      {kAbsent, kAbsent, kAbsent}},
     43, 921600, 987654321u, false, 0.0, 0},
    {"no-detection-diag", 1, kI64Min, RegionDetection::NoDetection,
     {{kAbsent, kAbsent, kAbsent},
      {kAbsent, kAbsent, kAbsent},
      {kAbsent, kAbsent, kAbsent},
      {kAbsent, kAbsent, kAbsent},
      {kAbsent, kAbsent, kAbsent}},
     1, 33554432, 4294967295u, true, 999999999.999, 0},
    {"maximum-composable", static_cast<std::uint64_t>(kI64Max), kI64Min,
     RegionDetection::Observed,
     {{0.577350, -0.577350, -0.577350},
      {-0.577350, -0.577350, -0.577350},
      {-0.577350, -0.577350, -0.577350},
      {-0.577350, -0.577350, -0.577350},
      {-0.577350, -0.577350, -0.577350}},
     static_cast<std::uint64_t>(kI64Max), 33554432, 4294967295u, true,
     999999999.999, 563},
    {"timestamp-max", static_cast<std::uint64_t>(kI64Max), kI64Max,
     RegionDetection::PartialObserved,
     {{1.0, 0.0, 0.0},
      {kAbsent, kAbsent, kAbsent},
      {kAbsent, kAbsent, kAbsent},
      {kAbsent, kAbsent, kAbsent},
      {kAbsent, kAbsent, kAbsent}},
     static_cast<std::uint64_t>(kI64Max), 3, 3000000000u, true, 0.001, 0},
    {"inference-clamped-low", 5, 5, RegionDetection::NoDetection,
     {{kAbsent, kAbsent, kAbsent},
      {kAbsent, kAbsent, kAbsent},
      {kAbsent, kAbsent, kAbsent},
      {kAbsent, kAbsent, kAbsent},
      {kAbsent, kAbsent, kAbsent}},
     5, 3, 5u, true, 0.0, 0},
    {"inference-clamped-high", 6, 6, RegionDetection::NoDetection,
     {{kAbsent, kAbsent, kAbsent},
      {kAbsent, kAbsent, kAbsent},
      {kAbsent, kAbsent, kAbsent},
      {kAbsent, kAbsent, kAbsent},
      {kAbsent, kAbsent, kAbsent}},
     6, 3, 6u, true, 999999999.999, 0},
};

// Cases whose composed text must equal a Phase D-R1 fixture byte for byte.
std::optional<std::string> exactParityText(const std::string& id) {
  if (id == "partial-pp1") {
    return std::string(kPp1Literal);
  }
  if (id == "no-detection") {
    return std::string(kPp2Literal);
  }
  if (id == "maximum-composable") {
    return pp3("33554432");
  }
  return std::nullopt;
}

const ParityExpectation* findParity(const std::string& id) {
  for (const ParityExpectation& entry : kParityTable) {
    if (id == entry.id) {
      return &entry;
    }
  }
  return nullptr;
}

bool matchesParity(const ParsedPoseResult& r, const ParityExpectation& e) {
  bool ok = r.requestId == e.requestId &&
      r.frameTimestampMs == e.frameTimestampMs && r.detection == e.detection &&
      r.frameAck.sequence == e.sequence &&
      r.frameAck.payloadBytes == e.payloadBytes &&
      r.frameAck.checksum == e.checksum &&
      r.inferenceMs.has_value() == e.hasInference;
  if (ok && e.hasInference) {
    ok = *r.inferenceMs == e.inferenceMs;
  }
  for (std::size_t i = 0; ok && i < kUpperBodyPartCount; ++i) {
    const bool absent = std::isnan(e.parts[i][0]);
    if (absent) {
      ok = !r.parts[i].has_value();
    } else {
      ok = sameDirection(r.parts[i], e.parts[i][0], e.parts[i][1], e.parts[i][2]);
    }
  }
  return ok;
}

int runParity(int argc, char** argv) {
  if (argc < 4 || (argc - 2) % 2 != 0) {
    std::cerr << "[pose-envelope-smoke] parity: invalid arguments\n";
    return 1;
  }
  std::vector<bool> seen(sizeof(kParityTable) / sizeof(kParityTable[0]), false);
  int cases = 0;
  for (int i = 2; i + 1 < argc; i += 2) {
    const std::string id = argv[i];
    const std::string line = argv[i + 1];
    const ParityExpectation* expected = findParity(id);
    if (expected == nullptr) {
      std::cerr << "[pose-envelope-smoke] parity: unknown case\n";
      return 1;
    }
    seen[static_cast<std::size_t>(expected - kParityTable)] = true;
    if (line.size() > 2047 || line.find('\r') != std::string::npos ||
        line.find('\n') != std::string::npos) {
      std::cerr << "[pose-envelope-smoke] parity: malformed framing (case "
                << expected->id << ")\n";
      return 1;
    }
    if (expected->contentBytes != 0 && line.size() != expected->contentBytes) {
      std::cerr << "[pose-envelope-smoke] parity: unexpected size (case "
                << expected->id << ")\n";
      return 1;
    }
    const std::optional<std::string> exact = exactParityText(id);
    if (exact && line != *exact) {
      std::cerr << "[pose-envelope-smoke] parity: text differs from the "
                   "Phase D-R1 fixture (case "
                << expected->id << ")\n";
      return 1;
    }
    ParsedPoseResult parsed;
    std::string reason;
    if (!parsePoseResultEnvelope(line, parsed, reason)) {
      std::cerr << "[pose-envelope-smoke] parity: rejected (case "
                << expected->id << ", " << reason << ")\n";
      return 1;
    }
    if (!matchesParity(parsed, *expected)) {
      std::cerr << "[pose-envelope-smoke] parity: value mismatch (case "
                << expected->id << ")\n";
      return 1;
    }
    ++cases;
  }
  for (bool covered : seen) {
    if (!covered) {
      std::cerr << "[pose-envelope-smoke] parity: missing case\n";
      return 1;
    }
  }
  std::cout << "[pose-envelope-smoke] parity ok cases=" << cases << "\n";
  return 0;
}

}  // namespace

int main(int argc, char** argv) {
  if (argc >= 2 && std::string(argv[1]) == "--pose-parity") {
    return runParity(argc, argv);
  }
  if (argc != 1) {
    std::cerr << "[pose-envelope-smoke] unknown arguments\n";
    return 1;
  }
  testPpFixtures();
  testPnFixtures();
  testOutcomesAndSubsets();
  testKeys();
  testTypes();
  testGrammar();
  testIntegerDomains();
  testDirections();
  testDiag();
  testOutputCommitment();
  testReasonHygiene();
  testCorrelation();
  testFraming();
  testE3Agreement();
  testFaceCorpusPinned();
  if (gFailures != 0) {
    std::cerr << "[pose-envelope-smoke] " << gFailures
              << " assertion(s) failed.\n";
    return 1;
  }
  std::cout << "[pose-envelope-smoke] ok checks=" << gChecks
            << " pp=" << gGroupChecks[kPp] << " pn=" << gGroupChecks[kPn]
            << " pv=" << gGroupChecks[kPv]
            << " framing=" << gGroupChecks[kFraming]
            << " e3=" << gGroupChecks[kE3] << " face=" << gGroupChecks[kFace]
            << "\n";
  return 0;
}

namespace {

// Generated once from the pre-E4b baseline parser (ade4efc helper_message.cpp)
// by the local baseline/candidate Face differential: a stride sample of an
// independent 1587-line corpus plus every unknown-key value kind (top level
// and diag), the Pose envelopes, and the grammar edges. Values are the
// baseline's parsed payload at full precision. Never edit by hand.
struct FaceCase {
  const char* line;
  int classify;
  bool resultOk;
  const char* resultReason;
  unsigned long long requestId;
  long long frameTimestampMs;
  int status;
  double values[9];  // confidence, pitch, yaw, roll, eyes L/R, mouth open/smile, inferenceMs
  bool ackOk;
  const char* ackReason;
  unsigned long long sequence;
  unsigned long long payloadBytes;
  unsigned int checksum;
};

const FaceCase kFaceCorpus[] = {
    {"{\"type\":\"result\",\"schemaVersion\":1,\"requestId\":7,\"frameTimestampMs\":1234,\"status\":\"tracking\",\"confidence\":0.9,\"faceRotation\":{\"pitch\":1.5,\"yaw\":-2.5,\"roll\":0.25},\"eyes\":{\"leftOpen\":0.8,\"rightOpen\":0.7},\"mouth\":{\"open\":0.1,\"smile\":0.2},\"diag\":{\"inferenceMs\":12.5},\"frameAck\":{\"sequence\":7,\"payloadBytes\":36,\"checksum\":123}}",
     1, true, "", 7ull, 1234ll, 1,
     {0.90000000000000002, 1.5, -2.5, 0.25, 0.80000000000000004, 0.69999999999999996, 0.10000000000000001, 0.20000000000000001, 12.5},
     true, "", 7ull, 36ull, 123u},
    {"{\"type\":\"poseResult\",\"schemaVersion\":1,\"requestId\":7,\"frameTimestampMs\":1234,\"status\":\"tracking\",\"confidence\":0.9,\"faceRotation\":{\"pitch\":1.5,\"yaw\":-2.5,\"roll\":0.25},\"eyes\":{\"leftOpen\":0.8,\"rightOpen\":0.7},\"mouth\":{\"open\":0.1,\"smile\":0.2},\"diag\":{\"inferenceMs\":12.5},\"frameAck\":{\"sequence\":7,\"payloadBytes\":36,\"checksum\":123}}",
     4, false, "unexpected type: poseResult", 0ull, 0ll, 0,
     {0, 0, 0, 0, 1, 1, 0, 0, 0},
     true, "", 7ull, 36ull, 123u},
    {"{\"type\":\"result\",\"schemaVersion\":1,\"requestId\":007,\"frameTimestampMs\":1234,\"status\":\"tracking\",\"confidence\":0.9,\"faceRotation\":{\"pitch\":1.5,\"yaw\":-2.5,\"roll\":0.25},\"eyes\":{\"leftOpen\":0.8,\"rightOpen\":0.7},\"mouth\":{\"open\":0.1,\"smile\":0.2},\"diag\":{\"inferenceMs\":12.5},\"frameAck\":{\"sequence\":7,\"payloadBytes\":36,\"checksum\":123}}",
     1, true, "", 7ull, 1234ll, 1,
     {0.90000000000000002, 1.5, -2.5, 0.25, 0.80000000000000004, 0.69999999999999996, 0.10000000000000001, 0.20000000000000001, 12.5},
     true, "", 7ull, 36ull, 123u},
    {"{\"type\":\"result\",\"schemaVersion\":1,\"requestId\":7,\"frameTimestampMs\":1234,\"status\":\"s\",\"confidence\":0.9,\"faceRotation\":{\"pitch\":1.5,\"yaw\":-2.5,\"roll\":0.25},\"eyes\":{\"leftOpen\":0.8,\"rightOpen\":0.7},\"mouth\":{\"open\":0.1,\"smile\":0.2},\"diag\":{\"inferenceMs\":12.5},\"frameAck\":{\"sequence\":7,\"payloadBytes\":36,\"checksum\":123}}",
     1, false, "invalid status value", 0ull, 0ll, 0,
     {0, 0, 0, 0, 1, 1, 0, 0, 0},
     true, "", 7ull, 36ull, 123u},
    {"{\"type\":\"result\",\"schemaVersion\":1,\"requestId\":7,\"frameTimestampMs\":1234,\"status\":\"tracking\",\"confidence\":0.9,\"faceRotation\":\"\\u0041\",\"eyes\":{\"leftOpen\":0.8,\"rightOpen\":0.7},\"mouth\":{\"open\":0.1,\"smile\":0.2},\"diag\":{\"inferenceMs\":12.5},\"frameAck\":{\"sequence\":7,\"payloadBytes\":36,\"checksum\":123}}",
     4, false, "unsupported string escape", 0ull, 0ll, 0,
     {0, 0, 0, 0, 1, 1, 0, 0, 0},
     false, "unsupported string escape", 0ull, 0ull, 0u},
    {"{\"type\":\"result\",\"schemaVersion\":1,\"requestId\":7,\"frameTimestampMs\":1234,\"status\":\"tracking\",\"confidence\":0.9,\"faceRotation\":{\"pitch\":1.5,\"yaw\":-2.5,\"roll\":0.25},\"eyes\":{\"leftOpen\":0.8,\"rightOpen\":0.7},\"mouth\":{\"open\":0.1,\"smile\":0.2},\"frameAck\":{\"sequence\":7,\"payloadBytes\":36,\"checksum\":123}}",
     1, true, "", 7ull, 1234ll, 1,
     {0.90000000000000002, 1.5, -2.5, 0.25, 0.80000000000000004, 0.69999999999999996, 0.10000000000000001, 0.20000000000000001, 0},
     true, "", 7ull, 36ull, 123u},
    {"{\"type\":\"result\",\"schemaVersion\":1,\"requestId\":7,\"frameTimestampMs\":1234,\"status\":\"tracking\",\"confidence\":0.9,\"faceRotation\":{\"pitch\":9223372036854775807,\"yaw\":-2.5,\"roll\":0.25},\"eyes\":{\"leftOpen\":0.8,\"rightOpen\":0.7},\"mouth\":{\"open\":0.1,\"smile\":0.2},\"diag\":{\"inferenceMs\":12.5},\"frameAck\":{\"sequence\":7,\"payloadBytes\":36,\"checksum\":123}}",
     1, true, "", 7ull, 1234ll, 1,
     {0.90000000000000002, 9.2233720368547758e+18, -2.5, 0.25, 0.80000000000000004, 0.69999999999999996, 0.10000000000000001, 0.20000000000000001, 12.5},
     true, "", 7ull, 36ull, 123u},
    {"{\"type\":\"result\",\"schemaVersion\":1,\"requestId\":7,\"frameTimestampMs\":1234,\"status\":\"tracking\",\"confidence\":0.9,\"faceRotation\":{\"pitch\":1.5,\"yaw\":\"\",\"roll\":0.25},\"eyes\":{\"leftOpen\":0.8,\"rightOpen\":0.7},\"mouth\":{\"open\":0.1,\"smile\":0.2},\"diag\":{\"inferenceMs\":12.5},\"frameAck\":{\"sequence\":7,\"payloadBytes\":36,\"checksum\":123}}",
     1, false, "non-numeric field: yaw", 0ull, 0ll, 0,
     {0, 0, 0, 0, 1, 1, 0, 0, 0},
     true, "", 7ull, 36ull, 123u},
    {"{\"type\":\"result\",\"schemaVersion\":1,\"requestId\":7,\"frameTimestampMs\":1234,\"status\":\"tracking\",\"confidence\":0.9,\"faceRotation\":{\"pitch\":1.5,\"yaw\":-2.5,\"roll\":\"\\x\"},\"eyes\":{\"leftOpen\":0.8,\"rightOpen\":0.7},\"mouth\":{\"open\":0.1,\"smile\":0.2},\"diag\":{\"inferenceMs\":12.5},\"frameAck\":{\"sequence\":7,\"payloadBytes\":36,\"checksum\":123}}",
     4, false, "unsupported string escape", 0ull, 0ll, 0,
     {0, 0, 0, 0, 1, 1, 0, 0, 0},
     false, "unsupported string escape", 0ull, 0ull, 0u},
    {"{\"type\":\"result\",\"schemaVersion\":1,\"requestId\":7,\"frameTimestampMs\":1234,\"status\":\"tracking\",\"confidence\":0.9,\"faceRotation\":{\"pitch\":1.5,\"yaw\":-2.5,\"roll\":0.25},\"eyes\":{\"leftOpen\":0.8,\"rightOpen\":0.7,\"zz\":0},\"mouth\":{\"open\":0.1,\"smile\":0.2},\"diag\":{\"inferenceMs\":12.5},\"frameAck\":{\"sequence\":7,\"payloadBytes\":36,\"checksum\":123}}",
     1, true, "", 7ull, 1234ll, 1,
     {0.90000000000000002, 1.5, -2.5, 0.25, 0.80000000000000004, 0.69999999999999996, 0.10000000000000001, 0.20000000000000001, 12.5},
     true, "", 7ull, 36ull, 123u},
    {"{\"type\":\"result\",\"schemaVersion\":1,\"requestId\":7,\"frameTimestampMs\":1234,\"status\":\"tracking\",\"confidence\":0.9,\"faceRotation\":{\"pitch\":1.5,\"yaw\":-2.5,\"roll\":0.25},\"eyes\":{\"leftOpen\":0.8,\"rightOpen\":0.7,\"zz\":9223372036854775808},\"mouth\":{\"open\":0.1,\"smile\":0.2},\"diag\":{\"inferenceMs\":12.5},\"frameAck\":{\"sequence\":7,\"payloadBytes\":36,\"checksum\":123}}",
     1, true, "", 7ull, 1234ll, 1,
     {0.90000000000000002, 1.5, -2.5, 0.25, 0.80000000000000004, 0.69999999999999996, 0.10000000000000001, 0.20000000000000001, 12.5},
     true, "", 7ull, 36ull, 123u},
    {"{\"type\":\"result\",\"schemaVersion\":1,\"requestId\":7,\"frameTimestampMs\":1234,\"status\":\"tracking\",\"confidence\":0.9,\"faceRotation\":{\"pitch\":1.5,\"yaw\":-2.5,\"roll\":0.25},\"eyes\":{\"leftOpen\":0.8,\"rightOpen\":0.7},\"mouth\":{\"open\":0.1,\"smile\":0.2,\"zz\":{}},\"diag\":{\"inferenceMs\":12.5},\"frameAck\":{\"sequence\":7,\"payloadBytes\":36,\"checksum\":123}}",
     1, true, "", 7ull, 1234ll, 1,
     {0.90000000000000002, 1.5, -2.5, 0.25, 0.80000000000000004, 0.69999999999999996, 0.10000000000000001, 0.20000000000000001, 12.5},
     true, "", 7ull, 36ull, 123u},
    {"{\"type\":\"result\",\"schemaVersion\":1,\"requestId\":7,\"frameTimestampMs\":1234,\"status\":\"tracking\",\"confidence\":0.9,\"faceRotation\":{\"pitch\":1.5,\"yaw\":-2.5,\"roll\":0.25},\"eyes\":{\"leftOpen\":0.8,\"rightOpen\":0.7},\"mouth\":{\"open\":0.1,\"smile\":0.2,\"zz\":\"\\n\"},\"diag\":{\"inferenceMs\":12.5},\"frameAck\":{\"sequence\":7,\"payloadBytes\":36,\"checksum\":123}}",
     1, true, "", 7ull, 1234ll, 1,
     {0.90000000000000002, 1.5, -2.5, 0.25, 0.80000000000000004, 0.69999999999999996, 0.10000000000000001, 0.20000000000000001, 12.5},
     true, "", 7ull, 36ull, 123u},
    {"{\"type\":\"result\",\"schemaVersion\":1,\"requestId\":7,\"frameTimestampMs\":1234,\"status\":\"tracking\",\"confidence\":0.9,\"faceRotation\":{\"pitch\":1.5,\"yaw\":-2.5,\"roll\":0.25},\"eyes\":{\"leftOpen\":0.8,\"rightOpen\":0.7},\"mouth\":{\"open\":0.1,\"smile\":0.2},\"diag\":{\"inferenceMs\":12.5,\"zz\":[]},\"frameAck\":{\"sequence\":7,\"payloadBytes\":36,\"checksum\":123}}",
     4, false, "unexpected token", 0ull, 0ll, 0,
     {0, 0, 0, 0, 1, 1, 0, 0, 0},
     false, "unexpected token", 0ull, 0ull, 0u},
    {"{\"type\":\"result\",\"schemaVersion\":1,\"requestId\":7,\"frameTimestampMs\":1234,\"status\":\"tracking\",\"confidence\":0.9,\"faceRotation\":{\"pitch\":1.5,\"yaw\":-2.5,\"roll\":0.25},\"eyes\":{\"leftOpen\":0.8,\"rightOpen\":0.7},\"mouth\":{\"open\":0.1,\"smile\":0.2},\"diag\":{\"inferenceMs\":12.5,\"zz\":[1]},\"frameAck\":{\"sequence\":7,\"payloadBytes\":36,\"checksum\":123}}",
     4, false, "unexpected token", 0ull, 0ll, 0,
     {0, 0, 0, 0, 1, 1, 0, 0, 0},
     false, "unexpected token", 0ull, 0ull, 0u},
    {"{\"type\":\"result\",\"schemaVersion\":1,\"requestId\":7,\"frameTimestampMs\":1234,\"status\":\"tracking\",\"confidence\":0.9,\"faceRotation\":{\"pitch\":1.5,\"yaw\":-2.5,\"roll\":0.25},\"eyes\":{\"leftOpen\":0.8,\"rightOpen\":0.7},\"mouth\":{\"open\":0.1,\"smile\":0.2},\"diag\":{\"inferenceMs\":12.5,\"zz\":null},\"frameAck\":{\"sequence\":7,\"payloadBytes\":36,\"checksum\":123}}",
     4, false, "unexpected token", 0ull, 0ll, 0,
     {0, 0, 0, 0, 1, 1, 0, 0, 0},
     false, "unexpected token", 0ull, 0ull, 0u},
    {"{\"type\":\"result\",\"schemaVersion\":1,\"requestId\":7,\"frameTimestampMs\":1234,\"status\":\"tracking\",\"confidence\":0.9,\"faceRotation\":{\"pitch\":1.5,\"yaw\":-2.5,\"roll\":0.25},\"eyes\":{\"leftOpen\":0.8,\"rightOpen\":0.7},\"mouth\":{\"open\":0.1,\"smile\":0.2},\"diag\":{\"inferenceMs\":12.5,\"zz\":true},\"frameAck\":{\"sequence\":7,\"payloadBytes\":36,\"checksum\":123}}",
     4, false, "unexpected token", 0ull, 0ll, 0,
     {0, 0, 0, 0, 1, 1, 0, 0, 0},
     false, "unexpected token", 0ull, 0ull, 0u},
    {"{\"type\":\"result\",\"schemaVersion\":1,\"requestId\":7,\"frameTimestampMs\":1234,\"status\":\"tracking\",\"confidence\":0.9,\"faceRotation\":{\"pitch\":1.5,\"yaw\":-2.5,\"roll\":0.25},\"eyes\":{\"leftOpen\":0.8,\"rightOpen\":0.7},\"mouth\":{\"open\":0.1,\"smile\":0.2},\"diag\":{\"inferenceMs\":12.5,\"zz\":false},\"frameAck\":{\"sequence\":7,\"payloadBytes\":36,\"checksum\":123}}",
     4, false, "unexpected token", 0ull, 0ll, 0,
     {0, 0, 0, 0, 1, 1, 0, 0, 0},
     false, "unexpected token", 0ull, 0ull, 0u},
    {"{\"type\":\"result\",\"schemaVersion\":1,\"requestId\":7,\"frameTimestampMs\":1234,\"status\":\"tracking\",\"confidence\":0.9,\"faceRotation\":{\"pitch\":1.5,\"yaw\":-2.5,\"roll\":0.25},\"eyes\":{\"leftOpen\":0.8,\"rightOpen\":0.7},\"mouth\":{\"open\":0.1,\"smile\":0.2},\"diag\":{\"inferenceMs\":12.5,\"zz\":\"\\u0041\"},\"frameAck\":{\"sequence\":7,\"payloadBytes\":36,\"checksum\":123}}",
     4, false, "unsupported string escape", 0ull, 0ll, 0,
     {0, 0, 0, 0, 1, 1, 0, 0, 0},
     false, "unsupported string escape", 0ull, 0ull, 0u},
    {"{\"type\":\"result\",\"schemaVersion\":1,\"requestId\":7,\"frameTimestampMs\":1234,\"status\":\"tracking\",\"confidence\":0.9,\"faceRotation\":{\"pitch\":1.5,\"yaw\":-2.5,\"roll\":0.25},\"eyes\":{\"leftOpen\":0.8,\"rightOpen\":0.7},\"mouth\":{\"open\":0.1,\"smile\":0.2},\"diag\":{\"inferenceMs\":12.5,\"zz\":\"\\x\"},\"frameAck\":{\"sequence\":7,\"payloadBytes\":36,\"checksum\":123}}",
     4, false, "unsupported string escape", 0ull, 0ll, 0,
     {0, 0, 0, 0, 1, 1, 0, 0, 0},
     false, "unsupported string escape", 0ull, 0ull, 0u},
    {"{\"type\":\"result\",\"schemaVersion\":1,\"requestId\":7,\"frameTimestampMs\":1234,\"status\":\"tracking\",\"confidence\":0.9,\"faceRotation\":{\"pitch\":1.5,\"yaw\":-2.5,\"roll\":0.25},\"eyes\":{\"leftOpen\":0.8,\"rightOpen\":0.7},\"mouth\":{\"open\":0.1,\"smile\":0.2},\"diag\":{\"inferenceMs\":12.5},\"frameAck\":{\"sequence\":1,\"payloadBytes\":36,\"checksum\":123}}",
     1, true, "", 7ull, 1234ll, 1,
     {0.90000000000000002, 1.5, -2.5, 0.25, 0.80000000000000004, 0.69999999999999996, 0.10000000000000001, 0.20000000000000001, 12.5},
     true, "", 1ull, 36ull, 123u},
    {"{\"type\":\"result\",\"schemaVersion\":1,\"requestId\":7,\"frameTimestampMs\":1234,\"status\":\"tracking\",\"confidence\":0.9,\"faceRotation\":{\"pitch\":1.5,\"yaw\":-2.5,\"roll\":0.25},\"eyes\":{\"leftOpen\":0.8,\"rightOpen\":0.7},\"mouth\":{\"open\":0.1,\"smile\":0.2},\"diag\":{\"inferenceMs\":12.5},\"frameAck\":{\"sequence\":7,\"payloadBytes\":-9223372036854775808,\"checksum\":123}}",
     1, true, "", 7ull, 1234ll, 1,
     {0.90000000000000002, 1.5, -2.5, 0.25, 0.80000000000000004, 0.69999999999999996, 0.10000000000000001, 0.20000000000000001, 12.5},
     false, "negative frameAck.payloadBytes", 0ull, 0ull, 0u},
    {"{\"type\":\"result\",\"schemaVersion\":1,\"requestId\":7,\"frameTimestampMs\":1234,\"status\":\"tracking\",\"confidence\":0.9,\"faceRotation\":{\"pitch\":1.5,\"yaw\":-2.5,\"roll\":0.25},\"eyes\":{\"leftOpen\":0.8,\"rightOpen\":0.7},\"mouth\":{\"open\":0.1,\"smile\":0.2},\"diag\":{\"inferenceMs\":12.5},\"frameAck\":{\"sequence\":7,\"payloadBytes\":36,\"checksum\":{\"a\":1}}}",
     1, true, "", 7ull, 1234ll, 1,
     {0.90000000000000002, 1.5, -2.5, 0.25, 0.80000000000000004, 0.69999999999999996, 0.10000000000000001, 0.20000000000000001, 12.5},
     false, "non-integer field: checksum", 0ull, 0ull, 0u},
    {"{\"zz\":1e999,\"type\":\"result\",\"schemaVersion\":1,\"requestId\":7,\"frameTimestampMs\":1234,\"status\":\"tracking\",\"confidence\":0.9,\"faceRotation\":{\"pitch\":1.5,\"yaw\":-2.5,\"roll\":0.25},\"eyes\":{\"leftOpen\":0.8,\"rightOpen\":0.7},\"mouth\":{\"open\":0.1,\"smile\":0.2},\"diag\":{\"inferenceMs\":12.5},\"frameAck\":{\"sequence\":7,\"payloadBytes\":36,\"checksum\":123}}",
     1, true, "", 7ull, 1234ll, 1,
     {0.90000000000000002, 1.5, -2.5, 0.25, 0.80000000000000004, 0.69999999999999996, 0.10000000000000001, 0.20000000000000001, 12.5},
     true, "", 7ull, 36ull, 123u},
    {"{\"type\":\"result\",\"schemaVersion\":1,\"requestId\":7,\"frameTimestampMs\":1234,\"status\":\"tracking\",\"confidence\":0.9,\"faceRotation\":{\"pitch\":1.5,\"yaw\":-2.5,\"roll\":0.25},\"eyes\":{\"leftOpen\":0.8,\"rightOpen\":0.7},\"mouth\":{\"open\":0.1,\"smile\":0.2},\"diag\":{\"inferenceMs\":12.5},\"frameAck\":{\"sequence\":7,\"payloadBytes\":36,\"checksum\":123},\"unknownKey\":[]}",
     4, false, "unexpected token", 0ull, 0ll, 0,
     {0, 0, 0, 0, 1, 1, 0, 0, 0},
     false, "unexpected token", 0ull, 0ull, 0u},
    {"{\"type\":\"result\",\"schemaVersion\":1,\"requestId\":7,\"frameTimestampMs\":1234,\"status\":\"tracking\",\"confidence\":0.9,\"faceRotation\":{\"pitch\":1.5,\"yaw\":-2.5,\"roll\":0.25},\"eyes\":{\"leftOpen\":0.8,\"rightOpen\":0.7},\"mouth\":{\"open\":0.1,\"smile\":0.2},\"diag\":{\"inferenceMs\":12.5},\"frameAck\":{\"sequence\":7,\"payloadBytes\":36,\"checksum\":123},\"unknownKey\":[1]}",
     4, false, "unexpected token", 0ull, 0ll, 0,
     {0, 0, 0, 0, 1, 1, 0, 0, 0},
     false, "unexpected token", 0ull, 0ull, 0u},
    {"{\"type\":\"result\",\"schemaVersion\":1,\"requestId\":7,\"frameTimestampMs\":1234,\"status\":\"tracking\",\"confidence\":0.9,\"faceRotation\":{\"pitch\":1.5,\"yaw\":-2.5,\"roll\":0.25},\"eyes\":{\"leftOpen\":0.8,\"rightOpen\":0.7},\"mouth\":{\"open\":0.1,\"smile\":0.2},\"diag\":{\"inferenceMs\":12.5},\"frameAck\":{\"sequence\":7,\"payloadBytes\":36,\"checksum\":123},\"unknownKey\":null}",
     4, false, "unexpected token", 0ull, 0ll, 0,
     {0, 0, 0, 0, 1, 1, 0, 0, 0},
     false, "unexpected token", 0ull, 0ull, 0u},
    {"{\"type\":\"result\",\"schemaVersion\":1,\"requestId\":7,\"frameTimestampMs\":1234,\"status\":\"tracking\",\"confidence\":0.9,\"faceRotation\":{\"pitch\":1.5,\"yaw\":-2.5,\"roll\":0.25},\"eyes\":{\"leftOpen\":0.8,\"rightOpen\":0.7},\"mouth\":{\"open\":0.1,\"smile\":0.2},\"diag\":{\"inferenceMs\":12.5},\"frameAck\":{\"sequence\":7,\"payloadBytes\":36,\"checksum\":123},\"unknownKey\":true}",
     4, false, "unexpected token", 0ull, 0ll, 0,
     {0, 0, 0, 0, 1, 1, 0, 0, 0},
     false, "unexpected token", 0ull, 0ull, 0u},
    {"{\"type\":\"result\",\"schemaVersion\":1,\"requestId\":7,\"frameTimestampMs\":1234,\"status\":\"tracking\",\"confidence\":0.9,\"faceRotation\":{\"pitch\":1.5,\"yaw\":-2.5,\"roll\":0.25},\"eyes\":{\"leftOpen\":0.8,\"rightOpen\":0.7},\"mouth\":{\"open\":0.1,\"smile\":0.2},\"diag\":{\"inferenceMs\":12.5},\"frameAck\":{\"sequence\":7,\"payloadBytes\":36,\"checksum\":123},\"unknownKey\":false}",
     4, false, "unexpected token", 0ull, 0ll, 0,
     {0, 0, 0, 0, 1, 1, 0, 0, 0},
     false, "unexpected token", 0ull, 0ull, 0u},
    {"{\"type\":\"result\",\"schemaVersion\":1,\"requestId\":7,\"frameTimestampMs\":1234,\"status\":\"tracking\",\"confidence\":0.9,\"faceRotation\":{\"pitch\":1.5,\"yaw\":-2.5,\"roll\":0.25},\"eyes\":{\"leftOpen\":0.8,\"rightOpen\":0.7},\"mouth\":{\"open\":0.1,\"smile\":0.2},\"diag\":{\"inferenceMs\":12.5},\"frameAck\":{\"sequence\":7,\"payloadBytes\":36,\"checksum\":123},\"unknownKey\":\"\\u0041\"}",
     4, false, "unsupported string escape", 0ull, 0ll, 0,
     {0, 0, 0, 0, 1, 1, 0, 0, 0},
     false, "unsupported string escape", 0ull, 0ull, 0u},
    {"{\"type\":\"result\",\"schemaVersion\":1,\"requestId\":7,\"frameTimestampMs\":1234,\"status\":\"tracking\",\"confidence\":0.9,\"faceRotation\":{\"pitch\":1.5,\"yaw\":-2.5,\"roll\":0.25},\"eyes\":{\"leftOpen\":0.8,\"rightOpen\":0.7},\"mouth\":{\"open\":0.1,\"smile\":0.2},\"diag\":{\"inferenceMs\":12.5},\"frameAck\":{\"sequence\":7,\"payloadBytes\":36,\"checksum\":123},\"unknownKey\":\"\\x\"}",
     4, false, "unsupported string escape", 0ull, 0ll, 0,
     {0, 0, 0, 0, 1, 1, 0, 0, 0},
     false, "unsupported string escape", 0ull, 0ull, 0u},
    {"{\"source\":\"\",\"schemaVersion\":1,\"type\":\"ready\"}",
     0, false, "unexpected type: ready", 0ull, 0ll, 0,
     {0, 0, 0, 0, 1, 1, 0, 0, 0},
     false, "missing field: frameAck", 0ull, 0ull, 0u},
    {"{\"type\":\"poseResult\",\"schemaVersion\":1,\"requestId\":42,\"frameTimestampMs\":1400,\"outcome\":\"partialObserved\",\"parts\":{\"shoulderLine\":{\"x\":0.998001,\"y\":0.049900,\"z\":-0.039920},\"leftUpperArm\":{\"x\":0.100000,\"y\":-0.990000,\"z\":0.099000}},\"frameAck\":{\"sequence\":42,\"payloadBytes\":921600,\"checksum\":123456789},\"diag\":{\"inferenceMs\":61.250}}",
     4, false, "unexpected type: poseResult", 0ull, 0ll, 0,
     {0, 0, 0, 0, 1, 1, 0, 0, 0},
     true, "", 42ull, 921600ull, 123456789u},
    {"{\"type\":\"poseResult\",\"schemaVersion\":1,\"requestId\":43,\"frameTimestampMs\":1600,\"outcome\":\"noDetection\",\"frameAck\":{\"sequence\":43,\"payloadBytes\":921600,\"checksum\":987654321}}",
     4, false, "unexpected type: poseResult", 0ull, 0ll, 0,
     {0, 0, 0, 0, 1, 1, 0, 0, 0},
     true, "", 43ull, 921600ull, 987654321u},
    {"",
     4, false, "unexpected end of input", 0ull, 0ll, 0,
     {0, 0, 0, 0, 1, 1, 0, 0, 0},
     false, "unexpected end of input", 0ull, 0ull, 0u},
    {"{}",
     4, false, "missing field: type", 0ull, 0ll, 0,
     {0, 0, 0, 0, 1, 1, 0, 0, 0},
     false, "missing field: frameAck", 0ull, 0ull, 0u},
    {"[]",
     4, false, "unexpected token", 0ull, 0ll, 0,
     {0, 0, 0, 0, 1, 1, 0, 0, 0},
     false, "unexpected token", 0ull, 0ull, 0u},
    {"1",
     4, false, "top-level value is not an object", 0ull, 0ll, 0,
     {0, 0, 0, 0, 1, 1, 0, 0, 0},
     false, "top-level value is not an object", 0ull, 0ull, 0u},
    {"\"result\"",
     4, false, "top-level value is not an object", 0ull, 0ll, 0,
     {0, 0, 0, 0, 1, 1, 0, 0, 0},
     false, "top-level value is not an object", 0ull, 0ull, 0u},
    {"{\"type\":\"result\",\"schemaVersion\":1,\"requestId\":7,\"frameTimestampMs\":1234,\"status\":\"tracking\",\"confidence\":0.9,\"faceRotation\":{\"pitch\":1.5,\"yaw\":-2.5,\"roll\":0.25},\"eyes\":{\"leftOpen\":0.8,\"rightOpen\":0.7},\"mouth\":{\"open\":0.1,\"smile\":0.2},\"diag\":{\"inferenceMs\":12.5},\"frameAck\":{\"sequence\":7,\"payloadBytes\":36,\"checksum\":123}}x",
     4, false, "trailing garbage", 0ull, 0ll, 0,
     {0, 0, 0, 0, 1, 1, 0, 0, 0},
     false, "trailing garbage", 0ull, 0ull, 0u},
    {"{\"type\":\"result\",\"schemaVersion\":1,\"requestId\":7,\"frameTimestampMs\":1234,\"status\":\"tracking\",\"confidence\":0.9,\"faceRotation\":{\"pitch\":1.5,\"yaw\":-2.5,\"roll\":0.25},\"eyes\":{\"leftOpen\":0.8,\"rightOpen\":0.7},\"mouth\":{\"open\":0.1,\"smile\":0.2},\"diag\":{\"inferenceMs\":12.5},\"frameAck\":{\"sequence\":7,\"payloadBytes\":36,\"checksum\":123}}{}",
     4, false, "trailing garbage", 0ull, 0ll, 0,
     {0, 0, 0, 0, 1, 1, 0, 0, 0},
     false, "trailing garbage", 0ull, 0ull, 0u},
    {" {\"type\":\"result\",\"schemaVersion\":1,\"requestId\":7,\"frameTimestampMs\":1234,\"status\":\"tracking\",\"confidence\":0.9,\"faceRotation\":{\"pitch\":1.5,\"yaw\":-2.5,\"roll\":0.25},\"eyes\":{\"leftOpen\":0.8,\"rightOpen\":0.7},\"mouth\":{\"open\":0.1,\"smile\":0.2},\"diag\":{\"inferenceMs\":12.5},\"frameAck\":{\"sequence\":7,\"payloadBytes\":36,\"checksum\":123}} ",
     1, true, "", 7ull, 1234ll, 1,
     {0.90000000000000002, 1.5, -2.5, 0.25, 0.80000000000000004, 0.69999999999999996, 0.10000000000000001, 0.20000000000000001, 12.5},
     true, "", 7ull, 36ull, 123u},
    {"{\"type\":\"result\",\"schemaVersion\":1,\"requestId\":7,\"frameTimestampMs\":1234,\"status\":\"tracking\",\"confidence\":0.9,\"faceRotation\":{\"pitch\":1.5,\"yaw\":-2.5,\"roll\":0.25},\"eyes\":{\"leftOpen\":0.8,\"rightOpen\":0.7},\"mouth\":{\"open\":0.1,\"smile\":0.2},\"diag\":{\"inferenceMs\":12.5},\"frameAck\":{\"sequence\":7,\"payloadBytes\":36,\"checksum\":123}}\015",
     1, true, "", 7ull, 1234ll, 1,
     {0.90000000000000002, 1.5, -2.5, 0.25, 0.80000000000000004, 0.69999999999999996, 0.10000000000000001, 0.20000000000000001, 12.5},
     true, "", 7ull, 36ull, 123u},
    {"\011{\"type\":\"result\",\"schemaVersion\":1,\"requestId\":7,\"frameTimestampMs\":1234,\"status\":\"tracking\",\"confidence\":0.9,\"faceRotation\":{\"pitch\":1.5,\"yaw\":-2.5,\"roll\":0.25},\"eyes\":{\"leftOpen\":0.8,\"rightOpen\":0.7},\"mouth\":{\"open\":0.1,\"smile\":0.2},\"diag\":{\"inferenceMs\":12.5},\"frameAck\":{\"sequence\":7,\"payloadBytes\":36,\"checksum\":123}}",
     1, true, "", 7ull, 1234ll, 1,
     {0.90000000000000002, 1.5, -2.5, 0.25, 0.80000000000000004, 0.69999999999999996, 0.10000000000000001, 0.20000000000000001, 12.5},
     true, "", 7ull, 36ull, 123u},
    {"{\"type\":\"result\",\"schemaVersion\":1,\"requestId\":7,\"frameTimestampMs\":1234,\"status\":\"tracking\",\"confidence\":0.9,\"faceRotation\":{\"pitch\":1.5,\"yaw\":-2.5,\"roll\":0.25},\"eyes\":{\"leftOpen\":0.8,\"rightOpen\":0.7},\"mouth\":{\"open\":0.1,\"smile\":0.2},\"diag\":{\"inferenceMs\":12.5},\"frameAck\":{\"sequence\":7,\"payloadBytes\":36,\"checksum\":123}",
     4, false, "unterminated object", 0ull, 0ll, 0,
     {0, 0, 0, 0, 1, 1, 0, 0, 0},
     false, "unterminated object", 0ull, 0ull, 0u},
};

void testFaceCorpusPinned() {
  gGroup = kFace;
  using lvk::tracker::classifyHelperLine;
  using lvk::tracker::ParsedFrameAck;
  using lvk::tracker::ParsedHelperResult;
  using lvk::tracker::parseHelperFrameAck;
  using lvk::tracker::parseHelperResultEnvelope;
  std::size_t index = 0;
  for (const FaceCase& c : kFaceCorpus) {
    const std::string label = "Face corpus " + std::to_string(index++);
    const std::string line = c.line;
    expect(
        static_cast<int>(classifyHelperLine(line)) == c.classify,
        label + ": classification");
    ParsedHelperResult out;
    std::string reason;
    const bool ok = parseHelperResultEnvelope(line, out, reason);
    expect(ok == c.resultOk, label + ": result decision");
    expect(reason == c.resultReason, label + ": result reason");
    const auto& p = out.payload;
    const double actual[9] = {
        p.confidence,     p.faceRotation.pitch, p.faceRotation.yaw,
        p.faceRotation.roll, p.eyes.leftOpen,   p.eyes.rightOpen,
        p.mouth.open,     p.mouth.smile,        p.inferenceMs,
    };
    bool same = out.requestId == c.requestId &&
        out.frameTimestampMs == c.frameTimestampMs &&
        static_cast<int>(p.status) == c.status;
    for (int i = 0; i < 9; ++i) {
      same = same && actual[i] == c.values[i];
    }
    expect(same, label + ": parsed payload");
    ParsedFrameAck ack;
    std::string ackReason;
    const bool ackOk = parseHelperFrameAck(line, ack, ackReason);
    expect(
        ackOk == c.ackOk && ackReason == c.ackReason &&
            ack.sequence == c.sequence && ack.payloadBytes == c.payloadBytes &&
            ack.checksum == c.checksum,
        label + ": frameAck");
    // A Face line is never a Pose result.
    ParsedPoseResult pose;
    std::string poseReason;
    expect(
        !parsePoseResultEnvelope(line, pose, poseReason) || !c.resultOk,
        label + ": accepted Face line is not a Pose result");
  }
  expect(index == 45, "Face corpus size");
}

}  // namespace
