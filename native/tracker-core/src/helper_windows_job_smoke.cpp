// v0.16.0 Phase E / E0c-W (Phase C-R2 §3.1-§3.5, OD-8): Windows Job Object
// containment qualification smoke.
//
//   lvk-helper-windows-job-smoke <synthetic-helper> --case <name> [--iterations N]
//
// Runs exactly one case in a fresh process (the Job holder is process-wide
// and decided once, so every holder state starts from NotPrepared), driven
// under a finite watchdog by tools/check-native-windows-job.mjs. Every child
// is an owned lvk-synthetic-helper fixture launched through the real
// HelperProcessSession, or an owned copy of this executable acting as the
// terminated parent (internal "--parent-role"). Harness cases place that
// parent in a harness-owned Job Object (KILL_ON_JOB_CLOSE, kept open for the
// whole case) so that every fixture created below it can be observed and
// cleaned up; no other process is touched, no host protection is changed,
// and nothing requires privilege. Test-only seams
// (LVK_HELPER_LIFECYCLE_TEST_SEAM) are compiled into this target only.
//
// Output is fixed tokens and counts only: "[windows-job] ..." lines on
// stdout and "[helper-windows-job-smoke] FAILED: ..." lines on stderr. No
// pid, HANDLE value, path, error code, or raw helper output is printed.
//
// Cases (see docs/TRACKING_SPEC.md §16):
//   default-policy            W01
//   job-holder                W02
//   setup-concurrent          W02, W03 (concurrent preparation)
//   setup-create-failure      W03
//   setup-limit-failure       W03 (partial preparation)
//   setup-unavailable         W03, W14 (no implicit preparation)
//   attribute-list            W04
//   assignment                W05
//   verification-failure      W06, T-R2-01-4 (component part)
//   durable-fallback          W07
//   concurrent-isolation      W08, T-F03-4
//   concurrent-failure-isolation W09, T-F03-5 (Windows part)
//   parent-termination        W10, T-R2-01-2/6 (component part)
//   startup-interruption      W11, T-R2-01-1 (component pause points)
//   createprocess-campaign    W11, T-R2-01-8 (empirical, not a proof)
//   host-job                  W12

#include "helper_cleanup_lane.h"
#include "helper_message.h"
#include "helper_process_cleanup_registry.h"
#include "helper_process_session.h"

#ifndef _WIN32
#error "lvk-helper-windows-job-smoke is Windows-only"
#endif

#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#define WIN32_LEAN_AND_MEAN
#include <windows.h>

#include <atomic>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <iostream>
#include <mutex>
#include <random>
#include <string>
#include <thread>
#include <vector>

