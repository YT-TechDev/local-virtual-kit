#include "helper_process_session.h"

#include "helper_frame_packet.h"
#include "helper_message.h"
#include "helper_process_cleanup_registry.h"
#include "containment_integrity.h"

#include <atomic>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <memory>
#include <mutex>
#include <new>
#include <set>
#include <string>
#include <utility>
#include <vector>

// v0.13.0 reusable Native Core helper session (#533), extended with a bounded
// private frame transport (#534).
//
// Owns one synthetic helper child and its private pipes: stdin/stdout/stderr
// (always), plus a second anonymous frame pipe when
// HelperSessionConfig::enableFrameTransport is set. Helper stdout/stderr stay
// private to Native Core; child stderr is drained and validated (safe
// "[helper] " prefix + bounded line size) but never forwarded. Every JSON
// message line is bounded to kHelperMaxLineBytes, enforced while accumulating
// a partial line. The frame pipe carries exactly one bounded binary packet
// (see helper_frame_packet.h) per trackWithFrame() call -- never pixels on
// any other stream. No temp files, sockets, shared memory, or network
// behavior.

namespace lvk::tracker {
namespace {

long long nowMs() {
  return std::chrono::duration_cast<std::chrono::milliseconds>(
             std::chrono::steady_clock::now().time_since_epoch())
      .count();
}

std::string buildRequestLine(std::uint64_t requestId, long long frameTimestampMs) {
  std::string line = "{\"type\":\"request\",\"schemaVersion\":1,\"requestId\":";
  line += std::to_string(requestId);
  line += ",\"frameTimestampMs\":";
  line += std::to_string(frameTimestampMs);
  line += "}\n";
  return line;
}

// Internal outcome of a bounded child-process termination/reap attempt
// (POSIX kill+waitpid; Windows TerminateProcess+wait). Finer than a plain
// released/timed-out bool so ownership logic can decide correctly, while
// public diagnostics stay generic. Each value's ownership meaning is
// captured by childOwnershipReleased() below -- ownership is released ONLY
// on affirmative confirmation, never merely because a termination request
// was issued.
enum class ChildCleanupOutcome {
  Released,         // confirmed reaped / ECHILD (POSIX) or signaled-exited
                    // (Windows): the OS-level resource is released
  NoChild,          // there was nothing to own (already released / never set)
  StillRunning,     // still alive at the deadline
  TerminateFailed,  // the kill / TerminateProcess request itself failed
  WaitFailed,       // the reap/wait failed ambiguously (e.g. WAIT_FAILED)
};

// True iff the child's OS resource was conclusively released and the caller
// no longer owns it. Every other outcome retains ownership with the caller,
// which must then either retry or transfer to the durable registry.
inline bool childOwnershipReleased(ChildCleanupOutcome outcome) {
  return outcome == ChildCleanupOutcome::Released ||
         outcome == ChildCleanupOutcome::NoChild;
}

// True iff the terminate/kill request was CONFIRMED accepted by the OS. Only
// StillRunning proves delivery (the child was signalled and is merely not yet
// reaped); TerminateFailed (request failed) and WaitFailed (ambiguous) both
// leave delivery unconfirmed, so a durable entry taking over such a child must
// retry the termination rather than only wait. Passed into the durable
// PidCleanup / ProcessHandleCleanup at transfer time so their retry phase is
// correct. (Not meaningful for Released/NoChild, which never transfer.)
inline bool terminationConfirmedDelivered(ChildCleanupOutcome outcome) {
  return outcome == ChildCleanupOutcome::StillRunning;
}

// Default bounded deadline for child termination/reap, used by every
// production path except the frame-write cancellation sequence (which uses
// the caller-configurable HelperSessionConfig::frameCancelTimeoutMs so it
// can be driven deterministically in tests). Matches the value every one of
// these call sites already used before being unified behind one primitive.
constexpr int kDefaultChildCleanupDeadlineMs = 2000;

// Structured result of platformLaunch: a plain bool cannot represent whether
// the caller still owns a child. Every value except Launched is a failure;
// start() maps them all to the generic public LaunchFailure diagnostic and a
// terminal non-reusable state, but the ownership distinction here governs
// whether any cleanup remains and who owns it.
//
// v0.13.0 (#534 final-ownership hardening): the durable-registry capacity
// and the platform cleanup entry are both reserved/allocated BEFORE any child
// is created (see platformLaunch), so the commit itself never allocates.
//
// v0.16.0 E0b-R1 (F01): the transfer's own result is no longer discarded. A
// post-child failure is FailedChildReleased (reap confirmed),
// FailedOwnershipTransferred (commit confirmed by transferPidToRegistry), or
// FailedOwnershipUnconfirmed (the transfer did not confirm a commit). In the
// last case, a child whose claim could not be activated stays with the
// session as its sole owner (handles.pid, launched), and the session's
// existing stop()/resolveChildCleanup() sequence resolves it; a child the
// transfer dropped as a duplicate of an active durable owner is not owned by
// the session. start() records the matching disposition (see
// launchFailureDisposition).
enum class LaunchResult {
  Launched,                    // child running; handles populated
  FailedBeforeChild,           // failed before fork()/CreateProcess: no child
  FailedChildReleased,         // failed after child creation; child was
                               // conclusively reaped/released
  FailedOwnershipTransferred,  // failed after child creation; the unresolved
                               // child was committed to the durable registry
                               // and the transfer confirmed the commit
  FailedOwnershipUnconfirmed,  // failed after child creation; the transfer
                               // did not confirm a commit
};

// True iff `result` is any failure (i.e. the child is not running).
inline bool launchFailed(LaunchResult result) {
  return result != LaunchResult::Launched;
}

// v0.16.0 E0b-R1 (F01): the cleanup disposition a launch failure resolved.
// ConfirmedRelease only for a confirmed reap; DeferredRegistryTransfer only
// for a commit the transfer confirmed; Unknown when the transfer did not
// confirm one. NotApplicable when no child was ever created.
inline HelperChildCleanupDisposition launchFailureDisposition(
    LaunchResult result) {
  switch (result) {
    case LaunchResult::FailedChildReleased:
      return HelperChildCleanupDisposition::ConfirmedRelease;
    case LaunchResult::FailedOwnershipTransferred:
      return HelperChildCleanupDisposition::DeferredRegistryTransfer;
    case LaunchResult::FailedOwnershipUnconfirmed:
      return HelperChildCleanupDisposition::Unknown;
    case LaunchResult::Launched:
    case LaunchResult::FailedBeforeChild:
      break;
  }
  return HelperChildCleanupDisposition::NotApplicable;
}

// Prepared before launch. A partial preparation or failed launch destroys
// the local entry and releases its reservation. Successful launch moves both
// into the session, ready for confirmed release or allocation-free transfer.
template <typename Entry>
struct PreparedChildFallback {
  RegistryReservation reservation;
  std::unique_ptr<Entry> entry;
};

}  // namespace
}  // namespace lvk::tracker

#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
#include <stdexcept>
#include <thread>

namespace lvk::tracker {
namespace {
// Test-only lifecycle fault-injection flags. Declared before the platform
// sections (same TU) so they are visible to platformLaunch /
// platformForceTerminate / platformWriteFrame. Compiled out of production.
std::atomic<bool> g_forceFrameWriteUnresolvedTransfer{false};
std::atomic<bool> g_forceNextChildCleanupTimeout{false};
// E6-D: 0 = none, otherwise CleanupLane + 1. Arms g_forceNextChildCleanupTimeout
// only for the next launch-failure cleanup on that lane, so an earlier
// generation's cleanup (e.g. #589 gen1) cannot consume it.
std::atomic<int> g_launchFailureCleanupTimeoutLane{0};
void armLaunchFailureCleanupTimeoutForTest(CleanupLane lane) noexcept {
  int expected = static_cast<int>(lane) + 1;
  if (g_launchFailureCleanupTimeoutLane.compare_exchange_strong(expected, 0)) {
    g_forceNextChildCleanupTimeout.store(true, std::memory_order_release);
  }
}
// 0=None, 1=Timeout, 2=PartialEof, 3=HardError (mirrors ExecStatusInjection).
std::atomic<int> g_nextExecStatusInjection{0};
// 0=None, 1=StateAllocation, 2=BufferAllocation, 3=ThreadConstruction
// (mirrors test_seam::FrameWriterSetupFailure). Windows-only in effect; the
// POSIX writer has no throwing setup step, so its test_seam stub ignores it.
std::atomic<int> g_nextFrameWriterSetupFailure{0};
// Windows-only in effect (see frameWriterDuplicatedHandleCountForTest());
// stays 0 on POSIX, which never duplicates a frame-write HANDLE.
std::atomic<long long> g_duplicatedFrameWriterHandleCount{0};
// Windows-only: count of writer thread HANDLEs currently adopted by a
// durable ThreadOwnedWriterCleanup entry, incremented immediately after a
// successful adoptThreadHandle() call and decremented at the exact point
// each is released (poll() on confirmed exit, or the destructor at process
// teardown).
std::atomic<long long> g_durableWriterThreadHandleCount{0};
// v0.13.0 (#534 repaired further): one-shot, Windows-only fault injection
// overriding ONLY ThreadOwnedWriterCleanup's destructor's single bounded
// teardown wait (never a global WaitForSingleObject hook), so its
// unconfirmed-outcome branch can be exercised deterministically without ever
// leaving a genuinely-blocked thread running past a test. See
// test_seam::setForceNextWriterTeardownWaitUnconfirmed.
std::atomic<bool> g_forceNextWriterTeardownWaitUnconfirmed{false};
// v0.13.0 (#534 final-ownership hardening): count of Windows child
// process/thread HANDLE pairs currently adopted by a durable
// ProcessHandleCleanup entry, incremented the instant adopt() is called and
// decremented at the exact point both handles are finally closed (poll() on
// confirmed exit, or the destructor at process teardown).
std::atomic<long long> g_durableChildProcessHandleCount{0};
// v0.13.0 (#534 allocation-free final cleanup): one-shot, POSIX-only in
// effect. Forces PidCleanup::prepareClaim()'s pre-fork node preallocation to
// fail, so the "claim preparation fails strictly before child creation" path
// is exercised deterministically. Consumed by the next prepareClaim(). No-op
// on Windows (no pid claim there). Declared here (shared) so the flag has one
// definition; only the POSIX prepareClaim consults it.
std::atomic<bool> g_forceNextPidClaimPrepFailure{false};
// v0.13.0 (#534 allocation-free final cleanup): one-shot. Forces the graceful
// part of stop() to throw (modelling a std::bad_alloc from its string/buffer
// work) BEFORE child ownership is resolved, so the destructor's separate
// bounded, noexcept emergency ownership-resolution path can be exercised
// deterministically. Consumed by the next stop(). Shared across platforms.
std::atomic<bool> g_forceNextGracefulStopThrow{false};
// v0.13.0 (#592): one-shot. Forces the NEXT stop() to throw immediately after
// the existing cleaned_ guard and before any ownership-resolution work, so it
// is reachable even when the session state is already Failed (unlike
// g_forceNextGracefulStopThrow above, which only fires from the graceful
// Ready/Running branch). Consumed by the next stop(). Shared across
// platforms; compiled out of production builds.
std::atomic<bool> g_forceNextCleanupResolveThrow{false};
// v0.13.0 (#616): one-shot result-wait stall. 0=None, 1=AfterFirstPump,
// 2=AfterCompleteLineBuffered (mirrors test_seam::ResultWaitStallMode).
// Consumed by the result wait that fires it. Shared across platforms;
// compiled out of production builds.
std::atomic<int> g_nextResultWaitStallMode{0};
std::atomic<int> g_nextResultWaitStallMs{0};
#ifdef _WIN32
// Windows-only idle-wait timer fault injection (mirrors
// test_seam::IdleTimerFault; stays armed until reset to None) and exact
// accounting. Consulted only by the session-owned IdleWaitTimer -- never a
// global synchronization API hook. Counters never expose a HANDLE value.
std::atomic<int> g_idleTimerFault{0};
std::atomic<long long> g_idleTimerCreated{0};
std::atomic<long long> g_idleTimerCreateFailures{0};
std::atomic<long long> g_idleTimerClosed{0};
std::atomic<long long> g_idleTimerDisables{0};
std::atomic<long long> g_idleTimerWaits{0};
std::atomic<long long> g_idleTimerTimeouts{0};
std::atomic<long long> g_idleWaitEntries{0};
std::atomic<long long> g_idleWaitFallbackSleeps{0};
std::atomic<long long> g_idleWaitReturnsWithoutWait{0};
// v0.16.0 Phase E / E0c-W seams (see test_seam::WindowsJob*). Lane-scoped
// one-shots store lane + 1 in the high byte and the fault in the low byte.
std::atomic<int> g_nextWindowsJobSetupFault{0};
std::atomic<int> g_nextWindowsAttributeListFault{0};
std::atomic<int> g_nextWindowsJobMembershipFault{0};
std::atomic<bool> g_forceNextWindowsTerminateFailure{false};
std::atomic<volatile long*> g_windowsLaunchPhaseObserver{nullptr};
std::atomic<long long> g_winJobCreateCalls{0};
std::atomic<long long> g_winJobPreparationFailures{0};
std::atomic<long long> g_winPartialJobHandlesClosed{0};
std::atomic<long long> g_winLaunches{0};
std::atomic<long long> g_winContainedLaunches{0};
std::atomic<long long> g_winLastAttributeCount{0};
std::atomic<long long> g_winLastHandleListEntries{0};
std::atomic<long long> g_winJobListApplied{0};
std::atomic<long long> g_winJobHandleInHandleList{0};
std::atomic<long long> g_winContainedCreateWithoutJobList{0};
std::atomic<long long> g_winAttributeListFailures{0};
std::atomic<long long> g_winCreateProcessFailures{0};
std::atomic<long long> g_winMembershipVerified{0};
std::atomic<long long> g_winMembershipQueryFailures{0};
std::atomic<long long> g_winMembershipNotInJob{0};
std::atomic<long long> g_winVerificationFailuresReleased{0};
std::atomic<long long> g_winVerificationFailuresTransferred{0};
std::atomic<long long> g_winVerificationFailuresUnconfirmed{0};

// Consumes a lane-scoped one-shot armed for `lane`; returns its fault value,
// or 0 when nothing is armed for this lane (an entry armed for the other
// lane stays armed).
int consumeLaneScopedFault(std::atomic<int>& slot, CleanupLane lane) {
  const int laneTag = (static_cast<int>(lane) + 1) << 8;
  int armed = slot.load();
  while (armed != 0 && (armed & 0xff00) == laneTag) {
    if (slot.compare_exchange_weak(armed, 0)) {
      return armed & 0xff;
    }
  }
  return 0;
}
#endif
// E6-D-R2: 0 = none, otherwise CleanupLane + 1 (one-shot; see
// test_seam::setNextReadyWaitException).
std::atomic<int> g_readyWaitExceptionLane{0};
std::atomic<test_seam::UnverifiedClassificationHook>
    g_unverifiedClassificationHook{nullptr};
std::atomic<void*> g_unverifiedClassificationHookUser{nullptr};
}  // namespace

namespace test_seam {
void setNextReadyWaitException(CleanupLane lane) {
  g_readyWaitExceptionLane.store(static_cast<int>(lane) + 1,
                                 std::memory_order_release);
}
void setUnverifiedClassificationHook(UnverifiedClassificationHook hook,
                                     void* user) {
  g_unverifiedClassificationHookUser.store(user, std::memory_order_release);
  g_unverifiedClassificationHook.store(hook, std::memory_order_release);
}
}  // namespace test_seam
}  // namespace lvk::tracker
#endif

// ===========================================================================
// Platform layer: process launch, bounded pipe I/O, and cleanup. Each stream is
// read non-blocking in a single bounded poll loop so neither the child nor
// Native Core can block indefinitely. Child handle/fd inheritance is restricted
// to exactly the intended stdio (+ frame, when enabled) channels.
// ===========================================================================

#ifdef _WIN32

#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#define WIN32_LEAN_AND_MEAN
#include <windows.h>

#include <process.h>  // _beginthreadex: CRT-aware thread start for a writer
                       // body that uses C++/CRT constructs (std::vector,
                       // shared_ptr) -- preferred over raw CreateThread.

#include <atomic>
#include <memory>

namespace lvk::tracker {

// v0.13.0 (#534 hardened): completion/outcome state shared between a frame
// writer thread and, when the write cannot be confirmed complete within the
// bounded cancellation sequence, its durable registry owner. Holds no OS
// handle itself; the durable owner (see ThreadOwnedWriterCleanup) separately
// adopts the writer's own real waitable thread HANDLE so it can re-cancel and
// re-wait, not merely observe a flag.
struct FrameWriteOperationState {
  std::atomic<bool> finished{false};
  std::atomic<bool> success{false};
};

namespace {

void closeHandleOnce(HANDLE& handle) {
  if (handle != nullptr && handle != INVALID_HANDLE_VALUE) {
    CloseHandle(handle);
  }
  handle = nullptr;
}

#ifndef CREATE_WAITABLE_TIMER_HIGH_RESOLUTION
#define CREATE_WAITABLE_TIMER_HIGH_RESOLUTION 0x00000002
#endif

// Requested idle-wait timer delay, and the bounded wait's upper limit (the
// pre-existing Sleep(<= 5 ms) idle bound, unchanged). Both are additionally
// constrained by the caller's remaining deadline.
constexpr LONGLONG kIdleTimerDueMs = 1;
constexpr DWORD kIdleWaitBoundMs = 5;
// Consecutive timed-out timer waits (no signal in between) after which the
// timer is treated as non-functional and disabled for the session.
constexpr int kMaxConsecutiveIdleTimerTimeouts = 3;

// What platformPump() must do after IdleWaitTimer::wait() returns. A single
// pump performs at most ONE idle wait: a timer wait or the existing bounded
// Sleep, never both.
enum class IdleWaitResult {
  // The bounded timer wait completed (timer signalled, or the bounded wait
  // timed out): return to the caller's deadline loop with no further wait.
  Waited,
  // No wait was performed (timer unavailable, already disabled, or arming
  // failed just now): use the existing bounded Sleep for this pump.
  UseFallbackSleep,
  // The wait failed or returned an unexpected outcome (the timer is now
  // disabled): return to the caller's deadline loop WITHOUT a Sleep, since
  // how long the failed wait took is unknown and the remaining time the
  // caller passed in may be stale. The next pump recomputes the remaining
  // deadline and uses the bounded Sleep.
  ReturnWithoutWait,
};

// Windows-only, OPTIONAL performance mechanism for platformPump()'s idle wait.
//
// The existing idle delay, Sleep(min(remaining, 5 ms)), is quantized by the
// system timer resolution (commonly 15.625 ms), so a helper reply was only
// observed up to ~15 ms after it arrived. This one session-owned, unnamed,
// non-inheritable, high-resolution, synchronization (auto-reset) waitable
// timer bounds that idle delay to ~1 ms instead -- without any global timer
// resolution request (no timeBeginPeriod / NtSetTimerResolution), APC
// callback, periodic arming, extra thread, busy polling, or infinite wait.
// The OS may still wake the thread later than requested: no real-time or
// before-deadline wake-up guarantee is implied.
//
// Compatibility-preserving fallback (owner-approved Policy B): the timer is
// never a correctness, security, or startup dependency. If it cannot be
// created (e.g. an OS without CREATE_WAITABLE_TIMER_HIGH_RESOLUTION), or if
// arming it fails, a wait on it fails or returns an unexpected outcome, or
// kMaxConsecutiveIdleTimerTimeouts waits in a row time out, the session keeps
// working with the existing bounded Sleep for the rest of its lifetime. The fallback changes
// ONLY how the idle delay is served: protocol validation, frame integrity
// checks, request/result correlation, frame acknowledgement validation,
// timeout enforcement, lifecycle cleanup, and recovery policy are untouched,
// because every deadline check stays in the caller's loop. Limitation: no
// runtime diagnostic reports that the fallback is active (no new diagnostic
// contract is introduced); a fallen-back session simply observes helper
// output with the previous, coarser idle latency.
//
// Ownership: owns no child-process, pipe, or writer-thread HANDLE and is
// never transferred to the durable cleanup registry; its lifetime is bounded
// by the session's HelperSessionHandles. Created at most once per session,
// before launch (never per frame). Released exactly once: by disable(), by
// stop() / the emergency ownership path (release(), idempotent), or by the
// destructor as a backstop. All members are noexcept and allocation-free.
// Used only from the session's single calling thread.
class IdleWaitTimer {
 public:
  IdleWaitTimer() = default;
  IdleWaitTimer(const IdleWaitTimer&) = delete;
  IdleWaitTimer& operator=(const IdleWaitTimer&) = delete;
  ~IdleWaitTimer() { release(); }

  // One-shot: only the first call may create the timer, so a disabled timer
  // is never re-created. Returns false (no HANDLE held) on any failure;
  // callers treat that as "use the existing bounded Sleep".
  bool create() noexcept {
    if (createAttempted_) {
      return handle_ != nullptr;
    }
    createAttempted_ = true;
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    const int fault = g_idleTimerFault.load();
    if (fault == 1 || fault == 2) {  // CreateFailure / UnsupportedHighResolution
      g_idleTimerCreateFailures.fetch_add(1);
      return false;
    }
#endif
    // Null security attributes: the HANDLE is not inheritable (child
    // inheritance is additionally restricted to an explicit handle list in
    // platformLaunch). Unnamed. Minimum access: arm/cancel + wait.
    HANDLE created = CreateWaitableTimerExW(
        nullptr, nullptr, CREATE_WAITABLE_TIMER_HIGH_RESOLUTION,
        TIMER_MODIFY_STATE | SYNCHRONIZE);
    if (created == nullptr) {
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
      g_idleTimerCreateFailures.fetch_add(1);
#endif
      return false;
    }
    handle_ = created;
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    g_idleTimerCreated.fetch_add(1);
#endif
    return true;
  }

  // One bounded idle wait: arms a relative, non-periodic kIdleTimerDueMs
  // timer and waits on it for at most min(remainingMs, kIdleWaitBoundMs).
  // Requires remainingMs > 0 (the caller's remaining deadline; >= 1 ms, so
  // the 1 ms due time never exceeds it).
  IdleWaitResult wait(int remainingMs) noexcept {
    if (handle_ == nullptr || remainingMs <= 0) {
      return IdleWaitResult::UseFallbackSleep;
    }
    LARGE_INTEGER dueTime;
    dueTime.QuadPart = -kIdleTimerDueMs * 10000;  // relative, 100 ns units
    bool armed = true;
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    if (g_idleTimerFault.load() == 3) {  // ArmFailure
      armed = false;
    }
#endif
    if (armed &&
        !SetWaitableTimer(handle_, &dueTime, 0, nullptr, nullptr, FALSE)) {
      armed = false;
    }
    if (!armed) {
      // No wait was performed, so the caller's remaining time is still
      // current: the existing bounded Sleep serves this pump.
      disable();
      return IdleWaitResult::UseFallbackSleep;
    }
    const DWORD boundMs = static_cast<DWORD>(remainingMs) < kIdleWaitBoundMs
        ? static_cast<DWORD>(remainingMs)
        : kIdleWaitBoundMs;
    DWORD status = WAIT_FAILED;
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    g_idleTimerWaits.fetch_add(1);
    // Injected outcomes return immediately (no wait is performed), which is
    // the worst case for hot-loop protection.
    const int fault = g_idleTimerFault.load();
    if (fault == 4) {         // WaitFailure
      status = WAIT_FAILED;
    } else if (fault == 5) {  // WaitTimeout
      status = WAIT_TIMEOUT;
    } else if (fault == 6) {  // UnexpectedWaitOutcome
      status = WAIT_ABANDONED;
    } else if (fault == 7) {  // InjectedWaitSignalled (deterministic success)
      status = WAIT_OBJECT_0;
    } else {
      status = WaitForSingleObject(handle_, boundMs);
    }
#else
    status = WaitForSingleObject(handle_, boundMs);
#endif
    if (status == WAIT_OBJECT_0) {
      consecutiveTimeouts_ = 0;
      return IdleWaitResult::Waited;  // auto-reset: the signal was consumed
    }
    if (status == WAIT_TIMEOUT) {
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
      g_idleTimerTimeouts.fetch_add(1);
#endif
      // An isolated timeout is not a malfunction: the bounded wait can
      // legitimately expire first (always plausible when the remaining
      // deadline makes the bound ~1-2 ms, and observed sporadically even
      // with the full 5 ms bound, e.g. during child startup). Disabling on a
      // single timeout would silently forfeit the optimization for a long
      // session, so only kMaxConsecutiveIdleTimerTimeouts timeouts in a row
      // (what a timer that never fires produces) disable it. Otherwise the
      // timer is disarmed and any signal that raced the timeout is consumed
      // (zero-timeout, non-blocking), so no stale signal can end a later
      // wait early; if either call fails, the timer is disabled instead.
      if (++consecutiveTimeouts_ >= kMaxConsecutiveIdleTimerTimeouts ||
          !CancelWaitableTimer(handle_) ||
          WaitForSingleObject(handle_, 0) == WAIT_FAILED) {
        disable();
      }
      // Time was consumed by the bounded wait: never Sleep again in this
      // pump; the caller's deadline loop re-checks first.
      return IdleWaitResult::Waited;
    }
    // WAIT_FAILED, or any outcome a timer wait should never produce.
    disable();
    return IdleWaitResult::ReturnWithoutWait;
  }

  // Idempotent: closes the HANDLE at most once. Closing the only HANDLE
  // destroys the timer object, cancelling any pending expiry, so no stale
  // signal can survive it. CloseHandle's result is not actionable here: the
  // HANDLE is dropped either way and can never be closed twice.
  void release() noexcept {
    if (handle_ != nullptr) {
      (void)CloseHandle(handle_);
      handle_ = nullptr;
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
      g_idleTimerClosed.fetch_add(1);
#endif
    }
  }

 private:
  // Session-level disable after a timer failure: releases the timer, so all
  // later pumps of this session use the existing bounded Sleep and no failing
  // timer operation can repeat.
  void disable() noexcept {
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    g_idleTimerDisables.fetch_add(1);
#endif
    release();
  }

  HANDLE handle_ = nullptr;
  bool createAttempted_ = false;
  int consecutiveTimeouts_ = 0;
};

// Durable registry entry that owns a Windows child process whose bounded
// TerminateProcess + exit-wait timed out during shutdown. It retains a phase:
// when the transferring TerminateProcess request was NOT confirmed delivered,
// poll() re-issues TerminateProcess (a wait alone can never resolve a child
// that was never successfully asked to die); when it was delivered, poll()
// only waits. Either way the exit is confirmed before the handles are closed.
// Never a partial close: both handles are released together, exactly once,
// only on confirmed exit. WAIT_FAILED never releases ownership.
//
// v0.13.0 (#534 final-ownership hardening): allocated and fully constructed
// BEFORE any child exists (see platformLaunch) -- it begins owning no live
// HANDLEs and adopts the real process/thread pair, noexcept, the instant
// CreateProcess succeeds. This is what removes the historical contradiction:
// there is no window, after the child has been created, where forming this
// entry could still fail -- an unresolved shutdown can ALWAYS commit this
// already-fully-formed entry with no further allocation.
class ProcessHandleCleanup : public PendingCleanup {
 public:
  ProcessHandleCleanup() : PendingCleanup(CleanupKind::ChildProcess) {}

  ProcessHandleCleanup(const ProcessHandleCleanup&) = delete;
  ProcessHandleCleanup& operator=(const ProcessHandleCleanup&) = delete;

  // Adopts the real process/thread HANDLE pair. Never throws (plain
  // assignments plus an atomic increment): must be safely callable the
  // instant CreateProcess succeeds, whether or not this entry ever ends up
  // committed to the registry.
  void adopt(
      HANDLE processHandle, HANDLE threadHandle,
      bool terminationDelivered) noexcept {
    processHandle_ = processHandle;
    threadHandle_ = threadHandle;
    terminationDelivered_ = terminationDelivered;
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    g_durableChildProcessHandleCount.fetch_add(1, std::memory_order_acq_rel);
#endif
  }

