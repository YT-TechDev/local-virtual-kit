#pragma once

// v0.16.0 Phase E / E3 (dormant): pure region model state machine.
//
// Deterministic, single-threaded, standard-library-only model of the adopted
// UpperBody scheduling and observation contracts:
//   - grid gating without catch-up (Phase C original §8.2, R1 §7.4, R2 §7.6);
//   - one retained record per region, replaced whole and never merged
//     (R1 §8.1-§8.3);
//   - publication precedence and expiry at the actual publication time
//     (R2 §7.5), consumption-time freshness (R1 §8.4);
//   - lane status and record changed together (R2 §7.2, §8.3);
//   - the reconciled diagnostic counter taxonomy (original §8.6, R1 §7.3 and
//     §8.2, R2 §7.3 and §7.5), saturated, never wrapping.
//
// E3 owns transition predicates and accounting only. It has no threads,
// mutexes, atomics, condition variables, mailbox, frame references, helper
// IPC, camera access, clock reads, or MotionFrame mapping. E5 owns the actual
// synchronization, the atomic status/terminal mirrors, per-thread counter
// ownership, and publication linearization (C-N04); E3 does not prove C-N04.
// Not linked into lvk-tracker-core.

#include <cstdint>
#include <optional>

#include "region_observation.h"
#include "region_schedule_policy.h"

namespace lvk::tracker {

// Saturation cap for every E3 counter. By contract equal to the repository's
// established diagnostic cap kHelperTimingSaturationCap (#616, Phase C-R1
// T-F05-6). This module stays standard-library-only, so the equality is
// proven at compile time by lvk-region-model-smoke.
inline constexpr std::uint64_t kRegionCounterSaturationCap = 999999999ull;

// Reconciled UpperBody counter taxonomy. Every counter is monotonic and
// saturates at kRegionCounterSaturationCap.
//
// Each gate evaluation ends in exactly one of offered, skippedRate,
// skippedLaneUnavailable, or skippedContention. superseded counts a pending
// frame displaced before dispatch. expiredAtPublication (R2 §7.5) is the
// single publication-time expiry counter and supersedes the original/R1
// expiredAfterCompletion, so no publication expiry is counted twice.
struct UpperBodyRegionCounters {
  // Gate and mailbox offer (capture side).
  std::uint64_t offered = 0;
  std::uint64_t skippedRate = 0;
  std::uint64_t skippedLaneUnavailable = 0;
  std::uint64_t skippedContention = 0;
  std::uint64_t missedTicks = 0;
  std::uint64_t superseded = 0;
  // Before dispatch (worker side).
  std::uint64_t unfinishedAtStop = 0;
  std::uint64_t expiredBeforeDispatch = 0;
  std::uint64_t dispatched = 0;
  // Outcome and publication (worker side).
  std::uint64_t inferenceFailed = 0;  // reserved by R1 §8.2; no record effect
  std::uint64_t sessionFailed = 0;
  std::uint64_t completedObserved = 0;
  std::uint64_t completedPartial = 0;
  std::uint64_t completedNoDetection = 0;
  std::uint64_t onTime = 0;
  std::uint64_t lateAccepted = 0;
  std::uint64_t expiredAtPublication = 0;
  std::uint64_t publishRejectedAfterStop = 0;
  std::uint64_t rejectedPreviousGeneration = 0;
  std::uint64_t rejectedDuplicateOrOlder = 0;
  // Consumption (capture side).
  std::uint64_t expiredAtConsumption = 0;
};

// Deadline-miss metric (Phase C original §8.6, with expiredAtPublication in
// place of expiredAfterCompletion):
//   misses      = lateAccepted + expiredAtPublication
//   completions = completedObserved + completedPartial + completedNoDetection
//                 + expiredAtPublication
// Skipped, superseded, expired-before-dispatch, unfinished, rejected, and
// after-stop work is never part of either term. With completions == 0 the
// ratio is undefined (defined() == false), never 0 and never a division.
struct DeadlineMissRatio {
  std::uint64_t misses = 0;
  std::uint64_t completions = 0;
  bool defined() const noexcept { return completions != 0; }
};

DeadlineMissRatio upperBodyDeadlineMissRatio(
    const UpperBodyRegionCounters& counters) noexcept;

// ---------------------------------------------------------------------------
// Grid gate (capture side).

enum class GridGateDecision : std::uint8_t {
  Offer,
  SkipLaneUnavailable,
  SkipRate,
};

struct GridGateEvaluation {
  GridGateDecision decision = GridGateDecision::SkipRate;
  // Grid points this evaluation skips without replay; non-zero only for Offer.
  std::uint64_t missedTicks = 0;
};

// For capture read-completion time t, grid origin t0, and nextDue:
//   1. lane not Available -> SkipLaneUnavailable (nextDue unchanged);
//   2. t < nextDue        -> SkipRate;
//   3. missedTicks = floor((t - nextDue) / P);
//   4. nextDue = t0 + (floor((t - t0) / P) + 1) * P (first grid point
//      strictly after t);
//   5. Offer (at most one offer per evaluation).
// Bounded O(1) work regardless of the number of missed ticks; no catch-up.
// If the next grid point is not representable as std::int64_t, the gate is
// exhausted and every later capture is SkipRate (it precedes that point).
// There is no minimum interval between offers: two offers on opposite sides
// of a grid boundary may be less than P apart (R1 §7.4, R2 §7.6).
class UpperBodyGridGate {
 public:
  UpperBodyGridGate(const UpperBodySchedulePolicy& policy,
                    std::int64_t gridOriginNs) noexcept;

