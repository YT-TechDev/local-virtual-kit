// v0.16.0 Phase E / E0b (Phase C R5/R6, OD-11/OD-13): POSIX launch hardening
// and Linux child-contract qualification smoke.
//
//   lvk-helper-posix-launch-smoke <synthetic-helper> --case <name>
//
// Runs exactly one case in a fresh process, driven under a finite watchdog by
// tools/check-native-posix-launch.mjs. Every child is an owned
// lvk-synthetic-helper fixture launched through the real
// HelperProcessSession; no arbitrary host process is touched, no host
// security setting is changed, and nothing requires privilege. Test-only
// seams (LVK_HELPER_LIFECYCLE_TEST_SEAM) are compiled into this target only.
//
// Output is fixed tokens and counts only: "[posix-launch] ..." lines on
// stdout and "[helper-posix-launch-smoke] FAILED: ..." lines on stderr. No
// pid, descriptor number, path, errno, or raw helper output is printed.
//
// Cases (see docs/TRACKING_SPEC.md §15):
//   plan                        T-F03-3 plan unit, A01
//   concurrent-fd-inheritance   T-F03-1, A02, A10
//   concurrent-exit-isolation   T-F03-2
//   allocator-contention        T-F03-3 stress (probabilistic evidence)
//   concurrent-failure-isolation T-F03-5, A09, A13
//   launch-serialization        A07, A08
//   descriptor-failure          A03
//   low-descriptors             A04, A05, A03 (relocation)
//   containment-setup-failure   T-R2-03-1, A12
//   containment-parent-mismatch T-R2-03-2, A12
//   containment-thread-lifetime T-R2-03-3, A11
//   containment-credentials     T-R2-03-4
//   containment-parent-exit     T-R2-03-5
//   termination-outcomes        T-R2-03-7
//   containment-policy          A11, A16 (also on Windows)

#include "helper_cleanup_lane.h"
#include "helper_message.h"
#include "helper_process_cleanup_registry.h"
#include "helper_process_session.h"
#include "mediapipe_helper_route_config.h"

#include <atomic>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <iostream>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <thread>
#include <vector>

#ifndef _WIN32
#include <cerrno>
#include <csignal>
#include <dirent.h>
#include <fcntl.h>
#include <poll.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

#include "helper_pid_claim_state.h"
#if defined(__linux__)
#include <sys/prctl.h>
#include <sys/xattr.h>
#endif
#endif

