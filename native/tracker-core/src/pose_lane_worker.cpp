#include "pose_lane_worker.h"

#include <cerrno>
#include <ctime>
#include <limits>
#include <utility>

#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <process.h>  // _beginthreadex: CRT-aware native thread start
#endif

// v0.16.0 Phase E / E5 (dormant, AL-0). See pose_lane_worker.h for the
// contract. Phase C-R2 section 6.4 (native thread, notification vs
// termination), section 7.1-section 7.5 (shared objects, coherence, mailbox,
// worker loop, expiry at publication), section 8.3 (lane machine); Phase D-R2
// section 6.3 (terminal latch).

namespace lvk::tracker {
namespace {

std::int64_t steadyClockNow(void*) noexcept {
  return steadyClockNanoseconds(std::chrono::steady_clock::now());
}

#if defined(_WIN32) || (defined(__linux__) && defined(__GLIBC__))
constexpr bool kNativeTimedJoinAvailable = true;
#else
constexpr bool kNativeTimedJoinAvailable = false;
#endif

}  // namespace

// ---------------------------------------------------------------------------
// Mailbox.

MailboxOfferOutcome UpperBodyFrameMailbox::offer(FrameRef frame) noexcept {
  // `frame` is destroyed (if it still holds the incoming or a displaced
  // frame) only when this function returns, after the lock is released.
  if (!mutex_.try_lock()) {
    return MailboxOfferOutcome::SkippedContention;
  }
  if (closed_) {
    mutex_.unlock();
    return MailboxOfferOutcome::SkippedClosed;
  }
  std::swap(pending_, frame);
  mutex_.unlock();
  cv_.notify_one();
  return frame ? MailboxOfferOutcome::AcceptedDisplacingPending
               : MailboxOfferOutcome::Accepted;
}

FrameRef UpperBodyFrameMailbox::take() {
  std::unique_lock<std::mutex> lock(mutex_);
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  ++waitingTakers_;
#endif
  cv_.wait(lock, [this] { return pending_ != nullptr || closed_; });
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  --waitingTakers_;
#endif
  if (closed_) {
    return nullptr;  // close() already drained the pending frame
  }
  // Take linearization point: moved while the lock is held and !closed_.
  FrameRef taken = std::move(pending_);
  return taken;
}

bool UpperBodyFrameMailbox::close() noexcept {
  FrameRef drained;
  bool closedNow = false;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    closedNow = !closed_;
    closed_ = true;
    drained = std::move(pending_);
  }
  cv_.notify_all();
  return closedNow;  // `drained` is destroyed here, outside the lock
}

#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
std::size_t UpperBodyFrameMailbox::testOnlyWaitingTakers() {
  std::lock_guard<std::mutex> lock(mutex_);
  return waitingTakers_;
}

bool UpperBodyFrameMailbox::testOnlyHasPending() {
  std::lock_guard<std::mutex> lock(mutex_);
  return pending_ != nullptr;
}

bool UpperBodyFrameMailbox::testOnlyClosed() {
  std::lock_guard<std::mutex> lock(mutex_);
  return closed_;
}
#endif

// ---------------------------------------------------------------------------
// Synchronized observation slot.

SynchronizedUpperBodySlot::SynchronizedUpperBodySlot(
    const UpperBodyObservationSlot& slot)
    : slot_(slot),
      statusMirror_(slot.status()),
      terminalMirror_(slot.terminalOutcome()) {}

void SynchronizedUpperBodySlot::storeMirrorsLocked() noexcept {
  statusMirror_.store(slot_.status(), std::memory_order_release);
  terminalMirror_.store(slot_.terminalOutcome(), std::memory_order_release);
}

LaneTransitionResult SynchronizedUpperBodySlot::markStarting() noexcept {
  std::lock_guard<std::mutex> lock(mutex_);
  const LaneTransitionResult result = slot_.markStarting();
  storeMirrorsLocked();
  return result;
}

LaneTransitionResult SynchronizedUpperBodySlot::markAvailable() noexcept {
  std::lock_guard<std::mutex> lock(mutex_);
  const LaneTransitionResult result = slot_.markAvailable();
  storeMirrorsLocked();
  return result;
}

