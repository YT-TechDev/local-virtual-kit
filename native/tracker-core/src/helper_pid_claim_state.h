#pragma once

// v0.16.0 Phase E / E0a (Phase C R7, OD-16): the single process-wide POSIX
// pid-claim state. Private to Native Core and POSIX-only.
//
// PidCleanup (helper_process_session.cpp) serializes pid claims, its claim-
// aware reap, and claim release on this mutex and set. Durable registry
// entries reach those paths from the registry's final teardown drain and
// from the destruction of residual entries, so the state must outlive the
// registry. HelperProcessCleanupRegistry's constructor therefore calls
// state() before it completes: the state finishes construction first and,
// by [basic.start.term]/3, its destruction begins only after the registry's
// destruction, including that of every remaining entry, has completed.
//
// state() is an inline function with external linkage, so its function-local
// static is one object in every translation unit ([dcl.inline]/6), and its
// first-use initialization is thread-safe ([stmt.dcl]/4). The state never
// calls into the registry, so initializing it from the registry's
// constructor cannot recurse. Nothing here leaks or registers an atexit
// handler.

#ifdef _WIN32
#error "helper_pid_claim_state.h is POSIX-only"
#endif

#include <sys/types.h>

#include <mutex>
#include <set>

#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
#include <unistd.h>

#include <atomic>
#include <cerrno>
#include <cstddef>
#include <cstdint>
#endif

namespace lvk::tracker::pid_claim_state {

struct PidClaimState {
  std::mutex mutex;
  std::set<pid_t> owned;

#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  PidClaimState() noexcept;
  ~PidClaimState();
  PidClaimState(const PidClaimState&) = delete;
  PidClaimState& operator=(const PidClaimState&) = delete;
#endif
};

#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
// Test-only E0a lifetime witness, compiled into qualification targets only.
// It records the construction and teardown of the pid-claim state and of the
// registry. Its storage is constant-initialized and trivially destructible,
// so it stays valid for the whole process, independently of every object it
// observes. Recording never constructs or touches either object, so it
// cannot reorder them. Only an armed process (a transport-smoke exit case)
// evaluates and reports, with fixed tokens and counts only.
namespace witness {

enum class Event : std::size_t {
  PidStateConstructed,
  RegistryConstructed,
  RegistryTeardownStarted,
  RegistryWorkerJoined,
  RegistryFinalDrainCompleted,
  RegistryDestroyed,
  PidStateDestroyed,
};
inline constexpr std::size_t kEventCount = 7;
inline constexpr const char* kEventNames[kEventCount] = {
    "pid-state",   "registry",           "teardown",           "worker-joined",
    "final-drain", "registry-destroyed", "pid-state-destroyed"};

// Expected teardown activity for an armed exit case. kAny skips a check.
inline constexpr int kAny = -1;
struct Expectation {
  int finalPolls = kAny;      // PidCleanup polls by the final drain
  int finalResolved = kAny;   // of those, polls that released a claim
  int residual = kAny;        // PidCleanup entries destroyed after the drain
  int residualClaims = kAny;  // of those, entries that still held a claim
  int releasedClaims = kAny;  // finalResolved + residualClaims
  int workerJoins = kAny;     // worker threads joined by the teardown
};

// 0 = not torn down; 1 = final drain; 2 = residual entry destruction.
inline constexpr int kPhaseNone = 0;
inline constexpr int kPhaseFinalDrain = 1;
inline constexpr int kPhaseResidual = 2;

inline std::atomic<std::uint32_t> sequence{0};
inline std::atomic<std::uint32_t> stamps[kEventCount] = {};
inline std::atomic<std::uint32_t> counts[kEventCount] = {};
inline std::atomic<int> teardownPhase{kPhaseNone};
inline std::atomic<std::uint32_t> finalPolls{0};
inline std::atomic<std::uint32_t> finalResolved{0};
inline std::atomic<std::uint32_t> residual{0};
inline std::atomic<std::uint32_t> residualClaims{0};
inline std::atomic<std::uint32_t> workerJoins{0};
inline std::atomic<std::uint32_t> usesAfterDestruction{0};
inline std::atomic<bool> stateDestroyed{false};
inline std::atomic<const void*> constructedSet{nullptr};
inline std::atomic<const void*> registryInitializedSet{nullptr};
inline std::atomic<bool> armed{false};
// Written once by arm(), before any other thread exists, and read only after
// every other thread has been joined.
inline Expectation expectation{};

inline void record(Event event) noexcept {
  const auto index = static_cast<std::size_t>(event);
  const std::uint32_t stamp = sequence.fetch_add(1) + 1;
  std::uint32_t unset = 0;
  stamps[index].compare_exchange_strong(unset, stamp);
  counts[index].fetch_add(1);
}

inline std::uint32_t stamp(Event event) noexcept {
  return stamps[static_cast<std::size_t>(event)].load();
}

inline std::uint32_t count(Event event) noexcept {
  return counts[static_cast<std::size_t>(event)].load();
}

inline void arm(const Expectation& value) noexcept {
  expectation = value;
  armed.store(true);
}

inline void emit(const char* text, std::size_t length) noexcept {
  while (length > 0) {
    const ssize_t written = ::write(2, text, length);
    if (written > 0) {
      text += written;
      length -= static_cast<std::size_t>(written);
    } else if (written < 0 && errno == EINTR) {
      continue;
    } else {
      return;
    }
  }
}

// Fixed-capacity, allocation-free report line.
class ReportLine {
 public:
  void text(const char* value) noexcept {
    while (*value != '\0' && size_ + 1 < sizeof(buffer_)) {
      buffer_[size_++] = *value++;
    }
  }
  void number(std::uint32_t value) noexcept {
    char digits[10];
    std::size_t length = 0;
    do {
      digits[length++] = static_cast<char>('0' + value % 10);
      value /= 10;
    } while (value != 0 && length < sizeof(digits));
    while (length > 0 && size_ + 1 < sizeof(buffer_)) {
      buffer_[size_++] = digits[--length];
    }
  }
  void field(const char* name, std::uint32_t value) noexcept {
    text(" ");
    text(name);
    text("=");
    number(value);
  }
  void finish() noexcept {
    buffer_[size_++] = '\n';
    emit(buffer_, size_);
  }

