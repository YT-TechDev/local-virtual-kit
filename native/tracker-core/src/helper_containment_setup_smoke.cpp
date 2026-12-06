// v0.16.0 Phase E / E0d (Phase C-R2 §3.1, §3.4, §8.1; adopted OD-17(b);
// Phase D-R2 §3.2): containment-mode selection qualification smoke.
//
//   lvk-helper-containment-setup-smoke <synthetic-helper> --case <name>
//       [--platform host|windows|linux|macos|unsupported]
//       [--request face-only|multi-region] [--qualified 0|1]
//       [--prerequisite 0|1] [--setup-fault none|create|limit]
//
// Runs exactly one case in a fresh process (the decision is process-wide and
// final), driven under a finite watchdog by
// tools/check-native-containment-setup.mjs. Every child is an owned
// lvk-synthetic-helper fixture launched through the real
// HelperProcessSession. Test-only seams (LVK_HELPER_LIFECYCLE_TEST_SEAM) are
// compiled into this target only. "--platform host" uses the production
// establish path for the build target; any other value uses the
// qualification-only simulated-platform path and is reported as simulated.
//
// Output is fixed tokens and counts only: "[containment-setup] ..." lines on
// stdout and "[helper-containment-setup-smoke] FAILED: ..." lines on stderr.
// No pid, HANDLE value, path, or raw helper output is printed.
//
// Cases (docs/TRACKING_SPEC.md §17):
//   select               C01-C06: one decision for the given inputs
//   boundary             C08: the owned startup boundary (exit 1 on reject)
//   immutable-accepted   C07: an accepted decision is final
//   immutable-rejected   C07: a rejection is final (never a weaker mode)
//   immutable-legacy     C07: a Face-only decision is final
//   immutable-concurrent C07: concurrent conflicting requests
//   propagation          C09: one policy for initial/replacement Face and Pose
//   launch-failure       C10: a failed contained launch changes nothing
//   default-preserved    C11: the existing default path without the component
//   legacy-authorization E0d-F01 (L01-L08): legacy authorizes Face/FaceV1 only

#include "containment_setup.h"
#include "helper_cleanup_lane.h"
#include "helper_message.h"
#include "helper_process_cleanup_registry.h"
#include "helper_process_session.h"

#include <atomic>
#include <chrono>
#include <cstdint>
#include <cstdio>
#include <iostream>
#include <mutex>
#include <optional>
#include <string>
#include <thread>
#include <vector>

