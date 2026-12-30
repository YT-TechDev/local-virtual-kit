// v0.16.0 Phase E / E3: deterministic qualification of the dormant region
// model (region_schedule_policy.h, region_observation.h, region_fusion.h/.cpp).
//
// Runs the actual production E3 modules with injected steady-clock values
// only: no sleeps, no clock reads, no threads, no camera, no OpenCV, no
// helper process, no network, and no files. Expected values are specified
// independently in this file (literal constants, explicit tables, and a
// separately written reference model), never derived from the module under
// test. Pure behavior only: real thread interleavings, lock contention,
// helper execution, and publication races are E5 qualification.
//
// Output contract (checked by tools/check-native-region-model.mjs): on
// success, exactly one stdout line
//   [region-model-smoke] ok checks=<N> policy=<n> scheduling=<n> time=<n>
//   axes=<n> adversarial=<n> retention=<n>
// (one line) and exit 0. On failure, one "[region-model-smoke] FAIL <label>"
// stderr line per failed check, a final stderr summary, and exit 1.

#include <array>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <limits>
#include <optional>
#include <string>
#include <type_traits>
#include <vector>

// Included only so the E3 counter cap can be proven equal to the established
// #616 cap at compile time. No helper-session code is linked or executed.
#include "helper_process_session.h"
#include "region_fusion.h"
#include "region_observation.h"
#include "region_schedule_policy.h"