  ~ProcessHandleCleanup() override {
    if (processHandle_ != nullptr) {
      if (!terminationDelivered_) {
        TerminateProcess(processHandle_, 1);  // teardown last resort
      }
      WaitForSingleObject(processHandle_, 2000);
      closeHandleOnce(processHandle_);
      closeHandleOnce(threadHandle_);
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
      g_durableChildProcessHandleCount.fetch_sub(
          1, std::memory_order_acq_rel);
#endif
    }
  }

  bool poll() override {
    if (processHandle_ == nullptr) {
      return true;
    }
    if (!terminationDelivered_) {
      // The transferring TerminateProcess request failed / was unconfirmed:
      // retry it so this entry is actionable. Harmless if the process is
      // already gone; the wait below is the actual release confirmation.
      if (TerminateProcess(processHandle_, 1)) {
        terminationDelivered_ = true;
      }
    }
    const DWORD waitResult = WaitForSingleObject(processHandle_, 0);
    if (waitResult == WAIT_OBJECT_0) {
      closeHandleOnce(processHandle_);
      closeHandleOnce(threadHandle_);
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
      g_durableChildProcessHandleCount.fetch_sub(
          1, std::memory_order_acq_rel);
#endif
      return true;
    }
    // WAIT_TIMEOUT (still running) or WAIT_FAILED (ambiguous): retain
    // ownership and retry on a later poll. WAIT_FAILED must never release.
    return false;
  }

 private:
  HANDLE processHandle_ = nullptr;
  HANDLE threadHandle_ = nullptr;
  bool terminationDelivered_ = false;
};

// v0.16.0 Phase E / E0c-W (Phase C-R2 §3.2, OD-8): the process-lifetime
// Windows Job holder. A namespace-scope object that nothing uses during
// static initialization, and its destructor never touches the HANDLE: once published,
// the Job HANDLE is never closed, duplicated, made inheritable, or passed to
// a child, so the kernel closes it -- the last handle -- only when Native
// Core terminates, which terminates every associated process
// (KILL_ON_JOB_CLOSE). The mutex serializes preparation, so concurrent
// callers can never create two process-lifetime jobs; the decision is made
// exactly once (Ready or Unavailable) and is immutable afterwards.
struct WindowsJobHolder {
  std::mutex mutex;
  HANDLE job = nullptr;  // non-null only while status == Ready
  WindowsJobContainmentStatus status = WindowsJobContainmentStatus::NotPrepared;
};

WindowsJobHolder g_windowsJobHolder;

// The published Job HANDLE, or nullptr unless the holder is Ready. The value
// is immutable once published; the lock only orders the read after the
// publication.
HANDLE windowsJobHandleIfReady() noexcept {
  std::lock_guard<std::mutex> lock(g_windowsJobHolder.mutex);
  return g_windowsJobHolder.status == WindowsJobContainmentStatus::Ready
      ? g_windowsJobHolder.job
      : nullptr;
}

}  // namespace

WindowsJobContainmentStatus prepareWindowsJobContainment() noexcept {
  std::lock_guard<std::mutex> lock(g_windowsJobHolder.mutex);
  if (g_windowsJobHolder.status != WindowsJobContainmentStatus::NotPrepared) {
    return g_windowsJobHolder.status;  // decided once; never re-prepared
  }
  // From here every exit decides the status; nothing is published unless
  // every step succeeded.
  g_windowsJobHolder.status = WindowsJobContainmentStatus::Unavailable;
#if defined(PROC_THREAD_ATTRIBUTE_JOB_LIST)
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  const int setupFault = g_nextWindowsJobSetupFault.exchange(0);
#endif
  HANDLE job = nullptr;
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  if (setupFault != 1) {  // CreateFailure: the call is not made
    g_winJobCreateCalls.fetch_add(1);
    job = CreateJobObjectW(nullptr, nullptr);
  }
#else
  // Null security attributes: the HANDLE is not inheritable. Unnamed: no
  // other process can open it by name.
  job = CreateJobObjectW(nullptr, nullptr);
#endif
  if (job == nullptr) {
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    g_winJobPreparationFailures.fetch_add(1);
#endif
    return g_windowsJobHolder.status;
  }
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
  // Exactly KILL_ON_JOB_CLOSE: no BREAKAWAY_OK, no SILENT_BREAKAWAY_OK, and
  // no UI restriction (which would also prevent nesting in a host job).
  limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
  BOOL limited = SetInformationJobObject(
      job, JobObjectExtendedLimitInformation, &limits, sizeof(limits));
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  if (setupFault == 2) {  // LimitFailure: the real job exists; report failure
    limited = FALSE;
  }
#endif
  if (!limited) {
    // Partial preparation: close the only handle (no process was ever
    // associated with this job) and publish nothing.
    CloseHandle(job);
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    g_winPartialJobHandlesClosed.fetch_add(1);
    g_winJobPreparationFailures.fetch_add(1);
#endif
    return g_windowsJobHolder.status;
  }
  g_windowsJobHolder.job = job;
  g_windowsJobHolder.status = WindowsJobContainmentStatus::Ready;
#endif  // PROC_THREAD_ATTRIBUTE_JOB_LIST (otherwise: Unavailable, fail closed)
  return g_windowsJobHolder.status;
}

WindowsJobContainmentStatus windowsJobContainmentStatus() noexcept {
  std::lock_guard<std::mutex> lock(g_windowsJobHolder.mutex);
  return g_windowsJobHolder.status;
}

namespace {

// Defined below; used by platformLaunch's post-create verification failure.
ChildCleanupOutcome platformForceTerminate(
    HelperSessionHandles& handles, int deadlineMs);
void platformReleaseChildProcess(HelperSessionHandles& handles);
bool transferChildProcessToRegistry(
    HelperSessionHandles& handles, bool terminationDelivered);

}  // namespace

struct HelperSessionHandles {
  HANDLE childStdinWrite = nullptr;
  HANDLE childStdoutRead = nullptr;
  HANDLE childStderrRead = nullptr;
  // v0.13.0 (#534): parent's write end of the private frame pipe. Only
  // non-null when the session was launched with enableFrameTransport = true.
  HANDLE frameWrite = nullptr;
  HANDLE process = nullptr;
  HANDLE thread = nullptr;
  bool launched = false;
  // v0.16.0 Phase E / E6-D (Phase D-R2 section 4.2): set by platformLaunch
  // only for a contained launch whose created child's Job membership was not
  // verified; compromiseWitness only when that child's release was not
  // confirmed either (ContainmentCompromise). The witness is process-lifetime
  // storage; this session confirms it only on its own confirmed exit of the
  // directly owned child, and the registry entry it was attached to confirms
  // it only on that entry's confirmed release.
  bool membershipUnverified = false;
  // E6-D-R1 (F01): affirmative membership evidence for a contained child.
  // Windows: IsProcessInJob succeeded and reported membership, before READY.
  bool membershipAffirmed = false;
  CompromisedChildWitness* compromiseWitness = nullptr;
  // v0.13.0 (#534 final-ownership hardening): this session's pre-launch-
  // prepared child-cleanup fallback (see platformLaunch). Its entry is
  // non-null and unadopted (no live HANDLEs) for the whole
  // span between successful pre-launch preparation and either a confirmed
  // clean release (platformReleaseChildProcess resets it) or an unresolved
  // commit (transferChildProcessToRegistry moves it into the registry).
  PreparedChildFallback<ProcessHandleCleanup> childFallback;
  // Session-owned optional idle-wait timer (see IdleWaitTimer). Independent
  // of child-process, pipe, writer-thread, and registry ownership.
  IdleWaitTimer idleTimer;
};

namespace {

std::string quoteArgument(const std::string& value) {
  return "\"" + value + "\"";
}

// Durable registry entry that owns a Windows frame-writer operation whose
// completion could not be confirmed within platformWriteFrame's bounded
// cancellation sequence. Unlike the writer thread's own execution context
// (see FrameWriterThreadContext below, which the running thread owns
// independently and frees itself), this entry is allocated and fully
// constructed BEFORE the writer thread is even started (see
// platformWriteFrame) -- it begins with no live thread HANDLE
// (threadHandle_ == nullptr) and adopts one, noexcept, the instant
// _beginthreadex succeeds. This removes the historical contradiction: there
// is no window, after the thread has started, where forming this entry could
// still fail -- so an unconfirmed write can ALWAYS commit this
// already-fully-formed entry with no further allocation and no further
// HANDLE duplication. It never owns a std::thread and never calls join(): it
// only ever waits on, and closes, a plain adopted HANDLE, so there is
// nothing for it to detach either. It holds its OWN shared_ptr copies of the
// shared completion state and packet buffer (separate from the writer's own
// independent copies), released only when this entry itself resolves or is
// destroyed -- never touching session-owned memory.
class ThreadOwnedWriterCleanup : public PendingCleanup {
 public:
  ThreadOwnedWriterCleanup(
      std::shared_ptr<FrameWriteOperationState> state,
      std::shared_ptr<std::vector<std::uint8_t>> buffer)
      : PendingCleanup(CleanupKind::Writer),
        state_(std::move(state)), buffer_(std::move(buffer)) {}

  ThreadOwnedWriterCleanup(const ThreadOwnedWriterCleanup&) = delete;
  ThreadOwnedWriterCleanup& operator=(const ThreadOwnedWriterCleanup&) =
      delete;

  // Adopts the just-started writer thread's owned HANDLE. Never throws (a
  // plain assignment plus an atomic increment): must be safely callable the
  // instant _beginthreadex succeeds, whether or not this entry ever ends up
  // committed to the registry.
  void adoptThreadHandle(HANDLE handle) noexcept {
    threadHandle_ = handle;
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    g_durableWriterThreadHandleCount.fetch_add(1, std::memory_order_acq_rel);
#endif
  }

  ~ThreadOwnedWriterCleanup() override {
    if (threadHandle_ == nullptr) {
      return;  // never adopted (setup failed before/without a thread start)
    }
    // Process-teardown-only last resort: NEVER reached from
    // platformWriteFrame's own return path (poll(), invoked only after an
    // externally-confirmed WAIT_OBJECT_0, is what that path depends on --
    // see finalizeConfirmedCompletion / registry.commit() there). No
    // std::thread is ever involved here, so there is no join() to call and
    // nothing to detach; CloseHandle() never blocks regardless of whether
    // the writer has actually exited.
    CancelSynchronousIo(threadHandle_);
    DWORD waitResult = WaitForSingleObject(threadHandle_, 2000);
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    // Test-only, one-shot: overrides ONLY this exact teardown wait's
    // observed result, so the "otherwise" branch below is exercisable
    // deterministically without a real timing race and without ever leaving
    // a genuinely-blocked thread running past a test.
    if (g_forceNextWriterTeardownWaitUnconfirmed.exchange(
            false, std::memory_order_acq_rel)) {
      waitResult = WAIT_TIMEOUT;
    }
#endif
    if (waitResult == WAIT_OBJECT_0) {
      // Confirmed: the writer thread has conclusively exited (and already
      // freed its own independent FrameWriterThreadContext). Ordinary
      // confirmed release.
      CloseHandle(threadHandle_);
    } else {
      // Unconfirmed (still running, WAIT_FAILED, or the injected test
      // override): do not join (there is none), do not wait a second time.
      // CloseHandle only drops OUR reference to the thread -- it never
      // blocks and never affects the writer's continued execution. The
      // writer owns its own independent FrameWriterThreadContext and will
      // free it itself whenever it eventually finishes, entirely
      // independent of this entry's lifetime, so releasing ONLY this
      // entry's own state_/buffer_ references below never frees memory the
      // writer might still be touching. Process teardown is relied on for
      // any execution that outlives this point.
      CloseHandle(threadHandle_);
    }
    threadHandle_ = nullptr;
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    g_durableWriterThreadHandleCount.fetch_sub(1, std::memory_order_acq_rel);
#endif
    state_.reset();
    buffer_.reset();
  }

  bool poll() override {
    if (threadHandle_ == nullptr) {
      return true;  // already resolved (defensive; entry is dropped on resolve)
    }
    if (WaitForSingleObject(threadHandle_, 0) == WAIT_OBJECT_0) {
      // Confirmed exited: CloseHandle is bounded/instantaneous (it never
      // blocks), dominated by the WAIT_OBJECT_0 result just observed for
      // this exact thread. The writer already closed its own duplicated
      // pipe handle and released its own independent context before
      // terminating.
      CloseHandle(threadHandle_);
      threadHandle_ = nullptr;
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
      g_durableWriterThreadHandleCount.fetch_sub(
          1, std::memory_order_acq_rel);
#endif
      state_.reset();
      buffer_.reset();
      return true;
    }
    // Still running: actively re-cancel the writer's pending synchronous
    // write so this entry is ACTIONABLE, not merely observational. (The
    // writer is also unblocked whenever the session terminates the child,
    // which closes the pipe's only reader; either way it will exit.) Return
    // false without re-checking, so a poll that issues a fresh cancel never
    // also reports resolution in the same call -- keeping the cross-session
    // reservation rejection deterministic. A later poll observes the exited
    // thread and reaps it.
    CancelSynchronousIo(threadHandle_);
    return false;
  }

 private:
  HANDLE threadHandle_ = nullptr;
  std::shared_ptr<FrameWriteOperationState> state_;
  std::shared_ptr<std::vector<std::uint8_t>> buffer_;
};

// Builds a private, per-launch child environment block: a copy of the
// parent's current environment with LVK_FRAME_PIPE_HANDLE appended. The
// parent process's own environment (SetEnvironmentVariable) is never
// touched, and the numeric handle value is never printed to any log/stderr
// string -- it only ever exists in this one-shot CreateProcessA argument.
std::vector<char> buildChildEnvironmentWithFrameHandle(HANDLE frameReadHandle) {
  std::vector<char> block;
  LPCH environmentStrings = GetEnvironmentStringsA();
  if (environmentStrings != nullptr) {
    const char* cursor = environmentStrings;
    while (*cursor != '\0') {
      const std::size_t length = std::strlen(cursor);
      block.insert(block.end(), cursor, cursor + length + 1);
      cursor += length + 1;
    }
    FreeEnvironmentStringsA(environmentStrings);
  }
  const std::string frameVariable =
      "LVK_FRAME_PIPE_HANDLE=" +
      std::to_string(reinterpret_cast<std::intptr_t>(frameReadHandle));
  block.insert(block.end(), frameVariable.begin(), frameVariable.end());
  block.push_back('\0');
  block.push_back('\0');  // final double-null terminator
  return block;
}

// Launches the child with STARTUPINFOEX + PROC_THREAD_ATTRIBUTE_HANDLE_LIST so
// ONLY the intended stdio (+ frame, when enabled) handles are inheritable.
// Every setup call is checked and every partial-failure path closes exactly
// what it created.
//
// v0.16.0 Phase E / E0c-W: under HelperLaunchContainment::WindowsJobObject
// the same attribute list also carries PROC_THREAD_ATTRIBUTE_JOB_LIST with
// the holder's Job HANDLE (two attributes instead of one), so the child is
// associated with the job by CreateProcess itself; the Job HANDLE is never
// in HANDLE_LIST and is not inherited. After CreateProcess succeeds,
// IsProcessInJob must succeed and report membership. Every contained failure
// fails closed: no retry without JOB_LIST, no CREATE_SUSPENDED assignment,
// no CREATE_BREAKAWAY_FROM_JOB, no downgrade. The None path is unchanged.
LaunchResult platformLaunch(
    HelperSessionHandles& handles,
    const HelperSessionConfig& config,
    const std::vector<std::string>& arguments,
    std::uint32_t generation) {
  const bool enableFrameTransport = config.enableFrameTransport;
  const bool contained =
      config.launchContainment == HelperLaunchContainment::WindowsJobObject;
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  g_winLaunches.fetch_add(1);
  const int attributeListFault = consumeLaneScopedFault(
      g_nextWindowsAttributeListFault, config.transportLane);
#endif

  // The Job HANDLE is read once; it is immutable after publication. A
  // contained request without a Ready holder never reaches a child.
  HANDLE containmentJob = nullptr;
  if (contained) {
    containmentJob = windowsJobHandleIfReady();
    if (containmentJob == nullptr) {
      return LaunchResult::FailedBeforeChild;
    }
  }

  // v0.13.0 (#534 final-ownership hardening): reserve durable-registry
  // capacity and pre-allocate the platform cleanup entry BEFORE any child
  // exists, so an unresolved shutdown can always commit it (adopt + commit,
  // both noexcept/non-throwing -- see transferChildProcessToRegistry) with no
  // allocation-failure corner left at destruction time. Failure here means
  // launch fails closed before any pipe/CreateProcess activity: no child, no
  // reservation left outstanding.
  auto& registry = HelperProcessCleanupRegistry::instance();
  PreparedChildFallback<ProcessHandleCleanup> fallback{
      registry.reserveChildFallback(config.transportLane, generation), nullptr};
  if (!fallback.reservation) {
    return LaunchResult::FailedBeforeChild;
  }
  try {
    fallback.entry = std::make_unique<ProcessHandleCleanup>();
  } catch (...) {
    return LaunchResult::FailedBeforeChild;
  }

  SECURITY_ATTRIBUTES securityAttributes{};
  securityAttributes.nLength = sizeof(securityAttributes);
  securityAttributes.bInheritHandle = TRUE;
  securityAttributes.lpSecurityDescriptor = nullptr;

  HANDLE stdinRead = nullptr;
  HANDLE stdinWrite = nullptr;
  HANDLE stdoutRead = nullptr;
  HANDLE stdoutWrite = nullptr;
  HANDLE stderrRead = nullptr;
  HANDLE stderrWrite = nullptr;
  HANDLE frameRead = nullptr;
  HANDLE frameWrite = nullptr;

  const auto closeAllPipes = [&]() {
    closeHandleOnce(stdinRead);
    closeHandleOnce(stdinWrite);
    closeHandleOnce(stdoutRead);
    closeHandleOnce(stdoutWrite);
    closeHandleOnce(stderrRead);
    closeHandleOnce(stderrWrite);
    closeHandleOnce(frameRead);
    closeHandleOnce(frameWrite);
  };

  if (!CreatePipe(&stdinRead, &stdinWrite, &securityAttributes, 0)) {
    return LaunchResult::FailedBeforeChild;
  }
  if (!CreatePipe(&stdoutRead, &stdoutWrite, &securityAttributes, 0)) {
    closeAllPipes();
    return LaunchResult::FailedBeforeChild;
  }
  if (!CreatePipe(&stderrRead, &stderrWrite, &securityAttributes, 0)) {
    closeAllPipes();
    return LaunchResult::FailedBeforeChild;
  }
  if (enableFrameTransport &&
      !CreatePipe(&frameRead, &frameWrite, &securityAttributes, 0)) {
    closeAllPipes();
    return LaunchResult::FailedBeforeChild;
  }

  // The parent's own ends must not be inherited by the child; the child-side
  // ends must be inheritable and are enumerated explicitly below.
  if (!SetHandleInformation(stdinWrite, HANDLE_FLAG_INHERIT, 0) ||
      !SetHandleInformation(stdoutRead, HANDLE_FLAG_INHERIT, 0) ||
      !SetHandleInformation(stderrRead, HANDLE_FLAG_INHERIT, 0) ||
      !SetHandleInformation(
          stdinRead, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) ||
      !SetHandleInformation(
          stdoutWrite, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) ||
      !SetHandleInformation(
          stderrWrite, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT)) {
    closeAllPipes();
    return LaunchResult::FailedBeforeChild;
  }
  if (enableFrameTransport &&
      (!SetHandleInformation(frameWrite, HANDLE_FLAG_INHERIT, 0) ||
       !SetHandleInformation(
           frameRead, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT))) {
    closeAllPipes();
    return LaunchResult::FailedBeforeChild;
  }

  // Build a proc-thread attribute list restricting inheritance to exactly the
  // intended child handles (three stdio, plus the frame-read end when frame
  // transport is enabled). E0c-W: a contained launch adds JOB_LIST, so its
  // list holds two attributes; the None path keeps exactly one.
  const DWORD attributeCount = contained ? 2 : 1;
  SIZE_T attributeListSize = 0;
  InitializeProcThreadAttributeList(nullptr, attributeCount, 0, &attributeListSize);
  std::vector<char> attributeListBuffer(attributeListSize);
  auto* attributeList =
      reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(attributeListBuffer.data());
  BOOL listInitialized = InitializeProcThreadAttributeList(
      attributeList, attributeCount, 0, &attributeListSize);
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  if (listInitialized && attributeListFault == 1) {  // InitializeFailure
    DeleteProcThreadAttributeList(attributeList);
    listInitialized = FALSE;
  }
#endif
  if (!listInitialized) {
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    g_winAttributeListFailures.fetch_add(1);
#endif
    closeAllPipes();
    return LaunchResult::FailedBeforeChild;
  }

  std::vector<HANDLE> inheritedHandles = {stdinRead, stdoutWrite, stderrWrite};
  if (enableFrameTransport) {
    inheritedHandles.push_back(frameRead);
  }
  BOOL handleListSet = UpdateProcThreadAttribute(
      attributeList, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
      inheritedHandles.data(),
      inheritedHandles.size() * sizeof(HANDLE), nullptr, nullptr);
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  if (attributeListFault == 2) {  // HandleListFailure
    handleListSet = FALSE;
  }
#endif
  if (!handleListSet) {
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    g_winAttributeListFailures.fetch_add(1);
#endif
    DeleteProcThreadAttributeList(attributeList);
    closeAllPipes();
    return LaunchResult::FailedBeforeChild;
  }

  // E0c-W: the JOB_LIST backing storage lives in this scope, i.e. until after
  // CreateProcessA returns and the list is deleted.
  HANDLE jobList[1] = {containmentJob};
  bool jobListInAttributeList = false;
  if (contained) {
#if defined(PROC_THREAD_ATTRIBUTE_JOB_LIST)
    BOOL jobListSet = UpdateProcThreadAttribute(
        attributeList, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST, jobList,
        sizeof(jobList), nullptr, nullptr);
#else
    (void)jobList;
    BOOL jobListSet = FALSE;  // no JOB_LIST in this SDK: fail closed
#endif
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    if (attributeListFault == 3) {  // JobListFailure
      jobListSet = FALSE;
    }
#endif
    if (!jobListSet) {
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
      g_winAttributeListFailures.fetch_add(1);
#endif
      // Never retried without JOB_LIST and never downgraded.
      DeleteProcThreadAttributeList(attributeList);
      closeAllPipes();
      return LaunchResult::FailedBeforeChild;
    }
    jobListInAttributeList = true;
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    g_winJobListApplied.fetch_add(1);
#endif
  }
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  if (contained) {
    g_winContainedLaunches.fetch_add(1);
    if (!jobListInAttributeList) {
      g_winContainedCreateWithoutJobList.fetch_add(1);
    }
  }
  g_winLastAttributeCount.store(static_cast<long long>(attributeCount));
  g_winLastHandleListEntries.store(
      static_cast<long long>(inheritedHandles.size()));
  for (const HANDLE inherited : inheritedHandles) {
    if (containmentJob != nullptr && inherited == containmentJob) {
      g_winJobHandleInHandleList.fetch_add(1);
    }
  }
#endif
  (void)jobListInAttributeList;

  STARTUPINFOEXA startupInfo{};
  startupInfo.StartupInfo.cb = sizeof(STARTUPINFOEXA);
  startupInfo.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
  startupInfo.StartupInfo.hStdInput = stdinRead;
  startupInfo.StartupInfo.hStdOutput = stdoutWrite;
  startupInfo.StartupInfo.hStdError = stderrWrite;
  startupInfo.lpAttributeList = attributeList;

  std::string commandLine = quoteArgument(config.executablePath);
  for (const std::string& argument : arguments) {
    commandLine += " ";
    commandLine += quoteArgument(argument);
  }
  std::vector<char> commandLineBuffer(commandLine.begin(), commandLine.end());
  commandLineBuffer.push_back('\0');

  // The frame handle (when present) is communicated only through a private,
  // per-launch child environment block -- never argv, never a log/diagnostic
  // string. lpEnvironment stays nullptr (child inherits the parent's
  // environment as-is) when frame transport is off, exactly like #533.
  std::vector<char> childEnvironment;
  LPVOID environmentBlock = nullptr;
  if (enableFrameTransport) {
    childEnvironment = buildChildEnvironmentWithFrameHandle(frameRead);
    environmentBlock = childEnvironment.data();
  }

  PROCESS_INFORMATION processInfo{};
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  volatile long* const launchPhase =
      contained ? g_windowsLaunchPhaseObserver.load() : nullptr;
  if (launchPhase != nullptr) {
    InterlockedIncrement(launchPhase + 1);  // attempt sequence first
    InterlockedExchange(launchPhase, 1);
  }
#endif
  const BOOL launched = CreateProcessA(
      nullptr, commandLineBuffer.data(), nullptr, nullptr, TRUE,
      EXTENDED_STARTUPINFO_PRESENT, environmentBlock, nullptr,
      &startupInfo.StartupInfo, &processInfo);
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  if (launchPhase != nullptr) {
    InterlockedExchange(launchPhase, 2);
  }
#endif

  DeleteProcThreadAttributeList(attributeList);

  // The child now owns its ends; the parent closes the child-side handles.
  closeHandleOnce(stdinRead);
  closeHandleOnce(stdoutWrite);
  closeHandleOnce(stderrWrite);
  if (enableFrameTransport) {
    closeHandleOnce(frameRead);
  }

  if (!launched) {
    // CreateProcess failed: no child process was created, so there is no
    // child ownership to release or transfer. E0c-W: this includes a
    // contained launch whose job assignment the system rejected (for
    // example a restrictive host job); it is never retried without JOB_LIST.
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    g_winCreateProcessFailures.fetch_add(1);
#endif
    closeHandleOnce(stdinWrite);
    closeHandleOnce(stdoutRead);
    closeHandleOnce(stderrRead);
    closeHandleOnce(frameWrite);
    return LaunchResult::FailedBeforeChild;
  }

  if (contained) {
    // E0c-W post-create verification (Phase C-R2 §3.2, §3.3): both the call
    // and the membership are required. Requested assignment (JOB_LIST) is
    // never treated as confirmed membership.
    BOOL inJob = FALSE;
    BOOL queried = IsProcessInJob(processInfo.hProcess, containmentJob, &inJob);
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    switch (consumeLaneScopedFault(
        g_nextWindowsJobMembershipFault, config.transportLane)) {
      case 1:  // QueryFailure
        queried = FALSE;
        break;
      case 2:  // NotInJob
        queried = TRUE;
        inJob = FALSE;
        break;
      default:
        break;
    }
    if (!queried) {
      g_winMembershipQueryFailures.fetch_add(1);
    } else if (inJob != TRUE) {
      g_winMembershipNotInJob.fetch_add(1);
    }
#endif
    if (!queried || inJob != TRUE) {
      // Ambiguous containment of a created child. The session-local handles
      // take ownership first, so the child is never held only by a local
      // variable; then the existing bounded termination confirms its exit,
      // otherwise the prepared registry entry adopts it. READY is never
      // awaited and the launch fails closed. No mode switch.
      handles.process = processInfo.hProcess;
      handles.thread = processInfo.hThread;
      handles.childFallback = std::move(fallback);
      handles.membershipUnverified = true;
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
      armLaunchFailureCleanupTimeoutForTest(config.transportLane);
#endif
      const ChildCleanupOutcome outcome =
          platformForceTerminate(handles, kDefaultChildCleanupDeadlineMs);
      closeHandleOnce(stdinWrite);
      closeHandleOnce(stdoutRead);
      closeHandleOnce(stderrRead);
      closeHandleOnce(frameWrite);
      if (childOwnershipReleased(outcome)) {
        // Confirmed exit (WAIT_OBJECT_0): close both handles and release the
        // unused fallback reservation.
        platformReleaseChildProcess(handles);
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
        g_winVerificationFailuresReleased.fetch_add(1);
#endif
        return LaunchResult::FailedChildReleased;
      }
      // E6-D (Phase D-R2 section 4.2): unverified membership and unconfirmed
      // release is ContainmentCompromise. The process integrity latch is
      // stored (release) and this exact child's witness is attached to its
      // prepared entry before the entry can be committed, so the registry's
      // confirmation can never precede the attachment.
      handles.compromiseWitness = recordContainmentCompromise();
      handles.childFallback.entry->attachCompromiseWitness(
          handles.compromiseWitness);
      if (transferChildProcessToRegistry(
              handles, terminationConfirmedDelivered(outcome))) {
        // The registry entry now owns both handles; nothing is closed here.
        platformReleaseChildProcess(handles);
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
        g_winVerificationFailuresTransferred.fetch_add(1);
#endif
        return LaunchResult::FailedOwnershipTransferred;
      }
      // Not reachable with a prepared entry (the transfer is infallible), but
      // never drop the child: the session keeps sole ownership and stop()
      // resolves it through the existing sequence.
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
      g_winVerificationFailuresUnconfirmed.fetch_add(1);
#endif
      handles.launched = true;
      return LaunchResult::FailedOwnershipUnconfirmed;
    }
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    g_winMembershipVerified.fetch_add(1);
#endif
    // E6-D-R1 (F01): affirmative membership evidence, before READY.
    handles.membershipAffirmed = true;
  }

  handles.childStdinWrite = stdinWrite;
  handles.childStdoutRead = stdoutRead;
  handles.childStderrRead = stderrRead;
  handles.frameWrite = frameWrite;
  handles.process = processInfo.hProcess;
  handles.thread = processInfo.hThread;
  handles.launched = true;
  handles.childFallback = std::move(fallback);
  return LaunchResult::Launched;
}

bool platformWriteAll(
    HelperSessionHandles& handles, const char* data, std::size_t length) {
  if (handles.childStdinWrite == nullptr) {
    return false;
  }
  std::size_t written = 0;
  while (written < length) {
    DWORD chunk = 0;
    const DWORD toWrite = static_cast<DWORD>(length - written);
    if (!WriteFile(
            handles.childStdinWrite, data + written, toWrite, &chunk, nullptr) ||
        chunk == 0) {
      return false;
    }
    written += chunk;
  }
  return true;
}

void platformPump(
    HelperSessionHandles& handles,
    int timeoutMs,
    std::string& stdoutBuffer,
    bool& stdoutEof,
    std::string& stderrBuffer,
    bool& stderrEof) {
  char buffer[4096];
  bool readAny = false;

  const auto tryRead =
      [&](HANDLE pipe, std::string& buf, bool& eof) {
        if (eof || pipe == nullptr) {
          return;
        }
        DWORD available = 0;
        if (!PeekNamedPipe(pipe, nullptr, 0, nullptr, &available, nullptr)) {
          eof = true;  // broken pipe: child closed this stream
          return;
        }
        if (available == 0) {
          return;
        }
        const DWORD toRead =
            available < sizeof(buffer) ? available : sizeof(buffer);
        DWORD readBytes = 0;
        if (ReadFile(pipe, buffer, toRead, &readBytes, nullptr) &&
            readBytes > 0) {
          buf.append(buffer, readBytes);
          readAny = true;
        } else {
          eof = true;
        }
      };

  tryRead(handles.childStdoutRead, stdoutBuffer, stdoutEof);
  tryRead(handles.childStderrRead, stderrBuffer, stderrEof);

  if (!readAny && timeoutMs > 0) {
    // At most one bounded idle wait per pump (see IdleWaitTimer): the ~1 ms
    // high-resolution timer wait when available, otherwise the existing
    // bounded Sleep, unchanged.
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    g_idleWaitEntries.fetch_add(1);
#endif
    switch (handles.idleTimer.wait(timeoutMs)) {
      case IdleWaitResult::Waited:
        break;
      case IdleWaitResult::ReturnWithoutWait:
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
        g_idleWaitReturnsWithoutWait.fetch_add(1);
#endif
        break;
      case IdleWaitResult::UseFallbackSleep:
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
        g_idleWaitFallbackSleeps.fetch_add(1);
#endif
        Sleep(timeoutMs < 5 ? static_cast<DWORD>(timeoutMs) : 5u);
        break;
    }
  }
}

// Once per session, before any child exists. Failure is not an error: the
// session then uses the existing bounded Sleep (see IdleWaitTimer).
void platformPrepareIdleWait(HelperSessionHandles& handles) noexcept {
  (void)handles.idleTimer.create();
}

// Idempotent early release (the HelperSessionHandles destructor is the
// backstop).
void platformReleaseIdleWait(HelperSessionHandles& handles) noexcept {
  handles.idleTimer.release();
}

bool platformWaitExit(HelperSessionHandles& handles, int timeoutMs) {
  if (handles.process == nullptr) {
    return true;
  }
  const DWORD waitMs = timeoutMs < 0 ? INFINITE : static_cast<DWORD>(timeoutMs);
  return WaitForSingleObject(handles.process, waitMs) == WAIT_OBJECT_0;
}

// Bounded, checked force termination, returning a finer outcome so callers
// can decide ownership correctly. Both TerminateProcess and the confirmation
// wait are checked: Released is only ever returned when WaitForSingleObject
// actually reported WAIT_OBJECT_0 -- termination is never assumed to have
// succeeded (or to have closed anything the child held, such as an inherited
// pipe handle) merely because TerminateProcess returned. `deadlineMs` is
// caller-supplied so the frame-write cancellation path can use
// HelperSessionConfig::frameCancelTimeoutMs, distinct from every other
// caller's fixed kDefaultChildCleanupDeadlineMs.
ChildCleanupOutcome platformForceTerminate(
    HelperSessionHandles& handles, int deadlineMs) {
  if (handles.process == nullptr) {
    return ChildCleanupOutcome::NoChild;  // nothing left to own
  }
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  // E0c-W: test-only, one-shot. Models a failed termination request: no
  // TerminateProcess is issued, so a durable owner must retry it.
  if (g_forceNextWindowsTerminateFailure.exchange(false)) {
    return ChildCleanupOutcome::TerminateFailed;
  }
#endif
  const BOOL terminateResult = TerminateProcess(handles.process, 1);
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  // Test-only: model an unconfirmed termination without an actually-stuck
  // process, so the durable-ownership transfer path runs deterministically.
  // The TerminateProcess request above still fired, so the process does die
  // and a later registry poll confirms + closes it.
  if (g_forceNextChildCleanupTimeout.exchange(false)) {
    return ChildCleanupOutcome::StillRunning;
  }
#endif
  const DWORD waitMs =
      deadlineMs < 0 ? INFINITE : static_cast<DWORD>(deadlineMs);
  const DWORD waitResult = WaitForSingleObject(handles.process, waitMs);
  if (waitResult == WAIT_OBJECT_0) {
    return ChildCleanupOutcome::Released;
  }
  if (waitResult == WAIT_TIMEOUT) {
    // Still alive at the deadline. If the terminate request itself failed,
    // report that distinctly (a subsequent retry may still succeed).
    return terminateResult ? ChildCleanupOutcome::StillRunning
                           : ChildCleanupOutcome::TerminateFailed;
  }
  return ChildCleanupOutcome::WaitFailed;  // WAIT_FAILED / WAIT_ABANDONED
}

// Closes the process/thread handles and, on confirmed release, retires the
// session's now-unused pre-launch child-cleanup fallback: releases its
// durable-registry reservation and drops the still-unadopted entry. Only
// safe to call once resolution is confirmed (childOwnershipReleased()) --
// see HelperProcessSession::stop().
void platformReleaseChildProcess(HelperSessionHandles& handles) {
  closeHandleOnce(handles.process);
  closeHandleOnce(handles.thread);
  handles.childFallback = {};
}

// Transfers an unresolved child process (TerminateProcess requested but exit
// not confirmed within the bound) to the durable cleanup registry, which
// outlives this session and confirms exit + closes both handles later.
//
// v0.13.0 (#534 final-ownership hardening): infallible. The durable-registry
// capacity and the ProcessHandleCleanup entry itself were both already
// reserved/allocated before this child ever existed (see platformLaunch), so
// this is now just adopt() (noexcept) + reservation.commit() (non-throwing,
// capacity pre-grown at reserve) -- no allocation, cannot fail. Defensive
// no-op only if there is genuinely nothing to transfer (handles.process is
// null) or the fallback was somehow never prepared (unreachable for any
// session that reached Launched).
// v0.13.0 (#592): returns true only when this call actually commits child
// ownership to HelperProcessCleanupRegistry. Observability only -- the
// return value changes no transfer behavior, control flow, ownership
// semantics, or allocation guarantee.
bool transferChildProcessToRegistry(
    HelperSessionHandles& handles, bool terminationDelivered) {
  if (handles.process == nullptr || !handles.childFallback.entry) {
    return false;  // nothing to transfer
  }
  handles.childFallback.entry->adopt(
      handles.process, handles.thread, terminationDelivered);
  handles.childFallback.reservation.commit(
      std::move(handles.childFallback.entry));
  handles.process = nullptr;
  handles.thread = nullptr;
  return true;
}

// v0.13.0 (#534 hardening): exception-safe rollback guard for the just-
// duplicated frame-write pipe HANDLE (ownHandle). Armed from the moment
// DuplicateHandle succeeds until the writer thread that captures ownHandle by
// value (and closes it on every one of its own exit paths) is successfully
// constructed. On a setup exception the destructor closes the handle exactly
// once; disarm() transfers closing responsibility to the running thread.
class FrameWriterHandleGuard {
 public:
  explicit FrameWriterHandleGuard(HANDLE handle) : handle_(handle) {}

