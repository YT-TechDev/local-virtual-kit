#pragma once

// v0.16.0 Phase E / E5 (dormant, AL-0): the native Pose lane worker.
//
// Composes the existing units without changing their contracts:
//   - E1 FrameRef (captured_frame.h): the only cross-thread frame handle;
//   - E3 region model (region_fusion.h): the grid gate, dispatch predicate,
//     observation slot, transition predicates, and saturated counters;
//   - E4 Pose session (HelperProcessSession::trackPoseWithFrame) and route
//     configuration (createMediaPipePoseHelperRouteConfig);
//   - E0d ContainmentDecision::authorizeLaunch (containment_setup.h);
//   - E2 lanes: the authorized configuration keeps CleanupLane::UpperBody.
//
// E5 owns only what Phase C-R2 section 6.4 and section 7 assign to it: the
// mailbox, the synchronized observation slot with its atomic mirrors, the
// dispatch and publication linearization, per-thread counter ownership, and a
// worker on a native thread (never std::thread) that launches, exchanges with,
// cleans up, and destroys its Pose session on that thread. #676 adds the
// bounded replacement of a session whose exchange timed out, on that same
// thread (docs/TRACKING_SPEC.md section 18.8).
//
// AL-0: no production source includes this header and lvk-tracker-core does
// not compile pose_lane_worker.cpp. Only the qualification target
// lvk-pose-lane-worker-smoke does. There is no CLI flag, environment
// variable, Electron setting, protocol field, or MotionFrame field for any of
// it. Coordinator integration, shutdown checkpoints, fast exit, the
// process-integrity latch, and platform qualification belong to E6-D/E6-Q.
//
// Nothing here holds pixels beyond the FrameRef it owns, and nothing exposes
// frames, raw landmarks, helper output, paths, pids, or handles.

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstddef>
#include <cstdint>
#include <memory>
#include <mutex>
#include <optional>

#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
#include <functional>
#endif

#ifndef _WIN32
#include <pthread.h>
#endif

#include "captured_frame.h"
#include "containment_setup.h"
#include "helper_process_session.h"
#include "pose_recovery_policy.h"
#include "pose_runtime_diagnostics.h"
#include "region_fusion.h"

namespace lvk::tracker {

// Native Core steady-clock source used by the worker. Production always uses
// std::chrono::steady_clock; qualification may inject a clock (test seam).
using PoseLaneClock = std::int64_t (*)(void* context) noexcept;

// ---------------------------------------------------------------------------
// Mailbox (Phase C-R2 section 7.3): at most one pending FrameRef.
//
//   offer (capture thread)  try_lock; on failure SkippedContention (never
//                           waits). Closed: SkippedClosed. Otherwise swap the
//                           new frame into the single pending slot, unlock,
//                           notify_one, and only then destroy any displaced
//                           frame (AcceptedDisplacingPending).
//   take  (worker)          lock; wait until pending || closed. Closed
//                           returns null; otherwise moves the pending frame
//                           out while the lock is held and closed == false
//                           (the take linearization point).
//   close (coordinator)     lock; closed = true; move pending to a local;
//                           unlock; notify_all; destroy the local. Idempotent.
//                           After close no take returns a frame.
//
// #676, between two sessions (worker only; closing always wins):
//   suspend                 drain the pending frame; every offer is
//                           SkippedClosed until resume.
//   waitUntil               wait for a point in time; woken at once by close.
//   resume                  accept again, but only frames captured from the
//                           given time on, so no frame of an ended session's
//                           time ever reaches its replacement.
//
// Critical sections contain pointer moves and flag writes only: no frame is
// ever destroyed, and nothing is allocated or written, while the lock is
// held.
class UpperBodyFrameMailbox {
 public:
  UpperBodyFrameMailbox() = default;
  UpperBodyFrameMailbox(const UpperBodyFrameMailbox&) = delete;
  UpperBodyFrameMailbox& operator=(const UpperBodyFrameMailbox&) = delete;

  MailboxOfferOutcome offer(FrameRef frame) noexcept;
  FrameRef take();
  // True only for the call that closed the mailbox.
  bool close() noexcept;