namespace {

using lvk::tracker::CleanupLane;
using lvk::tracker::ContainmentDecision;
using lvk::tracker::ContainmentDecisionKind;
using lvk::tracker::ContainmentPlatform;
using lvk::tracker::ContainmentQualification;
using lvk::tracker::ContainmentRejectionReason;
using lvk::tracker::ContainmentStartupRequest;
using lvk::tracker::FramePixelView;
using lvk::tracker::HelperChildCleanupDisposition;
using lvk::tracker::HelperDiagnosticCategory;
using lvk::tracker::HelperLaunchContainment;
using lvk::tracker::HelperProcessCleanupRegistry;
using lvk::tracker::HelperProcessSession;
using lvk::tracker::HelperResultKind;
using lvk::tracker::HelperSessionConfig;
using lvk::tracker::WindowsJobContainmentStatus;
namespace test_seam = lvk::tracker::test_seam;

constexpr const char* kFailPrefix = "[helper-containment-setup-smoke] FAILED: ";
// The boundary case's own failure status, distinct from the OD-17(b) exit 1.
constexpr int kBoundaryAssertionFailedExit = 3;

std::string gHelperPath;
std::atomic<int> gFailures{0};
std::mutex gOutputMutex;

// Parsed options (defaults: production host path, multi-region, no evidence).
bool gSimulated = false;
ContainmentPlatform gPlatform = ContainmentPlatform::Unsupported;
ContainmentStartupRequest gRequest = ContainmentStartupRequest::MultiRegion;
ContainmentQualification gQualification;
#ifdef _WIN32
test_seam::WindowsJobSetupFault gSetupFault = test_seam::WindowsJobSetupFault::None;
#endif

void expect(bool condition, const std::string& what) {
  if (condition) {
    return;
  }
  gFailures.fetch_add(1);
  std::lock_guard<std::mutex> lock(gOutputMutex);
  std::cerr << kFailPrefix << what << "\n";
}

void report(const std::string& line) {
  std::lock_guard<std::mutex> lock(gOutputMutex);
  std::cout << "[containment-setup] " << line << std::endl;
}

const char* yesNo(bool value) { return value ? "yes" : "no"; }

HelperProcessCleanupRegistry& registry() {
  return HelperProcessCleanupRegistry::instance();
}

std::size_t childReservations() {
  return registry().childFallbackReservationCountForTest();
}

std::size_t pumpUntilEmpty(int deadlineMs) {
  const auto deadline =
      std::chrono::steady_clock::now() + std::chrono::milliseconds(deadlineMs);
  std::size_t remaining = registry().pump();
  while (remaining > 0 && std::chrono::steady_clock::now() < deadline) {
    std::this_thread::sleep_for(std::chrono::milliseconds(5));
    remaining = registry().pump();
  }
  return remaining;
}

// ---------------------------------------------------------------------------
// Names (fixed tokens).
// ---------------------------------------------------------------------------
const char* platformName(ContainmentPlatform platform) {
  switch (platform) {
    case ContainmentPlatform::Windows:
      return "windows";
    case ContainmentPlatform::Linux:
      return "linux";
    case ContainmentPlatform::MacOS:
      return "macos";
    case ContainmentPlatform::Unsupported:
      return "unsupported";
  }
  return "invalid";
}

const char* kindName(ContainmentDecisionKind kind) {
  switch (kind) {
    case ContainmentDecisionKind::LegacyFaceOnly:
      return "legacy";
    case ContainmentDecisionKind::Contained:
      return "contained";
    case ContainmentDecisionKind::Rejected:
      return "rejected";
  }
  return "invalid";
}

const char* reasonName(ContainmentRejectionReason reason) {
  switch (reason) {
    case ContainmentRejectionReason::None:
      return "none";
    case ContainmentRejectionReason::PlatformUnsupported:
      return "platform-unsupported";
    case ContainmentRejectionReason::PlatformNotQualified:
      return "platform-not-qualified";
    case ContainmentRejectionReason::PrerequisiteNotMet:
      return "prerequisite-not-met";
    case ContainmentRejectionReason::ContainmentUnavailable:
      return "containment-unavailable";
  }
  return "invalid";
}

const char* policyName(const std::optional<HelperLaunchContainment>& policy) {
  if (!policy.has_value()) {
    return "absent";
  }
  switch (*policy) {
    case HelperLaunchContainment::None:
      return "none";
    case HelperLaunchContainment::LinuxParentDeathSignal:
      return "linux-parent-death-signal";
    case HelperLaunchContainment::WindowsJobObject:
      return "windows-job-object";
  }
  return "invalid";
}

const char* holderName() {
  switch (lvk::tracker::windowsJobContainmentStatus()) {
    case WindowsJobContainmentStatus::NotPrepared:
      return "not-prepared";
    case WindowsJobContainmentStatus::Ready:
      return "ready";
    case WindowsJobContainmentStatus::Unavailable:
      return "unavailable";
  }
  return "invalid";
}

// ---------------------------------------------------------------------------
// Platform-neutral observation of launches and containment.
// ---------------------------------------------------------------------------
struct LaunchCounters {
  long long launchAttempts = 0;     // platformLaunch entries / fork attempts
  long long containedLaunches = 0;  // launches that requested containment
  long long jobCreateCalls = 0;     // CreateJobObjectW calls (Windows)
};

LaunchCounters launchCounters() {
  LaunchCounters counters;
#ifdef _WIN32
  const auto windows = test_seam::windowsJobCountersForTest();
  counters.launchAttempts = windows.launches;
  counters.containedLaunches = windows.containedLaunches;
  counters.jobCreateCalls = windows.jobCreateCalls;
#else
  const auto posix = test_seam::posixLaunchCountersForTest();
  counters.launchAttempts = posix.forkAttempts;
  counters.containedLaunches = posix.containedLaunches;
#endif
  return counters;
}

test_seam::ContainmentSetupCounters setupCounters() {
  return test_seam::containmentSetupCountersForTest();
}

HelperSessionConfig helperConfig(CleanupLane lane, bool frame,
                                 HelperLaunchContainment preset) {
  HelperSessionConfig config;
  config.executablePath = gHelperPath;
  config.enableFrameTransport = frame;
  config.transportLane = lane;
  config.launchContainment = preset;
  return config;
}

bool exchangeOnce(HelperProcessSession& session, bool frame, long long ts) {
  if (frame) {
    static const std::vector<std::uint8_t> pixels(12, 0x5a);  // 2x2 BGR24
    const FramePixelView view{pixels.data(), 2, 2};
    return session.trackWithFrame(ts, view).ok;
  }
  return session.track(ts).ok;
}

// True when the started session's child is confirmed contained by the
// platform's own evidence: Windows IsProcessInJob on the holder's job; on
// Linux the launch armed the parent-death contract (a successful start means
// the child's prctl and parent re-check did not report a failure).
bool startedContained(HelperProcessSession& session,
                      const LaunchCounters& before) {
#ifdef _WIN32
  (void)before;
  return session.testOnlyChildInWindowsJob();
#else
  (void)session;
  return launchCounters().containedLaunches - before.containedLaunches == 1;
#endif
}

// The decision for the parsed inputs through the production host path or
// the qualification-only simulated-platform path.
ContainmentDecision establish(ContainmentStartupRequest request,
                              const ContainmentQualification& qualification) {
  if (gSimulated) {
    return test_seam::establishContainmentDecisionForPlatform(
        request, gPlatform, qualification);
  }
  return lvk::tracker::establishContainmentDecision(request, qualification);
}

ContainmentQualification fullEvidence() {
  ContainmentQualification qualification;
  qualification.platformQualified = true;
  qualification.platformPrerequisiteMet = true;
  return qualification;
}

void armSetupFault() {
#ifdef _WIN32
  if (gSetupFault != test_seam::WindowsJobSetupFault::None) {
    test_seam::setNextWindowsJobSetupFault(gSetupFault);
  }
#endif
}

// The closed-type invariants every decision must satisfy, whatever produced
// it. `label` names the case.
void checkDecisionShape(const ContainmentDecision& decision,
                        ContainmentStartupRequest request,
                        ContainmentPlatform platform,
                        const std::string& label) {
  const auto policy = decision.launchContainment();
  const auto abort = decision.startupAbort();
  HelperSessionConfig probe = helperConfig(
      CleanupLane::Face, false, HelperLaunchContainment::WindowsJobObject);
  const auto authorized = decision.authorizeLaunch(probe);
  // E0d-F01: an UpperBody Pose route under the same decision.
  HelperSessionConfig poseProbe = helperConfig(
      CleanupLane::UpperBody, false, HelperLaunchContainment::None);
  poseProbe.resultKind = HelperResultKind::Pose;
  const auto poseAuthorized = decision.authorizeLaunch(poseProbe);
  if (request == ContainmentStartupRequest::MultiRegion) {
    expect(decision.kind() != ContainmentDecisionKind::LegacyFaceOnly,
           "no-downgrade: a multi-region request never yields a legacy "
           "decision (" + label + ")");
  } else {
    expect(decision.kind() == ContainmentDecisionKind::LegacyFaceOnly,
           "c01: a face-only request yields the legacy decision (" + label +
               ")");
  }
  switch (decision.kind()) {
    case ContainmentDecisionKind::LegacyFaceOnly:
      expect(policy == HelperLaunchContainment::None && !abort.has_value() &&
                 authorized.has_value() &&
                 authorized->launchContainment ==
                     HelperLaunchContainment::None &&
                 decision.rejectionReason() == ContainmentRejectionReason::None,
             "shape: legacy carries policy None and no abort (" + label + ")");
      expect(!poseAuthorized.has_value(),
             "shape: legacy never authorizes an UpperBody Pose route (" +
                 label + ")");
      break;
    case ContainmentDecisionKind::Contained: {
      const HelperLaunchContainment expected =
          platform == ContainmentPlatform::Windows
              ? HelperLaunchContainment::WindowsJobObject
              : HelperLaunchContainment::LinuxParentDeathSignal;
      expect(policy.has_value() && *policy != HelperLaunchContainment::None,
             "shape: a contained decision never carries policy None (" +
                 label + ")");
      expect(policy == expected && !abort.has_value() &&
                 authorized.has_value() &&
                 authorized->launchContainment == expected &&
                 decision.rejectionReason() == ContainmentRejectionReason::None,
             "shape: contained carries the platform's own policy (" + label +
                 ")");
      expect(poseAuthorized.has_value() &&
                 poseAuthorized->launchContainment == expected,
             "shape: contained authorizes the UpperBody Pose route with its "
             "policy (" + label + ")");
      break;
    }
    case ContainmentDecisionKind::Rejected:
      expect(!policy.has_value() && !authorized.has_value() &&
                 !poseAuthorized.has_value(),
             "shape: a rejected decision authorizes no launch (" + label + ")");
      expect(abort.has_value() &&
                 std::string(abort->diagnostic) ==
                     lvk::tracker::kContainmentStartupAbortDiagnostic &&
                 abort->exitCode == 1 &&
                 decision.rejectionReason() != ContainmentRejectionReason::None,
             "shape: a rejected decision carries the fixed OD-17(b) abort (" +
                 label + ")");
      break;
  }
}

// ---------------------------------------------------------------------------
// select: C01-C06. One decision for the parsed inputs. The checker compares
// the reported decision with its own expectation table; the smoke checks the
// invariants that hold for every row.
// ---------------------------------------------------------------------------
void caseSelect() {
  const LaunchCounters launchBefore = launchCounters();
  const auto setupBefore = setupCounters();
  expect(!lvk::tracker::establishedContainmentDecision().has_value(),
         "select: no decision exists before the first establish call");
  armSetupFault();
  const ContainmentDecision decision = establish(gRequest, gQualification);
  const auto setupAfter = setupCounters();
  const LaunchCounters launchAfter = launchCounters();
  checkDecisionShape(decision, gRequest, gPlatform, "select");
  expect(setupAfter.selections - setupBefore.selections == 1,
         "select: exactly one selection was evaluated");
  expect(launchAfter.launchAttempts == launchBefore.launchAttempts &&
             launchAfter.containedLaunches == launchBefore.containedLaunches,
         "select: selection launches no helper");
  const long long preparations =
      setupAfter.preparationCalls - setupBefore.preparationCalls;
  const long long jobCreates =
      launchAfter.jobCreateCalls - launchBefore.jobCreateCalls;
  if (gRequest == ContainmentStartupRequest::FaceOnly) {
    expect(preparations == 0 && jobCreates == 0,
           "c01: a face-only request prepares no containment");
  }
  if (decision.kind() == ContainmentDecisionKind::Rejected &&
      decision.rejectionReason() !=
          ContainmentRejectionReason::ContainmentUnavailable) {
    expect(preparations == 0 && jobCreates == 0,
           "c06: a refused prerequisite prepares no containment");
  }
#ifdef _WIN32
  if (preparations == 0) {
    expect(lvk::tracker::windowsJobContainmentStatus() ==
               WindowsJobContainmentStatus::NotPrepared,
           "c06: the Job holder stays unprepared without a preparation");
  }
  if (decision.kind() == ContainmentDecisionKind::Contained) {
    expect(lvk::tracker::windowsJobContainmentStatus() ==
               WindowsJobContainmentStatus::Ready,
           "c02: a Windows contained decision follows a Ready holder");
  }
#endif
  // Repeated access returns the established decision without re-selection.
  const auto established = lvk::tracker::establishedContainmentDecision();
  const ContainmentDecision again = establish(gRequest, gQualification);
  const auto setupRepeat = setupCounters();
  expect(established.has_value() && *established == decision &&
             again == decision &&
             setupRepeat.selections == setupAfter.selections &&
             setupRepeat.preparationCalls == setupAfter.preparationCalls,
         "c07: repeated access returns the same decision without re-selection");
  report(std::string("select platform=") + platformName(gPlatform) +
         " simulated=" + yesNo(gSimulated) + " request=" +
         (gRequest == ContainmentStartupRequest::FaceOnly ? "face-only"
                                                          : "multi-region") +
         " qualified=" + (gQualification.platformQualified ? "1" : "0") +
         " prerequisite=" +
         (gQualification.platformPrerequisiteMet ? "1" : "0") +
         " kind=" + kindName(decision.kind()) + " policy=" +
         policyName(decision.launchContainment()) + " reason=" +
         reasonName(decision.rejectionReason()) +
         " preparation-calls=" + std::to_string(preparations) +
         " job-create-calls=" + std::to_string(jobCreates) +
         " launches=" +
         std::to_string(launchAfter.launchAttempts - launchBefore.launchAttempts) +
         " holder=" + holderName());
}

// ---------------------------------------------------------------------------
// boundary: C08 (component part of T-R2-01-3). An owned model of the startup
// boundary: decide first, then either the OD-17(b) abort (one fixed stderr
// line, exit 1, nothing else) or helper launch followed by camera start.
// The "camera" is a counter; nothing here opens a camera or writes a
// MotionFrame. On a rejection the case prints nothing but the diagnostic.
// ---------------------------------------------------------------------------
struct BoundaryProbe {
  std::vector<const char*> events;
  long long launchesBeforeDecision = 0;
  long long launchesAfterDecision = 0;
  int cameraStarts = 0;
  bool faceContained = false;
};

int runOwnedStartupBoundary(BoundaryProbe& probe) {
  const LaunchCounters initial = launchCounters();
  probe.launchesBeforeDecision = initial.launchAttempts;
  armSetupFault();
  const ContainmentDecision decision = establish(gRequest, gQualification);
  probe.events.push_back("decided");
  probe.launchesAfterDecision = launchCounters().launchAttempts;
  if (const auto abort = decision.startupAbort()) {
    std::fputs(abort->diagnostic, stderr);
    std::fputc('\n', stderr);
    std::fflush(stderr);
    return abort->exitCode;
  }
  const auto face = decision.authorizeLaunch(
      helperConfig(CleanupLane::Face, true, HelperLaunchContainment::None));
  if (!face.has_value()) {
    return kBoundaryAssertionFailedExit;
  }
  const LaunchCounters beforeFace = launchCounters();
  HelperProcessSession session(*face);
  probe.events.push_back("face-launch");
  if (!session.start()) {
    session.stop();
    return 1;  // the existing "Failed to start tracking backend" outcome
  }
  probe.faceContained =
      decision.kind() == ContainmentDecisionKind::Contained &&
      startedContained(session, beforeFace);
  ++probe.cameraStarts;
  probe.events.push_back("camera-start");
  const bool exchanged = exchangeOnce(session, true, 1);
  session.stop();
  probe.events.push_back("stopped");
  return exchanged ? 0 : 1;
}

int caseBoundary() {
  const auto setupBefore = setupCounters();
  BoundaryProbe probe;
  const int exitCode = runOwnedStartupBoundary(probe);
  const auto decision = lvk::tracker::establishedContainmentDecision();
  const bool rejected =
      decision.has_value() &&
      decision->kind() == ContainmentDecisionKind::Rejected;
  expect(decision.has_value(), "c08: the boundary established a decision");
  expect(probe.launchesBeforeDecision == 0 &&
             probe.launchesAfterDecision == 0,
         "c08: no helper launch happens before or during the decision");
  expect(!probe.events.empty() && std::string(probe.events.front()) == "decided",
         "c08: the decision is the first boundary step");
  if (rejected) {
    expect(exitCode == 1, "c08: a rejection exits with status 1");
    expect(probe.events.size() == 1 && probe.cameraStarts == 0 &&
               launchCounters().launchAttempts == 0,
           "c08: a rejection launches no helper and starts no camera");
    expect(setupCounters().selections - setupBefore.selections == 1,
           "c08: a rejection is not retried with a weaker mode");
    // Success is silent apart from the one diagnostic line.
    return gFailures.load() == 0 ? exitCode : kBoundaryAssertionFailedExit;
  }
  const bool contained =
      decision.has_value() &&
      decision->kind() == ContainmentDecisionKind::Contained;
  expect(exitCode == 0, "c08: an accepted startup runs the helper lifecycle");
  expect(probe.events.size() == 4 &&
             std::string(probe.events[1]) == "face-launch" &&
             std::string(probe.events[2]) == "camera-start",
         "c08: helper launch precedes camera start");
  expect(probe.faceContained == contained,
         "c08: the Face helper runs under the decided policy");
  std::string events;
  for (const char* event : probe.events) {
    events += (events.empty() ? "" : ",") + std::string(event);
  }
  report(std::string("boundary kind=") +
         (decision.has_value() ? kindName(decision->kind()) : "none") +
         " events=" + events + " face-contained=" +
         yesNo(probe.faceContained) + " camera-starts=" +
         std::to_string(probe.cameraStarts));
  return gFailures.load() == 0 ? 0 : kBoundaryAssertionFailedExit;
}

// ---------------------------------------------------------------------------
// immutable-*: C07. The first decision is final.
// ---------------------------------------------------------------------------
struct Attempt {
  const char* label;
  ContainmentStartupRequest request;
  bool simulated;
  ContainmentPlatform platform;
  ContainmentQualification qualification;
};

ContainmentDecision attempt(const Attempt& a) {
  if (a.simulated) {
    return test_seam::establishContainmentDecisionForPlatform(
        a.request, a.platform, a.qualification);
  }
  return lvk::tracker::establishContainmentDecision(a.request, a.qualification);
}

void runImmutable(const char* id, const Attempt& first,
                  ContainmentDecisionKind expectedKind,
                  const std::vector<Attempt>& later) {
  const LaunchCounters launchBefore = launchCounters();
  const auto setupBefore = setupCounters();
  const ContainmentDecision decided = attempt(first);
  expect(decided.kind() == expectedKind,
         std::string(id) + ": the first request decides (" +
             kindName(decided.kind()) + ")");
  const auto afterFirst = setupCounters();
  const char* holderAfterFirst = holderName();
  int unchanged = 0;
  for (const Attempt& a : later) {
    const ContainmentDecision now = attempt(a);
    if (now == decided) {
      ++unchanged;
    }
    expect(now == decided,
           std::string("c07: a later conflicting request does not replace the "
                       "decision (") +
               id + " " + a.label + ")");
  }
  const auto afterAll = setupCounters();
  expect(afterAll.selections - setupBefore.selections == 1,
         std::string("c07: only the first request is evaluated (") + id + ")");
  expect(afterAll.preparationCalls == afterFirst.preparationCalls,
         std::string("c07: later requests prepare nothing (") + id + ")");
  expect(afterAll.conflictingRequests - afterFirst.conflictingRequests ==
             static_cast<long long>(later.size()),
         std::string("c07: every later request was a conflicting one (") + id +
             ")");
  expect(std::string(holderName()) == holderAfterFirst,
         std::string("c07: the Job holder state is unchanged (") + id + ")");
  const auto established = lvk::tracker::establishedContainmentDecision();
  expect(established.has_value() && *established == decided,
         std::string("c07: the established decision is unchanged (") + id +
             ")");
  expect(launchCounters().launchAttempts == launchBefore.launchAttempts,
         std::string("c07: no request launched a helper (") + id + ")");
  if (decided.kind() == ContainmentDecisionKind::Rejected) {
    expect(!decided.authorizeLaunch(helperConfig(CleanupLane::Face, false,
                                                 HelperLaunchContainment::None))
                .has_value(),
           std::string("c07: a rejection never becomes a launch "
                       "authorization (") +
               id + ")");
  }
  report(std::string(id) + " first=" + kindName(decided.kind()) + " policy=" +
         policyName(decided.launchContainment()) + " later-requests=" +
         std::to_string(later.size()) + " unchanged=" +
         std::to_string(unchanged) + " selections=" +
         std::to_string(afterAll.selections - setupBefore.selections) +
         " holder=" + holderName());
}

ContainmentQualification evidence(bool qualified, bool prerequisite) {
  ContainmentQualification q;
  q.platformQualified = qualified;
  q.platformPrerequisiteMet = prerequisite;
  return q;
}

const ContainmentStartupRequest kFace = ContainmentStartupRequest::FaceOnly;
const ContainmentStartupRequest kMulti = ContainmentStartupRequest::MultiRegion;

std::vector<Attempt> conflictingAttempts(bool includeQualified) {
  std::vector<Attempt> later = {
      {"face-only", kFace, false, ContainmentPlatform::Unsupported,
       evidence(false, false)},
      {"multi-unqualified", kMulti, false, ContainmentPlatform::Unsupported,
       evidence(false, true)},
      {"multi-simulated-macos", kMulti, true, ContainmentPlatform::MacOS,
       evidence(true, true)},
      {"multi-simulated-other", kMulti, true,
       lvk::tracker::hostContainmentPlatform() == ContainmentPlatform::Windows
           ? ContainmentPlatform::Linux
           : ContainmentPlatform::Windows,
       evidence(true, true)},
  };
  if (includeQualified) {
    later.push_back({"multi-qualified", kMulti, false,
                     ContainmentPlatform::Unsupported, evidence(true, true)});
  }
  return later;
}

void caseImmutableAccepted() {
  // The first request is the qualified host request; the repeat of the same
  // request is not a conflict, so it is not in the later list.
  runImmutable("c07-accepted",
               {"multi-qualified", kMulti, false,
                ContainmentPlatform::Unsupported, evidence(true, true)},
               ContainmentDecisionKind::Contained, conflictingAttempts(false));
}

void caseImmutableRejected() {
  runImmutable("c07-rejected",
               {"multi-unqualified", kMulti, false,
                ContainmentPlatform::Unsupported, evidence(false, false)},
               ContainmentDecisionKind::Rejected, conflictingAttempts(true));
#ifdef _WIN32
  expect(lvk::tracker::windowsJobContainmentStatus() ==
             WindowsJobContainmentStatus::NotPrepared,
         "c07: a rejected request is never retried into a preparation");
#endif
}

void caseImmutableLegacy() {
  std::vector<Attempt> later = conflictingAttempts(true);
  later.erase(later.begin());  // drop the identical face-only request
  later.push_back({"face-only-other-evidence", kFace, false,
                   ContainmentPlatform::Unsupported, evidence(true, true)});
  runImmutable("c07-legacy",
               {"face-only", kFace, false, ContainmentPlatform::Unsupported,
                evidence(false, false)},
               ContainmentDecisionKind::LegacyFaceOnly, later);
#ifdef _WIN32
  expect(lvk::tracker::windowsJobContainmentStatus() ==
             WindowsJobContainmentStatus::NotPrepared,
         "c07: a legacy decision is never followed by a preparation");
#endif
}

void caseImmutableConcurrent() {
  constexpr int kThreads = 16;
  const std::vector<Attempt> mix = {
      {"face-only", kFace, false, ContainmentPlatform::Unsupported,
       evidence(false, false)},
      {"multi-qualified", kMulti, false, ContainmentPlatform::Unsupported,
       evidence(true, true)},
      {"multi-unqualified", kMulti, false, ContainmentPlatform::Unsupported,
       evidence(false, true)},
      {"multi-simulated-macos", kMulti, true, ContainmentPlatform::MacOS,
       evidence(true, true)},
  };
  const LaunchCounters launchBefore = launchCounters();
  const auto setupBefore = setupCounters();
  std::vector<std::optional<ContainmentDecision>> results(kThreads);
  std::atomic<int> ready{0};
  std::atomic<bool> go{false};
  std::vector<std::thread> threads;
  for (int i = 0; i < kThreads; ++i) {
    threads.emplace_back([&, i]() {
      ready.fetch_add(1);
      while (!go.load()) {
        std::this_thread::yield();
      }
      results[static_cast<std::size_t>(i)] =
          attempt(mix[static_cast<std::size_t>(i) % mix.size()]);
    });
  }
  while (ready.load() != kThreads) {
    std::this_thread::yield();
  }
  go.store(true);
  for (std::thread& thread : threads) {
    thread.join();
  }
  const auto setupAfter = setupCounters();
  const LaunchCounters launchAfter = launchCounters();
  const auto established = lvk::tracker::establishedContainmentDecision();
  int consistent = 0;
  for (const auto& result : results) {
    if (result.has_value() && established.has_value() &&
        *result == *established) {
      ++consistent;
    }
  }
  expect(established.has_value() && consistent == kThreads,
         "c07: concurrent requests all observe one decision");
  expect(setupAfter.selections - setupBefore.selections == 1 &&
             setupAfter.establishCalls - setupBefore.establishCalls == kThreads,
         "c07: exactly one concurrent request is evaluated");
  expect(setupAfter.preparationCalls - setupBefore.preparationCalls <= 1 &&
             launchAfter.jobCreateCalls - launchBefore.jobCreateCalls <= 1,
         "c07: at most one containment preparation happens");
  expect(launchAfter.launchAttempts == launchBefore.launchAttempts,
         "c07: concurrent selection launches no helper");
  if (established.has_value()) {
    checkDecisionShape(*established,
                       established->kind() ==
                               ContainmentDecisionKind::LegacyFaceOnly
                           ? kFace
                           : kMulti,
                       established->kind() == ContainmentDecisionKind::Contained
                           ? lvk::tracker::hostContainmentPlatform()
                           : ContainmentPlatform::Unsupported,
                       "concurrent");
  }
  report(std::string("c07-concurrent threads=") + std::to_string(kThreads) +
         " consistent=" + std::to_string(consistent) + " decided=" +
         (established.has_value() ? kindName(established->kind()) : "none") +
         " selections=" +
         std::to_string(setupAfter.selections - setupBefore.selections) +
         " preparations=" +
         std::to_string(setupAfter.preparationCalls -
                        setupBefore.preparationCalls));
}

// ---------------------------------------------------------------------------
// propagation: C09. One accepted decision, three synthetic route configs
// (initial Face, the #589 replacement Face built from the retained config,
// and the UpperBody/Pose lane), each preset to a different policy to show
// that no route keeps its own choice. All run contained on the real
// platform.
// ---------------------------------------------------------------------------
void casePropagation() {
  const ContainmentDecision decision =
      lvk::tracker::establishContainmentDecision(kMulti, fullEvidence());
  expect(decision.kind() == ContainmentDecisionKind::Contained,
         "c09: the qualified host request is accepted");
  const auto policy = decision.launchContainment();
  const HelperLaunchContainment otherPolicy =
      policy == HelperLaunchContainment::WindowsJobObject
          ? HelperLaunchContainment::LinuxParentDeathSignal
          : HelperLaunchContainment::WindowsJobObject;
  const auto initialFace = decision.authorizeLaunch(
      helperConfig(CleanupLane::Face, true, HelperLaunchContainment::None));
  const auto upperBody = decision.authorizeLaunch(
      helperConfig(CleanupLane::UpperBody, true, otherPolicy));
  std::optional<HelperSessionConfig> replacement;
  if (initialFace.has_value()) {
    // tracking_backend.cpp builds the replacement from retainedConfig_; a
    // route that tried to change it is overridden again.
    HelperSessionConfig retained = *initialFace;
    retained.launchContainment = HelperLaunchContainment::None;
    replacement = decision.authorizeLaunch(retained);
  }
  const bool configured = initialFace.has_value() && upperBody.has_value() &&
                          replacement.has_value();
  expect(configured, "c09: every route is authorized by the accepted decision");
  if (!configured || !policy.has_value()) {
    return;
  }
  expect(initialFace->launchContainment == *policy &&
             replacement->launchContainment == *policy &&
             upperBody->launchContainment == *policy,
         "c09: initial Face, replacement Face, and UpperBody use one policy");

  const LaunchCounters beforeFace = launchCounters();
  HelperProcessSession face(*initialFace, 1);
  const bool faceStarted = face.start();
  const bool faceContained = faceStarted && startedContained(face, beforeFace);
  const LaunchCounters beforeUpper = launchCounters();
  HelperProcessSession upper(*upperBody, 1);
  const bool upperStarted = upper.start();
  const bool upperContained =
      upperStarted && startedContained(upper, beforeUpper);
  const bool exchanged = faceStarted && upperStarted &&
                         exchangeOnce(face, true, 1) &&
                         exchangeOnce(upper, true, 2);
  expect(faceContained && upperContained && exchanged,
         "c09: the initial Face and UpperBody helpers run contained");
  // The initial Face generation ends; the replacement uses the same policy.
  expect(face.resolveChildCleanup() ==
             HelperChildCleanupDisposition::ConfirmedRelease,
         "c09: the initial Face helper is released");
  const LaunchCounters beforeReplacement = launchCounters();
  HelperProcessSession replacementFace(*replacement, 2);
  const bool replacementStarted = replacementFace.start();
  const bool replacementContained =
      replacementStarted &&
      startedContained(replacementFace, beforeReplacement);
  expect(replacementContained && exchangeOnce(replacementFace, true, 3),
         "c09: the replacement Face helper runs contained");
  expect(replacementFace.resolveChildCleanup() ==
                 HelperChildCleanupDisposition::ConfirmedRelease &&
             upper.resolveChildCleanup() ==
                 HelperChildCleanupDisposition::ConfirmedRelease,
         "c09: every contained helper is released");
  const auto established = lvk::tracker::establishedContainmentDecision();
  expect(established.has_value() && *established == decision,
         "c09: the decision is unchanged by the launches");
  report(std::string("c09 policy=") + policyName(policy) +
         " initial-face-contained=" + yesNo(faceContained) +
         " replacement-face-contained=" + yesNo(replacementContained) +
         " upper-body-contained=" + yesNo(upperContained));
}

// ---------------------------------------------------------------------------
// launch-failure: C10. Existing per-launch failures under an accepted
// decision: the launch fails closed through the existing E0b / E0c-W path,
// the decision is unchanged, no weaker launch follows, and ownership is
// released or transferred exactly as before.
// ---------------------------------------------------------------------------
struct FailureVariant {
  const char* label;
  CleanupLane lane;
  bool transfer;  // force the bounded cleanup to stay unconfirmed
};

void armLaunchFault(const FailureVariant& variant, int index) {
#ifdef _WIN32
  if (index == 2) {
    test_seam::setNextWindowsAttributeListFault(
        test_seam::WindowsAttributeListFault::JobListFailure, variant.lane);
    return;
  }
  test_seam::setNextWindowsJobMembershipFault(
      test_seam::WindowsJobMembershipFault::NotInJob, variant.lane);
#else
  test_seam::setNextChildSetupFault(
      index == 2 ? test_seam::ChildSetupFault::ParentIdentityMismatch
                 : test_seam::ChildSetupFault::ParentDeathSignalFailure,
      variant.lane);
#endif
  if (variant.transfer) {
    test_seam::setForceNextChildCleanupTimeout(true);
  }
}

void caseLaunchFailure() {
  const ContainmentDecision decision =
      lvk::tracker::establishContainmentDecision(kMulti, fullEvidence());
  expect(decision.kind() == ContainmentDecisionKind::Contained,
         "c10: the qualified host request is accepted");
  const auto setupStart = setupCounters();
  const FailureVariant variants[] = {
      {"released lane=upper-body", CleanupLane::UpperBody, false},
      {"transferred lane=upper-body", CleanupLane::UpperBody, true},
#ifdef _WIN32
      {"before-child lane=face", CleanupLane::Face, false},
#else
      {"parent-mismatch lane=face", CleanupLane::Face, false},
#endif
  };
  int index = 0;
  int failedClosed = 0;
  for (const FailureVariant& variant : variants) {
    const std::string label = variant.label;
    const auto authorized = decision.authorizeLaunch(
        helperConfig(variant.lane, true, HelperLaunchContainment::None));
    if (!authorized.has_value()) {
      expect(false, "c10: the accepted decision authorizes the launch");
      return;
    }
    const LaunchCounters before = launchCounters();
#ifdef _WIN32
    const auto jobBefore = test_seam::windowsJobCountersForTest();
#else
    const auto posixBefore = test_seam::posixLaunchCountersForTest();
#endif
    armLaunchFault(variant, index);
    HelperProcessSession session(*authorized,
                                 static_cast<std::uint32_t>(10 + index));
    const bool started = session.start();
    const LaunchCounters after = launchCounters();
    expect(!started &&
               session.lastDiagnostic() == HelperDiagnosticCategory::LaunchFailure,
           "c10: the contained launch fails closed (" + label + ")");
    if (!started) {
      ++failedClosed;
    }
    expect(after.launchAttempts - before.launchAttempts == 1,
           "c10: the failed launch is not retried (" + label + ")");
#ifdef _WIN32
    const auto jobAfter = test_seam::windowsJobCountersForTest();
    expect(jobAfter.containedCreateWithoutJobList ==
                   jobBefore.containedCreateWithoutJobList &&
               (index == 2 ? jobAfter.attributeListFailures -
                                     jobBefore.attributeListFailures ==
                                 1
                           : jobAfter.membershipNotInJob -
                                     jobBefore.membershipNotInJob ==
                                 1),
           "c10: the failure took the existing Job path (" + label + ")");
    if (index == 2) {
      expect(after.containedLaunches == before.containedLaunches &&
                 !session.testOnlyDirectlyOwnsChild() &&
                 !session.testOnlyHasPreparedChildFallback(),
             "c10: an attribute failure creates no child (" + label + ")");
    } else {
      expect(variant.transfer
                 ? jobAfter.verificationFailuresTransferred -
                           jobBefore.verificationFailuresTransferred ==
                       1
                 : jobAfter.verificationFailuresReleased -
                           jobBefore.verificationFailuresReleased ==
                       1,
             "c10: the unverified child keeps its existing ownership "
             "outcome (" + label + ")");
    }
#else
    const auto posixAfter = test_seam::posixLaunchCountersForTest();
    expect(after.containedLaunches - before.containedLaunches == 1 &&
               posixAfter.execChildReportedFailure -
                       posixBefore.execChildReportedFailure ==
                   1,
           "c10: the failure took the existing child-contract path (" + label +
               ")");
#endif
    const HelperChildCleanupDisposition disposition =
        session.resolveChildCleanup();
    if (variant.transfer) {
      expect(disposition ==
                     HelperChildCleanupDisposition::DeferredRegistryTransfer &&
                 registry().pendingCount() == 1 &&
                 !session.testOnlyDirectlyOwnsChild(),
             "c10: an unconfirmed cleanup is transferred to the registry (" +
                 label + ")");
      expect(pumpUntilEmpty(3000) == 0,
             "c10: the registry confirms the release (" + label + ")");
    } else {
      expect((disposition == HelperChildCleanupDisposition::ConfirmedRelease ||
              disposition == HelperChildCleanupDisposition::NotApplicable) &&
                 registry().pendingCount() == 0 &&
                 !session.testOnlyDirectlyOwnsChild(),
             "c10: a confirmed failure leaves no owner behind (" + label + ")");
    }
    expect(childReservations() == 0,
           "c10: no child reservation remains (" + label + ")");
    const auto established = lvk::tracker::establishedContainmentDecision();
    const ContainmentDecision again =
        lvk::tracker::establishContainmentDecision(kMulti, fullEvidence());
    expect(established.has_value() && *established == decision &&
               again == decision,
           "c10: a failed launch does not change the decision (" + label + ")");
    // The next launch on the same lane uses the same policy and works.
    const LaunchCounters beforeNext = launchCounters();
    HelperProcessSession next(*authorized,
                              static_cast<std::uint32_t>(20 + index));
    const bool nextStarted = next.start();
    expect(nextStarted && startedContained(next, beforeNext) &&
               exchangeOnce(next, true, 1),
           "c10: the next launch is contained and functional (" + label + ")");
    expect(next.resolveChildCleanup() ==
               HelperChildCleanupDisposition::ConfirmedRelease,
           "c10: the next helper is released (" + label + ")");
    ++index;
  }
  const auto setupEnd = setupCounters();
  expect(setupEnd.selections == setupStart.selections &&
             setupEnd.preparationCalls == setupStart.preparationCalls,
         "c10: launch failures never re-select or re-prepare");
#ifdef _WIN32
  expect(lvk::tracker::windowsJobContainmentStatus() ==
             WindowsJobContainmentStatus::Ready,
         "c10: the Job holder stays Ready");
#endif
  report(std::string("c10 policy=") + policyName(decision.launchContainment()) +
         " variants=" + std::to_string(index) + " failed-closed=" +
         std::to_string(failedClosed) + " decision-unchanged=yes");
}

// ---------------------------------------------------------------------------
// legacy-authorization: E0d-F01 (L01-L08). LegacyUncontained exists only for
// Face-only operation (R-CONT-1), so a LegacyFaceOnly decision authorizes
// only Face-lane FaceV1 configurations, always with policy None. Every check
// goes through the real ContainmentDecision::authorizeLaunch(); only an
// authorized configuration is ever passed to HelperProcessSession::start().
// ---------------------------------------------------------------------------
HelperSessionConfig laneKindConfig(CleanupLane lane, HelperResultKind kind,
                                   HelperLaunchContainment preset) {
  HelperSessionConfig config = helperConfig(lane, false, preset);
  config.resultKind = kind;
  return config;
}

void caseLegacyAuthorization() {
  const ContainmentDecision decision =
      lvk::tracker::establishContainmentDecision(kFace, evidence(false, false));
  expect(decision.kind() == ContainmentDecisionKind::LegacyFaceOnly,
         "legacy-authorization: the face-only request is legacy");
  const auto setupBefore = setupCounters();
  const LaunchCounters launchBefore = launchCounters();

  struct Probe {
    const char* id;
    const char* label;
    CleanupLane lane;
    HelperResultKind kind;
    HelperLaunchContainment preset;
    bool authorized;
  };
  const Probe probes[] = {
      {"l01", "Face / FaceV1", CleanupLane::Face, HelperResultKind::FaceV1,
       HelperLaunchContainment::None, true},
      {"l02", "UpperBody / Pose", CleanupLane::UpperBody,
       HelperResultKind::Pose, HelperLaunchContainment::None, false},
      {"l03", "Face / Pose", CleanupLane::Face, HelperResultKind::Pose,
       HelperLaunchContainment::None, false},
      {"l04", "UpperBody / FaceV1", CleanupLane::UpperBody,
       HelperResultKind::FaceV1, HelperLaunchContainment::None, false},
      {"l05", "invalid lane / FaceV1", static_cast<CleanupLane>(7),
       HelperResultKind::FaceV1, HelperLaunchContainment::None, false},
      {"l06", "Face / invalid result kind", CleanupLane::Face,
       static_cast<HelperResultKind>(7), HelperLaunchContainment::None, false},
      {"l07", "Face / FaceV1 preset WindowsJobObject", CleanupLane::Face,
       HelperResultKind::FaceV1, HelperLaunchContainment::WindowsJobObject,
       true},
      {"l07", "Face / FaceV1 preset LinuxParentDeathSignal", CleanupLane::Face,
       HelperResultKind::FaceV1,
       HelperLaunchContainment::LinuxParentDeathSignal, true},
      // Refused configurations with a contained preset are refused too: a
      // preset never turns a legacy refusal into an authorization.
      {"l02", "UpperBody / Pose preset WindowsJobObject", CleanupLane::UpperBody,
       HelperResultKind::Pose, HelperLaunchContainment::WindowsJobObject, false},
      {"l04", "UpperBody / FaceV1 preset LinuxParentDeathSignal",
       CleanupLane::UpperBody, HelperResultKind::FaceV1,
       HelperLaunchContainment::LinuxParentDeathSignal, false},
  };
  int refused = 0;
  int authorized = 0;
  for (const Probe& probe : probes) {
    const auto result =
        decision.authorizeLaunch(laneKindConfig(probe.lane, probe.kind, probe.preset));
    if (probe.authorized) {
      expect(result.has_value() &&
                 result->launchContainment == HelperLaunchContainment::None &&
                 result->transportLane == CleanupLane::Face &&
                 result->resultKind == HelperResultKind::FaceV1,
             std::string(probe.id) +
                 ": legacy authorization admits Face / FaceV1 with policy None (" +
                 probe.label + ")");
      authorized += result.has_value() ? 1 : 0;
    } else {
      expect(!result.has_value(),
             std::string(probe.id) + ": legacy authorization refuses " +
                 probe.label);
      refused += result.has_value() ? 0 : 1;
    }
  }
  // L08: a valid Face configuration after the refusals is still authorized,
  // and nothing about the established decision changed.
  const auto after = decision.authorizeLaunch(laneKindConfig(
      CleanupLane::Face, HelperResultKind::FaceV1, HelperLaunchContainment::None));
  expect(after.has_value() &&
             after->launchContainment == HelperLaunchContainment::None,
         "l08: legacy authorization admits Face / FaceV1 after refusals");
  const auto established = lvk::tracker::establishedContainmentDecision();
  const auto setupAfter = setupCounters();
  const LaunchCounters launchAfter = launchCounters();
  expect(established.has_value() && *established == decision &&
             setupAfter.selections == setupBefore.selections &&
             setupAfter.establishCalls == setupBefore.establishCalls,
         "l08: authorization checks leave the established decision unchanged");
  expect(setupAfter.preparationCalls == setupBefore.preparationCalls &&
             launchAfter.jobCreateCalls == launchBefore.jobCreateCalls,
         "l08: authorization checks prepare no containment");
  expect(launchAfter.launchAttempts == launchBefore.launchAttempts,
         "l08: authorization checks launch no helper");
#ifdef _WIN32
  expect(lvk::tracker::windowsJobContainmentStatus() ==
             WindowsJobContainmentStatus::NotPrepared,
         "l08: the Job holder stays unprepared");
#endif
  // Only the authorized Face configuration is started: it runs uncontained
  // as before.
  bool started = false;
  bool exchanged = false;
  if (after.has_value()) {
    HelperProcessSession session(*after);
    started = session.start();
    exchanged = started && exchangeOnce(session, false, 1);
    bool inJob = false;
#ifdef _WIN32
    inJob = started && session.testOnlyChildInWindowsJob();
#endif
    expect(started && exchanged && !inJob &&
               session.resolveChildCleanup() ==
                   HelperChildCleanupDisposition::ConfirmedRelease,
           "l08: the authorized legacy Face helper runs uncontained");
  }
  const LaunchCounters launchEnd = launchCounters();
  expect(launchEnd.launchAttempts - launchBefore.launchAttempts == 1 &&
             launchEnd.containedLaunches == launchBefore.containedLaunches,
         "l08: only the authorized configuration was launched");
  report(std::string("legacy-authorization decision=") +
         kindName(decision.kind()) + " probes=" +
         std::to_string(sizeof(probes) / sizeof(probes[0]) + 1) +
         " authorized=" + std::to_string(authorized + (after ? 1 : 0)) +
         " refused=" + std::to_string(refused) + " launches=" +
         std::to_string(launchEnd.launchAttempts - launchBefore.launchAttempts) +
         " preparations=" +
         std::to_string(setupAfter.preparationCalls -
                        setupBefore.preparationCalls) +
         " face-started=" + yesNo(started && exchanged));
}

// ---------------------------------------------------------------------------
// default-preserved: C11. The existing default path never consults the
// component: a default session runs exactly as before, uncontained, with no
// decision and no Job holder preparation.
// ---------------------------------------------------------------------------
void caseDefaultPreserved() {
  const auto setupBefore = setupCounters();
  const LaunchCounters before = launchCounters();
  HelperSessionConfig config;  // the existing default route shape
  config.executablePath = gHelperPath;
  expect(config.launchContainment == HelperLaunchContainment::None,
         "c11: the default policy is None");
  HelperProcessSession session(config);
  const bool started = session.start();
  bool inJob = false;
#ifdef _WIN32
  inJob = started && session.testOnlyChildInWindowsJob();
#endif
  const bool exchanged = started && exchangeOnce(session, false, 1);
  const LaunchCounters after = launchCounters();
  expect(started && exchanged && !inJob &&
             after.containedLaunches == before.containedLaunches,
         "c11: the default session runs uncontained as before");
  expect(session.resolveChildCleanup() ==
                 HelperChildCleanupDisposition::ConfirmedRelease &&
             session.shutdownDiagnostic() == HelperDiagnosticCategory::None,
         "c11: the default session stops cleanly");
  const auto setupAfter = setupCounters();
  expect(!lvk::tracker::establishedContainmentDecision().has_value() &&
             setupAfter.establishCalls == setupBefore.establishCalls &&
             setupAfter.selections == setupBefore.selections,
         "c11: the default path never consults the selection component");
#ifdef _WIN32
  expect(lvk::tracker::windowsJobContainmentStatus() ==
             WindowsJobContainmentStatus::NotPrepared,
         "c11: the default path never prepares the Job holder");
#endif
  report(std::string("c11 default-started=") + yesNo(started) +
         " exchanged=" + yesNo(exchanged) + " contained=no decision=none" +
         " holder=" + holderName());
}

struct CaseEntry {
  const char* name;
  void (*run)();
};

const CaseEntry kCases[] = {
    {"select", caseSelect},
    {"immutable-accepted", caseImmutableAccepted},
    {"immutable-rejected", caseImmutableRejected},
    {"immutable-legacy", caseImmutableLegacy},
    {"immutable-concurrent", caseImmutableConcurrent},
    {"propagation", casePropagation},
    {"launch-failure", caseLaunchFailure},
    {"default-preserved", caseDefaultPreserved},
    {"legacy-authorization", caseLegacyAuthorization},
};

bool parseOption(const std::string& option, const std::string& value) {
  if (option == "--platform") {
    if (value == "host") {
      gSimulated = false;
      gPlatform = lvk::tracker::hostContainmentPlatform();
      return true;
    }
    gSimulated = true;
    if (value == "windows") {
      gPlatform = ContainmentPlatform::Windows;
    } else if (value == "linux") {
      gPlatform = ContainmentPlatform::Linux;
    } else if (value == "macos") {
      gPlatform = ContainmentPlatform::MacOS;
    } else if (value == "unsupported") {
      gPlatform = ContainmentPlatform::Unsupported;
    } else {
      return false;
    }
    return true;
  }
  if (option == "--request") {
    if (value == "face-only") {
      gRequest = ContainmentStartupRequest::FaceOnly;
    } else if (value == "multi-region") {
      gRequest = ContainmentStartupRequest::MultiRegion;
    } else {
      return false;
    }
    return true;
  }
  if (option == "--qualified" || option == "--prerequisite") {
    if (value != "0" && value != "1") {
      return false;
    }
    (option == "--qualified" ? gQualification.platformQualified
                             : gQualification.platformPrerequisiteMet) =
        value == "1";
    return true;
  }
  if (option == "--setup-fault") {
    if (value == "none") {
      return true;
    }
#ifdef _WIN32
    if (value == "create") {
      gSetupFault = test_seam::WindowsJobSetupFault::CreateFailure;
      return true;
    }
    if (value == "limit") {
      gSetupFault = test_seam::WindowsJobSetupFault::LimitFailure;
      return true;
    }
#endif
    return false;
  }
  return false;
}

}  // namespace