  FrameWriterHandleGuard(const FrameWriterHandleGuard&) = delete;
  FrameWriterHandleGuard& operator=(const FrameWriterHandleGuard&) = delete;

  ~FrameWriterHandleGuard() noexcept {
    if (armed_) {
      closeHandleOnce(handle_);
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
      g_duplicatedFrameWriterHandleCount.fetch_sub(
          1, std::memory_order_acq_rel);
#endif
    }
  }

  void disarm() noexcept { armed_ = false; }

 private:
  HANDLE handle_;
  bool armed_ = true;
};

#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
// One-shot: throws lvk::tracker::FrameWriterSetupFailureInjectedForTest iff
// the currently-armed stage matches `stage`, consuming the armed stage first
// so it can never fire twice. Exercises platformWriteFrame's exception-safe
// rollback deterministically without OOM or global operator new overrides.
struct FrameWriterSetupFailureInjectedForTest {};

void maybeInjectFrameWriterSetupFailure(test_seam::FrameWriterSetupFailure stage) {
  const int armed =
      g_nextFrameWriterSetupFailure.load(std::memory_order_acquire);
  if (armed == static_cast<int>(stage) &&
      armed != static_cast<int>(test_seam::FrameWriterSetupFailure::None)) {
    g_nextFrameWriterSetupFailure.store(
        static_cast<int>(test_seam::FrameWriterSetupFailure::None),
        std::memory_order_release);
    throw FrameWriterSetupFailureInjectedForTest{};
  }
}
#endif

// v0.13.0 (#534, ownership-hardened; repaired further to remove the
// post-start-allocation contradiction): heap-allocated context the writer
// thread exclusively owns from the moment _beginthreadex hands it off (see
// platformWriteFrame) until the thread frees it itself on every exit path.
// Holds its OWN shared_ptr copies of state/buffer -- independent of whatever
// a ThreadOwnedWriterCleanup durable entry also holds -- so that entry's
// teardown-time release of ITS OWN references can never free memory this
// still-running thread might still be touching.
struct FrameWriterThreadContext {
  std::shared_ptr<std::vector<std::uint8_t>> buffer;
  std::shared_ptr<FrameWriteOperationState> state;
  HANDLE ownHandle = nullptr;
};

// _beginthreadex start routine. _beginthreadex (not raw CreateThread) is
// used because this writer body executes C++/CRT constructs (std::vector,
// shared_ptr), which requires CRT-aware thread initialization. Takes
// exclusive ownership of `rawContext` (heap-allocated by platformWriteFrame,
// handed off via context.release() the instant this thread is confirmed
// started) and frees it itself, independent of platformWriteFrame's own
// stack frame or any durable registry entry's lifetime.
unsigned __stdcall runFrameWriterThread(void* rawContext) {
  std::unique_ptr<FrameWriterThreadContext> context(
      static_cast<FrameWriterThreadContext*>(rawContext));
  std::size_t written = 0;
  bool ok = true;
  while (written < context->buffer->size()) {
    DWORD chunk = 0;
    const DWORD toWrite =
        static_cast<DWORD>(context->buffer->size() - written);
    if (!WriteFile(
            context->ownHandle, context->buffer->data() + written, toWrite,
            &chunk, nullptr) ||
        chunk == 0) {
      ok = false;
      break;
    }
    written += chunk;
  }
  context->state->success.store(ok, std::memory_order_release);
  // Exclusively owned by this thread (never handles.frameWrite, never
  // touched by ThreadOwnedWriterCleanup): always closed here, on every path,
  // so this writer never leaks a handle and never touches session-owned
  // state.
  CloseHandle(context->ownHandle);
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  g_duplicatedFrameWriterHandleCount.fetch_sub(1, std::memory_order_acq_rel);
#endif
  // Set last: once a reader observes finished == true, this thread will
  // never touch context (or anything reachable through it) again.
  context->state->finished.store(true, std::memory_order_release);
  return 0;
  // `context` (unique_ptr) is destroyed here, releasing this thread's OWN
  // state/buffer shared_ptr references -- independent of whatever a durable
  // ThreadOwnedWriterCleanup entry still holds.
}

// v0.13.0 (#534, ownership-hardened; repaired further): bounded frame packet
// write with provably-bounded cancellation and DURABLE writer-operation
// ownership.
//
// Ownership: the writer thread never touches handles.frameWrite, handles.*,
// HelperProcessSession, or any stack/session-owned data. Before spawning it,
// this function DuplicateHandle()s a private HANDLE (ownHandle) that is
// handed, via the writer's own FrameWriterThreadContext, exclusively to the
// writer thread, which closes it itself on every exit path.
//
// At most one writer reservation or pending writer can occupy this lane.
// The reservation acquired before setup owns rollback until it expires or
// commits the prepared ThreadOwnedWriterCleanup after unresolved cancellation.
//
// Sequence (every durable-ownership allocation happens BEFORE the writer
// thread starts, removing the historical post-start-allocation-failure
// corner where neither join() nor detach() nor a leaked joinable thread was
// safe):
//   1. Allocate, in order, inside one exception-safe try block: the shared
//      completion state, the packet buffer copy, the writer's own
//      FrameWriterThreadContext, and the durable ThreadOwnedWriterCleanup
//      entry (still holding no live thread HANDLE). Any failure here means
//      no writer thread is ever started -- ordinary pre-thread rollback via
//      the reservation and pipe-handle guard.
//   2. Start the writer via _beginthreadex, handing it the already-allocated
//      context (context.release()). If this fails, again no writer thread
//      exists -- the same pre-thread rollback applies; the pre-allocated
//      `entry` and `context` are destroyed harmlessly (neither owns
//      ownHandle itself; the pipe-handle guard does).
//   3. On success, adopt the returned HANDLE into `entry` via
//      adoptThreadHandle() -- noexcept, cannot fail -- so `entry` is now a
//      fully-formed durable owner, ready to commit with no further
//      allocation, for the remainder of this call.
//   4. First wait up to `frameTimeoutMs` against the returned thread HANDLE.
//      WAIT_OBJECT_0: confirmed done -- finalize synchronously (entry->poll(),
//      which closes the HANDLE and releases entry's own state/buffer
//      references -- never a join(), since no std::thread is involved),
//      release the reservation, return the outcome.
//   5. WAIT_TIMEOUT / WAIT_FAILED: CancelSynchronousIo, then
//      platformForceTerminate the child, then a second wait bounded by
//      frameCancelTimeoutMs. WAIT_OBJECT_0: finalize synchronously as above,
//      release the reservation, return false.
//   6. Still unconfirmed: commit the ALREADY fully-formed `entry` into the
//      durable registry (non-throwing, no allocation). The registry -- never
//      a bare detached or joinable thread -- becomes the sole owner.
// Exactly one of (4/5 confirmed) or (6 unresolved) is ever reached; there is
// no third fallback and no path returns with a joinable local thread.
bool platformWriteFrame(
    HelperSessionHandles& handles,
    const std::vector<std::uint8_t>& packetBytes,
    const HelperSessionConfig& config,
    std::uint32_t generation) {
  if (handles.frameWrite == nullptr) {
    return false;
  }

  auto& registry = HelperProcessCleanupRegistry::instance();
  auto reservation = registry.tryReserveWriter(config.transportLane, generation);
  if (!reservation) {
    return false;
  }

  HANDLE ownHandle = nullptr;
  if (!DuplicateHandle(
          GetCurrentProcess(), handles.frameWrite, GetCurrentProcess(),
          &ownHandle, 0, FALSE, DUPLICATE_SAME_ACCESS)) {
    return false;  // the writer token rolls back
  }
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  g_duplicatedFrameWriterHandleCount.fetch_add(1, std::memory_order_acq_rel);
#endif
  // Armed until the writer thread below is successfully started; see
  // FrameWriterHandleGuard.
  FrameWriterHandleGuard handleGuard(ownHandle);

  // Every allocation the durable-ownership path could ever need is prepared
  // HERE, before the writer thread exists, so starting the thread below can
  // never encounter a fallible allocation or HANDLE duplication again.
  std::shared_ptr<FrameWriteOperationState> state;
  std::shared_ptr<std::vector<std::uint8_t>> bufferCopy;
  std::unique_ptr<FrameWriterThreadContext> context;
  std::unique_ptr<ThreadOwnedWriterCleanup> entry;
  try {
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    maybeInjectFrameWriterSetupFailure(
        test_seam::FrameWriterSetupFailure::StateAllocation);
#endif
    state = std::make_shared<FrameWriteOperationState>();
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    maybeInjectFrameWriterSetupFailure(
        test_seam::FrameWriterSetupFailure::BufferAllocation);
#endif
    bufferCopy = std::make_shared<std::vector<std::uint8_t>>(packetBytes);

    context = std::make_unique<FrameWriterThreadContext>();
    context->buffer = bufferCopy;
    context->state = state;
    context->ownHandle = ownHandle;

#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    maybeInjectFrameWriterSetupFailure(
        test_seam::FrameWriterSetupFailure::DurableEntryAllocation);
#endif
    entry = std::make_unique<ThreadOwnedWriterCleanup>(state, bufferCopy);

#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    maybeInjectFrameWriterSetupFailure(
        test_seam::FrameWriterSetupFailure::ThreadConstruction);
#endif
  } catch (...) {
    // Every allocation above (state, buffer, context, entry) happens before
    // any writer thread exists. The handle guard closes ownHandle and the
    // token releases the lane reservation. The partial context and entry
    // own no OS handles.
    return false;
  }

  // All durable-ownership allocation is now complete. Starting the writer
  // thread from here on can therefore never need another allocation or
  // another HANDLE duplication.
  unsigned threadId = 0;
  FrameWriterThreadContext* rawContext = context.get();
  const HANDLE threadHandle = reinterpret_cast<HANDLE>(_beginthreadex(
      nullptr, 0, runFrameWriterThread, rawContext, 0, &threadId));
  if (threadHandle == nullptr) {
    // The writer never started. The handle and reservation roll back here.
    return false;
  }

  // The thread now exclusively owns its own FrameWriterThreadContext
  // (released here), independent of `entry` -- so process-teardown
  // destruction of `entry` can never free memory the running writer still
  // touches (see ThreadOwnedWriterCleanup).
  context.release();
  // Adopts threadHandle into `entry`, noexcept: cannot fail, so `entry` is
  // now a fully-formed durable owner, ready to commit with no further
  // allocation, for the remainder of this call.
  entry->adoptThreadHandle(threadHandle);

  handleGuard.disarm();  // the running thread now owns ownHandle.

  // Resolves a CONFIRMED-complete writer synchronously. This is the only
  // finalization path platformWriteFrame ever takes: it is called only after
  // threadHandle has reported WAIT_OBJECT_0, so entry->poll()'s own internal
  // re-check on the identical HANDLE resolves immediately (never a join(),
  // since no std::thread is involved anywhere in this design).
  const auto finalizeConfirmedCompletion = [&]() { entry->poll(); };

  const DWORD firstWaitMs =
      config.frameTimeoutMs < 0 ? INFINITE : static_cast<DWORD>(config.frameTimeoutMs);
  const DWORD firstWait = WaitForSingleObject(threadHandle, firstWaitMs);
  if (firstWait == WAIT_OBJECT_0) {
    finalizeConfirmedCompletion();
    return state->success.load(std::memory_order_acquire);
  }
  // WAIT_TIMEOUT / WAIT_FAILED: not confirmed done -- run the bounded
  // cancellation sequence below.

#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  const bool forceTransfer =
      g_forceFrameWriteUnresolvedTransfer.load(std::memory_order_acquire);
#else
  constexpr bool forceTransfer = false;
#endif

  if (!forceTransfer) {
    const BOOL cancelResult = CancelSynchronousIo(threadHandle);
    // Best-effort: platformForceTerminate's checked outcome (and, ultimately,
    // the second wait) is the real confirmation, not this return value.
    (void)cancelResult;
    const ChildCleanupOutcome terminateOutcome =
        platformForceTerminate(handles, config.frameCancelTimeoutMs);
    (void)terminateOutcome;  // informational; second wait is the write's signal

    const DWORD secondWaitMs = config.frameCancelTimeoutMs < 0
        ? INFINITE
        : static_cast<DWORD>(config.frameCancelTimeoutMs);
    const DWORD secondWait = WaitForSingleObject(threadHandle, secondWaitMs);
    if (secondWait == WAIT_OBJECT_0) {
      finalizeConfirmedCompletion();
      return false;
    }
  }
  // (forceTransfer: skip cancel+terminate so the writer stays genuinely
  // blocked, deterministically reaching the commit branch below. The
  // caller's later stop() -- or the registry entry's own re-cancellation --
  // performs the termination that finally unblocks it.)

  // Unconfirmed: `entry` is already a fully-formed durable owner (state,
  // buffer, and the adopted thread HANDLE), so committing it requires no
  // further allocation and cannot fail. The registry -- never a bare
  // detached or joinable thread -- becomes the sole owner from here. This is
  // the ONLY other outcome besides the confirmed-synchronous one above: no
  // third fallback exists.
  reservation.commit(std::move(entry));
  return false;
}

void platformClose(HelperSessionHandles& handles) {
  closeHandleOnce(handles.childStdinWrite);
  closeHandleOnce(handles.childStdoutRead);
  closeHandleOnce(handles.childStderrRead);
  closeHandleOnce(handles.frameWrite);
  // handles.process/handles.thread and handles.launched are resolved
  // separately (see platformReleaseChildProcess / transferChildProcessToRegistry
  // and HelperProcessSession::stop()) so unresolved child-process ownership is
  // never silently discarded merely because these descriptors were closed.
}

}  // namespace

#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
namespace {
// _beginthreadex start routine used ONLY by
// test_seam::exerciseWriterTeardownForTest() below to exercise
// ThreadOwnedWriterCleanup's destructor in isolation from
// platformWriteFrame/the durable registry. Does no I/O and returns
// immediately, so it can never be left genuinely blocked past that call.
unsigned __stdcall teardownProbeThreadMain(void* /*unused*/) { return 0; }
}  // namespace

namespace test_seam {
void setForceFrameWriteUnresolvedTransfer(bool enabled) {
  g_forceFrameWriteUnresolvedTransfer.store(enabled, std::memory_order_release);
}
void setForceNextChildCleanupTimeout(bool enabled) {
  g_forceNextChildCleanupTimeout.store(enabled, std::memory_order_release);
}
void setForceNextLaunchFailureCleanupTimeout(CleanupLane lane) {
  g_launchFailureCleanupTimeoutLane.store(static_cast<int>(lane) + 1,
                                          std::memory_order_release);
}
// Windows has no POSIX exec-status pipe; these are inert on this platform.
void setNextExecStatusInjection(ExecStatusInjection) {}
bool claimPidOwnershipForTest(long long) { return true; }
void releasePidOwnershipForTest(long long) {}
// Windows owns a HANDLE pair (unique by construction), not a pid claimed from
// a shared set, so there is no pre-fork claim preparation to fail here, and no
// pid-reuse serialization to exercise.
void setForceNextPidClaimPreparationFailure(bool) {}
bool exercisePidClaimReuseForTest(long long) { return true; }
// v0.16.0 E0b: the POSIX launch hardening has no Windows counterpart (no
// launch mutex, fork, or Linux containment here), so these are inert.
void setNextExecStatusInjectionForLane(ExecStatusInjection, CleanupLane) {}
void setForceNextPidClaimPreparationFailureForLane(CleanupLane) {}
void setNextChildSetupFault(ChildSetupFault, CleanupLane) {}
void setNextPreExecStall(int, CleanupLane) {}
void setNextLaunchDescriptorFailure(LaunchDescriptorFailure) {}
void setNextExecutableInspectionFault(ExecutableInspectionFault) {}
// E0c-W: on Windows the next bounded termination reports TerminateFailed
// without issuing TerminateProcess (see platformForceTerminate).
void setForceNextChildTerminateFailure(bool enabled) {
  g_forceNextWindowsTerminateFailure.store(enabled);
}
// E0b-R1: no exec-status pipe and no POSIX EOF observation on Windows, and
// the Windows registry transfer has no claim to fault; these are inert. (A
// contained Windows launch can fail after CreateProcess: E0c-W verification.)
void setNextRegistryTransferFault(RegistryTransferFault) {}
void setNextChildNotificationFault(ChildNotificationFault, CleanupLane) {}
void setRetainNextChildStdoutWriter(CleanupLane) {}
bool releaseRetainedChildStdoutWriter() { return false; }
PosixLaunchCounters posixLaunchCountersForTest() { return {}; }
bool posixLaunchMutexHeldByThisThreadForTest() { return false; }
long long durableChildProcessHandleCountForTest() {
  return g_durableChildProcessHandleCount.load(std::memory_order_acquire);
}
void setNextFrameWriterSetupFailure(FrameWriterSetupFailure stage) {
  g_nextFrameWriterSetupFailure.store(
      static_cast<int>(stage), std::memory_order_release);
}
long long frameWriterDuplicatedHandleCountForTest() {
  return g_duplicatedFrameWriterHandleCount.load(std::memory_order_acquire);
}
long long durableWriterThreadHandleCountForTest() {
  return g_durableWriterThreadHandleCount.load(std::memory_order_acquire);
}
void setForceNextWriterTeardownWaitUnconfirmed(bool enabled) {
  g_forceNextWriterTeardownWaitUnconfirmed.store(
      enabled, std::memory_order_release);
}
bool exerciseWriterTeardownForTest() {
  auto state = std::make_shared<FrameWriteOperationState>();
  auto buffer = std::make_shared<std::vector<std::uint8_t>>();
  auto entry = std::make_unique<ThreadOwnedWriterCleanup>(state, buffer);

  unsigned threadId = 0;
  const HANDLE threadHandle = reinterpret_cast<HANDLE>(_beginthreadex(
      nullptr, 0, teardownProbeThreadMain, nullptr, 0, &threadId));
  if (threadHandle == nullptr) {
    return false;
  }
  entry->adoptThreadHandle(threadHandle);
  const long long adoptedCount =
      g_durableWriterThreadHandleCount.load(std::memory_order_acquire);

  // Real, bounded wait so the trivial probe thread has genuinely exited
  // BEFORE the unconfirmed-teardown injection is armed below -- this call
  // never leaves a real thread running past its own return.
  WaitForSingleObject(threadHandle, 2000);

  g_forceNextWriterTeardownWaitUnconfirmed.store(
      true, std::memory_order_release);
  entry.reset();  // destructor runs now, under the forced-unconfirmed branch

  const long long afterCount =
      g_durableWriterThreadHandleCount.load(std::memory_order_acquire);
  return adoptedCount == 1 && afterCount == 0;
}

// v0.16.0 Phase E / E0c-W seams.
void setNextWindowsJobSetupFault(WindowsJobSetupFault fault) {
  g_nextWindowsJobSetupFault.store(static_cast<int>(fault));
}
void setNextWindowsAttributeListFault(
    WindowsAttributeListFault fault, CleanupLane lane) {
  g_nextWindowsAttributeListFault.store(
      fault == WindowsAttributeListFault::None
          ? 0
          : (((static_cast<int>(lane) + 1) << 8) | static_cast<int>(fault)));
}
void setNextWindowsJobMembershipFault(
    WindowsJobMembershipFault fault, CleanupLane lane) {
  g_nextWindowsJobMembershipFault.store(
      fault == WindowsJobMembershipFault::None
          ? 0
          : (((static_cast<int>(lane) + 1) << 8) | static_cast<int>(fault)));
}
WindowsJobCounters windowsJobCountersForTest() {
  WindowsJobCounters c;
  c.jobCreateCalls = g_winJobCreateCalls.load();
  c.jobPreparationFailures = g_winJobPreparationFailures.load();
  c.partialJobHandlesClosed = g_winPartialJobHandlesClosed.load();
  c.launches = g_winLaunches.load();
  c.containedLaunches = g_winContainedLaunches.load();
  c.lastAttributeCount = g_winLastAttributeCount.load();
  c.lastHandleListEntries = g_winLastHandleListEntries.load();
  c.jobListApplied = g_winJobListApplied.load();
  c.jobHandleInHandleList = g_winJobHandleInHandleList.load();
  c.containedCreateWithoutJobList = g_winContainedCreateWithoutJobList.load();
  c.attributeListFailures = g_winAttributeListFailures.load();
  c.createProcessFailures = g_winCreateProcessFailures.load();
  c.membershipVerified = g_winMembershipVerified.load();
  c.membershipQueryFailures = g_winMembershipQueryFailures.load();
  c.membershipNotInJob = g_winMembershipNotInJob.load();
  c.verificationFailuresReleased = g_winVerificationFailuresReleased.load();
  c.verificationFailuresTransferred =
      g_winVerificationFailuresTransferred.load();
  c.verificationFailuresUnconfirmed =
      g_winVerificationFailuresUnconfirmed.load();
  return c;
}
WindowsJobHolderProbe inspectWindowsJobHolderForTest() {
  WindowsJobHolderProbe probe;
  const HANDLE job = windowsJobHandleIfReady();
  if (job == nullptr) {
    return probe;
  }
  probe.ready = true;
  DWORD flags = 0;
  probe.handleValid = GetHandleInformation(job, &flags) != FALSE;
  probe.inheritable = probe.handleValid && (flags & HANDLE_FLAG_INHERIT) != 0;
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
  if (QueryInformationJobObject(
          job, JobObjectExtendedLimitInformation, &limits, sizeof(limits),
          nullptr)) {
    const DWORD limitFlags = limits.BasicLimitInformation.LimitFlags;
    probe.limitFlags = limitFlags;
    probe.killOnJobClose = (limitFlags & JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE) != 0;
    probe.breakawayOk = (limitFlags & JOB_OBJECT_LIMIT_BREAKAWAY_OK) != 0;
    probe.silentBreakawayOk =
        (limitFlags & JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK) != 0;
  } else {
    probe.limitFlags = 0xffffffffu;  // query failed: never reads as correct
  }
  JOBOBJECT_BASIC_UI_RESTRICTIONS ui{};
  if (QueryInformationJobObject(
          job, JobObjectBasicUIRestrictions, &ui, sizeof(ui), nullptr)) {
    probe.uiRestrictions = ui.UIRestrictionsClass;
  } else {
    probe.uiRestrictions = 0xffffffffu;
  }
  JOBOBJECT_BASIC_ACCOUNTING_INFORMATION accounting{};
  if (QueryInformationJobObject(
          job, JobObjectBasicAccountingInformation, &accounting,
          sizeof(accounting), nullptr)) {
    probe.activeProcesses = static_cast<long long>(accounting.ActiveProcesses);
  }
  return probe;
}
void setWindowsLaunchPhaseObserver(volatile long* phase) {
  g_windowsLaunchPhaseObserver.store(phase);
}
}  // namespace test_seam
#endif

}  // namespace lvk::tracker

