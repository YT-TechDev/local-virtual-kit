#pragma once

// v0.16.0 Phase E / E0d (Phase C-R2 §3.1, §3.4, §8.1 R-CONT-1; adopted
// OD-17(b); Phase D-R2 §3.2 platform fail-closed rule, OD-D14): the
// pre-launch containment-mode decision (`ContainmentSetup`).
//
// A Native Core-internal component that composes the existing E0b
// (LinuxParentDeathSignal) and E0c-W (WindowsJobObject) containment primitives
// into one immutable, process-wide decision, made before the first helper
// launch. It is dormant at AL-0: no production source includes this header,
// lvk-tracker-core does not compile containment_setup.cpp, and no CLI flag,
// environment variable, Electron setting, protocol field, or public API
// reaches it. The production integration (dev-flag parsing and the empty
// compiled qualified-platform set) belongs to E6-D, and platform enablement to
// E6-Q(p).
//
// Contract summary:
//   - A Face-only request always yields LegacyFaceOnly with policy None. It
//     consults no platform evidence and never prepares containment.
//   - A multi-region request yields Contained only when the platform has the
//     containment capability and the caller-supplied qualification evidence
//     establishes both qualification and the platform prerequisite. Otherwise
//     it yields Rejected, which carries no launch policy at all (OD-17(b): one
//     fixed diagnostic and exit 1 at the startup boundary, before any helper or
//     camera). Never a fallback to Face-only, never a weaker policy.
//   - The first decision in the process is final (R-CONT-1). Later or
//     concurrent requests return it unchanged, whatever they request.
//   - Selection success is not launch success. Each contained launch still
//     runs the existing E0b / E0c-W fail-closed path; a failed launch changes
//     neither the decision nor any ownership or cleanup rule.

#include <optional>

#include "helper_process_session.h"

namespace lvk::tracker {

// The startup the coordinator was asked for. FaceOnly is today's behavior;
// MultiRegion is the opt-in Face + Pose mode (Phase C §8.1 "multi-region flag
// on"). Never serialized and never read from configuration by this component.
enum class ContainmentStartupRequest {
  FaceOnly,
  MultiRegion,
};

// The platform a decision is made for. Production selection always uses the
// build target (hostContainmentPlatform()); only qualification code can name
// another platform (test_seam below).
enum class ContainmentPlatform {
  Windows,
  Linux,
  MacOS,
  Unsupported,
};

// The build-target platform, fixed at compile time.
ContainmentPlatform hostContainmentPlatform() noexcept;

// Platform qualification evidence, supplied by the caller and kept distinct
// from capability, which this component establishes itself (build target,
// and on Windows a successful Job holder preparation).
//
//   platformQualified        the platform is a member of the compiled
//                            qualified-platform set (Phase D-R2 §3.2; E6-D
//                            introduces it empty, E6-Q(p) adds p).
//   platformExperimental     the platform is a member of the compiled
//                            experimental-development set (section 20.12):
//                            it may run for local development while it is
//                            not qualified. It is never qualification.
//   platformPrerequisiteMet  the platform's runtime prerequisite: Windows 10 /
//                            Server 2016 or newer (JOB_LIST, Phase C-R2 §3.2);
//                            on Linux, a libc identity recorded by G-L1
//                            (C-N02).
//
// All default to false, so a default-constructed value denies. A request needs
// an eligible platform (qualified or experimental) and the prerequisite. E0d
// evaluates neither predicate; it never derives qualification from the build
// target (in particular, __linux__ alone is never qualification). No CLI flag,
// environment variable, file, or download may supply these values.
struct ContainmentQualification {
  bool platformQualified = false;
  bool platformPrerequisiteMet = false;
  bool platformExperimental = false;

