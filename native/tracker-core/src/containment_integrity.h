#pragma once

// v0.16.0 Phase E / E6-D (Phase D-R2 section 4.2-4.5, OD-D11 contract):
// process-wide containment integrity, compromised-child release evidence, and
// self-initiated exit eligibility (EE).
//
// Three separate concerns live here (Phase D-R2 section 4.3):
//
//   1. The process integrity latch P: Intact -> Compromised, never reset. The
//      classifying thread stores Compromised with release semantics before
//      the launching call returns and before any lane-local marking. It is
//      independent of every lane latch, so an earlier ordinary failure can
//      never conceal it.
//
//   2. Exact release evidence for every child classified
//      ContainmentCompromise: one process-lifetime witness per such child.
//      A witness is confirmed only by the existing confirmed-release
//      mechanisms for that exact child (a registry entry's poll() returning
//      true, or the owning session's confirmed exit/reap). Registry transfer,
//      a termination request, parent exit, KILL_ON_JOB_CLOSE, an aggregate
//      count, and a destructor's last-resort wait are never release.
//
//   3. Exit eligibility EE for every self-initiated exit of contained
//      execution: EE holds only when every recorded compromised child has a
//      confirmed release AND no contained launch is in flight. A launch in
//      flight has an unknown classification, so a transient intact latch or an
//      empty registry is never taken as proof that no unresolved child can
//      appear. Admission is linearized with launch admission under one mutex:
//      once an exit is admitted, every later contained launch fails before
//      any child exists.
//
// Nothing here launches, kills, waits, or watches. There is no new
// containment mechanism, no watchdog, and no public output. Only contained
// launches (HelperLaunchContainment != None) reach this module, so the legacy
// Face-only route is unaffected. At AL-0 no production launch is contained
// (the compiled qualified-platform set is empty).

#include <atomic>
#include <cstddef>
#include <cstdint>

namespace lvk::tracker {

enum class ProcessIntegrity : std::uint8_t {
  Intact,
  Compromised,
};

// P.load(acquire).
ProcessIntegrity loadProcessIntegrity() noexcept;

// One compromised child's release evidence. Storage is a fixed,
// process-lifetime pool: a witness is never freed, so a pointer to it stays
// valid in every registry entry and session that holds it.
class CompromisedChildWitness {
 public:
  CompromisedChildWitness() noexcept = default;
  CompromisedChildWitness(const CompromisedChildWitness&) = delete;
  CompromisedChildWitness& operator=(const CompromisedChildWitness&) = delete;

  // Only the existing confirmed-release paths for this exact child call this
  // (registry poll() == true, or the owning session's confirmed exit/reap).
  // Release store; idempotent; never reverted.
  void confirmRelease() noexcept;
  bool releaseConfirmed() const noexcept;
  // True once claimed for a compromised child (never reverted).
  bool recorded() const noexcept;

 private:
  friend CompromisedChildWitness* recordContainmentCompromise() noexcept;
  std::atomic<bool> inUse_{false};
  std::atomic<bool> released_{false};
};

// Called by the classifying thread, inside the launching call, for exactly
// one launched child whose containment membership is unverified or unknown
// AND whose release is not confirmed. Stores P = Compromised (release) first,
// then claims a witness for that child. Never fails: if the fixed pool were
// ever exhausted (more compromised children than the coordinator topology
// allows), a shared witness that can never be confirmed is returned, so EE
// stays false rather than being granted without evidence.
CompromisedChildWitness* recordContainmentCompromise() noexcept;

// Contained-launch admission (called by HelperProcessSession::start() for a
// contained policy only, before any reservation, descriptor, or child).
// Returns false once a self-initiated exit has been admitted: that launch
// then fails closed before any child exists. Every true return is paired with
// exactly one endContainedLaunch(), after the launch has been classified.
bool beginContainedLaunch() noexcept;
void endContainedLaunch() noexcept;

// EE (Phase D-R2 section 4.3), evaluated and, when it holds, admitted
// atomically: no contained launch in flight and every recorded compromised
// child has a confirmed release. On success, contained-launch admission is
// closed for the life of the process (never reopened). On failure nothing
// changes.
bool tryAdmitContainedExit() noexcept;

// Non-admitting query of the same predicate (diagnostics and tests only; never
// a substitute for tryAdmitContainedExit() before an exit).
bool containedExitEligible() noexcept;

inline constexpr std::size_t kCompromisedChildWitnessCapacity = 16;

#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
namespace containment_integrity_test_seam {

struct IntegritySnapshot {
  ProcessIntegrity integrity = ProcessIntegrity::Intact;
  std::size_t compromisedChildren = 0;
  std::size_t releasedChildren = 0;
  std::size_t launchesInFlight = 0;
  bool exitAdmitted = false;
  bool witnessOverflow = false;
  std::uint64_t launchesRefusedAfterExit = 0;
  std::uint64_t admissionAttempts = 0;
  std::uint64_t admissionRefusals = 0;
};
IntegritySnapshot snapshot() noexcept;

}  // namespace containment_integrity_test_seam
#endif

}  // namespace lvk::tracker