namespace {

using lvk::tracker::CleanupKind;
using lvk::tracker::CleanupLane;
using lvk::tracker::FramePixelView;
using lvk::tracker::HelperChildCleanupDisposition;
using lvk::tracker::HelperDiagnosticCategory;
using lvk::tracker::HelperLaunchContainment;
using lvk::tracker::HelperProcessCleanupRegistry;
using lvk::tracker::HelperProcessSession;
using lvk::tracker::HelperSessionConfig;
using lvk::tracker::WindowsJobContainmentStatus;
namespace test_seam = lvk::tracker::test_seam;
using JobCounters = test_seam::WindowsJobCounters;

constexpr const char* kFailPrefix = "[helper-windows-job-smoke] FAILED: ";
// The existing containment qualification deadline (Phase C-R2 §3.5:
// "no helper survives beyond 2 s after Native Core is killed").
constexpr int kContainmentDeadlineMs = 2000;
constexpr int kParentLineTimeoutMs = 15000;
constexpr int kParentExitTimeoutMs = 5000;
constexpr int kCleanupConfirmMs = 5000;

std::string gHelperPath;
std::string gSelfPath;
std::atomic<int> gFailures{0};
std::mutex gOutputMutex;

void expect(bool condition, const std::string& what) {
  if (condition) {
    return;
  }
  gFailures.fetch_add(1);
  std::lock_guard<std::mutex> lock(gOutputMutex);
  std::cerr << kFailPrefix << what << std::endl;
}

void report(const std::string& line) {
  std::lock_guard<std::mutex> lock(gOutputMutex);
  std::cout << "[windows-job] " << line << std::endl;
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

long long elapsedMs(std::chrono::steady_clock::time_point since) {
  return std::chrono::duration_cast<std::chrono::milliseconds>(
             std::chrono::steady_clock::now() - since)
      .count();
}

JobCounters counters() { return test_seam::windowsJobCountersForTest(); }

std::size_t laneIndex(CleanupLane lane) {
  return lane == CleanupLane::Face ? 0u : 1u;
}

const char* laneName(CleanupLane lane) {
  return lane == CleanupLane::Face ? "face" : "upper-body";
}

HelperSessionConfig helperConfig(
    CleanupLane lane, bool frame, bool contained,
    std::vector<std::string> extraArgs = {}) {
  HelperSessionConfig config;
  config.executablePath = gHelperPath;
  config.enableFrameTransport = frame;
  config.transportLane = lane;
  config.extraArgs = std::move(extraArgs);
  config.launchContainment = contained
      ? HelperLaunchContainment::WindowsJobObject
      : HelperLaunchContainment::None;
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

// Runs a and b on two fresh threads released together by one barrier.
template <typename A, typename B>
void runTogether(A&& a, B&& b) {
  std::atomic<int> ready{0};
  std::atomic<bool> go{false};
  std::thread first([&]() {
    ready.fetch_add(1);
    while (!go.load()) {
      std::this_thread::yield();
    }
    a();
  });
  std::thread second([&]() {
    ready.fetch_add(1);
    while (!go.load()) {
      std::this_thread::yield();
    }
    b();
  });
  while (ready.load() != 2) {
    std::this_thread::yield();
  }
  go.store(true);
  first.join();
  second.join();
}

bool prepareReady() {
  return lvk::tracker::prepareWindowsJobContainment() ==
         WindowsJobContainmentStatus::Ready;
}

long long holderActiveProcesses() {
  return test_seam::inspectWindowsJobHolderForTest().activeProcesses;
}

bool waitHolderActive(long long expected, int deadlineMs) {
  const auto start = std::chrono::steady_clock::now();
  while (holderActiveProcesses() != expected) {
    if (elapsedMs(start) > deadlineMs) {
      return false;
    }
    std::this_thread::sleep_for(std::chrono::milliseconds(2));
  }
  return true;
}

// One complete healthy lifecycle on an already constructed session.
struct LifecycleResult {
  bool started = false;
  bool verified = false;
  bool exchanged = false;
  bool stoppedCleanly = false;
  HelperChildCleanupDisposition disposition =
      HelperChildCleanupDisposition::NotApplicable;
};

LifecycleResult runLifecycle(const HelperSessionConfig& config, long long ts) {
  LifecycleResult result;
  HelperProcessSession session(config);
  result.started = session.start();
  result.verified = result.started && session.testOnlyChildInWindowsJob();
  if (result.started) {
    result.exchanged = exchangeOnce(session, config.enableFrameTransport, ts);
  }
  result.disposition = session.resolveChildCleanup();
  result.stoppedCleanly =
      result.started &&
      session.shutdownDiagnostic() == HelperDiagnosticCategory::None;
  return result;
}

// ---------------------------------------------------------------------------
// W01: default policy compatibility.
// ---------------------------------------------------------------------------
void caseDefaultPolicy() {
  for (const bool frame : {false, true}) {
    for (const CleanupLane lane : {CleanupLane::Face, CleanupLane::UpperBody}) {
      const JobCounters before = counters();
      const LifecycleResult result =
          runLifecycle(helperConfig(lane, frame, false), 1);
      const JobCounters after = counters();
      const std::string label = std::string("lane=") + laneName(lane) +
                                " frame=" + yesNo(frame);
      expect(result.started && result.exchanged && result.stoppedCleanly,
             "w01: the default policy keeps the existing lifecycle (" + label +
                 ")");
      expect(result.disposition ==
                 HelperChildCleanupDisposition::ConfirmedRelease,
             "w01: a default session ends in ConfirmedRelease (" + label + ")");
      expect(after.lastAttributeCount == 1,
             "w01: a default launch keeps exactly one attribute (" + label +
                 ")");
      expect(after.lastHandleListEntries == (frame ? 4 : 3),
             "w01: a default launch keeps the exact HANDLE_LIST (" + label +
                 ")");
      expect(after.containedLaunches == before.containedLaunches &&
                 after.jobListApplied == before.jobListApplied,
             "w01: a default launch never adds JOB_LIST (" + label + ")");
      report("w01 " + label + " started=" + yesNo(result.started) +
             " exchanged=" + yesNo(result.exchanged) + " attributes=" +
             std::to_string(after.lastAttributeCount) + " handle-list=" +
             std::to_string(after.lastHandleListEntries));
    }
  }
  expect(lvk::tracker::windowsJobContainmentStatus() ==
             WindowsJobContainmentStatus::NotPrepared,
         "w01: the default path never prepares the Job holder");
  expect(counters().jobCreateCalls == 0,
         "w01: the default path never creates a Job Object");

  // A prepared holder does not change the default path.
  expect(prepareReady(), "w01: the holder can be prepared for the control");
  {
    HelperProcessSession session(helperConfig(CleanupLane::Face, true, false));
    const bool started = session.start();
    expect(started && !session.testOnlyChildInWindowsJob(),
           "w01: a default session is never assigned to the Job even when the "
           "holder is Ready");
    expect(counters().lastAttributeCount == 1,
           "w01: a default launch keeps one attribute when the holder is "
           "Ready");
    expect(started && exchangeOnce(session, true, 2),
           "w01: a default session exchanges when the holder is Ready");
    session.stop();
  }
  expect(childReservations() == 0, "w01: no child reservation remains");
}

// ---------------------------------------------------------------------------
// W02: process-lifetime holder.
// ---------------------------------------------------------------------------
void caseJobHolder() {
  expect(lvk::tracker::windowsJobContainmentStatus() ==
             WindowsJobContainmentStatus::NotPrepared,
         "w02: the holder starts NotPrepared");
  expect(!test_seam::inspectWindowsJobHolderForTest().ready,
         "w02: nothing is published before preparation");
  const JobCounters before = counters();
  expect(prepareReady(), "w02: preparation succeeds");
  expect(prepareReady(), "w02: a repeated preparation reports Ready");
  expect(counters().jobCreateCalls - before.jobCreateCalls == 1,
         "w02: exactly one Job Object is created for the process");
  const test_seam::WindowsJobHolderProbe probe =
      test_seam::inspectWindowsJobHolderForTest();
  expect(probe.ready && probe.handleValid, "w02: the published Job HANDLE is valid");
  expect(!probe.inheritable, "w02: the Job HANDLE is not inheritable");
  expect(probe.killOnJobClose, "w02: KILL_ON_JOB_CLOSE is configured");
  expect(!probe.breakawayOk && !probe.silentBreakawayOk,
         "w02: no breakaway permission is configured");
  expect(probe.limitFlags == JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
         "w02: KILL_ON_JOB_CLOSE is the only limit flag");
  expect(probe.uiRestrictions == 0, "w02: no UI restriction is configured");
  expect(probe.activeProcesses == 0, "w02: the Job starts empty");
  report(std::string("w02 ready=") + yesNo(probe.ready) + " inheritable=" +
         yesNo(probe.inheritable) + " kill-on-close=" +
         yesNo(probe.killOnJobClose) + " breakaway=" + yesNo(probe.breakawayOk) +
         " silent-breakaway=" + yesNo(probe.silentBreakawayOk) +
         " ui-restrictions=" + std::to_string(probe.uiRestrictions));

  // Ordinary operation never closes or replaces the holder.
  for (int i = 0; i < 3; ++i) {
    const LifecycleResult result = runLifecycle(
        helperConfig(i % 2 == 0 ? CleanupLane::Face : CleanupLane::UpperBody,
                     true, true),
        i + 1);
    expect(result.started && result.verified && result.exchanged &&
               result.stoppedCleanly,
           "w02: a contained lifecycle completes with the holder");
  }
  const test_seam::WindowsJobHolderProbe after =
      test_seam::inspectWindowsJobHolderForTest();
  expect(after.ready && after.handleValid && after.killOnJobClose,
         "w02: the Job HANDLE stays open and configured after ordinary "
         "operation");
  expect(after.activeProcesses == 0,
         "w02: no process remains in the Job after confirmed stops");
  expect(counters().jobCreateCalls - before.jobCreateCalls == 1,
         "w02: ordinary operation never creates another Job Object");
}

// W02/W03: concurrent preparation creates exactly one Job Object.
void caseSetupConcurrent() {
  constexpr int kThreads = 16;
  std::atomic<int> ready{0};
  std::atomic<bool> go{false};
  std::atomic<int> readyResults{0};
  std::vector<std::thread> threads;
  for (int i = 0; i < kThreads; ++i) {
    threads.emplace_back([&]() {
      ready.fetch_add(1);
      while (!go.load()) {
        std::this_thread::yield();
      }
      if (prepareReady()) {
        readyResults.fetch_add(1);
      }
    });
  }
  while (ready.load() != kThreads) {
    std::this_thread::yield();
  }
  go.store(true);
  for (std::thread& thread : threads) {
    thread.join();
  }
  expect(readyResults.load() == kThreads,
         "w02: every concurrent preparation reports Ready");
  expect(counters().jobCreateCalls == 1,
         "w02: concurrent preparation creates exactly one Job Object");
  report("w02-concurrent threads=" + std::to_string(kThreads) + " ready=" +
         std::to_string(readyResults.load()) + " job-create-calls=" +
         std::to_string(counters().jobCreateCalls));
}

// Shared W03 tail: an Unavailable holder fails every contained launch closed
// before any child, and the default path is unaffected.
void expectUnavailableFailsClosed(const std::string& label) {
  expect(lvk::tracker::windowsJobContainmentStatus() ==
             WindowsJobContainmentStatus::Unavailable,
         "w03: a failed preparation leaves the holder Unavailable (" + label +
             ")");
  expect(lvk::tracker::prepareWindowsJobContainment() ==
             WindowsJobContainmentStatus::Unavailable,
         "w03: a failed preparation is final for the process (" + label + ")");
  expect(!test_seam::inspectWindowsJobHolderForTest().ready,
         "w03: no holder is published after a failed preparation (" + label +
             ")");
  for (const CleanupLane lane : {CleanupLane::Face, CleanupLane::UpperBody}) {
    const JobCounters before = counters();
    HelperProcessSession session(helperConfig(lane, true, true));
    const bool started = session.start();
    expect(!started &&
               session.lastDiagnostic() == HelperDiagnosticCategory::LaunchFailure,
           "w03: a contained start fails closed with LaunchFailure (" + label +
               ")");
    expect(counters().launches == before.launches,
           "w03: the unavailable policy is rejected before platformLaunch (" +
               label + ")");
    expect(!session.testOnlyDirectlyOwnsChild() &&
               !session.testOnlyHasPreparedChildFallback(),
           "w03: no child or fallback exists after the rejection (" + label +
               ")");
    expect(session.resolveChildCleanup() ==
               HelperChildCleanupDisposition::NotApplicable,
           "w03: the rejection has no cleanup disposition (" + label + ")");
  }
  expect(childReservations() == 0 && registry().pendingCount() == 0,
         "w03: no reservation or registry entry remains (" + label + ")");
  const LifecycleResult legacy =
      runLifecycle(helperConfig(CleanupLane::Face, true, false), 3);
  expect(legacy.started && legacy.exchanged && legacy.stoppedCleanly,
         "w03: the default policy still works after the failure (" + label +
             ")");
}

void caseSetupCreateFailure() {
  const DWORD handlesBefore = [] {
    DWORD count = 0;
    GetProcessHandleCount(GetCurrentProcess(), &count);
    return count;
  }();
  test_seam::setNextWindowsJobSetupFault(
      test_seam::WindowsJobSetupFault::CreateFailure);
  expect(lvk::tracker::prepareWindowsJobContainment() ==
             WindowsJobContainmentStatus::Unavailable,
         "w03: a Job creation failure reports Unavailable");
  DWORD handlesAfter = 0;
  GetProcessHandleCount(GetCurrentProcess(), &handlesAfter);
  const JobCounters c = counters();
  expect(c.jobCreateCalls == 0 && c.jobPreparationFailures == 1,
         "w03: the creation failure is classified once");
  expect(handlesAfter == handlesBefore,
         "w03: a Job creation failure leaks no handle");
  report("w03 stage=create status=unavailable handle-delta=" +
         std::to_string(static_cast<long long>(handlesAfter) -
                        static_cast<long long>(handlesBefore)));
  expectUnavailableFailsClosed("create");
}

void caseSetupLimitFailure() {
  DWORD handlesBefore = 0;
  GetProcessHandleCount(GetCurrentProcess(), &handlesBefore);
  test_seam::setNextWindowsJobSetupFault(
      test_seam::WindowsJobSetupFault::LimitFailure);
  expect(lvk::tracker::prepareWindowsJobContainment() ==
             WindowsJobContainmentStatus::Unavailable,
         "w03: a Job limit configuration failure reports Unavailable");
  DWORD handlesAfter = 0;
  GetProcessHandleCount(GetCurrentProcess(), &handlesAfter);
  const JobCounters c = counters();
  expect(c.jobCreateCalls == 1 && c.partialJobHandlesClosed == 1 &&
             c.jobPreparationFailures == 1,
         "w03: the partially prepared Job HANDLE is closed");
  expect(handlesAfter == handlesBefore,
         "w03: a partial preparation leaks no handle");
  report("w03 stage=limit status=unavailable partial-closed=" +
         std::to_string(c.partialJobHandlesClosed) + " handle-delta=" +
         std::to_string(static_cast<long long>(handlesAfter) -
                        static_cast<long long>(handlesBefore)));
  expectUnavailableFailsClosed("limit");
}

// W03/W14: a contained request without explicit preparation fails closed,
// and start() never prepares the holder implicitly.
void caseSetupUnavailable() {
  for (const CleanupLane lane : {CleanupLane::Face, CleanupLane::UpperBody}) {
    const JobCounters before = counters();
    HelperProcessSession session(helperConfig(lane, true, true));
    expect(!session.start() &&
               session.lastDiagnostic() == HelperDiagnosticCategory::LaunchFailure,
           "w03: an unprepared containment request fails closed before any "
           "child");
    const JobCounters after = counters();
    expect(after.launches == before.launches &&
               after.jobCreateCalls == before.jobCreateCalls,
           "w03: an unprepared request never launches and never prepares");
    expect(!session.testOnlyDirectlyOwnsChild() &&
               !session.testOnlyHasPreparedChildFallback(),
           "w03: no child or fallback exists after an unprepared request");
  }
  expect(lvk::tracker::windowsJobContainmentStatus() ==
             WindowsJobContainmentStatus::NotPrepared,
         "w03: start() never prepares the holder implicitly");
  {
    HelperSessionConfig config = helperConfig(CleanupLane::Face, false, false);
    config.launchContainment = static_cast<HelperLaunchContainment>(7);
    HelperProcessSession session(config);
    expect(!session.start() && session.lastDiagnostic() ==
                                   HelperDiagnosticCategory::MalformedMessage,
           "w03: an out-of-range containment value stays MalformedMessage");
  }
  expect(childReservations() == 0 && registry().pendingCount() == 0,
         "w03: no reservation or registry entry remains");
  report("w03 stage=unprepared status=not-prepared launches=" +
         std::to_string(counters().launches));
}

// ---------------------------------------------------------------------------
// W04: attribute list.
// ---------------------------------------------------------------------------
void expectAttributeFaultFailsClosed(
    test_seam::WindowsAttributeListFault fault, const char* label) {
  const JobCounters before = counters();
  test_seam::setNextWindowsAttributeListFault(fault, CleanupLane::Face);
  HelperProcessSession session(helperConfig(CleanupLane::Face, true, true));
  const bool started = session.start();
  const JobCounters after = counters();
  expect(!started &&
             session.lastDiagnostic() == HelperDiagnosticCategory::LaunchFailure,
         std::string("w04: an attribute setup failure fails closed (") +
             label + ")");
  expect(after.attributeListFailures - before.attributeListFailures == 1,
         std::string("w04: the attribute setup failure is classified (") +
             label + ")");
  expect(after.containedLaunches == before.containedLaunches &&
             after.createProcessFailures == before.createProcessFailures &&
             after.membershipVerified == before.membershipVerified,
         std::string("w04: no CreateProcess follows an attribute failure (") +
             label + ")");
  expect(after.containedCreateWithoutJobList == 0,
         std::string("w04: no contained CreateProcess ever runs without "
                     "JOB_LIST (") + label + ")");
  expect(!session.testOnlyDirectlyOwnsChild() &&
             !session.testOnlyHasPreparedChildFallback() &&
             session.resolveChildCleanup() ==
                 HelperChildCleanupDisposition::NotApplicable,
         std::string("w04: no child exists after an attribute failure (") +
             label + ")");
  expect(childReservations() == 0 && holderActiveProcesses() == 0,
         std::string("w04: no reservation or Job member remains (") + label +
             ")");
  report(std::string("w04 fault=") + label + " started=" + yesNo(started) +
         " create-process-reached=" +
         yesNo(after.containedLaunches != before.containedLaunches));
}

void caseAttributeList() {
  expect(prepareReady(), "w04: the holder is prepared");
  for (const bool frame : {false, true}) {
    const JobCounters before = counters();
    HelperProcessSession session(helperConfig(CleanupLane::Face, frame, false));
    expect(session.start(), "w04: a default launch starts");
    const JobCounters after = counters();
    expect(after.lastAttributeCount == 1 &&
               after.jobListApplied == before.jobListApplied,
           "w04: JOB_LIST is absent unless containment is requested");
    expect(after.lastHandleListEntries == (frame ? 4 : 3),
           "w04: the default HANDLE_LIST stays exact");
    session.stop();
  }
  for (const bool frame : {false, true}) {
    const JobCounters before = counters();
    HelperProcessSession session(helperConfig(CleanupLane::Face, frame, true));
    const bool started = session.start();
    const JobCounters after = counters();
    expect(started, "w04: a contained launch starts");
    expect(after.lastAttributeCount == 2 &&
               after.jobListApplied - before.jobListApplied == 1,
           "w04: a contained launch carries HANDLE_LIST and JOB_LIST");
    expect(after.lastHandleListEntries == (frame ? 4 : 3),
           "w04: the contained HANDLE_LIST stays exact");
    expect(after.jobHandleInHandleList == 0,
           "w04: the Job HANDLE is never in HANDLE_LIST");
    expect(after.containedCreateWithoutJobList == 0,
           "w04: no contained CreateProcess ever runs without JOB_LIST");
    expect(started && exchangeOnce(session, frame, 1),
           "w04: the contained session exchanges");
    report(std::string("w04 contained frame=") + yesNo(frame) +
           " attributes=" + std::to_string(after.lastAttributeCount) +
           " handle-list=" + std::to_string(after.lastHandleListEntries) +
           " job-handle-in-handle-list=" +
           std::to_string(after.jobHandleInHandleList));
    session.stop();
  }
  expectAttributeFaultFailsClosed(
      test_seam::WindowsAttributeListFault::InitializeFailure, "initialize");
  expectAttributeFaultFailsClosed(
      test_seam::WindowsAttributeListFault::HandleListFailure, "handle-list");
  expectAttributeFaultFailsClosed(
      test_seam::WindowsAttributeListFault::JobListFailure, "job-list");

  // Lane scope: a fault armed for UpperBody is not consumed by Face.
  test_seam::setNextWindowsAttributeListFault(
      test_seam::WindowsAttributeListFault::JobListFailure,
      CleanupLane::UpperBody);
  const LifecycleResult face =
      runLifecycle(helperConfig(CleanupLane::Face, true, true), 5);
  expect(face.started && face.verified,
         "w04: a fault armed for the other lane leaves Face unaffected");
  {
    HelperProcessSession upper(
        helperConfig(CleanupLane::UpperBody, true, true));
    expect(!upper.start(), "w04: the lane-scoped fault fails its own lane");
  }
  const LifecycleResult again =
      runLifecycle(helperConfig(CleanupLane::Face, true, true), 6);
  expect(again.started && again.verified && again.exchanged,
         "w04: a contained launch succeeds after the attribute failures");
  expect(childReservations() == 0, "w04: no child reservation remains");
}

// ---------------------------------------------------------------------------
// W05: successful assignment.
// ---------------------------------------------------------------------------
void caseAssignment() {
  expect(prepareReady(), "w05: the holder is prepared");
  const JobCounters before = counters();
  HelperProcessSession face(helperConfig(CleanupLane::Face, true, true));
  HelperProcessSession upper(helperConfig(CleanupLane::UpperBody, true, true));
  const bool faceStarted = face.start();
  expect(faceStarted, "w05: contained start succeeded (face)");
  expect(faceStarted && face.testOnlyChildInWindowsJob(),
         "w05: IsProcessInJob confirms the face helper is in the Job");
  expect(holderActiveProcesses() == 1, "w05: the Job holds one process");
  const bool upperStarted = upper.start();
  expect(upperStarted, "w05: contained start succeeded (upper-body)");
  expect(upperStarted && upper.testOnlyChildInWindowsJob(),
         "w05: IsProcessInJob confirms the upper-body helper is in the Job");
  expect(holderActiveProcesses() == 2, "w05: the Job holds both processes");
  expect(counters().membershipVerified - before.membershipVerified == 2,
         "w05: every contained launch was verified before READY");
  bool exchanged = true;
  for (int i = 0; i < 3; ++i) {
    exchanged = exchangeOnce(face, true, 10 + i) && exchanged;
    exchanged = exchangeOnce(upper, true, 20 + i) && exchanged;
  }
  expect(exchanged, "w05: contained sessions complete READY and result exchange");
  expect(face.resolveChildCleanup() ==
                 HelperChildCleanupDisposition::ConfirmedRelease &&
             face.shutdownDiagnostic() == HelperDiagnosticCategory::None,
         "w05: the face session stops cleanly with ConfirmedRelease");
  expect(upper.resolveChildCleanup() ==
                 HelperChildCleanupDisposition::ConfirmedRelease &&
             upper.shutdownDiagnostic() == HelperDiagnosticCategory::None,
         "w05: the upper-body session stops cleanly with ConfirmedRelease");
  expect(waitHolderActive(0, kContainmentDeadlineMs),
         "w05: the Job is empty after the confirmed stops");
  expect(childReservations() == 0, "w05: no child reservation remains");
  report(std::string("w05 face-in-job=") + yesNo(faceStarted) +
         " upper-body-in-job=" + yesNo(upperStarted) + " exchanged=" +
         yesNo(exchanged) + " verified=" +
         std::to_string(counters().membershipVerified - before.membershipVerified));
}

// ---------------------------------------------------------------------------
// W06: failed membership verification, confirmed termination.
// ---------------------------------------------------------------------------
void caseVerificationFailure() {
  expect(prepareReady(), "w06: the holder is prepared");
  struct Variant {
    test_seam::WindowsJobMembershipFault fault;
    const char* label;
  };
  const Variant variants[] = {
      {test_seam::WindowsJobMembershipFault::QueryFailure, "query-failure"},
      {test_seam::WindowsJobMembershipFault::NotInJob, "not-in-job"},
  };
  for (const Variant& variant : variants) {
    for (const CleanupLane lane : {CleanupLane::Face, CleanupLane::UpperBody}) {
      const std::string label =
          std::string(variant.label) + " lane=" + laneName(lane);
      const JobCounters before = counters();
      test_seam::setNextWindowsJobMembershipFault(variant.fault, lane);
      HelperProcessSession session(helperConfig(lane, true, true));
      const bool started = session.start();
      const JobCounters after = counters();
      expect(!started && session.lastDiagnostic() ==
                             HelperDiagnosticCategory::LaunchFailure,
             "w06: a verification failure fails the launch closed (" + label +
                 ")");
      const bool classified =
          variant.fault == test_seam::WindowsJobMembershipFault::QueryFailure
              ? after.membershipQueryFailures - before.membershipQueryFailures == 1
              : after.membershipNotInJob - before.membershipNotInJob == 1;
      expect(classified, "w06: the verification failure is classified (" +
                             label + ")");
      expect(after.membershipVerified == before.membershipVerified,
             "w06: an unverified child is never counted as verified (" +
                 label + ")");
      expect(after.verificationFailuresReleased -
                     before.verificationFailuresReleased == 1,
             "w06: the bounded termination confirmed the exit (" + label + ")");
      expect(session.resolveChildCleanup() ==
                 HelperChildCleanupDisposition::ConfirmedRelease,
             "w06: confirmed termination reports ConfirmedRelease (" + label +
                 ")");
      expect(!session.testOnlyDirectlyOwnsChild() &&
                 !session.testOnlyHasPreparedChildFallback(),
             "w06: ownership is released only after the confirmed exit (" +
                 label + ")");
      expect(test_seam::durableChildProcessHandleCountForTest() == 0 &&
                 registry().pendingCount() == 0 && childReservations() == 0,
             "w06: a confirmed release leaves no registry entry or "
             "reservation (" + label + ")");
      expect(holderActiveProcesses() == 0,
             "w06: the terminated child is no longer a Job member (" + label +
                 ")");
      report("w06 fault=" + label + " started=" + yesNo(started) +
             " disposition=confirmed-release");
    }
  }
  // No mode switch: containment stays Ready and the next launch is contained.
  expect(lvk::tracker::windowsJobContainmentStatus() ==
             WindowsJobContainmentStatus::Ready,
         "w06: a verification failure never changes the containment mode");
  const LifecycleResult next =
      runLifecycle(helperConfig(CleanupLane::Face, true, true), 7);
  expect(next.started && next.verified && next.exchanged,
         "w06: the next contained launch is verified and functional");
}

// ---------------------------------------------------------------------------
// W07: durable fallback after an unconfirmed bounded cleanup.
// ---------------------------------------------------------------------------
void caseDurableFallback() {
  expect(prepareReady(), "w07: the holder is prepared");
  struct Variant {
    bool terminateFailure;
    const char* label;
  };
  const Variant variants[] = {{false, "wait-unconfirmed"},
                              {true, "terminate-failed"}};
  std::uint32_t generation = 40;
  for (const Variant& variant : variants) {
    for (const CleanupLane lane : {CleanupLane::Face, CleanupLane::UpperBody}) {
      const std::string label =
          std::string(variant.label) + " lane=" + laneName(lane);
      ++generation;
      const JobCounters before = counters();
      test_seam::setNextWindowsJobMembershipFault(
          test_seam::WindowsJobMembershipFault::NotInJob, lane);
      if (variant.terminateFailure) {
        test_seam::setForceNextChildTerminateFailure(true);
      } else {
        test_seam::setForceNextChildCleanupTimeout(true);
      }
      HelperProcessSession session(helperConfig(lane, true, true), generation);
      const bool started = session.start();
      const JobCounters after = counters();
      expect(!started, "w07: the unverified launch fails closed (" + label + ")");
      expect(after.verificationFailuresTransferred -
                     before.verificationFailuresTransferred == 1 &&
                 after.verificationFailuresReleased ==
                     before.verificationFailuresReleased,
             "w07: the unconfirmed child is transferred, not released (" +
                 label + ")");
      const HelperChildCleanupDisposition disposition =
          session.resolveChildCleanup();
      expect(disposition ==
                 HelperChildCleanupDisposition::DeferredRegistryTransfer,
             "w07: the disposition is DeferredRegistryTransfer (" + label + ")");
      expect(!session.testOnlyDirectlyOwnsChild() &&
                 !session.testOnlyHasPreparedChildFallback(),
             "w07: the session no longer owns the child (" + label + ")");
      expect(test_seam::durableChildProcessHandleCountForTest() == 1,
             "w07: the registry adopted the child exactly once (" + label + ")");
      const auto snapshot = registry().snapshotForTest();
      const std::size_t own = laneIndex(lane);
      const std::size_t other = 1 - own;
      expect(snapshot.lanes[own].pendingChildren == 1 &&
                 snapshot.lanes[own].childReservations == 0 &&
                 registry().pendingCountForTest(
                     lane, CleanupKind::ChildProcess, generation) == 1,
             "w07: the commit is attributed to the launching lane and "
             "consumed its reservation (" + label + ")");
      expect(snapshot.lanes[other].pendingChildren == 0 &&
                 snapshot.lanes[other].childReservations == 0 &&
                 snapshot.lanes[own].writerReservations == 0 &&
                 snapshot.lanes[other].writerReservations == 0,
             "w07: no other lane or writer accounting changed (" + label + ")");
      if (variant.terminateFailure) {
        // No termination was issued: the child must still be alive and owned.
        expect(holderActiveProcesses() == 1,
               "w07: the child is still alive and owned before the registry "
               "retries termination (" + label + ")");
      }
      // A later resolution of the session is inert: no second owner.
      expect(session.resolveChildCleanup() == disposition &&
                 test_seam::durableChildProcessHandleCountForTest() == 1,
             "w07: repeated resolution creates no duplicate owner (" + label +
                 ")");
      expect(pumpUntilEmpty(3000) == 0,
             "w07: the registry confirms the eventual release (" + label + ")");
      expect(test_seam::durableChildProcessHandleCountForTest() == 0,
             "w07: the registry closed the handles only after confirmed exit (" +
                 label + ")");
      expect(waitHolderActive(0, kContainmentDeadlineMs),
             "w07: the released child is no longer a Job member (" + label +
                 ")");
      report("w07 variant=" + label +
             " disposition=deferred-registry-transfer durable=released");
    }
  }
  expect(childReservations() == 0 && registry().pendingCount() == 0,
         "w07: no reservation or registry entry remains");
}

// ---------------------------------------------------------------------------
// W08: concurrent launch isolation (T-F03-4 at the session boundary).
// ---------------------------------------------------------------------------
struct IsolationOutcome {
  bool bothStarted = false;
  bool bothVerified = false;
  bool poseExitedOnEof = false;
  bool faceAliveAfter = false;
  bool faceExchanged = false;
  long long poseExitMs = -1;
};

IsolationOutcome runIsolation(bool concurrent, std::uint32_t generation) {
  IsolationOutcome outcome;
  HelperSessionConfig faceConfig = helperConfig(CleanupLane::Face, true, true);
  HelperSessionConfig poseConfig =
      helperConfig(CleanupLane::UpperBody, true, true);
  HelperProcessSession face(faceConfig, generation);
  HelperProcessSession pose(poseConfig, generation);
  bool faceStarted = false;
  bool poseStarted = false;
  if (concurrent) {
    runTogether([&]() { faceStarted = face.start(); },
                [&]() { poseStarted = pose.start(); });
  } else {
    // Deterministic order: Face is created after Pose's pipes exist, so any
    // leak of Pose's parent-side stdin end into Face would be inherited.
    poseStarted = pose.start();
    faceStarted = face.start();
  }
  outcome.bothStarted = faceStarted && poseStarted;
  outcome.bothVerified = outcome.bothStarted &&
                         face.testOnlyChildInWindowsJob() &&
                         pose.testOnlyChildInWindowsJob();
  if (outcome.bothStarted) {
    // Only Pose's stdin is closed: the helper exits on EOF, cooperatively,
    // with no stop line and no forced termination.
    const auto closedAt = std::chrono::steady_clock::now();
    const bool closed = pose.testOnlyCloseChildStdin();
    outcome.poseExitedOnEof =
        closed && pose.testOnlyWaitChildExit(poseConfig.stopTimeoutMs);
    outcome.poseExitMs = outcome.poseExitedOnEof ? elapsedMs(closedAt) : -1;
    outcome.faceAliveAfter = !face.testOnlyWaitChildExit(0);
    outcome.faceExchanged = exchangeOnce(face, true, 100);
  }
  pose.stop();
  face.stop();
  return outcome;
}

void caseConcurrentIsolation() {
  expect(prepareReady(), "w08: the holder is prepared");
  // Control: without stdin EOF the helper does not exit within the deadline,
  // so an exit below is caused by EOF and not by anything else.
  {
    HelperProcessSession control(
        helperConfig(CleanupLane::UpperBody, true, true), 90);
    const bool started = control.start();
    expect(started, "w08-control: the control session starts");
    expect(started && !control.testOnlyWaitChildExit(1000),
           "w08-control: without stdin EOF the helper stays alive past the "
           "deadline");
    control.stop();
  }
  int iterations = 0;
  int isolated = 0;
  long long maxExitMs = 0;
  for (int i = 0; i < 21; ++i) {
    const bool concurrent = i != 0;  // iteration 0 is the deterministic order
    const IsolationOutcome outcome =
        runIsolation(concurrent, static_cast<std::uint32_t>(100 + i));
    ++iterations;
    const std::string label =
        std::string(concurrent ? "concurrent" : "sequential") + " iteration=" +
        std::to_string(i);
    expect(outcome.bothStarted && outcome.bothVerified,
           "w08: both contained sessions start verified (" + label + ")");
    expect(outcome.poseExitedOnEof,
           "w08: the pose helper observed stdin EOF and exited within "
           "stopTimeoutMs while face was alive (" + label + ")");
    expect(outcome.faceAliveAfter && outcome.faceExchanged,
           "w08: the face helper stays alive and functional (" + label + ")");
    if (outcome.poseExitedOnEof && outcome.faceAliveAfter &&
        outcome.faceExchanged) {
      ++isolated;
      if (outcome.poseExitMs > maxExitMs) {
        maxExitMs = outcome.poseExitMs;
      }
    }
  }
  expect(childReservations() == 0 && waitHolderActive(0, kContainmentDeadlineMs),
         "w08: no reservation or Job member remains");
  report("w08 iterations=" + std::to_string(iterations) + " isolated=" +
         std::to_string(isolated) + " max-eof-exit-ms=" +
         std::to_string(maxExitMs));
}

// ---------------------------------------------------------------------------
// W09: concurrent failure isolation (T-F03-5, Windows part).
// ---------------------------------------------------------------------------
enum class InjectedFailure {
  ReserveFailure,
  JobListFailure,
  MembershipReleased,
  MembershipTransferred,
};

const char* failureName(InjectedFailure failure) {
  switch (failure) {
    case InjectedFailure::ReserveFailure:
      return "reserve-failure";
    case InjectedFailure::JobListFailure:
      return "job-list-failure";
    case InjectedFailure::MembershipReleased:
      return "membership-released";
    case InjectedFailure::MembershipTransferred:
      return "membership-transferred";
  }
  return "unknown";
}

void caseConcurrentFailureIsolation() {
  expect(prepareReady(), "w09: the holder is prepared");
  std::uint32_t generation = 200;
  int scenarios = 0;
  for (const InjectedFailure failure :
       {InjectedFailure::ReserveFailure, InjectedFailure::JobListFailure,
        InjectedFailure::MembershipReleased,
        InjectedFailure::MembershipTransferred}) {
    for (const CleanupLane failing :
         {CleanupLane::UpperBody, CleanupLane::Face}) {
      ++generation;
      ++scenarios;
      const CleanupLane healthy = failing == CleanupLane::Face
          ? CleanupLane::UpperBody
          : CleanupLane::Face;
      const std::string label = std::string(failureName(failure)) +
                                " failing=" + laneName(failing);
      switch (failure) {
        case InjectedFailure::ReserveFailure:
          registry().setForceNextReserveFailureForTest(failing);
          break;
        case InjectedFailure::JobListFailure:
          test_seam::setNextWindowsAttributeListFault(
              test_seam::WindowsAttributeListFault::JobListFailure, failing);
          break;
        case InjectedFailure::MembershipReleased:
          test_seam::setNextWindowsJobMembershipFault(
              test_seam::WindowsJobMembershipFault::NotInJob, failing);
          break;
        case InjectedFailure::MembershipTransferred:
          test_seam::setNextWindowsJobMembershipFault(
              test_seam::WindowsJobMembershipFault::NotInJob, failing);
          // Global one-shot: only the failing launch terminates a child
          // during start(); the healthy lane terminates nothing until stop.
          test_seam::setForceNextChildCleanupTimeout(true);
          break;
      }
      HelperProcessSession good(helperConfig(healthy, true, true), generation);
      HelperProcessSession bad(helperConfig(failing, true, true), generation);
      bool goodStarted = false;
      bool badStarted = false;
      runTogether([&]() { goodStarted = good.start(); },
                  [&]() { badStarted = bad.start(); });
      expect(goodStarted && good.testOnlyChildInWindowsJob(),
             "w09: the healthy lane starts verified (" + label + ")");
      expect(!badStarted && bad.lastDiagnostic() ==
                                HelperDiagnosticCategory::LaunchFailure,
             "w09: the injected lane fails closed (" + label + ")");
      const HelperChildCleanupDisposition badDisposition =
          bad.resolveChildCleanup();
      const HelperChildCleanupDisposition expectedBad =
          failure == InjectedFailure::MembershipReleased
              ? HelperChildCleanupDisposition::ConfirmedRelease
              : failure == InjectedFailure::MembershipTransferred
                    ? HelperChildCleanupDisposition::DeferredRegistryTransfer
                    : HelperChildCleanupDisposition::NotApplicable;
      expect(badDisposition == expectedBad,
             "w09: the failed lane reports its own disposition (" + label + ")");
      const auto snapshot = registry().snapshotForTest();
      const std::size_t g = laneIndex(healthy);
      const std::size_t b = laneIndex(failing);
      expect(snapshot.lanes[g].childReservations == 1 &&
                 snapshot.lanes[g].pendingChildren == 0,
             "w09: the healthy lane keeps exactly its own fallback (" + label +
                 ")");
      const std::size_t expectedPending =
          failure == InjectedFailure::MembershipTransferred ? 1u : 0u;
      expect(snapshot.lanes[b].childReservations == 0 &&
                 snapshot.lanes[b].pendingChildren == expectedPending &&
                 registry().pendingCountForTest(
                     failing, CleanupKind::ChildProcess, generation) ==
                     expectedPending,
             "w09: the failed lane's child fallback is attributed to it (" +
                 label + ")");
      expect(snapshot.lanes[g].writerReservations == 0 &&
                 snapshot.lanes[b].writerReservations == 0 &&
                 snapshot.lanes[g].pendingWriters == 0 &&
                 snapshot.lanes[b].pendingWriters == 0,
             "w09: no writer reservation is left on either lane (" + label +
                 ")");
      bool exchanged = goodStarted;
      for (int i = 0; exchanged && i < 3; ++i) {
        exchanged = exchangeOnce(good, true, 300 + i);
      }
      expect(exchanged, "w09: the healthy lane stays functional (" + label + ")");
      expect(good.resolveChildCleanup() ==
                 HelperChildCleanupDisposition::ConfirmedRelease,
             "w09: the healthy lane stops with ConfirmedRelease (" + label +
                 ")");
      expect(pumpUntilEmpty(3000) == 0 && childReservations() == 0,
             "w09: every fallback resolves (" + label + ")");
      expect(waitHolderActive(0, kContainmentDeadlineMs),
             "w09: no Job member remains (" + label + ")");
      report("w09 scenario=" + label + " healthy-started=" +
             yesNo(goodStarted) + " healthy-exchanged=" + yesNo(exchanged) +
             " failed-pending=" + std::to_string(expectedPending));
    }
  }
  report("w09 scenarios=" + std::to_string(scenarios));
}

// ---------------------------------------------------------------------------
// Owned parent harness (W10-W12).
// ---------------------------------------------------------------------------
struct HostJobOptions {
  DWORD extraLimitFlags = 0;
  // With JOB_OBJECT_LIMIT_ACTIVE_PROCESS: the limit is the job's current
  // process count when the restriction is applied, so no further process
  // can be associated.
  bool limitToCurrentProcesses = false;
  DWORD uiRestrictions = 0;
};

// The harness job always has KILL_ON_JOB_CLOSE, so even a harness crash
// cannot leave a fixture behind. The harness keeps it open for the whole
// observation, so it never terminates anything by itself.
HANDLE createHostJob(const HostJobOptions& options) {
  HANDLE job = CreateJobObjectW(nullptr, nullptr);
  if (job == nullptr) {
    return nullptr;
  }
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
  limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
  if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits,
                               sizeof(limits))) {
    CloseHandle(job);
    return nullptr;
  }
  (void)options;
  return job;
}

// Applies a host restriction to a harness job that already holds the owned
// parent (KILL_ON_JOB_CLOSE is kept).
long long jobActiveProcesses(HANDLE job);
bool applyHostRestrictions(HANDLE job, const HostJobOptions& options) {
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
  limits.BasicLimitInformation.LimitFlags =
      JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | options.extraLimitFlags;
  if (options.limitToCurrentProcesses) {
    const long long current = jobActiveProcesses(job);
    if (current <= 0) {
      return false;
    }
    limits.BasicLimitInformation.ActiveProcessLimit =
        static_cast<DWORD>(current);
  }
  if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits,
                               sizeof(limits))) {
    return false;
  }
  if (options.uiRestrictions != 0) {
    JOBOBJECT_BASIC_UI_RESTRICTIONS ui{};
    ui.UIRestrictionsClass = options.uiRestrictions;
    if (!SetInformationJobObject(job, JobObjectBasicUIRestrictions, &ui,
                                 sizeof(ui))) {
      return false;
    }
  }
  return true;
}