#else  // POSIX

#include <cerrno>
#include <csignal>
#include <ctime>

#include <fcntl.h>
#include <poll.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

#if defined(__linux__)
#include <elf.h>
#include <sys/prctl.h>
#include <sys/xattr.h>
#endif

#include "helper_pid_claim_state.h"

namespace lvk::tracker {

namespace {
// Forward declaration only: PidCleanup's full definition sits below, after
// its dependencies (tryReap, the pid-ownership dedup guard). Unnamed
// namespaces in the same translation unit all refer to the one TU-local
// namespace, so this and the later definition name the same type.
class PidCleanup;
}  // namespace

struct HelperSessionHandles {
  int stdinWrite = -1;
  int stdoutRead = -1;
  int stderrRead = -1;
  // v0.13.0 (#534): parent's non-blocking write end of the private frame
  // pipe. Only valid when the session was launched with
  // enableFrameTransport = true.
  int frameWrite = -1;
  pid_t pid = -1;
  bool launched = false;
  // v0.16.0 Phase E / E6-D: see the Windows HelperSessionHandles. Linux:
  // membership is unverified when the contained child reported a pre-exec
  // failure or its exec status was ambiguous (it never proved it exec'd, so
  // its checked PR_SET_PDEATHSIG cannot be assumed armed). E6-D-R1 (F01): a
  // clean exec-status EOF is NOT affirmative evidence (the child may have
  // failed before exec and been unable to report it), so platformLaunch never
  // affirms membership on POSIX; only a valid READY line does (start()).
  bool membershipUnverified = false;
  bool membershipAffirmed = false;
  CompromisedChildWitness* compromiseWitness = nullptr;
  // v0.13.0 (#534 final-ownership hardening): this session's pre-launch-
  // prepared child-cleanup fallback (see platformLaunch). Its entry is
  // non-null and unadopted (pid_ == -1) for the whole span
  // between successful pre-launch preparation and either a confirmed clean
  // release (platformReleaseChildProcess resets it) or an unresolved commit
  // (transferChildProcessToRegistry moves it into the registry).
  PreparedChildFallback<PidCleanup> childFallback;
};

namespace {

// Fixed child fd for the private frame pipe, established via dup2 before exec.
// Its creation is controlled only by enableFrameTransport. SyntheticSession
// additionally communicates frame mode through --session-frame-mode;
// ExactArguments callers own their argv and receive no injected flag. No
// value needs to be communicated to the child -- POSIX fd numbers are stable
// across exec via dup2, unlike Windows handles.
constexpr int kFrameTransportChildFd = 3;

void sleepMs(int milliseconds) {
  struct timespec request{};
  request.tv_sec = milliseconds / 1000;
  request.tv_nsec = static_cast<long>(milliseconds % 1000) * 1000000L;
  nanosleep(&request, nullptr);
}

#if !defined(__linux__)
// Checked close-on-exec setup for the non-Linux POSIX fallback, which has no
// atomic pipe2(O_CLOEXEC) and therefore runs inside the launch critical
// section. Returns false on any F_GETFD/F_SETFD failure so the caller can
// abort launch before fork() rather than continue with a partially-configured
// (and possibly exec-leaked) descriptor.
bool setCloexecChecked(int fd) {
  const int flags = fcntl(fd, F_GETFD, 0);
  if (flags < 0) {
    return false;
  }
  if ((flags & FD_CLOEXEC) != 0) {
    return true;
  }
  return fcntl(fd, F_SETFD, flags | FD_CLOEXEC) == 0;
}
#endif

void closeFdOnce(int& fd) {
  if (fd >= 0) {
    close(fd);
    fd = -1;
  }
}

// ---------------------------------------------------------------------------
// v0.16.0 Phase E / E0b (Phase C R5, OD-13; Phase C-R2 §5.1-§5.4, OD-11):
// POSIX launch hardening.
//
//   - Every session pipe is created close-on-exec atomically on Linux
//     (pipe2(O_CLOEXEC)); a failed pipe2 fails the launch, never falling back.
//     Other POSIX platforms keep the checked pipe() + FD_CLOEXEC fallback,
//     which is safe only because it runs inside the launch critical section.
//   - Every session pipe descriptor is kept above the child's fixed
//     descriptors (0, 1, 2 and the frame fd 3). No dup2 source can then be
//     overwritten by an earlier dup2, and the private exec-status write end
//     can never be overwritten by stdio or frame setup, whatever descriptors
//     were closed when the launch began.
//   - The complete argv and every value the child needs are prepared in the
//     parent before fork (PosixLaunchPlan). The child runs only the bounded,
//     noexcept runPosixLaunchChild(), which allocates nothing, constructs no
//     container, logs nothing, throws nothing, and takes no lock.
//   - One process-wide POSIX launch mutex is held from pipe creation until the
//     parent has closed its child-side ends after fork(). It is released
//     before the exec-status wait, the READY wait, helper I/O, bounded child
//     cleanup, and any registry transfer. No registry or pid-claim lock is
//     taken inside it, so it adds no lock-order edge. Windows has no launch
//     mutex (every CreateProcess there passes a HANDLE_LIST).
//
// Residual (accepted, Phase C R1 §5.3): a concurrent child may transiently
// hold this launch's close-on-exec parent-side descriptors between its own
// fork and exec. They close at that child's exec. No fairness, lock-freedom,
// or wall-clock bound is claimed for the mutex.
// ---------------------------------------------------------------------------

// Lowest descriptor number a session pipe may occupy in the parent at fork.
constexpr int kMinLaunchPipeFd = kFrameTransportChildFd + 1;

#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
// Test-only E0b state. Lane-scoped one-shots are indexed by CleanupLane.
constexpr std::size_t kSeamLaneCount = 2;
std::size_t seamLaneIndex(CleanupLane lane) {
  return lane == CleanupLane::UpperBody ? 1 : 0;
}
std::atomic<int> g_nextExecStatusInjectionForLane[kSeamLaneCount] = {};
std::atomic<bool> g_forceNextPidClaimPrepFailureForLane[kSeamLaneCount] = {};
std::atomic<int> g_nextChildSetupFaultForLane[kSeamLaneCount] = {};
std::atomic<int> g_nextPreExecStallMsForLane[kSeamLaneCount] = {};
std::atomic<int> g_nextLaunchDescriptorFailure{0};
std::atomic<int> g_nextExecutableInspectionFault{0};
std::atomic<bool> g_forceNextChildTerminateFailure{false};
// E0b-R1 seams (see the header).
std::atomic<int> g_nextRegistryTransferFault{0};
std::atomic<int> g_nextChildNotificationFaultForLane[kSeamLaneCount] = {};
std::atomic<bool> g_retainNextStdoutWriterForLane[kSeamLaneCount] = {};
std::atomic<int> g_retainedStdoutWriter{-1};
std::atomic<long long> g_launchForkAttempts{0};
std::atomic<long long> g_launchForksInsideCriticalSection{0};
std::atomic<long long> g_launchDescriptorSetupsOutside{0};
std::atomic<long long> g_launchDescriptorsWithoutCloexec{0};
std::atomic<long long> g_launchRelocatedDescriptors{0};
std::atomic<long long> g_launchLowDescriptorsAfterSetup{0};
std::atomic<long long> g_launchExecWaitsEntered{0};
std::atomic<long long> g_launchExecWaitsInside{0};
std::atomic<long long> g_launchFailureCleanupsInside{0};
std::atomic<long long> g_launchExecNoFailureReported{0};
std::atomic<long long> g_launchExecChildReported{0};
std::atomic<long long> g_launchExecAmbiguous{0};
std::atomic<long long> g_launchContained{0};
std::atomic<long long> g_launchCredentialRejections{0};
std::atomic<long long> g_durableKillRetries{0};
std::atomic<long long> g_launchFailuresReleased{0};
std::atomic<long long> g_launchFailuresTransferred{0};
std::atomic<long long> g_launchFailuresUnconfirmed{0};
std::atomic<long long> g_launchFailuresRetained{0};
std::atomic<long long> g_executableFormatRejections{0};
std::atomic<long long> g_capabilityPresent{0};
std::atomic<long long> g_capabilityAbsent{0};
std::atomic<long long> g_capabilityUnsupported{0};
std::atomic<long long> g_capabilityInspectionErrors{0};
std::atomic<long long> g_stdoutZeroByteEof{0};
std::atomic<long long> g_stdoutReadErrorEof{0};
std::atomic<long long> g_requestWriteFailures{0};
std::atomic<long long> g_readPathChildExits{0};
// True while the calling thread holds the POSIX launch mutex.
thread_local bool t_holdsPosixLaunchMutex = false;
// Mirrors test_seam::ChildSetupFault in the plan the child reads.
constexpr int kChildFaultParentDeathSignal = 1;
constexpr int kChildFaultParentIdentity = 2;
// Mirrors test_seam::ChildNotificationFault in the plan the child reads.
constexpr int kNotifyFaultInterruptFirst = 1;
constexpr int kNotifyFaultShortFirst = 2;
constexpr int kNotifyFaultShortThenFailure = 3;
constexpr int kNotifyFaultPermanent = 4;
constexpr int kNotifyFaultInterruptEvery = 5;
#endif

// The process-wide POSIX launch mutex. std::mutex has a constexpr
// constructor, so this is constant-initialized and usable from any launch.
std::mutex g_posixLaunchMutex;

// Scoped ownership of the launch mutex. acquire() never throws; release() is
// idempotent and is also run by the destructor, so every early return after
// acquire() leaves the critical section.
class PosixLaunchCriticalSection {
 public:
  PosixLaunchCriticalSection() noexcept = default;
  PosixLaunchCriticalSection(const PosixLaunchCriticalSection&) = delete;
  PosixLaunchCriticalSection& operator=(const PosixLaunchCriticalSection&) =
      delete;
  ~PosixLaunchCriticalSection() { release(); }

  bool acquire() noexcept {
    try {
      lock_.lock();
    } catch (...) {
      return false;
    }
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    t_holdsPosixLaunchMutex = lock_.owns_lock();
#endif
    return true;
  }

  void release() noexcept {
    if (lock_.owns_lock()) {
      lock_.unlock();
    }
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    t_holdsPosixLaunchMutex = false;
#endif
  }