LaneTransitionResult SynchronizedUpperBodySlot::fail(
    LaneFailureKind kind, UpperBodyRegionCounters& counters) noexcept {
  std::lock_guard<std::mutex> lock(mutex_);
  const LaneTransitionResult result = slot_.fail(kind, counters);
  storeMirrorsLocked();
  return result;
}

LaneTransitionResult SynchronizedUpperBodySlot::beginStopping() noexcept {
  std::lock_guard<std::mutex> lock(mutex_);
  const LaneTransitionResult result = slot_.beginStopping();
  storeMirrorsLocked();
  return result;
}

LaneTransitionResult SynchronizedUpperBodySlot::finishStopping(
    LaneStopDisposition disposition) noexcept {
  std::lock_guard<std::mutex> lock(mutex_);
  const LaneTransitionResult result = slot_.finishStopping(disposition);
  storeMirrorsLocked();
  return result;
}

PublishResult SynchronizedUpperBodySlot::publish(
    const UpperBodyObservation& observation, PoseLaneClock clock,
    void* clockContext, UpperBodyRegionCounters& counters) noexcept {
  std::lock_guard<std::mutex> lock(mutex_);
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  if (hook_) hook_(PoseLaneTestPoint::PublishLocked, PoseLaneTestContext{});
#endif
  // Phase C-R2 section 7.5: the publication time is sampled inside the critical
  // section, so closure, status, and expiry are judged at the actual
  // publication, never at exchange completion.
  const std::int64_t publicationNs = clock(clockContext);
  return slot_.publish(observation, publicationNs, counters);
}

std::optional<UpperBodyConsumption> SynchronizedUpperBodySlot::trySnapshot(
    PoseLaneClock clock, void* clockContext,
    UpperBodyRegionCounters& counters) noexcept {
  if (!mutex_.try_lock()) {
    return std::nullopt;
  }
  const std::int64_t consumedNs = clock(clockContext);
  UpperBodyConsumption consumption = slot_.consume(consumedNs, counters);
  mutex_.unlock();
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  if (hook_) hook_(PoseLaneTestPoint::SnapshotReleased, PoseLaneTestContext{});
#endif
  return consumption;
}

LaneStopDisposition laneStopDispositionFromCleanup(
    HelperChildCleanupDisposition disposition) noexcept {
  switch (disposition) {
    case HelperChildCleanupDisposition::ConfirmedRelease:
      return LaneStopDisposition::ConfirmedRelease;
    case HelperChildCleanupDisposition::DeferredRegistryTransfer:
      return LaneStopDisposition::DeferredRegistryTransfer;
    case HelperChildCleanupDisposition::Unknown:
    case HelperChildCleanupDisposition::NotApplicable:
      return LaneStopDisposition::Unknown;
  }
  return LaneStopDisposition::Unknown;
}

// ---------------------------------------------------------------------------
// Worker.

PoseLaneWorker::CreateResult PoseLaneWorker::create(
    const ContainmentDecision& decision,
    const HelperSessionConfig& poseRouteConfig,
    const UpperBodySchedulePolicy& policy) {
  CreateResult result;
  if (!kNativeTimedJoinAvailable) {
    result.refusal = PoseLaneWorkerRefusal::PlatformUnsupported;
    return result;
  }
  if (decision.kind() != ContainmentDecisionKind::Contained) {
    result.refusal = PoseLaneWorkerRefusal::DecisionNotContained;
    return result;
  }
  if (poseRouteConfig.resultKind != HelperResultKind::Pose ||
      poseRouteConfig.transportLane != CleanupLane::UpperBody) {
    result.refusal = PoseLaneWorkerRefusal::NotPoseRoute;
    return result;
  }
  std::optional<HelperSessionConfig> authorized =
      decision.authorizeLaunch(poseRouteConfig);
  if (!authorized) {
    result.refusal = PoseLaneWorkerRefusal::LaunchNotAuthorized;
    return result;
  }
  const std::optional<HelperLaunchContainment> decided =
      decision.launchContainment();
  if (!decided || *decided == HelperLaunchContainment::None ||
      authorized->launchContainment != *decided ||
      authorized->resultKind != HelperResultKind::Pose ||
      authorized->transportLane != CleanupLane::UpperBody) {
    result.refusal = PoseLaneWorkerRefusal::ContainmentMismatch;
    return result;
  }
  const std::optional<UpperBodyObservationSlot> slot =
      UpperBodyObservationSlot::create(policy, kLaneGeneration);
  if (!slot) {
    result.refusal = PoseLaneWorkerRefusal::NotPoseRoute;
    return result;
  }
  result.worker.reset(
      new PoseLaneWorker(std::move(*authorized), policy, *slot));
  return result;
}