long long jobActiveProcesses(HANDLE job) {
  JOBOBJECT_BASIC_ACCOUNTING_INFORMATION accounting{};
  if (!QueryInformationJobObject(job, JobObjectBasicAccountingInformation,
                                 &accounting, sizeof(accounting), nullptr)) {
    return -1;
  }
  return static_cast<long long>(accounting.ActiveProcesses);
}

// Processes ever associated with the job (monotonic).
long long jobTotalProcesses(HANDLE job) {
  JOBOBJECT_BASIC_ACCOUNTING_INFORMATION accounting{};
  if (!QueryInformationJobObject(job, JobObjectBasicAccountingInformation,
                                 &accounting, sizeof(accounting), nullptr)) {
    return -1;
  }
  return static_cast<long long>(accounting.TotalProcesses);
}

bool waitJobEmpty(HANDLE job, int deadlineMs) {
  const auto start = std::chrono::steady_clock::now();
  for (;;) {
    if (jobActiveProcesses(job) == 0) {
      return true;
    }
    if (elapsedMs(start) > deadlineMs) {
      return false;
    }
    std::this_thread::sleep_for(std::chrono::milliseconds(2));
  }
}

std::string lowerBasename(const std::string& path) {
  const std::size_t slash = path.find_last_of("\\/");
  std::string name = slash == std::string::npos ? path : path.substr(slash + 1);
  for (char& c : name) {
    if (c >= 'A' && c <= 'Z') {
      c = static_cast<char>(c - 'A' + 'a');
    }
  }
  return name;
}