  void suspend() noexcept;
  // No effect unless suspended (the first session accepts every frame).
  void resume(std::int64_t acceptFromNs) noexcept;
  // True once clock() has reached dueNs; false once closed, even when due.
  bool waitUntil(std::int64_t dueNs, PoseLaneClock clock, void* clockContext);

#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  // Test-only observability and contention control. Compiled out of every
  // production target.
  std::mutex& testOnlyMutex() noexcept { return mutex_; }
  std::size_t testOnlyWaitingTakers();
  bool testOnlyHasPending();
  bool testOnlyClosed();
  // waitUntil(): how many times it began to wait (each one after reading the
  // clock), and a wake that makes it read an advanced injected clock.
  std::size_t testOnlyDueWaits();
  void testOnlyWake();
#endif

 private:
  std::mutex mutex_;
  std::condition_variable cv_;
  FrameRef pending_;
  bool closed_ = false;
  // Frames captured earlier are refused.
  static constexpr std::int64_t kSuspended = INT64_MAX;
  std::int64_t acceptFromNs_ = INT64_MIN;
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  std::size_t waitingTakers_ = 0;
  std::size_t dueWaits_ = 0;
#endif
};

#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
// Deterministic pause points (qualification only). Each is invoked on the
// thread that reaches it; a hook may block to order an interleaving.
enum class PoseLaneTestPoint : std::uint8_t {
  AfterSessionStart,  // worker: start() returned true, before Available
  AfterTake,          // worker: frame taken and metadata copied
  AfterExchange,      // worker: exchange returned, frame released
  PublishLocked,      // worker: slot locked, before the publication time
  SnapshotReleased,   // capture: slot unlocked after a snapshot
  BeforeCleanup,      // worker: Stopping or Recovering, before
                      // resolveChildCleanup
  AfterCompletion,    // worker: completion signaled, before thread return
  DiagnosticsTaken,   // capture: diagnostics copy taken, not yet read
  BeforeBackoff,      // worker: release confirmed, before the delay
  BeforeAdmission,    // worker: delay over, before the replacement's admission
};

struct PoseLaneTestContext {
  // Worker-thread points only; never retained by a hook.
  const HelperProcessSession* session = nullptr;
  const HelperPoseTrackOutcome* outcome = nullptr;
  std::uint64_t captureSequence = 0;
};

using PoseLaneTestHook =
    std::function<void(PoseLaneTestPoint, const PoseLaneTestContext&)>;
#endif

// ---------------------------------------------------------------------------
// Synchronized observation slot (Phase C-R2 section 7.1, section 7.2, section
// 7.5; Phase D-R2 section 6.3): one E3 UpperBodyObservationSlot behind one
// mutex.
//
//   - Status, record, and terminal outcome change only inside one critical
//     section (E3 transition predicates), and the atomic mirrors are stored
//     inside that same critical section.
//   - The terminal outcome is E3's first-writer-wins latch; its mirror is
//     copied from the latch and is never reset.
//   - publish() samples the publication time inside the critical section and
//     passes it to E3, so expiry is judged at the actual publication.
//   - trySnapshot() never waits: try_lock, and on failure "no new
//     observation this tick". The consumption time is sampled inside the
//     critical section; consumption never re-stamps the record.
class SynchronizedUpperBodySlot {
 public:
  explicit SynchronizedUpperBodySlot(const UpperBodyObservationSlot& slot);
  SynchronizedUpperBodySlot(const SynchronizedUpperBodySlot&) = delete;
  SynchronizedUpperBodySlot& operator=(const SynchronizedUpperBodySlot&) =
      delete;

  LaneTransitionResult markStarting() noexcept;
  LaneTransitionResult markAvailable() noexcept;
  // #676: Recovering, with the new current lane generation; empty when E3
  // rejects it (a stop already closed the slot, or generations ran out).
  std::optional<std::uint32_t> beginRecovery() noexcept;
  LaneTransitionResult fail(LaneFailureKind kind,
                            UpperBodyRegionCounters& counters) noexcept;
  LaneTransitionResult beginStopping() noexcept;
  LaneTransitionResult finishStopping(LaneStopDisposition disposition) noexcept;

  PublishResult publish(const UpperBodyObservation& observation,
                        PoseLaneClock clock, void* clockContext,
                        UpperBodyRegionCounters& counters) noexcept;

