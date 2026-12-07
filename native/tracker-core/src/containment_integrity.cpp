#include "containment_integrity.h"

#include <array>
#include <mutex>

namespace lvk::tracker {

namespace {

// P. Constant-initialized, so it is valid before and after every dynamic
// initializer and destructor.
std::atomic<ProcessIntegrity> g_processIntegrity{ProcessIntegrity::Intact};

std::array<CompromisedChildWitness, kCompromisedChildWitnessCapacity>
    g_witnesses;
// Never confirmed by any release path: returned only if the pool is
// exhausted, so EE can never be granted without per-child evidence.
CompromisedChildWitness g_overflowWitness;
std::atomic<bool> g_witnessOverflow{false};

// Launch/exit admission. Intentionally never destroyed (no static-teardown
// ordering hazard for a launch racing process exit).
std::mutex& admissionMutex() noexcept {
  static std::mutex* const mutex = new std::mutex();
  return *mutex;
}
std::size_t g_launchesInFlight = 0;  // guarded by admissionMutex()
bool g_exitAdmitted = false;         // guarded by admissionMutex()
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
std::uint64_t g_launchesRefusedAfterExit = 0;
std::uint64_t g_admissionAttempts = 0;
std::uint64_t g_admissionRefusals = 0;
#endif

// EE under the admission mutex. A recorded witness is claimed (and P stored)
// by the classifying thread before its launch ends, and endContainedLaunch()
// takes this mutex afterwards, so a launch that is no longer in flight has
// its witness visible here.
bool exitEligibleLocked() noexcept {
  if (g_launchesInFlight != 0) {
    return false;  // unknown classification: never proof of no compromise
  }
  if (g_witnessOverflow.load(std::memory_order_acquire)) {
    return false;
  }
  for (const CompromisedChildWitness& witness : g_witnesses) {
    if (witness.recorded() && !witness.releaseConfirmed()) {
      return false;
    }
  }
  return true;
}

}  // namespace

ProcessIntegrity loadProcessIntegrity() noexcept {
  return g_processIntegrity.load(std::memory_order_acquire);
}

void CompromisedChildWitness::confirmRelease() noexcept {
  released_.store(true, std::memory_order_release);
}

bool CompromisedChildWitness::releaseConfirmed() const noexcept {
  return released_.load(std::memory_order_acquire);
}

bool CompromisedChildWitness::recorded() const noexcept {
  return inUse_.load(std::memory_order_acquire);
}

CompromisedChildWitness* recordContainmentCompromise() noexcept {
  // Phase D-R2 section 4.3: P first, with release semantics, before any
  // witness, lane marking, or return to the launching caller.
  g_processIntegrity.store(ProcessIntegrity::Compromised,
                           std::memory_order_release);
  for (CompromisedChildWitness& witness : g_witnesses) {
    bool expected = false;
    if (witness.inUse_.compare_exchange_strong(expected, true,
                                               std::memory_order_acq_rel)) {
      return &witness;
    }
  }
  g_witnessOverflow.store(true, std::memory_order_release);
  return &g_overflowWitness;
}

bool beginContainedLaunch() noexcept {
  std::lock_guard<std::mutex> lock(admissionMutex());
  if (g_exitAdmitted) {
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    ++g_launchesRefusedAfterExit;
#endif
    return false;
  }
  ++g_launchesInFlight;
  return true;
}

void endContainedLaunch() noexcept {
  std::lock_guard<std::mutex> lock(admissionMutex());
  if (g_launchesInFlight > 0) {
    --g_launchesInFlight;
  }
}

bool tryAdmitContainedExit() noexcept {
  std::lock_guard<std::mutex> lock(admissionMutex());
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  ++g_admissionAttempts;
#endif
  if (!exitEligibleLocked()) {
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    ++g_admissionRefusals;
#endif
    return false;
  }
  g_exitAdmitted = true;
  return true;
}

bool containedExitEligible() noexcept {
  std::lock_guard<std::mutex> lock(admissionMutex());
  return exitEligibleLocked();
}

#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
namespace containment_integrity_test_seam {

IntegritySnapshot snapshot() noexcept {
  std::lock_guard<std::mutex> lock(admissionMutex());
  IntegritySnapshot result;
  result.integrity = g_processIntegrity.load(std::memory_order_acquire);
  for (const CompromisedChildWitness& witness : g_witnesses) {
    if (witness.recorded()) {
      ++result.compromisedChildren;
      if (witness.releaseConfirmed()) {
        ++result.releasedChildren;
      }
    }
  }
  result.launchesInFlight = g_launchesInFlight;
  result.exitAdmitted = g_exitAdmitted;
  result.witnessOverflow = g_witnessOverflow.load(std::memory_order_acquire);
  result.launchesRefusedAfterExit = g_launchesRefusedAfterExit;
  result.admissionAttempts = g_admissionAttempts;
  result.admissionRefusals = g_admissionRefusals;
  return result;
}

}  // namespace containment_integrity_test_seam
#endif

}  // namespace lvk::tracker