// Membership observation of a harness job. `ok` is true only when the
// membership query succeeded and every listed member was classified; a
// failed query is never an empty job. Classification per listed pid:
//  - gone: OpenProcess reports no such process (ERROR_INVALID_PARAMETER),
//    or the opened process has already exited;
//  - reused: the opened process is confirmed (IsProcessInJob succeeded
//    and reported FALSE) not to be a member, i.e. the pid was reused;
//  - helper: a live member whose image is the synthetic helper (handle kept);
//  - other: a live member with another image (counted, never discarded);
//  - unresolved: any inspection failure of a member not established to be
//    gone (open, membership, or image query failure).
struct JobObservation {
  bool ok = false;  // query succeeded (unresolved members are counted apart)
  std::vector<HANDLE> helpers;
  int others = 0;
  int unresolved = 0;
  bool resolved() const { return ok && unresolved == 0; }
};

// Test-only observation fault injection (--observation-fault), applied
// inside openJobMembers() so the real observation-to-verdict path runs.
enum class ObservationFault { None, QueryFailure, UnresolvedMember };
ObservationFault gObservationFault = ObservationFault::None;

void closeMembers(JobObservation& members) {
  for (HANDLE handle : members.helpers) {
    CloseHandle(handle);
  }
  members.helpers.clear();
}

JobObservation openJobMembers(HANDLE job) {
  JobObservation members;
  std::vector<ULONG_PTR> storage(2 + 512, 0);
  auto* list = reinterpret_cast<JOBOBJECT_BASIC_PROCESS_ID_LIST*>(storage.data());
  const bool queried =
      gObservationFault != ObservationFault::QueryFailure &&
      QueryInformationJobObject(job, JobObjectBasicProcessIdList, list,
                                static_cast<DWORD>(storage.size() *
                                                   sizeof(ULONG_PTR)),
                                nullptr) != FALSE;
  if (!queried) {
    return members;  // ok=false: never an observed empty job
  }
  members.ok = true;
  const std::string helperName = lowerBasename(gHelperPath);
  for (DWORD i = 0; i < list->NumberOfProcessIdsInList; ++i) {
    const DWORD pid = static_cast<DWORD>(list->ProcessIdList[i]);
    HANDLE process =
        gObservationFault == ObservationFault::UnresolvedMember
            ? nullptr
            : OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION |
                              PROCESS_TERMINATE,
                          FALSE, pid);
    if (process == nullptr) {
      if (gObservationFault == ObservationFault::None &&
          GetLastError() == ERROR_INVALID_PARAMETER) {
        continue;  // gone: no process has this pid any more
      }
      ++members.unresolved;
      continue;
    }
    if (WaitForSingleObject(process, 0) == WAIT_OBJECT_0) {
      CloseHandle(process);  // gone: exited
      continue;
    }
    BOOL inJob = FALSE;
    if (!IsProcessInJob(process, job, &inJob)) {
      ++members.unresolved;  // inspection failure of a live process
      CloseHandle(process);
      continue;
    }
    if (inJob == FALSE) {
      CloseHandle(process);  // reused: confirmed not a member
      continue;
    }
    char image[MAX_PATH * 2] = {};
    DWORD size = static_cast<DWORD>(sizeof(image));
    if (!QueryFullProcessImageNameA(process, 0, image, &size)) {
      if (WaitForSingleObject(process, 0) != WAIT_OBJECT_0) {
        ++members.unresolved;
      }
      CloseHandle(process);
      continue;
    }
    if (lowerBasename(image) == helperName) {
      members.helpers.push_back(process);
    } else {
      ++members.others;
      CloseHandle(process);
    }
  }
  return members;
}

// One counted observation of a harness job: live helper-image members,
// live members of other images, unresolved members, and query status.
struct JobCount {
  bool ok = false;
  int liveHelpers = 0;
  int others = 0;
  int unresolved = 0;
  // Successfully observed with nothing live or unresolved.
  bool empty() const {
    return ok && liveHelpers == 0 && others == 0 && unresolved == 0;
  }
};

JobCount countJobMembers(HANDLE job) {
  JobObservation members = openJobMembers(job);
  JobCount count;
  count.ok = members.ok;
  count.others = members.others;
  count.unresolved = members.unresolved;
  for (HANDLE handle : members.helpers) {
    if (WaitForSingleObject(handle, 0) != WAIT_OBJECT_0) {
      ++count.liveHelpers;
    }
  }
  closeMembers(members);
  return count;
}

// Containment deadline: one absolute monotonic deadline that starts
// immediately before the parent termination request and covers the
// parent's confirmation, the helpers' exit, and the mandatory membership
// observation. Never restarted, extended, or rounded.
using Clock = std::chrono::steady_clock;

Clock::time_point containmentDeadlineFromNow() {
  return Clock::now() + std::chrono::milliseconds(kContainmentDeadlineMs);
}

// Acceptance predicates at full steady_clock precision (no truncated
// milliseconds): a qualified operation starts strictly before the deadline
// and completes no later than it.
bool startsBeforeDeadline(Clock::time_point start, Clock::time_point deadline) {
  return start < deadline;
}
bool completesByDeadline(Clock::time_point completed,
                         Clock::time_point deadline) {
  return completed <= deadline;
}

