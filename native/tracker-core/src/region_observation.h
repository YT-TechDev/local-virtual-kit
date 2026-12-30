#pragma once

// v0.16.0 Phase E / E3 (dormant): private region observation representation.
//
// Pure, standard-library-only value types for the three independent axes of
// a modeled region (adopted Phase C-R1 §8.1, with the Phase C-R2 §7.2/§7.7
// lane status vocabulary) and the private upper-body content finalized by
// Phase D (§7.3, §7.4: five absolute unit directions, V-DIR, V-HEMI, V-DEP).
//
// Never contains pixels, frame references, raw landmarks, matrices,
// blendshapes, model paths, or helper runtime identifiers. Never serialized
// into MotionFrame: the public mapping (E7a) and the private envelope parser
// (E4b) are separate, later units. Not linked into lvk-tracker-core.

#include <array>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <optional>

namespace lvk::tracker {

// Detection axis: the content of the last PUBLISHED record. None means there
// is no record (never published, or cleared by failure/stop).
enum class RegionDetection : std::uint8_t {
  None,
  Observed,
  PartialObserved,
  NoDetection,
};

// Freshness axis, evaluated at each consumption from the record's original
// capture read-completion time: Fresh (age <= P), Retained (P < age <= E),
// Stale (age > E). NoRecord and InconsistentTime are E3 totality values: a
// missing record, or a consumption time earlier than the record's capture
// time, never yields Fresh/Retained and therefore never yields usable parts.
enum class RegionFreshness : std::uint8_t {
  NoRecord,
  Fresh,
  Retained,
  Stale,
  InconsistentTime,
};

// Availability axis, derived from LaneStatus (Phase C-R2 §7.7).
enum class RegionAvailability : std::uint8_t {
  Unavailable,
  Available,
  Failed,
  Stopped,
};

// Lane status vocabulary (Phase C-R2 §7.1). StopUnknown is never collapsed
// into Stopped: only a ConfirmedRelease disposition yields Stopped.
// Recovering (#676): the lane's session ended, the lane did not; a
// replacement may still be admitted. It is not a failure and not a stop.
enum class LaneStatus : std::uint8_t {
  NotStarted,
  Starting,
  Available,
  Failed,
  Stopping,
  Stopped,
  StopDeferred,
  StopUnknown,
  Recovering,
};

// Phase C-R2 §7.7. Any out-of-range value fails closed (never Available).
inline constexpr RegionAvailability regionAvailabilityFromLaneStatus(
    LaneStatus status) noexcept {
  switch (status) {
    case LaneStatus::Available:
      return RegionAvailability::Available;
    case LaneStatus::NotStarted:
    case LaneStatus::Starting:
    case LaneStatus::Recovering:
      return RegionAvailability::Unavailable;
    case LaneStatus::Failed:
      return RegionAvailability::Failed;
    case LaneStatus::Stopping:
    case LaneStatus::Stopped:
    case LaneStatus::StopDeferred:
    case LaneStatus::StopUnknown:
      return RegionAvailability::Stopped;
  }
  return RegionAvailability::Unavailable;
}

// Kind supplied by the (future) caller that fails the lane. E3 records the
// kind; it never classifies a failure. Ordinary Pose failure and
// containment-integrity failure (C-N01) stay distinct values.
enum class LaneFailureKind : std::uint8_t {
  OrdinaryFailure,
  ContainmentIntegrityFailure,
};

// Private lane-local terminal outcome (Phase D-R1 §5.2.1, D-R2 §6.3):
// None -> kind only, first writer wins, never cleared. The atomic mirror and
// the public mapping belong to later units (E5, E7a).
enum class LaneTerminalOutcome : std::uint8_t {
  None,
  OrdinaryFailure,
  ContainmentIntegrityFailure,
};

// Cleanup disposition reported to the lane at the end of stopping (Phase
// C-R2 §7.4). E5 maps the session's cleanup disposition onto this type
// (NotApplicable -> Unknown). Unknown is preserved as StopUnknown.
enum class LaneStopDisposition : std::uint8_t {
  ConfirmedRelease,
  DeferredRegistryTransfer,
  Unknown,
};

// Phase D §7.3 part set: five absolute directions in the camera frame.
enum class UpperBodyPart : std::uint8_t {
  ShoulderLine = 0,
  LeftUpperArm = 1,
  LeftForearm = 2,
  RightUpperArm = 3,
  RightForearm = 4,
};

inline constexpr std::size_t kUpperBodyPartCount = 5;

inline constexpr std::uint8_t upperBodyPartBit(UpperBodyPart part) noexcept {
  return static_cast<std::uint8_t>(1u << static_cast<unsigned>(part));
}

inline constexpr std::uint8_t kAllUpperBodyPartsMask = 0x1F;

struct UnitDirection3 {
  double x = 0.0;
  double y = 0.0;
  double z = 0.0;
};

// One completed upper-body observation and, once accepted, the single
// retained record of the region. Metadata is the private Phase C original
// §8.5 / R1 §8.1 set; timestamps are Native Core steady-clock nanoseconds and
// are never re-stamped after acceptance. An absent part is an empty optional:
// NoDetection carries no values at all (not zero vectors), and
// PartialObserved carries values only for the parts actually present.
struct UpperBodyObservation {
  std::uint32_t laneGeneration = 0;
  std::uint64_t captureSequence = 0;
  std::int64_t captureReadDoneNs = 0;
  std::int64_t completedNs = 0;
  RegionDetection detection = RegionDetection::None;
  std::array<std::optional<UnitDirection3>, kUpperBodyPartCount> parts{};
};

inline std::uint8_t presentUpperBodyPartMask(
    const UpperBodyObservation& observation) noexcept {
  std::uint8_t mask = 0;
  for (std::size_t i = 0; i < kUpperBodyPartCount; ++i) {
    if (observation.parts[i].has_value()) {
      mask = static_cast<std::uint8_t>(
          mask | upperBodyPartBit(static_cast<UpperBodyPart>(i)));
    }
  }
  return mask;
}

// V-DIR tolerance (Phase D §7.4): |norm - 1| <= 1e-3, inclusive.
inline constexpr double kUnitDirectionNormTolerance = 1e-3;

// V-DIR: every component finite and in [-1, 1]; the norm within tolerance.
inline bool isValidUnitDirection(const UnitDirection3& v) noexcept {
  const double components[3] = {v.x, v.y, v.z};
  for (const double c : components) {
    if (!std::isfinite(c) || c < -1.0 || c > 1.0) {
      return false;
    }
  }
  const double norm = std::sqrt(v.x * v.x + v.y * v.y + v.z * v.z);
  return std::fabs(norm - 1.0) <= kUnitDirectionNormTolerance;
}

// Content well-formedness (the E3 record invariants): detection/part-set
// consistency (Observed = all five, PartialObserved = one to four,
// NoDetection = none, None is never content), V-DIR for every present part,
// V-HEMI (shoulderLine.x > 0) when present, and V-DEP (a forearm requires the
// same-side upper arm). Time ordering is checked separately at publication.
inline bool isWellFormedUpperBodyContent(
    const UpperBodyObservation& observation) noexcept {
  std::size_t presentCount = 0;
  for (const auto& part : observation.parts) {
    if (part.has_value()) {
      if (!isValidUnitDirection(*part)) {
        return false;
      }
      ++presentCount;
    }
  }

  switch (observation.detection) {
    case RegionDetection::Observed:
      if (presentCount != kUpperBodyPartCount) {
        return false;
      }
      break;
    case RegionDetection::PartialObserved:
      if (presentCount == 0 || presentCount >= kUpperBodyPartCount) {
        return false;
      }
      break;
    case RegionDetection::NoDetection:
      if (presentCount != 0) {
        return false;
      }
      break;
    case RegionDetection::None:
    default:
      return false;
  }

  const auto& shoulderLine =
      observation.parts[static_cast<std::size_t>(UpperBodyPart::ShoulderLine)];
  if (shoulderLine.has_value() && !(shoulderLine->x > 0.0)) {
    return false;
  }
  const auto has = [&observation](UpperBodyPart part) {
    return observation.parts[static_cast<std::size_t>(part)].has_value();
  };
  if (has(UpperBodyPart::LeftForearm) && !has(UpperBodyPart::LeftUpperArm)) {
    return false;
  }
  if (has(UpperBodyPart::RightForearm) && !has(UpperBodyPart::RightUpperArm)) {
    return false;
  }
  return true;
}

}  // namespace lvk::tracker
