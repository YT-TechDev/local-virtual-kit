#pragma once

#include "tracker.h"

#include <array>
#include <cstddef>
#include <cstdint>
#include <optional>
#include <ostream>

namespace lvk::tracker {

void writeMotionFrameJson(std::ostream &output, const TrackingSample &sample);

// v0.16.0 Phase E / E7a (dormant): MotionFrame v2 serialization.
// docs/MOTION_PROTOCOL.md section 10 defines the public contract.

// The six public upper-body states. A containment-integrity failure has no
// public state: the caller suppresses the frame instead.
enum class PublicUpperBodyState : std::uint8_t {
  Observed,
  Partial,
  NoDetection,
  Unobserved,
  Unavailable,
  Failed,
};

// Part order: shoulderLine, leftUpperArm, leftForearm, rightUpperArm,
// rightForearm.
inline constexpr std::size_t kPublicUpperBodyPartCount = 5;

// observationId, ageMs, and parts are written only for the states that carry
// them. The producer of this value owns its validity; the writer never
// clamps, renormalizes, or invents a value.
struct PublicUpperBody {
  PublicUpperBodyState state = PublicUpperBodyState::Unavailable;
  std::uint64_t observationId = 0;
  int ageMs = 0;
  std::array<std::optional<Vector3>, kPublicUpperBodyPartCount> parts{};
};

// Every v1 field exactly as writeMotionFrameJson() writes it, then
// `upperBody`. Directions are written with 17 significant digits, which
// round-trip a double: a direction that satisfies the protocol's numeric
// rules natively cannot be rounded out of them.
void writeMotionFrameV2Json(std::ostream &output, const TrackingSample &sample,
                            const PublicUpperBody &upperBody);

} // namespace lvk::tracker