// Time and observation sources of the deadline-bound operations. The real
// sources are the defaults; the observation-verdict case substitutes
// scripted ones to check exact boundaries deterministically through the
// same functions the qualification uses.
struct DeadlineSources {
  Clock::time_point (*now)() = [] { return Clock::now(); };
  DWORD (*wait)(HANDLE, DWORD) = [](HANDLE handle, DWORD ms) {
    return WaitForSingleObject(handle, ms);
  };
  JobCount (*observe)(HANDLE) = countJobMembers;
  void (*pause)() = [] { Sleep(5); };
};

// Waits for `handle` within `deadline`: true only when a wait started
// strictly before the deadline returned WAIT_OBJECT_0 and its completion
// time is no later than the deadline. A late signal, WAIT_FAILED,
// WAIT_ABANDONED, or any unexpected value is never success. Each wait's
// timeout is the remaining time rounded up to whole milliseconds, so the
// loop never spins; a wait that returns past the deadline is rejected by
// the completion check.
bool waitUntilDeadline(HANDLE handle, Clock::time_point deadline,
                       const DeadlineSources& sources = {}) {
  for (;;) {
    const auto start = sources.now();
    if (!startsBeforeDeadline(start, deadline)) {
      return false;
    }
    const auto remaining = std::chrono::ceil<std::chrono::milliseconds>(
        deadline - start);
    const DWORD result =
        sources.wait(handle, static_cast<DWORD>(remaining.count()));
    const auto completed = sources.now();
    if (result == WAIT_OBJECT_0) {
      return completesByDeadline(completed, deadline);
    }
    if (result != WAIT_TIMEOUT) {
      return false;
    }
  }
}

// Mandatory post-termination observation, polled within `deadline`. Each
// observation starts strictly before the deadline; its result counts only
// if it completed no later than the deadline. Containment needs a timely,
// successful observation with nothing live and nothing unresolved, and no
// failed query. Every failed query is counted, timely or not; the last
// observation is returned for accounting.
struct DeadlineObservation {
  JobCount last;
  int failedQueries = 0;
  int timelyObservations = 0;  // completed no later than the deadline
  bool lateObservation = false;  // one completed after the deadline
  bool contained = false;
};

DeadlineObservation observeUntilDeadline(HANDLE job,
                                         Clock::time_point deadline,
                                         const DeadlineSources& sources = {}) {
  DeadlineObservation result;
  for (;;) {
    if (!startsBeforeDeadline(sources.now(), deadline)) {
      return result;  // deadline exhausted: no observation started
    }
    result.last = sources.observe(job);
    const auto completed = sources.now();
    if (!result.last.ok) {
      ++result.failedQueries;
    }
    if (!completesByDeadline(completed, deadline)) {
      result.lateObservation = true;
      return result;  // a late observation never establishes containment
    }
    ++result.timelyObservations;
    if (result.last.empty()) {
      result.contained = result.failedQueries == 0;
      return result;
    }
    sources.pause();
  }
}

// Verdict of one post-termination observation (pure; checked
// deterministically by the observation-verdict case). Cleanup outcome is
// deliberately not an input: cleanup success never makes containment pass.
bool containmentObserved(bool parentConfirmedInDeadline,
                         const DeadlineObservation& observation) {
  return parentConfirmedInDeadline && observation.contained &&
         !observation.lateObservation && observation.timelyObservations > 0 &&
         observation.failedQueries == 0 && observation.last.empty();
}

// Direct campaign verdict accounting: every completed iteration records
// exactly one containment verdict. Cleanup is tallied separately and is
// never an input to the containment verdict.
struct CampaignVerdicts {
  int completed = 0;
  int containmentSuccesses = 0;
  int containmentFailures = 0;
  int cleanupFailures = 0;
  void record(bool contained, bool cleaned) {
    ++completed;
    if (contained) {
      ++containmentSuccesses;
    } else {
      ++containmentFailures;
    }
    if (!cleaned) {
      ++cleanupFailures;
    }
  }
};

// The campaign's containment verdict: every requested iteration completed
// with a successful containment verdict. Survivor, unresolved, and cleanup
// counts are not substitutes for it.
bool campaignContainmentQualified(const CampaignVerdicts& verdicts,
                                  int requested) {
  return verdicts.completed == requested && verdicts.containmentFailures == 0 &&
         verdicts.containmentSuccesses == verdicts.completed;
}

struct OwnedParent {
  HANDLE process = nullptr;
  HANDLE thread = nullptr;
  HANDLE output = nullptr;  // parent stdout+stderr (read end)
  HANDLE input = nullptr;   // parent stdin (write end)
  std::string buffer;
};

void closeParent(OwnedParent& parent) {
  for (HANDLE* handle :
       {&parent.process, &parent.thread, &parent.output, &parent.input}) {
    if (*handle != nullptr) {
      CloseHandle(*handle);
      *handle = nullptr;
    }
  }
}

// Launches this executable as an owned parent inside `hostJob` (JOB_LIST),
// with an exact HANDLE_LIST: its stdin read end, its merged stdout/stderr
// write end, and optionally one extra inheritable handle.
bool launchParent(HANDLE hostJob, const std::string& arguments,
                  HANDLE extraInheritable, OwnedParent& parent) {
  SECURITY_ATTRIBUTES inherit{sizeof(SECURITY_ATTRIBUTES), nullptr, TRUE};
  HANDLE outRead = nullptr;
  HANDLE outWrite = nullptr;
  HANDLE inRead = nullptr;
  HANDLE inWrite = nullptr;
  if (!CreatePipe(&outRead, &outWrite, &inherit, 0)) {
    return false;
  }
  if (!CreatePipe(&inRead, &inWrite, &inherit, 0)) {
    CloseHandle(outRead);
    CloseHandle(outWrite);
    return false;
  }
  SetHandleInformation(outRead, HANDLE_FLAG_INHERIT, 0);
  SetHandleInformation(inWrite, HANDLE_FLAG_INHERIT, 0);
  const DWORD count = hostJob != nullptr ? 2 : 1;
  SIZE_T size = 0;
  InitializeProcThreadAttributeList(nullptr, count, 0, &size);
  std::vector<char> storage(size);
  auto* attributes =
      reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(storage.data());
  std::vector<HANDLE> inherited = {inRead, outWrite};
  if (extraInheritable != nullptr) {
    inherited.push_back(extraInheritable);
  }
  HANDLE jobs[1] = {hostJob};
  bool ok = InitializeProcThreadAttributeList(attributes, count, 0, &size) !=
            FALSE;
  if (ok) {
    ok = UpdateProcThreadAttribute(attributes, 0,
                                   PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                                   inherited.data(),
                                   inherited.size() * sizeof(HANDLE), nullptr,
                                   nullptr) != FALSE;
    if (ok && hostJob != nullptr) {
      ok = UpdateProcThreadAttribute(attributes, 0,
                                     PROC_THREAD_ATTRIBUTE_JOB_LIST, jobs,
                                     sizeof(jobs), nullptr, nullptr) != FALSE;
    }
  }
  PROCESS_INFORMATION info{};
  if (ok) {
    STARTUPINFOEXA startup{};
    startup.StartupInfo.cb = sizeof(startup);
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    startup.StartupInfo.hStdInput = inRead;
    startup.StartupInfo.hStdOutput = outWrite;
    startup.StartupInfo.hStdError = outWrite;
    startup.lpAttributeList = attributes;
    std::string commandLine = "\"" + gSelfPath + "\" \"" + gHelperPath +
                              "\" --parent-role " + arguments;
    std::vector<char> buffer(commandLine.begin(), commandLine.end());
    buffer.push_back('\0');
    ok = CreateProcessA(nullptr, buffer.data(), nullptr, nullptr, TRUE,
                        EXTENDED_STARTUPINFO_PRESENT, nullptr, nullptr,
                        &startup.StartupInfo, &info) != FALSE;
    DeleteProcThreadAttributeList(attributes);
  }
  CloseHandle(inRead);
  CloseHandle(outWrite);
  if (!ok) {
    CloseHandle(outRead);
    CloseHandle(inWrite);
    return false;
  }
  parent.process = info.hProcess;
  parent.thread = info.hThread;
  parent.output = outRead;
  parent.input = inWrite;
  return true;
}

// Reads the next "[parent] " line within timeoutMs. A FAILED line from the
// parent is relayed as a failure of this case; other lines are skipped.
bool readParentLine(OwnedParent& parent, int timeoutMs, std::string& line) {
  const auto start = std::chrono::steady_clock::now();
  for (;;) {
    std::size_t newline = parent.buffer.find('\n');
    while (newline != std::string::npos) {
      std::string next = parent.buffer.substr(0, newline);
      parent.buffer.erase(0, newline + 1);
      if (!next.empty() && next.back() == '\r') {
        next.pop_back();
      }
      if (next.rfind(kFailPrefix, 0) == 0) {
        expect(false, "parent " + next.substr(std::strlen(kFailPrefix)));
      } else if (next.rfind("[parent] ", 0) == 0) {
        line = next.substr(9);
        return true;
      }
      newline = parent.buffer.find('\n');
    }
    DWORD available = 0;
    if (!PeekNamedPipe(parent.output, nullptr, 0, nullptr, &available,
                       nullptr)) {
      return false;  // EOF: the parent closed its output
    }
    if (available > 0) {
      char chunk[1024];
      DWORD read = 0;
      const DWORD want = available < sizeof(chunk) ? available : sizeof(chunk);
      if (!ReadFile(parent.output, chunk, want, &read, nullptr) || read == 0) {
        return false;
      }
      parent.buffer.append(chunk, read);
      continue;
    }
    if (elapsedMs(start) > timeoutMs) {
      return false;
    }
    Sleep(1);
  }
}

// Reads lines until one starts with `prefix`.
bool awaitParentLine(OwnedParent& parent, const std::string& prefix,
                     std::string& line) {
  const auto start = std::chrono::steady_clock::now();
  while (elapsedMs(start) < kParentLineTimeoutMs) {
    if (!readParentLine(parent, kParentLineTimeoutMs, line)) {
      return false;
    }
    if (line.rfind(prefix, 0) == 0) {
      return true;
    }
  }
  return false;
}

std::string fieldValue(const std::string& line, const std::string& key) {
  const std::string token = key + "=";
  std::size_t at = line.find(" " + token);
  if (at == std::string::npos) {
    if (line.rfind(token, 0) != 0) {
      return {};
    }
    at = 0;
  } else {
    at += 1;
  }
  const std::size_t begin = at + token.size();
  const std::size_t end = line.find(' ', begin);
  return line.substr(begin, end == std::string::npos ? std::string::npos
                                                     : end - begin);
}

// Requests the parent's termination and confirms it within the containment
// deadline the caller started immediately before this call.
bool terminateParentBy(OwnedParent& parent, Clock::time_point deadline) {
  TerminateProcess(parent.process, 9);
  return waitUntilDeadline(parent.process, deadline);
}

// Cleans every owned fixture below `hostJob` and confirms it: the whole
// harness job is terminated and must become empty.
bool cleanupHostJob(HANDLE hostJob) {
  TerminateJobObject(hostJob, 1);
  return waitJobEmpty(hostJob, kCleanupConfirmMs);
}