PoseLaneWorker::PoseLaneWorker(HelperSessionConfig authorizedConfig,
                               const UpperBodySchedulePolicy& policy,
                               const UpperBodyObservationSlot& slot)
    : authorizedConfig_(std::move(authorizedConfig)),
      policy_(policy),
      clock_(&steadyClockNow),
      slot_(slot) {}

PoseLaneWorker::~PoseLaneWorker() {
  // Never detach and never destroy state the thread may still use. The
  // coordinator normally reaches this only after timedJoin() == Joined.
  requestStop();
  if (started_ && !joined_) {
#ifdef _WIN32
    const HANDLE handle = static_cast<HANDLE>(threadHandle_);
    WaitForSingleObject(handle, INFINITE);
    CloseHandle(handle);
    threadHandle_ = nullptr;
#else
    pthread_join(thread_, nullptr);
#endif
    joined_ = true;
  }
}

bool PoseLaneWorker::start() noexcept {
  if (started_ || stopRequested_.load(std::memory_order_acquire)) {
    return false;
  }
#ifdef _WIN32
  const std::uintptr_t handle =
      _beginthreadex(nullptr, 0, &PoseLaneWorker::threadEntry, this, 0,
                     nullptr);
  if (handle == 0) {
    return false;
  }
  threadHandle_ = reinterpret_cast<void*>(handle);
#else
  if (pthread_create(&thread_, nullptr, &PoseLaneWorker::threadEntry, this) !=
      0) {
    return false;
  }
#endif
  started_ = true;
  return true;
}

#ifdef _WIN32
unsigned __stdcall PoseLaneWorker::threadEntry(void* self) {
  static_cast<PoseLaneWorker*>(self)->run();
  return 0;
}
#else
void* PoseLaneWorker::threadEntry(void* self) {
  static_cast<PoseLaneWorker*>(self)->run();
  return nullptr;
}
#endif

void PoseLaneWorker::run() noexcept {
  slot_.markStarting();
  std::unique_ptr<HelperProcessSession> session;
  try {
    // Constructed, launched, exchanged with, cleaned up, and destroyed on
    // this thread only (lane-owning-thread launch).
    session.reset(
        new HelperProcessSession(authorizedConfig_, kLaneGeneration));
    runSession(*session);
  } catch (...) {
    // Any unexpected failure ends the lane as an ordinary failure; the
    // in-flight frame was released by unwinding.
    slot_.fail(LaneFailureKind::OrdinaryFailure, workerCounters_);
  }

  slot_.beginStopping();  // status Stopping, record cleared, slot closed
  HelperChildCleanupDisposition disposition =
      HelperChildCleanupDisposition::NotApplicable;
  if (session) {
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    {
      PoseLaneTestContext context;
      context.session = session.get();
      hit(PoseLaneTestPoint::BeforeCleanup, context);
    }
#endif
    disposition = session->resolveChildCleanup();  // existing, noexcept
  }
  slot_.finishStopping(laneStopDispositionFromCleanup(disposition));
  session.reset();  // destruction stays on the owning thread (inert cleanup)
  signalCompletion();
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  hit(PoseLaneTestPoint::AfterCompletion, PoseLaneTestContext{});
#endif
}