namespace {

namespace lt = lvk::tracker;

using lt::DispatchDecision;
using lt::GridGateDecision;
using lt::LaneFailureKind;
using lt::LaneStatus;
using lt::LaneStopDisposition;
using lt::LaneTerminalOutcome;
using lt::LaneTransitionResult;
using lt::MailboxOfferOutcome;
using lt::PublishResult;
using lt::RegionAvailability;
using lt::RegionDetection;
using lt::RegionFreshness;
using lt::UpperBodyObservation;
using lt::UpperBodyObservationSlot;
using lt::UpperBodyRegionCounters;
using lt::UpperBodySchedulePolicy;

// ---------------------------------------------------------------------------
// Independently specified constants.

constexpr std::int64_t kInt64Max = std::numeric_limits<std::int64_t>::max();
constexpr std::int64_t kInt64Min = std::numeric_limits<std::int64_t>::min();
constexpr std::uint64_t kUint64Max = std::numeric_limits<std::uint64_t>::max();
constexpr std::uint64_t kCap = 999999999ull;   // #616 diagnostic cap
constexpr std::int64_t kP = 200000000;          // 5 Hz period: 200 ms
constexpr std::int64_t kE = 400000000;          // 2 * P: 400 ms
constexpr std::int64_t kMs = 1000000;
constexpr std::int64_t kBase = 1000000000000;   // arbitrary steady-clock time
constexpr std::int64_t kNow = kBase + 100 * kMs;

constexpr std::uint8_t kSL = 0x01;   // shoulderLine
constexpr std::uint8_t kLUA = 0x02;  // leftUpperArm
constexpr std::uint8_t kLF = 0x04;   // leftForearm
constexpr std::uint8_t kRUA = 0x08;  // rightUpperArm
constexpr std::uint8_t kRF = 0x10;   // rightForearm
constexpr std::uint8_t kAll = 0x1F;

static_assert(lt::kRegionCounterSaturationCap == lt::kHelperTimingSaturationCap,
              "E3 counters must saturate at the established #616 cap");
static_assert(lt::kRegionCounterSaturationCap == kCap,
              "E3 counter cap must be 999999999");
static_assert(lt::kUpperBodyPartCount == 5, "Phase D part set has five parts");
static_assert(lt::kAllUpperBodyPartsMask == kAll, "five-part mask");
static_assert(lt::upperBodyPartBit(lt::UpperBodyPart::ShoulderLine) == kSL &&
                  lt::upperBodyPartBit(lt::UpperBodyPart::LeftUpperArm) == kLUA &&
                  lt::upperBodyPartBit(lt::UpperBodyPart::LeftForearm) == kLF &&
                  lt::upperBodyPartBit(lt::UpperBodyPart::RightUpperArm) == kRUA &&
                  lt::upperBodyPartBit(lt::UpperBodyPart::RightForearm) == kRF,
              "part bit layout");

// Bounded retention, structurally: no E3 model object owns dynamic storage,
// so no observation history can accumulate anywhere in the model.
static_assert(std::is_trivially_destructible_v<UpperBodyObservation>);
static_assert(std::is_trivially_destructible_v<UpperBodyObservationSlot>);
static_assert(std::is_trivially_destructible_v<lt::UpperBodyGridGate>);
static_assert(std::is_trivially_destructible_v<UpperBodyRegionCounters>);
static_assert(std::is_trivially_destructible_v<lt::UpperBodyConsumption>);

// Adversarial #18 (structural): no UpperBody entry point accepts any Face
// input, so Face availability cannot affect UpperBody observations.
static_assert(std::is_same_v<decltype(&UpperBodyObservationSlot::consume),
                             lt::UpperBodyConsumption (UpperBodyObservationSlot::*)(
                                 std::int64_t, UpperBodyRegionCounters&) const noexcept>);
static_assert(std::is_same_v<decltype(&UpperBodyObservationSlot::publish),
                             PublishResult (UpperBodyObservationSlot::*)(
                                 const UpperBodyObservation&, std::int64_t,
                                 UpperBodyRegionCounters&) noexcept>);
static_assert(std::is_same_v<decltype(&lt::UpperBodyGridGate::evaluate),
                             lt::GridGateEvaluation (lt::UpperBodyGridGate::*)(
                                 LaneStatus, std::int64_t) noexcept>);

// ---------------------------------------------------------------------------
// Check bookkeeping.

enum Group {
  kGroupPolicy,
  kGroupScheduling,
  kGroupTime,
  kGroupAxes,
  kGroupAdversarial,
  kGroupRetention,
  kGroupCount,
};

const char* const kGroupNames[kGroupCount] = {
    "policy", "scheduling", "time", "axes", "adversarial", "retention"};

int gChecks = 0;
int gFailures = 0;
int gGroupChecks[kGroupCount] = {};
int gGroup = kGroupPolicy;

void check(bool condition, const std::string& label) {
  ++gChecks;
  ++gGroupChecks[gGroup];
  if (!condition) {
    ++gFailures;
    std::fprintf(stderr, "[region-model-smoke] FAIL %s\n", label.c_str());
  }
}

[[noreturn]] void fatal(const char* label) {
  std::fprintf(stderr, "[region-model-smoke] FATAL %s\n", label);
  std::exit(1);
}

// ---------------------------------------------------------------------------
// Counter field table (all 21 counters; the sizeof assertion fails if a
// counter is added without being listed here).

struct CounterField {
  const char* name;
  std::uint64_t UpperBodyRegionCounters::*member;
};

constexpr CounterField kCounterFields[] = {
    {"offered", &UpperBodyRegionCounters::offered},
    {"skippedRate", &UpperBodyRegionCounters::skippedRate},
    {"skippedLaneUnavailable", &UpperBodyRegionCounters::skippedLaneUnavailable},
    {"skippedContention", &UpperBodyRegionCounters::skippedContention},
    {"missedTicks", &UpperBodyRegionCounters::missedTicks},
    {"superseded", &UpperBodyRegionCounters::superseded},
    {"unfinishedAtStop", &UpperBodyRegionCounters::unfinishedAtStop},
    {"expiredBeforeDispatch", &UpperBodyRegionCounters::expiredBeforeDispatch},
    {"dispatched", &UpperBodyRegionCounters::dispatched},
    {"inferenceFailed", &UpperBodyRegionCounters::inferenceFailed},
    {"sessionFailed", &UpperBodyRegionCounters::sessionFailed},
    {"completedObserved", &UpperBodyRegionCounters::completedObserved},
    {"completedPartial", &UpperBodyRegionCounters::completedPartial},
    {"completedNoDetection", &UpperBodyRegionCounters::completedNoDetection},
    {"onTime", &UpperBodyRegionCounters::onTime},
    {"lateAccepted", &UpperBodyRegionCounters::lateAccepted},
    {"expiredAtPublication", &UpperBodyRegionCounters::expiredAtPublication},
    {"publishRejectedAfterStop", &UpperBodyRegionCounters::publishRejectedAfterStop},
    {"rejectedPreviousGeneration", &UpperBodyRegionCounters::rejectedPreviousGeneration},
    {"rejectedDuplicateOrOlder", &UpperBodyRegionCounters::rejectedDuplicateOrOlder},
    {"expiredAtConsumption", &UpperBodyRegionCounters::expiredAtConsumption},
};

constexpr std::size_t kCounterFieldCount =
    sizeof(kCounterFields) / sizeof(kCounterFields[0]);
static_assert(kCounterFieldCount == 21, "reconciled taxonomy has 21 counters");
static_assert(sizeof(UpperBodyRegionCounters) ==
                  kCounterFieldCount * sizeof(std::uint64_t),
              "every counter must be listed in kCounterFields");

// "name+delta" for every changed counter, in table order; "" if none changed.
std::string counterDelta(const UpperBodyRegionCounters& before,
                         const UpperBodyRegionCounters& after) {
  std::string out;
  for (const CounterField& field : kCounterFields) {
    const std::uint64_t b = before.*field.member;
    const std::uint64_t a = after.*field.member;
    if (a == b) {
      continue;
    }
    if (!out.empty()) {
      out += ",";
    }
    out += field.name;
    out += a > b ? "+" + std::to_string(a - b) : "-" + std::to_string(b - a);
  }
  return out;
}

void setAllCounters(UpperBodyRegionCounters& counters, std::uint64_t value) {
  for (const CounterField& field : kCounterFields) {
    counters.*field.member = value;
  }
}

bool allCountersEqual(const UpperBodyRegionCounters& counters,
                      std::uint64_t value) {
  for (const CounterField& field : kCounterFields) {
    if (counters.*field.member != value) {
      return false;
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// Observation fixtures. Both direction sets satisfy V-DIR, V-HEMI, and V-DEP,
// and no direction of set A equals the same part of set B.

using DirectionSet = std::array<lt::UnitDirection3, lt::kUpperBodyPartCount>;

lt::UnitDirection3 dir(double x, double y, double z) {
  lt::UnitDirection3 v;
  v.x = x;
  v.y = y;
  v.z = z;
  return v;
}

DirectionSet setA() {
  return {{dir(1.0, 0.0, 0.0), dir(0.0, -1.0, 0.0), dir(0.0, -0.6, 0.8),
           dir(0.0, -1.0, 0.0), dir(0.6, -0.8, 0.0)}};
}

DirectionSet setB() {
  return {{dir(0.8, 0.6, 0.0), dir(0.6, -0.8, 0.0), dir(0.0, 0.0, -1.0),
           dir(-0.6, -0.8, 0.0), dir(0.0, 0.6, -0.8)}};
}

UpperBodyObservation makeObs(RegionDetection detection,
                             std::uint8_t mask,
                             const DirectionSet& values,
                             std::uint32_t generation,
                             std::uint64_t sequence,
                             std::int64_t readDoneNs,
                             std::int64_t completedNs) {
  UpperBodyObservation o;
  o.laneGeneration = generation;
  o.captureSequence = sequence;
  o.captureReadDoneNs = readDoneNs;
  o.completedNs = completedNs;
  o.detection = detection;
  for (std::size_t i = 0; i < lt::kUpperBodyPartCount; ++i) {
    if ((mask & (1u << i)) != 0) {
      o.parts[i] = values[i];
    }
  }
  return o;
}

UpperBodyObservation observed(std::uint32_t generation,
                              std::uint64_t sequence,
                              std::int64_t readDoneNs,
                              std::int64_t completedNs,
                              const DirectionSet& values = setA()) {
  return makeObs(RegionDetection::Observed, kAll, values, generation, sequence,
                 readDoneNs, completedNs);
}

UpperBodyObservation partial(std::uint8_t mask,
                             std::uint32_t generation,
                             std::uint64_t sequence,
                             std::int64_t readDoneNs,
                             std::int64_t completedNs,
                             const DirectionSet& values = setB()) {
  return makeObs(RegionDetection::PartialObserved, mask, values, generation,
                 sequence, readDoneNs, completedNs);
}

UpperBodyObservation noDetection(std::uint32_t generation,
                                 std::uint64_t sequence,
                                 std::int64_t readDoneNs,
                                 std::int64_t completedNs) {
  return makeObs(RegionDetection::NoDetection, 0, setA(), generation, sequence,
                 readDoneNs, completedNs);
}

bool sameDirection(const lt::UnitDirection3& a, const lt::UnitDirection3& b) {
  return a.x == b.x && a.y == b.y && a.z == b.z;
}

bool sameObservation(const UpperBodyObservation& a,
                     const UpperBodyObservation& b) {
  if (a.laneGeneration != b.laneGeneration ||
      a.captureSequence != b.captureSequence ||
      a.captureReadDoneNs != b.captureReadDoneNs ||
      a.completedNs != b.completedNs || a.detection != b.detection) {
    return false;
  }
  for (std::size_t i = 0; i < lt::kUpperBodyPartCount; ++i) {
    if (a.parts[i].has_value() != b.parts[i].has_value()) {
      return false;
    }
    if (a.parts[i].has_value() && !sameDirection(*a.parts[i], *b.parts[i])) {
      return false;
    }
  }
  return true;
}

bool sameRecord(const std::optional<UpperBodyObservation>& a,
                const std::optional<UpperBodyObservation>& b) {
  if (a.has_value() != b.has_value()) {
    return false;
  }
  return !a.has_value() || sameObservation(*a, *b);
}

bool hasNoParts(const UpperBodyObservation& o) {
  for (const auto& part : o.parts) {
    if (part.has_value()) {
      return false;
    }
  }
  return true;
}

UpperBodySchedulePolicy policy5() { return UpperBodySchedulePolicy::nominal(); }

UpperBodyObservationSlot makeSlot(std::uint32_t generation) {
  const auto slot = UpperBodyObservationSlot::create(policy5(), generation);
  if (!slot.has_value()) {
    fatal("slot creation unexpectedly failed");
  }
  return *slot;
}

UpperBodyObservationSlot availableSlot(std::uint32_t generation) {
  UpperBodyObservationSlot slot = makeSlot(generation);
  if (slot.markStarting() != LaneTransitionResult::Applied ||
      slot.markAvailable() != LaneTransitionResult::Applied) {
    fatal("slot could not reach Available");
  }
  return slot;
}

lt::GridGateEvaluation evalAndRecord(lt::UpperBodyGridGate& gate,
                                     LaneStatus status,
                                     std::int64_t t,
                                     UpperBodyRegionCounters& counters) {
  const lt::GridGateEvaluation e = gate.evaluate(status, t);
  lt::recordGridGateEvaluation(e, counters);
  return e;
}

bool isOffer(const lt::GridGateEvaluation& e, std::uint64_t missed) {
  return e.decision == GridGateDecision::Offer && e.missedTicks == missed;
}

bool isSkip(const lt::GridGateEvaluation& e, GridGateDecision decision) {
  return e.decision == decision && e.missedTicks == 0;
}

std::uint64_t lcgNext(std::uint64_t& state) {
  state = state * 6364136223846793005ull + 1442695040888963407ull;
  return state >> 33;
}

// Valid PartialObserved masks from the Phase D rules alone: one to four parts,
// and a forearm only with its same-side upper arm (V-DEP).
std::vector<std::uint8_t> validPartialMasks() {
  std::vector<std::uint8_t> masks;
  for (unsigned m = 1; m < kAll; ++m) {
    unsigned count = 0;
    for (unsigned bit = 0; bit < 5; ++bit) {
      count += (m >> bit) & 1u;
    }
    const bool leftOk = (m & kLF) == 0 || (m & kLUA) != 0;
    const bool rightOk = (m & kRF) == 0 || (m & kRUA) != 0;
    if (count >= 1 && count <= 4 && leftOk && rightOk) {
      masks.push_back(static_cast<std::uint8_t>(m));
    }
  }
  return masks;
}

// ---------------------------------------------------------------------------
// A. Policy.

void testPolicy() {
  gGroup = kGroupPolicy;

  const auto p5 = UpperBodySchedulePolicy::fromRateHz(5);
  check(p5.has_value(), "policy: 5 Hz is valid");
  if (p5.has_value()) {
    check(p5->rateHz() == 5u, "policy: 5 Hz keeps its rate");
    check(p5->periodNs() == 200000000, "policy: 5 Hz period is 200 ms");
    check(p5->expiryNs() == 400000000, "policy: 5 Hz expiry is 400 ms");
  }
  const UpperBodySchedulePolicy defaults = UpperBodySchedulePolicy::nominal();
  check(defaults.rateHz() == 5u && defaults.periodNs() == 200000000 &&
            defaults.expiryNs() == 400000000,
        "policy: default is 5 Hz / 200 ms / 400 ms");
  check(lt::kUpperBodyNominalRateHz == 5u && lt::kUpperBodyMinRateHz == 1u &&
            lt::kUpperBodyMaxRateHz == 10u,
        "policy: nominal 5 Hz, valid range 1-10 Hz");

  struct ExpectedPeriod {
    std::uint32_t rate;
    std::int64_t period;
  };
  // ceil(1e9 / rate), computed independently.
  const ExpectedPeriod table[] = {
      {1, 1000000000}, {2, 500000000}, {3, 333333334}, {4, 250000000},
      {5, 200000000},  {6, 166666667}, {7, 142857143}, {8, 125000000},
      {9, 111111112},  {10, 100000000}};
  for (const ExpectedPeriod& row : table) {
    const std::string label = "policy: " + std::to_string(row.rate) + " Hz";
    const auto policy = UpperBodySchedulePolicy::fromRateHz(row.rate);
    check(policy.has_value(), label + " is valid");
    if (!policy.has_value()) {
      continue;
    }
    const std::int64_t rate = static_cast<std::int64_t>(row.rate);
    check(policy->rateHz() == row.rate, label + " keeps the nominal rate");
    check(policy->periodNs() == row.period, label + " period");
    check(policy->expiryNs() == 2 * row.period, label + " expiry is exactly 2P");
    check(policy->periodNs() * rate >= 1000000000 &&
              (policy->periodNs() - 1) * rate < 1000000000,
          label + " period rounded up by less than 1 ns");
  }

  const std::uint32_t invalidRates[] = {
      0u, 11u, 12u, 60u, 1000u, std::numeric_limits<std::uint32_t>::max()};
  for (const std::uint32_t rate : invalidRates) {
    check(!UpperBodySchedulePolicy::fromRateHz(rate).has_value(),
          "policy: rate " + std::to_string(rate) +
              " fails closed (no clamp, no default)");
  }

  check(lt::kFaceRegionSchedule.region == lt::TrackingRegion::Face &&
            lt::kFaceRegionSchedule.mode ==
                lt::RegionScheduleMode::FrameDrivenSynchronous &&
            !lt::kFaceRegionSchedule.expiryEnforced,
        "policy: Face is frame-driven synchronous with no enforced expiry");
  check(lt::kUpperBodyRegionSchedule.region == lt::TrackingRegion::UpperBody &&
            lt::kUpperBodyRegionSchedule.mode ==
                lt::RegionScheduleMode::GridGated &&
            lt::kUpperBodyRegionSchedule.expiryEnforced,
        "policy: UpperBody is grid-gated with enforced expiry");

  // Slot generation starts at 1; 0 fails closed.
  check(!UpperBodyObservationSlot::create(policy5(), 0).has_value(),
        "policy: lane generation 0 fails closed");
  check(UpperBodyObservationSlot::create(policy5(), 1).has_value() &&
            UpperBodyObservationSlot::create(
                policy5(), std::numeric_limits<std::uint32_t>::max())
                .has_value(),
        "policy: lane generations 1 and UINT32_MAX are representable");
}

// ---------------------------------------------------------------------------
// A. Scheduling (grid gate, mailbox outcome accounting, dispatch decision).

void testScheduling() {
  gGroup = kGroupScheduling;
  const UpperBodySchedulePolicy policy = policy5();

  {
    lt::UpperBodyGridGate gate(policy, kBase);
    UpperBodyRegionCounters counters;
    check(gate.gridOriginNs() == kBase, "grid: origin kept");
    check(gate.nextDueNs() == std::optional<std::int64_t>(kBase),
          "grid: initial nextDue is the origin");

    UpperBodyRegionCounters before = counters;
    check(isSkip(evalAndRecord(gate, LaneStatus::Available, kBase - 1, counters),
                 GridGateDecision::SkipRate),
          "grid: 1 ns before the initial grid point is a rate skip");
    check(counterDelta(before, counters) == "skippedRate+1",
          "grid: rate skip counted");
    check(isOffer(evalAndRecord(gate, LaneStatus::Available, kBase, counters), 0),
          "grid: the initial grid point offers");
    check(gate.nextDueNs() == std::optional<std::int64_t>(kBase + kP),
          "grid: nextDue advances to the next grid point");

    check(isSkip(evalAndRecord(gate, LaneStatus::Available, kBase + kP - 1, counters),
                 GridGateDecision::SkipRate),
          "grid: nextDue - 1 ns is a rate skip");
    check(isOffer(evalAndRecord(gate, LaneStatus::Available, kBase + kP, counters), 0),
          "grid: exactly nextDue offers");
    check(gate.nextDueNs() == std::optional<std::int64_t>(kBase + 2 * kP),
          "grid: nextDue after an exact offer");

    // Several captures within one interval: only the first offers.
    check(isOffer(evalAndRecord(gate, LaneStatus::Available, kBase + 2 * kP + 1, counters), 0),
          "grid: first capture of an interval offers");
    check(isSkip(evalAndRecord(gate, LaneStatus::Available, kBase + 2 * kP + 2, counters),
                 GridGateDecision::SkipRate) &&
              isSkip(evalAndRecord(gate, LaneStatus::Available, kBase + 3 * kP - 1, counters),
                     GridGateDecision::SkipRate),
          "grid: later captures of the same interval are rate skips");
    check(gate.nextDueNs() == std::optional<std::int64_t>(kBase + 3 * kP),
          "grid: rate skips leave nextDue unchanged");

    // Long gap: exact missedTicks, no catch-up.
    before = counters;
    check(isOffer(evalAndRecord(gate, LaneStatus::Available, kBase + 10 * kP + 123, counters), 7),
          "grid: long gap offers once with missedTicks = 7");
    check(counterDelta(before, counters) == "missedTicks+7",
          "grid: missedTicks counted exactly");
    check(gate.nextDueNs() == std::optional<std::int64_t>(kBase + 11 * kP),
          "grid: nextDue is the first grid point strictly after t");
    bool burstSkipped = true;
    for (std::int64_t k = 1; k <= 50; ++k) {
      burstSkipped = burstSkipped &&
                     isSkip(evalAndRecord(gate, LaneStatus::Available,
                                          kBase + 10 * kP + 123 + k * kMs, counters),
                            GridGateDecision::SkipRate);
    }
    check(burstSkipped, "grid: no catch-up burst after missed intervals");
    check(isOffer(evalAndRecord(gate, LaneStatus::Available, kBase + 11 * kP, counters), 0),
          "grid: the next grid point offers normally");
    check(isOffer(evalAndRecord(gate, LaneStatus::Available, kBase + 17 * kP, counters), 5),
          "grid: gap ending exactly on a grid point misses 5 ticks");
    check(gate.nextDueNs() == std::optional<std::int64_t>(kBase + 18 * kP),
          "grid: nextDue after an exact-grid gap");

    // Time regression after an offer never offers twice in one interval.
    check(isSkip(evalAndRecord(gate, LaneStatus::Available, kBase + 17 * kP - 1000, counters),
                 GridGateDecision::SkipRate) &&
              isSkip(evalAndRecord(gate, LaneStatus::Available, kBase + 17 * kP, counters),
                     GridGateDecision::SkipRate),
          "grid: regressed or repeated capture time is a rate skip");
    check(counters.missedTicks == 12 && counters.offered == 0,
          "grid: gate counts missedTicks and never counts offered itself");
  }

  {
    // Lane unavailable: counted, no offer, nextDue untouched.
    lt::UpperBodyGridGate gate(policy, kBase);
    UpperBodyRegionCounters counters;
    const LaneStatus unavailable[] = {
        LaneStatus::NotStarted, LaneStatus::Starting,     LaneStatus::Failed,
        LaneStatus::Stopping,   LaneStatus::Stopped,      LaneStatus::StopDeferred,
        LaneStatus::StopUnknown, static_cast<LaneStatus>(200)};
    for (const LaneStatus status : unavailable) {
      const UpperBodyRegionCounters before = counters;
      check(isSkip(evalAndRecord(gate, status, kBase + 3 * kP, counters),
                   GridGateDecision::SkipLaneUnavailable),
            "grid: lane status " + std::to_string(static_cast<int>(status)) +
                " is a lane-unavailable skip");
      check(counterDelta(before, counters) == "skippedLaneUnavailable+1",
            "grid: lane-unavailable skip counted");
    }
    check(gate.nextDueNs() == std::optional<std::int64_t>(kBase),
          "grid: lane-unavailable skips leave nextDue unchanged");
    check(isOffer(evalAndRecord(gate, LaneStatus::Available, kBase + 3 * kP, counters), 3),
          "grid: once available, the literal rule counts missed grid points");
  }

  {
    // Adjacent offers on opposite sides of a grid boundary (< P apart).
    lt::UpperBodyGridGate gate(policy, 0);
    const lt::GridGateEvaluation first = gate.evaluate(LaneStatus::Available, 130 * kMs);
    const lt::GridGateEvaluation second =
        gate.evaluate(LaneStatus::Available, 200 * kMs + 100000);
    check(isOffer(first, 0) && isOffer(second, 0),
          "grid: offers at +130 ms and +200.1 ms are both allowed");
    check((200 * kMs + 100000) - 130 * kMs < kP,
          "grid: no minimum offer interval is asserted (70.1 ms < P)");
  }

  {
    // Overflow-safe grid arithmetic at the int64 boundaries.
    lt::UpperBodyGridGate fullRange(policy, kInt64Min);
    UpperBodyRegionCounters counters;
    const lt::GridGateEvaluation e =
        evalAndRecord(fullRange, LaneStatus::Available, kInt64Max, counters);
    // floor((2^64 - 1) / 2e8) = 92233720368 (remainder 109551615).
    check(isOffer(e, 92233720368ull),
          "grid: full int64 span offers with exact missedTicks");
    check(!fullRange.nextDueNs().has_value(),
          "grid: an unrepresentable next grid point exhausts the gate");
    check(counters.missedTicks == kCap, "grid: huge missedTicks saturate the counter");
    check(isSkip(fullRange.evaluate(LaneStatus::Available, kInt64Max),
                 GridGateDecision::SkipRate),
          "grid: an exhausted gate only rate-skips");

    lt::UpperBodyGridGate nearMax(policy, kInt64Max - 2 * kP);
    check(isOffer(nearMax.evaluate(LaneStatus::Available, kInt64Max - 2 * kP), 0) &&
              nearMax.nextDueNs() == std::optional<std::int64_t>(kInt64Max - kP),
          "grid: offer near INT64_MAX");
    check(isOffer(nearMax.evaluate(LaneStatus::Available, kInt64Max - kP), 0) &&
              nearMax.nextDueNs() == std::optional<std::int64_t>(kInt64Max),
          "grid: INT64_MAX itself is a representable grid point");
    check(isOffer(nearMax.evaluate(LaneStatus::Available, kInt64Max), 0) &&
              !nearMax.nextDueNs().has_value(),
          "grid: offer at INT64_MAX exhausts the gate");

    lt::UpperBodyGridGate halfStep(policy, kInt64Max - kP / 2);
    check(isOffer(halfStep.evaluate(LaneStatus::Available, kInt64Max - kP / 2), 0) &&
              !halfStep.nextDueNs().has_value() &&
              isSkip(halfStep.evaluate(LaneStatus::Available, kInt64Max),
                     GridGateDecision::SkipRate),
          "grid: next grid point beyond INT64_MAX is never offered");

    lt::UpperBodyGridGate negative(policy, -10 * kP - 5);
    check(isOffer(negative.evaluate(LaneStatus::Available, -5), 10) &&
              negative.nextDueNs() == std::optional<std::int64_t>(kP - 5),
          "grid: negative steady-clock values are handled exactly");
  }

  {
    // Mailbox offer outcome accounting (the mailbox itself is E5).
    UpperBodyRegionCounters counters;
    struct OfferCase {
      MailboxOfferOutcome outcome;
      const char* delta;
    };
    const OfferCase cases[] = {
        {MailboxOfferOutcome::Accepted, "offered+1"},
        {MailboxOfferOutcome::AcceptedDisplacingPending, "offered+1,superseded+1"},
        {MailboxOfferOutcome::SkippedContention, "skippedContention+1"},
        {MailboxOfferOutcome::SkippedClosed, "skippedLaneUnavailable+1"},
        {static_cast<MailboxOfferOutcome>(77), ""},
    };
    for (const OfferCase& c : cases) {
      const UpperBodyRegionCounters before = counters;
      lt::recordMailboxOfferOutcome(c.outcome, counters);
      check(counterDelta(before, counters) == c.delta,
            std::string("offer: outcome accounting ") + c.delta);
    }
  }

  {
    // Dispatch decision (R2 §7.3/§7.4 order) at the expiry boundary.
    struct DispatchCase {
      std::int64_t now;
      bool stop;
      DispatchDecision decision;
      const char* delta;
      const char* label;
    };
    const DispatchCase cases[] = {
        {kBase, false, DispatchDecision::Dispatch, "dispatched+1", "age 0 dispatches"},
        {kBase + kE, false, DispatchDecision::Dispatch, "dispatched+1", "age E dispatches"},
        {kBase + kE + 1, false, DispatchDecision::ExpiredBeforeDispatch,
         "expiredBeforeDispatch+1", "age E + 1 ns expires before dispatch"},
        {kBase - 1, false, DispatchDecision::InconsistentTime, "",
         "now before read completion is inconsistent (no dispatch, no counter)"},
        {kBase + kE + 1, true, DispatchDecision::UnfinishedAtStop, "unfinishedAtStop+1",
         "stop observed wins over expiry"},
        {kBase - 1, true, DispatchDecision::UnfinishedAtStop, "unfinishedAtStop+1",
         "stop observed wins over inconsistent time"},
        {kBase, true, DispatchDecision::UnfinishedAtStop, "unfinishedAtStop+1",
         "stop observed: never dispatched"},
    };
    for (const DispatchCase& c : cases) {
      UpperBodyRegionCounters counters;
      const DispatchDecision d =
          lt::decideUpperBodyDispatch(policy, kBase, c.now, c.stop, counters);
      check(d == c.decision, std::string("dispatch: ") + c.label);
      check(counterDelta(UpperBodyRegionCounters{}, counters) == c.delta,
            std::string("dispatch counters: ") + c.label);
    }
  }

  {
    // T-F05-5: bursty injected capture times against an independent
    // interval-index reference: offer iff the capture's grid interval index
    // k = floor((t - t0) / P) exceeds the last offered index; missed ticks
    // = k - lastK - 1.
    lt::UpperBodyGridGate gate(policy, kBase);
    UpperBodyRegionCounters counters;
    std::uint64_t lcg = 0x9E3779B97F4A7C15ull;
    std::int64_t t = kBase - 50 * kMs;
    std::int64_t refLastK = -1;
    std::uint64_t refMissed = 0;
    std::uint64_t offers = 0;
    std::uint64_t mismatches = 0;
    std::uint64_t shortGaps = 0;
    std::int64_t lastOfferT = 0;
    bool haveOffer = false;
    constexpr int kCaptures = 20000;
    for (int i = 0; i < kCaptures; ++i) {
      const std::uint64_t r = lcgNext(lcg) % 100;
      std::int64_t dt = 0;
      if (r < 50) {
        dt = static_cast<std::int64_t>(lcgNext(lcg) % 1000);  // burst, may repeat t
      } else if (r < 90) {
        dt = 33 * kMs + static_cast<std::int64_t>(lcgNext(lcg) % kMs);
      } else if (r < 98) {
        dt = static_cast<std::int64_t>(lcgNext(lcg) % (5 * kP));
      } else {
        dt = static_cast<std::int64_t>(lcgNext(lcg) % (5000 * kMs));  // long gap
      }
      t += dt;
      const bool available = (lcgNext(lcg) % 10) != 0;
      const lt::GridGateEvaluation e = evalAndRecord(
          gate, available ? LaneStatus::Available : LaneStatus::Starting, t, counters);

      GridGateDecision expected = GridGateDecision::SkipRate;
      std::uint64_t expectedMissed = 0;
      if (!available) {
        expected = GridGateDecision::SkipLaneUnavailable;
      } else if (t >= kBase) {
        const std::int64_t k = (t - kBase) / kP;
        if (k > refLastK) {
          expected = GridGateDecision::Offer;
          expectedMissed = static_cast<std::uint64_t>(k - refLastK - 1);
          refLastK = k;
        }
      }
      if (e.decision != expected || e.missedTicks != expectedMissed) {
        ++mismatches;
      }
      if (e.decision == GridGateDecision::Offer) {
        ++offers;
        refMissed += expectedMissed;
        if (haveOffer && t - lastOfferT < kP) {
          ++shortGaps;
        }
        lastOfferT = t;
        haveOffer = true;
      }
    }
    check(mismatches == 0,
          "T-F05-5: every decision and missedTicks matches the reference");
    check(refLastK >= 0 &&
              offers + refMissed == static_cast<std::uint64_t>(refLastK + 1),
          "T-F05-5: each grid point up to the last offer is offered or missed exactly once");
    check(counters.missedTicks == refMissed, "T-F05-5: missedTicks counter exact");
    check(offers <= static_cast<std::uint64_t>((t - kBase) / kP + 1),
          "T-F05-5: long-run offer rate <= 1/P");
    check(shortGaps > 0,
          "T-F05-5: offers less than P apart occur (no minimum interval guaranteed)");
    check(counters.skippedRate + counters.skippedLaneUnavailable + offers ==
              static_cast<std::uint64_t>(kCaptures),
          "T-F05-5: every evaluation is exactly one offer or one skip");
  }
}

// ---------------------------------------------------------------------------
// Time arithmetic and defensive boundaries.

// E3-F01: a retained record cannot be consumed before its accepted
// publication time. Times: capture read completion R, completion R + 10 ms,
// publication R + 20 ms. Expected values are literal.
void testConsumptionOrdering() {
  constexpr std::int64_t kR = kBase;
  constexpr std::int64_t kC = kBase + 10 * kMs;
  constexpr std::int64_t kPub = kBase + 20 * kMs;

  UpperBodyObservationSlot slot = availableSlot(1);
  UpperBodyRegionCounters counters;
  const UpperBodyObservation o = observed(1, 10, kR, kC);
  check(slot.publish(o, kPub, counters) == PublishResult::Replaced &&
            slot.acceptedPublicationNs() == std::optional<std::int64_t>(kPub),
        "F01: accepted publication time recorded");

  // 1-4. Before capture, between capture and completion, exactly at
  // completion with a later publication, and 1 ns before publication.
  struct EarlyCase {
    std::int64_t at;
    const char* label;
  };
  const EarlyCase early[] = {
      {kR - 1, "before capture"},
      {kR, "exactly at capture"},
      {kR + 5 * kMs, "between capture and completion"},
      {kC, "exactly at completion (publication later)"},
      {kPub - 1, "1 ns before publication"},
      {kInt64Min, "at INT64_MIN"},
  };
  for (const EarlyCase& c : early) {
    const UpperBodyRegionCounters before = counters;
    const lt::UpperBodyConsumption r = slot.consume(c.at, counters);
    check(r.freshness == RegionFreshness::InconsistentTime && r.usablePartMask == 0 &&
              r.ageNs == 0 && r.detection == RegionDetection::Observed &&
              r.availability == RegionAvailability::Available,
          std::string("F01: consumption ") + c.label + " is inconsistent and unusable");
    check(counterDelta(before, counters).empty() &&
              sameRecord(slot.record(), std::optional<UpperBodyObservation>(o)) &&
              slot.acceptedPublicationNs() == std::optional<std::int64_t>(kPub) &&
              slot.lastAcceptedCaptureSequence() == std::optional<std::uint64_t>(10),
          std::string("F01: consumption ") + c.label +
              " mutates no record, metadata, or counter");
  }

  // 5-6. At and after publication: age stays measured from capture, with
  // the exact P and E boundaries.
  struct LateCase {
    std::int64_t at;
    RegionFreshness freshness;
    std::uint8_t mask;
    const char* delta;
    const char* label;
  };
  const LateCase late[] = {
      {kPub, RegionFreshness::Fresh, kAll, "", "exactly at publication is Fresh"},
      {kPub + 1, RegionFreshness::Fresh, kAll, "", "1 ns after publication is Fresh"},
      {kR + kP, RegionFreshness::Fresh, kAll, "", "at capture + P is Fresh"},
      {kR + kP + 1, RegionFreshness::Retained, kAll, "", "at capture + P + 1 ns is Retained"},
      {kR + kE, RegionFreshness::Retained, kAll, "", "at capture + E is Retained"},
      {kR + kE + 1, RegionFreshness::Stale, 0, "expiredAtConsumption+1",
       "at capture + E + 1 ns is Stale"},
  };
  for (const LateCase& c : late) {
    const UpperBodyRegionCounters before = counters;
    const lt::UpperBodyConsumption r = slot.consume(c.at, counters);
    check(r.freshness == c.freshness && r.usablePartMask == c.mask &&
              r.ageNs == static_cast<std::uint64_t>(c.at - kR) &&
              counterDelta(before, counters) == c.delta,
          std::string("F01: consumption ") + c.label);
  }

  // 7. Rejected publications never change the accepted publication time.
  {
    const UpperBodyRegionCounters before = counters;
    UpperBodyObservation invalid = observed(1, 20, kPub + kMs, kPub + kMs);
    invalid.parts[0] = dir(-1.0, 0.0, 0.0);
    const PublishResult rejected[] = {
        slot.publish(observed(1, 10, kPub + kMs, kPub + kMs, setB()), kPub + 2 * kMs,
                     counters),
        slot.publish(observed(1, 9, kPub + kMs, kPub + kMs, setB()), kPub + 3 * kMs,
                     counters),
        slot.publish(observed(2, 21, kPub + kMs, kPub + kMs, setB()), kPub + 4 * kMs,
                     counters),
        slot.publish(observed(1, 22, kPub, kPub, setB()), kPub + kE + 1, counters),
        slot.publish(invalid, kPub + 5 * kMs, counters),
        slot.publish(observed(1, 23, kPub + 9 * kMs, kPub + 8 * kMs, setB()),
                     kPub + 9 * kMs, counters),
    };
    check(rejected[0] == PublishResult::RejectedDuplicateOrOlder &&
              rejected[1] == PublishResult::RejectedDuplicateOrOlder &&
              rejected[2] == PublishResult::RejectedPreviousGeneration &&
              rejected[3] == PublishResult::RejectedExpired &&
              rejected[4] == PublishResult::RejectedInvalidContent &&
              rejected[5] == PublishResult::RejectedInconsistentTime,
          "F01: rejection fixtures are rejected for the expected reasons");
    check(slot.acceptedPublicationNs() == std::optional<std::int64_t>(kPub) &&
              sameRecord(slot.record(), std::optional<UpperBodyObservation>(o)) &&
              slot.lastAcceptedCaptureSequence() == std::optional<std::uint64_t>(10) &&
              counterDelta(before, counters) ==
                  "expiredAtPublication+1,rejectedPreviousGeneration+1,"
                  "rejectedDuplicateOrOlder+2",
          "F01: rejected publications keep record, publication time, and sequence");
    const UpperBodyRegionCounters beforeConsume = counters;
    check(slot.consume(kPub + kMs, counters).freshness == RegionFreshness::Fresh &&
              slot.consume(kPub - 1, counters).freshness ==
                  RegionFreshness::InconsistentTime &&
              counterDelta(beforeConsume, counters).empty(),
          "F01: the ordering guard still uses the accepted publication time");
  }

  // 8. A successful replacement updates the publication metadata: a time
  // after the old publication but before the new one is now inconsistent.
  {
    constexpr std::int64_t kR2 = kBase + 50 * kMs;
    constexpr std::int64_t kPub2 = kBase + 100 * kMs;
    const UpperBodyObservation o2 =
        partial(kSL | kRUA, 1, 11, kR2, kBase + 60 * kMs);
    check(slot.publish(o2, kPub2, counters) == PublishResult::Replaced &&
              slot.acceptedPublicationNs() == std::optional<std::int64_t>(kPub2) &&
              sameRecord(slot.record(), std::optional<UpperBodyObservation>(o2)),
          "F01: replacement updates the accepted publication time");
    const UpperBodyRegionCounters before = counters;
    const lt::UpperBodyConsumption between = slot.consume(kPub2 - 1, counters);
    const lt::UpperBodyConsumption afterOld = slot.consume(kPub + kMs, counters);
    check(between.freshness == RegionFreshness::InconsistentTime &&
              between.usablePartMask == 0 &&
              afterOld.freshness == RegionFreshness::InconsistentTime &&
              afterOld.usablePartMask == 0 && counterDelta(before, counters).empty(),
          "F01: consumption before the new publication is inconsistent");
    const lt::UpperBodyConsumption at = slot.consume(kPub2, counters);
    check(at.freshness == RegionFreshness::Fresh && at.usablePartMask == (kSL | kRUA) &&
              at.ageNs == static_cast<std::uint64_t>(kPub2 - kR2),
          "F01: consumption at the new publication uses the new capture age");
  }

  // 9. Failure and stop clear the record and its publication metadata; no
  // later publication or consumption time restores usable values.
  {
    UpperBodyObservationSlot failed = availableSlot(1);
    UpperBodyObservationSlot stopped = availableSlot(1);
    UpperBodyRegionCounters local;
    (void)failed.publish(observed(1, 1, kR, kC), kPub, local);
    (void)stopped.publish(observed(1, 1, kR, kC), kPub, local);
    (void)failed.fail(LaneFailureKind::OrdinaryFailure, local);
    (void)stopped.beginStopping();
    const UpperBodyRegionCounters before = local;
    bool cleared = !failed.acceptedPublicationNs().has_value() &&
                   !stopped.acceptedPublicationNs().has_value();
    const std::int64_t times[] = {kInt64Min, kR, kPub - 1, kPub, kR + kP, kInt64Max};
    for (const std::int64_t t : times) {
      const lt::UpperBodyConsumption f = failed.consume(t, local);
      const lt::UpperBodyConsumption s = stopped.consume(t, local);
      cleared = cleared && f.freshness == RegionFreshness::NoRecord &&
                f.usablePartMask == 0 && !f.record.has_value() &&
                s.freshness == RegionFreshness::NoRecord && s.usablePartMask == 0 &&
                !s.record.has_value();
    }
    check(cleared && counterDelta(before, local).empty(),
          "F01: failure and stop leave no publication metadata or usable values");
    check(stopped.publish(observed(1, 2, kPub, kPub), kPub, local) ==
                  PublishResult::RejectedAfterStop &&
              !stopped.acceptedPublicationNs().has_value() &&
              stopped.consume(kPub, local).usablePartMask == 0,
          "F01: post-stop publication cannot restore publication metadata");
  }
}

void testTime() {
  gGroup = kGroupTime;
  const UpperBodySchedulePolicy policy = policy5();

  check(lt::checkedElapsedNs(0, 0) == std::optional<std::uint64_t>(0) &&
            lt::checkedElapsedNs(-5, 5) == std::optional<std::uint64_t>(10) &&
            lt::checkedElapsedNs(-1, 0) == std::optional<std::uint64_t>(1) &&
            lt::checkedElapsedNs(kInt64Max - 1, kInt64Max) ==
                std::optional<std::uint64_t>(1),
        "time: small exact differences");
  check(lt::checkedElapsedNs(kInt64Min, kInt64Max) ==
                std::optional<std::uint64_t>(kUint64Max) &&
            lt::checkedElapsedNs(kInt64Min, -1) ==
                std::optional<std::uint64_t>(
                    static_cast<std::uint64_t>(kInt64Max)),
        "time: full int64 span is exact without overflow");
  check(!lt::checkedElapsedNs(10, 9).has_value() &&
            !lt::checkedElapsedNs(kInt64Max, kInt64Min).has_value(),
        "time: inverted ordering is rejected");

  struct FreshCase {
    std::uint64_t age;
    RegionFreshness freshness;
    const char* label;
  };
  const FreshCase freshCases[] = {
      {0, RegionFreshness::Fresh, "age 0 is Fresh"},
      {200000000, RegionFreshness::Fresh, "age P is Fresh"},
      {200000001, RegionFreshness::Retained, "age P + 1 ns is Retained"},
      {399999999, RegionFreshness::Retained, "age E - 1 ns is Retained"},
      {400000000, RegionFreshness::Retained, "age E is Retained"},
      {400000001, RegionFreshness::Stale, "age E + 1 ns is Stale"},
      {kUint64Max, RegionFreshness::Stale, "age 2^64 - 1 is Stale"},
  };
  for (const FreshCase& c : freshCases) {
    check(lt::classifyUpperBodyFreshness(c.age, policy) == c.freshness,
          std::string("time: ") + c.label);
  }
  const UpperBodySchedulePolicy policy3 = *UpperBodySchedulePolicy::fromRateHz(3);
  check(lt::classifyUpperBodyFreshness(333333334, policy3) == RegionFreshness::Fresh &&
            lt::classifyUpperBodyFreshness(333333335, policy3) ==
                RegionFreshness::Retained &&
            lt::classifyUpperBodyFreshness(666666668, policy3) ==
                RegionFreshness::Retained &&
            lt::classifyUpperBodyFreshness(666666669, policy3) == RegionFreshness::Stale,
        "time: 3 Hz boundaries follow the rounded P and E = 2P");

  {
    // Publication after a valid completion: on-time/late is judged at the
    // publication time (the completion age here is only 10 ms).
    UpperBodyObservationSlot slot = availableSlot(1);
    UpperBodyRegionCounters counters;
    check(slot.publish(observed(1, 1, kBase, kBase + 10 * kMs), kBase + 150 * kMs,
                       counters) == PublishResult::Replaced &&
              counterDelta(UpperBodyRegionCounters{}, counters) ==
                  "completedObserved+1,onTime+1",
          "time: publication at 150 ms after a 10 ms completion is on time");
    UpperBodyRegionCounters later;
    check(slot.publish(observed(1, 2, kBase, kBase + 10 * kMs), kBase + 250 * kMs,
                       later) == PublishResult::Replaced &&
              counterDelta(UpperBodyRegionCounters{}, later) ==
                  "completedObserved+1,lateAccepted+1",
          "time: publication at 250 ms after a 10 ms completion is late-accepted");
  }

  {
    // Large representable values near INT64_MAX.
    UpperBodyObservationSlot slot = availableSlot(1);
    UpperBodyRegionCounters counters;
    check(slot.publish(observed(1, 1, kInt64Max - kE, kInt64Max - 1), kInt64Max,
                       counters) == PublishResult::Replaced,
          "time: publication at INT64_MAX with age exactly E is accepted");
    const lt::UpperBodyConsumption c = slot.consume(kInt64Max, counters);
    check(c.freshness == RegionFreshness::Retained &&
              c.ageNs == static_cast<std::uint64_t>(kE) && c.usablePartMask == kAll,
          "time: consumption at INT64_MAX is Retained with exact age");
    const UpperBodyRegionCounters before = counters;
    const lt::UpperBodyConsumption inverted = slot.consume(kInt64Min, counters);
    check(inverted.freshness == RegionFreshness::InconsistentTime &&
              inverted.usablePartMask == 0 && counterDelta(before, counters).empty(),
          "time: consumption before the capture time is inconsistent, unusable, uncounted");
    const lt::UpperBodyConsumption justBefore = slot.consume(kInt64Max - 1, counters);
    check(justBefore.freshness == RegionFreshness::InconsistentTime &&
              justBefore.usablePartMask == 0 && counterDelta(before, counters).empty() &&
              slot.acceptedPublicationNs() == std::optional<std::int64_t>(kInt64Max),
          "time: consumption 1 ns before publication at INT64_MAX is inconsistent");
  }

  {
    // Large representable values near INT64_MIN; the full span is Stale.
    UpperBodyObservationSlot slot = availableSlot(1);
    UpperBodyRegionCounters counters;
    check(slot.publish(observed(1, 1, kInt64Min, kInt64Min + 1), kInt64Min + 2,
                       counters) == PublishResult::Replaced,
          "time: publication near INT64_MIN is accepted");
    const UpperBodyRegionCounters beforeEarly = counters;
    const lt::UpperBodyConsumption atCapture = slot.consume(kInt64Min, counters);
    const lt::UpperBodyConsumption beforePublication =
        slot.consume(kInt64Min + 1, counters);
    check(atCapture.freshness == RegionFreshness::InconsistentTime &&
              atCapture.usablePartMask == 0 && atCapture.ageNs == 0 &&
              beforePublication.freshness == RegionFreshness::InconsistentTime &&
              beforePublication.usablePartMask == 0 &&
              counterDelta(beforeEarly, counters).empty(),
          "time: consumption at INT64_MIN before publication is inconsistent");
    const lt::UpperBodyConsumption atPublication = slot.consume(kInt64Min + 2, counters);
    check(atPublication.freshness == RegionFreshness::Fresh &&
              atPublication.ageNs == 2 && atPublication.usablePartMask == kAll,
          "time: consumption at the publication time near INT64_MIN is Fresh");
    const UpperBodyRegionCounters before = counters;
    const lt::UpperBodyConsumption c = slot.consume(kInt64Max, counters);
    check(c.freshness == RegionFreshness::Stale && c.ageNs == kUint64Max &&
              c.usablePartMask == 0 &&
              counterDelta(before, counters) == "expiredAtConsumption+1",
          "time: full-span age is exact (2^64 - 1) and Stale");
    UpperBodyRegionCounters dispatchCounters;
    check(lt::decideUpperBodyDispatch(policy, kInt64Min, kInt64Max, false,
                                      dispatchCounters) ==
              DispatchDecision::ExpiredBeforeDispatch,
          "time: full-span dispatch age expires without overflow");
  }

  {
    // Inconsistent local time ordering at publication never mutates.
    UpperBodyObservationSlot slot = availableSlot(1);
    UpperBodyRegionCounters counters;
    check(slot.publish(observed(1, 1, kBase, kBase + kMs), kBase + 2 * kMs,
                       counters) == PublishResult::Replaced,
          "time: baseline publication");
    const std::optional<UpperBodyObservation> prior = slot.record();
    const UpperBodyRegionCounters before = counters;
    check(slot.publish(observed(1, 2, kBase + 10 * kMs, kBase + 9 * kMs),
                       kBase + 20 * kMs, counters) ==
              PublishResult::RejectedInconsistentTime,
          "time: completion before read completion is rejected");
    check(slot.publish(observed(1, 3, kBase + 10 * kMs, kBase + 30 * kMs),
                       kBase + 20 * kMs, counters) ==
              PublishResult::RejectedInconsistentTime,
          "time: publication before completion is rejected");
    check(sameRecord(slot.record(), prior) && counterDelta(before, counters).empty() &&
              slot.lastAcceptedCaptureSequence() == std::optional<std::uint64_t>(1),
          "time: inconsistent ordering leaves record, sequence, and counters unchanged");
  }

  {
    // Stale consumption without new publication: never re-stamped.
    UpperBodyObservationSlot slot = availableSlot(1);
    UpperBodyRegionCounters counters;
    const UpperBodyObservation o = observed(1, 7, kBase, kBase + kMs);
    check(slot.publish(o, kBase + 2 * kMs, counters) == PublishResult::Replaced,
          "time: stale-sequence baseline publication");
    bool unchanged = true;
    bool unusable = true;
    for (std::int64_t k = 1; k <= 5; ++k) {
      const lt::UpperBodyConsumption c = slot.consume(kBase + kE + k * kE, counters);
      unchanged = unchanged && c.record.has_value() && sameObservation(*c.record, o) &&
                  sameRecord(slot.record(), std::optional<UpperBodyObservation>(o));
      unusable = unusable && c.freshness == RegionFreshness::Stale && c.usablePartMask == 0;
    }
    check(unchanged, "time: repeated stale consumption never re-stamps the record");
    check(unusable && counters.expiredAtConsumption == 5,
          "time: every stale consumption is unusable and counted");
  }

  testConsumptionOrdering();
}

// ---------------------------------------------------------------------------
// B. Detection, freshness, availability, and the event-effect table.

enum class RecordState { None, Observed, Partial, NoDetection };

const char* recordStateName(RecordState state) {
  switch (state) {
    case RecordState::None:
      return "None";
    case RecordState::Observed:
      return "Observed";
    case RecordState::Partial:
      return "PartialObserved";
    case RecordState::NoDetection:
      return "NoDetection";
  }
  return "?";
}

enum class Effect { Unchanged, Replace, Clear };

struct TableEvent {
  const char* name;
  Effect effect;
  const char* delta;
  bool isPublish;
  PublishResult publishResult;
};

// Phase C-R1 §8.2 event -> effect table with the R2 amendments
// (expiredAtPublication, post-stop rejection, mailbox events).
const TableEvent kTableEvents[] = {
    {"publish Observed", Effect::Replace, "completedObserved+1,onTime+1", true,
     PublishResult::Replaced},
    {"publish PartialObserved", Effect::Replace, "completedPartial+1,onTime+1", true,
     PublishResult::Replaced},
    {"publish NoDetection", Effect::Replace, "completedNoDetection+1,onTime+1", true,
     PublishResult::Replaced},
    {"rate skip", Effect::Unchanged, "skippedRate+1", false, PublishResult::Replaced},
    {"lane-unavailable skip (stale mirror)", Effect::Unchanged,
     "skippedLaneUnavailable+1", false, PublishResult::Replaced},
    {"mailbox offer", Effect::Unchanged, "offered+1", false, PublishResult::Replaced},
    {"contention skip", Effect::Unchanged, "skippedContention+1", false,
     PublishResult::Replaced},
    {"closed-mailbox skip", Effect::Unchanged, "skippedLaneUnavailable+1", false,
     PublishResult::Replaced},
    {"mailbox supersession", Effect::Unchanged, "offered+1,superseded+1", false,
     PublishResult::Replaced},
    {"unfinished at stop", Effect::Unchanged, "unfinishedAtStop+1", false,
     PublishResult::Replaced},
    {"expiry before dispatch", Effect::Unchanged, "expiredBeforeDispatch+1", false,
     PublishResult::Replaced},
    {"dispatch", Effect::Unchanged, "dispatched+1", false, PublishResult::Replaced},
    {"inference failed (reserved)", Effect::Unchanged, "inferenceFailed+1", false,
     PublishResult::Replaced},
    {"expiry at publication", Effect::Unchanged, "expiredAtPublication+1", true,
     PublishResult::RejectedExpired},
    {"expiry at consumption", Effect::Unchanged, "expiredAtConsumption+1", false,
     PublishResult::Replaced},
    {"previous generation", Effect::Unchanged, "rejectedPreviousGeneration+1", true,
     PublishResult::RejectedPreviousGeneration},
    {"duplicate capture sequence", Effect::Unchanged, "rejectedDuplicateOrOlder+1",
     true, PublishResult::RejectedDuplicateOrOlder},
    {"older capture sequence", Effect::Unchanged, "rejectedDuplicateOrOlder+1", true,
     PublishResult::RejectedDuplicateOrOlder},
    {"invalid content", Effect::Unchanged, "", true,
     PublishResult::RejectedInvalidContent},
    {"inconsistent time ordering", Effect::Unchanged, "", true,
     PublishResult::RejectedInconsistentTime},
    {"session failed", Effect::Clear, "sessionFailed+1", false, PublishResult::Replaced},
    {"stop", Effect::Clear, "", false, PublishResult::Replaced},
};

constexpr std::size_t kTableEventCount = sizeof(kTableEvents) / sizeof(kTableEvents[0]);
constexpr std::size_t kEventDuplicate = 16;
constexpr std::size_t kEventOlder = 17;
constexpr std::size_t kEventExpiryAtConsumption = 14;
constexpr std::size_t kEventSessionFailed = 20;

// Establishes the record state with capture sequence 100 (generation 2),
// read completion kBase, published fresh at kBase + 60 ms.
void establish(UpperBodyObservationSlot& slot, RecordState state) {
  UpperBodyRegionCounters setup;
  PublishResult r = PublishResult::Replaced;
  switch (state) {
    case RecordState::None:
      return;
    case RecordState::Observed:
      r = slot.publish(observed(2, 100, kBase, kBase + 50 * kMs), kBase + 60 * kMs, setup);
      break;
    case RecordState::Partial:
      r = slot.publish(partial(kSL | kLUA | kLF, 2, 100, kBase, kBase + 50 * kMs, setA()),
                       kBase + 60 * kMs, setup);
      break;
    case RecordState::NoDetection:
      r = slot.publish(noDetection(2, 100, kBase, kBase + 50 * kMs), kBase + 60 * kMs,
                       setup);
      break;
  }
  if (r != PublishResult::Replaced) {
    fatal("event table setup publication failed");
  }
}

int runEventTable() {
  const UpperBodySchedulePolicy policy = policy5();
  int evaluated = 0;
  const RecordState states[] = {RecordState::None, RecordState::Observed,
                                RecordState::Partial, RecordState::NoDetection};
  for (const RecordState state : states) {
    for (std::size_t e = 0; e < kTableEventCount; ++e) {
      if (state == RecordState::None && (e == kEventDuplicate || e == kEventOlder)) {
        continue;  // not applicable: no capture sequence was ever accepted
      }
      ++evaluated;
      const TableEvent& ev = kTableEvents[e];
      const std::string label = std::string("T-F06-1 [") + recordStateName(state) +
                                " x " + ev.name + "]";

      UpperBodyObservationSlot slot = availableSlot(2);
      establish(slot, state);
      const std::optional<UpperBodyObservation> prior = slot.record();
      lt::UpperBodyGridGate gate(policy, kBase);
      (void)gate.evaluate(LaneStatus::Available, kNow);  // nextDue = kBase + P

      std::optional<UpperBodyObservation> published;
      std::optional<PublishResult> result;
      UpperBodyRegionCounters counters;
      switch (e) {
        case 0:
          published = observed(2, 101, kNow - 20 * kMs, kNow - 10 * kMs, setB());
          break;
        case 1:
          published = partial(kSL | kRUA, 2, 101, kNow - 20 * kMs, kNow - 10 * kMs);
          break;
        case 2:
          published = noDetection(2, 101, kNow - 20 * kMs, kNow - 10 * kMs);
          break;
        case 3:
          lt::recordGridGateEvaluation(gate.evaluate(slot.status(), kNow + 1), counters);
          break;
        case 4:
          lt::recordGridGateEvaluation(
              gate.evaluate(LaneStatus::Starting, kBase + 5 * kP), counters);
          break;
        case 5:
          lt::recordMailboxOfferOutcome(MailboxOfferOutcome::Accepted, counters);
          break;
        case 6:
          lt::recordMailboxOfferOutcome(MailboxOfferOutcome::SkippedContention, counters);
          break;
        case 7:
          lt::recordMailboxOfferOutcome(MailboxOfferOutcome::SkippedClosed, counters);
          break;
        case 8:
          lt::recordMailboxOfferOutcome(MailboxOfferOutcome::AcceptedDisplacingPending,
                                        counters);
          break;
        case 9:
          (void)lt::decideUpperBodyDispatch(policy, kNow - kMs, kNow, true, counters);
          break;
        case 10:
          (void)lt::decideUpperBodyDispatch(policy, kNow - kE - 1, kNow, false, counters);
          break;
        case 11:
          (void)lt::decideUpperBodyDispatch(policy, kNow - kMs, kNow, false, counters);
          break;
        case 12:
          lt::recordUpperBodyInferenceFailed(counters);
          break;
        case 13:
          // Completed 6 ns after capture, published at age E + 1 ns.
          published = observed(2, 101, kNow - kE - 1, kNow - kE + 5, setB());
          break;
        case 14:
          (void)slot.consume(kBase + kE + 1, counters);
          break;
        case 15:
          published = observed(1, 101, kNow - 20 * kMs, kNow - 10 * kMs, setB());
          break;
        case 16:
          published = observed(2, 100, kNow - 20 * kMs, kNow - 10 * kMs, setB());
          break;
        case 17:
          published = observed(2, 99, kNow - 20 * kMs, kNow - 10 * kMs, setB());
          break;
        case 18:
          published = partial(0, 2, 101, kNow - 20 * kMs, kNow - 10 * kMs);
          break;
        case 19:
          published = observed(2, 101, kNow - 10 * kMs, kNow - 20 * kMs, setB());
          break;
        case 20:
          (void)slot.fail(LaneFailureKind::OrdinaryFailure, counters);
          break;
        case 21:
          (void)slot.beginStopping();
          break;
        default:
          fatal("event table index out of range");
      }
      if (ev.isPublish) {
        if (!published.has_value()) {
          fatal("publish event without observation");
        }
        result = slot.publish(*published, kNow, counters);
        check(result == ev.publishResult, label + " publish result");
      }

      const std::string expectedDelta =
          (state == RecordState::None && e == kEventExpiryAtConsumption) ? ""
                                                                          : ev.delta;
      check(counterDelta(UpperBodyRegionCounters{}, counters) == expectedDelta,
            label + " counters");
      switch (ev.effect) {
        case Effect::Unchanged:
          check(sameRecord(slot.record(), prior), label + " record unchanged");
          check(slot.availability() == RegionAvailability::Available,
                label + " availability unchanged");
          break;
        case Effect::Replace:
          check(published.has_value() && sameRecord(slot.record(), published),
                label + " record replaced whole");
          check(slot.availability() == RegionAvailability::Available,
                label + " availability unchanged");
          break;
        case Effect::Clear:
          check(!slot.record().has_value(), label + " record cleared");
          check(slot.availability() == (e == kEventSessionFailed
                                            ? RegionAvailability::Failed
                                            : RegionAvailability::Stopped),
                label + " availability transition");
          break;
      }
    }
  }
  return evaluated;
}

void testAxes() {
  gGroup = kGroupAxes;

  // Availability axis from every lane status (R2 §7.7).
  struct AvailabilityCase {
    LaneStatus status;
    RegionAvailability availability;
  };
  const AvailabilityCase availabilityCases[] = {
      {LaneStatus::NotStarted, RegionAvailability::Unavailable},
      {LaneStatus::Starting, RegionAvailability::Unavailable},
      {LaneStatus::Available, RegionAvailability::Available},
      {LaneStatus::Failed, RegionAvailability::Failed},
      {LaneStatus::Stopping, RegionAvailability::Stopped},
      {LaneStatus::Stopped, RegionAvailability::Stopped},
      {LaneStatus::StopDeferred, RegionAvailability::Stopped},
      {LaneStatus::StopUnknown, RegionAvailability::Stopped},
      {LaneStatus::Recovering, RegionAvailability::Unavailable},
      {static_cast<LaneStatus>(200), RegionAvailability::Unavailable},
  };
  for (const AvailabilityCase& c : availabilityCases) {
    check(lt::regionAvailabilityFromLaneStatus(c.status) == c.availability,
          "axes: availability of lane status " +
              std::to_string(static_cast<int>(c.status)));
  }

  // No record is never usable, even with zero or extreme consumption times.
  {
    UpperBodyObservationSlot notStarted = makeSlot(1);
    UpperBodyObservationSlot slot = availableSlot(1);
    UpperBodyRegionCounters counters;
    const std::int64_t times[] = {0, kBase, kInt64Min, kInt64Max};
    bool ok = true;
    for (const std::int64_t t : times) {
      const lt::UpperBodyConsumption a = notStarted.consume(t, counters);
      const lt::UpperBodyConsumption b = slot.consume(t, counters);
      ok = ok && a.detection == RegionDetection::None &&
           a.freshness == RegionFreshness::NoRecord && a.usablePartMask == 0 &&
           !a.record.has_value() && a.availability == RegionAvailability::Unavailable &&
           b.detection == RegionDetection::None &&
           b.freshness == RegionFreshness::NoRecord && b.usablePartMask == 0 &&
           !b.record.has_value() && b.availability == RegionAvailability::Available;
    }
    check(ok, "axes: a missing record is never usable at zero or extreme times");
    check(counterDelta(UpperBodyRegionCounters{}, counters).empty(),
          "axes: consuming a missing record counts nothing");
    check(slot.publish(UpperBodyObservation{}, 0, counters) ==
                  PublishResult::RejectedInvalidContent &&
              !slot.record().has_value(),
          "axes: a default (zero-timestamp, None) observation is rejected");
  }

  // Content invariants (Phase D §7.3/§7.4).
  {
    struct ContentCase {
      UpperBodyObservation observation;
      bool valid;
      const char* label;
    };
    UpperBodyObservation nan = observed(1, 1, kBase, kBase);
    nan.parts[1] = dir(std::nan(""), -1.0, 0.0);
    UpperBodyObservation inf = observed(1, 1, kBase, kBase);
    inf.parts[3] = dir(0.0, -std::numeric_limits<double>::infinity(), 0.0);
    UpperBodyObservation tooLong = observed(1, 1, kBase, kBase);
    tooLong.parts[2] = dir(0.6, 0.81, 0.0);  // norm ~1.008
    UpperBodyObservation tooShort = observed(1, 1, kBase, kBase);
    tooShort.parts[2] = dir(0.6, 0.79, 0.0);  // norm ~0.992
    UpperBodyObservation withinTolerance = observed(1, 1, kBase, kBase);
    withinTolerance.parts[2] = dir(0.6, 0.8006, 0.0);  // norm ~1.00048
    UpperBodyObservation componentOutOfRange = observed(1, 1, kBase, kBase);
    componentOutOfRange.parts[1] = dir(0.0, -1.0005, 0.0);
    UpperBodyObservation zeroVector = observed(1, 1, kBase, kBase);
    zeroVector.parts[4] = dir(0.0, 0.0, 0.0);
    UpperBodyObservation negativeZero = observed(1, 1, kBase, kBase);
    negativeZero.parts[1] = dir(-0.0, -1.0, -0.0);
    UpperBodyObservation hemiZero = observed(1, 1, kBase, kBase);
    hemiZero.parts[0] = dir(0.0, 1.0, 0.0);
    UpperBodyObservation hemiNegative = observed(1, 1, kBase, kBase);
    hemiNegative.parts[0] = dir(-0.6, 0.8, 0.0);
    UpperBodyObservation outOfRangeDetection = observed(1, 1, kBase, kBase);
    outOfRangeDetection.detection = static_cast<RegionDetection>(9);

    const ContentCase cases[] = {
        {observed(1, 1, kBase, kBase), true, "Observed with five parts"},
        {makeObs(RegionDetection::Observed, kAll & ~kRF, setA(), 1, 1, kBase, kBase),
         false, "Observed with four parts"},
        {partial(kAll, 1, 1, kBase, kBase), false, "PartialObserved with five parts"},
        {partial(0, 1, 1, kBase, kBase), false, "PartialObserved with no parts"},
        {partial(kSL, 1, 1, kBase, kBase), true, "PartialObserved shoulderLine only"},
        {partial(kLUA | kLF, 1, 1, kBase, kBase), true, "PartialObserved left arm"},
        {partial(kLF, 1, 1, kBase, kBase), false, "left forearm without upper arm (V-DEP)"},
        {partial(kRF | kSL, 1, 1, kBase, kBase), false,
         "right forearm without upper arm (V-DEP)"},
        {noDetection(1, 1, kBase, kBase), true, "NoDetection value-less"},
        {makeObs(RegionDetection::NoDetection, kSL, setA(), 1, 1, kBase, kBase), false,
         "NoDetection carrying a value"},
        {makeObs(RegionDetection::None, 0, setA(), 1, 1, kBase, kBase), false,
         "detection None is never content"},
        {outOfRangeDetection, false, "out-of-range detection value"},
        {nan, false, "NaN component (V-DIR)"},
        {inf, false, "infinite component (V-DIR)"},
        {tooLong, false, "norm above tolerance (V-DIR)"},
        {tooShort, false, "norm below tolerance (V-DIR)"},
        {withinTolerance, true, "norm within tolerance (V-DIR)"},
        {componentOutOfRange, false, "component outside [-1, 1] (V-DIR)"},
        {zeroVector, false, "zero vector (V-DIR)"},
        {negativeZero, true, "negative zero components"},
        {hemiZero, false, "shoulderLine.x = 0 (V-HEMI)"},
        {hemiNegative, false, "shoulderLine.x < 0 (V-HEMI)"},
    };
    for (const ContentCase& c : cases) {
      check(lt::isWellFormedUpperBodyContent(c.observation) == c.valid,
            std::string("axes: content ") + c.label);
      UpperBodyObservationSlot slot = availableSlot(1);
      UpperBodyRegionCounters counters;
      const PublishResult r = slot.publish(c.observation, kBase, counters);
      check(c.valid ? r == PublishResult::Replaced
                    : (r == PublishResult::RejectedInvalidContent &&
                       !slot.record().has_value() &&
                       counterDelta(UpperBodyRegionCounters{}, counters).empty()),
            std::string("axes: publication of ") + c.label);
    }
    check(lt::presentUpperBodyPartMask(partial(kSL | kRUA, 1, 1, kBase, kBase)) ==
                  (kSL | kRUA) &&
              lt::presentUpperBodyPartMask(noDetection(1, 1, kBase, kBase)) == 0 &&
              lt::presentUpperBodyPartMask(observed(1, 1, kBase, kBase)) == kAll,
          "axes: present-part flags derive from the parts actually present");
  }

  // Usability predicate (R1 §8.3), exhaustive: true exactly for the four
  // tuples {Available} x {Observed, PartialObserved} x {present} x
  // {Fresh, Retained} x {current generation}.
  {
    const RegionAvailability availabilities[] = {
        RegionAvailability::Unavailable, RegionAvailability::Available,
        RegionAvailability::Failed, RegionAvailability::Stopped};
    const RegionDetection detections[] = {RegionDetection::None, RegionDetection::Observed,
                                          RegionDetection::PartialObserved,
                                          RegionDetection::NoDetection};
    const RegionFreshness freshnesses[] = {
        RegionFreshness::NoRecord, RegionFreshness::Fresh, RegionFreshness::Retained,
        RegionFreshness::Stale, RegionFreshness::InconsistentTime};
    int trueCount = 0;
    int wrong = 0;
    for (const RegionAvailability a : availabilities) {
      for (const RegionDetection d : detections) {
        for (const RegionFreshness f : freshnesses) {
          for (int present = 0; present < 2; ++present) {
            for (int sameGeneration = 0; sameGeneration < 2; ++sameGeneration) {
              const bool actual = lt::isUpperBodyPartUsable(
                  a, d, present != 0, f, sameGeneration != 0 ? 4u : 3u, 4u);
              const bool expected =
                  a == RegionAvailability::Available && present != 0 &&
                  sameGeneration != 0 &&
                  (d == RegionDetection::Observed ||
                   d == RegionDetection::PartialObserved) &&
                  (f == RegionFreshness::Fresh || f == RegionFreshness::Retained);
              trueCount += actual ? 1 : 0;
              wrong += actual != expected ? 1 : 0;
            }
          }
        }
      }
    }
    check(wrong == 0 && trueCount == 4,
          "axes: usability predicate exhaustive (320 combinations, 4 usable)");
  }

  // Freshness axis through consumption, per detection kind.
  {
    struct ConsumeCase {
      std::int64_t at;
      RegionFreshness freshness;
      const char* label;
    };
    const ConsumeCase consumeCases[] = {
        {kBase + kP, RegionFreshness::Fresh, "P"},
        {kBase + kP + 1, RegionFreshness::Retained, "P + 1 ns"},
        {kBase + kE, RegionFreshness::Retained, "E"},
        {kBase + kE + 1, RegionFreshness::Stale, "E + 1 ns"},
    };
    const RecordState states[] = {RecordState::Observed, RecordState::Partial,
                                  RecordState::NoDetection};
    for (const RecordState state : states) {
      UpperBodyObservationSlot slot = availableSlot(2);
      establish(slot, state);
      const std::uint8_t present = lt::presentUpperBodyPartMask(*slot.record());
      for (const ConsumeCase& c : consumeCases) {
        UpperBodyRegionCounters counters;
        const lt::UpperBodyConsumption consumption = slot.consume(c.at, counters);
        const bool usableKind = state != RecordState::NoDetection;
        const std::uint8_t expectedMask =
            (usableKind && c.freshness != RegionFreshness::Stale) ? present : 0;
        check(consumption.freshness == c.freshness &&
                  consumption.usablePartMask == expectedMask &&
                  consumption.detection == slot.record()->detection,
              std::string("axes: ") + recordStateName(state) + " consumed at " + c.label);
      }
    }
  }

  // T-F06-1: exhaustive record-state x event table.
  const int evaluated = runEventTable();
  check(evaluated == static_cast<int>(4 * kTableEventCount - 2),
        "T-F06-1: all 86 applicable cells evaluated");

  // T-F06-2: Observed then fresh NoDetection is immediately unusable.
  {
    UpperBodyObservationSlot slot = availableSlot(1);
    UpperBodyRegionCounters counters;
    (void)slot.publish(observed(1, 10, kBase, kBase + kMs), kBase + 2 * kMs, counters);
    check(slot.consume(kBase + 3 * kMs, counters).usablePartMask == kAll,
          "T-F06-2: observed record usable");
    check(slot.publish(noDetection(1, 11, kBase + 4 * kMs, kBase + 5 * kMs),
                       kBase + 6 * kMs, counters) == PublishResult::Replaced,
          "T-F06-2: NoDetection accepted");
    const lt::UpperBodyConsumption c = slot.consume(kBase + 7 * kMs, counters);
    check(c.usablePartMask == 0 && c.freshness == RegionFreshness::Fresh &&
              c.detection == RegionDetection::NoDetection && c.record.has_value() &&
              hasNoParts(*c.record),
          "T-F06-2: fresh NoDetection invalidates every part immediately");
  }

  // T-F06-3: PartialObserved after Observed never merges absent parts.
  {
    UpperBodyObservationSlot slot = availableSlot(1);
    UpperBodyRegionCounters counters;
    (void)slot.publish(observed(1, 10, kBase, kBase + kMs), kBase + 2 * kMs, counters);
    (void)slot.publish(partial(kSL | kRUA, 1, 11, kBase + 3 * kMs, kBase + 4 * kMs),
                       kBase + 5 * kMs, counters);
    const lt::UpperBodyConsumption c = slot.consume(kBase + 6 * kMs, counters);
    const DirectionSet b = setB();
    check(c.usablePartMask == (kSL | kRUA), "T-F06-3: only present parts usable");
    check(slot.record().has_value() && slot.record()->parts[0].has_value() &&
              sameDirection(*slot.record()->parts[0], b[0]) &&
              slot.record()->parts[3].has_value() &&
              sameDirection(*slot.record()->parts[3], b[3]) &&
              !slot.record()->parts[1].has_value() &&
              !slot.record()->parts[2].has_value() &&
              !slot.record()->parts[4].has_value(),
          "T-F06-3: present values are the new ones; absent parts stay absent");
  }

  // T-F06-4: expiry at publication and at consumption.
  {
    UpperBodyObservationSlot slot = availableSlot(1);
    UpperBodyRegionCounters counters;
    (void)slot.publish(observed(1, 10, kBase, kBase + kMs), kBase + 2 * kMs, counters);
    const std::optional<UpperBodyObservation> prior = slot.record();
    const UpperBodyRegionCounters before = counters;
    check(slot.publish(observed(1, 11, kBase + kMs, kBase + kMs + kE + 1, setB()),
                       kBase + kMs + kE + 1, counters) == PublishResult::RejectedExpired &&
              sameRecord(slot.record(), prior) &&
              counterDelta(before, counters) == "expiredAtPublication+1",
          "T-F06-4: completed at readDone + E + 1 ns is not published");
    const lt::UpperBodyConsumption c = slot.consume(kBase + kE + 1, counters);
    check(c.freshness == RegionFreshness::Stale && c.usablePartMask == 0 &&
              c.record.has_value() && c.record->captureSequence == 10,
          "T-F06-4: consumption expiry is Stale, unusable, sequence unchanged");
  }

  // T-F06-5: SessionFailed and Stop clear the record.
  {
    UpperBodyObservationSlot failed = availableSlot(1);
    UpperBodyObservationSlot stopped = availableSlot(1);
    UpperBodyRegionCounters counters;
    (void)failed.publish(observed(1, 10, kBase, kBase + kMs), kBase + 2 * kMs, counters);
    (void)stopped.publish(observed(1, 10, kBase, kBase + kMs), kBase + 2 * kMs, counters);
    check(failed.fail(LaneFailureKind::OrdinaryFailure, counters) ==
                  LaneTransitionResult::Applied &&
              !failed.record().has_value() &&
              failed.availability() == RegionAvailability::Failed,
          "T-F06-5: SessionFailed clears the record; availability Failed");
    check(stopped.beginStopping() == LaneTransitionResult::Applied &&
              !stopped.record().has_value() &&
              stopped.availability() == RegionAvailability::Stopped && stopped.closed(),
          "T-F06-5: Stop clears the record; availability Stopped; closed");
  }

  // Publication precedence (R2 §7.5) with several rejection reasons at once.
  {
    UpperBodyRegionCounters counters;
    UpperBodyObservationSlot closedSlot = availableSlot(2);
    (void)closedSlot.beginStopping();
    // Expired, previous generation, invalid-free: closed wins.
    check(closedSlot.publish(observed(1, 5, kBase, kBase), kBase + kE + 1, counters) ==
              PublishResult::RejectedAfterStop,
          "precedence: closed before availability, expiry, and generation");
    check(closedSlot.publish(partial(0, 1, 5, kBase, kBase), kBase, counters) ==
              PublishResult::RejectedInvalidContent,
          "precedence: invalid content is rejected before any lane check");

    UpperBodyObservationSlot failedSlot = availableSlot(2);
    (void)failedSlot.fail(LaneFailureKind::OrdinaryFailure, counters);
    const UpperBodyRegionCounters before = counters;
    check(failedSlot.publish(observed(1, 5, kBase, kBase), kBase + kE + 1, counters) ==
                  PublishResult::RejectedNotAvailable &&
              counterDelta(before, counters).empty(),
          "precedence: not Available before expiry (no counter)");

    UpperBodyObservationSlot startingSlot = makeSlot(2);
    (void)startingSlot.markStarting();
    check(startingSlot.publish(observed(2, 5, kBase, kBase), kBase, counters) ==
              PublishResult::RejectedNotAvailable,
          "precedence: a Starting lane never publishes");

    UpperBodyObservationSlot slot = availableSlot(2);
    (void)slot.publish(observed(2, 50, kBase, kBase), kBase, counters);
    check(slot.publish(observed(1, 40, kBase, kBase), kBase + kE + 1, counters) ==
              PublishResult::RejectedExpired,
          "precedence: expiry before generation and sequence");
    check(slot.publish(observed(1, 40, kBase, kBase), kBase + kMs, counters) ==
              PublishResult::RejectedPreviousGeneration,
          "precedence: generation before sequence");
  }

  // Lane transition table (R2 §8.3), independent expectations.
  {
    enum class Op {
      MarkStarting,
      MarkAvailable,
      BeginRecovery,
      FailOrdinary,
      FailIntegrity,
      BeginStopping,
      FinishConfirmed,
      FinishDeferred,
      FinishUnknown,
      FinishOutOfRange,
    };
    const Op ops[] = {Op::MarkStarting,    Op::MarkAvailable,  Op::BeginRecovery,
                      Op::FailOrdinary,    Op::FailIntegrity,  Op::BeginStopping,
                      Op::FinishConfirmed, Op::FinishDeferred, Op::FinishUnknown,
                      Op::FinishOutOfRange};
    const LaneStatus fromStates[] = {
        LaneStatus::NotStarted, LaneStatus::Starting, LaneStatus::Available,
        LaneStatus::Failed,     LaneStatus::Stopping, LaneStatus::Stopped,
        LaneStatus::StopDeferred, LaneStatus::StopUnknown, LaneStatus::Recovering};

    // Drives a fresh slot to `status` through adopted transitions only.
    const auto reach = [](LaneStatus status) {
      UpperBodyObservationSlot slot = makeSlot(1);
      UpperBodyRegionCounters setup;
      const auto toAvailable = [&slot]() {
        (void)slot.markStarting();
        (void)slot.markAvailable();
      };
      switch (status) {
        case LaneStatus::NotStarted:
          break;
        case LaneStatus::Starting:
          (void)slot.markStarting();
          break;
        case LaneStatus::Available:
          toAvailable();
          break;
        case LaneStatus::Failed:
          toAvailable();
          (void)slot.fail(LaneFailureKind::OrdinaryFailure, setup);
          break;
        case LaneStatus::Stopping:
          toAvailable();
          (void)slot.beginStopping();
          break;
        case LaneStatus::Stopped:
          toAvailable();
          (void)slot.beginStopping();
          (void)slot.finishStopping(LaneStopDisposition::ConfirmedRelease);
          break;
        case LaneStatus::StopDeferred:
          toAvailable();
          (void)slot.beginStopping();
          (void)slot.finishStopping(LaneStopDisposition::DeferredRegistryTransfer);
          break;
        case LaneStatus::StopUnknown:
          toAvailable();
          (void)slot.beginStopping();
          (void)slot.finishStopping(LaneStopDisposition::Unknown);
          break;
        case LaneStatus::Recovering:
          toAvailable();
          (void)slot.beginRecovery();
          break;
      }
      if (slot.status() != status) {
        fatal("transition table setup did not reach the requested status");
      }
      return slot;
    };

    struct Expected {
      LaneTransitionResult result;
      LaneStatus next;
    };
    const auto expectedFor = [](LaneStatus from, Op op) -> Expected {
      const Expected rejected{LaneTransitionResult::Rejected, from};
      const Expected already{LaneTransitionResult::AlreadyApplied, from};
      const auto applied = [](LaneStatus next) {
        return Expected{LaneTransitionResult::Applied, next};
      };
      switch (op) {
        case Op::MarkStarting:
          if (from == LaneStatus::NotStarted || from == LaneStatus::Recovering) {
            return applied(LaneStatus::Starting);
          }
          if (from == LaneStatus::Starting) return already;
          return rejected;
        case Op::MarkAvailable:
          if (from == LaneStatus::Starting) return applied(LaneStatus::Available);
          if (from == LaneStatus::Available) return already;
          return rejected;
        case Op::BeginRecovery:
          if (from == LaneStatus::Available) return applied(LaneStatus::Recovering);
          return rejected;
        case Op::FailOrdinary:
        case Op::FailIntegrity:
          if (from == LaneStatus::Starting || from == LaneStatus::Available ||
              from == LaneStatus::Recovering) {
            return applied(LaneStatus::Failed);
          }
          if (from == LaneStatus::Failed) return already;
          return rejected;
        case Op::BeginStopping:
          if (from == LaneStatus::Available || from == LaneStatus::Failed ||
              from == LaneStatus::Recovering) {
            return applied(LaneStatus::Stopping);
          }
          if (from == LaneStatus::Stopping || from == LaneStatus::Stopped ||
              from == LaneStatus::StopDeferred || from == LaneStatus::StopUnknown) {
            return already;
          }
          return rejected;
        case Op::FinishConfirmed:
          if (from == LaneStatus::Stopping) return applied(LaneStatus::Stopped);
          return rejected;
        case Op::FinishDeferred:
          if (from == LaneStatus::Stopping) return applied(LaneStatus::StopDeferred);
          return rejected;
        case Op::FinishUnknown:
        case Op::FinishOutOfRange:
          if (from == LaneStatus::Stopping) return applied(LaneStatus::StopUnknown);
          return rejected;
      }
      return rejected;
    };

    int cells = 0;
    for (const LaneStatus from : fromStates) {
      for (const Op op : ops) {
        ++cells;
        UpperBodyObservationSlot slot = reach(from);
        const LaneTerminalOutcome latchBefore = slot.terminalOutcome();
        const bool closedBefore = slot.closed();
        const std::uint32_t generationBefore = slot.laneGeneration();
        UpperBodyRegionCounters counters;
        LaneTransitionResult result = LaneTransitionResult::Rejected;
        switch (op) {
          case Op::MarkStarting:
            result = slot.markStarting();
            break;
          case Op::MarkAvailable:
            result = slot.markAvailable();
            break;
          case Op::BeginRecovery:
            result = slot.beginRecovery();
            break;
          case Op::FailOrdinary:
            result = slot.fail(LaneFailureKind::OrdinaryFailure, counters);
            break;
          case Op::FailIntegrity:
            result = slot.fail(LaneFailureKind::ContainmentIntegrityFailure, counters);
            break;
          case Op::BeginStopping:
            result = slot.beginStopping();
            break;
          case Op::FinishConfirmed:
            result = slot.finishStopping(LaneStopDisposition::ConfirmedRelease);
            break;
          case Op::FinishDeferred:
            result = slot.finishStopping(LaneStopDisposition::DeferredRegistryTransfer);
            break;
          case Op::FinishUnknown:
            result = slot.finishStopping(LaneStopDisposition::Unknown);
            break;
          case Op::FinishOutOfRange:
            result = slot.finishStopping(static_cast<LaneStopDisposition>(42));
            break;
        }
        const Expected expected = expectedFor(from, op);
        const std::string label = "transition: status " +
                                  std::to_string(static_cast<int>(from)) + " op " +
                                  std::to_string(static_cast<int>(op));
        check(result == expected.result && slot.status() == expected.next, label);
        check(!slot.record().has_value(), label + " record stays cleared");

        const bool appliedFail = (op == Op::FailOrdinary || op == Op::FailIntegrity) &&
                                 result == LaneTransitionResult::Applied;
        check(counterDelta(UpperBodyRegionCounters{}, counters) ==
                  (appliedFail ? "sessionFailed+1" : ""),
              label + " counters");
        const LaneTerminalOutcome expectedLatch =
            appliedFail ? (op == Op::FailOrdinary
                               ? LaneTerminalOutcome::OrdinaryFailure
                               : LaneTerminalOutcome::ContainmentIntegrityFailure)
                        : latchBefore;
        check(slot.terminalOutcome() == expectedLatch, label + " terminal outcome");
        const bool expectClosed =
            closedBefore || (op == Op::BeginStopping &&
                             result == LaneTransitionResult::Applied);
        check(slot.closed() == expectClosed, label + " closed flag");
        check(slot.laneGeneration() ==
                  generationBefore + (op == Op::BeginRecovery &&
                                              result == LaneTransitionResult::Applied
                                          ? 1u
                                          : 0u),
              label + " generation");
      }
    }
    check(cells == 90, "transition: all 9 x 10 cells evaluated");

    // Out-of-range failure kind is rejected without any change.
    UpperBodyObservationSlot slot = availableSlot(1);
    UpperBodyRegionCounters counters;
    check(slot.fail(static_cast<LaneFailureKind>(9), counters) ==
                  LaneTransitionResult::Rejected &&
              slot.status() == LaneStatus::Available &&
              slot.terminalOutcome() == LaneTerminalOutcome::None &&
              counterDelta(UpperBodyRegionCounters{}, counters).empty(),
          "transition: out-of-range failure kind rejected without change");
  }

  // Recovery (#676): the ended generation is over at once and for good, the
  // lane has not failed, and the sequence high-water mark survives.
  {
    UpperBodyRegionCounters counters;
    UpperBodyObservationSlot slot = availableSlot(1);
    (void)slot.publish(observed(1, 10, kBase, kBase + kMs), kBase + 2 * kMs, counters);
    const UpperBodyRegionCounters before = counters;
    check(slot.beginRecovery() == LaneTransitionResult::Applied,
          "recovery: an Available lane enters recovery");
    const lt::UpperBodyConsumption during = slot.consume(kBase + 3 * kMs, counters);
    check(during.laneStatus == LaneStatus::Recovering && during.laneGeneration == 2 &&
              during.availability == RegionAvailability::Unavailable &&
              during.terminalOutcome == LaneTerminalOutcome::None &&
              !during.record.has_value() && during.usablePartMask == 0,
          "recovery: no record, no failure, and the next generation is current");
    check(slot.publish(observed(1, 11, kBase, kBase + kMs), kBase + 4 * kMs, counters) ==
                  PublishResult::RejectedNotAvailable &&
              counterDelta(before, counters).empty(),
          "recovery: a recovering lane never publishes");
    (void)slot.markStarting();
    (void)slot.markAvailable();
    check(slot.publish(observed(1, 12, kBase, kBase + kMs), kBase + 5 * kMs, counters) ==
                  PublishResult::RejectedPreviousGeneration &&
              !slot.record().has_value() &&
              counterDelta(before, counters) == "rejectedPreviousGeneration+1",
          "recovery: a result of the ended generation is rejected afterwards");
    check(slot.publish(observed(2, 10, kBase, kBase + kMs), kBase + 5 * kMs, counters) ==
              PublishResult::RejectedDuplicateOrOlder,
          "recovery: a frame already accepted is never accepted again");
    check(slot.publish(observed(2, 13, kBase, kBase + kMs), kBase + 5 * kMs, counters) ==
                  PublishResult::Replaced &&
              slot.consume(kBase + 6 * kMs, counters).usablePartMask == kAll,
          "recovery: the replacement's result is published and usable");

    UpperBodyObservationSlot last =
        availableSlot(std::numeric_limits<std::uint32_t>::max());
    check(last.beginRecovery() == LaneTransitionResult::Rejected &&
              last.status() == LaneStatus::Available &&
              last.laneGeneration() == std::numeric_limits<std::uint32_t>::max(),
          "recovery: a generation never wraps");
  }

  // Terminal outcome latch: first writer wins, never cleared, kinds distinct.
  {
    UpperBodyRegionCounters counters;
    UpperBodyObservationSlot ordinaryFirst = availableSlot(1);
    (void)ordinaryFirst.fail(LaneFailureKind::OrdinaryFailure, counters);
    check(ordinaryFirst.fail(LaneFailureKind::ContainmentIntegrityFailure, counters) ==
                  LaneTransitionResult::AlreadyApplied &&
              ordinaryFirst.terminalOutcome() == LaneTerminalOutcome::OrdinaryFailure,
          "latch: ordinary first stays ordinary");
    UpperBodyObservationSlot integrityFirst = makeSlot(1);
    (void)integrityFirst.markStarting();
    (void)integrityFirst.fail(LaneFailureKind::ContainmentIntegrityFailure, counters);
    check(integrityFirst.fail(LaneFailureKind::OrdinaryFailure, counters) ==
                  LaneTransitionResult::AlreadyApplied &&
              integrityFirst.terminalOutcome() ==
                  LaneTerminalOutcome::ContainmentIntegrityFailure,
          "latch: integrity first stays integrity (distinct from ordinary)");
    check(counters.sessionFailed == 2, "latch: each lane counts one session failure");
    (void)ordinaryFirst.beginStopping();
    (void)ordinaryFirst.finishStopping(LaneStopDisposition::ConfirmedRelease);
    (void)integrityFirst.beginStopping();
    (void)integrityFirst.finishStopping(LaneStopDisposition::Unknown);
    check(ordinaryFirst.terminalOutcome() == LaneTerminalOutcome::OrdinaryFailure &&
              integrityFirst.terminalOutcome() ==
                  LaneTerminalOutcome::ContainmentIntegrityFailure,
          "latch: never cleared by stopping or cleanup disposition");
    UpperBodyObservationSlot stoppedClean = availableSlot(1);
    (void)stoppedClean.beginStopping();
    (void)stoppedClean.finishStopping(LaneStopDisposition::ConfirmedRelease);
    check(stoppedClean.terminalOutcome() == LaneTerminalOutcome::None,
          "latch: a plain stop sets no terminal outcome");
  }
}

// ---------------------------------------------------------------------------
// C. Required adversarial sequences 1-18.

// Triggers at least one increment of every counter (21) via public APIs.
void applyEveryCounterEvent(UpperBodyRegionCounters& counters) {
  const UpperBodySchedulePolicy policy = policy5();
  lt::GridGateEvaluation offer;
  offer.decision = GridGateDecision::Offer;
  offer.missedTicks = 1;
  lt::recordGridGateEvaluation(offer, counters);
  lt::GridGateEvaluation skipRate;
  skipRate.decision = GridGateDecision::SkipRate;
  lt::recordGridGateEvaluation(skipRate, counters);
  lt::GridGateEvaluation skipLane;
  skipLane.decision = GridGateDecision::SkipLaneUnavailable;
  lt::recordGridGateEvaluation(skipLane, counters);
  lt::recordMailboxOfferOutcome(MailboxOfferOutcome::AcceptedDisplacingPending, counters);
  lt::recordMailboxOfferOutcome(MailboxOfferOutcome::SkippedContention, counters);
  (void)lt::decideUpperBodyDispatch(policy, kBase, kBase, true, counters);
  (void)lt::decideUpperBodyDispatch(policy, kBase, kBase + kE + 1, false, counters);
  (void)lt::decideUpperBodyDispatch(policy, kBase, kBase, false, counters);
  lt::recordUpperBodyInferenceFailed(counters);

  UpperBodyObservationSlot slot = availableSlot(2);
  (void)slot.publish(observed(2, 1, kBase, kBase), kBase + kMs, counters);  // observed, onTime
  (void)slot.publish(partial(kSL, 2, 2, kBase, kBase), kBase + kP + 1, counters);  // partial, late
  (void)slot.publish(noDetection(2, 3, kBase, kBase), kBase + kMs, counters);
  (void)slot.publish(observed(2, 4, kBase, kBase), kBase + kE + 1, counters);  // expired
  (void)slot.publish(observed(1, 5, kBase, kBase), kBase + kMs, counters);  // previous gen
  (void)slot.publish(observed(2, 3, kBase, kBase), kBase + kMs, counters);  // duplicate
  (void)slot.consume(kBase + kE + 1, counters);  // stale
  (void)slot.fail(LaneFailureKind::OrdinaryFailure, counters);
  (void)slot.beginStopping();
  (void)slot.publish(observed(2, 6, kBase, kBase), kBase + kMs, counters);  // after stop
}

void testAdversarial() {
  gGroup = kGroupAdversarial;
  const UpperBodySchedulePolicy policy = policy5();

  // 1. Observed -> NoDetection immediately invalidates all previous parts.
  {
    UpperBodyObservationSlot slot = availableSlot(1);
    UpperBodyRegionCounters counters;
    (void)slot.publish(observed(1, 10, kBase, kBase + 10 * kMs), kBase + 20 * kMs, counters);
    check(slot.consume(kBase + 30 * kMs, counters).usablePartMask == kAll,
          "adv 1: observed parts usable before NoDetection");
    (void)slot.publish(noDetection(1, 11, kBase + 40 * kMs, kBase + 50 * kMs),
                       kBase + 60 * kMs, counters);
    const lt::UpperBodyConsumption c = slot.consume(kBase + 70 * kMs, counters);
    check(c.usablePartMask == 0 && c.record.has_value() && hasNoParts(*c.record) &&
              lt::classifyUpperBodyFreshness(70 * kMs, policy) == RegionFreshness::Fresh,
          "adv 1: NoDetection invalidates parts while the old record would be Fresh");
  }

  // 2. Observed -> PartialObserved never retains absent old parts.
  {
    UpperBodyObservationSlot slot = availableSlot(1);
    UpperBodyRegionCounters counters;
    (void)slot.publish(observed(1, 10, kBase, kBase + kMs), kBase + 2 * kMs, counters);
    (void)slot.publish(partial(kLUA | kLF, 1, 11, kBase + 3 * kMs, kBase + 4 * kMs),
                       kBase + 5 * kMs, counters);
    const lt::UpperBodyConsumption c = slot.consume(kBase + 6 * kMs, counters);
    check(c.usablePartMask == (kLUA | kLF) && c.record.has_value() &&
              !c.record->parts[0].has_value() && !c.record->parts[3].has_value() &&
              !c.record->parts[4].has_value(),
          "adv 2: absent parts are not retained from the older record");
  }

  // 3. Publication at exactly E is accepted.
  {
    UpperBodyObservationSlot slot = availableSlot(1);
    UpperBodyRegionCounters counters;
    check(slot.publish(observed(1, 1, kBase, kBase + kE), kBase + kE, counters) ==
                  PublishResult::Replaced &&
              counterDelta(UpperBodyRegionCounters{}, counters) ==
                  "completedObserved+1,lateAccepted+1",
          "adv 3: publication at E accepted (late)");
  }

  // 4. Publication at E + 1 ns is rejected without replacing the record.
  // 5. Completion within E, publication after E: rejected.
  {
    UpperBodyObservationSlot slot = availableSlot(1);
    UpperBodyRegionCounters counters;
    (void)slot.publish(observed(1, 5, kBase - kMs, kBase - kMs), kBase, counters);
    const std::optional<UpperBodyObservation> prior = slot.record();
    UpperBodyRegionCounters before = counters;
    check(slot.publish(observed(1, 6, kBase, kBase + kE, setB()), kBase + kE + 1,
                       counters) == PublishResult::RejectedExpired &&
              sameRecord(slot.record(), prior) &&
              counterDelta(before, counters) == "expiredAtPublication+1",
          "adv 4: publication at E + 1 ns rejected; record unchanged");

    const UpperBodyObservation withinE = observed(1, 7, kBase, kBase + kE - 1000, setB());
    UpperBodyObservationSlot control = slot;
    UpperBodyRegionCounters controlCounters;
    check(control.publish(withinE, withinE.completedNs, controlCounters) ==
              PublishResult::Replaced,
          "adv 5 control: the same result published at completion is accepted");
    before = counters;
    check(slot.publish(withinE, kBase + kE + 1, counters) ==
                  PublishResult::RejectedExpired &&
              sameRecord(slot.record(), prior) &&
              counterDelta(before, counters) == "expiredAtPublication+1",
          "adv 5: completed within E but published after E is rejected");
  }

  // 6-9. Consumption boundaries.
  {
    UpperBodyObservationSlot slot = availableSlot(1);
    UpperBodyRegionCounters counters;
    const UpperBodyObservation o = observed(1, 10, kBase, kBase + kMs);
    (void)slot.publish(o, kBase + 2 * kMs, counters);
    const lt::UpperBodyConsumption atP = slot.consume(kBase + kP, counters);
    check(atP.freshness == RegionFreshness::Fresh && atP.usablePartMask == kAll &&
              atP.ageNs == static_cast<std::uint64_t>(kP),
          "adv 6: consumption at P is Fresh");
    const lt::UpperBodyConsumption afterP = slot.consume(kBase + kP + 1, counters);
    check(afterP.freshness == RegionFreshness::Retained && afterP.usablePartMask == kAll,
          "adv 7: consumption at P + 1 ns is Retained");
    const lt::UpperBodyConsumption atE = slot.consume(kBase + kE, counters);
    check(atE.freshness == RegionFreshness::Retained && atE.usablePartMask == kAll,
          "adv 8: consumption at E is Retained");
    const UpperBodyRegionCounters before = counters;
    const lt::UpperBodyConsumption afterE = slot.consume(kBase + kE + 1, counters);
    check(afterE.freshness == RegionFreshness::Stale && afterE.usablePartMask == 0 &&
              afterE.record.has_value() && sameObservation(*afterE.record, o) &&
              counterDelta(before, counters) == "expiredAtConsumption+1",
          "adv 9: consumption at E + 1 ns is Stale with original metadata");
  }

  // 10. A previous generation cannot overwrite the current record.
  {
    UpperBodyObservationSlot slot = availableSlot(2);
    UpperBodyRegionCounters counters;
    (void)slot.publish(observed(2, 50, kBase, kBase), kBase + kMs, counters);
    const std::optional<UpperBodyObservation> prior = slot.record();
    const UpperBodyRegionCounters before = counters;
    check(slot.publish(observed(1, 51, kBase + kMs, kBase + kMs, setB()), kBase + 2 * kMs,
                       counters) == PublishResult::RejectedPreviousGeneration &&
              slot.publish(observed(3, 52, kBase + kMs, kBase + kMs, setB()),
                           kBase + 2 * kMs, counters) ==
                  PublishResult::RejectedPreviousGeneration &&
              sameRecord(slot.record(), prior) &&
              counterDelta(before, counters) == "rejectedPreviousGeneration+2",
          "adv 10: other generations rejected; record unchanged");
    check(slot.publish(observed(2, 51, kBase + kMs, kBase + kMs), kBase + 2 * kMs,
                       counters) == PublishResult::Replaced,
          "adv 10: a rejected generation does not consume the sequence");
  }

  // 11. A duplicate or older capture sequence cannot replace the record.
  {
    UpperBodyObservationSlot slot = availableSlot(1);
    UpperBodyRegionCounters counters;
    (void)slot.publish(observed(1, 50, kBase, kBase), kBase + kMs, counters);
    const std::optional<UpperBodyObservation> prior = slot.record();
    const UpperBodyRegionCounters before = counters;
    const std::uint64_t rejectedSequences[] = {50, 49, 0};
    bool allRejected = true;
    for (const std::uint64_t seq : rejectedSequences) {
      allRejected = allRejected &&
                    slot.publish(observed(1, seq, kBase + kMs, kBase + kMs, setB()),
                                 kBase + 2 * kMs, counters) ==
                        PublishResult::RejectedDuplicateOrOlder;
    }
    check(allRejected && sameRecord(slot.record(), prior) &&
              counterDelta(before, counters) == "rejectedDuplicateOrOlder+3" &&
              slot.lastAcceptedCaptureSequence() == std::optional<std::uint64_t>(50),
          "adv 11: duplicate and older sequences rejected; record unchanged");
    check(slot.publish(observed(1, kUint64Max, kBase + kMs, kBase + kMs), kBase + 2 * kMs,
                       counters) == PublishResult::Replaced &&
              slot.publish(observed(1, kUint64Max, kBase + kMs, kBase + kMs),
                           kBase + 2 * kMs, counters) ==
                  PublishResult::RejectedDuplicateOrOlder,
          "adv 11: the maximum sequence is accepted once and never wraps");
  }

  // 12. Failure clears retained values. 13. Stop clears retained values.
  {
    UpperBodyObservationSlot slot = availableSlot(1);
    UpperBodyRegionCounters counters;
    (void)slot.publish(observed(1, 10, kBase, kBase), kBase + kMs, counters);
    (void)slot.fail(LaneFailureKind::OrdinaryFailure, counters);
    const lt::UpperBodyConsumption c = slot.consume(kBase + 2 * kMs, counters);
    check(!slot.record().has_value() && !c.record.has_value() && c.usablePartMask == 0 &&
              c.availability == RegionAvailability::Failed &&
              c.terminalOutcome == LaneTerminalOutcome::OrdinaryFailure,
          "adv 12: failure clears retained values");

    UpperBodyObservationSlot stopping = availableSlot(1);
    (void)stopping.publish(observed(1, 10, kBase, kBase), kBase + kMs, counters);
    (void)stopping.beginStopping();
    const lt::UpperBodyConsumption s = stopping.consume(kBase + 2 * kMs, counters);
    check(!stopping.record().has_value() && s.usablePartMask == 0 &&
              s.availability == RegionAvailability::Stopped,
          "adv 13: stop clears retained values");
  }

  // 14. Post-stop publication cannot restore the record.
  {
    const LaneStopDisposition dispositions[] = {
        LaneStopDisposition::ConfirmedRelease,
        LaneStopDisposition::DeferredRegistryTransfer, LaneStopDisposition::Unknown};
    UpperBodyObservationSlot stopping = availableSlot(1);
    UpperBodyRegionCounters counters;
    (void)stopping.publish(observed(1, 10, kBase, kBase), kBase + kMs, counters);
    (void)stopping.beginStopping();
    UpperBodyRegionCounters before = counters;
    check(stopping.publish(observed(1, 11, kBase + kMs, kBase + kMs), kBase + 2 * kMs,
                           counters) == PublishResult::RejectedAfterStop &&
              !stopping.record().has_value() &&
              counterDelta(before, counters) == "publishRejectedAfterStop+1",
          "adv 14: publication while Stopping rejected");
    for (const LaneStopDisposition d : dispositions) {
      UpperBodyObservationSlot finished = availableSlot(1);
      (void)finished.beginStopping();
      (void)finished.finishStopping(d);
      before = counters;
      check(finished.publish(observed(1, 1, kBase, kBase), kBase + kMs, counters) ==
                    PublishResult::RejectedAfterStop &&
                !finished.record().has_value() &&
                counterDelta(before, counters) == "publishRejectedAfterStop+1",
            "adv 14: publication after stop disposition " +
                std::to_string(static_cast<int>(d)) + " rejected");
    }
  }

  // 15. StopUnknown remains distinct from confirmed cleanup.
  {
    struct StopCase {
      LaneStopDisposition disposition;
      LaneStatus status;
    };
    const StopCase cases[] = {
        {LaneStopDisposition::ConfirmedRelease, LaneStatus::Stopped},
        {LaneStopDisposition::DeferredRegistryTransfer, LaneStatus::StopDeferred},
        {LaneStopDisposition::Unknown, LaneStatus::StopUnknown},
        {static_cast<LaneStopDisposition>(42), LaneStatus::StopUnknown},
    };
    for (const StopCase& c : cases) {
      UpperBodyObservationSlot slot = availableSlot(1);
      (void)slot.beginStopping();
      check(slot.finishStopping(c.disposition) == LaneTransitionResult::Applied &&
                slot.status() == c.status &&
                slot.availability() == RegionAvailability::Stopped,
            "adv 15: disposition " + std::to_string(static_cast<int>(c.disposition)) +
                " maps to its own status");
    }
    UpperBodyObservationSlot unknown = availableSlot(1);
    (void)unknown.beginStopping();
    (void)unknown.finishStopping(LaneStopDisposition::Unknown);
    check(unknown.status() != LaneStatus::Stopped &&
              unknown.finishStopping(LaneStopDisposition::ConfirmedRelease) ==
                  LaneTransitionResult::Rejected &&
              unknown.status() == LaneStatus::StopUnknown,
          "adv 15: StopUnknown is never rewritten to Stopped");
  }

  // 16. Counter saturation cannot wrap.
  {
    UpperBodyRegionCounters counters;
    setAllCounters(counters, kCap - 1);
    applyEveryCounterEvent(counters);
    check(allCountersEqual(counters, kCap), "adv 16: every counter reaches the cap");
    applyEveryCounterEvent(counters);
    check(allCountersEqual(counters, kCap), "adv 16: every counter stays at the cap");
    setAllCounters(counters, kUint64Max);
    applyEveryCounterEvent(counters);
    check(allCountersEqual(counters, kCap),
          "adv 16: a counter at UINT64_MAX is clamped to the cap, never wrapped");
    UpperBodyRegionCounters missed;
    missed.missedTicks = kCap - 5;
    lt::GridGateEvaluation bigOffer;
    bigOffer.decision = GridGateDecision::Offer;
    bigOffer.missedTicks = kUint64Max;
    lt::recordGridGateEvaluation(bigOffer, missed);
    check(missed.missedTicks == kCap, "adv 16: a huge missedTicks addition saturates");
  }

  // 17. Deadline-miss accounting excludes skipped and superseded work.
  {
    UpperBodyRegionCounters counters;
    lt::DeadlineMissRatio ratio = lt::upperBodyDeadlineMissRatio(counters);
    check(ratio.misses == 0 && ratio.completions == 0 && !ratio.defined(),
          "adv 17: zero denominator is undefined, not zero");

    lt::GridGateEvaluation skipRate;
    skipRate.decision = GridGateDecision::SkipRate;
    lt::recordGridGateEvaluation(skipRate, counters);
    lt::GridGateEvaluation skipLane;
    skipLane.decision = GridGateDecision::SkipLaneUnavailable;
    lt::recordGridGateEvaluation(skipLane, counters);
    lt::GridGateEvaluation offerMissed;
    offerMissed.decision = GridGateDecision::Offer;
    offerMissed.missedTicks = 4;
    lt::recordGridGateEvaluation(offerMissed, counters);
    lt::recordMailboxOfferOutcome(MailboxOfferOutcome::AcceptedDisplacingPending, counters);
    lt::recordMailboxOfferOutcome(MailboxOfferOutcome::SkippedContention, counters);
    lt::recordMailboxOfferOutcome(MailboxOfferOutcome::SkippedClosed, counters);
    (void)lt::decideUpperBodyDispatch(policy, kBase, kBase, true, counters);
    (void)lt::decideUpperBodyDispatch(policy, kBase, kBase + kE + 1, false, counters);
    (void)lt::decideUpperBodyDispatch(policy, kBase, kBase, false, counters);
    lt::recordUpperBodyInferenceFailed(counters);
    UpperBodyObservationSlot rejecting = availableSlot(2);
    (void)rejecting.publish(observed(2, 9, kBase, kBase), kBase, counters);
    (void)rejecting.publish(observed(1, 10, kBase, kBase), kBase, counters);
    (void)rejecting.publish(observed(2, 9, kBase, kBase), kBase, counters);
    (void)rejecting.consume(kBase + kE + 1, counters);
    (void)rejecting.fail(LaneFailureKind::OrdinaryFailure, counters);
    (void)rejecting.beginStopping();
    (void)rejecting.publish(observed(2, 11, kBase, kBase), kBase, counters);
    ratio = lt::upperBodyDeadlineMissRatio(counters);
    check(ratio.misses == 0 && ratio.completions == 1,
          "adv 17: skipped, superseded, unfinished, rejected, and after-stop work are excluded");

    UpperBodyRegionCounters scored;
    UpperBodyObservationSlot slot = availableSlot(1);
    (void)slot.publish(observed(1, 1, kBase, kBase), kBase + kMs, scored);
    (void)slot.publish(partial(kSL, 1, 2, kBase, kBase), kBase + kP, scored);
    (void)slot.publish(noDetection(1, 3, kBase, kBase), kBase, scored);
    (void)slot.publish(observed(1, 4, kBase, kBase), kBase + kP + 1, scored);
    (void)slot.publish(noDetection(1, 5, kBase, kBase), kBase + kE, scored);
    (void)slot.publish(observed(1, 6, kBase, kBase), kBase + kE + 1, scored);
    ratio = lt::upperBodyDeadlineMissRatio(scored);
    check(scored.onTime == 3 && scored.lateAccepted == 2 &&
              scored.expiredAtPublication == 1 && ratio.misses == 3 &&
              ratio.completions == 6 && ratio.defined(),
          "adv 17: misses = late + expired; completions = completed + expired");

    UpperBodyRegionCounters extreme;
    extreme.lateAccepted = kUint64Max;
    extreme.expiredAtPublication = kUint64Max;
    extreme.completedObserved = kUint64Max;
    ratio = lt::upperBodyDeadlineMissRatio(extreme);
    check(ratio.misses == kUint64Max && ratio.completions == kUint64Max,
          "adv 17: ratio terms saturate instead of wrapping");
  }

  // 18. Face availability does not affect valid UpperBody observations.
  // Structural: the static_asserts above prove no UpperBody entry point takes
  // a Face input; Face timing stays diagnostic only.
  {
    check(!lt::kFaceRegionSchedule.expiryEnforced &&
              lt::kFaceRegionSchedule.mode ==
                  lt::RegionScheduleMode::FrameDrivenSynchronous,
          "adv 18: Face is synchronous with no enforced expiry");
    UpperBodyObservationSlot slot = availableSlot(1);
    UpperBodyRegionCounters counters;
    (void)slot.publish(observed(1, 1, kBase, kBase), kBase + kMs, counters);
    const lt::UpperBodyConsumption first = slot.consume(kBase + 2 * kMs, counters);
    const lt::UpperBodyConsumption second = slot.consume(kBase + 2 * kMs, counters);
    check(first.usablePartMask == kAll && second.usablePartMask == kAll &&
              first.record.has_value() && second.record.has_value() &&
              sameObservation(*first.record, *second.record),
          "adv 18: UpperBody usability depends only on UpperBody state and time");
  }
}

// ---------------------------------------------------------------------------
// D. Bounded retention: a long deterministic mixed sequence against an
// independently written reference model of the R2 §7.5 rules.

void testRetention() {
  gGroup = kGroupRetention;
  constexpr std::uint32_t kGeneration = 3;
  constexpr int kSteps = 100000;
  UpperBodyObservationSlot slot = availableSlot(kGeneration);
  UpperBodyRegionCounters counters;
  const std::vector<std::uint8_t> partialMasks = validPartialMasks();
  const DirectionSet a = setA();
  const DirectionSet b = setB();

  std::optional<UpperBodyObservation> refRecord;
  std::optional<std::int64_t> refPublication;  // of refRecord (E3-F01)
  std::optional<std::uint64_t> refLast;
  std::uint64_t nextSeq = 1000;
  std::int64_t now = kBase;
  std::uint64_t lcg = 0x243F6A8885A308D3ull;

  std::uint64_t mismatches = 0;
  std::uint64_t regressions = 0;
  std::uint64_t replaced = 0;
  std::uint64_t observedCount = 0;
  std::uint64_t partialCount = 0;
  std::uint64_t noDetectionCount = 0;
  std::uint64_t onTime = 0;
  std::uint64_t late = 0;
  std::uint64_t expired = 0;
  std::uint64_t previousGeneration = 0;
  std::uint64_t duplicateOrOlder = 0;
  std::uint64_t invalid = 0;
  std::uint64_t inconsistent = 0;
  std::uint64_t consumptions = 0;
  std::uint64_t stale = 0;
  std::uint64_t usableConsumptions = 0;
  std::uint64_t prePublicationConsumptions = 0;

  for (int i = 0; i < kSteps; ++i) {
    now += static_cast<std::int64_t>(lcgNext(lcg) % static_cast<std::uint64_t>(40 * kMs));
    const std::uint64_t action = lcgNext(lcg) % 100;

    if (action < 70) {
      // Build one publication candidate.
      const std::uint64_t kind = lcgNext(lcg) % 100;
      UpperBodyObservation o;
      bool expectInvalid = false;
      bool expectInconsistent = false;
      DirectionSet mixed{};
      for (std::size_t p = 0; p < lt::kUpperBodyPartCount; ++p) {
        mixed[p] = (lcgNext(lcg) % 2 == 0) ? a[p] : b[p];
      }
      const std::int64_t age =
          static_cast<std::int64_t>(lcgNext(lcg) % static_cast<std::uint64_t>(kE + 100 * kMs));
      const std::int64_t readDone = now - age;
      const std::int64_t completed =
          readDone + static_cast<std::int64_t>(lcgNext(lcg) % static_cast<std::uint64_t>(age + 1));
      const std::int64_t freshReadDone =
          now - static_cast<std::int64_t>(lcgNext(lcg) % static_cast<std::uint64_t>(kP));
      const std::uint64_t detectionPick = lcgNext(lcg) % 3;
      const auto buildValid = [&](std::uint32_t generation, std::uint64_t seq,
                                  std::int64_t rd, std::int64_t cd) {
        if (detectionPick == 0) {
          return makeObs(RegionDetection::Observed, kAll, mixed, generation, seq, rd, cd);
        }
        if (detectionPick == 1) {
          const std::uint8_t mask = partialMasks[lcgNext(lcg) % partialMasks.size()];
          return makeObs(RegionDetection::PartialObserved, mask, mixed, generation, seq, rd, cd);
        }
        return makeObs(RegionDetection::NoDetection, 0, mixed, generation, seq, rd, cd);
      };

      if (kind < 55 || !refLast.has_value()) {
        o = buildValid(kGeneration, nextSeq, readDone, completed);
        nextSeq += 1 + lcgNext(lcg) % 3;
      } else if (kind < 65) {
        o = buildValid(kGeneration, *refLast, freshReadDone, freshReadDone);
      } else if (kind < 72) {
        const std::uint64_t back = 1 + lcgNext(lcg) % 5;
        o = buildValid(kGeneration, *refLast - back, freshReadDone, freshReadDone);
      } else if (kind < 80) {
        o = buildValid(lcgNext(lcg) % 2 == 0 ? kGeneration - 1 : kGeneration + 1,
                       nextSeq++, freshReadDone, freshReadDone);
      } else if (kind < 90) {
        expectInvalid = true;
        o = buildValid(kGeneration, nextSeq++, freshReadDone, freshReadDone);
        switch (lcgNext(lcg) % 6) {
          case 0:
            o.detection = RegionDetection::None;
            break;
          case 1:
            o = makeObs(RegionDetection::PartialObserved, 0, mixed, kGeneration,
                        o.captureSequence, freshReadDone, freshReadDone);
            break;
          case 2:
            o = makeObs(RegionDetection::NoDetection, kSL, mixed, kGeneration,
                        o.captureSequence, freshReadDone, freshReadDone);
            break;
          case 3:
            o = makeObs(RegionDetection::Observed, kAll, mixed, kGeneration,
                        o.captureSequence, freshReadDone, freshReadDone);
            o.parts[1] = dir(0.6, 0.9, 0.0);
            break;
          case 4:
            o = makeObs(RegionDetection::PartialObserved, kRF, mixed, kGeneration,
                        o.captureSequence, freshReadDone, freshReadDone);
            break;
          default:
            o = makeObs(RegionDetection::Observed, kAll, mixed, kGeneration,
                        o.captureSequence, freshReadDone, freshReadDone);
            o.parts[0] = dir(-0.8, 0.6, 0.0);
            break;
        }
      } else {
        expectInconsistent = true;
        o = buildValid(kGeneration, nextSeq++, freshReadDone, freshReadDone);
        if (lcgNext(lcg) % 2 == 0) {
          o.completedNs = o.captureReadDoneNs - 1;
        } else {
          o.completedNs = now + 1;  // completion after the publication time
        }
      }

      // Independent reference: validation, (closed/status never apply
      // here), expiry at publication, generation, sequence, replace.
      PublishResult expected = PublishResult::Replaced;
      if (expectInvalid) {
        expected = PublishResult::RejectedInvalidContent;
      } else if (expectInconsistent) {
        expected = PublishResult::RejectedInconsistentTime;
      } else if (now - o.captureReadDoneNs > kE) {
        expected = PublishResult::RejectedExpired;
      } else if (o.laneGeneration != kGeneration) {
        expected = PublishResult::RejectedPreviousGeneration;
      } else if (refLast.has_value() && o.captureSequence <= *refLast) {
        expected = PublishResult::RejectedDuplicateOrOlder;
      }

      const PublishResult actual = slot.publish(o, now, counters);
      if (actual != expected) {
        ++mismatches;
      }
      switch (expected) {
        case PublishResult::Replaced:
          if (refLast.has_value() && o.captureSequence <= *refLast) {
            ++regressions;
          }
          refRecord = o;
          refPublication = now;
          refLast = o.captureSequence;
          ++replaced;
          observedCount += o.detection == RegionDetection::Observed ? 1 : 0;
          partialCount += o.detection == RegionDetection::PartialObserved ? 1 : 0;
          noDetectionCount += o.detection == RegionDetection::NoDetection ? 1 : 0;
          if (now - o.captureReadDoneNs > kP) {
            ++late;
          } else {
            ++onTime;
          }
          break;
        case PublishResult::RejectedExpired:
          ++expired;
          break;
        case PublishResult::RejectedPreviousGeneration:
          ++previousGeneration;
          break;
        case PublishResult::RejectedDuplicateOrOlder:
          ++duplicateOrOlder;
          break;
        case PublishResult::RejectedInvalidContent:
          ++invalid;
          break;
        case PublishResult::RejectedInconsistentTime:
          ++inconsistent;
          break;
        default:
          ++mismatches;
          break;
      }
    } else {
      // One consumption in four looks back up to 40 ms, so some fall before
      // the retained record's publication time (E3-F01).
      const bool lookBack = lcgNext(lcg) % 4 == 0;
      const std::int64_t at =
          lookBack
              ? now - static_cast<std::int64_t>(lcgNext(lcg) %
                                                static_cast<std::uint64_t>(40 * kMs))
              : now + static_cast<std::int64_t>(lcgNext(lcg) %
                                                static_cast<std::uint64_t>(kE));
      const lt::UpperBodyConsumption c = slot.consume(at, counters);
      ++consumptions;
      RegionFreshness expectedFreshness = RegionFreshness::NoRecord;
      std::uint8_t expectedMask = 0;
      if (refRecord.has_value() && at < *refPublication) {
        expectedFreshness = RegionFreshness::InconsistentTime;
        ++prePublicationConsumptions;
      } else if (refRecord.has_value()) {
        const std::int64_t age = at - refRecord->captureReadDoneNs;
        expectedFreshness = age <= kP   ? RegionFreshness::Fresh
                            : age <= kE ? RegionFreshness::Retained
                                        : RegionFreshness::Stale;
        const bool usableKind = refRecord->detection == RegionDetection::Observed ||
                                refRecord->detection == RegionDetection::PartialObserved;
        if (usableKind && expectedFreshness != RegionFreshness::Stale) {
          for (std::size_t p = 0; p < lt::kUpperBodyPartCount; ++p) {
            if (refRecord->parts[p].has_value()) {
              expectedMask = static_cast<std::uint8_t>(expectedMask | (1u << p));
            }
          }
        }
        stale += expectedFreshness == RegionFreshness::Stale ? 1 : 0;
      }
      usableConsumptions += expectedMask != 0 ? 1 : 0;
      if (c.freshness != expectedFreshness || c.usablePartMask != expectedMask ||
          !sameRecord(c.record, refRecord)) {
        ++mismatches;
      }
    }

    // Invariants after every step: the single retained record is exactly
    // the last accepted observation (no re-stamp, no merge, no regression).
    if (!sameRecord(slot.record(), refRecord) ||
        slot.lastAcceptedCaptureSequence() != refLast ||
        slot.acceptedPublicationNs() != refPublication) {
      ++mismatches;
    }
    if (slot.record().has_value() && slot.record()->laneGeneration != kGeneration) {
      ++regressions;
    }
  }

  check(mismatches == 0, "retention: every step matches the reference model");
  check(regressions == 0, "retention: no sequence or generation regression");
  check(replaced > 0 && observedCount > 0 && partialCount > 0 && noDetectionCount > 0 &&
            onTime > 0 && late > 0 && expired > 0 && previousGeneration > 0 &&
            duplicateOrOlder > 0 && invalid > 0 && inconsistent > 0 && stale > 0 &&
            usableConsumptions > 0 && consumptions > 0 && prePublicationConsumptions > 0,
        "retention: every event class was exercised");
  check(counters.completedObserved == observedCount &&
            counters.completedPartial == partialCount &&
            counters.completedNoDetection == noDetectionCount &&
            counters.onTime == onTime && counters.lateAccepted == late &&
            counters.expiredAtPublication == expired &&
            counters.rejectedPreviousGeneration == previousGeneration &&
            counters.rejectedDuplicateOrOlder == duplicateOrOlder &&
            counters.expiredAtConsumption == stale &&
            counters.publishRejectedAfterStop == 0 && counters.sessionFailed == 0,
        "retention: counters equal the reference tallies");
  check(slot.availability() == RegionAvailability::Available &&
            slot.laneGeneration() == kGeneration,
        "retention: lane state unchanged by observation traffic");
}

}  // namespace

int main() {
  testPolicy();
  testScheduling();
  testTime();
  testAxes();
  testAdversarial();
  testRetention();

  if (gFailures != 0) {
    std::fprintf(stderr, "[region-model-smoke] FAILED failures=%d checks=%d\n",
                 gFailures, gChecks);
    return 1;
  }
  std::printf("[region-model-smoke] ok checks=%d", gChecks);
  for (int g = 0; g < kGroupCount; ++g) {
    std::printf(" %s=%d", kGroupNames[g], gGroupChecks[g]);
  }
  std::printf("\n");
  return 0;
}
