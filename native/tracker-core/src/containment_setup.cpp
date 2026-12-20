// v0.16.0 Phase E / E0d: the pre-launch containment-mode decision. See
// containment_setup.h for the contract. Dormant at AL-0: compiled only into
// the qualification target lvk-helper-containment-setup-smoke.

#include "containment_setup.h"

#include <mutex>

#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
#include <atomic>
#endif

namespace lvk::tracker {

// The only constructor of ContainmentDecision values. Contained values exist
// only for the two real containment policies, and Rejected values carry the
// inert None slot that launchContainment() and authorizeLaunch() never
// expose.
class ContainmentDecisionFactory {
 public:
  static ContainmentDecision legacyFaceOnly() noexcept {
    return ContainmentDecision(ContainmentDecisionKind::LegacyFaceOnly,
                               HelperLaunchContainment::None,
                               ContainmentRejectionReason::None);
  }
  static ContainmentDecision containedWindowsJobObject() noexcept {
    return ContainmentDecision(ContainmentDecisionKind::Contained,
                               HelperLaunchContainment::WindowsJobObject,
                               ContainmentRejectionReason::None);
  }
  static ContainmentDecision containedLinuxParentDeathSignal() noexcept {
    return ContainmentDecision(ContainmentDecisionKind::Contained,
                               HelperLaunchContainment::LinuxParentDeathSignal,
                               ContainmentRejectionReason::None);
  }
  static ContainmentDecision rejected(
      ContainmentRejectionReason reason) noexcept {
    return ContainmentDecision(ContainmentDecisionKind::Rejected,
                               HelperLaunchContainment::None, reason);
  }
};

namespace {

#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
std::atomic<long long> g_establishCalls{0};
std::atomic<long long> g_selections{0};
std::atomic<long long> g_preparationCalls{0};
std::atomic<long long> g_conflictingRequests{0};
#endif

// The process-wide decision (R-CONT-1). Set once under the mutex and never
// cleared, replaced, or reset; nothing else writes it.
struct ContainmentDecisionLatch {
  std::mutex mutex;
  std::optional<ContainmentDecision> decision;
  ContainmentStartupRequest request = ContainmentStartupRequest::FaceOnly;
  ContainmentPlatform platform = ContainmentPlatform::Unsupported;
  ContainmentQualification qualification;
};

ContainmentDecisionLatch g_containmentDecisionLatch;

// Phase C-R2 §8.1 ContainmentSetup, with the Phase D-R2 §3.2 platform
// fail-closed rule. Every multi-region path that does not end in Contained
// ends in Rejected: there is no edge to LegacyFaceOnly and no weaker policy.
// Qualification and the prerequisite are checked before any preparation, so
// a refused request never creates a Job Object.
ContainmentDecision selectContainment(
    ContainmentStartupRequest request, ContainmentPlatform platform,
    const ContainmentQualification& qualification) noexcept {
  if (request == ContainmentStartupRequest::FaceOnly) {
    return ContainmentDecisionFactory::legacyFaceOnly();
  }
  // Any other request value takes the multi-region path: never weaker.
  if (platform != ContainmentPlatform::Windows &&
      platform != ContainmentPlatform::Linux) {
    return ContainmentDecisionFactory::rejected(
        ContainmentRejectionReason::PlatformUnsupported);
  }
  if (!qualification.platformEligible()) {
    return ContainmentDecisionFactory::rejected(
        ContainmentRejectionReason::PlatformNotQualified);
  }
  if (!qualification.platformPrerequisiteMet) {
    return ContainmentDecisionFactory::rejected(
        ContainmentRejectionReason::PrerequisiteNotMet);
  }
  if (platform == ContainmentPlatform::Windows) {
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    g_preparationCalls.fetch_add(1);
#endif
    // E0c-W holder: decided once for the process; Unavailable on every
    // non-Windows build and whenever any preparation step failed.
    const WindowsJobContainmentStatus status = prepareWindowsJobContainment();
    if (status != WindowsJobContainmentStatus::Ready) {
      return ContainmentDecisionFactory::rejected(
          ContainmentRejectionReason::ContainmentUnavailable);
    }
    return ContainmentDecisionFactory::containedWindowsJobObject();
  }
  // Linux: the E0b child contract exists only in a Linux build. Selection
  // proves neither a successful child-side prctl nor exec; each contained
  // launch still fails closed on its own.
#if defined(__linux__)
  return ContainmentDecisionFactory::containedLinuxParentDeathSignal();
#else
  return ContainmentDecisionFactory::rejected(
      ContainmentRejectionReason::ContainmentUnavailable);
#endif
}

#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
bool sameRequest(const ContainmentDecisionLatch& latch,
                 ContainmentStartupRequest request,
                 ContainmentPlatform platform,
                 const ContainmentQualification& qualification) noexcept {
  return latch.request == request && latch.platform == platform &&
         latch.qualification.platformQualified ==
             qualification.platformQualified &&
         latch.qualification.platformExperimental ==
             qualification.platformExperimental &&
         latch.qualification.platformPrerequisiteMet ==
             qualification.platformPrerequisiteMet;
}
#endif

ContainmentDecision establishForPlatform(
    ContainmentStartupRequest request, ContainmentPlatform platform,
    const ContainmentQualification& qualification) {
  ContainmentDecisionLatch& latch = g_containmentDecisionLatch;
  std::lock_guard<std::mutex> lock(latch.mutex);
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  g_establishCalls.fetch_add(1);
#endif
  if (latch.decision.has_value()) {
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    if (!sameRequest(latch, request, platform, qualification)) {
      g_conflictingRequests.fetch_add(1);
    }
#endif
    return *latch.decision;  // decided once; never re-selected
  }
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  g_selections.fetch_add(1);
#endif
  const ContainmentDecision decision =
      selectContainment(request, platform, qualification);
  latch.request = request;
  latch.platform = platform;
  latch.qualification = qualification;
  latch.decision.emplace(decision);
  return decision;
}

}  // namespace

ContainmentPlatform hostContainmentPlatform() noexcept {
#if defined(_WIN32)
  return ContainmentPlatform::Windows;
#elif defined(__linux__)
  return ContainmentPlatform::Linux;
#elif defined(__APPLE__)
  return ContainmentPlatform::MacOS;
#else
  return ContainmentPlatform::Unsupported;
#endif
}

std::optional<HelperLaunchContainment> ContainmentDecision::launchContainment()
    const noexcept {
  if (kind_ == ContainmentDecisionKind::Rejected) {
    return std::nullopt;
  }
  return policy_;
}

std::optional<HelperSessionConfig> ContainmentDecision::authorizeLaunch(
    HelperSessionConfig config) const {
  if (kind_ == ContainmentDecisionKind::Rejected) {
    return std::nullopt;
  }
  // E0d-F01 (R-CONT-1): LegacyUncontained exists only for Face-only
  // operation, so a legacy decision authorizes only the Face lane with the
  // FaceV1 envelope. Any other lane or result kind, including an
  // out-of-range value, is refused here and never reaches start().
  if (kind_ == ContainmentDecisionKind::LegacyFaceOnly &&
      (config.transportLane != CleanupLane::Face ||
       config.resultKind != HelperResultKind::FaceV1)) {
    return std::nullopt;
  }
  config.launchContainment = policy_;
  return config;
}

std::optional<ContainmentStartupAbort> ContainmentDecision::startupAbort()
    const noexcept {
  if (kind_ != ContainmentDecisionKind::Rejected) {
    return std::nullopt;
  }
  return ContainmentStartupAbort{kContainmentStartupAbortDiagnostic,
                                 kContainmentStartupAbortExitCode};
}

ContainmentDecision establishContainmentDecision(
    ContainmentStartupRequest request,
    const ContainmentQualification& qualification) {
  return establishForPlatform(request, hostContainmentPlatform(),
                              qualification);
}

std::optional<ContainmentDecision> establishedContainmentDecision() {
  std::lock_guard<std::mutex> lock(g_containmentDecisionLatch.mutex);
  return g_containmentDecisionLatch.decision;
}

#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
namespace test_seam {

ContainmentDecision establishContainmentDecisionForPlatform(
    ContainmentStartupRequest request, ContainmentPlatform platform,
    const ContainmentQualification& qualification) {
  return establishForPlatform(request, platform, qualification);
}

ContainmentSetupCounters containmentSetupCountersForTest() {
  ContainmentSetupCounters counters;
  counters.establishCalls = g_establishCalls.load();
  counters.selections = g_selections.load();
  counters.preparationCalls = g_preparationCalls.load();
  counters.conflictingRequests = g_conflictingRequests.load();
  return counters;
}

}  // namespace test_seam
#endif

}  // namespace lvk::tracker
