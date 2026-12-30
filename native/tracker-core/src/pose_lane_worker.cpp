#include "pose_lane_worker.h"

#include <array>
#include <cerrno>
#include <ctime>
#include <limits>
#include <utility>

#include "containment_integrity.h"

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
  if (frame && frame->captureReadDoneNs() < acceptFromNs_) {
    mutex_.unlock();  // suspended, or captured before the current session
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

void UpperBodyFrameMailbox::suspend() noexcept {
  FrameRef drained;  // destroyed after the lock is released
  std::lock_guard<std::mutex> lock(mutex_);
  acceptFromNs_ = kSuspended;
  drained = std::move(pending_);
}

void UpperBodyFrameMailbox::resume(std::int64_t acceptFromNs) noexcept {
  std::lock_guard<std::mutex> lock(mutex_);
  if (acceptFromNs_ == kSuspended) {
    acceptFromNs_ = acceptFromNs;
  }
}

bool UpperBodyFrameMailbox::waitUntil(std::int64_t dueNs, PoseLaneClock clock,
                                      void* clockContext) {
  std::unique_lock<std::mutex> lock(mutex_);
  while (!closed_) {
    const std::int64_t nowNs = clock(clockContext);
    if (nowNs >= dueNs) {
      return true;
    }
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    ++dueWaits_;
#endif
    cv_.wait_for(lock, std::chrono::nanoseconds(dueNs - nowNs));
  }
  return false;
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

std::size_t UpperBodyFrameMailbox::testOnlyDueWaits() {
  std::lock_guard<std::mutex> lock(mutex_);
  return dueWaits_;
}

void UpperBodyFrameMailbox::testOnlyWake() {
  { std::lock_guard<std::mutex> lock(mutex_); }
  cv_.notify_all();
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

std::optional<std::uint32_t>
SynchronizedUpperBodySlot::beginRecovery() noexcept {
  std::lock_guard<std::mutex> lock(mutex_);
  const LaneTransitionResult result = slot_.beginRecovery();
  storeMirrorsLocked();
  if (result != LaneTransitionResult::Applied) {
    return std::nullopt;
  }
  return slot_.laneGeneration();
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

PoseFailureReason poseFailureReasonFromSession(
    HelperDiagnosticCategory category, bool stderrLimitExceeded) noexcept {
  switch (category) {
    case HelperDiagnosticCategory::LaunchFailure:
      return PoseFailureReason::LaunchFailure;
    case HelperDiagnosticCategory::ReadyTimeout:
      return PoseFailureReason::ReadyTimeout;
    case HelperDiagnosticCategory::MalformedMessage:
      return stderrLimitExceeded ? PoseFailureReason::StderrLimit
                                 : PoseFailureReason::MalformedMessage;
    case HelperDiagnosticCategory::ResultTimeout:
      return PoseFailureReason::ResultTimeout;
    case HelperDiagnosticCategory::ChildExit:
      return PoseFailureReason::ChildExit;
    case HelperDiagnosticCategory::FrameWriteTimeout:
      return PoseFailureReason::FrameWriteTimeout;
    case HelperDiagnosticCategory::FrameAckMismatch:
      return PoseFailureReason::FrameAckMismatch;
    case HelperDiagnosticCategory::None:
    case HelperDiagnosticCategory::ShutdownTimeout:
      return PoseFailureReason::Unknown;
  }
  return PoseFailureReason::Unknown;
}

bool isRecoverablePoseFailure(HelperDiagnosticCategory category,
                              bool stderrLimitExceeded,
                              HelperLaunchIntegrity integrity,
                              bool exchangeCompletedBefore) noexcept {
  return category == HelperDiagnosticCategory::ResultTimeout &&
         !stderrLimitExceeded && integrity == HelperLaunchIntegrity::Verified &&
         exchangeCompletedBefore;
}

// ---------------------------------------------------------------------------
// Worker.
//
// E5-R1 (Phase C-R2 section 6.4): everything the worker thread can reach is
// in State. PoseLaneWorker destroys its State only after confirmed native
// termination (or when no thread was ever created); otherwise the State and
// the native thread stay owned by the process.

struct PoseLaneWorker::State {
  State(HelperSessionConfig authorizedConfig,
        const UpperBodySchedulePolicy& policy,
        const UpperBodyObservationSlot& slot)
      : authorizedConfig_(std::move(authorizedConfig)),
        policy_(policy),
        clock_(&steadyClockNow),
        slot_(slot) {}
  ~State();
  State(const State&) = delete;
  State& operator=(const State&) = delete;

  void run() noexcept;
  void runSession(HelperProcessSession& session);
  // Worker (#676): the two halves of a recovery. beginRecovery() consumes an
  // attempt and ends the failed session's generation; false leaves the
  // failure terminal. admitReplacement() confirms the child's release, waits
  // out the delay, and admits the next session; false ends the lane.
  bool beginRecovery(const HelperProcessSession& session) noexcept;
  bool admitReplacement(HelperProcessSession& session);
  void signalCompletion() noexcept;
  // Worker (#673): copies the worker's diagnostics out without ever waiting,
  // and latches the first failure reason. Always before the matching
  // slot_.fail().
  void publishDiagnostics() noexcept;
  void publishFailureReason(PoseFailureReason reason) noexcept;
  std::int64_t now() noexcept { return clock_(clockContext_); }
  // Coordinator: one native termination confirmation with a deadline.
  PoseLaneJoinResult join(std::chrono::milliseconds remaining) noexcept;

  const HelperSessionConfig authorizedConfig_;
  const UpperBodySchedulePolicy policy_;
  PoseLaneClock clock_;
  void* clockContext_ = nullptr;

  UpperBodyFrameMailbox mailbox_;
  SynchronizedUpperBodySlot slot_;
  std::atomic<bool> stopRequested_{false};

  // Worker-thread state.
  UpperBodyRegionCounters workerCounters_;
  PoseWorkerDiagnostics workerDiagnostics_;  // counters filled on publication
  std::uint32_t laneGeneration_ = kFirstLaneGeneration;  // as the slot's
  bool exchangeCompleted_ = false;  // a valid exchange, in any session
  PoseRecoveryBudget recoveryBudget_;
  std::int64_t recoveryDelayNs_ = 0;  // of the attempt just consumed

  // Published diagnostics (#673): the worker owns one of three copies, the
  // capture thread another, and each swaps its own for the third with a single
  // atomic exchange. Neither side ever waits for the other, no copy is written
  // while it is read, and the newest publication is never lost.
  static constexpr unsigned kDiagnosticsUnread = 4;  // flag beside the index
  static_assert(std::atomic<unsigned>::is_always_lock_free,
                "publishing diagnostics must never wait");
  std::array<PoseWorkerDiagnostics, 3> diagnosticsCopies_;
  unsigned diagnosticsWorkerCopy_ = 0;            // worker thread
  std::atomic<unsigned> diagnosticsSharedCopy_{1};
  unsigned diagnosticsCaptureCopy_ = 2;           // capture thread

  // Completion notification (worker sets, coordinator waits).
  std::mutex completionMutex_;
  std::condition_variable completionCv_;
  bool done_ = false;

  // Native thread (coordinator-owned).
  bool started_ = false;
  bool joined_ = false;
#ifdef _WIN32
  void* threadHandle_ = nullptr;
#else
  pthread_t thread_{};
#endif

  // Process ownership of an unconfirmed worker (never destroyed).
  State* retainedNext_ = nullptr;

#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  PoseLaneTestHook hook_;
  JoinFault nextJoinFault_ = JoinFault::None;
  void hit(PoseLaneTestPoint point, const PoseLaneTestContext& context) {
    if (hook_) hook_(point, context);
  }
#endif
};

namespace {

// Process-lifetime owner of State objects whose thread termination was never
// confirmed. Intrusive (no allocation), lock-free push; never destroyed, so
// static teardown never touches state a live thread may still use.
std::atomic<void*>& retainedHead() noexcept {
  static std::atomic<void*> head{nullptr};
  return head;
}
std::atomic<std::size_t>& retainedCount() noexcept {
  static std::atomic<std::size_t> count{0};
  return count;
}
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
std::atomic<std::size_t>& statesDestroyed() noexcept {
  static std::atomic<std::size_t> count{0};
  return count;
}
#endif

}  // namespace

PoseLaneWorker::State::~State() {
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  statesDestroyed().fetch_add(1);
#endif
}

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
      UpperBodyObservationSlot::create(policy, kFirstLaneGeneration);
  if (!slot) {
    result.refusal = PoseLaneWorkerRefusal::NotPoseRoute;
    return result;
  }
  std::unique_ptr<State> state(new State(std::move(*authorized), policy, *slot));
  result.worker.reset(new PoseLaneWorker(state.get()));
  state.release();  // owned by the worker from here on
  return result;
}

PoseLaneWorker::~PoseLaneWorker() {
  State* const state = state_;
  if (state->started_ && !state->joined_) {
    // Never wait without a deadline and never detach (Phase C-R2 section
    // 6.4). Request stop (bounded critical sections only), then make one
    // zero-deadline termination probe.
    requestStop();
    if (state->join(std::chrono::milliseconds(0)) !=
        PoseLaneJoinResult::Joined) {
      // Unconfirmed: the thread and everything it can reach stay owned by
      // the process. Nothing is destroyed, detached, or closed.
      retainUnconfirmed(state);
      return;
    }
  }
  delete state;  // never started, or termination confirmed
}

void PoseLaneWorker::retainUnconfirmed(State* state) noexcept {
  std::atomic<void*>& head = retainedHead();
  void* expected = head.load(std::memory_order_relaxed);
  do {
    state->retainedNext_ = static_cast<State*>(expected);
  } while (!head.compare_exchange_weak(expected, state,
                                       std::memory_order_acq_rel,
                                       std::memory_order_relaxed));
  retainedCount().fetch_add(1);
}

bool PoseLaneWorker::start() noexcept {
  State& s = *state_;
  if (s.started_ || s.stopRequested_.load(std::memory_order_acquire)) {
    return false;
  }
#ifdef _WIN32
  const std::uintptr_t handle =
      _beginthreadex(nullptr, 0, &PoseLaneWorker::threadEntry, state_, 0,
                     nullptr);
  if (handle == 0) {
    return false;
  }
  s.threadHandle_ = reinterpret_cast<void*>(handle);
#else
  if (pthread_create(&s.thread_, nullptr, &PoseLaneWorker::threadEntry,
                     state_) != 0) {
    return false;
  }
#endif
  s.started_ = true;
  return true;
}

#ifdef _WIN32
unsigned __stdcall PoseLaneWorker::threadEntry(void* state) {
  static_cast<State*>(state)->run();
  return 0;
}
#else
void* PoseLaneWorker::threadEntry(void* state) {
  static_cast<State*>(state)->run();
  return nullptr;
}
#endif

void PoseLaneWorker::State::run() noexcept {
  slot_.markStarting();
  std::unique_ptr<HelperProcessSession> session;
  try {
    // Constructed, launched, exchanged with, cleaned up, and destroyed on
    // this thread only (lane-owning-thread launch). #676: a replacement is a
    // new session from the same authorized configuration; the one it replaces
    // has already released its child and is inert.
    do {
      session.reset(
          new HelperProcessSession(authorizedConfig_, laneGeneration_));
      runSession(*session);
    } while (admitReplacement(*session));
  } catch (...) {
    // An unexpected failure ends the lane; the in-flight frame was released
    // by unwinding. E6-D-R2: an exception out of start() still leaves the
    // session's exact classification of its launch (the start() scope guard
    // classified a still-unclassified contained launch, resolving its release
    // and storing P before the exception left start()), so a compromise is
    // ContainmentIntegrityFailure exactly as on the non-exceptional path;
    // everything else (no session, a contained-and-verified, released, or
    // uncontained launch) stays an ordinary failure.
    publishFailureReason(PoseFailureReason::Unknown);  // no category names it
    slot_.fail(session && isContainmentCompromise(session->launchIntegrity())
                   ? LaneFailureKind::ContainmentIntegrityFailure
                   : LaneFailureKind::OrdinaryFailure,
               workerCounters_);
  }

  // E5-N01: however the loop ended (stop, failure, or exception), nothing
  // will take from the mailbox again. Closing it (idempotent; drains outside
  // the lock) releases a frame accepted before the lane left Available and
  // makes every later offer SkippedClosed.
  mailbox_.close();  // E5-N01 worker finish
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

void PoseLaneWorker::State::runSession(HelperProcessSession& session) {
  if (!session.start()) {
    // E6-D (Phase D-R2 section 4.3, 6.3): the session's own classification of
    // this exact launch decides the lane-local kind. For a compromise, start()
    // already stored the process integrity latch before returning, so P
    // precedes this lane marking; the lane latch never substitutes for P.
    publishFailureReason(poseFailureReasonFromSession(
        session.lastDiagnostic(), session.stderrLimitExceeded()));
    slot_.fail(isContainmentCompromise(session.launchIntegrity())
                   ? LaneFailureKind::ContainmentIntegrityFailure
                   : LaneFailureKind::OrdinaryFailure,
               workerCounters_);
    return;
  }
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  {
    PoseLaneTestContext context;
    context.session = &session;
    hit(PoseLaneTestPoint::AfterSessionStart, context);
  }
#endif
  mailbox_.resume(now());  // a replacement takes no earlier frame
  slot_.markAvailable();

  // Completion time of the latest accepted observation (diagnostic only).
  std::optional<std::int64_t> lastAcceptedNs;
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
    const std::int64_t dispatchNs = now();
    const DispatchDecision decision = decideUpperBodyDispatch(
        policy_, captureReadDoneNs, dispatchNs,
        stopRequested_.load(std::memory_order_acquire), workerCounters_);
    if (decision == DispatchDecision::UnfinishedAtStop) {
      inflight.reset();
      return;
    }
    // Every judged frame, dispatched or already expired: the delay that
    // expired a frame is evidence too.
    workerDiagnostics_.captureToDispatch.recordBetweenNs(captureReadDoneNs,
                                                         dispatchNs);
    publishDiagnostics();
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
      if (beginRecovery(session)) {
        return;
      }
      publishFailureReason(poseFailureReasonFromSession(
          session.lastDiagnostic(), session.stderrLimitExceeded()));
      slot_.fail(LaneFailureKind::OrdinaryFailure, workerCounters_);
      return;
    }
    exchangeCompleted_ = true;
    PoseRecoveryDiagnostics& recovery = workerDiagnostics_.recovery;
    if (recovery.state == PoseRecoveryState::Starting) {
      recovery.state = PoseRecoveryState::Recovered;
      ++recovery.recovered;
    }
    if (recoveryBudget_.recordExchange(completedNs)) {
      recovery.state = PoseRecoveryState::Idle;
      recovery.attempt = 0;
      ++recovery.resets;
    }

    UpperBodyObservation observation;
    observation.laneGeneration = laneGeneration_;
    observation.captureSequence = captureSequence;
    observation.captureReadDoneNs = captureReadDoneNs;
    observation.completedNs = completedNs;
    observation.detection = outcome.result.detection;
    observation.parts = outcome.result.parts;
    const PublishResult published =
        slot_.publish(observation, clock_, clockContext_, workerCounters_);

    if (workerDiagnostics_.completed < kPoseDiagnosticsCap) {
      ++workerDiagnostics_.completed;
    }
    workerDiagnostics_.exchange.recordBetweenNs(dispatchNs, completedNs);
    workerDiagnostics_.captureToResult.recordBetweenNs(captureReadDoneNs,
                                                       completedNs);
    workerDiagnostics_.resultWait.recordMs(
        static_cast<double>(session.timingSnapshot().lastWaitMs));
    if (outcome.result.inferenceMs) {  // absent is never recorded as 0
      workerDiagnostics_.inference.recordMs(*outcome.result.inferenceMs);
    }
    if (published == PublishResult::Replaced) {
      if (lastAcceptedNs) {
        workerDiagnostics_.observationInterval.recordBetweenNs(*lastAcceptedNs,
                                                               completedNs);
      }
      lastAcceptedNs = completedNs;
    }
    publishDiagnostics();
  }
}

bool PoseLaneWorker::State::beginRecovery(
    const HelperProcessSession& session) noexcept {
  if (!isRecoverablePoseFailure(
          session.lastDiagnostic(), session.stderrLimitExceeded(),
          session.launchIntegrity(), exchangeCompleted_) ||
      loadProcessIntegrity() != ProcessIntegrity::Intact) {
    return false;
  }
  PoseRecoveryDiagnostics& recovery = workerDiagnostics_.recovery;
  ++recovery.timeouts;
  if (recoveryBudget_.exhausted()) {
    recovery.state = PoseRecoveryState::Exhausted;
    return false;
  }
  // The record is cleared and the generation ends before anything else, and
  // the public region is unavailable from here. Refused once a stop has
  // closed the slot.
  const std::optional<std::uint32_t> next = slot_.beginRecovery();
  if (!next) {
    return false;
  }
  laneGeneration_ = *next;
  mailbox_.suspend();
  recoveryDelayNs_ = recoveryBudget_.consumeAttempt().value_or(0);
  recovery.state = PoseRecoveryState::Backoff;
  recovery.attempt = recoveryBudget_.attemptsUsed();
  recovery.failure = PoseFailureReason::ResultTimeout;
  publishDiagnostics();
  return true;
}

bool PoseLaneWorker::State::admitReplacement(HelperProcessSession& session) {
  if (slot_.statusMirror() != LaneStatus::Recovering) {
    return false;  // stopping, or failed
  }
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  PoseLaneTestContext context;
  context.session = &session;
  hit(PoseLaneTestPoint::BeforeCleanup, context);
#endif
  // Only a confirmed release: a child handed to the registry may still run.
  const bool released = session.resolveChildCleanup() ==
                        HelperChildCleanupDisposition::ConfirmedRelease;
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  if (released) hit(PoseLaneTestPoint::BeforeBackoff, context);
#endif
  if (released &&
      !mailbox_.waitUntil(now() + recoveryDelayNs_, clock_, clockContext_)) {
    return false;  // a stop closed the mailbox
  }
  if (!released || loadProcessIntegrity() != ProcessIntegrity::Intact) {
    publishFailureReason(PoseFailureReason::ResultTimeout);
    slot_.fail(LaneFailureKind::OrdinaryFailure, workerCounters_);
    return false;
  }
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  hit(PoseLaneTestPoint::BeforeAdmission, context);
#endif
  // Admission (linearization against requestStop()): exactly one of this
  // transition and a stop's Recovering -> Stopping happens.
  if (slot_.markStarting() != LaneTransitionResult::Applied) {
    return false;
  }
  PoseRecoveryDiagnostics& recovery = workerDiagnostics_.recovery;
  recovery.state = PoseRecoveryState::Starting;
  ++recovery.launched;
  publishDiagnostics();
  return true;
}

void PoseLaneWorker::State::publishDiagnostics() noexcept {
  workerDiagnostics_.counters = workerCounters_;
  diagnosticsCopies_[diagnosticsWorkerCopy_] = workerDiagnostics_;
  diagnosticsWorkerCopy_ =
      diagnosticsSharedCopy_.exchange(
          diagnosticsWorkerCopy_ | kDiagnosticsUnread,
          std::memory_order_acq_rel) &
      ~kDiagnosticsUnread;
}

void PoseLaneWorker::State::publishFailureReason(
    PoseFailureReason reason) noexcept {
  if (workerDiagnostics_.failureReason == PoseFailureReason::None) {
    workerDiagnostics_.failureReason = reason;
  }
  PoseRecoveryDiagnostics& recovery = workerDiagnostics_.recovery;
  recovery.failure = reason;
  if (recovery.state != PoseRecoveryState::Exhausted) {
    recovery.state = PoseRecoveryState::Unrecoverable;
  }
  publishDiagnostics();
}

void PoseLaneWorker::State::signalCompletion() noexcept {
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
    gate_.emplace(state_->policy_, captureReadDoneNs);  // E5 grid origin
  }
  offer.gate = gate_->evaluate(state_->slot_.statusMirror(), captureReadDoneNs);
  recordGridGateEvaluation(offer.gate, captureCounters_);
  if (offer.gate.decision == GridGateDecision::Offer) {
    const MailboxOfferOutcome outcome = state_->mailbox_.offer(std::move(frame));
    recordMailboxOfferOutcome(outcome, captureCounters_);
    offer.mailbox = outcome;
  }
  return offer;
}

std::optional<UpperBodyConsumption> PoseLaneWorker::trySnapshot() noexcept {
  std::optional<UpperBodyConsumption> snapshot = state_->slot_.trySnapshot(
      state_->clock_, state_->clockContext_, captureCounters_);
  if (!snapshot && snapshotContention_ < kRegionCounterSaturationCap) {
    ++snapshotContention_;
  }
  return snapshot;
}

PoseWorkerDiagnostics PoseLaneWorker::latestDiagnostics() noexcept {
  State& s = *state_;
  if ((s.diagnosticsSharedCopy_.load(std::memory_order_relaxed) &
       State::kDiagnosticsUnread) != 0) {
    s.diagnosticsCaptureCopy_ =
        s.diagnosticsSharedCopy_.exchange(s.diagnosticsCaptureCopy_,
                                          std::memory_order_acq_rel) &
        ~State::kDiagnosticsUnread;
  }
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  s.hit(PoseLaneTestPoint::DiagnosticsTaken, PoseLaneTestContext{});
#endif
  return s.diagnosticsCopies_[s.diagnosticsCaptureCopy_];
}

LaneStatus PoseLaneWorker::statusMirror() const noexcept {
  return state_->slot_.statusMirror();
}

LaneTerminalOutcome PoseLaneWorker::terminalOutcomeMirror() const noexcept {
  return state_->slot_.terminalOutcomeMirror();
}

void PoseLaneWorker::requestStop() noexcept {
  state_->stopRequested_.store(true, std::memory_order_release);
  state_->mailbox_.close();
  state_->slot_.beginStopping();
}

bool PoseLaneWorker::waitForCompletion(
    std::chrono::steady_clock::time_point deadline) {
  State& s = *state_;
  std::unique_lock<std::mutex> lock(s.completionMutex_);
  return s.completionCv_.wait_until(lock, deadline, [&s] { return s.done_; });
}

bool PoseLaneWorker::completionSignaled() {
  std::lock_guard<std::mutex> lock(state_->completionMutex_);
  return state_->done_;
}

PoseLaneJoinResult PoseLaneWorker::timedJoin(
    std::chrono::milliseconds remaining) noexcept {
  return state_->join(remaining);
}

PoseLaneJoinResult PoseLaneWorker::State::join(
    std::chrono::milliseconds remaining) noexcept {
  if (!started_) {
    return PoseLaneJoinResult::NotStarted;
  }
  if (joined_) {
    return PoseLaneJoinResult::Joined;
  }
  bool injectedFailure = false;
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  injectedFailure = nextJoinFault_ == JoinFault::NativeJoinFailure;
  nextJoinFault_ = JoinFault::None;
#endif
  const long long requested = remaining.count() < 0 ? 0 : remaining.count();
#ifdef _WIN32
  // Strictly below INFINITE, so the wait is always bounded.
  const DWORD waitMs =
      requested >= static_cast<long long>(INFINITE - 1)
          ? static_cast<DWORD>(INFINITE - 1)
          : static_cast<DWORD>(requested);
  const HANDLE handle = static_cast<HANDLE>(threadHandle_);
  const DWORD waited =
      injectedFailure ? WAIT_FAILED : WaitForSingleObject(handle, waitMs);
  if (waited == WAIT_TIMEOUT) {
    return PoseLaneJoinResult::TimedOut;
  }
  if (waited != WAIT_OBJECT_0) {
    // Not a confirmation: the handle stays open and owned.
    return PoseLaneJoinResult::JoinError;
  }
  // Confirmed termination: only now is the handle released.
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
  const int joinedStatus =
      injectedFailure ? EINVAL
                      : pthread_timedjoin_np(thread_, nullptr, &deadline);
  if (joinedStatus == ETIMEDOUT) {
    return PoseLaneJoinResult::TimedOut;
  }
  if (joinedStatus != 0) {
    // Not a confirmation: the thread stays owned (never detached).
    return PoseLaneJoinResult::JoinError;
  }
  joined_ = true;
  return PoseLaneJoinResult::Joined;
#else
  (void)requested;
  (void)injectedFailure;
  return PoseLaneJoinResult::JoinError;  // unreachable: create() refuses
#endif
}

bool PoseLaneWorker::terminationConfirmed() const noexcept {
  return state_->joined_;
}

std::optional<UpperBodyRegionCounters> PoseLaneWorker::workerCountersAfterJoin()
    const noexcept {
  if (!state_->joined_) {
    return std::nullopt;
  }
  return state_->workerCounters_;
}

const HelperSessionConfig& PoseLaneWorker::authorizedConfig() const noexcept {
  return state_->authorizedConfig_;
}

const UpperBodySchedulePolicy& PoseLaneWorker::policy() const noexcept {
  return state_->policy_;
}

#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
bool PoseLaneWorker::testOnlyInstallHook(PoseLaneTestHook hook) {
  if (state_->started_) {
    return false;
  }
  state_->hook_ = hook;
  state_->slot_.testOnlySetHook(std::move(hook));
  return true;
}

bool PoseLaneWorker::testOnlyInstallClock(PoseLaneClock clock, void* context) {
  if (state_->started_ || clock == nullptr) {
    return false;
  }
  state_->clock_ = clock;
  state_->clockContext_ = context;
  return true;
}

bool PoseLaneWorker::testOnlyPresetCounters(
    const UpperBodyRegionCounters& capture,
    const UpperBodyRegionCounters& worker) {
  if (state_->started_) {
    return false;
  }
  captureCounters_ = capture;
  state_->workerCounters_ = worker;
  return true;
}

UpperBodyFrameMailbox& PoseLaneWorker::testOnlyMailbox() noexcept {
  return state_->mailbox_;
}

SynchronizedUpperBodySlot& PoseLaneWorker::testOnlySlot() noexcept {
  return state_->slot_;
}

void PoseLaneWorker::testOnlyInjectNextJoinFault(JoinFault fault) noexcept {
  state_->nextJoinFault_ = fault;
}

bool PoseLaneWorker::testOnlyNativeThreadOwned() const noexcept {
  if (!state_->started_ || state_->joined_) {
    return false;
  }
#ifdef _WIN32
  DWORD flags = 0;
  return state_->threadHandle_ != nullptr &&
         GetHandleInformation(static_cast<HANDLE>(state_->threadHandle_),
                              &flags) != 0;
#else
  return true;
#endif
}

std::size_t PoseLaneWorker::testOnlyRetainedUnconfirmedCount() noexcept {
  return retainedCount().load();
}

std::size_t PoseLaneWorker::testOnlyStatesDestroyed() noexcept {
  return statesDestroyed().load();
}

std::size_t PoseLaneWorker::testOnlyReclaimRetained(
    std::chrono::milliseconds perWorker) noexcept {
  State* list = static_cast<State*>(retainedHead().exchange(nullptr));
  std::size_t remaining = 0;
  while (list != nullptr) {
    State* const next = list->retainedNext_;
    list->retainedNext_ = nullptr;
    if (list->join(perWorker) == PoseLaneJoinResult::Joined) {
      retainedCount().fetch_sub(1);
      delete list;
    } else {
      retainUnconfirmed(list);
      retainedCount().fetch_sub(1);  // re-retained, not a new retention
      ++remaining;
    }
    list = next;
  }
  return remaining;
}
#endif

}  // namespace lvk::tracker