  // Empty when the slot lock was contended (never waits).
  std::optional<UpperBodyConsumption> trySnapshot(
      PoseLaneClock clock, void* clockContext,
      UpperBodyRegionCounters& counters) noexcept;

  // Lock-free mirrors (acquire). The gate may read a stale status; that only
  // decides an offer (Phase C-R2 section 7.1).
  LaneStatus statusMirror() const noexcept {
    return statusMirror_.load(std::memory_order_acquire);
  }
  LaneTerminalOutcome terminalOutcomeMirror() const noexcept {
    return terminalMirror_.load(std::memory_order_acquire);
  }

#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  std::mutex& testOnlyMutex() noexcept { return mutex_; }
  // Installed before any concurrent use; never changed afterwards.
  void testOnlySetHook(PoseLaneTestHook hook) { hook_ = std::move(hook); }
#endif

 private:
  void storeMirrorsLocked() noexcept;

  std::mutex mutex_;
  UpperBodyObservationSlot slot_;
  std::atomic<LaneStatus> statusMirror_;
  std::atomic<LaneTerminalOutcome> terminalMirror_;
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  PoseLaneTestHook hook_;
#endif
};

// The session cleanup disposition mapped onto the lane (Phase C-R2 section
// 7.4): ConfirmedRelease -> ConfirmedRelease (Stopped),
// DeferredRegistryTransfer -> DeferredRegistryTransfer (StopDeferred), and
// Unknown, NotApplicable, or any other value -> Unknown (StopUnknown). Unknown
// is never a release.
LaneStopDisposition laneStopDispositionFromCleanup(
    HelperChildCleanupDisposition disposition) noexcept;

// #673 (diagnostic only): the closed failure reason of a session that ended
// the lane, from its own last category. MalformedMessage is StderrLimit when
// the session's discarded-stderr budget was what failed. None and
// ShutdownTimeout never explain a failed launch or exchange, so they (and any
// other value) are Unknown.
PoseFailureReason poseFailureReasonFromSession(
    HelperDiagnosticCategory category, bool stderrLimitExceeded) noexcept;

// #676: whether a failed exchange may be followed by a replacement session.
// Only an actual result timeout of a contained-and-verified helper, in a lane
// that has completed a valid exchange before, qualifies. Every other or
// ambiguous category fails closed.
bool isRecoverablePoseFailure(HelperDiagnosticCategory category,
                              bool stderrLimitExceeded,
                              HelperLaunchIntegrity integrity,
                              bool exchangeCompletedBefore) noexcept;

// #673 (diagnostic only): one coherent value copy of the worker-owned
// evidence, as of the worker's latest dispatch decision, completed exchange,
// or failure.
struct PoseWorkerDiagnostics {
  UpperBodyRegionCounters counters;
  std::uint64_t completed = 0;  // successful exchanges, published or not
  PoseFailureReason failureReason = PoseFailureReason::None;
  PoseRecoveryDiagnostics recovery;  // #676
  PoseDurationAggregate captureToDispatch;
  PoseDurationAggregate exchange;
  PoseDurationAggregate resultWait;
  PoseDurationAggregate inference;
  PoseDurationAggregate captureToResult;
  PoseDurationAggregate observationInterval;
};

// Why create() refused. Nothing is launched and no thread exists after a
// refusal.
enum class PoseLaneWorkerRefusal : std::uint8_t {
  None,
  DecisionNotContained,   // LegacyFaceOnly or Rejected: never a Pose launch
  NotPoseRoute,           // not an UpperBody-lane Pose configuration
  LaunchNotAuthorized,    // ContainmentDecision::authorizeLaunch refused
  ContainmentMismatch,    // authorized policy is None or not the decided one
  PlatformUnsupported,    // no native timed join on this platform
};

enum class PoseLaneJoinResult : std::uint8_t {
  Joined,      // OS thread termination confirmed; handle released
  TimedOut,    // still running (completion may already be signaled)
  NotStarted,  // no thread was ever created
  JoinError,   // the join call failed; the thread stays owned, never detached
};

// The single native Pose worker of the dormant multi-region path.
//
// Thread roles (each API is documented with its only caller):
//   coordinator  create, start, requestStop, waitForCompletion, timedJoin,
//                workerCountersAfterJoin, destruction
//   capture      offerCapturedFrame, trySnapshot, captureCounters,
//                latestDiagnostics
//   any          statusMirror, terminalOutcomeMirror, completionSignaled
//
// Counter ownership (Phase C-R1 section 7.1): capture counters are written only
// by the capture thread (gate, mailbox offer, consumption); worker counters
// only by the worker thread (dispatch, failure, publication). Worker counters
// are readable only after a confirmed join. While it runs, the worker itself
// publishes copies of them, never waiting (latestDiagnostics); the counters
// are never read by another thread.
//
// Ownership (Phase C-R2 section 6.4; E5-R1):
//   - The worker thread exclusively owns its HelperProcessSession and its
//     in-flight FrameRef. Everything the thread can reach lives in a private
//     State object; the PoseLaneWorker object is only the coordinator's and
//     capture thread's handle to it.
//   - Completion notification is not termination. Only a successful native
//     termination confirmation (WaitForSingleObject == WAIT_OBJECT_0, or
//     pthread_timedjoin_np == 0) establishes Joined; only then is the Windows
//     thread handle closed.
//   - TimedOut and JoinError change nothing: the thread, its handle, and the
//     State stay owned, and a later call may try again with a new deadline.
//   - Destruction never waits without a deadline and never detaches. After
//     requestStop() it makes one zero-deadline termination probe. If
//     termination is confirmed the State is destroyed; otherwise the State
//     and the native thread stay owned by the process for its lifetime
//     ("the thread stays owned by the process", section 6.4): never
//     destroyed, never detached, the handle never closed. Bounding that
//     condition (J_lane and fast exit) belongs to the E6-D coordinator, which
//     destroys the worker only after timedJoin() == Joined.
//
// Recovery (#676): the worker replaces a session whose exchange timed out,
// at most PoseRecoveryBudget::kMaxAttempts times per failure streak, from the
// same authorized configuration, and only after the previous child's release
// is confirmed. Two sessions never own a child at the same time. The lane is
// Recovering through the cleanup and the delay; the replacement is admitted
// by the slot transition Recovering -> Starting, which a stop that closed the
// slot first has already made impossible. From there it is an ordinary start,
// so a stop is bounded exactly as during the first one.
class PoseLaneWorker {
 public:
  // The first session's lane generation. The slot owns the current one: each
  // replacement (#676) has the next, and none is ever reused.
  static constexpr std::uint32_t kFirstLaneGeneration = 1;