int main(int argc, char** argv) {
  if (argc < 4 || argc % 2 != 0 || std::string(argv[2]) != "--case") {
    std::cerr << "[helper-containment-setup-smoke] usage: "
                 "lvk-helper-containment-setup-smoke <synthetic-helper> "
                 "--case <name> [--platform P] [--request R] [--qualified 0|1] "
                 "[--prerequisite 0|1] [--setup-fault F]\n";
    return 2;
  }
  gHelperPath = argv[1];
  gPlatform = lvk::tracker::hostContainmentPlatform();
  for (int i = 4; i + 1 < argc; i += 2) {
    if (!parseOption(argv[i], argv[i + 1])) {
      std::cerr << "[helper-containment-setup-smoke] unknown option\n";
      return 2;
    }
  }
  const std::string name = argv[3];
  // Deterministic registry: entries resolve only through explicit pump().
  registry().disableAutoWorkerForTest();
  if (name == "boundary") {
    // C08 prints nothing on success but the OD-17(b) line (on rejection) or
    // its report line (on acceptance), and returns the boundary's status.
    const int status = caseBoundary();
    expect(pumpUntilEmpty(5000) == 0, "teardown: the cleanup registry is empty");
    return gFailures.load() == 0 ? status : kBoundaryAssertionFailedExit;
  }
  const CaseEntry* selected = nullptr;
  for (const CaseEntry& entry : kCases) {
    if (name == entry.name) {
      selected = &entry;
    }
  }
  if (selected == nullptr) {
    std::cout << "[containment-setup] case=" << name << " result=unsupported\n";
    return 2;
  }
  selected->run();
  expect(pumpUntilEmpty(5000) == 0, "teardown: the cleanup registry is empty");
  const bool ok = gFailures.load() == 0;
  report("case=" + name + " result=" + (ok ? "ok" : "failed"));
  return ok ? 0 : 1;
}