void PoseLaneWorker::runSession(HelperProcessSession& session) {
  if (!session.start()) {
    slot_.fail(LaneFailureKind::OrdinaryFailure, workerCounters_);
    return;
  }
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  {
    PoseLaneTestContext context;
    context.session = &session;
    hit(PoseLaneTestPoint::AfterSessionStart, context);
  }
#endif
  slot_.markAvailable();

  for (;;) {
    FrameRef inflight = mailbox_.take();
    if (!inflight) {
      return;  // closed
    }
    // Copy identity and timing before the frame can be released.
    const std::uint64_t captureSequence = inflight->captureSeq();
    const std::int64_t captureReadDoneNs = inflight->captureReadDoneNs();
    const long long legacyTimestampMs = inflight->legacyTimestampMs();
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    {
      PoseLaneTestContext context;
      context.captureSequence = captureSequence;
      hit(PoseLaneTestPoint::AfterTake, context);
    }
#endif
    // Dispatch linearization (Phase C-R2 section 7.3): stopRequested is
    // observed (acquire) immediately before the exchange; a frame is dispatched
    // only if it was false.
    const DispatchDecision decision = decideUpperBodyDispatch(
        policy_, captureReadDoneNs, now(),
        stopRequested_.load(std::memory_order_acquire), workerCounters_);
    if (decision == DispatchDecision::UnfinishedAtStop) {
      inflight.reset();
      return;
    }
    if (decision != DispatchDecision::Dispatch) {
      inflight.reset();  // expired before dispatch, or inconsistent time
      continue;
    }

    FramePixelView view;
    view.data = inflight->pixels();
    view.width = inflight->width();
    view.height = inflight->height();
    const HelperPoseTrackOutcome outcome =
        session.trackPoseWithFrame(legacyTimestampMs, view);
    const std::int64_t completedNs = now();
    view = FramePixelView{};  // never outlives the FrameRef
    inflight.reset();         // released before publication
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    {
      PoseLaneTestContext context;
      context.session = &session;
      context.outcome = &outcome;
      context.captureSequence = captureSequence;
      hit(PoseLaneTestPoint::AfterExchange, context);
    }
#endif
    if (!outcome.ok) {
      slot_.fail(LaneFailureKind::OrdinaryFailure, workerCounters_);
      return;
    }

    UpperBodyObservation observation;
    observation.laneGeneration = kLaneGeneration;
    observation.captureSequence = captureSequence;
    observation.captureReadDoneNs = captureReadDoneNs;
    observation.completedNs = completedNs;
    observation.detection = outcome.result.detection;
    observation.parts = outcome.result.parts;
    slot_.publish(observation, clock_, clockContext_, workerCounters_);
  }
}

void PoseLaneWorker::signalCompletion() noexcept {
  {
    std::lock_guard<std::mutex> lock(completionMutex_);
    done_ = true;
  }
  completionCv_.notify_all();
}

PoseLaneWorker::CaptureOffer PoseLaneWorker::offerCapturedFrame(
    FrameRef frame) noexcept {
  CaptureOffer offer;
  if (!frame) {
    return offer;
  }
  const std::int64_t captureReadDoneNs = frame->captureReadDoneNs();
  if (!gate_) {
    gate_.emplace(policy_, captureReadDoneNs);  // E5-chosen grid origin
  }
  offer.gate = gate_->evaluate(slot_.statusMirror(), captureReadDoneNs);
  recordGridGateEvaluation(offer.gate, captureCounters_);
  if (offer.gate.decision == GridGateDecision::Offer) {
    const MailboxOfferOutcome outcome = mailbox_.offer(std::move(frame));
    recordMailboxOfferOutcome(outcome, captureCounters_);
    offer.mailbox = outcome;
  }
  return offer;
}

std::optional<UpperBodyConsumption> PoseLaneWorker::trySnapshot() noexcept {
  std::optional<UpperBodyConsumption> snapshot =
      slot_.trySnapshot(clock_, clockContext_, captureCounters_);
  if (!snapshot && snapshotContention_ < kRegionCounterSaturationCap) {
    ++snapshotContention_;
  }
  return snapshot;
}