 private:
  std::unique_lock<std::mutex> lock_{g_posixLaunchMutex, std::defer_lock};
};

// The session pipes, in creation order. The values mirror
// test_seam::LaunchDescriptorFailure, whose Relocation stage follows them.
enum class LaunchPipe : int {
  Stdin = 1,
  Stdout = 2,
  Stderr = 3,
  ExecStatus = 4,
  Frame = 5,
};
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
constexpr int kLaunchDescriptorRelocationFailure = 6;
// E6-D-R1 (F01): the parent's post-exec-status O_NONBLOCK setup of the frame
// write end (LaunchDescriptorFailure::FrameNonBlock).
constexpr int kLaunchDescriptorFrameNonBlockFailure = 7;
#endif

#if defined(__linux__) && !defined(F_DUPFD_CLOEXEC)
#error "E0b requires F_DUPFD_CLOEXEC on Linux (no weaker relocation path)"
#endif

// Moves `fd` to the lowest free descriptor >= kMinLaunchPipeFd, keeping it
// close-on-exec, and closes the original.
bool relocateAboveChildDescriptors(int& fd) {
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  int expected = kLaunchDescriptorRelocationFailure;
  if (g_nextLaunchDescriptorFailure.compare_exchange_strong(expected, 0)) {
    errno = EMFILE;
    return false;
  }
#endif
#if defined(F_DUPFD_CLOEXEC)
  const int moved = fcntl(fd, F_DUPFD_CLOEXEC, kMinLaunchPipeFd);
  if (moved < 0) {
    return false;
  }
#else
  const int moved = fcntl(fd, F_DUPFD, kMinLaunchPipeFd);
  if (moved < 0) {
    return false;
  }
  if (!setCloexecChecked(moved)) {
    close(moved);
    return false;
  }
#endif
  close(fd);
  fd = moved;
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  g_launchRelocatedDescriptors.fetch_add(1);
#endif
  return true;
}

// Creates one session pipe inside the launch critical section. On success
// both ends are close-on-exec and above the child's fixed descriptors. On
// failure nothing is left open and both entries are -1.
bool createLaunchPipe(int (&fds)[2], [[maybe_unused]] LaunchPipe which) {
  fds[0] = -1;
  fds[1] = -1;
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  if (!t_holdsPosixLaunchMutex) {
    g_launchDescriptorSetupsOutside.fetch_add(1);
  }
  int expected = static_cast<int>(which);
  if (g_nextLaunchDescriptorFailure.compare_exchange_strong(expected, 0)) {
    errno = EMFILE;
    return false;
  }
#endif
#if defined(__linux__)
  // Atomic close-on-exec creation. No fallback on failure.
  if (pipe2(fds, O_CLOEXEC) != 0) {
    fds[0] = -1;
    fds[1] = -1;
    return false;
  }
#else
  if (pipe(fds) != 0) {
    fds[0] = -1;
    fds[1] = -1;
    return false;
  }
  if (!setCloexecChecked(fds[0]) || !setCloexecChecked(fds[1])) {
    closeFdOnce(fds[0]);
    closeFdOnce(fds[1]);
    return false;
  }
#endif
  for (int& fd : fds) {
    if (fd < kMinLaunchPipeFd && !relocateAboveChildDescriptors(fd)) {
      closeFdOnce(fds[0]);
      closeFdOnce(fds[1]);
      return false;
    }
  }
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  for (const int fd : fds) {
    const int flags = fcntl(fd, F_GETFD, 0);
    if (flags < 0 || (flags & FD_CLOEXEC) == 0) {
      g_launchDescriptorsWithoutCloexec.fetch_add(1);
    }
    if (fd < kMinLaunchPipeFd) {
      g_launchLowDescriptorsAfterSetup.fetch_add(1);
    }
  }
#endif
  return true;
}

// Builds the child's argv in the parent: argv[0] is the executable path,
// followed by `arguments` in order, then the null terminator. The pointers
// refer to strings the caller keeps alive and unmodified until after fork().
// Allocation failure is reported (never thrown) so the launch fails closed
// before any descriptor or child exists.
bool preparePosixLaunchArgv(
    const std::string& executablePath,
    const std::vector<std::string>& arguments,
    std::vector<char*>& argvOut) noexcept {
  try {
    argvOut.clear();
    argvOut.reserve(arguments.size() + 2);
    argvOut.push_back(const_cast<char*>(executablePath.c_str()));
    for (const std::string& argument : arguments) {
      argvOut.push_back(const_cast<char*>(argument.c_str()));
    }
    argvOut.push_back(nullptr);
  } catch (...) {
    argvOut.clear();
    return false;
  }
  return true;
}

// The single derivation of the plan's containment flag from the closed policy.
bool launchRequestsParentDeathSignal(const HelperSessionConfig& config) {
  return config.launchContainment ==
         HelperLaunchContainment::LinuxParentDeathSignal;
}

#if defined(__linux__)
// Phase C-R2 §5.2: PR_SET_PDEATHSIG is cleared on exec of a set-user-ID /
// set-group-ID executable or one with file capabilities.
//
// E0b-R1 (F03): the credentials that exec applies are those of the image the
// kernel actually loads. For a "#!" script or a binfmt_misc format that image
// is an interpreter named elsewhere, not `path`, so inspecting `path` alone
// would not cover the executed image. The contained launch therefore accepts
// only one executable form: a regular file whose ELF header identifies a
// native executable for this build (class, byte order, version, type
// ET_EXEC/ET_DYN, and machine). Such a file is loaded by the kernel's ELF
// handler with the file's own credentials; its PT_INTERP loader does not
// confer credentials. Every other form (scripts, foreign ELF, non-ELF,
// non-regular files) is rejected before fork. Python remains supported in
// the usual way: the interpreter (a native ELF executable) is the
// executable and the helper script is an argument.
//
// Inspection uses one descriptor: stat(path) must name a regular file (so a
// FIFO or device is never opened), open() follows symbolic links exactly as
// execv() does, and fstat() must report the same file; the mode bits, the
// header, and the security.capability attribute are all read from that
// descriptor. Any unexpected failure is ineligible, never proof of
// eligibility.
//
// Accepted residuals (R2-R3): the path can be replaced, or the file
// modified, between this check and execv(); paths are local and
// owner-supplied. System binfmt_misc registrations that claim native ELF
// images, and LSM domain transitions, are outside this check.
#if defined(__x86_64__) && defined(__LP64__)
constexpr unsigned kNativeElfMachine = EM_X86_64;
#define LVK_E0B_NATIVE_ELF_DEFINED 1
#elif defined(__aarch64__) && defined(__LP64__) && \
    defined(__BYTE_ORDER__) && __BYTE_ORDER__ == __ORDER_LITTLE_ENDIAN__
constexpr unsigned kNativeElfMachine = EM_AARCH64;
#define LVK_E0B_NATIVE_ELF_DEFINED 1
#endif

// True only for a complete ELF header naming a native executable for this
// build. Architectures without a definition above accept no form at all.
bool isNativeElfExecutableHeader(const unsigned char* header,
                                 std::size_t length) {
#if defined(LVK_E0B_NATIVE_ELF_DEFINED)
  Elf64_Ehdr elf{};
  if (length < sizeof(elf)) {
    return false;
  }
  std::memcpy(&elf, header, sizeof(elf));
  return elf.e_ident[EI_MAG0] == ELFMAG0 && elf.e_ident[EI_MAG1] == ELFMAG1 &&
         elf.e_ident[EI_MAG2] == ELFMAG2 && elf.e_ident[EI_MAG3] == ELFMAG3 &&
         elf.e_ident[EI_CLASS] == ELFCLASS64 &&
         elf.e_ident[EI_DATA] == ELFDATA2LSB &&
         elf.e_ident[EI_VERSION] == EV_CURRENT &&
         (elf.e_type == ET_EXEC || elf.e_type == ET_DYN) &&
         elf.e_machine == kNativeElfMachine;
#else
  (void)header;
  (void)length;
  return false;
#endif
}

// E0b-R1 (F07): the classification of one security.capability inspection.
// Present and Error are ineligible. Absent (ENODATA) is eligible. Unsupported
// (ENOTSUP / EOPNOTSUPP: the file system has no extended attributes, so no
// file capability can exist on it) is eligible. Every other errno, including
// EACCES and EPERM, is an Error.
enum class CapabilityInspection { Present, Absent, Unsupported, Error };

CapabilityInspection classifyCapabilityInspection(ssize_t result, int error) {
  if (result >= 0) {
    return CapabilityInspection::Present;
  }
  if (error == ENODATA) {
    return CapabilityInspection::Absent;
  }
  if (error == ENOTSUP || error == EOPNOTSUPP) {
    return CapabilityInspection::Unsupported;
  }
  return CapabilityInspection::Error;
}

bool readExecutableHeader(int fd, unsigned char* header, std::size_t length,
                          std::size_t& got) {
  got = 0;
  while (got < length) {
    const ssize_t result =
        pread(fd, header + got, length - got, static_cast<off_t>(got));
    if (result < 0) {
      if (errno == EINTR) {
        continue;
      }
      return false;
    }
    if (result == 0) {
      return true;  // short file: the header check rejects it
    }
    got += static_cast<std::size_t>(result);
  }
  return true;
}

bool executableEligibleForParentDeathSignal(const char* path) {
  struct stat named{};
  if (stat(path, &named) != 0 || !S_ISREG(named.st_mode)) {
    return false;
  }
  const int fd = open(path, O_RDONLY | O_CLOEXEC | O_NONBLOCK | O_NOCTTY);
  if (fd < 0) {
    return false;
  }
  struct stat info{};
  bool eligible = fstat(fd, &info) == 0 && S_ISREG(info.st_mode) &&
                  info.st_dev == named.st_dev && info.st_ino == named.st_ino &&
                  (info.st_mode & (S_ISUID | S_ISGID)) == 0;
  if (eligible) {
    unsigned char header[64] = {};
    std::size_t headerBytes = 0;
    eligible = readExecutableHeader(fd, header, sizeof(header), headerBytes) &&
               isNativeElfExecutableHeader(header, headerBytes);
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    if (!eligible) {
      g_executableFormatRejections.fetch_add(1);
    }
#endif
  }
  if (eligible) {
    ssize_t capabilityBytes =
        fgetxattr(fd, "security.capability", nullptr, 0);
    int capabilityError = capabilityBytes >= 0 ? 0 : errno;
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    switch (g_nextExecutableInspectionFault.exchange(0)) {
      case 1:  // CapabilityPresent
        capabilityBytes = 20;
        capabilityError = 0;
        break;
      case 2:  // InspectionError
        capabilityBytes = -1;
        capabilityError = EIO;
        break;
      case 3:  // CapabilityAbsent
        capabilityBytes = -1;
        capabilityError = ENODATA;
        break;
      case 4:  // AttributesUnsupported
        capabilityBytes = -1;
        capabilityError = ENOTSUP;
        break;
      case 5:  // PermissionDenied
        capabilityBytes = -1;
        capabilityError = EACCES;
        break;
      default:
        break;
    }
#endif
    const CapabilityInspection inspection =
        classifyCapabilityInspection(capabilityBytes, capabilityError);
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    switch (inspection) {
      case CapabilityInspection::Present:
        g_capabilityPresent.fetch_add(1);
        break;
      case CapabilityInspection::Absent:
        g_capabilityAbsent.fetch_add(1);
        break;
      case CapabilityInspection::Unsupported:
        g_capabilityUnsupported.fetch_add(1);
        break;
      case CapabilityInspection::Error:
        g_capabilityInspectionErrors.fetch_add(1);
        break;
    }
#endif
    eligible = inspection == CapabilityInspection::Absent ||
               inspection == CapabilityInspection::Unsupported;
  }
  close(fd);
  return eligible;
}
#endif

// Everything the forked child reads. Prepared in the parent before fork() and
// never modified afterwards; the child receives it only by const reference.
struct PosixLaunchPlan {
  char* const* argv = nullptr;  // argv[0] is the executable; null-terminated
  int stdinFd = -1;             // child-side read end of the stdin pipe
  int stdoutFd = -1;            // child-side write end of the stdout pipe
  int stderrFd = -1;            // child-side write end of the stderr pipe
  int frameFd = -1;             // child-side frame read end, or -1
  int execStatusFd = -1;        // private exec-status write end (CLOEXEC)
  bool parentDeathSignal = false;  // Linux containment requested
  pid_t parentPid = -1;            // getpid() of the launching process
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  int testChildSetupFault = 0;
  int testPreExecStallMs = 0;
  int testNotificationFault = 0;
#endif
};

// LVK-E0B-CHILD-PATH-BEGIN
// The forked child's only code before exec. Every call here is
// async-signal-safe (dup2, fcntl, getppid, execv, write, _exit, and the
// test-only poll) except Linux prctl(), on which this relies as a
// Linux-specific direct system-call wrapper (Phase C-R2 §5.3, gate G-L1).
// No allocation, container, logging, exception, or lock.

// E0b-R1 (F02): bound on write() calls for one failure notification.
constexpr int kChildReportWriteAttempts = 8;
// Exit status of a child whose failure notification was delivered in full,
// and of one whose notification was not delivered (or only partly).
constexpr int kChildReportDeliveredExit = 127;
constexpr int kChildReportUndeliveredExit = 126;

// Writes the sizeof(int) failure value to the private exec-status pipe.
// The value is captured before the first attempt and never re-read. EINTR
// and a short count continue with the remaining bytes; any other error (or a
// zero count) stops. At most kChildReportWriteAttempts write() calls.
// Returns true only when every byte was written. A pipe write of at most
// PIPE_BUF bytes is atomic, so a short count is not expected; it is handled
// rather than assumed away. A true result does not prove the parent read it.
bool deliverChildLaunchFailure(const PosixLaunchPlan& plan, int error) noexcept {
  const char* bytes = reinterpret_cast<const char*>(&error);
  size_t written = 0;
  for (int attempt = 0;
       attempt < kChildReportWriteAttempts && written < sizeof(error);
       ++attempt) {
    size_t length = sizeof(error) - written;
    ssize_t result = 0;
    bool injected = false;
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    const int fault = plan.testNotificationFault;
    if ((fault == kNotifyFaultInterruptFirst && attempt == 0) ||
        fault == kNotifyFaultInterruptEvery) {
      result = -1;
      errno = EINTR;
      injected = true;
    } else if (fault == kNotifyFaultPermanent ||
               (fault == kNotifyFaultShortThenFailure && attempt > 0)) {
      result = -1;
      errno = EPIPE;
      injected = true;
    } else if ((fault == kNotifyFaultShortFirst ||
                fault == kNotifyFaultShortThenFailure) &&
               attempt == 0) {
      length = 1;
    }
#endif
    if (!injected) {
      result = write(plan.execStatusFd, bytes + written, length);
    }
    if (result > 0) {
      written += static_cast<size_t>(result);
      continue;
    }
    if (result < 0 && errno == EINTR) {
      continue;
    }
    return false;
  }
  return written == sizeof(error);
}

// Reports `error` through the private exec-status pipe, then exits. The exit
// status records whether the notification was delivered in full.
[[noreturn]] void reportChildLaunchFailure(const PosixLaunchPlan& plan,
                                           int error) noexcept {
  const bool delivered = deliverChildLaunchFailure(plan, error);
  _exit(delivered ? kChildReportDeliveredExit : kChildReportUndeliveredExit);
}

// Checked, EINTR-safe dup2. On success, also explicitly clears FD_CLOEXEC on
// the destination: POSIX leaves FD_CLOEXEC untouched (a real dup2 would
// clear it) when oldFd == newFd. Session pipes are kept above the fixed child
// descriptors, so that case does not arise; the check stays as a backstop.
bool dup2Checked(int oldFd, int newFd) noexcept {
  while (true) {
    if (dup2(oldFd, newFd) == newFd) {
      const int flags = fcntl(newFd, F_GETFD, 0);
      if (flags < 0) {
        return false;
      }
      if ((flags & FD_CLOEXEC) != 0 &&
          fcntl(newFd, F_SETFD, flags & ~FD_CLOEXEC) != 0) {
        return false;
      }
      return true;
    }
    if (errno == EINTR) {
      continue;
    }
    return false;
  }
}

[[noreturn]] void runPosixLaunchChild(const PosixLaunchPlan& plan) noexcept {
#if defined(__linux__)
  if (plan.parentDeathSignal) {
    // 1. Checked PR_SET_PDEATHSIG(SIGKILL). A failure is reported, never
    //    ignored, so containment is never silently absent.
    int armed = prctl(PR_SET_PDEATHSIG, static_cast<unsigned long>(SIGKILL),
                      0UL, 0UL, 0UL);
    int armError = errno;
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    if (plan.testChildSetupFault == kChildFaultParentDeathSignal) {
      armed = -1;
      armError = EINVAL;
    }
#endif
    if (armed != 0) {
      reportChildLaunchFailure(plan, armError);
    }
    // 2. The launching process may have died before step 1 armed the signal.
    pid_t parent = getppid();
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    if (plan.testChildSetupFault == kChildFaultParentIdentity) {
      parent = -1;
    }
#endif
    if (parent != plan.parentPid) {
      reportChildLaunchFailure(plan, ESRCH);
    }
  }
#endif
  // 3. The three stdio ends, and the fixed frame fd when enabled.
  if (!dup2Checked(plan.stdinFd, STDIN_FILENO) ||
      !dup2Checked(plan.stdoutFd, STDOUT_FILENO) ||
      !dup2Checked(plan.stderrFd, STDERR_FILENO) ||
      (plan.frameFd >= 0 &&
       !dup2Checked(plan.frameFd, kFrameTransportChildFd))) {
    reportChildLaunchFailure(plan, errno);
  }
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  if (plan.testPreExecStallMs > 0) {
    poll(nullptr, 0, plan.testPreExecStallMs);
  }
#endif
  // 4. Exec. On success the CLOEXEC exec-status pipe closes, which the parent
  //    observes as EOF; on failure errno is reported.
  execv(plan.argv[0], plan.argv);
  reportChildLaunchFailure(plan, errno);
}
// LVK-E0B-CHILD-PATH-END

// Reads exactly `length` bytes from `fd`, accumulating across multiple
// read() calls (a single read() is not guaranteed to deliver the full count
// even for one atomic writer-side write). Returns the total byte count:
// 0 means clean EOF before any byte arrived (the expected "exec succeeded"
// signal on the exec-error pipe); `length` means a complete value was read;
// any other non-negative value means EOF arrived mid-value (an ambiguous,
// not-fully-readable outcome the caller must fail closed on); -1 means a
// hard read error. EINTR is retried without affecting the result.
// Deadline-bounded exec-status read: waits at most `deadlineMs` (one absolute
// deadline, via poll) to accumulate up to `length` bytes. Returns:
//   0                  -> clean EOF before any byte: no failure was
//                         reported (exec succeeded and the CLOEXEC pipe
//                         closed, or the child's notification was not
//                         delivered; E0b-R1 F02 -- READY is the proof)
//   length             -> full payload (child reported a setup/exec failure)
//   1..length-1        -> partial EOF (ambiguous)
//   -1                 -> deadline expired, hard poll/read error, or EOF
//                         with an ambiguous state (all ambiguous)
// The caller treats anything other than 0 or length as an ambiguous failure
// that must fail closed. EINTR is retried against the SAME deadline, so a
// stalled child before exec cannot hang launch ahead of readyTimeoutMs.
ssize_t readExactBounded(
    int fd, void* buffer, std::size_t length, int deadlineMs) {
  const long long deadline = nowMs() + deadlineMs;
  std::size_t totalRead = 0;
  while (totalRead < length) {
    const long long remaining = deadline - nowMs();
    if (remaining <= 0) {
      return -1;  // deadline expired -> ambiguous
    }
    struct pollfd pfd{};
    pfd.fd = fd;
    pfd.events = POLLIN;
    const int polled = poll(&pfd, 1, static_cast<int>(remaining));
    if (polled < 0) {
      if (errno == EINTR) {
        continue;  // retry against the same deadline
      }
      return -1;  // hard poll error -> ambiguous
    }
    if (polled == 0) {
      return -1;  // slice/deadline timeout -> ambiguous
    }
    if ((pfd.revents & (POLLIN | POLLHUP | POLLERR)) == 0) {
      continue;
    }
    const ssize_t result =
        read(fd, static_cast<char*>(buffer) + totalRead, length - totalRead);
    if (result < 0) {
      if (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK) {
        continue;
      }
      return -1;  // hard read error -> ambiguous
    }
    if (result == 0) {
      // EOF: 0 total is the success signal; a partial total is ambiguous.
      return static_cast<ssize_t>(totalRead);
    }
    totalRead += static_cast<std::size_t>(result);
  }
  return static_cast<ssize_t>(totalRead);  // == length: child-reported failure
}

// Reaps the child if it has exited, using WNOHANG only -- never a blocking
// waitpid. Returns true when the child was successfully reaped or is
// already gone (ECHILD); false while still running or on a
// transient/unknown error (pid ownership is NOT cleared on such errors).
bool tryReap(pid_t& pid) {
  if (pid < 0) {
    return true;
  }
  while (true) {
    int status = 0;
    const pid_t result = waitpid(pid, &status, WNOHANG);
    if (result == pid) {
      pid = -1;
      return true;
    }
    if (result == 0) {
      return false;  // still running
    }
    // result < 0
    if (errno == EINTR) {
      continue;
    }
    if (errno == ECHILD) {
      pid = -1;  // already reaped elsewhere / no such child
      return true;
    }
    return false;  // other error: keep pid ownership, treat as not complete
  }
}

// The single kill+reap primitive used by every production termination path
// (launch failure after an ambiguous/reported exec outcome, O_NONBLOCK setup
// failure, and forced shutdown via platformForceTerminate) so there is
// exactly one bounded-cleanup implementation to reason about. Never calls a
// blocking waitpid: kill() is checked (EINTR-retried), then the child is
// reaped via a deadline-bounded waitpid(WNOHANG) loop. Returns Released only
// on a confirmed reap or confirmed ECHILD; otherwise a finer unresolved
// outcome, with pid left untouched so the caller can honestly represent
// unresolved ownership rather than silently discarding it.
ChildCleanupOutcome killAndReapBounded(pid_t& pid, int deadlineMs) {
  if (pid < 0) {
    return ChildCleanupOutcome::NoChild;
  }

#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  // E0b test-only: model a failed termination request. No kill is issued and
  // nothing is reaped; the caller keeps ownership exactly as for a real
  // kill() failure.
  if (g_forceNextChildTerminateFailure.exchange(false)) {
    return ChildCleanupOutcome::TerminateFailed;
  }
#endif

  bool killDelivered = false;
  while (true) {
    if (kill(pid, SIGKILL) == 0) {
      killDelivered = true;  // signal delivered (also true for a zombie)
      break;
    }
    if (errno == EINTR) {
      continue;
    }
    // ESRCH/EPERM/other: a signal-delivery failure alone doesn't prove the
    // child's fate, so still attempt the bounded reap below.
    break;
  }

#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  // Test-only: model an unconfirmed reap without an actually-stuck process,
  // so the durable-ownership transfer path runs deterministically. SIGKILL
  // was issued above, so the child dies and a later registry reap collects
  // it; we just skip the reap loop here and report it still-running.
  if (g_forceNextChildCleanupTimeout.exchange(false)) {
    return ChildCleanupOutcome::StillRunning;
  }
#endif

  const long long deadline = nowMs() + deadlineMs;
  while (true) {
    if (tryReap(pid)) {
      return ChildCleanupOutcome::Released;  // reaped, or confirmed ECHILD
    }
    if (nowMs() >= deadline) {
      // pid left as-is: unresolved. Distinguish "still alive at deadline"
      // from "the terminate request itself failed" for the caller.
      return killDelivered ? ChildCleanupOutcome::StillRunning
                           : ChildCleanupOutcome::TerminateFailed;
    }
    sleepMs(2);
  }
}

// Process-wide guard preventing two durable cleanup owners from ever
// waitpid()-ing the same pid: after one owner reaps it and the slot is
// recycled by the OS, a second owner could otherwise reap an unrelated (or
// a newly-launched) child. A pid's ownership is claimed exactly once at
// transfer and released when its PidCleanup entry is destroyed.
//
// v0.16.0 E0a (R7): the mutex and set are the single process-wide state in
// helper_pid_claim_state.h, shared with HelperProcessCleanupRegistry. Its
// constructor completes their construction first, so they outlive the
// registry's final drain and residual entry destruction.
using pid_claim_state::ownedPidMutex;
using pid_claim_state::ownedPidSet;
// Transient placeholder key used only to force one std::set node allocation
// inside prepareClaim(): inserted and immediately extracted under the lock so
// the resulting node's memory can be reused, post-fork, for the real pid
// WITHOUT a second allocation (see PidCleanup::activateClaim). Never a real
// child pid: fork() only ever yields pids > 0, so this negative sentinel can
// never collide with an actual owned pid.
constexpr pid_t kPidClaimSentinel = -1;
void releasePidOwnership(pid_t pid) {
  std::lock_guard<std::mutex> lock(ownedPidMutex());
  ownedPidSet().erase(pid);
}
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
// Test-only direct probe of the process-wide pid-ownership set's uniqueness --
// the exact invariant PidCleanup::activateClaim() relies on for exact-once
// waitpid ownership (both operate on the one ownedPidSet()). Production no
// longer inserts through this path (it inserts a preallocated node via
// activateClaim so the post-fork commit never allocates), so it is compiled
// out of production binaries.
bool claimPidOwnership(pid_t pid) {
  std::lock_guard<std::mutex> lock(ownedPidMutex());
  return ownedPidSet().insert(pid).second;  // false if already owned
}
#endif

// Bounded number of EINTR retries for the WNOHANG reap performed inside the
// pid-claim critical section (reapAndReleaseLocked). WNOHANG never blocks, so a
// single syscall is the norm; this small cap keeps the critical section bounded
// even under a pathological signal storm without an unbounded loop while
// holding ownedPidMutex(). If still interrupted after this many tries, the reap
// is simply deferred to a later poll() (the claim is retained).
constexpr int kPidReapEintrRetries = 8;

// Outcome of PidCleanup::activateClaim, so the caller can tell the ONLY safe-
// to-drop failure (an active durable owner already holds this exact pid's claim)
// apart from a genuine contradiction (no node was ever prepared), and never
// discards a live direct pid on the latter.
enum class PidClaimResult {
  Claimed,          // the preallocated node was reinserted with pid; this entry
                    // now owns the process-wide claim for it
  DuplicateActive,  // pid is already present in ownedPidSet(); by the claim-
                    // aware reap contract (see reapAndReleaseLocked) that means
                    // an ACTIVE durable owner still holds its UNREAPED claim --
                    // never a reaped-but-not-yet-erased stale remnant
  NoPreparedNode,   // defensive/unreachable: prepareClaim() never ran, so no
                    // node exists to claim with (a launched session always
                    // prepared one pre-fork)
};

// Durable registry entry that owns an unresolved POSIX child pid whose bounded
// reap timed out. It retains a phase: when the transferring kill(SIGKILL) was
// CONFIRMED delivered, poll() only reaps via a non-blocking waitpid(WNOHANG)
// (never re-signalling -- avoiding any pid-reuse hazard); when delivery was
// NOT confirmed (the kill request itself failed), poll() first RETRIES
// kill(SIGKILL) so the child is actually asked to die, because a WNOHANG reap
// alone can never resolve a still-running child that was never signalled.
// ESRCH from kill is NOT treated as reap confirmation; only the waitpid
// confirms release. On resolve (or destruction) it releases the process-wide
// ownership claim (if one was ever made -- see adopt()).
//
// v0.13.0 (#534 final-ownership hardening): allocated BEFORE any child
// exists (see platformLaunch) -- it begins owning no pid and adopts the real
// one, noexcept, the instant the caller decides to commit it. This is what
// removes the historical contradiction: there is no window, after the child
// has been created, where forming this entry could still fail -- an
// unresolved shutdown can ALWAYS commit this already-allocated entry with no
// further allocation (process-wide pid-ownership claiming still happens at
// the caller, immediately before adopt(), exactly as before).
class PidCleanup : public PendingCleanup {
 public:
  PidCleanup() : PendingCleanup(CleanupKind::ChildProcess) {}

  PidCleanup(const PidCleanup&) = delete;
  PidCleanup& operator=(const PidCleanup&) = delete;

  // v0.13.0 (#534 allocation-free final cleanup): preallocates the single
  // std::set node this entry will use to claim process-wide pid ownership,
  // BEFORE any child exists. Inserting a transient sentinel forces exactly one
  // node allocation, which extract() then hands to us to keep -- so the
  // real-pid insert done post-fork (activateClaim) never allocates. Returns
  // false on allocation failure (the local fallback drops this entry before
  // any child exists). Called at most once per
  // entry, strictly pre-fork -- the only place this may allocate.
  bool prepareClaim() {
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    if (g_forceNextPidClaimPrepFailure.exchange(false)) {
      return false;  // simulate the pre-fork node allocation failing
    }
#endif
    try {
      std::lock_guard<std::mutex> lock(ownedPidMutex());
      auto& set = ownedPidSet();
      const auto inserted = set.insert(kPidClaimSentinel);
      if (!inserted.second) {
        return false;  // sentinel unexpectedly present (never in correct code)
      }
      claimNode_ = set.extract(inserted.first);  // keep the node; no dealloc
    } catch (...) {
      return false;  // out of memory: nothing retained, caller fails closed
    }
    return static_cast<bool>(claimNode_);
  }

  // Claims process-wide ownership of the real `pid` by reinserting the
  // preallocated node (its key overwritten) into ownedPidSet(), under
  // ownedPidMutex() -- the SAME lock the claim-aware reap (reapAndReleaseLocked)
  // holds across its confirming waitpid + erase. Never allocates (the node was
  // allocated in prepareClaim) and never throws (std::less<pid_t> is noexcept,
  // and insert(node_type&&) does no allocation), so it is safe on the
  // destructor emergency path. On an insert collision the recovered node is
  // retained for release and NO second owner is created, preserving exact-once
  // waitpid ownership (see PidClaimResult for how the caller must treat each
  // outcome).
  PidClaimResult activateClaim(pid_t pid) noexcept {
    std::lock_guard<std::mutex> lock(ownedPidMutex());
    if (!claimNode_) {
      return PidClaimResult::NoPreparedNode;
    }
    claimNode_.value() = pid;
    auto result = ownedPidSet().insert(std::move(claimNode_));
    if (!result.inserted) {
      claimNode_ = std::move(result.node);  // recover node so it is freed
      return PidClaimResult::DuplicateActive;
    }
    return PidClaimResult::Claimed;
  }

  // Adopts the real pid. Never throws (plain assignments): must be safely
  // callable the instant the caller has claimed process-wide pid ownership
  // (via activateClaim), whether or not this entry ever ends up committed to
  // the registry.
  void adopt(pid_t pid, bool killDelivered) noexcept {
    pid_ = pid;
    killDelivered_ = killDelivered;
  }

  ~PidCleanup() override {
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    pid_claim_state::witness::notePidCleanupDestroyed(pid_ >= 0);
#endif
    if (pid_ >= 0) {
      releasePidOwnership(pid_);
    }
    // If prepared but never activated (pid_ still -1), claimNode_ holds the
    // still-owned preallocated node; ~node_type frees it here exactly once. A
    // successfully activated claim moved the node into the set, so claimNode_
    // is already empty and the erase above is the sole release.
  }

  bool poll() override {
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    const bool heldClaim = pid_ >= 0;
    const bool resolved = pollOwnedPid();
    pid_claim_state::witness::notePidCleanupPoll(heldClaim && resolved);
    return resolved;
#else
    return pollOwnedPid();
#endif
  }

 private:
  bool pollOwnedPid() {
    if (pid_ < 0) {
      return true;
    }
    if (!killDelivered_) {
      // Prior kill was unconfirmed: retry it (non-blocking). kill()==0 (also
      // true for a zombie) confirms delivery; ESRCH/EPERM leave it unconfirmed
      // for a later retry, and are never treated as a reap. The claim-aware
      // reap below is the sole release confirmation. Issued OUTSIDE
      // ownedPidMutex(): the child is still owned (unreaped, so the OS cannot
      // have recycled its pid), so signalling it needs no set serialization.
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
      g_durableKillRetries.fetch_add(1);
#endif
      if (kill(pid_, SIGKILL) == 0) {
        killDelivered_ = true;
      }
    }
    return reapAndReleaseLocked();
  }

  // Claim-aware reap: performs the confirming WNOHANG waitpid AND the matching
  // ownedPidSet() erase atomically inside ONE ownedPidMutex() critical section,
  // so no concurrent activateClaim() can ever observe this pid reaped-but-still-
  // claimed (the pid-reuse race). Non-blocking (WNOHANG) and bounded (EINTR
  // retried a small fixed number of times, then deferred to a later poll). On a
  // confirmed reap or ECHILD it erases the pid and clears pid_ (resolved -> the
  // entry may be dropped); otherwise it retains both the claim and pid_. Erases
  // the set entry DIRECTLY rather than via releasePidOwnership(), which would
  // re-lock ownedPidMutex() and self-deadlock.
  bool reapAndReleaseLocked() {
    std::lock_guard<std::mutex> lock(ownedPidMutex());
    if (pid_ < 0) {
      return true;  // already resolved
    }
    for (int attempt = 0; attempt < kPidReapEintrRetries; ++attempt) {
      int status = 0;
      const pid_t result = waitpid(pid_, &status, WNOHANG);
      if (result == pid_) {
        ownedPidSet().erase(pid_);  // erase THIS pid, atomic with the reap
        pid_ = -1;
        return true;
      }
      if (result == 0) {
        return false;  // still running: retain claim + pid_
      }
      // result < 0
      if (errno == EINTR) {
        continue;  // bounded retry within the same critical section
      }
      if (errno == ECHILD) {
        ownedPidSet().erase(pid_);  // already reaped/gone: erase the claim now
        pid_ = -1;
        return true;
      }
      return false;  // other error: retain; a later poll() retries
    }
    return false;  // persistent EINTR: defer to a later poll(), still claimed
  }