// ---------------------------------------------------------------------------
// W10: abrupt parent termination.
// ---------------------------------------------------------------------------
void caseParentTermination() {
  struct Scenario {
    CleanupLane lane;
    bool contained;
  };
  const Scenario scenarios[] = {
      {CleanupLane::Face, true},
      {CleanupLane::UpperBody, true},
      {CleanupLane::Face, false},  // negative control
  };
  for (const Scenario& scenario : scenarios) {
    const std::string label = std::string("lane=") + laneName(scenario.lane) +
                              " contained=" + yesNo(scenario.contained);
    HANDLE hostJob = createHostJob({});
    expect(hostJob != nullptr, "w10: the harness job is created (" + label + ")");
    if (hostJob == nullptr) {
      continue;
    }
    OwnedParent parent;
    const std::string arguments =
        std::string("hold-blocking --lane ") + laneName(scenario.lane) +
        " --containment " + (scenario.contained ? "job" : "none");
    const bool launched = launchParent(hostJob, arguments, nullptr, parent);
    expect(launched, "w10: the owned parent starts (" + label + ")");
    std::string line;
    const bool ready =
        launched && awaitParentLine(parent, "ready-helper", line);
    expect(ready, "w10: the parent reports its ready blocking helper (" +
                      label + ")");
    HANDLE helper = nullptr;
    if (ready) {
      const unsigned long pid =
          std::strtoul(fieldValue(line, "pid").c_str(), nullptr, 10);
      // The parent still owns the helper's handle, so this pid cannot have
      // been reused; membership in the harness job re-confirms identity.
      helper = OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION |
                               PROCESS_TERMINATE,
                           FALSE, pid);
      BOOL inHost = FALSE;
      expect(helper != nullptr && IsProcessInJob(helper, hostJob, &inHost) &&
                 inHost,
             "w10: the harness holds the actual helper process handle (" +
                 label + ")");
      expect(fieldValue(line, "verified") ==
                 (scenario.contained ? "yes" : "no"),
             "w10: the helper's Job membership matches the policy (" + label +
                 ")");
      expect(helper != nullptr && WaitForSingleObject(helper, 100) == WAIT_TIMEOUT,
             "w10: the helper is blocking before the parent is terminated (" +
                 label + ")");
    }
    if (helper != nullptr) {
      // One deadline from immediately before the termination request,
      // covering the parent's confirmation and the helper's exit.
      const auto requestedAt = Clock::now();
      const auto deadline = containmentDeadlineFromNow();
      const bool parentGone = terminateParentBy(parent, deadline);
      expect(parentGone, "w10: the parent's termination is confirmed within "
                         "the containment deadline (" + label + ")");
      const bool exited = parentGone && waitUntilDeadline(helper, deadline);
      const long long waitedMs = elapsedMs(requestedAt);
      if (scenario.contained) {
        expect(exited,
               "w10: a contained blocking helper exits within 2000 ms after "
               "the parent termination request (" + label + ")");
      } else {
        // The control must reach the deadline with the helper alive.
        expect(parentGone && !exited && Clock::now() >= deadline &&
                   WaitForSingleObject(helper, 0) == WAIT_TIMEOUT,
               "w10-control: an uncontained blocking helper survives parent "
               "termination beyond 2000 ms (" + label + ")");
      }
      report("w10 " + label + " parent-confirmed=" + yesNo(parentGone) +
             " helper-exited=" + yesNo(exited) + " ms-since-request=" +
             std::to_string(exited ? waitedMs : kContainmentDeadlineMs));
    }
    expect(cleanupHostJob(hostJob),
           "w10: every owned fixture is confirmed gone after cleanup (" +
               label + ")");
    if (helper != nullptr) {
      expect(WaitForSingleObject(helper, kCleanupConfirmMs) == WAIT_OBJECT_0,
             "w10: the helper handle confirms the fixture is gone (" + label +
                 ")");
      CloseHandle(helper);
    }
    closeParent(parent);
    CloseHandle(hostJob);
  }
}

// ---------------------------------------------------------------------------
// W11: startup interruption at component pause points (T-R2-01-1 portion).
// ---------------------------------------------------------------------------
void caseStartupInterruption() {
  struct PausePoint {
    const char* role;
    const char* label;
    int expectedHelpers;
  };
  const PausePoint points[] = {
      {"pause-after-setup", "after-job-setup-before-face-launch", 0},
      {"pause-in-ready-wait", "during-face-ready-wait", 1},
      {"hold-blocking --lane face --containment job",
       "after-face-ready-before-camera", 1},
      {"pause-in-pose-ready-wait", "during-upper-body-ready-wait", 2},
  };
  for (const PausePoint& point : points) {
    const std::string label = point.label;
    HANDLE hostJob = createHostJob({});
    expect(hostJob != nullptr, "w11: the harness job is created (" + label + ")");
    if (hostJob == nullptr) {
      continue;
    }
    OwnedParent parent;
    const bool launched = launchParent(hostJob, point.role, nullptr, parent);
    expect(launched, "w11: the owned parent starts (" + label + ")");
    std::string line;
    const bool paused = launched && awaitParentLine(parent, "paused", line);
    expect(paused, "w11: the parent reaches its pause point (" + label + ")");
    // Wait until the expected helpers exist in the harness job (a helper in
    // its ready wait is not reported by the blocked parent). Every snapshot
    // must be a successful observation with every member classified; the
    // live parent is the one expected member of another image.
    JobObservation members;
    bool observed = false;
    const auto start = std::chrono::steady_clock::now();
    while (paused) {
      closeMembers(members);
      members = openJobMembers(hostJob);
      if (!members.resolved()) {
        break;  // a failed mandatory observation is never retried into a pass
      }
      if (static_cast<int>(members.helpers.size()) >= point.expectedHelpers) {
        observed = true;
        break;
      }
      if (elapsedMs(start) > kParentLineTimeoutMs) {
        observed = true;  // observed, but short of the expected helpers
        break;
      }
      Sleep(5);
    }
    expect(!paused || (members.ok && observed),
           "w11: the pause-point membership observation succeeded (" + label +
               ")");
    expect(!paused || members.unresolved == 0,
           "w11: every harness-job member was identified at the pause point (" +
               label + ")");
    expect(observed && members.others == 1 &&
               static_cast<int>(members.helpers.size()) ==
                   point.expectedHelpers,
           "w11: the expected helpers exist at the pause point (" + label +
               ")");
    bool contained = false;
    DeadlineObservation after;
    bool parentGone = false;
    if (paused) {
      const auto deadline = containmentDeadlineFromNow();
      parentGone = terminateParentBy(parent, deadline);
      expect(parentGone, "w11: the parent's termination is confirmed within "
                         "the containment deadline (" + label + ")");
      bool allExited = parentGone;
      for (HANDLE helper : members.helpers) {
        if (!waitUntilDeadline(helper, deadline)) {
          allExited = false;
        }
      }
      // Mandatory job observation inside the same deadline: nothing live,
      // nothing unresolved, and every query succeeded.
      after = observeUntilDeadline(hostJob, deadline);
      // Containment at this point also needs the pause-point snapshot to
      // have been a resolved observation of the expected helpers.
      contained = members.resolved() && observed && allExited &&
                  containmentObserved(parentGone, after);
      expect(after.failedQueries == 0,
             "w11: every post-termination membership observation succeeded (" +
                 label + ")");
      expect(after.last.unresolved == 0,
             "w11: no harness-job member remained unresolved after "
             "termination (" + label + ")");
      expect(contained,
             "w11: no helper survives 2000 ms after the parent termination "
             "request at the pause point (" + label + ")");
    }
    // Cleanup of owned fixtures is separate and never changes the verdict.
    const bool cleaned = cleanupHostJob(hostJob);
    report("w11 pause-point=" + label + " helpers=" +
           std::to_string(members.helpers.size()) + " observation=" +
           (members.resolved() && after.failedQueries == 0 &&
                    after.last.unresolved == 0
                ? "ok"
                : "failed") +
           " contained=" + yesNo(contained) +
           " cleanup=" + (cleaned ? "ok" : "failed"));
    expect(cleaned,
           "w11: every owned fixture is confirmed gone after cleanup (" +
               label + ")");
    closeMembers(members);
    closeParent(parent);
    CloseHandle(hostJob);
  }
}

// ---------------------------------------------------------------------------
// W11: T-R2-01-8 empirical CreateProcess interruption campaign.
//
// The test-only phase observer (shared mapping: [0] marker, [1] attempt
// sequence) brackets each contained CreateProcessA call: marker 1 is stored
// immediately before the call (after the attempt sequence is incremented)
// and marker 2 immediately after it returns. A final marker of 1 means the
// pre-call marker of the final attempt was written and its post-call marker
// was not; it does not prove the parent's instruction pointer was inside
// CreateProcessA, nor identify a kernel stage. The attempt sequence read at
// targeting and after the kill tells whether both refer to the same launch
// attempt. Job association counts are aggregate and do not establish
// per-attempt ordering. Empirical evidence only: no atomicity claim (R2-R1).
// ---------------------------------------------------------------------------
int gIterations = 1000;

void caseCreateProcessCampaign() {
  SECURITY_ATTRIBUTES inherit{sizeof(SECURITY_ATTRIBUTES), nullptr, TRUE};
  HANDLE mapping = CreateFileMappingA(INVALID_HANDLE_VALUE, &inherit,
                                      PAGE_READWRITE, 0, 64, nullptr);
  expect(mapping != nullptr, "t-r2-01-8: the phase mapping is created");
  if (mapping == nullptr) {
    return;
  }
  auto* phase = static_cast<volatile long*>(
      MapViewOfFile(mapping, FILE_MAP_ALL_ACCESS, 0, 0, 64));
  expect(phase != nullptr, "t-r2-01-8: the phase mapping is mapped");
  if (phase == nullptr) {
    CloseHandle(mapping);
    return;
  }
  volatile long* const attempt = phase + 1;
  constexpr unsigned kSeed = 0x4c564bu;
  std::mt19937 random(kSeed);
  std::uniform_int_distribution<int> delay(0, 20);
  std::uniform_int_distribution<int> spin(0, 20000);
  int preCallSameAttempt = 0;
  int preCallChangedAttempt = 0;
  int postCallMarker = 0;
  int otherMarker = 0;
  int targetingTimeouts = 0;
  int associationCountIncreased = 0;
  int observedIterations = 0;
  int failedObservations = 0;  // iterations with a failed mandatory observation
  int failedQueries = 0;
  int parentUnconfirmed = 0;
  int survivors = 0;
  int unexpectedLive = 0;
  int unresolved = 0;
  int setupFailures = 0;
  int setupCleanupFailures = 0;
  CampaignVerdicts verdicts;  // one containment verdict per iteration
  const std::string role =
      "campaign --phase-mapping " +
      std::to_string(reinterpret_cast<std::uintptr_t>(mapping));
  for (int i = 0; i < gIterations; ++i) {
    HANDLE hostJob = createHostJob({});
    if (hostJob == nullptr) {
      ++setupFailures;
      break;
    }
    InterlockedExchange(phase, 0);
    InterlockedExchange(attempt, 0);
    OwnedParent parent;
    std::string line;
    if (!launchParent(hostJob, role, mapping, parent) ||
        !awaitParentLine(parent, "looping", line)) {
      ++setupFailures;
      if (!cleanupHostJob(hostJob)) {
        ++setupCleanupFailures;
      }
      closeParent(parent);
      CloseHandle(hostJob);
      break;
    }
    Sleep(static_cast<DWORD>(delay(random)));
    // Targeting: wait (bounded) for a pre-call marker and record the
    // attempt it belongs to (the sequence is unchanged around the marker
    // read), then spin a random short time before the kill.
    long targetAttempt = 0;
    const auto targetStart = std::chrono::steady_clock::now();
    while (elapsedMs(targetStart) < 1000) {
      const long before = InterlockedCompareExchange(attempt, 0, 0);
      const long marker = InterlockedCompareExchange(phase, 0, 0);
      const long after = InterlockedCompareExchange(attempt, 0, 0);
      if (marker == 1 && before == after) {
        targetAttempt = before;
        break;
      }
      YieldProcessor();
    }
    if (targetAttempt == 0) {
      ++targetingTimeouts;
    }
    const long long totalAtTarget = jobTotalProcesses(hostJob);
    const int spins = spin(random);
    for (int s = 0; s < spins; ++s) {
      YieldProcessor();
    }
    // One containment deadline from immediately before the termination
    // request: parent confirmation and helper observation both inside it.
    const auto deadline = containmentDeadlineFromNow();
    const bool parentGone = terminateParentBy(parent, deadline);
    if (!parentGone) {
      ++parentUnconfirmed;
    }
    // Markers are final once the parent's death is confirmed.
    const long finalMarker = InterlockedCompareExchange(phase, 0, 0);
    const long finalAttempt = InterlockedCompareExchange(attempt, 0, 0);
    if (finalMarker == 1) {
      if (targetAttempt != 0 && finalAttempt == targetAttempt) {
        ++preCallSameAttempt;
      } else {
        ++preCallChangedAttempt;
      }
    } else if (finalMarker == 2) {
      ++postCallMarker;
    } else {
      ++otherMarker;
    }
    const long long totalAfter = jobTotalProcesses(hostJob);
    if (totalAtTarget >= 0 && totalAfter > totalAtTarget) {
      ++associationCountIncreased;  // aggregate; not per-attempt ordering
    }
    // Mandatory observation of every process below the harness job.
    const DeadlineObservation observation =
        observeUntilDeadline(hostJob, deadline);
    failedQueries += observation.failedQueries;
    if (observation.failedQueries > 0 || !observation.last.ok ||
        observation.timelyObservations == 0) {
      ++failedObservations;
    } else {
      ++observedIterations;
    }
    const bool contained = containmentObserved(parentGone, observation);
    if (!contained) {
      survivors += observation.last.liveHelpers;
      unexpectedLive += observation.last.others;
      unresolved += observation.last.unresolved;
    }
    // Cleanup of owned fixtures: separate, never part of the verdict.
    verdicts.record(contained, cleanupHostJob(hostJob));
    closeParent(parent);
    CloseHandle(hostJob);
    if (verdicts.cleanupFailures > 0) {
      break;  // a fixture could not be accounted for: stop, never continue
    }
  }
  test_seam::setWindowsLaunchPhaseObserver(nullptr);
  UnmapViewOfFile(const_cast<long*>(phase));
  CloseHandle(mapping);
  const int completed = verdicts.completed;
  const int cleanupFailures = verdicts.cleanupFailures + setupCleanupFailures;
  expect(setupFailures == 0 && completed == gIterations,
         "t-r2-01-8: every requested iteration completed");
  expect(failedObservations == 0 && failedQueries == 0 &&
             observedIterations == completed,
         "t-r2-01-8: every post-termination membership observation succeeded");
  expect(parentUnconfirmed == 0,
         "t-r2-01-8: every parent termination was confirmed within the "
         "containment deadline");
  expect(unresolved == 0 && unexpectedLive == 0,
         "t-r2-01-8: no harness-job member remained unresolved or "
         "unaccounted for");
  expect(survivors == 0,
         "t-r2-01-8: no helper survived 2000 ms after a parent termination "
         "request");
  expect(campaignContainmentQualified(verdicts, gIterations),
         "t-r2-01-8: every completed iteration has a successful containment "
         "verdict");
  expect(cleanupFailures == 0,
         "t-r2-01-8: every created fixture was confirmed gone after cleanup");
  report("t-r2-01-8 requested=" + std::to_string(gIterations) +
         " completed=" + std::to_string(completed) + " seed=" +
         std::to_string(kSeed) + " kills-with-pre-call-marker-same-attempt=" +
         std::to_string(preCallSameAttempt) +
         " kills-with-pre-call-marker-changed-attempt=" +
         std::to_string(preCallChangedAttempt) +
         " kills-with-post-call-marker=" + std::to_string(postCallMarker) +
         " kills-with-other-marker=" + std::to_string(otherMarker) +
         " targeting-timeouts=" + std::to_string(targetingTimeouts) +
         " job-association-count-increased=" +
         std::to_string(associationCountIncreased) +
         " observed=" + std::to_string(observedIterations) +
         " failed-observations=" + std::to_string(failedObservations) +
         " failed-queries=" + std::to_string(failedQueries) +
         " parent-unconfirmed=" + std::to_string(parentUnconfirmed) +
         " containment-successes=" +
         std::to_string(verdicts.containmentSuccesses) +
         " containment-failures=" +
         std::to_string(verdicts.containmentFailures) +
         " survivors=" + std::to_string(survivors) + " unexpected-live=" +
         std::to_string(unexpectedLive) + " unresolved=" +
         std::to_string(unresolved) + " cleanup-failures=" +
         std::to_string(cleanupFailures) + " (empirical, not a proof)");
}