  struct CreateResult {
    std::unique_ptr<PoseLaneWorker> worker;
    PoseLaneWorkerRefusal refusal = PoseLaneWorkerRefusal::None;
  };

  // Validates and authorizes before any thread or launch exists:
  //   - the decision is Contained (LegacyFaceOnly and Rejected never launch
  //     Pose);
  //   - the configuration is the Pose route (HelperResultKind::Pose on
  //     CleanupLane::UpperBody);
  //   - decision.authorizeLaunch() accepts it, and the authorized policy is
  //     the decided policy and is not None.
  // The worker never establishes or prepares containment and never retries
  // with a weaker policy.
  static CreateResult create(const ContainmentDecision& decision,
                             const HelperSessionConfig& poseRouteConfig,
                             const UpperBodySchedulePolicy& policy);

  ~PoseLaneWorker();
  PoseLaneWorker(const PoseLaneWorker&) = delete;
  PoseLaneWorker& operator=(const PoseLaneWorker&) = delete;
  PoseLaneWorker(PoseLaneWorker&&) = delete;
  PoseLaneWorker& operator=(PoseLaneWorker&&) = delete;

  // Coordinator: creates the native thread once. False when already started,
  // after requestStop(), or when thread creation failed (then nothing was
  // launched and the lane stays NotStarted).
  bool start() noexcept;

  // Capture: one captured frame through the E3 grid gate (origin: the first
  // frame this worker evaluates) and, on Offer, the mailbox. A null frame is
  // ignored. Never waits for a Pose-side lock.
  struct CaptureOffer {
    GridGateEvaluation gate;
    std::optional<MailboxOfferOutcome> mailbox;
  };
  CaptureOffer offerCapturedFrame(FrameRef frame) noexcept;