 private:
  char buffer_[768];
  std::size_t size_ = 0;
};

inline bool matches(int expected, std::uint32_t actual) noexcept {
  return expected == kAny || static_cast<std::uint32_t>(expected) == actual;
}

// Evaluated when the pid-claim state's destruction begins: by then every
// registry teardown step and every PidCleanup access must already have
// happened.
inline void report(const void* set, std::size_t remainingClaims) noexcept {
  std::uint32_t observed[kEventCount];
  for (std::size_t i = 0; i < kEventCount; ++i) {
    observed[i] = stamps[i].load();
  }
  const auto at = [&](Event event) {
    return observed[static_cast<std::size_t>(event)];
  };

  bool teardownComplete = true;
  for (auto event : {Event::RegistryTeardownStarted, Event::RegistryWorkerJoined,
                     Event::RegistryFinalDrainCompleted, Event::RegistryDestroyed}) {
    teardownComplete = teardownComplete && at(event) != 0;
  }
  bool ordered = true;
  for (std::size_t i = 1; i < kEventCount; ++i) {
    ordered = ordered && observed[i - 1] != 0 && observed[i - 1] < observed[i];
  }
  const bool stateAfterRegistry =
      at(Event::RegistryConstructed) != 0 &&
      at(Event::PidStateConstructed) > at(Event::RegistryConstructed);
  const std::uint32_t polls = finalPolls.load();
  const std::uint32_t resolved = finalResolved.load();
  const std::uint32_t residuals = residual.load();
  const std::uint32_t residualHeld = residualClaims.load();
  const std::uint32_t joins = workerJoins.load();
  const Expectation& want = expectation;
  const bool activityMatches =
      matches(want.finalPolls, polls) && matches(want.finalResolved, resolved) &&
      matches(want.residual, residuals) &&
      matches(want.residualClaims, residualHeld) &&
      matches(want.releasedClaims, resolved + residualHeld) &&
      matches(want.workerJoins, joins);

  ReportLine line;
  line.text("[pid-claim-lifetime-witness] verdict=");
  const char* reasons[8];
  std::size_t reasonCount = 0;
  if (stateAfterRegistry) {
    reasons[reasonCount++] = "pid-state-after-registry";
  }
  if (!teardownComplete) {
    reasons[reasonCount++] = "registry-teardown-incomplete";
  }
  if (!ordered && !stateAfterRegistry && teardownComplete) {
    reasons[reasonCount++] = "order";
  }
  if (count(Event::PidStateConstructed) != 1) {
    reasons[reasonCount++] = "pid-state-instances";
  }
  if (count(Event::RegistryConstructed) != 1) {
    reasons[reasonCount++] = "registry-instances";
  }
  if (constructedSet.load() != set || registryInitializedSet.load() != set) {
    reasons[reasonCount++] = "shared-identity";
  }
  if (remainingClaims != 0) {
    reasons[reasonCount++] = "claims-remaining";
  }
  if (!activityMatches) {
    reasons[reasonCount++] = "teardown-activity";
  }
  if (reasonCount == 0) {
    line.text("ok");
  } else {
    line.text("violation reasons=");
    for (std::size_t i = 0; i < reasonCount; ++i) {
      line.text(i == 0 ? "" : ",");
      line.text(reasons[i]);
    }
  }

  // The observed order of the recorded events, then any never recorded.
  std::size_t order[kEventCount];
  std::size_t recorded = 0;
  for (std::size_t i = 0; i < kEventCount; ++i) {
    if (observed[i] == 0) {
      continue;
    }
    std::size_t position = recorded++;
    while (position > 0 && observed[order[position - 1]] > observed[i]) {
      order[position] = order[position - 1];
      --position;
    }
    order[position] = i;
  }
  line.text(" order=");
  for (std::size_t i = 0; i < recorded; ++i) {
    line.text(i == 0 ? "" : "<");
    line.text(kEventNames[order[i]]);
  }
  if (recorded != kEventCount) {
    line.text(" missing=");
    bool first = true;
    for (std::size_t i = 0; i < kEventCount; ++i) {
      if (observed[i] == 0) {
        line.text(first ? "" : ",");
        line.text(kEventNames[i]);
        first = false;
      }
    }
  }
  line.field("pid-state-instances", count(Event::PidStateConstructed));
  line.field("registry-instances", count(Event::RegistryConstructed));
  line.field("worker-joins", joins);
  line.field("final-polls", polls);
  line.field("final-resolved", resolved);
  line.field("residual", residuals);
  line.field("residual-claims", residualHeld);
  line.field("claims-at-destruction", static_cast<std::uint32_t>(remainingClaims));
  line.finish();
}

inline void noteStateConstructed(const void* set) noexcept {
  constructedSet.store(set);
  record(Event::PidStateConstructed);
}

inline void noteStateDestroyed(const void* set, std::size_t remainingClaims) noexcept {
  record(Event::PidStateDestroyed);
  stateDestroyed.store(true);
  if (armed.load()) {
    report(set, remainingClaims);
  }
}

inline void noteStateAccess() noexcept {
  if (!stateDestroyed.load()) {
    return;
  }
  if (usesAfterDestruction.fetch_add(1) == 0 && armed.load()) {
    static constexpr char kLine[] =
        "[pid-claim-lifetime-witness] verdict=violation "
        "reasons=use-after-destruction\n";
    emit(kLine, sizeof(kLine) - 1);
  }
}

inline void noteRegistryInitializedState(const PidClaimState& initialized) noexcept {
  registryInitializedSet.store(&initialized.owned);
}

inline void noteRegistryConstructed() noexcept {
  record(Event::RegistryConstructed);
}

inline void noteRegistryTeardownStarted() noexcept {
  record(Event::RegistryTeardownStarted);
}

inline void noteRegistryWorkerJoined(bool joined) noexcept {
  if (joined) {
    workerJoins.fetch_add(1);
  }
  record(Event::RegistryWorkerJoined);
  teardownPhase.store(kPhaseFinalDrain);
}

inline void noteRegistryFinalDrainCompleted() noexcept {
  record(Event::RegistryFinalDrainCompleted);
  teardownPhase.store(kPhaseResidual);
}

inline void noteRegistryDestroyed() noexcept {
  record(Event::RegistryDestroyed);
}

inline void notePidCleanupPoll(bool releasedClaim) noexcept {
  if (teardownPhase.load() != kPhaseFinalDrain) {
    return;
  }
  finalPolls.fetch_add(1);
  if (releasedClaim) {
    finalResolved.fetch_add(1);
  }
}

inline void notePidCleanupDestroyed(bool holdsClaim) noexcept {
  if (teardownPhase.load() != kPhaseResidual) {
    return;
  }
  residual.fetch_add(1);
  if (holdsClaim) {
    residualClaims.fetch_add(1);
  }
}

}  // namespace witness

inline PidClaimState::PidClaimState() noexcept {
  witness::noteStateConstructed(&owned);
}

inline PidClaimState::~PidClaimState() {
  witness::noteStateDestroyed(&owned, owned.size());
}
#endif

inline PidClaimState& state() {
  static PidClaimState instance;
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  witness::noteStateAccess();
#endif
  return instance;
}

inline std::mutex& ownedPidMutex() {
  return state().mutex;
}

inline std::set<pid_t>& ownedPidSet() {
  return state().owned;
}

}  // namespace lvk::tracker::pid_claim_state

#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
namespace lvk::tracker::test_seam {
// Defined in helper_process_session.cpp: the address of the pid-claim set
// that the session's PidCleanup operations use, as resolved inside that
// translation unit. Exposes no pid value.
const void* sessionPidClaimSetForTest();
}  // namespace lvk::tracker::test_seam
#endif