// Scripted deadline sources for DV01-DV11: each now() returns the next
// scripted time (the last one once exhausted), so exact boundaries are
// checked without scheduler timing, through the qualification functions.
std::vector<Clock::time_point> gScriptTimes;
std::size_t gScriptIndex = 0;
DWORD gScriptWaitResult = WAIT_OBJECT_0;
int gScriptWaitCalls = 0;
JobCount gScriptObservation;
int gScriptObserveCalls = 0;

DeadlineSources scriptedSources(std::vector<Clock::time_point> times,
                                DWORD waitResult = WAIT_OBJECT_0) {
  gScriptTimes = std::move(times);
  gScriptIndex = 0;
  gScriptWaitResult = waitResult;
  gScriptWaitCalls = 0;
  gScriptObserveCalls = 0;
  gScriptObservation = JobCount{};
  gScriptObservation.ok = true;  // a resolved, empty job
  DeadlineSources sources;
  sources.now = [] {
    const std::size_t at = gScriptIndex < gScriptTimes.size()
                               ? gScriptIndex++
                               : gScriptTimes.size() - 1;
    return gScriptTimes[at];
  };
  sources.wait = [](HANDLE, DWORD) {
    ++gScriptWaitCalls;
    return gScriptWaitResult;
  };
  sources.observe = [](HANDLE) {
    ++gScriptObserveCalls;
    return gScriptObservation;
  };
  sources.pause = [] {};
  return sources;
}

void checkDeadlineBoundaries() {
  using std::chrono::microseconds;
  using std::chrono::milliseconds;
  using std::chrono::nanoseconds;
  const Clock::time_point t0 = Clock::time_point{} + std::chrono::hours(1);
  const Clock::time_point d = t0 + milliseconds(kContainmentDeadlineMs);
  HANDLE none = nullptr;  // scripted sources never touch the handle

  // Waits.
  expect(waitUntilDeadline(none, d, scriptedSources({t0, d - milliseconds(1)})),
         "dv01: a wait started and signaled before the deadline is qualified");
  expect(waitUntilDeadline(none, d, scriptedSources({t0, d})),
         "dv02: a wait signaled exactly at the deadline is qualified");
  expect(!waitUntilDeadline(none, d, scriptedSources({t0, d + milliseconds(1)})),
         "dv03: a wait signaled after the deadline is rejected");
  expect(!waitUntilDeadline(none, d, scriptedSources({t0, d + microseconds(1)})),
         "dv03: a sub-millisecond late wait signal is rejected");
  expect(!waitUntilDeadline(none, d, scriptedSources({t0, d + nanoseconds(1)})),
         "dv03: a one-tick late wait signal is rejected");
  const bool atDeadline = waitUntilDeadline(none, d, scriptedSources({d}));
  expect(!atDeadline && gScriptWaitCalls == 0,
         "dv04: no wait starts at the deadline");
  const bool pastDeadline =
      waitUntilDeadline(none, d, scriptedSources({d + nanoseconds(1)}));
  expect(!pastDeadline && gScriptWaitCalls == 0,
         "dv04: no wait starts after the deadline");
  const bool timedOut =
      waitUntilDeadline(none, d, scriptedSources({t0, d}, WAIT_TIMEOUT));
  expect(!timedOut && gScriptWaitCalls == 1,
         "dv04: a timed-out wait does not restart at the deadline");
  for (DWORD bad : {static_cast<DWORD>(WAIT_FAILED),
                    static_cast<DWORD>(WAIT_ABANDONED),
                    static_cast<DWORD>(0x1234)}) {
    expect(!waitUntilDeadline(none, d,
                              scriptedSources({t0, d - milliseconds(1)}, bad)),
           "dv01: a failed, abandoned, or unexpected wait result is never "
           "success");
  }

  // Observations.
  DeadlineObservation dv05 = observeUntilDeadline(
      none, d, scriptedSources({t0, d - milliseconds(1)}));
  expect(dv05.contained && containmentObserved(true, dv05),
         "dv05: a resolved empty observation completed before the deadline "
         "is containment");
  DeadlineObservation dv06 =
      observeUntilDeadline(none, d, scriptedSources({t0, d}));
  expect(dv06.contained && containmentObserved(true, dv06),
         "dv06: a resolved empty observation completed exactly at the "
         "deadline is containment");
  DeadlineObservation dv07 = observeUntilDeadline(
      none, d, scriptedSources({t0, d + milliseconds(1)}));
  expect(!dv07.contained && dv07.lateObservation &&
             !containmentObserved(true, dv07),
         "dv07: a resolved empty observation completed after the deadline "
         "is rejected");
  DeadlineObservation dv07sub = observeUntilDeadline(
      none, d, scriptedSources({t0, d + microseconds(1)}));
  expect(!dv07sub.contained && !containmentObserved(true, dv07sub),
         "dv07: a sub-millisecond late observation is rejected");
  DeadlineObservation dv08 = observeUntilDeadline(none, d, scriptedSources({d}));
  expect(gScriptObserveCalls == 0 && dv08.timelyObservations == 0 &&
             !containmentObserved(true, dv08),
         "dv08: no observation starts at or after the deadline");
  // A late failed query is still counted.
  DeadlineSources lateFailure =
      scriptedSources({t0, d + milliseconds(1)});
  gScriptObservation.ok = false;
  DeadlineObservation lateFailed = observeUntilDeadline(none, d, lateFailure);
  expect(lateFailed.failedQueries == 1 && !containmentObserved(true, lateFailed),
         "dv07: a late failed query is counted and rejected");

  // DV09: the parent's confirmation consumes the whole deadline.
  DeadlineSources consumed = scriptedSources({t0, d, d});
  const bool parentAtDeadline = waitUntilDeadline(none, d, consumed);
  const DeadlineObservation afterParent =
      observeUntilDeadline(none, d, consumed);
  expect(parentAtDeadline && gScriptObserveCalls == 0 &&
             afterParent.timelyObservations == 0 &&
             !containmentObserved(parentAtDeadline, afterParent),
         "dv09: no qualified observation follows a parent confirmation "
         "that consumed the deadline");

  // DV10/DV11: direct verdict accounting with zero survivor, unexpected,
  // and unresolved counts, and with successful cleanup.
  CampaignVerdicts failed;
  const bool lateVerdict = containmentObserved(true, dv07);
  expect(dv07.last.liveHelpers == 0 && dv07.last.others == 0 &&
             dv07.last.unresolved == 0,
         "dv10: the late observation has zero survivor and unresolved counts");
  failed.record(lateVerdict, true);
  expect(failed.containmentFailures == 1 &&
             !campaignContainmentQualified(failed, 1),
         "dv10: a failed verdict with zero survivor and unresolved counts "
         "fails the campaign");
  expect(failed.cleanupFailures == 0 &&
             !campaignContainmentQualified(failed, failed.completed),
         "dv11: successful cleanup after a failed deadline verdict leaves "
         "the qualification failed");
  CampaignVerdicts passed;
  passed.record(containmentObserved(true, dv06), true);
  expect(campaignContainmentQualified(passed, 1),
         "dv10: one successful verdict per iteration qualifies");
  expect(!campaignContainmentQualified(passed, 2),
         "dv10: a missing verdict never qualifies");
}

// ---------------------------------------------------------------------------
// F01: deterministic observation-to-verdict and deadline-boundary checks.
// ---------------------------------------------------------------------------
void caseObservationVerdict() {
  DeadlineObservation clean;
  clean.last.ok = true;
  clean.timelyObservations = 1;
  clean.contained = true;
  expect(containmentObserved(true, clean),
         "ov: a successful empty observation is containment");
  expect(!containmentObserved(false, clean),
         "ov: an unconfirmed parent termination is never containment");
  DeadlineObservation failedQuery;  // ok=false, empty collections
  expect(!failedQuery.last.empty() && !containmentObserved(true, failedQuery),
         "ov: a failed membership query is never an empty job");
  DeadlineObservation recovered = clean;
  recovered.failedQueries = 1;
  recovered.contained = false;
  expect(!containmentObserved(true, recovered),
         "ov: a failed query earlier in the deadline is never containment");
  DeadlineObservation unresolvedMember = clean;
  unresolvedMember.last.unresolved = 1;
  unresolvedMember.contained = false;
  expect(!containmentObserved(true, unresolvedMember),
         "ov: an unresolved member is never containment");
  DeadlineObservation unexpectedMember = clean;
  unexpectedMember.last.others = 1;
  unexpectedMember.contained = false;
  expect(!containmentObserved(true, unexpectedMember),
         "ov: an unexpected live member is never containment");

  // The real observation path under an injected query failure.
  HANDLE job = CreateJobObjectW(nullptr, nullptr);
  expect(job != nullptr, "ov: the probe job is created");
  if (job != nullptr) {
    const JobCount real = countJobMembers(job);
    expect(real.empty(), "ov: an empty job is observed as empty");
    gObservationFault = ObservationFault::QueryFailure;
    const JobCount injected = countJobMembers(job);
    const DeadlineObservation polled = observeUntilDeadline(
        job, Clock::now() + std::chrono::milliseconds(30));
    gObservationFault = ObservationFault::None;
    expect(!injected.ok && !injected.empty(),
           "ov: an injected query failure is not observed as empty");
    expect(polled.failedQueries > 0 && !containmentObserved(true, polled),
           "ov: an injected query failure fails the deadline observation");
    CloseHandle(job);
  }

  // Deadline boundaries.
  HANDLE signaled = CreateEventW(nullptr, TRUE, TRUE, nullptr);
  HANDLE unsignaled = CreateEventW(nullptr, TRUE, FALSE, nullptr);
  expect(signaled != nullptr && unsignaled != nullptr,
         "ov: the boundary events are created");
  if (signaled != nullptr && unsignaled != nullptr) {
    expect(!waitUntilDeadline(signaled, Clock::now()),
           "ov: a signal is not counted once the deadline has been reached");
    expect(waitUntilDeadline(signaled,
                             Clock::now() + std::chrono::milliseconds(50)),
           "ov: a signal before the deadline is counted");
    const auto deadline = Clock::now() + std::chrono::milliseconds(30);
    expect(!waitUntilDeadline(unsignaled, deadline) && Clock::now() >= deadline,
           "ov: an absent signal is reported only once the deadline is "
           "reached");
  }
  if (signaled != nullptr) CloseHandle(signaled);
  if (unsignaled != nullptr) CloseHandle(unsignaled);
  checkDeadlineBoundaries();
  report(std::string("observation-verdict checks=") +
         (gFailures.load() == 0 ? "ok" : "failed") +
         " deadline-vectors=dv01-dv11");
}