  pid_t pid_ = -1;
  bool killDelivered_ = false;
  // Preallocated (pre-fork) std::set node reused to claim pid ownership
  // without a post-fork allocation. Non-empty from prepareClaim() until either
  // activateClaim() moves it into ownedPidSet() or this entry is destroyed.
  std::set<pid_t>::node_type claimNode_;
};

// Adopts `pid` into the session's already-prepared PidCleanup fallback
// and commits it to the durable registry (which
// outlives the session and reaps it later via bounded WNOHANG).
//
// v0.13.0 (#534 final-ownership hardening; allocation-free): infallible AND
// allocation-free. The fallback object, its registry capacity, AND the
// std::set node used to claim pid ownership were all reserved/preallocated
// before this child ever existed (see platformLaunch / PidCleanup::
// prepareClaim), so this is now just activateClaim() (noexcept, reuses the
// preallocated node) + adopt() (noexcept) + reservation.commit()
// (non-throwing, capacity pre-grown at reserve) -- no allocation anywhere,
// cannot throw. This is what makes the destructor emergency path (see
// HelperProcessSession::emergencyResolveChildOwnership) genuinely noexcept.
// activateClaim() now reports WHY it failed (see PidClaimResult), so a live
// direct pid is dropped ONLY when the drop is provably safe. Clears `pid` and
// consumes the fallback on a successful transfer.
// v0.13.0 (#592): returns true only when this call actually commits child
// ownership to HelperProcessCleanupRegistry (the Claimed case that reaches
// adopt() + reservation.commit() below). Observability only -- the return
// value changes no transfer behavior, control flow, ownership semantics, or
// allocation guarantee.
bool transferPidToRegistry(
    PreparedChildFallback<PidCleanup>& fallback, pid_t& pid,
    bool terminationDelivered) {
  if (pid < 0 || !fallback.entry) {
    return false;  // nothing to transfer
  }
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  // E0b-R1 test-only: ClaimUnavailable is a temporary rejection with the
  // prepared node intact (nothing committed; the caller keeps the pid and the
  // fallback; production cannot produce it); CommitUnconfirmed commits
  // normally but reports false. E0b-R2 test-only: MissingClaimNode replaces
  // the prepared entry by an unprepared one, so the real activateClaim()
  // below reports NoPreparedNode now and for every later transfer of this
  // child (the actual, permanent invariant breach).
  const int transferFault = g_nextRegistryTransferFault.exchange(0);
  if (transferFault == 2) {
    return false;
  }
  if (transferFault == 3) {
    fallback.entry = std::make_unique<PidCleanup>();
  }
#endif
  switch (fallback.entry->activateClaim(pid)) {
    case PidClaimResult::Claimed:
      break;  // sole owner established; adopt + commit below
    case PidClaimResult::DuplicateActive:
      // The pid is present in ownedPidSet(). Because the claim-aware reap now
      // erases a pid atomically with its confirming waitpid (see
      // reapAndReleaseLocked), a present pid means an ACTIVE durable owner
      // still holds this exact child's UNREAPED claim -- there is no reaped-
      // but-not-yet-erased stale window. A live NEW child can never share an
      // unreaped pid (the zombie holds the number), so this is only reachable
      // when `pid` already IS that durable owner's child. Drop our duplicate
      // tracking and release the now-unused reservation; never create a second
      // waitpid owner. (Unreachable in correct code, since a transferred pid is
      // always cleared, but now provably safe if it ever occurs.)
      pid = -1;
      fallback = {};
      return false;
    case PidClaimResult::NoPreparedNode:
      // Contradiction: a launched session always prepared its claim node
      // pre-fork, so this is unreachable. Do NOT drop the pid on this non-
      // duplicate failure -- retain direct ownership (leave `pid` and the
      // fallback with the caller) rather than misattribute or silently discard
      // the child. The caller's platformReleaseChildProcess path releases the
      // still-held reservation.
      return false;
  }
  fallback.entry->adopt(pid, terminationDelivered);
  fallback.reservation.commit(std::move(fallback.entry));
  pid = -1;  // ownership moved to the registry entry
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  if (transferFault == 1) {
    return false;
  }
#endif
  return true;
}

// Uniform (platform-parallel) transfer entry used by stop(): moves an
// unresolved child (POSIX pid) to the durable registry. Returns true only
// when a commit actually occurred (see transferPidToRegistry above).
bool transferChildProcessToRegistry(
    HelperSessionHandles& handles, bool terminationDelivered) {
  return transferPidToRegistry(
      handles.childFallback, handles.pid, terminationDelivered);
}

LaunchResult platformLaunch(
    HelperSessionHandles& handles,
    const HelperSessionConfig& config,
    const std::vector<std::string>& arguments,
    std::uint32_t generation) {
  const bool enableFrameTransport = config.enableFrameTransport;
  // Writing to a helper that has closed its stdin must yield EPIPE, never a
  // process-terminating SIGPIPE. Set once, process-wide; idempotent.
  static const bool ignoredSigpipe = []() {
    signal(SIGPIPE, SIG_IGN);
    return true;
  }();
  (void)ignoredSigpipe;

  // v0.13.0 (#534 final-ownership hardening): reserve durable-registry
  // capacity and pre-allocate the platform cleanup entry BEFORE any child
  // exists, so an unresolved shutdown (or launch failure after fork()) can
  // always commit it (adopt + commit, both noexcept/non-throwing -- see
  // transferPidToRegistry) with no allocation-failure corner left at
  // destruction time. Failure here means launch fails closed before any
  // pipe/fork() activity: no child, no reservation left outstanding.
  auto& registry = HelperProcessCleanupRegistry::instance();
  PreparedChildFallback<PidCleanup> fallback{
      registry.reserveChildFallback(config.transportLane, generation), nullptr};
  if (!fallback.reservation) {
    return LaunchResult::FailedBeforeChild;
  }
  try {
    fallback.entry = std::make_unique<PidCleanup>();
  } catch (...) {
    return LaunchResult::FailedBeforeChild;
  }
  // Preallocate (pre-fork) the std::set node this session's fallback will use
  // to claim pid ownership, so an unresolved shutdown's transfer never
  // allocates after the child exists. Any allocation failure here is still
  // strictly before fork(). The local reservation rolls back.
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  // E0b test-only: the lane-scoped equivalent of a failed prepareClaim().
  if (g_forceNextPidClaimPrepFailureForLane[seamLaneIndex(config.transportLane)]
          .exchange(false)) {
    return LaunchResult::FailedBeforeChild;
  }
#endif
  if (!fallback.entry->prepareClaim()) {
    return LaunchResult::FailedBeforeChild;
  }

  // v0.16.0 E0b: the child's argv storage, built before fork(). It points
  // into config.executablePath and `arguments`, which stay alive and
  // unmodified for the whole launch. Allocation failure fails closed here.
  std::vector<char*> argv;
  if (!preparePosixLaunchArgv(config.executablePath, arguments, argv)) {
    return LaunchResult::FailedBeforeChild;
  }

  // v0.16.0 E0b: the closed containment policy. start() has already rejected
  // an unsupported value and any policy unavailable on this platform, so on
  // non-Linux POSIX this is always false.
  const bool parentDeathSignal = launchRequestsParentDeathSignal(config);
#if defined(__linux__)
  // Credential-changing executables are rejected before fork, outside the
  // launch critical section (the inspection may touch the file system).
  if (parentDeathSignal &&
      !executableEligibleForParentDeathSignal(config.executablePath.c_str())) {
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    g_launchCredentialRejections.fetch_add(1);
#endif
    return LaunchResult::FailedBeforeChild;
  }
#else
  if (parentDeathSignal) {
    return LaunchResult::FailedBeforeChild;  // never downgraded
  }
#endif

  int stdinPipe[2] = {-1, -1};
  int stdoutPipe[2] = {-1, -1};
  int stderrPipe[2] = {-1, -1};
  int execErrPipe[2] = {-1, -1};
  int framePipe[2] = {-1, -1};

  const auto closeAll = [&]() {
    closeFdOnce(stdinPipe[0]);
    closeFdOnce(stdinPipe[1]);
    closeFdOnce(stdoutPipe[0]);
    closeFdOnce(stdoutPipe[1]);
    closeFdOnce(stderrPipe[0]);
    closeFdOnce(stderrPipe[1]);
    closeFdOnce(execErrPipe[0]);
    closeFdOnce(execErrPipe[1]);
    closeFdOnce(framePipe[0]);
    closeFdOnce(framePipe[1]);
  };

  // v0.16.0 E0b: the launch critical section. It covers descriptor creation,
  // fork(), and the parent's closing of the child-side ends, so no concurrent
  // launch can fork while this launch's child-side ends exist. Every return
  // below releases it (destructor); the parent releases it explicitly before
  // any wait. Taken after every registry and pid-claim lock has been released.
  PosixLaunchCriticalSection critical;
  if (!critical.acquire()) {
    return LaunchResult::FailedBeforeChild;
  }

  // Every session pipe is close-on-exec from creation (atomically on Linux)
  // and above the child's fixed descriptors, so only the three stdio
  // descriptors (and the fixed frame fd, when enabled), re-established by the
  // child's dup2, survive exec. The exec-status write end in particular must
  // close on a successful exec, or the parent would wait for EOF instead of
  // observing it promptly. Any failure aborts the launch before fork().
  if (!createLaunchPipe(stdinPipe, LaunchPipe::Stdin) ||
      !createLaunchPipe(stdoutPipe, LaunchPipe::Stdout) ||
      !createLaunchPipe(stderrPipe, LaunchPipe::Stderr) ||
      !createLaunchPipe(execErrPipe, LaunchPipe::ExecStatus) ||
      (enableFrameTransport &&
       !createLaunchPipe(framePipe, LaunchPipe::Frame))) {
    closeAll();
    return LaunchResult::FailedBeforeChild;
  }

  PosixLaunchPlan plan;
  plan.argv = argv.data();
  plan.stdinFd = stdinPipe[0];
  plan.stdoutFd = stdoutPipe[1];
  plan.stderrFd = stderrPipe[1];
  plan.frameFd = enableFrameTransport ? framePipe[0] : -1;
  plan.execStatusFd = execErrPipe[1];
  plan.parentDeathSignal = parentDeathSignal;
  plan.parentPid = getpid();
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  {
    const std::size_t lane = seamLaneIndex(config.transportLane);
    plan.testChildSetupFault = g_nextChildSetupFaultForLane[lane].exchange(0);
    plan.testPreExecStallMs = g_nextPreExecStallMsForLane[lane].exchange(0);
    plan.testNotificationFault =
        g_nextChildNotificationFaultForLane[lane].exchange(0);
    if (plan.parentDeathSignal) {
      g_launchContained.fetch_add(1);
    }
    g_launchForkAttempts.fetch_add(1);
    if (t_holdsPosixLaunchMutex) {
      g_launchForksInsideCriticalSection.fetch_add(1);
    }
  }
#endif

  const pid_t pid = fork();
  if (pid < 0) {
    closeAll();
    return LaunchResult::FailedBeforeChild;
  }

  if (pid == 0) {
    runPosixLaunchChild(plan);  // never returns
  }

  // Parent: close the child-side ends and the write end of the error pipe,
  // then leave the critical section before any wait.
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  // E0b-R1 (F04) negative control only: keep a close-on-exec duplicate of the
  // child's stdout write end, so the helper's exit cannot produce EOF.
  if (g_retainNextStdoutWriterForLane[seamLaneIndex(config.transportLane)]
          .exchange(false)) {
    const int retained = fcntl(stdoutPipe[1], F_DUPFD_CLOEXEC, kMinLaunchPipeFd);
    const int previous = g_retainedStdoutWriter.exchange(retained);
    if (previous >= 0) {
      close(previous);
    }
  }
#endif
  closeFdOnce(stdinPipe[0]);
  closeFdOnce(stdoutPipe[1]);
  closeFdOnce(stderrPipe[1]);
  closeFdOnce(execErrPipe[1]);
  if (enableFrameTransport) {
    closeFdOnce(framePipe[0]);
  }
  critical.release();

#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  g_launchExecWaitsEntered.fetch_add(1);
  if (t_holdsPosixLaunchMutex) {
    g_launchExecWaitsInside.fetch_add(1);
  }
#endif

  // Classify the child's setup/exec report, bounded by launchTimeoutMs. A
  // full errno payload (== sizeof) => child-reported failure. Partial EOF,
  // poll/read error, or deadline expiry => ambiguous; fails closed. Clean EOF
  // (readExactBounded == 0) => NoFailureReported: exec succeeded, OR the
  // child's notification was not delivered (E0b-R1 F02: the child retries
  // EINTR and short writes within a bound, and exits with
  // kChildReportUndeliveredExit when delivery still fails). Zero-byte EOF is
  // therefore not proof of exec. It only permits the READY handshake, which
  // is the startup proof: a child that did not exec runs no helper code and
  // cannot emit READY, so it fails the session at READY (ChildExit or
  // ReadyTimeout) and is resolved like any launched child.
  enum class ExecOutcome { NoFailureReported, ChildReportedFailure, Ambiguous };
  int childErrno = 0;
  const ssize_t reported = readExactBounded(
      execErrPipe[0], &childErrno, sizeof(childErrno), config.launchTimeoutMs);
  closeFdOnce(execErrPipe[0]);

  ExecOutcome execOutcome;
  if (reported == 0) {
    execOutcome = ExecOutcome::NoFailureReported;
  } else if (reported == static_cast<ssize_t>(sizeof(childErrno))) {
    execOutcome = ExecOutcome::ChildReportedFailure;
  } else {
    execOutcome = ExecOutcome::Ambiguous;  // -1 (timeout/error) or partial
  }

#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  // Test-only: override the classification for the next launch so the
  // ambiguous-exec-status handling (fail closed + bounded child cleanup) can
  // be exercised deterministically. Consumed once.
  switch (g_nextExecStatusInjection.exchange(0)) {
    case 1:  // Timeout
    case 2:  // PartialEof
    case 3:  // HardError
      execOutcome = ExecOutcome::Ambiguous;
      break;
    default:
      break;
  }
  // E0b: the lane-scoped variant, consumed only by a launch on its lane.
  switch (g_nextExecStatusInjectionForLane[seamLaneIndex(config.transportLane)]
              .exchange(0)) {
    case 1:  // Timeout
    case 2:  // PartialEof
    case 3:  // HardError
      execOutcome = ExecOutcome::Ambiguous;
      break;
    default:
      break;
  }
  switch (execOutcome) {
    case ExecOutcome::NoFailureReported:
      g_launchExecNoFailureReported.fetch_add(1);
      break;
    case ExecOutcome::ChildReportedFailure:
      g_launchExecChildReported.fetch_add(1);
      break;
    case ExecOutcome::Ambiguous:
      g_launchExecAmbiguous.fetch_add(1);
      break;
  }
#endif

  // Shared post-fork failure cleanup: never begin the ready handshake unless
  // the child reported no failure. The child was created, so ownership must
  // be conclusively released, committed to the durable registry, or (E0b-R1)
  // kept by this session -- never dropped from a local variable.
  //
  // v0.13.0 (#534 final-ownership hardening): the commit never allocates
  // (the fallback and its registry capacity were reserved before this child
  // ever existed -- see the top of this function).
  //
  // v0.16.0 E0b-R1 (F01): the transfer's result decides the outcome. Only a
  // confirmed commit is FailedOwnershipTransferred. If the transfer did not
  // confirm a commit and the pid is still with this launch (the claim could
  // not be activated), the session becomes its sole owner (handles.pid,
  // launched); the child is never dropped from a local variable.
  //
  // E0b-R2 (bounded residual accepted as OD-E0b-R2-C-01): with the actual
  // missing claim node (NoPreparedNode) every later transfer also fails.
  // stop(), the emergency path, and the destructor then resolve the child
  // only if their bounded termination and reap succeed; otherwise they still
  // release the fallback, clear launched, and mark cleanup complete while the
  // pid is unowned. The owner accepted exactly that invariant-breaking
  // residual, not a general leak; see TRACKING_SPEC section 15.3.
  // E6-D: membershipUnverified is true when the contained child never proved
  // it exec'd (a reported pre-exec failure or an ambiguous exec status).
  // E6-D-R1 (F01): a clean exec-status EOF is not that proof either; only a
  // valid READY line is (start()). A parent-side descriptor failure after a
  // clean EOF occurs before READY, so it is unverified too.
  const auto failAfterChild = [&](bool membershipUnverified) -> LaunchResult {
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    if (t_holdsPosixLaunchMutex) {
      g_launchFailureCleanupsInside.fetch_add(1);
    }
#endif
    handles.membershipUnverified = parentDeathSignal && membershipUnverified;
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    armLaunchFailureCleanupTimeoutForTest(config.transportLane);
#endif
    pid_t deadChild = pid;
    const ChildCleanupOutcome outcome =
        killAndReapBounded(deadChild, kDefaultChildCleanupDeadlineMs);
    closeFdOnce(stdinPipe[1]);
    closeFdOnce(stdoutPipe[0]);
    closeFdOnce(stderrPipe[0]);
    closeFdOnce(framePipe[1]);
    if (childOwnershipReleased(outcome)) {
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
      g_launchFailuresReleased.fetch_add(1);
#endif
      return LaunchResult::FailedChildReleased;
    }
    if (parentDeathSignal && membershipUnverified) {
      // E6-D (Phase D-R2 section 4.2): ContainmentCompromise. P is stored and
      // the witness attached to the prepared entry before any commit.
      handles.compromiseWitness = recordContainmentCompromise();
      if (fallback.entry) {
        fallback.entry->attachCompromiseWitness(handles.compromiseWitness);
      }
    }
    if (transferPidToRegistry(
            fallback, deadChild, terminationConfirmedDelivered(outcome))) {
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
      g_launchFailuresTransferred.fetch_add(1);
#endif
      return LaunchResult::FailedOwnershipTransferred;
    }
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    g_launchFailuresUnconfirmed.fetch_add(1);
#endif
    if (deadChild >= 0) {
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
      g_launchFailuresRetained.fetch_add(1);
#endif
      handles.pid = deadChild;
      handles.childFallback = std::move(fallback);
      handles.launched = true;
    }
    return LaunchResult::FailedOwnershipUnconfirmed;
  };

  if (execOutcome != ExecOutcome::NoFailureReported) {
    return failAfterChild(true);
  }

  if (enableFrameTransport) {
    // The frame-write descriptor must only be published once O_NONBLOCK is
    // proven established; platformWriteFrame relies on this unconditionally.
    // If either fcntl fails, the descriptor cannot be trusted non-blocking:
    // fail closed and release/transfer the already-launched child.
    const int flags = fcntl(framePipe[1], F_GETFL, 0);
    bool nonBlockOk =
        flags >= 0 && fcntl(framePipe[1], F_SETFL, flags | O_NONBLOCK) == 0;
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    {
      int expected = kLaunchDescriptorFrameNonBlockFailure;
      if (g_nextLaunchDescriptorFailure.compare_exchange_strong(expected, 0)) {
        nonBlockOk = false;
      }
    }
#endif
    if (!nonBlockOk) {
      // E6-D-R1 (F01): before READY, so the child's membership is unverified.
      return failAfterChild(true);
    }
  }

  handles.stdinWrite = stdinPipe[1];
  handles.stdoutRead = stdoutPipe[0];
  handles.stderrRead = stderrPipe[0];
  handles.frameWrite = framePipe[1];
  handles.pid = pid;
  handles.launched = true;
  handles.childFallback = std::move(fallback);
  return LaunchResult::Launched;
}

bool platformWriteAll(
    HelperSessionHandles& handles, const char* data, std::size_t length) {
  if (handles.stdinWrite < 0) {
    return false;
  }
  std::size_t written = 0;
  while (written < length) {
    const ssize_t chunk =
        write(handles.stdinWrite, data + written, length - written);
    if (chunk > 0) {
      written += static_cast<std::size_t>(chunk);
    } else if (chunk < 0 && (errno == EINTR || errno == EAGAIN)) {
      continue;
    } else {
      return false;  // includes EPIPE (helper closed its stdin)
    }
  }
  return true;
}

// Bounded, non-blocking read pump for both stdout and stderr. Polls with a
// short slice (capped at 5ms) so the caller's own deadline loop remains in
// control of total elapsed time; a poll() timeout or EINTR simply returns
// with no data read, and the caller re-loops against its own deadline. Only
// reads a stream once poll() has reported it ready (POLLIN/POLLHUP/POLLERR),
// so this never issues a blocking read without readiness.
void platformPump(
    HelperSessionHandles& handles,
    int timeoutMs,
    std::string& stdoutBuffer,
    bool& stdoutEof,
    std::string& stderrBuffer,
    bool& stderrEof) {
  struct pollfd fds[2];
  int slot[2];
  nfds_t count = 0;
  if (!stdoutEof && handles.stdoutRead >= 0) {
    fds[count].fd = handles.stdoutRead;
    fds[count].events = POLLIN;
    fds[count].revents = 0;
    slot[count] = 0;
    ++count;
  }
  if (!stderrEof && handles.stderrRead >= 0) {
    fds[count].fd = handles.stderrRead;
    fds[count].events = POLLIN;
    fds[count].revents = 0;
    slot[count] = 1;
    ++count;
  }
  if (count == 0) {
    return;
  }

  const int slice = timeoutMs < 0 ? 5 : (timeoutMs < 5 ? timeoutMs : 5);
  const int polled = poll(fds, count, slice);
  if (polled <= 0) {
    return;  // slice timeout or EINTR: caller re-loops against its own deadline
  }

  char buffer[4096];
  for (nfds_t index = 0; index < count; ++index) {
    if ((fds[index].revents & (POLLIN | POLLHUP | POLLERR)) == 0) {
      continue;
    }
    std::string& target = slot[index] == 0 ? stdoutBuffer : stderrBuffer;
    bool& eof = slot[index] == 0 ? stdoutEof : stderrEof;
    const ssize_t readBytes = read(fds[index].fd, buffer, sizeof(buffer));
    if (readBytes > 0) {
      target.append(buffer, static_cast<std::size_t>(readBytes));
    } else if (readBytes == 0) {
      eof = true;
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
      if (slot[index] == 0) {
        g_stdoutZeroByteEof.fetch_add(1);
      }
#endif
    } else if (errno != EINTR && errno != EAGAIN) {
      eof = true;
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
      if (slot[index] == 0) {
        g_stdoutReadErrorEof.fetch_add(1);
      }
#endif
    }
  }
}

// v0.13.0 (#534): bounded, non-blocking frame packet write. The parent's
// frame-write fd is O_NONBLOCK (set at launch), so this function's own
// thread never blocks in a syscall: EAGAIN drives a poll(POLLOUT) wait
// against one overall deadline for header+payload together. A helper that
// never reads exhausts the deadline and this returns false (fail closed);
// there is no thread to cancel because nothing was ever blocked.
// frameTimeoutMs bounds this write. Only the Windows writer needs a
// registry reservation and a separate cancellation wait.
bool platformWriteFrame(
    HelperSessionHandles& handles,
    const std::vector<std::uint8_t>& packetBytes,
    const HelperSessionConfig& config,
    std::uint32_t /*generation*/) {
  if (handles.frameWrite < 0) {
    return false;
  }

  const long long deadline = nowMs() + config.frameTimeoutMs;
  std::size_t written = 0;
  while (written < packetBytes.size()) {
    const ssize_t chunk = write(
        handles.frameWrite, packetBytes.data() + written,
        packetBytes.size() - written);
    if (chunk > 0) {
      written += static_cast<std::size_t>(chunk);
      continue;
    }
    if (chunk < 0 && errno == EINTR) {
      continue;
    }
    if (chunk < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
      const long long remaining = deadline - nowMs();
      if (remaining <= 0) {
        return false;
      }
      struct pollfd pollFd{};
      pollFd.fd = handles.frameWrite;
      pollFd.events = POLLOUT;
      const int polled = poll(&pollFd, 1, static_cast<int>(remaining));
      if (polled < 0) {
        if (errno == EINTR) {
          continue;  // re-loop against the same overall deadline
        }
        return false;
      }
      if (polled == 0) {
        return false;  // deadline exhausted
      }
      if ((pollFd.revents & (POLLERR | POLLHUP)) != 0) {
        return false;  // reader gone / broken pipe
      }
      continue;  // POLLOUT ready: retry the write
    }
    // EPIPE or any other hard error.
    return false;
  }
  return true;
}

bool platformWaitExit(HelperSessionHandles& handles, int timeoutMs) {
  if (handles.pid < 0) {
    return true;
  }
  long long waited = 0;
  while (true) {
    if (tryReap(handles.pid)) {
      return handles.pid < 0;  // true only if actually reaped / ECHILD
    }
    if (timeoutMs >= 0 && waited >= timeoutMs) {
      return false;
    }
    sleepMs(2);
    waited += 2;
  }
}

// Bounded, ownership-safe force termination: delegates to the single shared
// killAndReapBounded primitive (see its comment for the exact EINTR/ESRCH/
// ECHILD/timeout handling). handles.pid is cleared only on a confirmed
// Released outcome; on TimedOut, ownership is preserved rather than
// silently discarded, so this never claims a child was reaped when it was
// not. `deadlineMs` lets the frame-write cancellation path in
// platformWriteFrame use a distinct, caller-configurable bound; every other
// caller uses kDefaultChildCleanupDeadlineMs.
ChildCleanupOutcome platformForceTerminate(
    HelperSessionHandles& handles, int deadlineMs) {
  return killAndReapBounded(handles.pid, deadlineMs);
}

// No OS handle to release beyond handles.pid itself, which
// killAndReapBounded/tryReap already clear exactly when resolved. On
// confirmed release, retires the session's now-unused pre-launch child-
// cleanup fallback: releases its durable-registry reservation and drops the
// still-unadopted entry. Otherwise exists only so HelperProcessSession::
// stop() has a uniform, platform-independent call site (see the Windows
// implementation, which also closes real HANDLEs).
void platformReleaseChildProcess(HelperSessionHandles& handles) {
  handles.childFallback = {};
}

void platformClose(HelperSessionHandles& handles) {
  closeFdOnce(handles.stdinWrite);
  closeFdOnce(handles.stdoutRead);
  closeFdOnce(handles.stderrRead);
  closeFdOnce(handles.frameWrite);
  // handles.pid and handles.launched are resolved separately (see
  // platformReleaseChildProcess / transferChildProcessToRegistry and
  // HelperProcessSession::stop()) so unresolved child ownership is never
  // silently discarded merely because these descriptors were closed.
}

}  // namespace

#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
namespace test_seam {
// No writer thread exists on POSIX (a single non-blocking poll-bounded write
// covers the whole deadline), so this is inert on this platform.
void setForceFrameWriteUnresolvedTransfer(bool) {}
void setForceNextChildCleanupTimeout(bool enabled) {
  g_forceNextChildCleanupTimeout.store(enabled, std::memory_order_release);
}
void setForceNextLaunchFailureCleanupTimeout(CleanupLane lane) {
  g_launchFailureCleanupTimeoutLane.store(static_cast<int>(lane) + 1,
                                          std::memory_order_release);
}
void setNextExecStatusInjection(ExecStatusInjection injection) {
  g_nextExecStatusInjection.store(
      static_cast<int>(injection), std::memory_order_release);
}
// v0.16.0 E0b qualification seams (see the header).
void setNextExecStatusInjectionForLane(
    ExecStatusInjection injection, CleanupLane lane) {
  g_nextExecStatusInjectionForLane[seamLaneIndex(lane)].store(
      static_cast<int>(injection));
}
void setForceNextPidClaimPreparationFailureForLane(CleanupLane lane) {
  g_forceNextPidClaimPrepFailureForLane[seamLaneIndex(lane)].store(true);
}
void setNextChildSetupFault(ChildSetupFault fault, CleanupLane lane) {
  int value = 0;
  switch (fault) {
    case ChildSetupFault::None:
      value = 0;
      break;
    case ChildSetupFault::ParentDeathSignalFailure:
      value = kChildFaultParentDeathSignal;
      break;
    case ChildSetupFault::ParentIdentityMismatch:
      value = kChildFaultParentIdentity;
      break;
  }
  g_nextChildSetupFaultForLane[seamLaneIndex(lane)].store(value);
}
void setNextPreExecStall(int stallMs, CleanupLane lane) {
  g_nextPreExecStallMsForLane[seamLaneIndex(lane)].store(
      stallMs < 0 ? 0 : stallMs);
}
void setNextLaunchDescriptorFailure(LaunchDescriptorFailure stage) {
  g_nextLaunchDescriptorFailure.store(static_cast<int>(stage));
}
void setNextExecutableInspectionFault(ExecutableInspectionFault fault) {
  g_nextExecutableInspectionFault.store(static_cast<int>(fault));
}
void setForceNextChildTerminateFailure(bool enabled) {
  g_forceNextChildTerminateFailure.store(enabled);
}
void setNextRegistryTransferFault(RegistryTransferFault fault) {
  g_nextRegistryTransferFault.store(static_cast<int>(fault));
}
void setNextChildNotificationFault(
    ChildNotificationFault fault, CleanupLane lane) {
  int value = 0;
  switch (fault) {
    case ChildNotificationFault::None:
      value = 0;
      break;
    case ChildNotificationFault::InterruptFirstAttempt:
      value = kNotifyFaultInterruptFirst;
      break;
    case ChildNotificationFault::ShortFirstWrite:
      value = kNotifyFaultShortFirst;
      break;
    case ChildNotificationFault::ShortWriteThenFailure:
      value = kNotifyFaultShortThenFailure;
      break;
    case ChildNotificationFault::PermanentFailure:
      value = kNotifyFaultPermanent;
      break;
    case ChildNotificationFault::InterruptEveryAttempt:
      value = kNotifyFaultInterruptEvery;
      break;
  }
  g_nextChildNotificationFaultForLane[seamLaneIndex(lane)].store(value);
}
void setRetainNextChildStdoutWriter(CleanupLane lane) {
  g_retainNextStdoutWriterForLane[seamLaneIndex(lane)].store(true);
}
bool releaseRetainedChildStdoutWriter() {
  const int retained = g_retainedStdoutWriter.exchange(-1);
  if (retained < 0) {
    return false;
  }
  close(retained);
  return true;
}
PosixLaunchCounters posixLaunchCountersForTest() {
  PosixLaunchCounters counters;
  counters.forkAttempts = g_launchForkAttempts.load();
  counters.forksInsideCriticalSection =
      g_launchForksInsideCriticalSection.load();
  counters.descriptorSetupsOutsideCriticalSection =
      g_launchDescriptorSetupsOutside.load();
  counters.descriptorsWithoutCloexec = g_launchDescriptorsWithoutCloexec.load();
  counters.relocatedDescriptors = g_launchRelocatedDescriptors.load();
  counters.lowDescriptorsAfterSetup = g_launchLowDescriptorsAfterSetup.load();
  counters.execWaitsEntered = g_launchExecWaitsEntered.load();
  counters.execWaitsInsideCriticalSection = g_launchExecWaitsInside.load();
  counters.failureCleanupsInsideCriticalSection =
      g_launchFailureCleanupsInside.load();
  counters.execNoFailureReported = g_launchExecNoFailureReported.load();
  counters.execChildReportedFailure = g_launchExecChildReported.load();
  counters.execAmbiguous = g_launchExecAmbiguous.load();
  counters.containedLaunches = g_launchContained.load();
  counters.credentialRejections = g_launchCredentialRejections.load();
  counters.durableKillRetries = g_durableKillRetries.load();
  counters.launchFailuresReleased = g_launchFailuresReleased.load();
  counters.launchFailuresTransferred = g_launchFailuresTransferred.load();
  counters.launchFailuresUnconfirmed = g_launchFailuresUnconfirmed.load();
  counters.launchFailuresRetained = g_launchFailuresRetained.load();
  counters.executableFormatRejections = g_executableFormatRejections.load();
  counters.capabilityPresent = g_capabilityPresent.load();
  counters.capabilityAbsent = g_capabilityAbsent.load();
  counters.capabilityUnsupported = g_capabilityUnsupported.load();
  counters.capabilityInspectionErrors = g_capabilityInspectionErrors.load();
  counters.stdoutZeroByteEof = g_stdoutZeroByteEof.load();
  counters.stdoutReadErrorEof = g_stdoutReadErrorEof.load();
  counters.requestWriteFailures = g_requestWriteFailures.load();
  counters.readPathChildExits = g_readPathChildExits.load();
  return counters;
}
bool posixLaunchMutexHeldByThisThreadForTest() {
  return t_holdsPosixLaunchMutex;
}
bool claimPidOwnershipForTest(long long pid) {
  return claimPidOwnership(static_cast<pid_t>(pid));
}
void releasePidOwnershipForTest(long long pid) {
  releasePidOwnership(static_cast<pid_t>(pid));
}
// E0a: resolved exactly as PidCleanup resolves ownedPidSet() in this TU.
const void* sessionPidClaimSetForTest() {
  return &ownedPidSet();
}
void setForceNextPidClaimPreparationFailure(bool enabled) {
  g_forceNextPidClaimPrepFailure.store(enabled, std::memory_order_release);
}
// Models the OS pid-reuse hazard WITHOUT relying on real reuse timing, using a
// fake pid that is never a child of this process (chosen above the OS pid_max
// so waitpid() yields ECHILD -- treated as a confirmed reap -- and kill()
// yields ESRCH). Proves the claim-aware reap serializes claim release against
// new activation: (1) a prepared claim activates pid N; (2) while N is active/
// unresolved, a second claim of N is DuplicateActive; (3) the claim-aware reap
// removes N under ownedPidMutex() atomically with the confirming wait; (4) a
// freshly prepared claim can then activate the SAME numeric N; (5) a redundant
// resolve is an idempotent no-op (no double erase); and the process-wide set
// returns to its baseline size (no stale owner, second owner, or node leak).
// Runs entirely on stack-local PidCleanup entries -- never touches the durable
// registry, its reservations, or any real child.
bool exercisePidClaimReuseForTest(long long pidValue) {
  const pid_t pid = static_cast<pid_t>(pidValue);
  std::size_t baseline = 0;
  {
    std::lock_guard<std::mutex> lock(ownedPidMutex());
    baseline = ownedPidSet().size();
  }
  bool ok = true;
  {
    // Mirror production's activate -> adopt sequence (transferPidToRegistry):
    // activateClaim() inserts the claim; adopt() sets pid_ so the entry's
    // claim-aware poll() will actually reap and erase it.
    auto a = std::make_unique<PidCleanup>();
    ok = ok && a->prepareClaim();
    if (ok && a->activateClaim(pid) == PidClaimResult::Claimed) {
      a->adopt(pid, /*killDelivered=*/false);
    } else {
      ok = false;
    }

    // While A holds the unresolved claim, a second claim of the SAME pid is
    // rejected as an active duplicate (B never adopts, never becomes a second
    // owner).
    auto b = std::make_unique<PidCleanup>();
    ok = ok && b->prepareClaim();
    ok = ok && b->activateClaim(pid) == PidClaimResult::DuplicateActive;

    // Claim-aware reap (fake pid -> ECHILD) erases N and clears A atomically.
    ok = ok && a->poll();

    // N is free again: a freshly prepared claim reuses the SAME numeric pid.
    auto c = std::make_unique<PidCleanup>();
    ok = ok && c->prepareClaim();
    if (ok && c->activateClaim(pid) == PidClaimResult::Claimed) {
      c->adopt(pid, /*killDelivered=*/false);
    } else {
      ok = false;
    }
    ok = ok && c->poll();  // resolve
    ok = ok && c->poll();  // idempotent: already resolved, no double erase
    // a/c destroyed with pid_ == -1 (no erase); b frees its recovered node
    // without erasing any claim.
  }
  std::lock_guard<std::mutex> lock(ownedPidMutex());
  return ok && ownedPidSet().size() == baseline;
}
// No Windows process/thread HANDLE pair exists on POSIX (the durable pid
// entry is proven via testOnlyRetainedChildPid()/waitpid ECHILD evidence
// instead) -- inert on this platform.
long long durableChildProcessHandleCountForTest() { return 0; }
// POSIX's platformWriteFrame has no writer thread and no throwing setup step
// (no make_shared, no _beginthreadex/thread-start), so this is inert here.
void setNextFrameWriterSetupFailure(FrameWriterSetupFailure) {}
// No duplicated frame-write HANDLE exists on POSIX.
long long frameWriterDuplicatedHandleCountForTest() { return 0; }
// No writer thread, and therefore no durable writer-ownership entry, exists
// on POSIX -- these are inert on this platform.
long long durableWriterThreadHandleCountForTest() { return 0; }
void setForceNextWriterTeardownWaitUnconfirmed(bool) {}
bool exerciseWriterTeardownForTest() { return true; }
}  // namespace test_seam
#endif

}  // namespace lvk::tracker