  // Capture: a coherent {status, record, terminal outcome} snapshot, or
  // empty under contention (counted in snapshotContention()).
  std::optional<UpperBodyConsumption> trySnapshot() noexcept;
  const UpperBodyRegionCounters& captureCounters() const noexcept {
    return captureCounters_;
  }
  std::uint64_t snapshotContention() const noexcept {
    return snapshotContention_;
  }

  // Capture (#673): the worker's latest published diagnostics. Neither this
  // call nor the worker's publication ever waits for the other. A failure
  // reason is published before the lane's terminal outcome, so a caller that
  // has seen the outcome also sees its reason.
  PoseWorkerDiagnostics latestDiagnostics() noexcept;

  LaneStatus statusMirror() const noexcept;
  LaneTerminalOutcome terminalOutcomeMirror() const noexcept;

  // Coordinator (Phase C-R2 section 6.3 C0): stopRequested (release), then the
  // mailbox close, then the slot close (Stopping). The slot close is refused
  // by E3 while the lane is NotStarted or Starting; the worker then closes
  // the slot itself when its start step returns. Idempotent.
  void requestStop() noexcept;

  // Completion notification only (Phase C-R2 section 6.4).
  bool waitForCompletion(std::chrono::steady_clock::time_point deadline);
  bool completionSignaled();

  // Confirmed termination with a deadline (WaitForSingleObject /
  // pthread_timedjoin_np). Joined only on a successful native confirmation;
  // never detaches; on TimedOut or JoinError the thread, its handle, and the
  // worker state stay owned. A later call may retry with a new deadline.
  PoseLaneJoinResult timedJoin(std::chrono::milliseconds remaining) noexcept;
  bool terminationConfirmed() const noexcept;

  std::optional<UpperBodyRegionCounters> workerCountersAfterJoin()
      const noexcept;

  const HelperSessionConfig& authorizedConfig() const noexcept;
  const UpperBodySchedulePolicy& policy() const noexcept;

#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  // Qualification only, before start(); false afterwards.
  bool testOnlyInstallHook(PoseLaneTestHook hook);
  bool testOnlyInstallClock(PoseLaneClock clock, void* context);
  bool testOnlyPresetCounters(const UpperBodyRegionCounters& capture,
                              const UpperBodyRegionCounters& worker);
  UpperBodyFrameMailbox& testOnlyMailbox() noexcept;
  SynchronizedUpperBodySlot& testOnlySlot() noexcept;

  // Target-local fault injection: the next native termination confirmation
  // (timedJoin or the destructor's probe) observes the given native result
  // instead of calling the OS (Windows WAIT_FAILED; POSIX EINVAL). One-shot.
  enum class JoinFault : std::uint8_t { None, NativeJoinFailure };
  void testOnlyInjectNextJoinFault(JoinFault fault) noexcept;
  // True while this worker still owns an unconfirmed native thread (Windows:
  // the handle is open and valid).
  bool testOnlyNativeThreadOwned() const noexcept;

  // Process-wide observability of the ownership contract.
  static std::size_t testOnlyRetainedUnconfirmedCount() noexcept;
  static std::size_t testOnlyStatesDestroyed() noexcept;
  // Fixture cleanup only (never a production retry policy): one bounded
  // termination confirmation per retained State; confirmed ones are
  // destroyed. Returns how many stay retained.
  static std::size_t testOnlyReclaimRetained(
      std::chrono::milliseconds perWorker) noexcept;
#endif

 private:
  struct State;  // everything the worker thread can reach (pose_lane_worker.cpp)

  explicit PoseLaneWorker(State* state) noexcept : state_(state) {}

#ifdef _WIN32
  static unsigned __stdcall threadEntry(void* state);
#else
  static void* threadEntry(void* state);
#endif
  static void retainUnconfirmed(State* state) noexcept;

  // Owned. Destroyed only after confirmed termination (or when no thread was
  // ever created); otherwise retained by the process (see above).
  State* const state_;

  // Capture-thread state (never reachable by the worker thread).
  std::optional<UpperBodyGridGate> gate_;
  UpperBodyRegionCounters captureCounters_;
  std::uint64_t snapshotContention_ = 0;
};

}  // namespace lvk::tracker