  // laneStatus is the (possibly stale) status mirror read by the capture
  // side; a stale value only decides an offer (R2 §7.1).
  GridGateEvaluation evaluate(LaneStatus laneStatus,
                              std::int64_t captureReadDoneNs) noexcept;

  std::int64_t gridOriginNs() const noexcept { return gridOriginNs_; }
  // std::nullopt once no later grid point is representable.
  std::optional<std::int64_t> nextDueNs() const noexcept;

 private:
  std::int64_t periodNs_;
  std::int64_t gridOriginNs_;
  std::int64_t nextDueNs_;
  bool exhausted_;
};

void recordGridGateEvaluation(const GridGateEvaluation& evaluation,
                              UpperBodyRegionCounters& counters) noexcept;

// Outcome of the (E5-owned) mailbox offer that follows a gate Offer.
enum class MailboxOfferOutcome : std::uint8_t {
  Accepted,                   // placed; nothing displaced
  AcceptedDisplacingPending,  // placed; the older pending frame superseded
  SkippedContention,          // try_lock failed; not placed
  SkippedClosed,              // mailbox closed; not placed (lane unavailable)
};

void recordMailboxOfferOutcome(MailboxOfferOutcome outcome,
                               UpperBodyRegionCounters& counters) noexcept;

// ---------------------------------------------------------------------------
// Worker-side decisions before and after an exchange.

enum class DispatchDecision : std::uint8_t {
  Dispatch,
  UnfinishedAtStop,
  ExpiredBeforeDispatch,
  InconsistentTime,
};

// R2 §7.3/§7.4 order: stop observed -> unfinishedAtStop; otherwise age
// (now - readDone) > E -> expiredBeforeDispatch; otherwise dispatched.
// nowNs < captureReadDoneNs is inconsistent local time: no dispatch and no
// counter (fail closed).
DispatchDecision decideUpperBodyDispatch(const UpperBodySchedulePolicy& policy,
                                         std::int64_t captureReadDoneNs,
                                         std::int64_t nowNs,
                                         bool stopRequested,
                                         UpperBodyRegionCounters& counters) noexcept;

// Reserved by R1 §8.2 (current helpers end the session instead): counter
// only; no record effect.
void recordUpperBodyInferenceFailed(UpperBodyRegionCounters& counters) noexcept;

// ---------------------------------------------------------------------------
// Freshness and usability predicates (pure).

// Fresh (age <= P), Retained (P < age <= E), Stale (age > E).
RegionFreshness classifyUpperBodyFreshness(
    std::uint64_t ageNs, const UpperBodySchedulePolicy& policy) noexcept;

// R1 §8.3, the only path to usable body motion:
//   availability == Available && detection in {Observed, PartialObserved}
//   && part present && freshness in {Fresh, Retained}
//   && recordGeneration == currentGeneration.
bool isUpperBodyPartUsable(RegionAvailability availability,
                           RegionDetection detection,
                           bool partPresent,
                           RegionFreshness freshness,
                           std::uint32_t recordGeneration,
                           std::uint32_t currentGeneration) noexcept;

// ---------------------------------------------------------------------------
// Observation slot: lane status, the single retained record, and acceptance.

enum class LaneTransitionResult : std::uint8_t {
  Applied,
  AlreadyApplied,  // idempotent request; no state or counter change
  Rejected,        // not a transition of the adopted lane machine; no change
};

enum class PublishResult : std::uint8_t {
  Replaced,
  RejectedInvalidContent,    // content invariants fail; no counter
  RejectedInconsistentTime,  // readDone <= completed <= publication fails
  RejectedAfterStop,         // closed (R2 §7.5 step 1)
  RejectedNotAvailable,      // status != Available (step 2); no counter
  RejectedExpired,           // publication age > E (step 3)
  RejectedPreviousGeneration,  // step 4
  RejectedDuplicateOrOlder,    // step 4
};

// One coherent {status, record} snapshot plus its consumption evaluation.
// The record copy keeps its original metadata (never re-stamped); only
// usablePartMask decides whether any part may be used as body motion.
struct UpperBodyConsumption {
  LaneStatus laneStatus = LaneStatus::NotStarted;
  // The lane generation current at this snapshot (#676). 0 is no generation.
  std::uint32_t laneGeneration = 0;
  RegionAvailability availability = RegionAvailability::Unavailable;
  LaneTerminalOutcome terminalOutcome = LaneTerminalOutcome::None;
  RegionDetection detection = RegionDetection::None;
  RegionFreshness freshness = RegionFreshness::NoRecord;
  std::uint64_t ageNs = 0;  // meaningful only for Fresh, Retained, or Stale
  std::uint8_t usablePartMask = 0;
  std::optional<UpperBodyObservation> record;
};

class UpperBodyObservationSlot {
 public:
  // laneGeneration starts at 1 (Phase C original §8.5); 0 fails closed.
  static std::optional<UpperBodyObservationSlot> create(
      const UpperBodySchedulePolicy& policy,
      std::uint32_t laneGeneration) noexcept;

