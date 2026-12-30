#pragma once

// Issue #676: the bounded budget of automatic Pose session replacement.
//
// Pure value logic: every time is passed in explicitly (Native Core
// steady-clock nanoseconds), and nothing here waits, launches, or decides
// whether a failure is recoverable. The Pose worker owns one budget for the
// whole tracking session, so a new session, worker loop, or lane generation
// never brings a new one. The rules are in docs/TRACKING_SPEC.md section
// 18.8.

#include <array>
#include <cstddef>
#include <cstdint>
#include <optional>

namespace lvk::tracker {

class PoseRecoveryBudget {
 public:
  // The delay before each replacement of one failure streak; its length is
  // the number of replacements.
  static constexpr std::array<std::int64_t, 3> kBackoffNs{
      1000000000, 3000000000, 5000000000};
  static constexpr std::size_t kMaxAttempts = kBackoffNs.size();

  // Healthy reset: successful exchanges spanning this long, none of them
  // separated by more than the gap. The gap is ten periods of the nominal
  // 5 Hz schedule and equals the result deadline: a silence that long is what
  // a stalled helper looks like, so it is never counted as health.
  static constexpr std::int64_t kHealthyResetNs = 60000000000;
  static constexpr std::int64_t kMaxExchangeGapNs = 2000000000;

  // Attempts consumed by the current failure streak.
  std::size_t attemptsUsed() const noexcept { return attemptsUsed_; }
  bool exhausted() const noexcept { return attemptsUsed_ >= kMaxAttempts; }

  // An eligible failure: ends any healthy period, and consumes the next
  // attempt before anything is launched for it. Returns that attempt's delay,
  // or nullopt when the streak has none left.
  std::optional<std::int64_t> consumeAttempt() noexcept {
    healthyFirstNs_.reset();
    if (exhausted()) {
      return std::nullopt;
    }
    return kBackoffNs[attemptsUsed_++];
  }

  // A successful exchange completed at completedNs. True only when it
  // completes the healthy period that ends the streak and restores every
  // attempt. Outside a streak there is nothing to restore.
  bool recordExchange(std::int64_t completedNs) noexcept {
    if (attemptsUsed_ == 0) {
      return false;
    }
    if (!healthyFirstNs_ || completedNs < healthyLastNs_ ||
        completedNs - healthyLastNs_ > kMaxExchangeGapNs) {
      healthyFirstNs_ = completedNs;  // the period starts at this exchange
    }
    healthyLastNs_ = completedNs;
    if (completedNs - *healthyFirstNs_ < kHealthyResetNs) {
      return false;
    }
    attemptsUsed_ = 0;
    healthyFirstNs_.reset();
    return true;
  }

 private:
  std::size_t attemptsUsed_ = 0;
  // First and latest successful exchange of the running healthy period; the
  // latest is meaningful only while the first holds a value.
  std::optional<std::int64_t> healthyFirstNs_;
  std::int64_t healthyLastNs_ = 0;
};

}  // namespace lvk::tracker