namespace {

using lvk::tracker::CleanupLane;
using lvk::tracker::FramePixelView;
using lvk::tracker::HelperChildCleanupDisposition;
using lvk::tracker::HelperDiagnosticCategory;
using lvk::tracker::HelperInvocationMode;
using lvk::tracker::HelperLaunchContainment;
using lvk::tracker::HelperProcessCleanupRegistry;
using lvk::tracker::HelperProcessSession;
using lvk::tracker::HelperSessionConfig;
using lvk::tracker::HelperSessionState;
namespace test_seam = lvk::tracker::test_seam;
using Counters = test_seam::PosixLaunchCounters;

constexpr const char* kFailPrefix = "[helper-posix-launch-smoke] FAILED: ";

std::string gHelperPath;
std::atomic<int> gFailures{0};
std::mutex gOutputMutex;
// While the standard descriptors are closed (low-descriptors), failures are
// buffered and printed after the descriptors are restored.
bool gDeferOutput = false;
std::vector<std::string> gDeferred;

void expect(bool condition, const std::string& what) {
  if (condition) {
    return;
  }
  gFailures.fetch_add(1);
  std::lock_guard<std::mutex> lock(gOutputMutex);
  if (gDeferOutput) {
    gDeferred.push_back(what);
    return;
  }
  std::cerr << kFailPrefix << what << "\n";
}

void report(const std::string& line) {
  std::lock_guard<std::mutex> lock(gOutputMutex);
  std::cout << "[posix-launch] " << line << std::endl;
}

const char* yesNo(bool value) { return value ? "yes" : "no"; }

HelperProcessCleanupRegistry& registry() {
  return HelperProcessCleanupRegistry::instance();
}

std::size_t pendingCount() { return registry().pendingCount(); }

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

Counters counters() { return test_seam::posixLaunchCountersForTest(); }

HelperSessionConfig helperConfig(
    CleanupLane lane, bool frame, std::vector<std::string> extraArgs = {}) {
  HelperSessionConfig config;
  config.executablePath = gHelperPath;
  config.enableFrameTransport = frame;
  config.transportLane = lane;
  config.extraArgs = std::move(extraArgs);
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

// One healthy session lifecycle: start, one exchange, graceful stop.
struct LifecycleResult {
  bool started = false;
  bool exchanged = false;
  bool stoppedCleanly = false;
};

LifecycleResult runLifecycle(const HelperSessionConfig& config, long long ts) {
  LifecycleResult result;
  HelperProcessSession session(config);
  result.started = session.start();
  if (result.started) {
    result.exchanged = exchangeOnce(session, config.enableFrameTransport, ts);
  }
  session.stop();
  result.stoppedCleanly =
      result.started &&
      session.shutdownDiagnostic() == HelperDiagnosticCategory::None;
  return result;
}

#ifndef _WIN32
// ---------------------------------------------------------------------------
// POSIX helpers.
// ---------------------------------------------------------------------------

std::vector<int> listOpenDescriptors() {
  std::vector<int> descriptors;
  if (DIR* directory = opendir("/proc/self/fd")) {
    const int own = dirfd(directory);
    while (const dirent* entry = readdir(directory)) {
      char* end = nullptr;
      const long value = std::strtol(entry->d_name, &end, 10);
      if (end != entry->d_name && *end == '\0' && value != own) {
        descriptors.push_back(static_cast<int>(value));
      }
    }
    closedir(directory);
    return descriptors;
  }
  for (int fd = 0; fd < 1024; ++fd) {
    if (fcntl(fd, F_GETFD) != -1) {
      descriptors.push_back(fd);
    }
  }
  return descriptors;
}

int countOpenDescriptors() {
  return static_cast<int>(listOpenDescriptors().size());
}

// The harness's own baseline: every descriptor >= 3 it inherited is made
// close-on-exec, so a helper's inherited-descriptor count reflects only the
// launch under test.
void markInheritedDescriptorsCloseOnExec() {
  for (const int fd : listOpenDescriptors()) {
    if (fd < 3) {
      continue;
    }
    const int flags = fcntl(fd, F_GETFD);
    if (flags >= 0 && (flags & FD_CLOEXEC) == 0) {
      fcntl(fd, F_SETFD, flags | FD_CLOEXEC);
    }
  }
}

std::size_t pidClaimCount() {
  namespace claims = lvk::tracker::pid_claim_state;
  std::lock_guard<std::mutex> lock(claims::ownedPidMutex());
  return claims::ownedPidSet().size();
}

enum class ChildState { Running, KilledBySigkill, ExitedOther, Unknown };

const char* childStateLabel(ChildState state) {
  switch (state) {
    case ChildState::Running:
      return "running";
    case ChildState::KilledBySigkill:
      return "killed-sigkill";
    case ChildState::ExitedOther:
      return "exited-other";
    case ChildState::Unknown:
      return "unknown";
  }
  return "unknown";
}

// Observes a direct child without reaping it (WNOWAIT keeps it waitable for
// its real owner). Running means it had not exited within waitMs.
ChildState observeChild(long long pidValue, int waitMs) {
  if (pidValue <= 0) {
    return ChildState::Unknown;
  }
  const auto deadline =
      std::chrono::steady_clock::now() + std::chrono::milliseconds(waitMs);
  while (true) {
    siginfo_t info{};
    const int result = waitid(P_PID, static_cast<id_t>(pidValue), &info,
                              WEXITED | WNOHANG | WNOWAIT);
    if (result == 0 && info.si_pid == static_cast<pid_t>(pidValue)) {
      const bool killed =
          (info.si_code == CLD_KILLED || info.si_code == CLD_DUMPED) &&
          info.si_status == SIGKILL;
      return killed ? ChildState::KilledBySigkill : ChildState::ExitedOther;
    }
    if (result != 0 && errno != EINTR) {
      return ChildState::Unknown;
    }
    if (std::chrono::steady_clock::now() >= deadline) {
      return ChildState::Running;
    }
    std::this_thread::sleep_for(std::chrono::milliseconds(5));
  }
}

// ---------------------------------------------------------------------------
// plan: T-F03-3 plan unit and A01 exact argv compatibility.
// ---------------------------------------------------------------------------
void casePlan() {
  struct PlanCase {
    std::string label;
    HelperSessionConfig config;
    std::vector<std::string> expected;
  };
  std::vector<PlanCase> cases;
  const std::string exe = gHelperPath;

  {
    HelperSessionConfig c = helperConfig(CleanupLane::Face, false);
    cases.push_back({"synthetic", c, {exe, "--session"}});
  }
  {
    HelperSessionConfig c = helperConfig(CleanupLane::Face, true);
    cases.push_back(
        {"synthetic-frame", c, {exe, "--session", "--session-frame-mode"}});
  }
  {
    HelperSessionConfig c = helperConfig(
        CleanupLane::UpperBody, true, {"--session-ignore-stop", "two words"});
    cases.push_back({"synthetic-frame-extra",
                     c,
                     {exe, "--session", "--session-frame-mode",
                      "--session-ignore-stop", "two words"}});
  }
  for (const bool frame : {false, true}) {
    HelperSessionConfig c = helperConfig(CleanupLane::Face, frame);
    c.invocationMode = HelperInvocationMode::ExactArguments;
    c.exactArguments = {"-B", "script path.py", "--flag", ""};
    cases.push_back({frame ? "exact-frame" : "exact",
                     c,
                     {exe, "-B", "script path.py", "--flag", ""}});
  }
  {
    HelperSessionConfig c = helperConfig(CleanupLane::Face, false);
    c.invocationMode = HelperInvocationMode::ExactArguments;
    cases.push_back({"exact-empty", c, {exe}});
  }

  lvk::tracker::MediaPipeHelperRouteConfigInput input;
  input.pythonInterpreterPath = "/lvk python/bin/python3";
  input.helperScriptPath = "/lvk helpers/face_landmarker_helper_session.py";
  input.modelAssetPath = "/lvk models/face landmarker.task";
  input.nativeFnvLibraryPath =
      std::string("/lvk native/") +
      lvk::tracker::kMediaPipeHelperNativeFnvLibraryFileName;
  const std::vector<std::string> routeArguments = {
      input.pythonInterpreterPath, "-B", input.helperScriptPath,
      "--model-asset-path", input.modelAssetPath,
      "--native-fnv-library-path", input.nativeFnvLibraryPath};
  const std::optional<HelperSessionConfig> face =
      lvk::tracker::createMediaPipeHelperRouteConfig(input);
  expect(face.has_value(), "plan: the Face route factory accepts its fixture");
  if (face) {
    cases.push_back({"face-route", *face, routeArguments});
  }
  // The dormant Pose route factory stays callable only by its AL-0 owners
  // (tools/check-native-pose-envelope.mjs); its ExactArguments + frame
  // transport shape is covered by the "exact-frame" plan above.

  int exact = 0;
  for (const PlanCase& planCase : cases) {
    const auto probe = test_seam::inspectPosixLaunchPlanForTest(planCase.config);
    const bool ok = probe.built && probe.argv == planCase.expected &&
                    probe.terminated && probe.executableIsArgvZero &&
                    !probe.parentDeathSignal;
    expect(probe.built, "plan " + planCase.label + ": the plan is built");
    expect(probe.argv == planCase.expected,
           "plan " + planCase.label + ": exact argv contents and order");
    expect(probe.terminated,
           "plan " + planCase.label + ": argv[argc] is the null terminator");
    expect(probe.executableIsArgvZero,
           "plan " + planCase.label + ": argv[0] is the configured executable");
    expect(!probe.parentDeathSignal,
           "plan " + planCase.label + ": no containment by default");
    exact += ok ? 1 : 0;

    HelperSessionConfig contained = planCase.config;
    contained.launchContainment = HelperLaunchContainment::LinuxParentDeathSignal;
    const auto containedProbe =
        test_seam::inspectPosixLaunchPlanForTest(contained);
    expect(containedProbe.parentDeathSignal &&
               containedProbe.argv == planCase.expected &&
               containedProbe.terminated,
           "plan " + planCase.label +
               ": containment sets only the plan flag, argv unchanged");
  }

  HelperSessionConfig mixed = helperConfig(CleanupLane::Face, false, {"--x"});
  mixed.invocationMode = HelperInvocationMode::ExactArguments;
  expect(!test_seam::inspectPosixLaunchPlanForTest(mixed).built,
         "plan: a mixed-mode configuration builds no plan");

  report("t-f03-3-plan cases=" + std::to_string(cases.size()) +
         " exact=" + std::to_string(exact));
}

// ---------------------------------------------------------------------------
// concurrent-fd-inheritance: T-F03-1 (200 iterations), A02, A10.
// ---------------------------------------------------------------------------
constexpr int kInheritanceIterations = 200;

void caseConcurrentFdInheritance() {
  const Counters before = counters();

  // Controls: the fixture's count matches a sequential launch, and a
  // deliberately inheritable descriptor is detected as a mismatch.
  const auto frameControl = runLifecycle(
      helperConfig(CleanupLane::Face, true, {"--session-expect-open-fds", "1"}),
      1);
  const auto plainControl = runLifecycle(
      helperConfig(CleanupLane::Face, false,
                   {"--session-expect-open-fds", "0"}),
      1);
  expect(frameControl.started && frameControl.exchanged,
         "t-f03-1 control: a frame-transport helper inherits exactly the frame fd");
  expect(plainControl.started && plainControl.exchanged,
         "t-f03-1 control: a helper without frame transport inherits no fd >= 3");
  int leak[2] = {-1, -1};
  bool leakDetected = false;
  if (pipe(leak) == 0) {  // intentionally inheritable (no close-on-exec)
    HelperProcessSession leaky(helperConfig(
        CleanupLane::Face, false, {"--session-expect-open-fds", "0"}));
    leakDetected = !leaky.start();
    leaky.stop();
    close(leak[0]);
    close(leak[1]);
  }
  expect(leakDetected,
         "t-f03-1 control: an inheritable descriptor is detected by the fixture");

  int started = 0;
  int exchanged = 0;
  int stoppedCleanly = 0;
  for (int iteration = 0; iteration < kInheritanceIterations; ++iteration) {
    LifecycleResult face;
    LifecycleResult upper;
    runTogether(
        [&]() {
          face = runLifecycle(
              helperConfig(CleanupLane::Face, true,
                           {"--session-expect-open-fds", "1"}),
              iteration + 1);
        },
        [&]() {
          upper = runLifecycle(
              helperConfig(CleanupLane::UpperBody, false,
                           {"--session-expect-open-fds", "0"}),
              iteration + 1);
        });
    started += (face.started ? 1 : 0) + (upper.started ? 1 : 0);
    exchanged += (face.exchanged ? 1 : 0) + (upper.exchanged ? 1 : 0);
    stoppedCleanly += (face.stoppedCleanly ? 1 : 0) + (upper.stoppedCleanly ? 1 : 0);
  }
  const int launches = 2 * kInheritanceIterations;
  expect(started == launches,
         "t-f03-1: every concurrent helper inherited exactly its expected fds");
  expect(exchanged == launches,
         "t-f03-1 / A10: every concurrent helper completed a READY and result exchange");
  expect(stoppedCleanly == launches,
         "t-f03-1: every concurrent helper stopped cleanly");

  const Counters after = counters();
  const long long forks = after.forkAttempts - before.forkAttempts;
  expect(after.descriptorsWithoutCloexec == before.descriptorsWithoutCloexec,
         "a02: every session pipe end is close-on-exec at creation");
  expect(after.descriptorSetupsOutsideCriticalSection ==
             before.descriptorSetupsOutsideCriticalSection,
         "t-f03-1: every pipe was created inside the launch critical section");
  expect(after.forksInsideCriticalSection - before.forksInsideCriticalSection ==
             forks,
         "t-f03-1: every fork ran inside the launch critical section");
  expect(after.execWaitsInsideCriticalSection ==
             before.execWaitsInsideCriticalSection,
         "a07: no exec-status wait ran inside the launch critical section");
  expect(after.lowDescriptorsAfterSetup == before.lowDescriptorsAfterSetup,
         "a04: no session pipe end aliases a fixed child descriptor");
  expect(pendingCount() == 0 && childReservations() == 0 && pidClaimCount() == 0,
         "t-f03-1: no registry entry, reservation, or pid claim remains");

  report("t-f03-1 iterations=" + std::to_string(kInheritanceIterations) +
         " launches=" + std::to_string(launches) +
         " started=" + std::to_string(started) +
         " exchanged=" + std::to_string(exchanged) +
         " stopped-cleanly=" + std::to_string(stoppedCleanly) +
         " mismatches=" + std::to_string(launches - started) +
         " leak-control-detected=" + yesNo(leakDetected) +
         " forks=" + std::to_string(forks) + " cloexec-violations=" +
         std::to_string(after.descriptorsWithoutCloexec -
                        before.descriptorsWithoutCloexec));
}

// ---------------------------------------------------------------------------
// concurrent-exit-isolation: T-F03-2.
// ---------------------------------------------------------------------------
constexpr int kExitIsolationIterations = 20;

void caseConcurrentExitIsolation() {
  int childExitObserved = 0;
  int withinTimeout = 0;
  int healthyLaneOk = 0;
  long long maxObservedMs = 0;
  const int resultTimeoutMs = 2000;

  for (int iteration = 0; iteration < 2 * kExitIsolationIterations; ++iteration) {
    const bool killVariant = iteration >= kExitIsolationIterations;
    HelperSessionConfig exiting = helperConfig(
        CleanupLane::UpperBody, false,
        killVariant ? std::vector<std::string>{}
                    : std::vector<std::string>{"--session-exit-on-request"});
    exiting.resultTimeoutMs = resultTimeoutMs;
    HelperProcessSession pose(exiting);
    HelperProcessSession face(helperConfig(CleanupLane::Face, true));
    bool poseStarted = false;
    bool faceStarted = false;
    runTogether([&]() { poseStarted = pose.start(); },
                [&]() { faceStarted = face.start(); });
    expect(poseStarted && faceStarted,
           "t-f03-2: both concurrently launched helpers start");
    if (!poseStarted || !faceStarted) {
      continue;
    }
    if (killVariant) {
      const long long pid = pose.testOnlyRetainedChildPid();
      if (pid > 0) {
        kill(static_cast<pid_t>(pid), SIGKILL);  // owned fixture
      }
      expect(observeChild(pid, 2000) == ChildState::KilledBySigkill,
             "t-f03-2: the killed helper has exited");
    }
    const auto start = std::chrono::steady_clock::now();
    const bool ok = pose.track(iteration + 1).ok;
    const long long observedMs = elapsedMs(start);
    const bool childExit =
        !ok && pose.lastDiagnostic() == HelperDiagnosticCategory::ChildExit;
    childExitObserved += childExit ? 1 : 0;
    withinTimeout += observedMs < resultTimeoutMs ? 1 : 0;
    maxObservedMs = observedMs > maxObservedMs ? observedMs : maxObservedMs;
    expect(childExit,
           "t-f03-2: the exited helper is observed as ChildExit, not a timeout");
    expect(observedMs < resultTimeoutMs,
           "t-f03-2: the exit is observed within resultTimeoutMs");
    const bool faceOk = exchangeOnce(face, true, iteration + 1);
    healthyLaneOk += faceOk ? 1 : 0;
    expect(faceOk, "t-f03-2: the other lane's helper is unaffected");
    pose.stop();
    face.stop();
  }
  expect(pumpUntilEmpty(3000) == 0 && childReservations() == 0,
         "t-f03-2: no registry entry or reservation remains");
  const int total = 2 * kExitIsolationIterations;
  report("t-f03-2 iterations=" + std::to_string(total) +
         " child-exit=" + std::to_string(childExitObserved) +
         " within-result-timeout=" + std::to_string(withinTimeout) +
         " healthy-lane-ok=" + std::to_string(healthyLaneOk) +
         " result-timeout-ms=" + std::to_string(resultTimeoutMs) +
         " max-observed-ms=" + std::to_string(maxObservedMs));
}

// ---------------------------------------------------------------------------
// allocator-contention: T-F03-3 stress. Bounded probabilistic evidence only.
// ---------------------------------------------------------------------------
constexpr int kContentionLaunches = 1000;

void caseAllocatorContention() {
  std::atomic<bool> stop{false};
  std::atomic<long long> operations{0};
  std::thread allocator([&]() {
    std::vector<std::unique_ptr<char[]>> live(64);
    std::uint32_t state = 0x9e3779b9u;
    while (!stop.load(std::memory_order_relaxed)) {
      state = state * 1664525u + 1013904223u;
      const std::size_t slot = state % live.size();
      const std::size_t bytes = 16 + (state >> 8) % 65536;
      live[slot].reset(new char[bytes]);
      live[slot][0] = static_cast<char>(state);
      std::string text(static_cast<std::size_t>(state % 512), 'x');
      operations.fetch_add(1, std::memory_order_relaxed);
    }
  });

  const Counters before = counters();
  int started = 0;
  for (int launch = 0; launch < kContentionLaunches; ++launch) {
    HelperProcessSession session(helperConfig(CleanupLane::Face, false));
    started += session.start() ? 1 : 0;
    session.stop();
  }
  stop.store(true);
  allocator.join();
  const Counters after = counters();
  const long long ambiguous = after.execAmbiguous - before.execAmbiguous;
  const long long reported =
      after.execChildReportedFailure - before.execChildReportedFailure;
  expect(started == kContentionLaunches,
         "t-f03-3 stress: every launch under allocator contention started");
  expect(ambiguous == 0,
         "t-f03-3 stress: zero Ambiguous exec-status outcomes");
  expect(reported == 0, "t-f03-3 stress: zero child-reported launch failures");
  expect(operations.load() > 0, "t-f03-3 stress: the allocator thread ran");
  expect(pendingCount() == 0 && childReservations() == 0,
         "t-f03-3 stress: no registry entry or reservation remains");
  report("t-f03-3-stress launches=" + std::to_string(kContentionLaunches) +
         " started=" + std::to_string(started) +
         " ambiguous=" + std::to_string(ambiguous) +
         " child-reported=" + std::to_string(reported) +
         " allocator-ops=" + std::to_string(operations.load()) +
         " evidence=probabilistic");
}

// ---------------------------------------------------------------------------
// concurrent-failure-isolation: T-F03-5, A09, A13.
// ---------------------------------------------------------------------------
constexpr int kFailureIsolationIterations = 10;

enum class FailureClass { Reserve, PidClaim, ExecStatus, ChildReported };

const char* failureClassLabel(FailureClass failure) {
  switch (failure) {
    case FailureClass::Reserve:
      return "reserve";
    case FailureClass::PidClaim:
      return "pid-claim";
    case FailureClass::ExecStatus:
      return "exec-status";
    case FailureClass::ChildReported:
      return "child-reported";
  }
  return "unknown";
}

void caseConcurrentFailureIsolation() {
  int pairs = 0;
  int failedClosed = 0;
  int healthy = 0;
  int attributed = 0;
  for (const FailureClass failure :
       {FailureClass::Reserve, FailureClass::PidClaim, FailureClass::ExecStatus,
        FailureClass::ChildReported}) {
    for (const CleanupLane failingLane :
         {CleanupLane::Face, CleanupLane::UpperBody}) {
      const CleanupLane healthyLane = failingLane == CleanupLane::Face
                                          ? CleanupLane::UpperBody
                                          : CleanupLane::Face;
      const std::string label =
          std::string("t-f03-5 ") + failureClassLabel(failure) +
          (failingLane == CleanupLane::Face ? " face" : " upper-body");
      for (int iteration = 0; iteration < kFailureIsolationIterations;
           ++iteration) {
        HelperSessionConfig failingConfig = helperConfig(failingLane, false);
        switch (failure) {
          case FailureClass::Reserve:
            registry().setForceNextReserveFailureForTest(failingLane);
            break;
          case FailureClass::PidClaim:
            test_seam::setForceNextPidClaimPreparationFailureForLane(
                failingLane);
            break;
          case FailureClass::ExecStatus:
            test_seam::setNextExecStatusInjectionForLane(
                test_seam::ExecStatusInjection::Timeout, failingLane);
            break;
          case FailureClass::ChildReported:
            failingConfig.executablePath = gHelperPath + ".lvk-e0b-missing";
            break;
        }
        HelperProcessSession failing(failingConfig);
        HelperProcessSession other(helperConfig(healthyLane, true));
        bool failingStarted = true;
        bool otherStarted = false;
        runTogether([&]() { failingStarted = failing.start(); },
                    [&]() { otherStarted = other.start(); });
        ++pairs;
        const bool closed =
            !failingStarted &&
            failing.lastDiagnostic() == HelperDiagnosticCategory::LaunchFailure &&
            !failing.testOnlyDirectlyOwnsChild() &&
            !failing.testOnlyHasPreparedChildFallback();
        failedClosed += closed ? 1 : 0;
        expect(closed, label + ": the injected lane fails closed and owns nothing");
        const bool otherOk = otherStarted && exchangeOnce(other, true, iteration + 1);
        healthy += otherOk ? 1 : 0;
        expect(otherOk, label + ": the healthy lane starts and exchanges");
        expect(pendingCount() == 0 && childReservations() == (otherStarted ? 1u : 0u),
               label + ": only the healthy lane's fallback reservation is held");
        other.stop();
        failing.stop();
        expect(pendingCount() == 0 && childReservations() == 0 &&
                   pidClaimCount() == 0,
               label + ": no entry, reservation, or pid claim remains");
        // The one-shot was consumed by the injected lane: a fresh launch on
        // that lane now succeeds.
        const auto fresh = runLifecycle(helperConfig(failingLane, false), 1);
        attributed += fresh.started ? 1 : 0;
        expect(fresh.started,
               label + ": the one-shot was consumed by the intended lane");
      }
    }
  }
  report("t-f03-5 pairs=" + std::to_string(pairs) +
         " failed-closed=" + std::to_string(failedClosed) +
         " healthy-lane-ok=" + std::to_string(healthy) +
         " attributed=" + std::to_string(attributed));
}

// ---------------------------------------------------------------------------
// launch-serialization: A07 (mutex released before the exec-status wait) and
// A08 (released before post-fork failure cleanup).
// ---------------------------------------------------------------------------
void caseLaunchSerialization() {
  const Counters before = counters();
  {
    const auto healthy = runLifecycle(helperConfig(CleanupLane::Face, false), 1);
    expect(healthy.started, "a07: a healthy launch starts");
    expect(!test_seam::posixLaunchMutexHeldByThisThreadForTest(),
           "a07: start() returns without holding the launch mutex");
  }
  {
    test_seam::setNextExecStatusInjectionForLane(
        test_seam::ExecStatusInjection::HardError, CleanupLane::Face);
    HelperProcessSession failing(helperConfig(CleanupLane::Face, false));
    expect(!failing.start(), "a08: an ambiguous exec status fails closed");
    expect(!test_seam::posixLaunchMutexHeldByThisThreadForTest(),
           "a08: a failed launch returns without holding the launch mutex");
    failing.stop();
  }
  {
    test_seam::setForceNextChildCleanupTimeout(true);
    HelperSessionConfig missing = helperConfig(CleanupLane::Face, false);
    missing.executablePath = gHelperPath + ".lvk-e0b-missing";
    HelperProcessSession failing(missing);
    expect(!failing.start() && pendingCount() == 1,
           "a08: an unresolved launch-failure child is transferred");
    failing.stop();
    expect(pumpUntilEmpty(3000) == 0, "a08: the transferred child is reaped");
  }
  const Counters middle = counters();
  expect(middle.execWaitsInsideCriticalSection ==
             before.execWaitsInsideCriticalSection,
         "a07: no exec-status wait ran inside the critical section");
  expect(middle.failureCleanupsInsideCriticalSection ==
             before.failureCleanupsInsideCriticalSection,
         "a08: no post-fork failure cleanup ran inside the critical section");
  expect(middle.forksInsideCriticalSection - before.forksInsideCriticalSection ==
             middle.forkAttempts - before.forkAttempts,
         "a07: every fork ran inside the critical section");

  // Behavioral: while one launch's child stalls before exec (the parent is in
  // its exec-status wait), another lane's complete launch proceeds.
  constexpr int kStallMs = 2000;
  test_seam::setNextPreExecStall(kStallMs, CleanupLane::Face);
  HelperSessionConfig stalledConfig = helperConfig(CleanupLane::Face, false);
  stalledConfig.launchTimeoutMs = 4 * kStallMs;
  HelperProcessSession stalled(stalledConfig);
  const long long waitsBefore = counters().execWaitsEntered;
  std::atomic<bool> stalledDone{false};
  bool stalledStarted = false;
  std::thread first([&]() {
    stalledStarted = stalled.start();
    stalledDone.store(true);
  });
  const auto waitDeadline =
      std::chrono::steady_clock::now() + std::chrono::milliseconds(5000);
  while (counters().execWaitsEntered == waitsBefore &&
         std::chrono::steady_clock::now() < waitDeadline) {
    std::this_thread::sleep_for(std::chrono::milliseconds(1));
  }
  const bool firstInWait = counters().execWaitsEntered > waitsBefore;
  HelperProcessSession second(helperConfig(CleanupLane::UpperBody, true));
  const auto secondStart = std::chrono::steady_clock::now();
  const bool secondStarted = second.start();
  const long long secondMs = elapsedMs(secondStart);
  const bool firstStillWaiting = !stalledDone.load();
  const bool secondExchanged = secondStarted && exchangeOnce(second, true, 1);
  first.join();
  expect(firstInWait, "a07: the stalled launch reached its exec-status wait");
  expect(secondStarted && secondExchanged,
         "a07: a concurrent launch completes while another waits for exec status");
  expect(secondMs < kStallMs / 2,
         "a07: the concurrent launch did not wait for the stalled exec status");
  expect(firstStillWaiting,
         "a07: the concurrent launch finished before the stalled one");
  expect(stalledStarted, "a07: the stalled launch then succeeds");
  second.stop();
  stalled.stop();
  expect(pendingCount() == 0 && childReservations() == 0,
         "a07: no registry entry or reservation remains");
  const Counters after = counters();
  report(std::string("a07-a08 exec-waits-inside=") +
         std::to_string(after.execWaitsInsideCriticalSection -
                        before.execWaitsInsideCriticalSection) +
         " failure-cleanups-inside=" +
         std::to_string(after.failureCleanupsInsideCriticalSection -
                        before.failureCleanupsInsideCriticalSection) +
         " concurrent-launch-during-wait=" +
         yesNo(secondStarted && firstStillWaiting && secondMs < kStallMs / 2) +
         " stall-ms=" + std::to_string(kStallMs) +
         " concurrent-ms=" + std::to_string(secondMs));
}

// ---------------------------------------------------------------------------
// descriptor-failure: A03 checked partial pipe-creation failure.
// ---------------------------------------------------------------------------
void caseDescriptorFailure() {
  using Stage = test_seam::LaunchDescriptorFailure;
  struct StageCase {
    Stage stage;
    const char* label;
  };
  const StageCase stages[] = {
      {Stage::StdinPipe, "stdin"},
      {Stage::StdoutPipe, "stdout"},
      {Stage::StderrPipe, "stderr"},
      {Stage::ExecStatusPipe, "exec-status"},
      {Stage::FramePipe, "frame"},
  };
  int failedClosed = 0;
  for (const StageCase& stageCase : stages) {
    const std::string label = std::string("a03 ") + stageCase.label;
    const int fdsBefore = countOpenDescriptors();
    const Counters before = counters();
    test_seam::setNextLaunchDescriptorFailure(stageCase.stage);
    HelperProcessSession session(helperConfig(CleanupLane::Face, true));
    const bool started = session.start();
    const Counters after = counters();
    const bool closed =
        !started &&
        session.lastDiagnostic() == HelperDiagnosticCategory::LaunchFailure &&
        after.forkAttempts == before.forkAttempts &&
        countOpenDescriptors() == fdsBefore && childReservations() == 0 &&
        !test_seam::posixLaunchMutexHeldByThisThreadForTest();
    failedClosed += closed ? 1 : 0;
    expect(!started, label + ": the launch fails");
    expect(session.lastDiagnostic() == HelperDiagnosticCategory::LaunchFailure,
           label + ": the diagnostic is LaunchFailure");
    expect(after.forkAttempts == before.forkAttempts,
           label + ": no fork was attempted");
    expect(countOpenDescriptors() == fdsBefore,
           label + ": every partially created descriptor was closed");
    expect(childReservations() == 0 && pendingCount() == 0,
           label + ": no reservation or entry remains");
    session.stop();
    const auto fresh = runLifecycle(helperConfig(CleanupLane::Face, true), 1);
    expect(fresh.started && fresh.exchanged,
           label + ": the mutex was released and the seam was one-shot");
  }
  report("a03 stages=5 failed-closed=" + std::to_string(failedClosed));
}

// ---------------------------------------------------------------------------
// low-descriptors: A04 alias handling, A05 exec-status preservation, and the
// A03 relocation failure, with standard descriptors initially closed.
// ---------------------------------------------------------------------------
void caseLowDescriptors() {
  int saved[3] = {-1, -1, -1};
  for (int fd = 0; fd < 3; ++fd) {
    saved[fd] = fcntl(fd, F_DUPFD_CLOEXEC, 10);
  }
  if (saved[0] < 0 || saved[1] < 0 || saved[2] < 0) {
    expect(false, "a04: the standard descriptors could be saved");
    return;
  }
  const auto closeSelected = [&](const bool (&selection)[3]) {
    std::cout.flush();
    std::cerr.flush();
    {
      std::lock_guard<std::mutex> lock(gOutputMutex);
      gDeferOutput = true;
    }
    for (int fd = 0; fd < 3; ++fd) {
      if (selection[fd]) {
        close(fd);
      }
    }
  };
  const auto restore = [&]() {
    for (int fd = 0; fd < 3; ++fd) {
      dup2(saved[fd], fd);
    }
    std::lock_guard<std::mutex> lock(gOutputMutex);
    gDeferOutput = false;
    std::cout.clear();
    std::cerr.clear();
    for (const std::string& line : gDeferred) {
      std::cerr << kFailPrefix << line << "\n";
    }
    gDeferred.clear();
  };

  struct Variant {
    const char* label;
    bool closed[3];
    bool frame;
  };
  const Variant variants[] = {
      {"stdin", {true, false, false}, false},
      {"stdin-frame", {true, false, false}, true},
      {"stdout", {false, true, false}, false},
      {"stderr-frame", {false, false, true}, true},
      {"all", {true, true, true}, false},
      {"all-frame", {true, true, true}, true},
  };
  int healthyOk = 0;
  int failureReported = 0;
  int relocatedVariants = 0;
  for (const Variant& variant : variants) {
    const std::string label = std::string("a04 ") + variant.label;
    const Counters before = counters();
    closeSelected(variant.closed);
    LifecycleResult healthy = runLifecycle(
        helperConfig(CleanupLane::Face, variant.frame,
                     {"--session-expect-open-fds", variant.frame ? "1" : "0"}),
        1);
    HelperSessionConfig missing = helperConfig(CleanupLane::Face, variant.frame);
    missing.executablePath = gHelperPath + ".lvk-e0b-missing";
    HelperProcessSession failing(missing);
    const bool failingStarted = failing.start();
    const HelperDiagnosticCategory failingDiagnostic = failing.lastDiagnostic();
    failing.stop();
    const Counters after = counters();
    restore();

    const bool ok = healthy.started && healthy.exchanged && healthy.stoppedCleanly;
    healthyOk += ok ? 1 : 0;
    expect(ok, label + ": the helper receives exactly its stdio (and frame) fds");
    const bool reported =
        !failingStarted &&
        failingDiagnostic == HelperDiagnosticCategory::LaunchFailure &&
        after.execChildReportedFailure - before.execChildReportedFailure == 1;
    failureReported += reported ? 1 : 0;
    expect(reported,
           label + ": a05 the exec failure is reported through the private "
                   "exec-status pipe");
    expect(after.lowDescriptorsAfterSetup == before.lowDescriptorsAfterSetup,
           label + ": no session pipe end aliases a fixed child descriptor");
    const bool relocated = after.relocatedDescriptors > before.relocatedDescriptors;
    relocatedVariants += relocated ? 1 : 0;
    expect(relocated, label + ": low pipe descriptors were relocated");
  }

  // A03: a failed relocation leaves nothing open and no child.
  const bool allClosed[3] = {true, true, true};
  const Counters before = counters();
  closeSelected(allClosed);
  const int fdsBefore = countOpenDescriptors();
  test_seam::setNextLaunchDescriptorFailure(
      test_seam::LaunchDescriptorFailure::Relocation);
  HelperProcessSession relocationFailure(helperConfig(CleanupLane::Face, true));
  const bool relocationStarted = relocationFailure.start();
  const HelperDiagnosticCategory relocationDiagnostic =
      relocationFailure.lastDiagnostic();
  const int fdsAfter = countOpenDescriptors();
  relocationFailure.stop();
  const Counters after = counters();
  restore();
  const bool relocationClosed =
      !relocationStarted &&
      relocationDiagnostic == HelperDiagnosticCategory::LaunchFailure &&
      after.forkAttempts == before.forkAttempts && fdsAfter == fdsBefore &&
      childReservations() == 0;
  expect(relocationClosed,
         "a03 relocation: a failed relocation fails closed before fork and "
         "closes every descriptor");

  for (int& fd : saved) {
    close(fd);
  }
  expect(pendingCount() == 0 && childReservations() == 0,
         "a04: no registry entry or reservation remains");
  report("a04-a05 variants=6 healthy-ok=" + std::to_string(healthyOk) +
         " exec-failure-reported=" + std::to_string(failureReported) +
         " relocated=" + std::to_string(relocatedVariants) +
         " relocation-failure-closed=" + yesNo(relocationClosed));
}

// ---------------------------------------------------------------------------
// termination-outcomes: T-R2-03-7 (and the same outcomes without containment).
// ---------------------------------------------------------------------------
HelperSessionConfig blockingConfig(CleanupLane lane, bool contained) {
  HelperSessionConfig config =
      helperConfig(lane, false, {"--session-native-block"});
  config.stopTimeoutMs = 200;
  config.launchContainment = contained
                                 ? HelperLaunchContainment::LinuxParentDeathSignal
                                 : HelperLaunchContainment::None;
  return config;
}

void caseTerminationOutcomes() {
  bool containedValues[] = {false, true};
#if !defined(__linux__)
  containedValues[1] = false;
#endif
  for (const bool contained : containedValues) {
    const std::string mode = contained ? "contained" : "uncontained";
    // (a) A failed termination request: committed, kill unconfirmed, retried.
    {
      HelperProcessSession session(blockingConfig(CleanupLane::UpperBody, contained));
      expect(session.start(), "t-r2-03-7 " + mode + " terminate-failed: starts");
      const long long pid = session.testOnlyRetainedChildPid();
      test_seam::setForceNextChildTerminateFailure(true);
      const auto disposition = session.resolveChildCleanup();
      expect(disposition == HelperChildCleanupDisposition::DeferredRegistryTransfer,
             "t-r2-03-7 " + mode +
                 " terminate-failed: DeferredRegistryTransfer, never ConfirmedRelease");
      expect(pendingCount() == 1,
             "t-r2-03-7 " + mode + " terminate-failed: the entry is committed");
      expect(observeChild(pid, 300) == ChildState::Running,
             "t-r2-03-7 " + mode +
                 " terminate-failed: a committed entry does not prove a kill");
      const long long retriesBefore = counters().durableKillRetries;
      expect(pumpUntilEmpty(3000) == 0,
             "t-r2-03-7 " + mode + " terminate-failed: the registry releases it");
      const long long retries = counters().durableKillRetries - retriesBefore;
      expect(retries >= 1,
             "t-r2-03-7 " + mode + " terminate-failed: poll retries the kill");
      report("t-r2-03-7 " + mode + " terminate-failed disposition=" +
             lvk::tracker::helperChildCleanupDispositionLabel(disposition) +
             " kill-retries=" + std::to_string(retries));
    }
    // (b) A delivered kill whose reap timed out: no kill retry.
    {
      HelperProcessSession session(blockingConfig(CleanupLane::UpperBody, contained));
      expect(session.start(), "t-r2-03-7 " + mode + " cleanup-timeout: starts");
      test_seam::setForceNextChildCleanupTimeout(true);
      const auto disposition = session.resolveChildCleanup();
      expect(disposition == HelperChildCleanupDisposition::DeferredRegistryTransfer,
             "t-r2-03-7 " + mode + " cleanup-timeout: DeferredRegistryTransfer");
      const long long retriesBefore = counters().durableKillRetries;
      expect(pumpUntilEmpty(3000) == 0,
             "t-r2-03-7 " + mode + " cleanup-timeout: the registry releases it");
      const long long retries = counters().durableKillRetries - retriesBefore;
      expect(retries == 0,
             "t-r2-03-7 " + mode + " cleanup-timeout: a delivered kill is not retried");
      report("t-r2-03-7 " + mode + " cleanup-timeout disposition=" +
             lvk::tracker::helperChildCleanupDispositionLabel(disposition) +
             " kill-retries=" + std::to_string(retries));
    }
    // (c) Confirmed release.
    {
      HelperProcessSession session(blockingConfig(CleanupLane::UpperBody, contained));
      expect(session.start(), "t-r2-03-7 " + mode + " confirmed: starts");
      const auto disposition = session.resolveChildCleanup();
      expect(disposition == HelperChildCleanupDisposition::ConfirmedRelease &&
                 pendingCount() == 0,
             "t-r2-03-7 " + mode + " confirmed: ConfirmedRelease, nothing committed");
      report("t-r2-03-7 " + mode + " confirmed disposition=" +
             lvk::tracker::helperChildCleanupDispositionLabel(disposition));
    }
    // (d) A cleanup exception: Unknown.
    {
      HelperProcessSession session(blockingConfig(CleanupLane::UpperBody, contained));
      expect(session.start(), "t-r2-03-7 " + mode + " unknown: starts");
      test_seam::setForceNextCleanupResolveThrow(true);
      const auto disposition = session.resolveChildCleanup();
      expect(disposition == HelperChildCleanupDisposition::Unknown,
             "t-r2-03-7 " + mode + " unknown: Unknown, never ConfirmedRelease");
      expect(pumpUntilEmpty(3000) == 0,
             "t-r2-03-7 " + mode + " unknown: ownership was still resolved");
      report("t-r2-03-7 " + mode + " unknown disposition=" +
             lvk::tracker::helperChildCleanupDispositionLabel(disposition));
    }
#if !defined(__linux__)
    break;
#endif
  }
  expect(childReservations() == 0 && pidClaimCount() == 0,
         "t-r2-03-7: no reservation or pid claim remains");
}

#if defined(__linux__)
// ---------------------------------------------------------------------------
// Linux child contract: T-R2-03-1/2 (required setup failure, parent identity).
// ---------------------------------------------------------------------------
void runChildSetupFailure(test_seam::ChildSetupFault fault, const std::string& id) {
  HelperSessionConfig contained = helperConfig(CleanupLane::UpperBody, false);
  contained.launchContainment = HelperLaunchContainment::LinuxParentDeathSignal;

  // Failure classification and immediate ownership resolution.
  Counters before = counters();
  test_seam::setNextChildSetupFault(fault, CleanupLane::UpperBody);
  {
    HelperProcessSession session(contained);
    const bool started = session.start();
    const Counters after = counters();
    expect(!started, id + ": the contained launch fails closed (never downgraded)");
    expect(session.state() == HelperSessionState::Failed &&
               session.lastDiagnostic() == HelperDiagnosticCategory::LaunchFailure,
           id + ": the session is Failed with LaunchFailure");
    expect(after.execChildReportedFailure - before.execChildReportedFailure == 1,
           id + ": classified as ChildReportedFailure");
    expect(after.containedLaunches - before.containedLaunches == 1,
           id + ": the launch requested containment");
    expect(!session.testOnlyDirectlyOwnsChild() && pendingCount() == 0 &&
               childReservations() == 0,
           id + ": the child was reaped and nothing is retained");
    session.stop();
  }

  // Unresolved cleanup: the failed child is committed, then released.
  test_seam::setNextChildSetupFault(fault, CleanupLane::UpperBody);
  test_seam::setForceNextChildCleanupTimeout(true);
  {
    HelperProcessSession session(contained);
    expect(!session.start(), id + " transfer: fails closed");
    expect(pendingCount() == 1 && !session.testOnlyDirectlyOwnsChild(),
           id + " transfer: the unresolved child is committed to the registry");
    session.stop();
  }
  expect(pumpUntilEmpty(3000) == 0 && pidClaimCount() == 0,
         id + " transfer: the registry reaps it and releases its claim");

  // One-shot: a fresh contained launch succeeds.
  const auto fresh = runLifecycle(contained, 1);
  expect(fresh.started && fresh.exchanged && fresh.stoppedCleanly,
         id + ": a fresh contained launch works (seam one-shot)");
  report(id + " fails-closed=yes classified=child-reported transfer-resolved=" +
         yesNo(pendingCount() == 0) + " fresh-contained-ok=" +
         yesNo(fresh.started && fresh.exchanged));
}

void caseContainmentSetupFailure() {
  runChildSetupFailure(test_seam::ChildSetupFault::ParentDeathSignalFailure,
                       "t-r2-03-1");
}

void caseContainmentParentMismatch() {
  runChildSetupFailure(test_seam::ChildSetupFault::ParentIdentityMismatch,
                       "t-r2-03-2");
}

// ---------------------------------------------------------------------------
// containment-thread-lifetime: T-R2-03-3 (and the A11 uncontained control).
// ---------------------------------------------------------------------------
void caseContainmentThreadLifetime() {
  for (const bool contained : {true, false}) {
    const std::string mode = contained ? "contained" : "uncontained";
    std::unique_ptr<HelperProcessSession> session;
    bool started = false;
    long long pid = -1;
    HelperChildCleanupDisposition disposition =
        HelperChildCleanupDisposition::NotApplicable;
    ChildState beforeExit = ChildState::Unknown;
    // The launching thread models the lane worker: it launches, stops with an
    // unresolved outcome (termination request failed), and exits.
    std::thread worker([&]() {
      session = std::make_unique<HelperProcessSession>(
          blockingConfig(CleanupLane::UpperBody, contained));
      started = session->start();
      if (!started) {
        return;
      }
      pid = session->testOnlyRetainedChildPid();
      test_seam::setForceNextChildTerminateFailure(true);
      disposition = session->resolveChildCleanup();
      beforeExit = observeChild(pid, 300);
    });
    worker.join();
    expect(started, "t-r2-03-3 " + mode + ": the worker launches the helper");
    expect(disposition == HelperChildCleanupDisposition::DeferredRegistryTransfer,
           "t-r2-03-3 " + mode + ": the forced stop is unresolved");
    expect(beforeExit == ChildState::Running,
           "t-r2-03-3 " + mode + ": the helper is alive until the worker exits");
    const ChildState afterExit = observeChild(pid, contained ? 2000 : 1000);
    if (contained) {
      expect(afterExit == ChildState::KilledBySigkill,
             "t-r2-03-3 contained: the worker's exit SIGKILLs the helper");
    } else {
      expect(afterExit == ChildState::Running,
             "t-r2-03-3 uncontained: a default helper is not tied to the worker");
    }
    expect(pendingCount() == 1,
           "t-r2-03-3 " + mode + ": the registry still owns the child");
    const long long retriesBefore = counters().durableKillRetries;
    expect(pumpUntilEmpty(3000) == 0 && pidClaimCount() == 0,
           "t-r2-03-3 " + mode + ": only the registry reap confirms release");
    report("t-r2-03-3 " + mode + " disposition=" +
           lvk::tracker::helperChildCleanupDispositionLabel(disposition) +
           " before-worker-exit=" + childStateLabel(beforeExit) +
           " after-worker-exit=" + childStateLabel(afterExit) +
           " registry-kill-retries=" +
           std::to_string(counters().durableKillRetries - retriesBefore));
    session.reset();
  }
}

// ---------------------------------------------------------------------------
// containment-credentials: T-R2-03-4.
// ---------------------------------------------------------------------------
bool copyFile(const std::string& from, const std::string& to) {
  const int in = open(from.c_str(), O_RDONLY | O_CLOEXEC);
  if (in < 0) {
    return false;
  }
  const int out = open(to.c_str(), O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0700);
  if (out < 0) {
    close(in);
    return false;
  }
  bool ok = true;
  char buffer[65536];
  while (true) {
    const ssize_t got = read(in, buffer, sizeof(buffer));
    if (got == 0) {
      break;
    }
    if (got < 0) {
      if (errno == EINTR) {
        continue;
      }
      ok = false;
      break;
    }
    ssize_t written = 0;
    while (written < got) {
      const ssize_t put = write(out, buffer + written, static_cast<std::size_t>(got - written));
      if (put < 0) {
        if (errno == EINTR) {
          continue;
        }
        ok = false;
        break;
      }
      written += put;
    }
    if (!ok) {
      break;
    }
  }
  close(in);
  return close(out) == 0 && ok;
}

struct RejectionOutcome {
  bool rejectedBeforeFork = false;
};

RejectionOutcome launchContainedExpectingRejection(const std::string& path) {
  HelperSessionConfig config = helperConfig(CleanupLane::UpperBody, false);
  config.executablePath = path;
  config.launchContainment = HelperLaunchContainment::LinuxParentDeathSignal;
  const Counters before = counters();
  HelperProcessSession session(config);
  const bool started = session.start();
  const Counters after = counters();
  RejectionOutcome outcome;
  outcome.rejectedBeforeFork =
      !started &&
      session.lastDiagnostic() == HelperDiagnosticCategory::LaunchFailure &&
      after.forkAttempts == before.forkAttempts &&
      after.credentialRejections - before.credentialRejections == 1 &&
      childReservations() == 0 && pendingCount() == 0;
  session.stop();
  return outcome;
}

void caseContainmentCredentials() {
  const std::string helperDirectory =
      gHelperPath.substr(0, gHelperPath.find_last_of('/'));
  std::string templ = helperDirectory + "/lvk-e0b-fixture-XXXXXX";
  std::vector<char> buffer(templ.begin(), templ.end());
  buffer.push_back('\0');
  if (mkdtemp(buffer.data()) == nullptr) {
    expect(false, "t-r2-03-4: a private fixture directory could be created");
    return;
  }
  const std::string directory(buffer.data());
  const std::string clean = directory + "/clean-helper";
  const std::string setuid = directory + "/setuid-helper";
  const std::string setgid = directory + "/setgid-helper";
  const std::string capability = directory + "/capability-helper";
  bool copies = copyFile(gHelperPath, clean) && copyFile(gHelperPath, setuid) &&
                copyFile(gHelperPath, setgid) && copyFile(gHelperPath, capability);
  expect(copies, "t-r2-03-4: fixture copies were created");

  // Eligible executable: contained launch works.
  HelperSessionConfig cleanConfig = helperConfig(CleanupLane::UpperBody, false);
  cleanConfig.executablePath = clean;
  cleanConfig.launchContainment = HelperLaunchContainment::LinuxParentDeathSignal;
  const auto cleanResult = runLifecycle(cleanConfig, 1);
  expect(cleanResult.started && cleanResult.exchanged,
         "t-r2-03-4: an eligible executable launches with containment");

  // Set-user-ID.
  struct stat info{};
  const bool setuidApplied = chmod(setuid.c_str(), 04755) == 0 &&
                             stat(setuid.c_str(), &info) == 0 &&
                             (info.st_mode & S_ISUID) != 0;
  bool setuidRejected = false;
  bool setuidLegacyOk = false;
  if (setuidApplied) {
    setuidRejected = launchContainedExpectingRejection(setuid).rejectedBeforeFork;
    expect(setuidRejected, "t-r2-03-4: a set-user-ID executable is rejected before fork");
    HelperSessionConfig legacy = helperConfig(CleanupLane::Face, false);
    legacy.executablePath = setuid;
    const auto legacyResult = runLifecycle(legacy, 1);
    setuidLegacyOk = legacyResult.started && legacyResult.exchanged;
    expect(setuidLegacyOk,
           "t-r2-03-4: the default policy keeps its existing behavior (no credential check)");
  } else {
    report("skip=t-r2-03-4-setuid reason=setuid-bit-not-settable");
  }

  // Set-group-ID.
  const bool setgidApplied = chmod(setgid.c_str(), 02755) == 0 &&
                             stat(setgid.c_str(), &info) == 0 &&
                             (info.st_mode & S_ISGID) != 0;
  bool setgidRejected = false;
  if (setgidApplied) {
    setgidRejected = launchContainedExpectingRejection(setgid).rejectedBeforeFork;
    expect(setgidRejected, "t-r2-03-4: a set-group-ID executable is rejected before fork");
  } else {
    report("skip=t-r2-03-4-setgid reason=setgid-bit-not-settable");
  }

  // security.capability: setting it needs CAP_SETFCAP. The attempt is
  // expected to fail unprivileged; that is reported as a skip, never a pass.
  unsigned char capabilityValue[20] = {};
  capabilityValue[3] = 0x02;  // VFS_CAP_REVISION_2, little-endian, no caps
  const int capabilitySet =
      setxattr(capability.c_str(), "security.capability", capabilityValue,
               sizeof(capabilityValue), 0);
  const int capabilityErrno = capabilitySet == 0 ? 0 : errno;
  bool capabilityRejected = false;
  if (capabilitySet == 0) {
    capabilityRejected =
        launchContainedExpectingRejection(capability).rejectedBeforeFork;
    expect(capabilityRejected,
           "t-r2-03-4: an executable with security.capability is rejected before fork");
  } else {
    report(std::string("skip=t-r2-03-4-capability-xattr reason=") +
           (capabilityErrno == EPERM
                ? "unprivileged-eperm"
                : (capabilityErrno == ENOTSUP ? "fs-unsupported" : "setxattr-failed")));
  }

  // The parent's classification of an attribute present / an inspection
  // error, through the seam (substitute evidence for the decision only).
  test_seam::setNextExecutableInspectionFault(
      test_seam::ExecutableInspectionFault::CapabilityPresent);
  const bool injectedCapability =
      launchContainedExpectingRejection(clean).rejectedBeforeFork;
  test_seam::setNextExecutableInspectionFault(
      test_seam::ExecutableInspectionFault::InspectionError);
  const bool injectedError =
      launchContainedExpectingRejection(clean).rejectedBeforeFork;
  expect(injectedCapability,
         "t-r2-03-4: a reported capability attribute is rejected before fork");
  expect(injectedError,
         "t-r2-03-4: an unexpected inspection failure is never treated as eligible");
  const bool missingRejected =
      launchContainedExpectingRejection(directory + "/missing-helper")
          .rejectedBeforeFork;
  expect(missingRejected,
         "t-r2-03-4: an executable that cannot be inspected is rejected before fork");

  for (const std::string& file : {clean, setuid, setgid, capability}) {
    unlink(file.c_str());
  }
  rmdir(directory.c_str());
  report(std::string("t-r2-03-4 eligible-contained-ok=") +
         yesNo(cleanResult.started && cleanResult.exchanged) +
         " setuid-rejected=" + (setuidApplied ? yesNo(setuidRejected) : "skipped") +
         " setuid-legacy-unchanged=" + (setuidApplied ? yesNo(setuidLegacyOk) : "skipped") +
         " setgid-rejected=" + (setgidApplied ? yesNo(setgidRejected) : "skipped") +
         " capability-xattr-rejected=" +
         (capabilitySet == 0 ? yesNo(capabilityRejected) : "skipped") +
         " injected-capability-rejected=" + yesNo(injectedCapability) +
         " injected-inspection-error-rejected=" + yesNo(injectedError) +
         " uninspectable-rejected=" + yesNo(missingRejected));
}

// ---------------------------------------------------------------------------
// containment-parent-exit: T-R2-03-5. The harness becomes a child subreaper,
// starts an intermediate process (this executable, freshly exec'd) that
// launches a blocked helper, SIGKILLs the intermediate, and observes the
// orphaned helper, which is reparented to the harness.
// ---------------------------------------------------------------------------
constexpr int kIntermediateBlockMs = 30000;

int runIntermediate(const std::string& helperPath, const std::string& mode,
                    const std::string& reportFdText) {
  gHelperPath = helperPath;
  markInheritedDescriptorsCloseOnExec();
  registry().disableAutoWorkerForTest();
  const int reportFd = std::atoi(reportFdText.c_str());
  HelperSessionConfig config = helperConfig(CleanupLane::Face, false,
                                            {"--session-native-block"});
  config.launchContainment = mode == "contained"
                                 ? HelperLaunchContainment::LinuxParentDeathSignal
                                 : HelperLaunchContainment::None;
  HelperProcessSession session(config);
  long long pid = session.start() ? session.testOnlyRetainedChildPid() : -1;
  const ssize_t written = write(reportFd, &pid, sizeof(pid));
  close(reportFd);
  if (written != static_cast<ssize_t>(sizeof(pid)) || pid <= 0) {
    return 1;
  }
  // Wait to be killed by the harness; bounded so this can never linger.
  const auto deadline = std::chrono::steady_clock::now() +
                        std::chrono::milliseconds(kIntermediateBlockMs);
  while (std::chrono::steady_clock::now() < deadline) {
    std::this_thread::sleep_for(std::chrono::milliseconds(50));
  }
  return 1;
}

enum class ReapResult { Reaped, NotYet, Error };

// Reaps `pid` if it has exited and is (by now) a child of this process.
ReapResult tryReapOrphan(pid_t pid, int& status) {
  const pid_t result = waitpid(pid, &status, WNOHANG);
  if (result == pid) {
    return ReapResult::Reaped;
  }
  if (result == 0 || (result < 0 && (errno == ECHILD || errno == EINTR))) {
    return ReapResult::NotYet;  // still running, or not yet reparented
  }
  return ReapResult::Error;
}

void caseContainmentParentExit() {
  if (prctl(PR_SET_CHILD_SUBREAPER, 1UL, 0UL, 0UL, 0UL) != 0) {
    expect(false, "t-r2-03-5: the harness could become a child subreaper");
    return;
  }
  for (const bool contained : {true, false}) {
    const std::string mode = contained ? "contained" : "uncontained";
    int reportPipe[2] = {-1, -1};
    if (pipe(reportPipe) != 0) {  // write end inherited by the intermediate
      expect(false, "t-r2-03-5: report pipe");
      return;
    }
    fcntl(reportPipe[0], F_SETFD, FD_CLOEXEC);
    const std::string fdText = std::to_string(reportPipe[1]);
    std::vector<std::string> arguments = {"lvk-helper-posix-launch-smoke",
                                          gHelperPath, "--containment-intermediate",
                                          mode, fdText};
    std::vector<char*> argv;
    for (std::string& argument : arguments) {
      argv.push_back(argument.data());
    }
    argv.push_back(nullptr);
    const pid_t intermediate = fork();
    if (intermediate == 0) {
      execv("/proc/self/exe", argv.data());
      _exit(127);
    }
    close(reportPipe[1]);
    long long helperPid = -1;
    bool reported = false;
    if (intermediate > 0) {
      struct pollfd pfd{};
      pfd.fd = reportPipe[0];
      pfd.events = POLLIN;
      if (poll(&pfd, 1, 15000) == 1) {
        reported = read(reportPipe[0], &helperPid, sizeof(helperPid)) ==
                   static_cast<ssize_t>(sizeof(helperPid));
      }
    }
    close(reportPipe[0]);
    expect(intermediate > 0 && reported && helperPid > 0,
           "t-r2-03-5 " + mode + ": the intermediate launched the helper");
    if (intermediate > 0) {
      kill(intermediate, SIGKILL);
      int status = 0;
      const auto deadline =
          std::chrono::steady_clock::now() + std::chrono::milliseconds(5000);
      while (waitpid(intermediate, &status, WNOHANG) == 0 &&
             std::chrono::steady_clock::now() < deadline) {
        std::this_thread::sleep_for(std::chrono::milliseconds(2));
      }
    }
    if (!reported || helperPid <= 0) {
      continue;
    }
    const pid_t helper = static_cast<pid_t>(helperPid);
    const auto killedAt = std::chrono::steady_clock::now();
    bool reaped = false;
    int status = 0;
    while (elapsedMs(killedAt) < 2000) {
      const ReapResult result = tryReapOrphan(helper, status);
      if (result == ReapResult::Reaped) {
        reaped = true;
        break;
      }
      if (result == ReapResult::Error) {
        break;
      }
      std::this_thread::sleep_for(std::chrono::milliseconds(5));
    }
    const long long observedMs = elapsedMs(killedAt);
    const bool bySigkill = reaped && WIFSIGNALED(status) && WTERMSIG(status) == SIGKILL;
    if (contained) {
      expect(reaped && bySigkill,
             "t-r2-03-5 contained: the helper is killed and reaped by the "
             "harness within 2 s of the parent's SIGKILL");
    } else {
      expect(!reaped,
             "t-r2-03-5 uncontained: a default helper outlives its parent "
             "(control)");
      // Fixture cleanup: the orphan is now this harness's child.
      kill(helper, SIGKILL);
      const auto cleanupDeadline =
          std::chrono::steady_clock::now() + std::chrono::milliseconds(5000);
      while (std::chrono::steady_clock::now() < cleanupDeadline) {
        if (tryReapOrphan(helper, status) != ReapResult::NotYet) {
          break;
        }
        std::this_thread::sleep_for(std::chrono::milliseconds(5));
      }
    }
    report("t-r2-03-5 " + mode + " helper-reaped-within-2000ms=" + yesNo(reaped) +
           " by-sigkill=" + yesNo(bySigkill) + " observed-ms=" +
           std::to_string(observedMs));
  }
  prctl(PR_SET_CHILD_SUBREAPER, 0UL, 0UL, 0UL, 0UL);
}
#endif  // __linux__
#endif  // !_WIN32

// ---------------------------------------------------------------------------
// containment-policy: A11, A16 (also on Windows).
// ---------------------------------------------------------------------------
void caseContainmentPolicy() {
  // Out-of-range value: malformed configuration, no launch.
  {
    HelperSessionConfig config = helperConfig(CleanupLane::Face, false);
    config.launchContainment = static_cast<HelperLaunchContainment>(7);
    const Counters before = counters();
    HelperProcessSession session(config);
    expect(!session.start(), "a16: an out-of-range containment value fails closed");
    expect(session.lastDiagnostic() == HelperDiagnosticCategory::MalformedMessage,
           "a16: an out-of-range containment value is MalformedMessage");
    expect(!session.testOnlyDirectlyOwnsChild() &&
               counters().forkAttempts == before.forkAttempts,
           "a16: no child was created");
    session.stop();
  }
  // Requested containment.
  bool containedOk = false;
  {
    HelperSessionConfig config = helperConfig(CleanupLane::UpperBody, false);
    config.launchContainment = HelperLaunchContainment::LinuxParentDeathSignal;
    const Counters before = counters();
    HelperProcessSession session(config);
    const bool started = session.start();
#if defined(__linux__)
    containedOk = started && exchangeOnce(session, false, 1) &&
                  counters().containedLaunches - before.containedLaunches == 1;
    expect(containedOk, "a16: Linux honors the containment request");
#else
    containedOk = !started &&
                  session.lastDiagnostic() == HelperDiagnosticCategory::LaunchFailure &&
                  !session.testOnlyDirectlyOwnsChild() &&
                  !session.testOnlyHasPreparedChildFallback();
    expect(containedOk,
           "a16: an unavailable containment request fails closed before any "
           "child (never downgraded)");
#endif
    session.stop();
  }
  // Default policy: unchanged lifecycle, never contained.
  const Counters before = counters();
  const auto legacy = runLifecycle(helperConfig(CleanupLane::Face, true), 1);
  expect(legacy.started && legacy.exchanged && legacy.stoppedCleanly,
         "a11: the default policy keeps the existing lifecycle");
  expect(counters().containedLaunches == before.containedLaunches,
         "a11: a default session never arms containment");
  expect(pumpUntilEmpty(3000) == 0 && childReservations() == 0,
         "a16: no registry entry or reservation remains");
  report(std::string("a11-a16 out-of-range=malformed contained=") +
#if defined(__linux__)
         (containedOk ? "honored" : "failed") +
#else
         (containedOk ? "unavailable-fails-closed" : "failed") +
#endif
         " default-unchanged=" + yesNo(legacy.started && legacy.exchanged));
}

struct CaseEntry {
  const char* name;
  void (*run)();
};

const CaseEntry kCases[] = {
    {"containment-policy", caseContainmentPolicy},
#ifndef _WIN32
    {"plan", casePlan},
    {"concurrent-fd-inheritance", caseConcurrentFdInheritance},
    {"concurrent-exit-isolation", caseConcurrentExitIsolation},
    {"allocator-contention", caseAllocatorContention},
    {"concurrent-failure-isolation", caseConcurrentFailureIsolation},
    {"launch-serialization", caseLaunchSerialization},
    {"descriptor-failure", caseDescriptorFailure},
    {"low-descriptors", caseLowDescriptors},
    {"termination-outcomes", caseTerminationOutcomes},
#if defined(__linux__)
    {"containment-setup-failure", caseContainmentSetupFailure},
    {"containment-parent-mismatch", caseContainmentParentMismatch},
    {"containment-thread-lifetime", caseContainmentThreadLifetime},
    {"containment-credentials", caseContainmentCredentials},
    {"containment-parent-exit", caseContainmentParentExit},
#endif
#endif
};

}  // namespace

int main(int argc, char** argv) {
#if defined(__linux__)
  if (argc == 5 && std::string(argv[2]) == "--containment-intermediate") {
    return runIntermediate(argv[1], argv[3], argv[4]);
  }
#endif
  if (argc != 4 || std::string(argv[2]) != "--case") {
    std::cerr << "[helper-posix-launch-smoke] usage: "
                 "lvk-helper-posix-launch-smoke <synthetic-helper> --case <name>\n";
    return 2;
  }
  gHelperPath = argv[1];
  const std::string name = argv[3];
  const CaseEntry* selected = nullptr;
  for (const CaseEntry& entry : kCases) {
    if (name == entry.name) {
      selected = &entry;
    }
  }
  if (selected == nullptr) {
    std::cout << "[posix-launch] case=" << name << " result=unsupported\n";
    return 2;
  }
#ifndef _WIN32
  markInheritedDescriptorsCloseOnExec();
#endif
  // Deterministic registry: entries resolve only through explicit pump().
  registry().disableAutoWorkerForTest();
  selected->run();
  expect(pumpUntilEmpty(5000) == 0, "teardown: the cleanup registry is empty");
  const bool ok = gFailures.load() == 0;
  report("case=" + name + " result=" + (ok ? "ok" : "failed"));
  return ok ? 0 : 1;
}