  // Lane machine (Phase C-R2 §8.3). Status and record change together
  // (R2 §7.2).
  //   NotStarted | Recovering -> Starting. From Recovering this admits the
  //   replacement session (#676): it and beginStopping() exclude each other,
  //   so a lane that began stopping first never starts another session.
  LaneTransitionResult markStarting() noexcept;
  //   Starting -> Available (record stays None)
  LaneTransitionResult markAvailable() noexcept;
  //   Available -> Recovering (#676): the session ended but the lane may
  //   continue. Record cleared and the next lane generation begun, so nothing
  //   of the ended generation is current or publishable again. No terminal
  //   outcome, no counter; the capture sequence high-water mark stays.
  //   Rejected from every other status, and once no later generation is
  //   representable (a generation is never reused).
  LaneTransitionResult beginRecovery() noexcept;
  //   Starting | Available | Recovering -> Failed: record cleared, terminal
  //   outcome set (first writer wins, never cleared), sessionFailed counted
  //   once.
  LaneTransitionResult fail(LaneFailureKind kind,
                            UpperBodyRegionCounters& counters) noexcept;
  //   Available | Failed | Recovering -> Stopping: record cleared, closed
  //   set. Repeated requests once stopping/stopped are idempotent. NotStarted
  //   and Starting have no Stopping edge in R2 §8.3 and are rejected (E5
  //   integration item).
  LaneTransitionResult beginStopping() noexcept;
  //   Stopping -> Stopped (ConfirmedRelease) | StopDeferred
  //   (DeferredRegistryTransfer) | StopUnknown (Unknown or any other value).
  LaneTransitionResult finishStopping(LaneStopDisposition disposition) noexcept;

  // Publication at the explicitly supplied publication time, in order:
  //   0. content invariants and readDone <= completed <= publication;
  //   1. closed -> reject (publishRejectedAfterStop);
  //   2. status != Available -> reject;
  //   3. publication age > E -> reject (expiredAtPublication);
  //   4. generation mismatch (rejectedPreviousGeneration), then capture
  //      sequence not strictly greater than the last accepted one
  //      (rejectedDuplicateOrOlder);
  //   5. replace the whole record and record publicationNs as the accepted
  //      publication time; count completed<Detection> and onTime
  //      (age <= P) or lateAccepted (P < age <= E).
  // A rejection never mutates the retained record, the accepted publication
  // time, or the capture sequence high-water mark.
  PublishResult publish(const UpperBodyObservation& observation,
                        std::int64_t publicationNs,
                        UpperBodyRegionCounters& counters) noexcept;

  // Consumption at the explicitly supplied Native Core steady-clock time.
  // A retained record cannot be observed before it was published: when
  // consumedNs < the accepted publication time (which also covers times
  // before capture read completion and before completion), the result is
  // InconsistentTime with no usable parts and no counter change. Otherwise
  // freshness is the age since the original capture read completion. Never
  // mutates the slot; a Stale record counts expiredAtConsumption.
  UpperBodyConsumption consume(std::int64_t consumedNs,
                               UpperBodyRegionCounters& counters) const noexcept;

  const UpperBodySchedulePolicy& policy() const noexcept { return policy_; }
  std::uint32_t laneGeneration() const noexcept { return laneGeneration_; }
  LaneStatus status() const noexcept { return status_; }
  RegionAvailability availability() const noexcept {
    return regionAvailabilityFromLaneStatus(status_);
  }
  LaneTerminalOutcome terminalOutcome() const noexcept {
    return terminalOutcome_;
  }
  bool closed() const noexcept { return closed_; }
  const std::optional<UpperBodyObservation>& record() const noexcept {
    return record_;
  }
  std::optional<std::uint64_t> lastAcceptedCaptureSequence() const noexcept;
  // Actual publication time of the retained record; nullopt without a
  // record. Private diagnostic metadata, never a public timestamp.
  std::optional<std::int64_t> acceptedPublicationNs() const noexcept;

 private:
  UpperBodyObservationSlot(const UpperBodySchedulePolicy& policy,
                           std::uint32_t laneGeneration) noexcept;

  UpperBodySchedulePolicy policy_;
  std::uint32_t laneGeneration_;
  LaneStatus status_ = LaneStatus::NotStarted;
  LaneTerminalOutcome terminalOutcome_ = LaneTerminalOutcome::None;
  bool closed_ = false;
  std::optional<UpperBodyObservation> record_;
  // Meaningful only while record_ holds a value; set only by a successful
  // replacement.
  std::int64_t acceptedPublicationNs_ = 0;
  bool hasAcceptedSequence_ = false;
  std::uint64_t lastAcceptedSequence_ = 0;
};

}  // namespace lvk::tracker
