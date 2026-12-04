#pragma once

// v0.16.0 Phase E / E3 (dormant): internal region scheduling policy.
//
// Pure, standard-library-only policy table for the modeled tracking regions
// (adopted Phase C original §8.1 with OD-6 and OD-7, R1 §7.4, R2 §7.6). It is
// NOT linked into lvk-tracker-core: E3 is qualified only by
// lvk-region-model-smoke until a later authorized integration unit wires it.
// No CLI, environment, Electron, persisted, or renderer setting exists for
// any value here, and no value is ever serialized into MotionFrame.
//
// All time values are Native Core steady-clock nanoseconds (std::int64_t),
// supplied by the caller. This module never reads a clock.

#include <cstdint>
#include <limits>
#include <optional>

namespace lvk::tracker {

enum class TrackingRegion : std::uint8_t {
  Face,
  UpperBody,
};

enum class RegionScheduleMode : std::uint8_t {
  // Face (OD-6): synchronous on the capture thread, one exchange per captured
  // frame. Face timing is diagnostic only; no Face expiry is enforced and the
  // existing Face output is unchanged.
  FrameDrivenSynchronous,
  // UpperBody (OD-7): grid-gated per captured frame, no catch-up.
  GridGated,
};

struct RegionScheduleRow {
  TrackingRegion region;
  RegionScheduleMode mode;
  bool expiryEnforced;
};

inline constexpr RegionScheduleRow kFaceRegionSchedule{
    TrackingRegion::Face, RegionScheduleMode::FrameDrivenSynchronous, false};
inline constexpr RegionScheduleRow kUpperBodyRegionSchedule{
    TrackingRegion::UpperBody, RegionScheduleMode::GridGated, true};

inline constexpr std::int64_t kNanosecondsPerSecond = 1000000000;
inline constexpr std::uint32_t kUpperBodyNominalRateHz = 5;
inline constexpr std::uint32_t kUpperBodyMinRateHz = 1;
inline constexpr std::uint32_t kUpperBodyMaxRateHz = 10;

static_assert(kUpperBodyMinRateHz <= kUpperBodyNominalRateHz &&
              kUpperBodyNominalRateHz <= kUpperBodyMaxRateHz);

// UpperBody grid policy (OD-7): nominal rate in [1, 10] Hz, period P, and
// expiry E = 2 * P, all in integer steady-clock nanoseconds.
//
// Rounding (E3 implementation-level choice): P = ceil(1e9 / rateHz). Rates
// that divide 1e9 (1, 2, 4, 5, 8, 10 Hz) are exact; for 3, 6, 7, and 9 Hz the
// period is rounded UP by less than 1 ns, so the grid never offers more often
// than the nominal rate. E is always exactly 2 * P of the rounded period. The
// nominal rate itself is never changed.
class UpperBodySchedulePolicy {
 public:
  // Fails closed: any rate outside [kUpperBodyMinRateHz, kUpperBodyMaxRateHz]
  // returns std::nullopt. Invalid rates are never clamped and no default is
  // substituted.
  static std::optional<UpperBodySchedulePolicy> fromRateHz(
      std::uint32_t rateHz) noexcept {
    if (rateHz < kUpperBodyMinRateHz || rateHz > kUpperBodyMaxRateHz) {
      return std::nullopt;
    }
    const std::int64_t rate = static_cast<std::int64_t>(rateHz);
    const std::int64_t periodNs = (kNanosecondsPerSecond + rate - 1) / rate;
    // Checked: 1e8 <= periodNs <= 1e9 for the valid range, so 2 * periodNs
    // cannot overflow. Kept explicit so the bound never depends on the range.
    if (periodNs <= 0 ||
        periodNs > std::numeric_limits<std::int64_t>::max() / 2) {
      return std::nullopt;
    }
    return UpperBodySchedulePolicy(rateHz, periodNs, periodNs * 2);
  }

  // The adopted default: 5 Hz, P = 200 ms, E = 400 ms.
  static UpperBodySchedulePolicy nominal() noexcept {
    return *fromRateHz(kUpperBodyNominalRateHz);
  }

  std::uint32_t rateHz() const noexcept { return rateHz_; }
  std::int64_t periodNs() const noexcept { return periodNs_; }
  std::int64_t expiryNs() const noexcept { return expiryNs_; }

 private:
  UpperBodySchedulePolicy(std::uint32_t rateHz, std::int64_t periodNs,
                          std::int64_t expiryNs) noexcept
      : rateHz_(rateHz), periodNs_(periodNs), expiryNs_(expiryNs) {}

  std::uint32_t rateHz_;
  std::int64_t periodNs_;
  std::int64_t expiryNs_;
};

// Exact elapsed steady-clock nanoseconds from `fromNs` to `toNs`. Returns
// std::nullopt when `toNs < fromNs` (inconsistent local time ordering).
// Otherwise the mathematical difference lies in [0, 2^64 - 1] for any two
// std::int64_t values and is returned exactly as std::uint64_t: there is no
// signed overflow and no unsigned underflow.
inline std::optional<std::uint64_t> checkedElapsedNs(std::int64_t fromNs,
                                                     std::int64_t toNs) noexcept {
  if (toNs < fromNs) {
    return std::nullopt;
  }
  return static_cast<std::uint64_t>(toNs) - static_cast<std::uint64_t>(fromNs);
}

}  // namespace lvk::tracker