// ---------------------------------------------------------------------------
// W12: host-job compatibility.
// ---------------------------------------------------------------------------
void caseHostJob() {
  struct HostCase {
    const char* label;
    HostJobOptions options;
    bool expectStart;  // only for configurations with a documented outcome
    bool outcomeDocumented;
  };
  const HostCase cases[] = {
      {"nested-basic", {}, true, true},
      {"active-process-limit", {JOB_OBJECT_LIMIT_ACTIVE_PROCESS, true, 0},
       false, true},
      {"ui-restricted", {0, false, JOB_OBJECT_UILIMIT_EXITWINDOWS}, false,
       false},
      {"silent-breakaway", {JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK, false, 0},
       false, false},
  };
  for (const HostCase& host : cases) {
    const std::string label = host.label;
    HANDLE hostJob = createHostJob(host.options);
    expect(hostJob != nullptr, "w12: the harness job is created (" + label + ")");
    if (hostJob == nullptr) {
      continue;
    }
    OwnedParent parent;
    const bool launched = launchParent(hostJob, "contained-once", nullptr, parent);
    expect(launched, "w12: the owned parent starts (" + label + ")");
    std::string line;
    const bool prepared = launched && awaitParentLine(parent, "prepared", line);
    expect(prepared, "w12: the parent prepared its holder (" + label + ")");
    const bool restricted =
        prepared && applyHostRestrictions(hostJob, host.options);
    expect(restricted, "w12: the host restriction is applied (" + label + ")");
    DWORD goWritten = 0;
    const bool released =
        restricted && WriteFile(parent.input, "go\n", 3, &goWritten, nullptr);
    const bool reported = released && awaitParentLine(parent, "launch", line);
    expect(reported, "w12: the parent reports its launch outcome (" + label +
                         ")");
    const bool started = fieldValue(line, "result") == "ok";
    const bool verified = fieldValue(line, "verified") == "yes";
    const std::string child = fieldValue(line, "child");
    // The invariant for every host configuration: a launch never succeeds
    // without verified membership, and a failed launch never leaves a child.
    expect(!started || verified,
           "w12: a contained launch never succeeds unverified (" + label + ")");
    expect(started || child == "none" || child == "released",
           "w12: a failed contained launch leaves no owned child (" + label +
               ")");
    if (host.outcomeDocumented) {
      expect(started == host.expectStart,
             "w12: the documented host-job outcome holds (" + label + ")");
    }
    int helpersInHost = 0;
    if (started) {
      const JobCount count = countJobMembers(hostJob);
      expect(count.ok && count.unresolved == 0,
             "w12: the host-job membership observation succeeded (" + label +
                 ")");
      helpersInHost = count.liveHelpers;
    }
    if (reported) {
      DWORD written = 0;
      WriteFile(parent.input, "continue\n", 9, &written, nullptr);
      std::string done;
      expect(awaitParentLine(parent, "done", done),
             "w12: the parent completes its cleanup (" + label + ")");
      expect(WaitForSingleObject(parent.process, kParentExitTimeoutMs) ==
                 WAIT_OBJECT_0,
             "w12: the parent exits (" + label + ")");
    }
    report("w12 host=" + label + " started=" + yesNo(started) + " verified=" +
           yesNo(verified) + " failure=" +
           (started ? std::string("none") : fieldValue(line, "stage")) +
           " child=" + (child.empty() ? std::string("unknown") : child) +
           " helper-in-host-job=" + yesNo(helpersInHost > 0));
    expect(cleanupHostJob(hostJob),
           "w12: every owned fixture is confirmed gone after cleanup (" +
               label + ")");
    closeParent(parent);
    CloseHandle(hostJob);
  }
  report("w12 host=terminating-host-job result=not-run "
         "(no deterministic arrangement without racing job termination)");
}

// ---------------------------------------------------------------------------
// Parent roles (run inside an owned harness job; killed by the harness).
// ---------------------------------------------------------------------------
void parentLine(const std::string& line) {
  std::lock_guard<std::mutex> lock(gOutputMutex);
  std::cout << "[parent] " << line << std::endl;
}

[[noreturn]] void blockUntilKilled() {
  // Bounded: the harness terminates this process long before the bound; a
  // leaked parent still ends, and the harness job kills it on close.
  for (int i = 0; i < 600; ++i) {
    Sleep(100);
  }
  std::exit(3);
}

// Reads one line (bounded length) from this parent's stdin pipe.
void readStdinLine() {
  const HANDLE input = GetStdHandle(STD_INPUT_HANDLE);
  for (int i = 0; i < 64; ++i) {
    char c = 0;
    DWORD read = 0;
    if (!ReadFile(input, &c, 1, &read, nullptr) || read == 0 || c == '\n') {
      return;
    }
  }
}

std::string argumentAfter(int argc, char** argv, const std::string& flag) {
  for (int i = 0; i + 1 < argc; ++i) {
    if (flag == argv[i]) {
      return argv[i + 1];
    }
  }
  return {};
}

int runParentRole(int argc, char** argv) {
  const std::string role = argv[3];
  if (role == "hold-blocking") {
    const CleanupLane lane = argumentAfter(argc, argv, "--lane") == "upper-body"
        ? CleanupLane::UpperBody
        : CleanupLane::Face;
    const bool contained = argumentAfter(argc, argv, "--containment") == "job";
    if (contained) {
      expect(prepareReady(), "parent: the holder is prepared");
    }
    static HelperProcessSession* session = new HelperProcessSession(
        helperConfig(lane, false, contained, {"--session-native-block"}));
    const bool started = session->start();
    expect(started, "parent: the blocking helper starts");
    parentLine("ready-helper pid=" +
               std::to_string(session->testOnlyWindowsChildProcessId()) +
               " verified=" + yesNo(session->testOnlyChildInWindowsJob()));
    parentLine("paused point=after-ready");
    blockUntilKilled();
  }
  if (role == "pause-after-setup") {
    expect(prepareReady(), "parent: the holder is prepared");
    parentLine("paused point=after-job-setup");
    blockUntilKilled();
  }
  if (role == "pause-in-ready-wait" || role == "pause-in-pose-ready-wait") {
    expect(prepareReady(), "parent: the holder is prepared");
    HelperProcessSession* face = nullptr;
    if (role == "pause-in-pose-ready-wait") {
      face = new HelperProcessSession(helperConfig(
          CleanupLane::Face, false, true, {"--session-native-block"}));
      expect(face->start(), "parent: the contained face helper is ready");
    }
    HelperSessionConfig config = helperConfig(
        role == "pause-in-ready-wait" ? CleanupLane::Face
                                      : CleanupLane::UpperBody,
        false, true, {"--session-native-block-before-ready"});
    config.readyTimeoutMs = 60000;
    auto* waiting = new HelperProcessSession(config);
    parentLine("paused point=ready-wait");
    (void)waiting->start();  // blocks in the ready wait until killed
    blockUntilKilled();
  }
  if (role == "campaign") {
    const std::string mappingText = argumentAfter(argc, argv, "--phase-mapping");
    const HANDLE mapping = reinterpret_cast<HANDLE>(
        static_cast<std::uintptr_t>(std::strtoull(mappingText.c_str(), nullptr, 10)));
    auto* phase = static_cast<volatile long*>(
        MapViewOfFile(mapping, FILE_MAP_ALL_ACCESS, 0, 0, 64));
    expect(phase != nullptr, "parent: the phase mapping is mapped");
    expect(prepareReady(), "parent: the holder is prepared");
    test_seam::setWindowsLaunchPhaseObserver(phase);
    HelperSessionConfig config = helperConfig(
        CleanupLane::Face, false, true, {"--session-native-block-before-ready"});
    config.readyTimeoutMs = 1;
    config.stopTimeoutMs = 1;
    parentLine("looping");
    const auto start = std::chrono::steady_clock::now();
    while (elapsedMs(start) < 30000) {
      HelperProcessSession session(config);
      (void)session.start();
    }  // each session resolves its child before the next launch
    std::exit(4);
  }
  if (role == "contained-once") {
    const bool prepared = prepareReady();
    parentLine(std::string("prepared ready=") + yesNo(prepared));
    readStdinLine();  // the harness applies the host restriction first
    const JobCounters before = counters();
    auto* session = new HelperProcessSession(
        helperConfig(CleanupLane::Face, true, true));
    const bool started = prepared && session->start();
    const JobCounters after = counters();
    std::string stage = "none";
    if (!prepared) {
      stage = "preparation";
    } else if (!started) {
      if (after.attributeListFailures != before.attributeListFailures) {
        stage = "attribute-list";
      } else if (after.createProcessFailures != before.createProcessFailures) {
        stage = "create-process";
      } else if (after.membershipQueryFailures !=
                     before.membershipQueryFailures ||
                 after.membershipNotInJob != before.membershipNotInJob) {
        stage = "verification";
      } else {
        stage = "ready";
      }
    }
    std::string child = "none";
    if (!started) {
      const HelperChildCleanupDisposition disposition =
          session->resolveChildCleanup();
      child = disposition == HelperChildCleanupDisposition::NotApplicable
          ? "none"
          : disposition == HelperChildCleanupDisposition::ConfirmedRelease
                ? "released"
                : "unresolved";
    } else {
      child = "running";
    }
    const bool verified = started && session->testOnlyChildInWindowsJob();
    const bool exchanged = started && exchangeOnce(*session, true, 1);
    parentLine("launch result=" + std::string(started ? "ok" : "failed") +
               " verified=" + yesNo(verified) + " stage=" + stage +
               " child=" + child + " exchanged=" + yesNo(exchanged));
    readStdinLine();
    const HelperChildCleanupDisposition disposition =
        session->resolveChildCleanup();
    delete session;
    parentLine(std::string("done disposition=") +
               lvk::tracker::helperChildCleanupDispositionLabel(disposition));
    return 0;
  }
  std::cerr << "[helper-windows-job-smoke] unknown parent role\n";
  return 2;
}

struct CaseEntry {
  const char* name;
  void (*run)();
};

const CaseEntry kCases[] = {
    {"default-policy", caseDefaultPolicy},
    {"job-holder", caseJobHolder},
    {"setup-concurrent", caseSetupConcurrent},
    {"setup-create-failure", caseSetupCreateFailure},
    {"setup-limit-failure", caseSetupLimitFailure},
    {"setup-unavailable", caseSetupUnavailable},
    {"attribute-list", caseAttributeList},
    {"assignment", caseAssignment},
    {"verification-failure", caseVerificationFailure},
    {"durable-fallback", caseDurableFallback},
    {"concurrent-isolation", caseConcurrentIsolation},
    {"concurrent-failure-isolation", caseConcurrentFailureIsolation},
    {"parent-termination", caseParentTermination},
    {"startup-interruption", caseStartupInterruption},
    {"createprocess-campaign", caseCreateProcessCampaign},
    {"host-job", caseHostJob},
    {"observation-verdict", caseObservationVerdict},
};

}  // namespace

int main(int argc, char** argv) {
  if (argc >= 4 && std::string(argv[2]) == "--parent-role") {
    gHelperPath = argv[1];
    return runParentRole(argc, argv);
  }
  if (argc < 4 || argc % 2 != 0 || std::string(argv[2]) != "--case") {
    std::cerr << "[helper-windows-job-smoke] usage: "
                 "lvk-helper-windows-job-smoke <synthetic-helper> --case <name> "
                 "[--iterations N] [--observation-fault query-failure|"
                 "unresolved-member]\n";
    return 2;
  }
  gHelperPath = argv[1];
  char self[MAX_PATH * 2] = {};
  const DWORD selfLength =
      GetModuleFileNameA(nullptr, self, static_cast<DWORD>(sizeof(self)));
  if (selfLength == 0 || selfLength >= sizeof(self)) {
    std::cerr << "[helper-windows-job-smoke] cannot resolve its own path\n";
    return 2;
  }
  gSelfPath = self;
  for (int i = 4; i + 1 < argc; i += 2) {
    const std::string option = argv[i];
    const std::string value = argv[i + 1];
    if (option == "--iterations") {
      gIterations = std::atoi(value.c_str());
      if (gIterations < 1 || gIterations > 100000) {
        std::cerr << "[helper-windows-job-smoke] invalid iteration count\n";
        return 2;
      }
    } else if (option == "--observation-fault" && value == "query-failure") {
      // Test-only negative control: every membership query fails.
      gObservationFault = ObservationFault::QueryFailure;
    } else if (option == "--observation-fault" &&
               value == "unresolved-member") {
      // Test-only negative control: every listed member is uninspectable.
      gObservationFault = ObservationFault::UnresolvedMember;
    } else {
      std::cerr << "[helper-windows-job-smoke] unknown option\n";
      return 2;
    }
  }
  const std::string name = argv[3];
  const CaseEntry* selected = nullptr;
  for (const CaseEntry& entry : kCases) {
    if (name == entry.name) {
      selected = &entry;
    }
  }
  if (selected == nullptr) {
    std::cout << "[windows-job] case=" << name << " result=unsupported\n";
    return 2;
  }
  // Deterministic registry: entries resolve only through explicit pump().
  registry().disableAutoWorkerForTest();
  selected->run();
  expect(pumpUntilEmpty(5000) == 0, "teardown: the cleanup registry is empty");
  expect(test_seam::durableChildProcessHandleCountForTest() == 0,
         "teardown: no durable child handle remains");
  const bool ok = gFailures.load() == 0;
  report("case=" + name + " result=" + (ok ? "ok" : "failed"));
  return ok ? 0 : 1;
}