void PoseLaneWorker::requestStop() noexcept {
  stopRequested_.store(true, std::memory_order_release);
  mailbox_.close();
  slot_.beginStopping();
}

bool PoseLaneWorker::waitForCompletion(
    std::chrono::steady_clock::time_point deadline) {
  std::unique_lock<std::mutex> lock(completionMutex_);
  return completionCv_.wait_until(lock, deadline, [this] { return done_; });
}

bool PoseLaneWorker::completionSignaled() {
  std::lock_guard<std::mutex> lock(completionMutex_);
  return done_;
}

PoseLaneJoinResult PoseLaneWorker::timedJoin(
    std::chrono::milliseconds remaining) noexcept {
  if (!started_) {
    return PoseLaneJoinResult::NotStarted;
  }
  if (joined_) {
    return PoseLaneJoinResult::Joined;
  }
  const long long requested = remaining.count() < 0 ? 0 : remaining.count();
#ifdef _WIN32
  // Strictly below INFINITE, so the wait is always bounded.
  const DWORD waitMs =
      requested >= static_cast<long long>(INFINITE - 1)
          ? static_cast<DWORD>(INFINITE - 1)
          : static_cast<DWORD>(requested);
  const HANDLE handle = static_cast<HANDLE>(threadHandle_);
  const DWORD waited = WaitForSingleObject(handle, waitMs);
  if (waited == WAIT_TIMEOUT) {
    return PoseLaneJoinResult::TimedOut;
  }
  if (waited != WAIT_OBJECT_0) {
    return PoseLaneJoinResult::JoinError;
  }
  CloseHandle(handle);
  threadHandle_ = nullptr;
  joined_ = true;
  return PoseLaneJoinResult::Joined;
#elif defined(__linux__) && defined(__GLIBC__)
  // pthread_timedjoin_np takes an absolute CLOCK_REALTIME deadline (GNU
  // extension; Phase C-R2 R2-R8).
  timespec deadline{};
  if (clock_gettime(CLOCK_REALTIME, &deadline) != 0) {
    return PoseLaneJoinResult::JoinError;
  }
  const long long capped =
      requested > 24LL * 3600LL * 1000LL ? 24LL * 3600LL * 1000LL : requested;
  deadline.tv_sec += static_cast<time_t>(capped / 1000);
  deadline.tv_nsec += static_cast<long>((capped % 1000) * 1000000L);
  if (deadline.tv_nsec >= 1000000000L) {
    deadline.tv_sec += 1;
    deadline.tv_nsec -= 1000000000L;
  }
  const int joinedStatus = pthread_timedjoin_np(thread_, nullptr, &deadline);
  if (joinedStatus == ETIMEDOUT) {
    return PoseLaneJoinResult::TimedOut;
  }
  if (joinedStatus != 0) {
    return PoseLaneJoinResult::JoinError;
  }
  joined_ = true;
  return PoseLaneJoinResult::Joined;
#else
  (void)requested;
  return PoseLaneJoinResult::JoinError;  // unreachable: create() refuses
#endif
}

std::optional<UpperBodyRegionCounters> PoseLaneWorker::workerCountersAfterJoin()
    const noexcept {
  if (!joined_) {
    return std::nullopt;
  }
  return workerCounters_;
}

#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
bool PoseLaneWorker::testOnlyInstallHook(PoseLaneTestHook hook) {
  if (started_) {
    return false;
  }
  hook_ = hook;
  slot_.testOnlySetHook(std::move(hook));
  return true;
}

bool PoseLaneWorker::testOnlyInstallClock(PoseLaneClock clock, void* context) {
  if (started_ || clock == nullptr) {
    return false;
  }
  clock_ = clock;
  clockContext_ = context;
  return true;
}

bool PoseLaneWorker::testOnlyPresetCounters(
    const UpperBodyRegionCounters& capture,
    const UpperBodyRegionCounters& worker) {
  if (started_) {
    return false;
  }
  captureCounters_ = capture;
  workerCounters_ = worker;
  return true;
}
#endif

}  // namespace lvk::tracker
