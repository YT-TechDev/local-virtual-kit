#include "region_fusion.h"

#include <limits>

// v0.16.0 Phase E / E3 (dormant). See region_fusion.h for the contract. All
// arithmetic is explicit integer nanosecond arithmetic: differences use
// checkedElapsedNs (exact, never overflowing) and every additive step is
// bounds-checked before it is performed.

namespace lvk::tracker {
namespace {

// Saturating counter addition: never exceeds kRegionCounterSaturationCap and
// never wraps, including for a counter already at or above the cap.
void saturatingAdd(std::uint64_t& counter, std::uint64_t delta) noexcept {
  if (counter >= kRegionCounterSaturationCap ||
      delta >= kRegionCounterSaturationCap - counter) {
    counter = kRegionCounterSaturationCap;
    return;
  }
  counter += delta;
}

void saturatingIncrement(std::uint64_t& counter) noexcept {
  saturatingAdd(counter, 1);
}

std::uint64_t saturatingSum(std::uint64_t a, std::uint64_t b) noexcept {
  return b > std::numeric_limits<std::uint64_t>::max() - a
             ? std::numeric_limits<std::uint64_t>::max()
             : a + b;
}

}  // namespace

DeadlineMissRatio upperBodyDeadlineMissRatio(
    const UpperBodyRegionCounters& counters) noexcept {
  DeadlineMissRatio ratio;
  ratio.misses =
      saturatingSum(counters.lateAccepted, counters.expiredAtPublication);
  ratio.completions = saturatingSum(
      saturatingSum(
          saturatingSum(counters.completedObserved, counters.completedPartial),
          counters.completedNoDetection),
      counters.expiredAtPublication);
  return ratio;
}

// ---------------------------------------------------------------------------
// Grid gate.

UpperBodyGridGate::UpperBodyGridGate(const UpperBodySchedulePolicy& policy,
                                     std::int64_t gridOriginNs) noexcept
    : periodNs_(policy.periodNs()),
      gridOriginNs_(gridOriginNs),
      nextDueNs_(gridOriginNs),
      exhausted_(false) {}

std::optional<std::int64_t> UpperBodyGridGate::nextDueNs() const noexcept {
  if (exhausted_) {
    return std::nullopt;
  }
  return nextDueNs_;
}

GridGateEvaluation UpperBodyGridGate::evaluate(
    LaneStatus laneStatus, std::int64_t captureReadDoneNs) noexcept {
  GridGateEvaluation evaluation;
  if (regionAvailabilityFromLaneStatus(laneStatus) !=
      RegionAvailability::Available) {
    evaluation.decision = GridGateDecision::SkipLaneUnavailable;
    return evaluation;
  }
  if (exhausted_ || captureReadDoneNs < nextDueNs_) {
    evaluation.decision = GridGateDecision::SkipRate;
    return evaluation;
  }

  // Here gridOrigin <= nextDue <= t, so both differences are exact and
  // non-negative (checkedElapsedNs cannot return nullopt).
  const std::uint64_t period = static_cast<std::uint64_t>(periodNs_);
  const std::uint64_t sinceDue =
      checkedElapsedNs(nextDueNs_, captureReadDoneNs).value_or(0);
  const std::uint64_t sinceOrigin =
      checkedElapsedNs(gridOriginNs_, captureReadDoneNs).value_or(0);

  // Grid points in [nextDue, t] number floor((t - nextDue) / P) + 1; this
  // offer consumes one of them and the rest are missed, never replayed.
  evaluation.decision = GridGateDecision::Offer;
  evaluation.missedTicks = sinceDue / period;

  // First grid point strictly after t, t0 + (floor((t - t0) / P) + 1) * P,
  // computed as t + (P - (t - t0) mod P) with step in [1, P].
  const std::int64_t step =
      static_cast<std::int64_t>(period - (sinceOrigin % period));
  if (captureReadDoneNs > std::numeric_limits<std::int64_t>::max() - step) {
    exhausted_ = true;
  } else {
    nextDueNs_ = captureReadDoneNs + step;
  }
  return evaluation;
}

void recordGridGateEvaluation(const GridGateEvaluation& evaluation,
                              UpperBodyRegionCounters& counters) noexcept {
  switch (evaluation.decision) {
    case GridGateDecision::Offer:
      saturatingAdd(counters.missedTicks, evaluation.missedTicks);
      return;
    case GridGateDecision::SkipLaneUnavailable:
      saturatingIncrement(counters.skippedLaneUnavailable);
      return;
    case GridGateDecision::SkipRate:
      saturatingIncrement(counters.skippedRate);
      return;
  }
}

void recordMailboxOfferOutcome(MailboxOfferOutcome outcome,
                               UpperBodyRegionCounters& counters) noexcept {
  switch (outcome) {
    case MailboxOfferOutcome::Accepted:
      saturatingIncrement(counters.offered);
      return;
    case MailboxOfferOutcome::AcceptedDisplacingPending:
      saturatingIncrement(counters.offered);
      saturatingIncrement(counters.superseded);
      return;
    case MailboxOfferOutcome::SkippedContention:
      saturatingIncrement(counters.skippedContention);
      return;
    case MailboxOfferOutcome::SkippedClosed:
      saturatingIncrement(counters.skippedLaneUnavailable);
      return;
  }
}

// ---------------------------------------------------------------------------
// Worker-side decisions.

DispatchDecision decideUpperBodyDispatch(const UpperBodySchedulePolicy& policy,
                                         std::int64_t captureReadDoneNs,
                                         std::int64_t nowNs,
                                         bool stopRequested,
                                         UpperBodyRegionCounters& counters) noexcept {
  if (stopRequested) {
    saturatingIncrement(counters.unfinishedAtStop);
    return DispatchDecision::UnfinishedAtStop;
  }
  const std::optional<std::uint64_t> age =
      checkedElapsedNs(captureReadDoneNs, nowNs);
  if (!age.has_value()) {
    return DispatchDecision::InconsistentTime;
  }
  if (*age > static_cast<std::uint64_t>(policy.expiryNs())) {
    saturatingIncrement(counters.expiredBeforeDispatch);
    return DispatchDecision::ExpiredBeforeDispatch;
  }
  saturatingIncrement(counters.dispatched);
  return DispatchDecision::Dispatch;
}

void recordUpperBodyInferenceFailed(UpperBodyRegionCounters& counters) noexcept {
  saturatingIncrement(counters.inferenceFailed);
}

// ---------------------------------------------------------------------------
// Predicates.

RegionFreshness classifyUpperBodyFreshness(
    std::uint64_t ageNs, const UpperBodySchedulePolicy& policy) noexcept {
  if (ageNs <= static_cast<std::uint64_t>(policy.periodNs())) {
    return RegionFreshness::Fresh;
  }
  if (ageNs <= static_cast<std::uint64_t>(policy.expiryNs())) {
    return RegionFreshness::Retained;
  }
  return RegionFreshness::Stale;
}

bool isUpperBodyPartUsable(RegionAvailability availability,
                           RegionDetection detection,
                           bool partPresent,
                           RegionFreshness freshness,
                           std::uint32_t recordGeneration,
                           std::uint32_t currentGeneration) noexcept {
  return availability == RegionAvailability::Available &&
         (detection == RegionDetection::Observed ||
          detection == RegionDetection::PartialObserved) &&
         partPresent &&
         (freshness == RegionFreshness::Fresh ||
          freshness == RegionFreshness::Retained) &&
         recordGeneration == currentGeneration;
}

// ---------------------------------------------------------------------------
// Observation slot.

UpperBodyObservationSlot::UpperBodyObservationSlot(
    const UpperBodySchedulePolicy& policy, std::uint32_t laneGeneration) noexcept
    : policy_(policy), laneGeneration_(laneGeneration) {}

std::optional<UpperBodyObservationSlot> UpperBodyObservationSlot::create(
    const UpperBodySchedulePolicy& policy, std::uint32_t laneGeneration) noexcept {
  if (laneGeneration == 0) {
    return std::nullopt;
  }
  return UpperBodyObservationSlot(policy, laneGeneration);
}

std::optional<std::uint64_t>
UpperBodyObservationSlot::lastAcceptedCaptureSequence() const noexcept {
  if (!hasAcceptedSequence_) {
    return std::nullopt;
  }
  return lastAcceptedSequence_;
}

std::optional<std::int64_t> UpperBodyObservationSlot::acceptedPublicationNs()
    const noexcept {
  if (!record_.has_value()) {
    return std::nullopt;
  }
  return acceptedPublicationNs_;
}

LaneTransitionResult UpperBodyObservationSlot::markStarting() noexcept {
  switch (status_) {
    case LaneStatus::NotStarted:
    case LaneStatus::Recovering:
      status_ = LaneStatus::Starting;
      return LaneTransitionResult::Applied;
    case LaneStatus::Starting:
      return LaneTransitionResult::AlreadyApplied;
    default:
      return LaneTransitionResult::Rejected;
  }
}

LaneTransitionResult UpperBodyObservationSlot::markAvailable() noexcept {
  switch (status_) {
    case LaneStatus::Starting:
      status_ = LaneStatus::Available;
      return LaneTransitionResult::Applied;
    case LaneStatus::Available:
      return LaneTransitionResult::AlreadyApplied;
    default:
      return LaneTransitionResult::Rejected;
  }
}

LaneTransitionResult UpperBodyObservationSlot::beginRecovery() noexcept {
  if (status_ != LaneStatus::Available ||
      laneGeneration_ == std::numeric_limits<std::uint32_t>::max()) {
    return LaneTransitionResult::Rejected;
  }
  status_ = LaneStatus::Recovering;
  ++laneGeneration_;
  record_.reset();
  acceptedPublicationNs_ = 0;
  return LaneTransitionResult::Applied;
}

LaneTransitionResult UpperBodyObservationSlot::fail(
    LaneFailureKind kind, UpperBodyRegionCounters& counters) noexcept {
  LaneTerminalOutcome outcome = LaneTerminalOutcome::None;
  switch (kind) {
    case LaneFailureKind::OrdinaryFailure:
      outcome = LaneTerminalOutcome::OrdinaryFailure;
      break;
    case LaneFailureKind::ContainmentIntegrityFailure:
      outcome = LaneTerminalOutcome::ContainmentIntegrityFailure;
      break;
  }
  if (outcome == LaneTerminalOutcome::None) {
    return LaneTransitionResult::Rejected;
  }

  switch (status_) {
    case LaneStatus::Starting:
    case LaneStatus::Available:
    case LaneStatus::Recovering:
      status_ = LaneStatus::Failed;
      record_.reset();
      acceptedPublicationNs_ = 0;
      if (terminalOutcome_ == LaneTerminalOutcome::None) {
        terminalOutcome_ = outcome;
      }
      saturatingIncrement(counters.sessionFailed);
      return LaneTransitionResult::Applied;
    case LaneStatus::Failed:
      // First writer wins: the latch, record, and counters stay unchanged.
      return LaneTransitionResult::AlreadyApplied;
    default:
      return LaneTransitionResult::Rejected;
  }
}

LaneTransitionResult UpperBodyObservationSlot::beginStopping() noexcept {
  switch (status_) {
    case LaneStatus::Available:
    case LaneStatus::Failed:
    case LaneStatus::Recovering:
      status_ = LaneStatus::Stopping;
      record_.reset();
      acceptedPublicationNs_ = 0;
      closed_ = true;
      return LaneTransitionResult::Applied;
    case LaneStatus::Stopping:
    case LaneStatus::Stopped:
    case LaneStatus::StopDeferred:
    case LaneStatus::StopUnknown:
      return LaneTransitionResult::AlreadyApplied;
    default:
      return LaneTransitionResult::Rejected;
  }
}

LaneTransitionResult UpperBodyObservationSlot::finishStopping(
    LaneStopDisposition disposition) noexcept {
  if (status_ != LaneStatus::Stopping) {
    return LaneTransitionResult::Rejected;
  }
  switch (disposition) {
    case LaneStopDisposition::ConfirmedRelease:
      status_ = LaneStatus::Stopped;
      break;
    case LaneStopDisposition::DeferredRegistryTransfer:
      status_ = LaneStatus::StopDeferred;
      break;
    case LaneStopDisposition::Unknown:
    default:
      status_ = LaneStatus::StopUnknown;
      break;
  }
  record_.reset();
  acceptedPublicationNs_ = 0;
  return LaneTransitionResult::Applied;
}

PublishResult UpperBodyObservationSlot::publish(
    const UpperBodyObservation& observation,
    std::int64_t publicationNs,
    UpperBodyRegionCounters& counters) noexcept {
  // 0. Validation precondition: only well-formed content with consistent
  // local time ordering can reach the R2 §7.5 sequence.
  if (!isWellFormedUpperBodyContent(observation)) {
    return PublishResult::RejectedInvalidContent;
  }
  if (observation.completedNs < observation.captureReadDoneNs ||
      publicationNs < observation.completedNs) {
    return PublishResult::RejectedInconsistentTime;
  }

  // 1. Closed (set at Stopping): post-stop publication is rejected.
  if (closed_) {
    saturatingIncrement(counters.publishRejectedAfterStop);
    return PublishResult::RejectedAfterStop;
  }

  // 2. Only an Available lane publishes.
  if (status_ != LaneStatus::Available) {
    return PublishResult::RejectedNotAvailable;
  }

  // 3. Expiry at the actual publication time (never completedNs).
  const std::uint64_t publicationAgeNs =
      checkedElapsedNs(observation.captureReadDoneNs, publicationNs)
          .value_or(std::numeric_limits<std::uint64_t>::max());
  if (publicationAgeNs > static_cast<std::uint64_t>(policy_.expiryNs())) {
    saturatingIncrement(counters.expiredAtPublication);
    return PublishResult::RejectedExpired;
  }

  // 4. Generation, then strict capture sequence progression.
  if (observation.laneGeneration != laneGeneration_) {
    saturatingIncrement(counters.rejectedPreviousGeneration);
    return PublishResult::RejectedPreviousGeneration;
  }
  if (hasAcceptedSequence_ &&
      observation.captureSequence <= lastAcceptedSequence_) {
    saturatingIncrement(counters.rejectedDuplicateOrOlder);
    return PublishResult::RejectedDuplicateOrOlder;
  }

  // 5. Whole-record replacement: no part merge, no re-stamping. The actual
  // publication time is kept only alongside a successfully replaced record.
  record_ = observation;
  acceptedPublicationNs_ = publicationNs;
  hasAcceptedSequence_ = true;
  lastAcceptedSequence_ = observation.captureSequence;
  switch (observation.detection) {
    case RegionDetection::Observed:
      saturatingIncrement(counters.completedObserved);
      break;
    case RegionDetection::PartialObserved:
      saturatingIncrement(counters.completedPartial);
      break;
    case RegionDetection::NoDetection:
      saturatingIncrement(counters.completedNoDetection);
      break;
    case RegionDetection::None:
      break;  // unreachable: rejected as invalid content above
  }
  if (publicationAgeNs > static_cast<std::uint64_t>(policy_.periodNs())) {
    saturatingIncrement(counters.lateAccepted);
  } else {
    saturatingIncrement(counters.onTime);
  }
  return PublishResult::Replaced;
}

UpperBodyConsumption UpperBodyObservationSlot::consume(
    std::int64_t consumedNs, UpperBodyRegionCounters& counters) const noexcept {
  UpperBodyConsumption consumption;
  consumption.laneStatus = status_;
  consumption.laneGeneration = laneGeneration_;
  consumption.availability = regionAvailabilityFromLaneStatus(status_);
  consumption.terminalOutcome = terminalOutcome_;
  consumption.record = record_;
  if (!record_.has_value()) {
    consumption.detection = RegionDetection::None;
    consumption.freshness = RegionFreshness::NoRecord;
    return consumption;
  }

  consumption.detection = record_->detection;
  // A record cannot be observed before its accepted publication time. Since
  // publication >= completion >= capture read completion (publish step 0),
  // this also rejects consumption before completion or before capture.
  if (consumedNs < acceptedPublicationNs_) {
    consumption.freshness = RegionFreshness::InconsistentTime;
    return consumption;
  }
  const std::optional<std::uint64_t> age =
      checkedElapsedNs(record_->captureReadDoneNs, consumedNs);
  if (!age.has_value()) {
    consumption.freshness = RegionFreshness::InconsistentTime;
    return consumption;
  }
  consumption.ageNs = *age;
  consumption.freshness = classifyUpperBodyFreshness(*age, policy_);
  if (consumption.freshness == RegionFreshness::Stale) {
    saturatingIncrement(counters.expiredAtConsumption);
  }

  std::uint8_t usable = 0;
  for (std::size_t i = 0; i < kUpperBodyPartCount; ++i) {
    if (isUpperBodyPartUsable(consumption.availability, record_->detection,
                              record_->parts[i].has_value(),
                              consumption.freshness, record_->laneGeneration,
                              laneGeneration_)) {
      usable = static_cast<std::uint8_t>(
          usable | upperBodyPartBit(static_cast<UpperBodyPart>(i)));
    }
  }
  consumption.usablePartMask = usable;
  return consumption;
}

}  // namespace lvk::tracker