#endif

// ===========================================================================
// Platform-independent session logic.
// ===========================================================================

namespace lvk::tracker {

const char* helperDiagnosticCategoryLabel(HelperDiagnosticCategory category) {
  switch (category) {
    case HelperDiagnosticCategory::None:
      return "none";
    case HelperDiagnosticCategory::LaunchFailure:
      return "launch-failure";
    case HelperDiagnosticCategory::ReadyTimeout:
      return "ready-timeout";
    case HelperDiagnosticCategory::MalformedMessage:
      return "malformed-message";
    case HelperDiagnosticCategory::ResultTimeout:
      return "result-timeout";
    case HelperDiagnosticCategory::ChildExit:
      return "child-exit";
    case HelperDiagnosticCategory::ShutdownTimeout:
      return "shutdown-timeout";
    case HelperDiagnosticCategory::FrameWriteTimeout:
      return "frame-write-timeout";
    case HelperDiagnosticCategory::FrameAckMismatch:
      return "frame-ack-mismatch";
  }
  return "none";
}

// v0.13.0 (#592): fixed label mapper for HelperChildCleanupDisposition. Fails
// closed to the fixed "unknown" label for any invalid/unexpected enum value;
// never emits a numeric value.
const char* helperChildCleanupDispositionLabel(
    HelperChildCleanupDisposition disposition) {
  switch (disposition) {
    case HelperChildCleanupDisposition::NotApplicable:
      return "not-applicable";
    case HelperChildCleanupDisposition::ConfirmedRelease:
      return "confirmed-release";
    case HelperChildCleanupDisposition::DeferredRegistryTransfer:
      return "deferred-registry-transfer";
    case HelperChildCleanupDisposition::Unknown:
      return "unknown";
  }
  return "unknown";
}

namespace {

// v0.13.0 (#568): the ONLY place that selects the child's final argv from
// HelperSessionConfig. platformLaunch() (both platforms) receives this
// already-complete vector and never itself injects "--session" or
// "--session-frame-mode" -- that stays true after this change. Returns false
// on any ambiguous/invalid configuration (mixed-mode or an unsupported enum
// value); the caller must fail closed on MalformedMessage before ever calling
// platformLaunch().
bool buildHelperChildArguments(
    const HelperSessionConfig& config,
    std::vector<std::string>& argumentsOut) {
  switch (config.invocationMode) {
    case HelperInvocationMode::SyntheticSession: {
      if (!config.exactArguments.empty()) {
        return false;
      }
      argumentsOut.clear();
      argumentsOut.reserve(2 + config.extraArgs.size());
      argumentsOut.push_back("--session");
      if (config.enableFrameTransport) {
        argumentsOut.push_back("--session-frame-mode");
      }
      for (const std::string& extra : config.extraArgs) {
        argumentsOut.push_back(extra);
      }
      return true;
    }
    case HelperInvocationMode::ExactArguments: {
      if (!config.extraArgs.empty()) {
        return false;
      }
      // Empty is valid here: an executable can require no arguments (see
      // HelperSessionConfig::exactArguments).
      argumentsOut = config.exactArguments;
      return true;
    }
  }
  return false;  // Unsupported enum value: reject before platformLaunch().
}

}  // namespace

#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
long long HelperProcessSession::testOnlyRetainedChildPid() const {
#ifdef _WIN32
  // Windows owns a process/thread HANDLE pair, never a pid; no-op here (see
  // testOnlyDirectlyOwnsChild() for the cross-platform equivalent).
  return -1;
#else
  return handles_ ? static_cast<long long>(handles_->pid) : -1;
#endif
}

bool HelperProcessSession::testOnlyDirectlyOwnsChild() const {
  if (!handles_) {
    return false;
  }
#ifdef _WIN32
  return handles_->process != nullptr;
#else
  return handles_->pid >= 0;
#endif
}

bool HelperProcessSession::testOnlyHasPreparedChildFallback() const {
  return handles_ && handles_->childFallback.entry != nullptr;
}

void HelperProcessSession::testOnlyRunEmergencyResolveChildOwnership() {
  emergencyResolveChildOwnership();
}

void HelperProcessSession::testOnlySetLastRequestId(
    std::uint64_t lastRequestId) {
  nextRequestId_ = lastRequestId;
}

bool HelperProcessSession::testOnlyCloseChildStdin() {
  if (!handles_) {
    return false;
  }
#ifdef _WIN32
  if (handles_->childStdinWrite == nullptr) {
    return false;
  }
  closeHandleOnce(handles_->childStdinWrite);
  return true;
#else
  if (handles_->stdinWrite < 0) {
    return false;
  }
  closeFdOnce(handles_->stdinWrite);
  return true;
#endif
}

bool HelperProcessSession::testOnlyWaitChildExit(int timeoutMs) const {
#ifdef _WIN32
  if (!handles_ || handles_->process == nullptr) {
    return false;
  }
  return WaitForSingleObject(
             handles_->process,
             static_cast<DWORD>(timeoutMs < 0 ? 0 : timeoutMs)) ==
         WAIT_OBJECT_0;
#else
  (void)timeoutMs;
  return false;
#endif
}

bool HelperProcessSession::testOnlyChildInWindowsJob() const {
#ifdef _WIN32
  const HANDLE job = windowsJobHandleIfReady();
  if (!handles_ || handles_->process == nullptr || job == nullptr) {
    return false;
  }
  BOOL inJob = FALSE;
  return IsProcessInJob(handles_->process, job, &inJob) != FALSE &&
         inJob == TRUE;
#else
  return false;
#endif
}

unsigned long HelperProcessSession::testOnlyWindowsChildProcessId() const {
#ifdef _WIN32
  if (!handles_ || handles_->process == nullptr) {
    return 0;
  }
  return GetProcessId(handles_->process);
#else
  return 0;
#endif
}

namespace test_seam {
// v0.16.0 E0b: the same argument selection and pre-fork argv preparation
// platformLaunch() uses, without creating any descriptor or child.
PosixLaunchPlanProbe inspectPosixLaunchPlanForTest(
    const HelperSessionConfig& config) {
  PosixLaunchPlanProbe probe;
#ifndef _WIN32
  std::vector<std::string> arguments;
  std::vector<char*> argv;
  if (!buildHelperChildArguments(config, arguments) ||
      !preparePosixLaunchArgv(config.executablePath, arguments, argv)) {
    return probe;
  }
  probe.built = true;
  std::size_t index = 0;
  while (index < argv.size() && argv[index] != nullptr) {
    probe.argv.emplace_back(argv[index]);
    ++index;
  }
  probe.terminated = index + 1 == argv.size();
  probe.executableIsArgvZero =
      !argv.empty() && argv[0] == config.executablePath.c_str();
  probe.parentDeathSignal = launchRequestsParentDeathSignal(config);
#else
  (void)config;
#endif
  return probe;
}
// Shared (platform-independent) flag and throw site both live in this TU, so a
// single definition here covers both platforms.
void setForceNextGracefulStopThrow(bool enabled) {
  g_forceNextGracefulStopThrow.store(enabled, std::memory_order_release);
}
void setForceNextCleanupResolveThrow(bool enabled) {
  g_forceNextCleanupResolveThrow.store(enabled, std::memory_order_release);
}
void setNextResultWaitStall(ResultWaitStallMode mode, int stallMs) {
  g_nextResultWaitStallMs.store(stallMs < 0 ? 0 : stallMs);
  g_nextResultWaitStallMode.store(static_cast<int>(mode));
}
bool resultWaitStallArmedForTest() {
  return g_nextResultWaitStallMode.load() !=
      static_cast<int>(ResultWaitStallMode::None);
}
#ifdef _WIN32
void setIdleTimerFault(IdleTimerFault fault) {
  g_idleTimerFault.store(static_cast<int>(fault));
}
IdleTimerCounters idleTimerCountersForTest() {
  IdleTimerCounters counters;
  counters.created = g_idleTimerCreated.load();
  counters.createFailures = g_idleTimerCreateFailures.load();
  counters.closed = g_idleTimerClosed.load();
  counters.disables = g_idleTimerDisables.load();
  counters.timerWaits = g_idleTimerWaits.load();
  counters.timerTimeouts = g_idleTimerTimeouts.load();
  counters.idleWaitEntries = g_idleWaitEntries.load();
  counters.fallbackSleeps = g_idleWaitFallbackSleeps.load();
  counters.returnsWithoutWait = g_idleWaitReturnsWithoutWait.load();
  return counters;
}
IdleTimerWaitProbe exerciseIdleTimerWaitForTest(
    int remainingMs, const IdleTimerFault* waitFaults, int calls) {
  IdleTimerWaitProbe probe;
  IdleWaitTimer timer;
  probe.created = timer.create();  // under the currently armed fault
  for (int i = 0; i < calls; ++i) {
    setIdleTimerFault(waitFaults[i]);
    switch (timer.wait(remainingMs)) {
      case IdleWaitResult::Waited:
        ++probe.waited;
        break;
      case IdleWaitResult::UseFallbackSleep:
        ++probe.fallbackSleeps;
        break;
      case IdleWaitResult::ReturnWithoutWait:
        ++probe.returnedWithoutWait;
        break;
    }
  }
  setIdleTimerFault(IdleTimerFault::None);
  probe.availableAfter = timer.create();  // one-shot: reports, never re-creates
  timer.release();
  timer.release();
  return probe;
}  // destructor: a further release attempt
#endif
}  // namespace test_seam
#endif

HelperProcessSession::HelperProcessSession(
    HelperSessionConfig config, std::uint32_t generation)
    : config_(std::move(config)),
      generation_(generation),
      handles_(std::make_unique<HelperSessionHandles>()) {}

HelperProcessSession::~HelperProcessSession() {
  // No-throw, bounded cleanup backstop for early returns / signals.
  // resolveChildCleanup() is the single shared cleanup entry point: if a
  // caller already invoked it (e.g. #592's recovery owner boundary), stop()
  // was already called exactly once and this call is inert through the
  // existing cleaned_ guard -- stop() is never retried from here.
  resolveChildCleanup();
}

// v0.13.0 (#592): the single shared cleanup entry point. See the header for
// the full contract.
HelperChildCleanupDisposition HelperProcessSession::resolveChildCleanup() noexcept {
  if (cleaned_) {
    return childCleanupDisposition_;  // already fully resolved; no more work
  }
  try {
    stop();
  } catch (...) {
    // stop() threw (e.g. a std::bad_alloc from its string/buffer work) before
    // it could resolve child ownership. A blanket catch must NOT silently
    // discard a directly-owned pid/HANDLE pair: run the separate, bounded,
    // noexcept, allocation-free emergency path so every directly-owned child
    // ends in either confirmed OS release or a durable-registry commit.
    // Discard all exception information; the owner-visible disposition for
    // this exceptional path is always the fixed Unknown, regardless of what
    // the emergency path itself resolves internally.
    emergencyResolveChildOwnership();
    childCleanupDisposition_ = HelperChildCleanupDisposition::Unknown;
    return childCleanupDisposition_;
  }
  return childCleanupDisposition_;
}

// See the header for the full contract. Every operation below is bounded,
// noexcept, and allocation-free: platformClose (handle/fd closes only),
// platformForceTerminate (kill/Terminate + bounded wait), the infallible
// transfer (activateClaim reuses the pre-fork node; adopt + token commit
// never allocate), and platformReleaseChildProcess (closes/reset + reservation
// release). No graceful protocol, no parsing, no string growth -- so nothing
// here can throw, which is what lets this be a genuine noexcept last resort.
namespace {

// v0.16.0 Phase E / E6-D: the session itself confirmed the exit (Windows
// WAIT_OBJECT_0) or reap (POSIX waitpid) of the child it still owned
// directly; for a compromised child, that is its confirmed release.
void confirmDirectCompromiseWitness(HelperSessionHandles& handles) noexcept {
  if (handles.compromiseWitness != nullptr) {
    handles.compromiseWitness->confirmRelease();
  }
}

// v0.16.0 Phase E / E6-D-R1 (F01; Phase D-R2 section 4.2-4.3): a directly
// owned contained child whose membership is unverified, and whose release this
// session has just failed to confirm, is ContainmentCompromise. P is stored
// and this exact child's witness is attached to its prepared entry before the
// entry can be committed, so the registry's confirmation can never precede
// the attachment. Idempotent per child (an existing witness is kept). Only
// start()'s READY-failure resolution of an unclassified launch reaches this
// with no witness yet; every launch-path failure attached its own already.
void recordUnreleasedUnverifiedChild(HelperSessionHandles& handles) noexcept {
  if (!handles.membershipUnverified || handles.compromiseWitness != nullptr) {
    return;
  }
  handles.compromiseWitness = recordContainmentCompromise();
  if (handles.childFallback.entry) {
    handles.childFallback.entry->attachCompromiseWitness(
        handles.compromiseWitness);
  }
}

}  // namespace

void HelperProcessSession::emergencyResolveChildOwnership() noexcept {
  if (cleaned_) {
    return;  // stop() already fully resolved and closed everything
  }
  if (handles_ && handles_->launched) {
    // 1. Close local pipe endpoints (independent OS resources; idempotent).
    platformClose(*handles_);
    // 2/3. One bounded force-terminate/reap attempt on any still-owned child.
    const ChildCleanupOutcome outcome = platformForceTerminate(
        *handles_, kDefaultChildCleanupDeadlineMs);
    // 4/5. Resolve to exactly one durable outcome: confirmed release, or a
    // commit of the already-prepared fallback (no allocation, cannot fail;
    // a no-op if the child was already released or already committed). Also
    // records the already-resolved category (#592); the outer catch path in
    // resolveChildCleanup() still overrides this to the fixed Unknown when
    // this function was reached because stop() threw.
    if (childOwnershipReleased(outcome)) {
      childCleanupDisposition_ = HelperChildCleanupDisposition::ConfirmedRelease;
      confirmDirectCompromiseWitness(*handles_);
    } else {
      recordUnreleasedUnverifiedChild(*handles_);
      const bool committed = transferChildProcessToRegistry(
          *handles_, terminationConfirmedDelivered(outcome));
      childCleanupDisposition_ = committed
          ? HelperChildCleanupDisposition::DeferredRegistryTransfer
          : HelperChildCleanupDisposition::Unknown;
    }
    // Release the still-unused fallback reservation and close any still-held
    // HANDLEs (each a no-op if the transfer above already consumed them).
    platformReleaseChildProcess(*handles_);
    handles_->launched = false;
  }
#ifdef _WIN32
  // Independent of child ownership (also covers a launch failure after the
  // timer was created). noexcept, allocation-free, idempotent.
  if (handles_) {
    platformReleaseIdleWait(*handles_);
  }
#endif
  // 6. Mark local cleanup complete so a later stop()/destructor is inert.
  cleaned_ = true;
  if (state_ != HelperSessionState::Failed) {
    state_ = HelperSessionState::Stopped;
  }
}

// v0.13.0 (#580): overflow-safe opaque-stderr byte accounting (see header).
// Kept as a single source of truth so both the session's BoundedOpaqueDiscard
// branch and its deterministic smoke exercise the exact boundary and the
// no-overflow guarantee.
bool accumulateOpaqueStderrBytes(
    unsigned long long& total, unsigned long long incoming) noexcept {
  // total is invariantly <= the bound, so this subtraction never underflows and
  // the comparison never wraps -- a huge `incoming` is simply rejected.
  const unsigned long long remaining = kHelperOpaqueStderrMaxBytes - total;
  if (incoming > remaining) {
    return false;  // would exceed the fixed 64 KiB total -> fail closed
  }
  total += incoming;
  return true;
}

namespace {

// v0.13.0 (#580): closed stderr-policy validity check. Any value outside the
// two approved policies fails closed before child launch; the invalid numeric
// value is never printed.
bool isSupportedHelperStderrPolicy(HelperStderrPolicy policy) {
  return policy == HelperStderrPolicy::StrictPrefixedDiagnostics ||
         policy == HelperStderrPolicy::BoundedOpaqueDiscard;
}

// v0.16.0 Phase E / E4b (Phase C R2/R3): closed result-kind validity and
// identity/transport consistency, checked before child launch. Pose requires
// the exact Pose ready identity and frame transport; the Pose identity is
// never valid for a FaceV1 session. Every configuration valid before E4b is a
// FaceV1 configuration without the (then unsupported) Pose identity, so it
// stays valid.
bool isConsistentHelperResultConfiguration(const HelperSessionConfig& config) {
  switch (config.resultKind) {
    case HelperResultKind::FaceV1:
      return config.expectedReadySource != kMediaPipePoseLandmarkerReadySource;
    case HelperResultKind::Pose:
      return config.expectedReadySource ==
                 kMediaPipePoseLandmarkerReadySource &&
             config.enableFrameTransport;
  }
  return false;  // Unsupported enum value: reject before platformLaunch().
}

// v0.16.0 Phase E / E0b: closed launch-containment validity, checked before
// child launch. Any value outside the closed set fails closed.
bool isSupportedHelperLaunchContainment(HelperLaunchContainment containment) {
  return containment == HelperLaunchContainment::None ||
         containment == HelperLaunchContainment::LinuxParentDeathSignal ||
         containment == HelperLaunchContainment::WindowsJobObject;
}

// v0.16.0 Phase E / E0b: whether this platform can honor a supported policy.
// LinuxParentDeathSignal exists only on Linux; elsewhere the request fails the
// launch closed instead of silently launching without containment.
// E0c-W: WindowsJobObject exists only on Windows, and only once the
// process-lifetime holder was explicitly prepared (Ready); start() never
// prepares it, so an unprepared or Unavailable holder fails the launch closed.
bool isAvailableHelperLaunchContainment(HelperLaunchContainment containment) {
  switch (containment) {
    case HelperLaunchContainment::None:
      return true;
    case HelperLaunchContainment::LinuxParentDeathSignal:
#if defined(__linux__)
      return true;
#else
      return false;
#endif
    case HelperLaunchContainment::WindowsJobObject:
#if defined(_WIN32)
      return windowsJobContainmentStatus() == WindowsJobContainmentStatus::Ready;
#else
      return false;
#endif
  }
  return false;
}

// The largest request id whose decimal text round-trips through the parser's
// signed 64-bit integer domain (PV-5).
constexpr std::uint64_t kMaxPoseRequestId = 9223372036854775807ull;

}  // namespace

bool HelperProcessSession::drainStderrOpaque() {
  // Treat all buffered child stderr bytes as untrusted and opaque: never
  // parsed, classified, echoed, forwarded, reserialized, logged, or persisted.
  // Maintain only a numeric running total, bounded to exactly
  // kHelperOpaqueStderrMaxBytes, and discard the buffered bytes immediately
  // after safely adding them. platformPump reads stderr in bounded chunks, so
  // the buffer never grows without bound between calls; clearing it here means
  // no raw history is retained either.
  const unsigned long long incoming =
      static_cast<unsigned long long>(stderrBuffer_.size());
  if (incoming == 0) {
    return true;
  }
  if (!accumulateOpaqueStderrBytes(opaqueStderrByteTotal_, incoming)) {
    stderrLimitExceeded_ = true;  // diagnostic only (#673)
    return false;  // over the fixed bound -> fail closed
  }
  stderrBuffer_.clear();
  return true;
}

bool HelperProcessSession::drainStderr() {
  // v0.13.0 (#580): the explicit MediaPipe route selects a bounded opaque
  // discard policy for genuine third-party native-library diagnostics; every
  // other session keeps the strict prefixed-diagnostics policy below unchanged.
  if (config_.stderrPolicy == HelperStderrPolicy::BoundedOpaqueDiscard) {
    return drainStderrOpaque();
  }
  // Continuously validate captured child stderr: bounded line size and the safe
  // "[helper] " diagnostic prefix. No raw diagnostic content is retained (only a
  // count), and nothing is ever forwarded. Unsafe/oversized stderr fails closed.
  while (true) {
    std::string line;
    const HelperLineScan scan = scanBoundedLine(stderrBuffer_, line);
    if (scan == HelperLineScan::Oversized) {
      return false;
    }
    if (scan == HelperLineScan::NeedMore) {
      // At EOF, validate any unterminated residual as the final line so an
      // unsafe partial stderr line cannot slip through unvalidated.
      if (stderrEof_ && !stderrBuffer_.empty()) {
        std::string residual;
        residual.swap(stderrBuffer_);
        if (residual.size() > kHelperMaxLineBytes) {
          return false;
        }
        if (!residual.empty() && residual.back() == '\r') {
          residual.pop_back();
        }
        if (!residual.empty() && residual.rfind("[helper] ", 0) != 0) {
          return false;  // unterminated unsafe diagnostic -> fail closed
        }
        if (!residual.empty()) {
          ++stderrDiagnosticCount_;
        }
      }
      return true;
    }
    if (line.empty()) {
      continue;
    }
    if (line.rfind("[helper] ", 0) != 0) {
      return false;  // unsafe diagnostic -> fail closed
    }
    ++stderrDiagnosticCount_;
  }
}

bool HelperProcessSession::nextStdoutLine(
    std::string& lineOut,
    int timeoutMs,
    HelperDiagnosticCategory timeoutCategory,
    WaitTiming* timing) {
  const long long startMs = nowMs();
  const long long deadline = startMs + timeoutMs;
  // v0.13.0 (#616): diagnostic-only. The previous deadline-check sample
  // (initially the deadline setup), reused to measure check-to-check gaps.
  long long lastCheckMs = startMs;
  if (timing != nullptr) {
    *timing = WaitTiming{};
    timing->startMs = startMs;
  }
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  bool firstPump = true;
#endif
  while (true) {
    if (!drainStderr()) {
      lastDiagnostic_ = HelperDiagnosticCategory::MalformedMessage;
      return false;
    }

    const HelperLineScan scan = scanBoundedLine(stdoutBuffer_, lineOut);
    if (scan == HelperLineScan::Oversized) {
      lastDiagnostic_ = HelperDiagnosticCategory::MalformedMessage;
      return false;
    }
    if (scan == HelperLineScan::Line) {
      if (timing != nullptr) {
        timing->endMs = nowMs();
      }
      return true;
    }

    if (stdoutEof_) {
      // EOF with an unterminated partial stdout line is malformed framing; a
      // clean exit with no pending line is a child exit. Either way, reject the
      // read (fail closed) without emitting the residual.
#if defined(LVK_HELPER_LIFECYCLE_TEST_SEAM) && !defined(_WIN32)
      g_readPathChildExits.fetch_add(1);
#endif
      lastDiagnostic_ = HelperDiagnosticCategory::ChildExit;
      return false;
    }

    const long long checkMs = nowMs();
    if (timing != nullptr && checkMs - lastCheckMs > timing->maxGapMs) {
      timing->maxGapMs = checkMs - lastCheckMs;
    }
    lastCheckMs = checkMs;
    const long long remaining = deadline - checkMs;
    if (remaining <= 0) {
      if (timing != nullptr) {
        timing->endMs = checkMs;
        timing->overshootMs = checkMs - deadline;
      }
      lastDiagnostic_ = timeoutCategory;
      return false;
    }

#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    const std::size_t stdoutBytesBeforePump = stdoutBuffer_.size();
#endif
    platformPump(
        *handles_, static_cast<int>(remaining), stdoutBuffer_, stdoutEof_,
        stderrBuffer_, stderrEof_);
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    // v0.13.0 (#616): test-only, one-shot result-wait stall (see
    // test_seam::setNextResultWaitStall). Result waits only.
    if (timeoutCategory == HelperDiagnosticCategory::ResultTimeout) {
      int armedMode = g_nextResultWaitStallMode.load();
      const bool fire =
          (armedMode ==
               static_cast<int>(test_seam::ResultWaitStallMode::AfterFirstPump) &&
           firstPump) ||
          (armedMode ==
               static_cast<int>(
                   test_seam::ResultWaitStallMode::AfterCompleteLineBuffered) &&
           stdoutBuffer_.size() > stdoutBytesBeforePump &&
           stdoutBuffer_.find('\n') != std::string::npos);
      if (fire &&
          g_nextResultWaitStallMode.compare_exchange_strong(
              armedMode,
              static_cast<int>(test_seam::ResultWaitStallMode::None))) {
        std::this_thread::sleep_for(
            std::chrono::milliseconds(g_nextResultWaitStallMs.load()));
      }
    }
    firstPump = false;
#endif
  }
}

HelperProcessSession::ShutdownOutcome HelperProcessSession::drainUntilStopped(
    int timeoutMs) {
  const long long deadline = nowMs() + timeoutMs;
  while (true) {
    if (!drainStderr()) {
      return ShutdownOutcome::Malformed;  // unsafe/oversized stderr in shutdown
    }
    std::string line;
    const HelperLineScan scan = scanBoundedLine(stdoutBuffer_, line);
    if (scan == HelperLineScan::Oversized) {
      return ShutdownOutcome::Malformed;
    }
    if (scan == HelperLineScan::Line) {
      std::string reason;
      if (parseHelperStoppedLine(line, reason)) {
        return ShutdownOutcome::StoppedCleanly;
      }
      // A valid "stopping" line may precede "stopped"; anything else during
      // shutdown is a malformed lifecycle line.
      if (classifyHelperLine(line) == HelperLineType::Stopping) {
        continue;
      }
      return ShutdownOutcome::Malformed;
    }
    if (stdoutEof_) {
      return ShutdownOutcome::ChildExit;  // EOF before a valid "stopped" line
    }
    const long long remaining = deadline - nowMs();
    if (remaining <= 0) {
      return ShutdownOutcome::Timeout;
    }
    platformPump(
        *handles_, static_cast<int>(remaining), stdoutBuffer_, stdoutEof_,
        stderrBuffer_, stderrEof_);
  }
}

bool HelperProcessSession::writeControlLine(const std::string& line) {
  return platformWriteAll(*handles_, line.data(), line.size());
}

bool HelperProcessSession::writeFramePacket(
    std::uint64_t sequence,
    long long frameTimestampMs,
    const FramePixelView& frame,
    std::uint32_t& checksumOut,
    std::uint64_t& payloadBytesOut) {
  FramePacketHeader header;
  header.sequence = sequence;
  header.frameTimestampMs = frameTimestampMs;
  header.width = frame.width;
  header.height = frame.height;
  header.rowStrideBytes = frame.width * 3u;
  header.pixelFormat = kFramePacketFormatBgr24;
  header.payloadBytes =
      static_cast<std::uint64_t>(header.rowStrideBytes) * frame.height;

  std::uint8_t headerBytes[kFramePacketHeaderBytes];
  encodeFramePacketHeader(header, headerBytes);

  // Defensive re-validation through the same bounds the wire format enforces
  // (the caller must already have produced a normalized, in-bounds payload
  // via normalizeBgr24Rows; this catches a caller-side contract violation
  // before anything is written, rather than trusting the caller silently).
  FramePacketHeader revalidated;
  if (frame.data == nullptr ||
      decodeFramePacketHeader(
          headerBytes, kFramePacketHeaderBytes, revalidated) !=
          FramePacketDecodeStatus::Ok) {
    lastDiagnostic_ = HelperDiagnosticCategory::FrameWriteTimeout;
    return false;
  }

  std::vector<std::uint8_t> packetBytes;
  packetBytes.reserve(
      kFramePacketHeaderBytes + static_cast<std::size_t>(header.payloadBytes));
  packetBytes.insert(
      packetBytes.end(), headerBytes, headerBytes + kFramePacketHeaderBytes);
  packetBytes.insert(
      packetBytes.end(), frame.data,
      frame.data + static_cast<std::size_t>(header.payloadBytes));

  if (!platformWriteFrame(*handles_, packetBytes, config_, generation_)) {
    lastDiagnostic_ = HelperDiagnosticCategory::FrameWriteTimeout;
    return false;
  }

  checksumOut =
      fnv1a32(frame.data, static_cast<std::size_t>(header.payloadBytes));
  payloadBytesOut = header.payloadBytes;
  return true;
}

namespace {

// v0.16.0 Phase E / E6-D: the containment classification of a contained
// launch, from the exact LaunchResult and the platform's membership evidence
// (Phase D-R2 section 4.2). Never derived from a diagnostic category.
HelperLaunchIntegrity classifyLaunchIntegrity(
    LaunchResult result, bool membershipUnverified) noexcept {
  switch (result) {
    case LaunchResult::Launched:
      return HelperLaunchIntegrity::Verified;
    case LaunchResult::FailedBeforeChild:
      return HelperLaunchIntegrity::FailedBeforeChild;
    case LaunchResult::FailedChildReleased:
      return membershipUnverified ? HelperLaunchIntegrity::UnverifiedReleased
                                  : HelperLaunchIntegrity::Verified;
    case LaunchResult::FailedOwnershipTransferred:
      return membershipUnverified
                 ? HelperLaunchIntegrity::UnverifiedUnresolved
                 : HelperLaunchIntegrity::Verified;
    case LaunchResult::FailedOwnershipUnconfirmed:
      return membershipUnverified ? HelperLaunchIntegrity::UnverifiedUnknown
                                  : HelperLaunchIntegrity::Verified;
  }
  // Out of range: never treated as verified containment.
  return HelperLaunchIntegrity::UnverifiedUnknown;
}

}  // namespace

// E6-D-R1 (F01): the child of a contained launch that never affirmed its
// membership (Linux: no valid READY) is unverified. Its release is resolved
// here through the existing shared cleanup entry point (the bounded stop()
// sequence; later calls are inert through cleaned_), and that outcome
// classifies the launch: only the session's own confirmed exit or reap is
// release, so a registry commit or an unknown transfer is a compromise whose
// P and exact witness were stored by recordUnreleasedUnverifiedChild() before
// that commit. Bounded and noexcept (resolveChildCleanup is).
void HelperProcessSession::classifyUnverifiedAfterReadyFailure() noexcept {
  handles_->membershipUnverified = true;
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  if (const test_seam::UnverifiedClassificationHook hook =
          g_unverifiedClassificationHook.load(std::memory_order_acquire)) {
    hook(g_unverifiedClassificationHookUser.load(std::memory_order_acquire));
  }
#endif
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  // The lane-scoped launch-failure cleanup timeout also covers this
  // resolution: it is part of the launch's classification.
  armLaunchFailureCleanupTimeoutForTest(config_.transportLane);
#endif
  resolveChildCleanup();
  launchIntegrity_ =
      handles_->compromiseWitness == nullptr
          ? HelperLaunchIntegrity::UnverifiedReleased
          : (childCleanupDisposition_ ==
                     HelperChildCleanupDisposition::DeferredRegistryTransfer
                 ? HelperLaunchIntegrity::UnverifiedUnresolved
                 : HelperLaunchIntegrity::UnverifiedUnknown);
}

bool HelperProcessSession::start() {
  if (state_ != HelperSessionState::NotStarted) {
    return state_ == HelperSessionState::Ready ||
           state_ == HelperSessionState::Running;
  }

  state_ = HelperSessionState::Starting;

  // v0.13.0 (#556): validate the configured expected ready source BEFORE
  // launching a child. An unsupported value fails closed with no launch
  // attempt at all (MalformedMessage, not LaunchFailure).
  if (!isSupportedHelperReadySource(config_.expectedReadySource)) {
    lastDiagnostic_ = HelperDiagnosticCategory::MalformedMessage;
    state_ = HelperSessionState::Failed;
    return false;
  }

  // v0.13.0 (#580): validate the configured stderr policy BEFORE launching a
  // child. An out-of-range enum value fails closed with no launch attempt at
  // all (MalformedMessage, not LaunchFailure) -- identical in shape to the
  // expectedReadySource check above -- and the invalid numeric value is never
  // printed.
  if (!isSupportedHelperStderrPolicy(config_.stderrPolicy)) {
    lastDiagnostic_ = HelperDiagnosticCategory::MalformedMessage;
    state_ = HelperSessionState::Failed;
    return false;
  }

  // v0.16.0 Phase E / E4b: validate the closed result kind and its required
  // ready identity and frame transport BEFORE launching a child (same shape
  // as the checks above: MalformedMessage, no launch attempt).
  if (!isConsistentHelperResultConfiguration(config_)) {
    lastDiagnostic_ = HelperDiagnosticCategory::MalformedMessage;
    state_ = HelperSessionState::Failed;
    return false;
  }

  // v0.16.0 Phase E / E0b: validate the closed containment policy before
  // launching a child. An out-of-range value is a malformed configuration
  // (same shape as the checks above). A supported policy this platform cannot
  // honor is a launch failure: the session fails closed with no launch
  // attempt, and is never started without the requested containment.
  if (!isSupportedHelperLaunchContainment(config_.launchContainment)) {
    lastDiagnostic_ = HelperDiagnosticCategory::MalformedMessage;
    state_ = HelperSessionState::Failed;
    return false;
  }
  if (!isAvailableHelperLaunchContainment(config_.launchContainment)) {
    lastDiagnostic_ = HelperDiagnosticCategory::LaunchFailure;
    state_ = HelperSessionState::Failed;
    return false;
  }

  // v0.13.0 (#568): select the final child argv before any child exists.
  // Mixed-mode configuration (extraArgs with ExactArguments, exactArguments
  // with SyntheticSession) and an unsupported invocationMode value all fail
  // closed here, with no launch attempt at all (MalformedMessage, not
  // LaunchFailure) -- identical in shape to the expectedReadySource check
  // above.
  std::vector<std::string> arguments;
  if (!buildHelperChildArguments(config_, arguments)) {
    lastDiagnostic_ = HelperDiagnosticCategory::MalformedMessage;
    state_ = HelperSessionState::Failed;
    return false;
  }
  // Structured launch result: every failure has already conclusively
  // released or committed the child to the durable registry inside
  // platformLaunch (see LaunchResult) -- the durable-registry capacity and
  // the platform cleanup entry were both reserved/allocated before this
  // child ever existed, so commit there is infallible. There is no
  // session-retained "ambiguous" outcome left to adopt. The public
  // diagnostic stays generic regardless of which internal failure occurred;
  // the state becomes terminal and non-reusable either way.
#ifdef _WIN32
  // Create the optional session-owned idle-wait timer once, after argument
  // validation and before any child exists. Its unavailability never blocks
  // startup (compatibility-preserving fallback to the existing bounded
  // Sleep; see IdleWaitTimer).
  platformPrepareIdleWait(*handles_);
#endif
  // v0.16.0 Phase E / E6-D (Phase D-R2 section 4.2-4.3): a contained launch
  // is admitted against self-initiated exit before any reservation,
  // descriptor, or child exists, and stays "in flight" until its containment
  // classification is recorded (any compromise has then already stored the
  // process integrity latch inside platformLaunch). A launch refused because
  // an exit was already admitted fails closed with no child. Policy None
  // never reaches this (the legacy route is unchanged).
  const bool containedLaunch =
      config_.launchContainment != HelperLaunchContainment::None;
  if (containedLaunch && !beginContainedLaunch()) {
    launchIntegrity_ = HelperLaunchIntegrity::FailedBeforeChild;
    lastDiagnostic_ = HelperDiagnosticCategory::LaunchFailure;
    state_ = HelperSessionState::Failed;
    return false;
  }
  // E6-D-R1 (F01): `pending` is set only while a launched child is still
  // unclassified; an exceptional exit then classifies it (resolving its
  // release first) before the launch leaves flight, never leaving an
  // unresolved child unclassified with exit admission reopened.
  struct ContainedLaunchScope {
    HelperProcessSession* session;
    bool active;
    bool pending;
    ~ContainedLaunchScope() {
      if (active) {
        if (pending) {
          session->classifyUnverifiedAfterReadyFailure();
        }
        endContainedLaunch();
      }
    }
  } containedLaunchScope{this, containedLaunch, false};
  const LaunchResult launchResult =
      platformLaunch(*handles_, config_, arguments, generation_);
  // E6-D-R1 (F01; Phase D-R2 section 4.2-4.3, Phase C-R2 section 5.1-5.2):
  // "no setup failure reported" is not affirmative verification. A contained
  // child launched without affirmative membership evidence (Linux: a clean
  // exec-status EOF) stays unclassified -- never Verified -- and its contained
  // launch stays in flight, so exit admission remains closed, until the READY
  // handshake below classifies it.
  const bool classificationPending = containedLaunch &&
                                     launchResult == LaunchResult::Launched &&
                                     !handles_->membershipAffirmed;
  containedLaunchScope.pending = classificationPending;
  if (!classificationPending) {
    if (containedLaunch) {
      launchIntegrity_ = classifyLaunchIntegrity(
          launchResult, handles_->membershipUnverified);
    }
    containedLaunchScope.active = false;
    if (containedLaunch) {
      endContainedLaunch();
    }
  }
  if (launchFailed(launchResult)) {
    // E0b-R1 (F01): record how a launch failure resolved the child, so
    // resolveChildCleanup() reports it (stop() is inert for an unlaunched
    // session). FailedBeforeChild created no child: NotApplicable stays. A
    // retained child (handles_->launched) is resolved again by stop(), which
    // then records its own disposition. The public diagnostic is unchanged.
    childCleanupDisposition_ = launchFailureDisposition(launchResult);
    lastDiagnostic_ = HelperDiagnosticCategory::LaunchFailure;
    state_ = HelperSessionState::Failed;
    return false;
  }
  // Only reached on LaunchResult::Launched: the child reported no setup or
  // exec failure. E0b-R1 (F02): that alone does not prove exec; the READY
  // line below does, because a child that did not exec cannot emit it.

  // E6-D-R1 (F01): a READY failure of a still-unclassified contained launch
  // (see classifyUnverifiedAfterReadyFailure), recorded before start()
  // returns, i.e. before any lane-local marking.
  const auto failUnclassifiedReady = [&]() {
    containedLaunchScope.pending = false;
    containedLaunchScope.active = false;
    classifyUnverifiedAfterReadyFailure();
    endContainedLaunch();
  };

#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  {
    // E6-D-R2: an exception escaping the READY wait. The scope guard above
    // classifies a still-unclassified contained launch during unwinding
    // (resolving its release first) before the launch leaves flight.
    int armedLane = static_cast<int>(config_.transportLane) + 1;
    if (g_readyWaitExceptionLane.compare_exchange_strong(armedLane, 0)) {
      throw std::runtime_error("lvk-e6d-r2-test: READY-wait exception");
    }
  }
#endif
  std::string line;
  if (!nextStdoutLine(
          line, config_.readyTimeoutMs,
          HelperDiagnosticCategory::ReadyTimeout)) {
    state_ = HelperSessionState::Failed;
    if (classificationPending) {
      failUnclassifiedReady();
    }
    return false;
  }