  bool platformEligible() const noexcept {
    return platformQualified || platformExperimental;
  }
};

enum class ContainmentDecisionKind {
  LegacyFaceOnly,  // Face-only startup; every launch uses policy None
  Contained,       // multi-region startup with an established policy
  Rejected,        // multi-region startup refused before any launch
};

// Why a multi-region request was rejected. Internal classification only: the
// startup diagnostic is the same fixed line for every reason.
enum class ContainmentRejectionReason {
  None,                    // not rejected
  PlatformUnsupported,     // macOS (OD-15) or an unsupported platform
  PlatformNotQualified,    // neither qualified nor experimental
  PrerequisiteNotMet,      // the platform prerequisite is not established
  ContainmentUnavailable,  // no capability, or the Job holder is unavailable
};

// The single fixed startup-boundary diagnostic (OD-17(b)) and its exit
// status. Generic on purpose: no reason, platform, path, or error code.
inline constexpr char kContainmentStartupAbortDiagnostic[] =
    "[multi-region] containment unavailable; startup aborted";
inline constexpr int kContainmentStartupAbortExitCode = 1;

// What the startup boundary does for a Rejected decision: write `diagnostic`
// once to stderr and return `exitCode`, before any helper, camera, or
// MotionFrame. E6-D consumes this without reinterpretation.
struct ContainmentStartupAbort {
  const char* diagnostic;
  int exitCode;
};

// An immutable decision. It can only be created by this component's
// selection, so a Rejected value never carries a launch policy and a
// Contained value never carries None.
class ContainmentDecision {
 public:
  ContainmentDecisionKind kind() const noexcept { return kind_; }
  ContainmentRejectionReason rejectionReason() const noexcept {
    return reason_;
  }

  // The policy every helper launch of this process must use: None for
  // LegacyFaceOnly, LinuxParentDeathSignal or WindowsJobObject for Contained,
  // and nothing for Rejected.
  std::optional<HelperLaunchContainment> launchContainment() const noexcept;

  // Returns `config` with launchContainment replaced by this decision's
  // policy, or nothing when the launch is not authorized:
  //   - Rejected: nothing, for every configuration.
  //   - LegacyFaceOnly: only a Face-lane FaceV1 configuration (policy None);
  //     any other lane or result kind, including an out-of-range value, gets
  //     nothing (E0d-F01: LegacyUncontained is Face-only, R-CONT-1).
  //   - Contained: every configuration, with the decided policy.
  // Every route (initial Face, #589 replacement Face, Pose) passes through
  // this, so no route can choose its own policy. A refusal changes nothing:
  // not the decision, the holder, or any launch.
  std::optional<HelperSessionConfig> authorizeLaunch(
      HelperSessionConfig config) const;

  // The OD-17(b) startup abort for Rejected; nothing otherwise.
  std::optional<ContainmentStartupAbort> startupAbort() const noexcept;

  friend bool operator==(const ContainmentDecision& a,
                         const ContainmentDecision& b) noexcept {
    return a.kind_ == b.kind_ && a.policy_ == b.policy_ &&
           a.reason_ == b.reason_;
  }
  friend bool operator!=(const ContainmentDecision& a,
                         const ContainmentDecision& b) noexcept {
    return !(a == b);
  }

 private:
  friend class ContainmentDecisionFactory;
  ContainmentDecision(ContainmentDecisionKind kind,
                      HelperLaunchContainment policy,
                      ContainmentRejectionReason reason) noexcept
      : kind_(kind), policy_(policy), reason_(reason) {}

  ContainmentDecisionKind kind_;
  HelperLaunchContainment policy_;  // None unless kind_ == Contained
  ContainmentRejectionReason reason_;
};

// Establishes the process-wide decision for the build-target platform, or
// returns the one already established. Thread-safe: the first caller decides
// under one mutex, and every later or concurrent caller receives that same
// decision regardless of its own arguments. A Windows multi-region request
// with full evidence calls prepareWindowsJobContainment() exactly once, after
// every prerequisite check. Must run before the first helper launch; it never
// launches anything itself.
ContainmentDecision establishContainmentDecision(
    ContainmentStartupRequest request,
    const ContainmentQualification& qualification);

// The established decision, or nothing before the first establish call.
std::optional<ContainmentDecision> establishedContainmentDecision();

#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
namespace test_seam {

// Qualification only: the same process-wide establish path as above, for a
// named platform instead of the build target, so macOS, unsupported, and
// cross-platform branches can be exercised deterministically. Capability is
// never simulated: a Windows decision still needs the real Job holder, and a
// Linux decision still needs a Linux build. Compiled out of every production
// target.
ContainmentDecision establishContainmentDecisionForPlatform(
    ContainmentStartupRequest request, ContainmentPlatform platform,
    const ContainmentQualification& qualification);

// Process-wide monotonic counters (tests compare deltas).
struct ContainmentSetupCounters {
  long long establishCalls = 0;      // every establish call
  long long selections = 0;          // selections actually evaluated (<= 1)
  long long preparationCalls = 0;    // prepareWindowsJobContainment() calls
  long long conflictingRequests = 0; // later calls with different arguments
};
ContainmentSetupCounters containmentSetupCountersForTest();

}  // namespace test_seam
#endif

}  // namespace lvk::tracker