  std::string reason;
  if (classifyHelperLine(line) != HelperLineType::Ready ||
      !parseHelperReadyLine(line, config_.expectedReadySource, reason)) {
    lastDiagnostic_ = HelperDiagnosticCategory::MalformedMessage;
    state_ = HelperSessionState::Failed;
    if (classificationPending) {
      failUnclassifiedReady();
    }
    return false;
  }

  if (classificationPending) {
    // A valid READY line is the affirmative proof (only an exec'd helper can
    // emit it, and exec required the checked PR_SET_PDEATHSIG and parent
    // re-check). Classified Verified only now.
    handles_->membershipAffirmed = true;
    launchIntegrity_ = HelperLaunchIntegrity::Verified;
    containedLaunchScope.pending = false;
    containedLaunchScope.active = false;
    endContainedLaunch();
  }

  state_ = HelperSessionState::Ready;
  // v0.13.0 (#616): diagnostic-only age reference for timingSnapshot().
  readyAtMs_ = nowMs();
  return true;
}

HelperSessionTimingSnapshot HelperProcessSession::timingSnapshot()
    const noexcept {
  HelperSessionTimingSnapshot snapshot;
  snapshot.hasResultTimeout = timingHasResultTimeout_;
  snapshot.exchanges = saturateHelperTimingCount(timingExchanges_);
  if (timingHasResultTimeout_) {
    snapshot.ageMs = saturateHelperTimingValue(timingFailedAtMs_ - readyAtMs_);
    snapshot.writeMs = saturateHelperTimingValue(timingFailedWriteMs_);
    snapshot.maxGapMs = saturateHelperTimingValue(timingFailedMaxGapMs_);
    snapshot.overshootMs = saturateHelperTimingValue(timingFailedOvershootMs_);
  }
  snapshot.lastWaitMs = saturateHelperTimingValue(timingLastWaitMs_);
  snapshot.maxWaitMs = saturateHelperTimingValue(timingMaxWaitMs_);
  snapshot.slowWaits = saturateHelperTimingCount(timingSlowWaits_);
  snapshot.lastInferenceMs = timingLastInferenceMs_;
  snapshot.maxInferenceMs = timingMaxInferenceMs_;
  return snapshot;
}

HelperTrackOutcome HelperProcessSession::track(long long frameTimestampMs) {
  return trackInternal(frameTimestampMs, nullptr);
}

HelperTrackOutcome HelperProcessSession::trackWithFrame(
    long long frameTimestampMs, const FramePixelView& frame) {
  if (!config_.enableFrameTransport) {
    // Programming-contract violation (caller must gate on the config it
    // supplied); fail closed without touching child state.
    return HelperTrackOutcome{};
  }
  return trackInternal(frameTimestampMs, &frame);
}

bool HelperProcessSession::beginExchange(
    long long frameTimestampMs,
    const FramePixelView* frame,
    ExchangeState& exchange) {
  if (state_ == HelperSessionState::Ready) {
    state_ = HelperSessionState::Running;
  }
  if (state_ != HelperSessionState::Running) {
    // Failed / Stopped / NotStarted: return not-ok immediately, no waiting.
    return false;
  }

  exchange.requestId = ++nextRequestId_;
  // v0.13.0 (#616): diagnostic-only. writeMs ends at the result wait's own
  // deadline-setup sample, so this is the only extra clock read per exchange
  // besides the wait's successful-line sample.
  const long long writeStartMs = nowMs();
  if (!writeControlLine(buildRequestLine(exchange.requestId, frameTimestampMs))) {
#if defined(LVK_HELPER_LIFECYCLE_TEST_SEAM) && !defined(_WIN32)
    g_requestWriteFailures.fetch_add(1);
#endif
    lastDiagnostic_ = HelperDiagnosticCategory::ChildExit;
    state_ = HelperSessionState::Failed;
    return false;
  }

  if (frame != nullptr) {
    if (!writeFramePacket(
            exchange.requestId, frameTimestampMs, *frame,
            exchange.expectedChecksum, exchange.expectedPayloadBytes)) {
      // lastDiagnostic_ is already set by writeFramePacket. A frame write
      // failure fails the session immediately without waiting for a result.
      state_ = HelperSessionState::Failed;
      return false;
    }
  }

  if (!nextStdoutLine(
          exchange.line, config_.resultTimeoutMs,
          HelperDiagnosticCategory::ResultTimeout, &exchange.waitTiming)) {
    // v0.13.0 (#616): diagnostic-only capture of the failed exchange. Records
    // already-measured values only; the failure path itself is unchanged.
    if (lastDiagnostic_ == HelperDiagnosticCategory::ResultTimeout) {
      timingHasResultTimeout_ = true;
      timingFailedAtMs_ = exchange.waitTiming.endMs;
      timingFailedWriteMs_ = exchange.waitTiming.startMs - writeStartMs;
      timingFailedMaxGapMs_ = exchange.waitTiming.maxGapMs;
      timingFailedOvershootMs_ = exchange.waitTiming.overshootMs;
    }
    state_ = HelperSessionState::Failed;
    return false;
  }
  return true;
}

void HelperProcessSession::recordSuccessfulExchange(
    const WaitTiming& waitTiming, double inferenceMs) {
  // v0.13.0 (#616): diagnostic-only per-generation aggregates over successful
  // exchanges (including legitimate no-face results).
  const long long waitMs = waitTiming.endMs - waitTiming.startMs;
  if (timingExchanges_ < kHelperTimingSaturationCap) {
    ++timingExchanges_;
  }
  timingLastWaitMs_ = waitMs;
  if (waitMs > timingMaxWaitMs_) {
    timingMaxWaitMs_ = waitMs;
  }
  if (waitMs >= static_cast<long long>(config_.resultTimeoutMs / 2) &&
      timingSlowWaits_ < kHelperTimingSaturationCap) {
    ++timingSlowWaits_;
  }
  timingLastInferenceMs_ = saturateHelperTimingDouble(inferenceMs);
  if (timingLastInferenceMs_ > timingMaxInferenceMs_) {
    timingMaxInferenceMs_ = timingLastInferenceMs_;
  }
}

HelperTrackOutcome HelperProcessSession::trackInternal(
    long long frameTimestampMs, const FramePixelView* frame) {
  HelperTrackOutcome outcome;

  // v0.16.0 Phase E / E4b: a Pose session never dispatches a Face exchange.
  // Checked before any state transition, so nothing about the session
  // changes.
  if (config_.resultKind != HelperResultKind::FaceV1) {
    return outcome;
  }

  ExchangeState exchange;
  if (!beginExchange(frameTimestampMs, frame, exchange)) {
    return outcome;
  }
  const std::uint64_t requestId = exchange.requestId;
  const std::string& line = exchange.line;

  if (classifyHelperLine(line) != HelperLineType::Result) {
    lastDiagnostic_ = HelperDiagnosticCategory::MalformedMessage;
    state_ = HelperSessionState::Failed;
    return outcome;
  }

  ParsedHelperResult parsed;
  std::string reason;
  if (!parseHelperResultEnvelope(line, parsed, reason)) {
    lastDiagnostic_ = HelperDiagnosticCategory::MalformedMessage;
    state_ = HelperSessionState::Failed;
    return outcome;
  }
  // Full correlation: both the request id and the parent frame timestamp must
  // match the outstanding request. A stale/mismatched result is rejected and
  // never becomes MotionFrame output.
  if (parsed.requestId != requestId ||
      parsed.frameTimestampMs != frameTimestampMs) {
    lastDiagnostic_ = HelperDiagnosticCategory::MalformedMessage;
    state_ = HelperSessionState::Failed;
    return outcome;
  }

  if (frame != nullptr) {
    ParsedFrameAck ack;
    if (!parseHelperFrameAck(line, ack, reason)) {
      lastDiagnostic_ = HelperDiagnosticCategory::MalformedMessage;
      state_ = HelperSessionState::Failed;
      return outcome;
    }
    if (ack.sequence != requestId ||
        ack.payloadBytes != exchange.expectedPayloadBytes ||
        ack.checksum != exchange.expectedChecksum) {
      lastDiagnostic_ = HelperDiagnosticCategory::FrameAckMismatch;
      state_ = HelperSessionState::Failed;
      return outcome;
    }
  }

  recordSuccessfulExchange(exchange.waitTiming, parsed.payload.inferenceMs);

  outcome.ok = true;
  outcome.result = parsed.payload;
  return outcome;
}

HelperPoseTrackOutcome HelperProcessSession::trackPoseWithFrame(
    long long frameTimestampMs, const FramePixelView& frame) {
  HelperPoseTrackOutcome outcome;

  // A FaceV1 session never dispatches a Pose exchange (and a Pose session is
  // always a frame-transport session; see start()). Checked before any state
  // transition, so nothing about the session changes.
  if (config_.resultKind != HelperResultKind::Pose ||
      !config_.enableFrameTransport) {
    return outcome;
  }

  // Request-id exhaustion: the next id must round-trip through the parser's
  // signed 64-bit domain. Fail closed before anything is sent.
  if ((state_ == HelperSessionState::Ready ||
       state_ == HelperSessionState::Running) &&
      nextRequestId_ >= kMaxPoseRequestId) {
    lastDiagnostic_ = HelperDiagnosticCategory::MalformedMessage;
    state_ = HelperSessionState::Failed;
    return outcome;
  }

  ExchangeState exchange;
  if (!beginExchange(frameTimestampMs, &frame, exchange)) {
    return outcome;
  }

  ParsedPoseResult parsed;
  std::string reason;
  if (!parsePoseResultEnvelope(exchange.line, parsed, reason)) {
    lastDiagnostic_ = HelperDiagnosticCategory::MalformedMessage;
    state_ = HelperSessionState::Failed;
    return outcome;
  }

  PoseResultExpectation expected;
  expected.requestId = exchange.requestId;
  expected.frameTimestampMs = frameTimestampMs;
  expected.payloadBytes = exchange.expectedPayloadBytes;
  expected.checksum = exchange.expectedChecksum;
  const PoseResultCorrelation correlation =
      correlatePoseResult(parsed, expected);
  if (correlation != PoseResultCorrelation::Match) {
    lastDiagnostic_ = correlation == PoseResultCorrelation::FrameAckMismatch
        ? HelperDiagnosticCategory::FrameAckMismatch
        : HelperDiagnosticCategory::MalformedMessage;
    state_ = HelperSessionState::Failed;
    return outcome;
  }

  recordSuccessfulExchange(
      exchange.waitTiming, parsed.inferenceMs.value_or(0.0));

  outcome.ok = true;
  outcome.result = parsed;
  return outcome;
}

#ifndef _WIN32
// v0.16.0 Phase E / E0c-W: the Windows Job holder does not exist on this
// platform, so containment through it is always unavailable.
WindowsJobContainmentStatus prepareWindowsJobContainment() noexcept {
  return WindowsJobContainmentStatus::Unavailable;
}
WindowsJobContainmentStatus windowsJobContainmentStatus() noexcept {
  return WindowsJobContainmentStatus::Unavailable;
}
#endif

void HelperProcessSession::stop() {
  if (cleaned_) {
    return;
  }

#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  // v0.13.0 (#592): test-only, one-shot. Fires immediately after the cleaned_
  // guard and before any ownership-resolution work, so it is reachable even
  // when the session state is already Failed (a #589 recovery attempt's gen1
  // cleanup) -- unlike g_forceNextGracefulStopThrow above, which only fires
  // from the graceful Ready/Running branch.
  if (g_forceNextCleanupResolveThrow.exchange(false)) {
    throw std::bad_alloc();
  }
#endif

  HelperDiagnosticCategory shutdownCategory = HelperDiagnosticCategory::None;
  bool enteredStopping = false;

  if (handles_ && handles_->launched) {
    bool validStopped = false;
    if (state_ == HelperSessionState::Ready ||
        state_ == HelperSessionState::Running) {
      enteredStopping = true;
      state_ = HelperSessionState::Stopping;
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
      // Test-only: model an OOM thrown by the graceful drain's string/buffer
      // work, strictly before any child-ownership resolution below, so the
      // destructor's emergency path is exercised. The child is still directly
      // owned and the prepared fallback intact at this point.
      if (g_forceNextGracefulStopThrow.exchange(false)) {
        throw std::bad_alloc();
      }
#endif
      if (writeControlLine("{\"type\":\"stop\",\"schemaVersion\":1}\n")) {
        switch (drainUntilStopped(config_.stopTimeoutMs)) {
          case ShutdownOutcome::StoppedCleanly:
            validStopped = true;
            break;
          case ShutdownOutcome::Malformed:
            shutdownCategory = HelperDiagnosticCategory::MalformedMessage;
            break;
          case ShutdownOutcome::ChildExit:
            shutdownCategory = HelperDiagnosticCategory::ChildExit;
            break;
          case ShutdownOutcome::Timeout:
            shutdownCategory = HelperDiagnosticCategory::ShutdownTimeout;
            break;
        }
      } else {
        shutdownCategory = HelperDiagnosticCategory::ChildExit;
      }
    }

    const bool exited = platformWaitExit(*handles_, config_.stopTimeoutMs);
    // v0.13.0 (#534 final-ownership hardening): ownership is now ALWAYS
    // resolved by the time platformClose() runs below -- either the child's
    // OS resource is confirmed released here, or it is committed to the
    // durable registry (infallible: the fallback and its registry capacity
    // were both reserved/allocated before this child ever existed -- see
    // platformLaunch). There is no third, session-retained outcome.
    //
    // v0.13.0 (#592): records only already-computed ownership outcomes below;
    // this changes no cleanup control flow, timing, retries, waits, or state
    // transitions.
    if (exited) {
      childCleanupDisposition_ = HelperChildCleanupDisposition::ConfirmedRelease;
      confirmDirectCompromiseWitness(*handles_);
    } else {
      const ChildCleanupOutcome outcome = platformForceTerminate(
          *handles_, kDefaultChildCleanupDeadlineMs);
      shutdownCategory = HelperDiagnosticCategory::ShutdownTimeout;
      if (childOwnershipReleased(outcome)) {
        childCleanupDisposition_ = HelperChildCleanupDisposition::ConfirmedRelease;
        confirmDirectCompromiseWitness(*handles_);
      } else {
        // Unresolved within the bound: commit the already-prepared durable
        // fallback so the child is never lost, even across this session's
        // destruction. No allocation, cannot fail. E6-D-R1: an unverified
        // child's P and witness first (see recordUnreleasedUnverifiedChild).
        recordUnreleasedUnverifiedChild(*handles_);
        const bool committed = transferChildProcessToRegistry(
            *handles_, terminationConfirmedDelivered(outcome));
        childCleanupDisposition_ = committed
            ? HelperChildCleanupDisposition::DeferredRegistryTransfer
            : HelperChildCleanupDisposition::Unknown;
      }
    }

    // Stdio/frame descriptors are independent OS resources from the child
    // process itself; always safe to close regardless of the child's fate.
    platformClose(*handles_);

    // Closes Windows process/thread handles if still directly held (a no-op
    // if they were just committed to the registry, which nulled them), and
    // releases the fallback's registry reservation if it is still unused (a
    // no-op if it was just consumed by the commit above).
    platformReleaseChildProcess(*handles_);
    handles_->launched = false;

    // A clean graceful stop requires a strictly valid "stopped" line AND a
    // confirmed-released child (not merely committed). Anything else on a
    // session that reached Ready/Running is a generic incomplete-shutdown.
    if (enteredStopping) {
      if (validStopped && exited) {
        shutdownCategory = HelperDiagnosticCategory::None;
      } else if (shutdownCategory == HelperDiagnosticCategory::None) {
        shutdownCategory = HelperDiagnosticCategory::ShutdownTimeout;
      }
    }
  }

  shutdownDiagnostic_ =
      enteredStopping ? shutdownCategory : HelperDiagnosticCategory::None;

#ifdef _WIN32
  // After the last pump (drainUntilStopped) of this session. Idempotent; the
  // HelperSessionHandles destructor is the backstop.
  if (handles_) {
    platformReleaseIdleWait(*handles_);
  }
#endif
  cleaned_ = true;
  if (state_ != HelperSessionState::Failed) {
    state_ = HelperSessionState::Stopped;
  }
}

}  // namespace lvk::tracker
