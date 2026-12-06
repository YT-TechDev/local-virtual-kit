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

// E0b-R2 (F05): T-R2-03-5's single absolute deadline. The decision compares
// monotonic time points; whole milliseconds are only ever reported.
constexpr int kParentExitDeadlineMs = 2000;
using SteadyPoint = std::chrono::steady_clock::time_point;

// True only when a completion was observed, at or before the deadline.
bool completedByDeadline(const std::optional<SteadyPoint>& completedAt,
                         SteadyPoint deadline) {
  return completedAt.has_value() && *completedAt <= deadline;
}

// Whole milliseconds from `from` to `to`, truncated. Reporting only.
long long reportedMs(SteadyPoint from, SteadyPoint to) {
  return std::chrono::duration_cast<std::chrono::milliseconds>(to - from)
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

// Observes a direct child's exit without reaping it (WNOWAIT). code is the
// exit status for a normal exit, -1 otherwise.
struct ExitObservation {
  bool exited = false;
  bool error = false;
  int code = -1;
};

ExitObservation observeExit(long long pidValue, int waitMs) {
  ExitObservation observation;
  if (pidValue <= 0) {
    observation.error = true;
    return observation;
  }
  const auto deadline =
      std::chrono::steady_clock::now() + std::chrono::milliseconds(waitMs);
  while (true) {
    siginfo_t info{};
    const int result = waitid(P_PID, static_cast<id_t>(pidValue), &info,
                              WEXITED | WNOHANG | WNOWAIT);
    if (result == 0 && info.si_pid == static_cast<pid_t>(pidValue)) {
      observation.exited = true;
      observation.code = info.si_code == CLD_EXITED ? info.si_status : -1;
      return observation;
    }
    if (result != 0 && errno != EINTR) {
      observation.error = true;
      return observation;
    }
    if (std::chrono::steady_clock::now() >= deadline) {
      return observation;
    }
    std::this_thread::sleep_for(std::chrono::milliseconds(5));
  }
}

const char* dispositionLabel(HelperChildCleanupDisposition disposition) {
  return lvk::tracker::helperChildCleanupDispositionLabel(disposition);
}

// A missing executable: fork succeeds, execv() fails in the child, and the
// child reports ENOENT through the exec-status pipe (a post-fork failure).
HelperSessionConfig missingExecutableConfig() {
  HelperSessionConfig config = helperConfig(CleanupLane::UpperBody, false);
  config.executablePath = gHelperPath + ".lvk-e0b-r1-missing";
  return config;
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
// concurrent-exit-isolation: T-F03-2 (E0b-R1 F04). The exiting helper reads
// the request and then exits (normally, or by SIGKILL), so the parent is
// already in the result wait. One interval starts at the request (the exit
// trigger) and must end, within resultTimeoutMs, with ChildExit decided in
// the stdout read path after a zero-byte read -- not after a read error and
// not after a failed request write. A negative control retains a copy of the
// helper's stdout writer and must be rejected by the same detector.
// ---------------------------------------------------------------------------
constexpr int kExitIsolationIterations = 20;

struct EofObservation {
  bool requestWritten = false;    // no request-write failure
  bool readPathChildExit = false; // ChildExit decided at stdout EOF
  bool zeroByteEof = false;       // stdout ended with read() == 0
  bool readError = false;         // stdout ended with a read error
  long long observedMs = 0;       // from the request to the outcome
  HelperDiagnosticCategory diagnostic = HelperDiagnosticCategory::None;
  bool accepted(int resultTimeoutMs) const {
    return requestWritten && readPathChildExit && zeroByteEof && !readError &&
           diagnostic == HelperDiagnosticCategory::ChildExit &&
           observedMs < resultTimeoutMs;
  }
};

EofObservation observeExitDuringResultWait(HelperProcessSession& session,
                                           long long ts) {
  EofObservation observation;
  const Counters before = counters();
  const auto trigger = std::chrono::steady_clock::now();
  const bool ok = session.track(ts).ok;
  observation.observedMs = elapsedMs(trigger);
  const Counters after = counters();
  observation.diagnostic = ok ? HelperDiagnosticCategory::None
                              : session.lastDiagnostic();
  observation.requestWritten =
      after.requestWriteFailures == before.requestWriteFailures;
  observation.readPathChildExit =
      !ok && after.readPathChildExits - before.readPathChildExits == 1;
  observation.zeroByteEof =
      after.stdoutZeroByteEof - before.stdoutZeroByteEof == 1;
  observation.readError = after.stdoutReadErrorEof != before.stdoutReadErrorEof;
  return observation;
}

void caseConcurrentExitIsolation() {
  const int resultTimeoutMs = 2000;
  int accepted = 0;
  int zeroByte = 0;
  int readErrors = 0;
  int writeFailures = 0;
  int healthyLaneOk = 0;
  int released = 0;
  long long maxObservedMs = 0;

  const auto exitingConfig = [&](bool killVariant) {
    HelperSessionConfig config = helperConfig(
        CleanupLane::UpperBody, false,
        {killVariant ? "--session-kill-on-request"
                     : "--session-exit-on-request"});
    config.resultTimeoutMs = resultTimeoutMs;
    return config;
  };

  for (int iteration = 0; iteration < 2 * kExitIsolationIterations; ++iteration) {
    const bool killVariant = iteration >= kExitIsolationIterations;
    HelperProcessSession pose(exitingConfig(killVariant));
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
    const EofObservation observation =
        observeExitDuringResultWait(pose, iteration + 1);
    accepted += observation.accepted(resultTimeoutMs) ? 1 : 0;
    zeroByte += observation.zeroByteEof ? 1 : 0;
    readErrors += observation.readError ? 1 : 0;
    writeFailures += observation.requestWritten ? 0 : 1;
    maxObservedMs = observation.observedMs > maxObservedMs
                        ? observation.observedMs
                        : maxObservedMs;
    expect(observation.requestWritten,
           "t-f03-2: the request was written (no stdin write failure)");
    expect(observation.zeroByteEof && !observation.readError,
           "t-f03-2: stdout ended with a zero-byte read, not a read error");
    expect(observation.readPathChildExit &&
               observation.diagnostic == HelperDiagnosticCategory::ChildExit,
           "t-f03-2: ChildExit was decided in the stdout read path");
    expect(observation.observedMs < resultTimeoutMs,
           "t-f03-2: EOF was observed within resultTimeoutMs of the request");
    const bool faceOk = exchangeOnce(face, true, iteration + 1);
    healthyLaneOk += faceOk ? 1 : 0;
    expect(faceOk, "t-f03-2: the other lane's helper is unaffected");
    const auto disposition = pose.resolveChildCleanup();
    released += disposition == HelperChildCleanupDisposition::ConfirmedRelease
                    ? 1
                    : 0;
    expect(disposition == HelperChildCleanupDisposition::ConfirmedRelease,
           "t-f03-2: the exited helper is reaped (ConfirmedRelease)");
    face.stop();
    expect(face.shutdownDiagnostic() == HelperDiagnosticCategory::None,
           "t-f03-2: the healthy helper stops cleanly");
  }

  // Negative control: a retained stdout writer prevents EOF; the detector
  // above must reject the observation.
  bool controlDetected = false;
  bool controlReleased = false;
  HelperDiagnosticCategory controlDiagnostic = HelperDiagnosticCategory::None;
  {
    HelperProcessSession pose(exitingConfig(false));
    test_seam::setRetainNextChildStdoutWriter(CleanupLane::UpperBody);
    expect(pose.start(), "t-f03-2 control: the helper starts");
    const EofObservation control = observeExitDuringResultWait(pose, 1);
    controlDiagnostic = control.diagnostic;
    controlDetected = !control.accepted(resultTimeoutMs) && !control.zeroByteEof;
    expect(controlDetected,
           "t-f03-2 control: a retained stdout writer is rejected by the EOF "
           "detector");
    controlReleased = test_seam::releaseRetainedChildStdoutWriter();
    expect(controlReleased,
           "t-f03-2 control: the retained writer existed and was closed");
    expect(pose.resolveChildCleanup() ==
               HelperChildCleanupDisposition::ConfirmedRelease,
           "t-f03-2 control: the helper is reaped");
  }

  expect(pumpUntilEmpty(3000) == 0 && childReservations() == 0 &&
             pidClaimCount() == 0,
         "t-f03-2: no registry entry, reservation, or pid claim remains");
  const int total = 2 * kExitIsolationIterations;
  report("t-f03-2 iterations=" + std::to_string(total) +
         " exit-on-request=" + std::to_string(kExitIsolationIterations) +
         " sigkill-on-request=" + std::to_string(kExitIsolationIterations) +
         " accepted=" + std::to_string(accepted) +
         " zero-byte-eof=" + std::to_string(zeroByte) +
         " read-errors=" + std::to_string(readErrors) +
         " request-write-failures=" + std::to_string(writeFailures) +
         " healthy-lane-ok=" + std::to_string(healthyLaneOk) +
         " confirmed-release=" + std::to_string(released) +
         " result-timeout-ms=" + std::to_string(resultTimeoutMs) +
         " max-observed-ms=" + std::to_string(maxObservedMs));
  report(std::string("t-f03-2 retained-writer-control control-detected=") +
         yesNo(controlDetected) + " diagnostic=" +
         lvk::tracker::helperDiagnosticCategoryLabel(controlDiagnostic) +
         " writer-released=" + yesNo(controlReleased));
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
// ---------------------------------------------------------------------------
// launch-disposition: E0b-R1 F01. How a failed start resolves its child, as
// reported by resolveChildCleanup(), before fork and after fork.
// ---------------------------------------------------------------------------
void caseLaunchDisposition() {
  const auto clean = [](const std::string& id) {
    expect(pumpUntilEmpty(3000) == 0 && childReservations() == 0 &&
               pidClaimCount() == 0,
           "f01 " + id + ": no registry entry, reservation, or pid claim remains");
  };
  std::string line = "f01";

  // (a) Failure before fork: no child, NotApplicable.
  {
    const Counters before = counters();
    test_seam::setForceNextPidClaimPreparationFailureForLane(CleanupLane::UpperBody);
    HelperProcessSession session(helperConfig(CleanupLane::UpperBody, false));
    const bool started = session.start();
    const Counters after = counters();
    const auto first = session.resolveChildCleanup();
    const auto second = session.resolveChildCleanup();
    expect(!started && session.lastDiagnostic() == HelperDiagnosticCategory::LaunchFailure,
           "f01 before-fork: fails with LaunchFailure");
    expect(after.forkAttempts == before.forkAttempts, "f01 before-fork: no fork");
    expect(first == HelperChildCleanupDisposition::NotApplicable && second == first,
           "f01 before-fork: NotApplicable (no child was created), stable");
    clean("before-fork");
    line += std::string(" before-fork=") + dispositionLabel(first);
  }

  // (b) Post-fork failure, confirmed reap: ConfirmedRelease.
  {
    const Counters before = counters();
    HelperProcessSession session(missingExecutableConfig());
    const bool started = session.start();
    const Counters after = counters();
    const bool owns = session.testOnlyDirectlyOwnsChild();
    const auto first = session.resolveChildCleanup();
    const auto second = session.resolveChildCleanup();
    expect(!started && session.lastDiagnostic() == HelperDiagnosticCategory::LaunchFailure,
           "f01 released: fails with LaunchFailure");
    expect(after.execChildReportedFailure - before.execChildReportedFailure == 1,
           "f01 released: the child reported its exec failure");
    expect(after.launchFailuresReleased - before.launchFailuresReleased == 1 && !owns,
           "f01 released: the reap was confirmed and nothing is retained");
    expect(first == HelperChildCleanupDisposition::ConfirmedRelease && second == first,
           "f01 released: ConfirmedRelease, stable across repeated resolution");
    clean("released");
    line += std::string(" released=") + dispositionLabel(first);
  }

  // (c) Post-fork failure, confirmed registry transfer.
  {
    const Counters before = counters();
    test_seam::setForceNextChildCleanupTimeout(true);
    HelperProcessSession session(missingExecutableConfig());
    const bool started = session.start();
    const Counters after = counters();
    const auto first = session.resolveChildCleanup();
    const auto second = session.resolveChildCleanup();
    expect(!started && session.lastDiagnostic() == HelperDiagnosticCategory::LaunchFailure,
           "f01 transferred: fails with LaunchFailure");
    expect(after.launchFailuresTransferred - before.launchFailuresTransferred == 1 &&
               pendingCount() == 1 && !session.testOnlyDirectlyOwnsChild(),
           "f01 transferred: the commit was confirmed and the registry owns the child");
    expect(first == HelperChildCleanupDisposition::DeferredRegistryTransfer &&
               second == first,
           "f01 transferred: DeferredRegistryTransfer, stable");
    clean("transferred");
    line += std::string(" transferred=") + dispositionLabel(first);
  }

  // (d) Post-fork failure, commit not confirmed: Unknown.
  {
    const Counters before = counters();
    test_seam::setForceNextChildCleanupTimeout(true);
    test_seam::setNextRegistryTransferFault(test_seam::RegistryTransferFault::CommitUnconfirmed);
    HelperProcessSession session(missingExecutableConfig());
    const bool started = session.start();
    const Counters after = counters();
    const auto first = session.resolveChildCleanup();
    const auto second = session.resolveChildCleanup();
    expect(!started && session.lastDiagnostic() == HelperDiagnosticCategory::LaunchFailure,
           "f01 unconfirmed: fails with LaunchFailure");
    expect(after.launchFailuresUnconfirmed - before.launchFailuresUnconfirmed == 1 &&
               after.launchFailuresTransferred == before.launchFailuresTransferred,
           "f01 unconfirmed: an unconfirmed transfer is not counted as committed");
    expect(first == HelperChildCleanupDisposition::Unknown && second == first,
           "f01 unconfirmed: Unknown, never DeferredRegistryTransfer or ConfirmedRelease");
    clean("unconfirmed");
    line += std::string(" unconfirmed=") + dispositionLabel(first);
  }

  // (e) Post-fork failure, claim unavailable: the session stays sole owner
  // and its own stop() resolves the (already signalled) child. ClaimUnavailable
  // is the intact-node seam model; the actual missing claim node is covered,
  // including its unresolved permanent failure, by ownership-resolution.
  {
    const Counters before = counters();
    test_seam::setForceNextChildCleanupTimeout(true);
    test_seam::setNextRegistryTransferFault(test_seam::RegistryTransferFault::ClaimUnavailable);
    HelperProcessSession session(missingExecutableConfig());
    const bool started = session.start();
    const Counters after = counters();
    const bool owns = session.testOnlyDirectlyOwnsChild();
    const bool committed = pendingCount() != 0;
    const auto first = session.resolveChildCleanup();
    const auto second = session.resolveChildCleanup();
    expect(!started && session.lastDiagnostic() == HelperDiagnosticCategory::LaunchFailure,
           "f01 retained: fails with LaunchFailure");
    expect(after.launchFailuresRetained - before.launchFailuresRetained == 1 && owns &&
               !committed,
           "f01 retained: the session is the child's sole owner; nothing committed");
    expect(first == HelperChildCleanupDisposition::ConfirmedRelease && second == first &&
               !session.testOnlyDirectlyOwnsChild(),
           "f01 retained: stop() confirmed the release, stable");
    clean("retained");
    line += std::string(" retained-intact-node-model=") + dispositionLabel(first);
  }

  // (f) Destruction after a failed start, with no explicit resolution.
  {
    {
      test_seam::setForceNextChildCleanupTimeout(true);
      test_seam::setNextRegistryTransferFault(test_seam::RegistryTransferFault::ClaimUnavailable);
      HelperProcessSession session(missingExecutableConfig());
      expect(!session.start() && session.testOnlyDirectlyOwnsChild(),
             "f01 destruction: a retained child before destruction");
    }
    expect(pendingCount() == 0 && childReservations() == 0 && pidClaimCount() == 0,
           "f01 destruction: the destructor resolved the retained child");
    {
      test_seam::setForceNextChildCleanupTimeout(true);
      HelperProcessSession session(missingExecutableConfig());
      expect(!session.start() && pendingCount() == 1,
             "f01 destruction: a transferred child before destruction");
    }
    clean("destruction");
    line += " destruction-resolved=yes";
  }
  report(line);
}

// ---------------------------------------------------------------------------
// notification-delivery: E0b-R1 F02. The child's failure notification under
// interruption, short writes, and permanent failure. A missing executable
// makes execv() fail in the child (ENOENT).
// ---------------------------------------------------------------------------
struct NotificationRun {
  bool started = false;
  bool failedState = false;
  HelperDiagnosticCategory diagnostic = HelperDiagnosticCategory::None;
  long long reported = 0;
  long long ambiguous = 0;
  long long noFailureReported = 0;
  bool retained = false;
  ExitObservation exit;
  HelperChildCleanupDisposition disposition =
      HelperChildCleanupDisposition::NotApplicable;
};

NotificationRun runNotification(test_seam::ChildNotificationFault fault) {
  NotificationRun run;
  const Counters before = counters();
  test_seam::setNextChildNotificationFault(fault, CleanupLane::UpperBody);
  HelperProcessSession session(missingExecutableConfig());
  run.started = session.start();
  const Counters after = counters();
  run.failedState = session.state() == HelperSessionState::Failed;
  run.diagnostic = session.lastDiagnostic();
  run.reported = after.execChildReportedFailure - before.execChildReportedFailure;
  run.ambiguous = after.execAmbiguous - before.execAmbiguous;
  run.noFailureReported = after.execNoFailureReported - before.execNoFailureReported;
  run.retained = session.testOnlyDirectlyOwnsChild();
  if (run.retained) {
    run.exit = observeExit(session.testOnlyRetainedChildPid(), 2000);
  }
  run.disposition = session.resolveChildCleanup();
  return run;
}

void caseNotificationDelivery() {
  using Fault = test_seam::ChildNotificationFault;
  struct Expected {
    Fault fault;
    const char* id;
    enum { Reported, Ambiguous, Undelivered } kind;
  };
  const Expected cases[] = {
      {Fault::None, "complete", Expected::Reported},
      {Fault::InterruptFirstAttempt, "interrupted-then-complete", Expected::Reported},
      {Fault::ShortFirstWrite, "short-then-complete", Expected::Reported},
      {Fault::ShortWriteThenFailure, "short-then-failure", Expected::Ambiguous},
      {Fault::PermanentFailure, "permanent-failure", Expected::Undelivered},
      {Fault::InterruptEveryAttempt, "interrupt-bound-exhausted", Expected::Undelivered},
  };
  for (const Expected& entry : cases) {
    const std::string id = std::string("f02 ") + entry.id;
    const NotificationRun run = runNotification(entry.fault);
    expect(!run.started && run.failedState,
           id + ": the launch never becomes a started session");
    expect(run.disposition == HelperChildCleanupDisposition::ConfirmedRelease,
           id + ": the child is reaped (ConfirmedRelease)");
    switch (entry.kind) {
      case Expected::Reported:
        expect(run.reported == 1 && run.ambiguous == 0 && run.noFailureReported == 0,
               id + ": the complete notification is classified ChildReportedFailure");
        expect(run.diagnostic == HelperDiagnosticCategory::LaunchFailure,
               id + ": LaunchFailure");
        break;
      case Expected::Ambiguous:
        expect(run.ambiguous == 1 && run.reported == 0 && run.noFailureReported == 0,
               id + ": an incomplete notification is Ambiguous");
        expect(run.diagnostic == HelperDiagnosticCategory::LaunchFailure,
               id + ": LaunchFailure");
        break;
      case Expected::Undelivered:
        expect(run.noFailureReported == 1 && run.reported == 0 && run.ambiguous == 0,
               id + ": an undelivered notification is only NoFailureReported");
        expect(run.diagnostic == HelperDiagnosticCategory::ChildExit,
               id + ": the READY handshake fails it (ChildExit), never Ready");
        expect(run.retained && run.exit.exited && run.exit.code == 126,
               id + ": the child recorded the undelivered notification (exit 126)");
        break;
    }
    report(id + " started=" + yesNo(run.started) +
           " child-reported=" + std::to_string(run.reported) +
           " ambiguous=" + std::to_string(run.ambiguous) +
           " no-failure-reported=" + std::to_string(run.noFailureReported) +
           " diagnostic=" + lvk::tracker::helperDiagnosticCategoryLabel(run.diagnostic) +
           " child-exit-code=" + (run.retained && run.exit.exited ? std::to_string(run.exit.code) : std::string("not-observed")) +
           " disposition=" + dispositionLabel(run.disposition));
  }
  expect(pumpUntilEmpty(3000) == 0 && childReservations() == 0 &&
             pidClaimCount() == 0,
         "f02: no registry entry, reservation, or pid claim remains");
}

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

// ---------------------------------------------------------------------------
// ownership-resolution: E0b-R2 R2-O01..O08. A launch that fails after fork
// (exec-status injection) while its child is alive (a failed termination
// request) and whose registry transfer does not commit: the session keeps
// sole direct ownership (OD-E0b-R2-01). Two models:
//   missing-node: the actual invariant breach (MissingClaimNode). The real
//                 activateClaim() reports NoPreparedNode now and for every
//                 later transfer, so only a confirmed reap can resolve it.
//   intact-node:  ClaimUnavailable, a seam-only temporary rejection with the
//                 prepared node intact (production cannot produce it); a later
//                 transfer can commit.
// Outcomes the existing architecture cannot resolve are reported on
// "unresolved=" lines, never as a pass; their assertions cover only what does
// hold (honest Unknown, no false commit, no second owner) and the fixture
// then kills and reaps the abandoned child itself.
// ---------------------------------------------------------------------------
struct OwnershipAccounting {
  std::size_t pending = 0;
  std::size_t reservations = 0;
  std::size_t claims = 0;
  std::size_t lanePending = 0;
  std::size_t laneReservations = 0;
  bool valid = false;
};

OwnershipAccounting ownershipAccounting() {
  OwnershipAccounting account;
  account.pending = pendingCount();
  account.reservations = childReservations();
  account.claims = pidClaimCount();
  const auto snapshot = registry().snapshotForTest();
  const auto& lane =
      snapshot.lanes[static_cast<std::size_t>(CleanupLane::UpperBody)];
  account.lanePending = lane.pendingChildren;
  account.laneReservations = lane.childReservations;
  account.valid = snapshot.valid;
  return account;
}

bool accountingIs(const OwnershipAccounting& account, std::size_t pending,
                  std::size_t reservations, std::size_t claims) {
  return account.valid && account.pending == pending &&
         account.reservations == reservations && account.claims == claims &&
         account.lanePending == pending &&
         account.laneReservations == reservations;
}

std::string accountingText(const OwnershipAccounting& account) {
  return "pending=" + std::to_string(account.pending) +
         " reservations=" + std::to_string(account.reservations) +
         " claims=" + std::to_string(account.claims) +
         " lane-consistent=" +
         yesNo(account.valid && account.lanePending == account.pending &&
               account.laneReservations == account.reservations);
}

// Starts a blocking UpperBody helper whose launch fails after fork with the
// child alive, and whose launch-time transfer is rejected by `fault`.
bool startRetained(HelperProcessSession& session,
                   test_seam::RegistryTransferFault fault) {
  test_seam::setNextExecStatusInjection(test_seam::ExecStatusInjection::HardError);
  test_seam::setForceNextChildTerminateFailure(true);
  test_seam::setNextRegistryTransferFault(fault);
  const bool started = session.start();
  return !started &&
         session.lastDiagnostic() == HelperDiagnosticCategory::LaunchFailure &&
         session.testOnlyDirectlyOwnsChild();
}

// After the session and registry are done: "released" when the child is no
// longer this process's child (already reaped by its owner); otherwise the
// fixture kills it and reaps it, bounded ("fixture-reaped" or "fixture-failed").
std::string settleFixtureChild(long long pidValue) {
  if (pidValue <= 0) {
    return "none";
  }
  const pid_t pid = static_cast<pid_t>(pidValue);
  int status = 0;
  const pid_t probe = waitpid(pid, &status, WNOHANG);
  if (probe < 0 && errno == ECHILD) {
    return "released";
  }
  if (probe == pid) {
    return "fixture-reaped";  // an unowned zombie, reaped by the fixture
  }
  kill(pid, SIGKILL);
  const auto deadline =
      std::chrono::steady_clock::now() + std::chrono::milliseconds(5000);
  while (std::chrono::steady_clock::now() < deadline) {
    const pid_t result = waitpid(pid, &status, WNOHANG);
    if (result == pid) {
      return "fixture-reaped";
    }
    if (result < 0 && errno != EINTR) {
      return "fixture-failed";
    }
    std::this_thread::sleep_for(std::chrono::milliseconds(5));
  }
  return "fixture-failed";
}

void caseOwnershipResolution() {
  using Fault = test_seam::RegistryTransferFault;
  using Disposition = HelperChildCleanupDisposition;
  const auto modelFault = [](bool missingNode) {
    return missingNode ? Fault::MissingClaimNode : Fault::ClaimUnavailable;
  };
  const auto modelName = [](bool missingNode) {
    return std::string(missingNode ? "missing-node" : "intact-node");
  };
  bool stableEverywhere = true;
  int unresolved = 0;

  // R2-O01 / O05 / O07: initial transfer failure, then a confirmed release.
  for (const bool missingNode : {true, false}) {
    const std::string id = "r2-o01 " + modelName(missingNode);
    long long pid = -1;
    Disposition first = Disposition::NotApplicable;
    bool stable = false;
    OwnershipAccounting retained;
    OwnershipAccounting after;
    {
      HelperProcessSession session(blockingConfig(CleanupLane::UpperBody, false));
      const Counters before = counters();
      expect(startRetained(session, modelFault(missingNode)),
             id + ": the failed launch retained the live child");
      pid = session.testOnlyRetainedChildPid();
      retained = ownershipAccounting();
      expect(counters().launchFailuresRetained - before.launchFailuresRetained == 1,
             id + ": counted as retained, never as transferred");
      expect(accountingIs(retained, 0, 1, 0) && session.testOnlyHasPreparedChildFallback(),
             "r2-o07 " + modelName(missingNode) +
                 ": while retained, the session holds the child's reservation "
                 "(no commit, no claim)");
      first = session.resolveChildCleanup();
      const Disposition second = session.resolveChildCleanup();
      const Disposition third = session.resolveChildCleanup();
      stable = second == first && third == first;
      expect(first == Disposition::ConfirmedRelease && stable &&
                 !session.testOnlyDirectlyOwnsChild(),
             id + ": ConfirmedRelease after the retained child was reaped, stable");
      after = ownershipAccounting();
    }
    stableEverywhere = stableEverywhere && stable;
    expect(accountingIs(after, 0, 0, 0),
           "r2-o07 " + modelName(missingNode) +
               ": a confirmed release leaves no entry, reservation, or claim");
    const std::string fixture = settleFixtureChild(pid);
    expect(fixture == "released", id + ": the session itself reaped the child");
    report(id + " disposition=" + dispositionLabel(first) +
           " retained-" + accountingText(retained) + " final-" +
           accountingText(after) + " fixture=" + fixture);
  }

  // R2-O02 / O07: initial transfer failure, then a confirmed durable transfer.
  // Only the intact-node model can commit later; with the missing node the
  // later transfer is impossible (R2-O03).
  {
    const std::string id = "r2-o02 intact-node";
    long long pid = -1;
    Disposition first = Disposition::NotApplicable;
    OwnershipAccounting committed;
    {
      HelperProcessSession session(blockingConfig(CleanupLane::UpperBody, false));
      expect(startRetained(session, Fault::ClaimUnavailable),
             id + ": the failed launch retained the live child");
      pid = session.testOnlyRetainedChildPid();
      test_seam::setForceNextChildTerminateFailure(true);
      first = session.resolveChildCleanup();
      committed = ownershipAccounting();
      expect(first == Disposition::DeferredRegistryTransfer &&
                 session.resolveChildCleanup() == first &&
                 !session.testOnlyDirectlyOwnsChild(),
             id + ": DeferredRegistryTransfer after the later commit, stable");
      expect(accountingIs(committed, 1, 0, 1),
             "r2-o07 intact-node: the commit consumed the reservation and holds "
             "one claim on the child's lane");
    }
    expect(pumpUntilEmpty(3000) == 0, id + ": the registry released the child");
    const OwnershipAccounting after = ownershipAccounting();
    expect(accountingIs(after, 0, 0, 0),
           "r2-o07 intact-node: nothing remains after the registry release");
    const std::string fixture = settleFixtureChild(pid);
    expect(fixture == "released", id + ": the registry reaped the child");
    report(id + " disposition=" + dispositionLabel(first) + " committed-" +
           accountingText(committed) + " final-" + accountingText(after) +
           " fixture=" + fixture + " r2-o02-missing-node=impossible-in-architecture");
  }

  // R2-O03 / O05 / O07: repeated transfer rejection while direct ownership
  // remains (missing node), for both termination failures: a failed request
  // (the child stays alive) and an unconfirmed reap (an unreaped zombie).
  for (const bool requestFails : {true, false}) {
    const std::string variant = requestFails ? "terminate-failed" : "reap-timeout";
    const std::string id = "r2-o03 missing-node " + variant;
    long long pid = -1;
    Disposition first = Disposition::NotApplicable;
    bool stable = false;
    bool ownedAfter = false;
    bool fallbackAfter = false;
    ChildState stateAfterSecond = ChildState::Unknown;
    OwnershipAccounting after;
    {
      HelperProcessSession session(blockingConfig(CleanupLane::UpperBody, false));
      expect(startRetained(session, Fault::MissingClaimNode),
             id + ": the failed launch retained the live child");
      pid = session.testOnlyRetainedChildPid();
      if (requestFails) {
        test_seam::setForceNextChildTerminateFailure(true);
      } else {
        test_seam::setForceNextChildCleanupTimeout(true);
      }
      first = session.resolveChildCleanup();
      after = ownershipAccounting();
      ownedAfter = session.testOnlyDirectlyOwnsChild();
      fallbackAfter = session.testOnlyHasPreparedChildFallback();
      const Disposition second = session.resolveChildCleanup();
      stable = second == first;
      stateAfterSecond = observeChild(pid, 200);
    }
    stableEverywhere = stableEverywhere && stable;
    // What holds: an honest Unknown, no false commit, no second owner.
    expect(first == Disposition::Unknown && stable,
           id + ": the owner-visible disposition is Unknown, never a release or "
                "a transfer");
    expect(after.pending == 0 && after.claims == 0,
           id + ": nothing was committed and no second owner was created");
    const std::string fixture = settleFixtureChild(pid);
    expect(fixture != "fixture-failed",
           id + ": the fixture child was reaped (bounded)");
    // A later resolution that did any work would have killed the live child
    // (terminate-failed) or reaped the zombie (reap-timeout).
    const bool laterWork = requestFails ? stateAfterSecond != ChildState::Running
                                        : fixture != "fixture-reaped";
    unresolved += 1;
    report("unresolved=" + std::string("r2-o03-") + variant +
           " reason=missing-claim-node-and-failed-bounded-termination"
           " disposition=" + dispositionLabel(first) +
           " pid-recorded=" + yesNo(ownedAfter) +
           " reservation-released=" + yesNo(!fallbackAfter && after.reservations == 0) +
           " later-resolution-performed-work=" + yesNo(laterWork) +
           " child-after-second-resolution=" + childStateLabel(stateAfterSecond) +
           " durable-owner=none fixture=" + fixture);
  }

  // R2-O04: the emergency path after a failed start (missing node).
  {
    // (a) Bounded termination succeeds: confirmed release.
    long long pid = -1;
    Disposition disposition = Disposition::NotApplicable;
    {
      HelperProcessSession session(blockingConfig(CleanupLane::UpperBody, false));
      expect(startRetained(session, Fault::MissingClaimNode),
             "r2-o04 emergency: the failed launch retained the live child");
      pid = session.testOnlyRetainedChildPid();
      session.testOnlyRunEmergencyResolveChildOwnership();
      disposition = session.resolveChildCleanup();
      expect(disposition == Disposition::ConfirmedRelease &&
                 session.resolveChildCleanup() == disposition,
             "r2-o04 emergency: ConfirmedRelease after the emergency reap, stable");
    }
    const std::string fixtureA = settleFixtureChild(pid);
    expect(fixtureA == "released" && accountingIs(ownershipAccounting(), 0, 0, 0),
           "r2-o04 emergency: the emergency path reaped the child; nothing remains");
    // (b) stop() throws: the #592 path reports the fixed Unknown but still
    // resolves ownership.
    long long pidB = -1;
    Disposition dispositionB = Disposition::NotApplicable;
    {
      HelperProcessSession session(blockingConfig(CleanupLane::UpperBody, false));
      expect(startRetained(session, Fault::MissingClaimNode),
             "r2-o04 cleanup-throw: the failed launch retained the live child");
      pidB = session.testOnlyRetainedChildPid();
      test_seam::setForceNextCleanupResolveThrow(true);
      dispositionB = session.resolveChildCleanup();
      expect(dispositionB == Disposition::Unknown &&
                 session.resolveChildCleanup() == dispositionB,
             "r2-o04 cleanup-throw: the fixed Unknown, stable");
    }
    const std::string fixtureB = settleFixtureChild(pidB);
    expect(fixtureB == "released" && accountingIs(ownershipAccounting(), 0, 0, 0),
           "r2-o04 cleanup-throw: the emergency path reaped the child");
    // (c) Bounded termination fails: unresolved.
    long long pidC = -1;
    Disposition dispositionC = Disposition::NotApplicable;
    OwnershipAccounting afterC;
    ChildState stateC = ChildState::Unknown;
    {
      HelperProcessSession session(blockingConfig(CleanupLane::UpperBody, false));
      expect(startRetained(session, Fault::MissingClaimNode),
             "r2-o04 permanent: the failed launch retained the live child");
      pidC = session.testOnlyRetainedChildPid();
      test_seam::setForceNextChildTerminateFailure(true);
      session.testOnlyRunEmergencyResolveChildOwnership();
      dispositionC = session.resolveChildCleanup();
      afterC = ownershipAccounting();
      stateC = observeChild(pidC, 200);
    }
    expect(dispositionC == Disposition::Unknown && afterC.pending == 0 &&
               afterC.claims == 0,
           "r2-o04 permanent: Unknown, nothing committed, no second owner");
    const std::string fixtureC = settleFixtureChild(pidC);
    expect(fixtureC != "fixture-failed",
           "r2-o04 permanent: the fixture child was reaped (bounded)");
    unresolved += 1;
    report("r2-o04 emergency disposition=" + std::string(dispositionLabel(disposition)) +
           " fixture=" + fixtureA + " cleanup-throw disposition=" +
           dispositionLabel(dispositionB) + " fixture=" + fixtureB);
    report("unresolved=r2-o04-emergency-permanent"
           " reason=missing-claim-node-and-failed-bounded-termination"
           " disposition=" + std::string(dispositionLabel(dispositionC)) +
           " reservation-released=" + yesNo(afterC.reservations == 0) +
           " later-resolution-performed-work=" +
           yesNo(stateC != ChildState::Running) +
           " child-after-resolution=" + childStateLabel(stateC) +
           " durable-owner=none fixture=" + fixtureC);
  }

  // R2-O06: an unconfirmed committed transfer versus retained direct
  // ownership. Both report the same owner-visible Unknown; only the actual
  // ownership differs.
  {
    Disposition committedDisposition = Disposition::NotApplicable;
    OwnershipAccounting committedAccount;
    bool committedOwned = true;
    {
      HelperProcessSession session(blockingConfig(CleanupLane::UpperBody, false));
      const Counters before = counters();
      test_seam::setNextExecStatusInjection(test_seam::ExecStatusInjection::HardError);
      test_seam::setForceNextChildTerminateFailure(true);
      test_seam::setNextRegistryTransferFault(Fault::CommitUnconfirmed);
      expect(!session.start() &&
                 session.lastDiagnostic() == HelperDiagnosticCategory::LaunchFailure,
             "r2-o06 committed-unconfirmed: the launch failed with LaunchFailure");
      committedOwned = session.testOnlyDirectlyOwnsChild();
      committedAccount = ownershipAccounting();
      expect(counters().launchFailuresUnconfirmed - before.launchFailuresUnconfirmed == 1 &&
                 counters().launchFailuresRetained == before.launchFailuresRetained,
             "r2-o06 committed-unconfirmed: unconfirmed, and not retained");
      committedDisposition = session.resolveChildCleanup();
    }
    expect(!committedOwned && accountingIs(committedAccount, 1, 0, 1) &&
               committedDisposition == Disposition::Unknown,
           "r2-o06 committed-unconfirmed: the registry is the sole owner; the "
           "session holds nothing and reports Unknown");
    expect(pumpUntilEmpty(3000) == 0,
           "r2-o06 committed-unconfirmed: the registry released the child");
    long long pidRetained = -1;
    OwnershipAccounting retainedAccount;
    Disposition retainedDisposition = Disposition::NotApplicable;
    {
      HelperProcessSession session(blockingConfig(CleanupLane::UpperBody, false));
      expect(startRetained(session, Fault::MissingClaimNode),
             "r2-o06 retained: the failed launch retained the live child");
      pidRetained = session.testOnlyRetainedChildPid();
      retainedAccount = ownershipAccounting();
      retainedDisposition = session.resolveChildCleanup();
    }
    expect(accountingIs(retainedAccount, 0, 1, 0) &&
               retainedDisposition == Disposition::ConfirmedRelease,
           "r2-o06 retained: the session is the sole owner and its reap confirmed "
           "the release");
    const std::string fixture = settleFixtureChild(pidRetained);
    expect(fixture == "released", "r2-o06 retained: the session reaped the child");
    // Both launches end in the same start() outcome (false, LaunchFailure);
    // only the ownership and the later resolution differ.
    report("r2-o06 committed-unconfirmed owner=registry resolution=" +
           std::string(dispositionLabel(committedDisposition)) + " " +
           accountingText(committedAccount) +
           " retained owner=session resolution=" +
           dispositionLabel(retainedDisposition) + " " +
           accountingText(retainedAccount) + " start-outcome-identical=yes");
  }

  // R2-O08: the destructor after a failed start (missing node), with no
  // explicit resolution.
  {
    long long pid = -1;
    {
      HelperProcessSession session(blockingConfig(CleanupLane::UpperBody, false));
      expect(startRetained(session, Fault::MissingClaimNode),
             "r2-o08 bounded: the failed launch retained the live child");
      pid = session.testOnlyRetainedChildPid();
    }
    const std::string fixture = settleFixtureChild(pid);
    expect(fixture == "released" && accountingIs(ownershipAccounting(), 0, 0, 0),
           "r2-o08 bounded: the destructor's bounded reap released the child");
    long long pidPermanent = -1;
    {
      HelperProcessSession session(blockingConfig(CleanupLane::UpperBody, false));
      expect(startRetained(session, Fault::MissingClaimNode),
             "r2-o08 permanent: the failed launch retained the live child");
      pidPermanent = session.testOnlyRetainedChildPid();
      test_seam::setForceNextChildTerminateFailure(true);
    }
    const OwnershipAccounting afterPermanent = ownershipAccounting();
    const ChildState state = observeChild(pidPermanent, 200);
    expect(afterPermanent.pending == 0 && afterPermanent.claims == 0,
           "r2-o08 permanent: nothing committed and no second owner");
    const std::string fixturePermanent = settleFixtureChild(pidPermanent);
    expect(fixturePermanent != "fixture-failed",
           "r2-o08 permanent: the fixture child was reaped (bounded)");
    unresolved += 1;
    report("r2-o08 bounded destructor-resolved=yes fixture=" + fixture);
    report("unresolved=r2-o08-destructor"
           " reason=missing-claim-node-and-failed-bounded-termination"
           " child-after-destruction=" + std::string(childStateLabel(state)) +
           " reservation-released=" + yesNo(afterPermanent.reservations == 0) +
           " durable-owner=none fixture=" + fixturePermanent +
           " guarantee-scope=confirmed-release-or-durable-commit-except-this-case");
  }

  expect(stableEverywhere, "r2-o05: every repeated resolution returned the same "
                           "disposition");
  expect(accountingIs(ownershipAccounting(), 0, 0, 0),
         "r2-o07: no entry, reservation, or claim remains after the case");
  report("r2-o05 repeated-resolution-stable=" + std::string(yesNo(stableEverywhere)) +
         " unresolved-outcomes=" + std::to_string(unresolved));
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
    expect(session.resolveChildCleanup() ==
               HelperChildCleanupDisposition::ConfirmedRelease,
           id + ": the disposition is ConfirmedRelease");
  }

  // Unresolved cleanup: the failed child is committed, then released.
  test_seam::setNextChildSetupFault(fault, CleanupLane::UpperBody);
  test_seam::setForceNextChildCleanupTimeout(true);
  {
    HelperProcessSession session(contained);
    expect(!session.start(), id + " transfer: fails closed");
    expect(pendingCount() == 1 && !session.testOnlyDirectlyOwnsChild(),
           id + " transfer: the unresolved child is committed to the registry");
    expect(session.resolveChildCleanup() ==
               HelperChildCleanupDisposition::DeferredRegistryTransfer,
           id + " transfer: the disposition is DeferredRegistryTransfer");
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

bool writeFixture(const std::string& path, const std::string& bytes,
                  mode_t mode) {
  const int out = open(path.c_str(), O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, mode);
  if (out < 0) {
    return false;
  }
  std::size_t written = 0;
  bool ok = true;
  while (written < bytes.size()) {
    const ssize_t put = write(out, bytes.data() + written, bytes.size() - written);
    if (put < 0 && errno == EINTR) {
      continue;
    }
    if (put <= 0) {
      ok = false;
      break;
    }
    written += static_cast<std::size_t>(put);
  }
  return close(out) == 0 && ok && chmod(path.c_str(), mode) == 0;
}

std::string readPrefix(const std::string& path, std::size_t length) {
  std::string bytes(length, '\0');
  const int in = open(path.c_str(), O_RDONLY | O_CLOEXEC);
  if (in < 0) {
    return {};
  }
  const ssize_t got = read(in, bytes.data(), length);
  close(in);
  if (got < 0) {
    return {};
  }
  bytes.resize(static_cast<std::size_t>(got));
  return bytes;
}

// A contained launch of `path` that must be rejected before fork. `format`
// is whether the executable-form check (not the mode bits) rejected it.
struct RejectionOutcome {
  bool rejectedBeforeFork = false;
  bool format = false;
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
      session.resolveChildCleanup() == HelperChildCleanupDisposition::NotApplicable &&
      childReservations() == 0 && pendingCount() == 0;
  outcome.format =
      after.executableFormatRejections - before.executableFormatRejections == 1;
  return outcome;
}

// One injected capability-inspection result through the production
// classifier, on an eligible fixture. Returns which classification counter
// moved and whether the contained launch then started.
struct InjectedInspection {
  bool started = false;
  bool rejectedBeforeFork = false;
  long long present = 0;
  long long absent = 0;
  long long unsupported = 0;
  long long errors = 0;
};

InjectedInspection injectInspection(const std::string& path,
                                    test_seam::ExecutableInspectionFault fault) {
  HelperSessionConfig config = helperConfig(CleanupLane::UpperBody, false);
  config.executablePath = path;
  config.launchContainment = HelperLaunchContainment::LinuxParentDeathSignal;
  InjectedInspection result;
  const Counters before = counters();
  test_seam::setNextExecutableInspectionFault(fault);
  {
    HelperProcessSession session(config);
    result.started = session.start();
    if (result.started) {
      exchangeOnce(session, false, 1);
    }
    session.stop();
  }
  const Counters after = counters();
  result.rejectedBeforeFork =
      !result.started && after.forkAttempts == before.forkAttempts &&
      after.credentialRejections - before.credentialRejections == 1;
  result.present = after.capabilityPresent - before.capabilityPresent;
  result.absent = after.capabilityAbsent - before.capabilityAbsent;
  result.unsupported = after.capabilityUnsupported - before.capabilityUnsupported;
  result.errors = after.capabilityInspectionErrors - before.capabilityInspectionErrors;
  return result;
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
  const std::string script = directory + "/script-helper";
  const std::string notElf = directory + "/not-elf-helper";
  const std::string foreignElf = directory + "/foreign-elf-helper";
  const std::string truncatedElf = directory + "/truncated-elf-helper";
  const std::string link = directory + "/link-helper";
  const std::string subdirectory = directory + "/directory-helper";

  // Mandatory fixtures: any failure here is a test failure, never a skip.
  const bool copies = copyFile(gHelperPath, clean) && copyFile(gHelperPath, setuid) &&
                      copyFile(gHelperPath, setgid) && copyFile(gHelperPath, capability);
  expect(copies, "t-r2-03-4 fixture: the executable copies were created");
  const std::string header = readPrefix(gHelperPath, 64);
  std::string foreign = header;
  if (foreign.size() == 64) {
    foreign[18] = static_cast<char>(foreign[18] ^ 0x01);  // e_machine changed
  }
  const bool formFixtures =
      header.size() == 64 &&
      writeFixture(script, "#!" + clean + "\n", 0755) &&
      writeFixture(notElf, "not an executable image\n", 0755) &&
      writeFixture(foreignElf, foreign + std::string(4096, '\0'), 0755) &&
      writeFixture(truncatedElf, header.substr(0, 40), 0755) &&
      symlink(clean.c_str(), link.c_str()) == 0 &&
      mkdir(subdirectory.c_str(), 0755) == 0;
  expect(formFixtures, "t-r2-03-4 fixture: the executable-form fixtures were created");

  // Eligible native executable: contained launch works, and the real
  // capability inspection is classified (absent, or no xattr support).
  Counters before = counters();
  HelperSessionConfig cleanConfig = helperConfig(CleanupLane::UpperBody, false);
  cleanConfig.executablePath = clean;
  cleanConfig.launchContainment = HelperLaunchContainment::LinuxParentDeathSignal;
  const auto cleanResult = runLifecycle(cleanConfig, 1);
  Counters after = counters();
  const long long realAbsent = after.capabilityAbsent - before.capabilityAbsent;
  const long long realUnsupported =
      after.capabilityUnsupported - before.capabilityUnsupported;
  expect(cleanResult.started && cleanResult.exchanged,
         "t-r2-03-4: an eligible native executable launches with containment");
  expect(realAbsent + realUnsupported == 1,
         "t-r2-03-4: the real inspection of an eligible file is absent/unsupported");

  // A symbolic link to it is followed, exactly as execv() does.
  HelperSessionConfig linkConfig = cleanConfig;
  linkConfig.executablePath = link;
  const auto linkResult = runLifecycle(linkConfig, 1);
  expect(linkResult.started && linkResult.exchanged,
         "t-r2-03-4: a symbolic link to an eligible executable is followed");

  // Set-user-ID / set-group-ID (mandatory fixtures).
  struct stat info{};
  const bool setuidApplied = chmod(setuid.c_str(), 04755) == 0 &&
                             stat(setuid.c_str(), &info) == 0 &&
                             (info.st_mode & S_ISUID) != 0;
  expect(setuidApplied, "t-r2-03-4 fixture: the set-user-ID bit was applied");
  const bool setuidRejected =
      setuidApplied && launchContainedExpectingRejection(setuid).rejectedBeforeFork;
  expect(setuidRejected, "t-r2-03-4: a set-user-ID executable is rejected before fork");
  bool setuidLegacyOk = false;
  if (setuidApplied) {
    HelperSessionConfig legacy = helperConfig(CleanupLane::Face, false);
    legacy.executablePath = setuid;
    const auto legacyResult = runLifecycle(legacy, 1);
    setuidLegacyOk = legacyResult.started && legacyResult.exchanged;
  }
  expect(setuidLegacyOk,
         "t-r2-03-4: the default policy keeps its existing behavior (no inspection)");
  const bool setgidApplied = chmod(setgid.c_str(), 02755) == 0 &&
                             stat(setgid.c_str(), &info) == 0 &&
                             (info.st_mode & S_ISGID) != 0;
  expect(setgidApplied, "t-r2-03-4 fixture: the set-group-ID bit was applied");
  const bool setgidRejected =
      setgidApplied && launchContainedExpectingRejection(setgid).rejectedBeforeFork;
  expect(setgidRejected, "t-r2-03-4: a set-group-ID executable is rejected before fork");

  // Executable form (F03): only a native ELF executable is eligible.
  const auto scriptOutcome = launchContainedExpectingRejection(script);
  const auto notElfOutcome = launchContainedExpectingRejection(notElf);
  const auto foreignOutcome = launchContainedExpectingRejection(foreignElf);
  const auto truncatedOutcome = launchContainedExpectingRejection(truncatedElf);
  const auto directoryOutcome = launchContainedExpectingRejection(subdirectory);
  const auto missingOutcome =
      launchContainedExpectingRejection(directory + "/missing-helper");
  expect(scriptOutcome.rejectedBeforeFork && scriptOutcome.format,
         "f03: a #! script is rejected before fork (its interpreter is not inspected)");
  expect(notElfOutcome.rejectedBeforeFork && notElfOutcome.format,
         "f03: a non-ELF file is rejected before fork");
  expect(foreignOutcome.rejectedBeforeFork && foreignOutcome.format,
         "f03: an ELF image for another machine is rejected before fork");
  expect(truncatedOutcome.rejectedBeforeFork && truncatedOutcome.format,
         "f03: a truncated ELF header is rejected before fork");
  expect(directoryOutcome.rejectedBeforeFork,
         "f03: a non-regular file is rejected before fork");
  expect(missingOutcome.rejectedBeforeFork,
         "t-r2-03-4: an executable that cannot be inspected is rejected before fork");

  // Real security.capability fixture. Setting it needs CAP_SETFCAP; when the
  // environment cannot establish it, that is environment-blocked (never a
  // pass), classified by errno; any other error is a failure.
  unsigned char capabilityValue[20] = {};
  capabilityValue[3] = 0x02;  // VFS_CAP_REVISION_2, little-endian, no caps
  const int capabilitySet =
      setxattr(capability.c_str(), "security.capability", capabilityValue,
               sizeof(capabilityValue), 0);
  const int capabilityErrno = capabilitySet == 0 ? 0 : errno;
  // Does the fixture file system store extended attributes at all?
  const int userSet = setxattr(clean.c_str(), "user.lvk-e0b-probe", "1", 1, 0);
  const int userErrno = userSet == 0 ? 0 : errno;
  if (userSet == 0) {
    removexattr(clean.c_str(), "user.lvk-e0b-probe");
  }
  const char* userXattr =
      userSet == 0 ? "supported"
                   : (userErrno == ENOTSUP || userErrno == EOPNOTSUPP ? "unsupported"
                                                                      : "unknown");
  std::string capabilityStatus;
  if (capabilitySet == 0) {
    const bool rejected =
        launchContainedExpectingRejection(capability).rejectedBeforeFork;
    expect(rejected,
           "t-r2-03-4: an executable with security.capability is rejected before fork");
    capabilityStatus = rejected ? "rejected" : "NOT-REJECTED";
  } else if (capabilityErrno == EPERM) {
    report(std::string("blocked=t-r2-03-4-capability-xattr reason=insufficient-permission errno=EPERM fs-user-xattr=") +
           userXattr);
    capabilityStatus = "environment-blocked";
  } else if (capabilityErrno == ENOTSUP || capabilityErrno == EOPNOTSUPP) {
    report(std::string("blocked=t-r2-03-4-capability-xattr reason=fs-unsupported errno=ENOTSUP fs-user-xattr=") +
           userXattr);
    capabilityStatus = "environment-blocked";
  } else {
    expect(false, "t-r2-03-4 fixture: setxattr(security.capability) failed unexpectedly");
    capabilityStatus = "unexpected-error";
  }

  // Controlled inspection results through the production classifier (F07).
  using Fault = test_seam::ExecutableInspectionFault;
  const auto present = injectInspection(clean, Fault::CapabilityPresent);
  const auto absent = injectInspection(clean, Fault::CapabilityAbsent);
  const auto unsupported = injectInspection(clean, Fault::AttributesUnsupported);
  const auto ioError = injectInspection(clean, Fault::InspectionError);
  const auto denied = injectInspection(clean, Fault::PermissionDenied);
  expect(present.rejectedBeforeFork && present.present == 1,
         "f07: an attribute reported present is classified Present and rejected");
  expect(absent.started && absent.absent == 1,
         "f07: ENODATA is classified Absent and the launch proceeds");
  expect(unsupported.started && unsupported.unsupported == 1,
         "f07: ENOTSUP is classified Unsupported and the launch proceeds");
  expect(ioError.rejectedBeforeFork && ioError.errors == 1,
         "f07: an unexpected error (EIO) is classified Error and rejected");
  expect(denied.rejectedBeforeFork && denied.errors == 1,
         "f07: EACCES is classified Error and rejected (never eligible)");

  for (const std::string& path :
       {clean, setuid, setgid, capability, script, notElf, foreignElf, truncatedElf, link}) {
    unlink(path.c_str());
  }
  rmdir(subdirectory.c_str());
  rmdir(directory.c_str());
  report(std::string("t-r2-03-4 eligible-contained-ok=") +
         yesNo(cleanResult.started && cleanResult.exchanged) +
         " real-inspection=" + (realAbsent == 1 ? "absent" : (realUnsupported == 1 ? "unsupported" : "other")) +
         " symlink-followed=" + yesNo(linkResult.started) +
         " setuid-rejected=" + yesNo(setuidRejected) +
         " setuid-legacy-unchanged=" + yesNo(setuidLegacyOk) +
         " setgid-rejected=" + yesNo(setgidRejected) +
         " capability-xattr=" + capabilityStatus +
         " uninspectable-rejected=" + yesNo(missingOutcome.rejectedBeforeFork));
  report(std::string("f03 script-rejected=") + yesNo(scriptOutcome.rejectedBeforeFork) +
         " non-elf-rejected=" + yesNo(notElfOutcome.rejectedBeforeFork) +
         " foreign-elf-rejected=" + yesNo(foreignOutcome.rejectedBeforeFork) +
         " truncated-elf-rejected=" + yesNo(truncatedOutcome.rejectedBeforeFork) +
         " non-regular-rejected=" + yesNo(directoryOutcome.rejectedBeforeFork));
  report(std::string("f07 present=") + (present.rejectedBeforeFork ? "rejected" : "NOT-REJECTED") +
         " absent=" + (absent.started ? "launched" : "NOT-LAUNCHED") +
         " unsupported=" + (unsupported.started ? "launched" : "NOT-LAUNCHED") +
         " eio=" + (ioError.rejectedBeforeFork ? "rejected" : "NOT-REJECTED") +
         " eacces=" + (denied.rejectedBeforeFork ? "rejected" : "NOT-REJECTED"));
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

// One run: the intermediate launches a blocked Face-lane helper; the harness
// requests the intermediate's termination (SIGKILL) and, against ONE absolute
// deadline built from the time point taken immediately before that request,
// observes the intermediate's termination and then the helper. Each
// completion is the time point at which its reap was observed and is compared
// with the deadline directly (E0b-R2: never a truncated duration).
// observationDelayMs > 0 is the negative control: the observation
// deliberately starts late, and the same deadline decision must reject it.
struct ParentExitRun {
  bool launched = false;
  bool killRequested = false;
  bool parentTerminated = false;
  bool parentBySigkill = false;
  bool helperReaped = false;
  bool helperBySigkill = false;
  bool observationError = false;
  bool helperAliveAtDeadline = false;
  bool cleanupReaped = true;
  bool parentCleanupReaped = true;
  SteadyPoint requestedAt{};
  SteadyPoint deadline{};
  std::optional<SteadyPoint> parentTerminatedAt;
  std::optional<SteadyPoint> helperReapedAt;
  long long completionMs = -1;  // reporting only
};

// Bounded reap of a fixture process this harness already signalled: polls
// WNOHANG until reaped or until waitMs passes. Never blocks.
bool reapSignalledFixture(pid_t pid, int waitMs) {
  const auto deadline =
      std::chrono::steady_clock::now() + std::chrono::milliseconds(waitMs);
  while (true) {
    int status = 0;
    const pid_t result = waitpid(pid, &status, WNOHANG);
    if (result == pid) {
      return true;
    }
    if (result < 0 && errno != EINTR) {
      return false;
    }
    if (std::chrono::steady_clock::now() >= deadline) {
      return false;
    }
    std::this_thread::sleep_for(std::chrono::milliseconds(5));
  }
}

ParentExitRun runParentExit(bool contained, int observationDelayMs) {
  ParentExitRun run;
  const std::string mode = contained ? "contained" : "uncontained";
  int reportPipe[2] = {-1, -1};
  if (pipe(reportPipe) != 0) {  // write end inherited by the intermediate
    return run;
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
  if (intermediate > 0) {
    struct pollfd pfd{};
    pfd.fd = reportPipe[0];
    pfd.events = POLLIN;
    if (poll(&pfd, 1, 15000) == 1) {
      run.launched = read(reportPipe[0], &helperPid, sizeof(helperPid)) ==
                         static_cast<ssize_t>(sizeof(helperPid)) &&
                     helperPid > 0;
    }
  }
  close(reportPipe[0]);
  if (intermediate <= 0) {
    return run;
  }

  // The single absolute deadline: one time point taken immediately before
  // the termination request.
  run.requestedAt = std::chrono::steady_clock::now();
  run.deadline =
      run.requestedAt + std::chrono::milliseconds(kParentExitDeadlineMs);
  const SteadyPoint deadline = run.deadline;
  run.killRequested = kill(intermediate, SIGKILL) == 0;
  int status = 0;
  while (true) {
    const pid_t result = waitpid(intermediate, &status, WNOHANG);
    if (result == intermediate) {
      run.parentTerminatedAt = std::chrono::steady_clock::now();
      run.parentTerminated = true;
      run.parentBySigkill = WIFSIGNALED(status) && WTERMSIG(status) == SIGKILL;
      break;
    }
    if (result < 0 && errno != EINTR) {
      run.observationError = true;
      break;
    }
    if (std::chrono::steady_clock::now() >= deadline) {
      break;
    }
    std::this_thread::sleep_for(std::chrono::milliseconds(1));
  }
  if (!run.parentTerminated) {
    // Fixture cleanup only (the run already failed): a bounded reap whose
    // failure is reported, never a blocking wait.
    kill(intermediate, SIGKILL);
    run.parentCleanupReaped = reapSignalledFixture(intermediate, 5000);
  }
  if (!run.launched) {
    return run;
  }
  if (observationDelayMs > 0) {
    std::this_thread::sleep_for(std::chrono::milliseconds(observationDelayMs));
  }

  // The helper, against the same deadline (at least one observation).
  const pid_t helper = static_cast<pid_t>(helperPid);
  while (true) {
    const ReapResult result = tryReapOrphan(helper, status);
    if (result == ReapResult::Reaped) {
      run.helperReapedAt = std::chrono::steady_clock::now();
      run.helperReaped = true;
      run.helperBySigkill = WIFSIGNALED(status) && WTERMSIG(status) == SIGKILL;
      run.completionMs = reportedMs(run.requestedAt, *run.helperReapedAt);
      break;
    }
    if (result == ReapResult::Error) {
      run.observationError = true;
      break;
    }
    if (std::chrono::steady_clock::now() >= deadline) {
      break;
    }
    std::this_thread::sleep_for(std::chrono::milliseconds(2));
  }
  if (!run.helperReaped && !run.observationError) {
    // The parent has been reaped, so the helper is this subreaper's child: a
    // living helper is waitable with WNOHANG (0); anything else is an error.
    const pid_t probe = waitpid(helper, &status, WNOHANG);
    if (probe == 0 && kill(helper, 0) == 0) {
      run.helperAliveAtDeadline = true;
    } else if (probe == helper) {
      run.helperReapedAt = std::chrono::steady_clock::now();
      run.helperReaped = true;  // exited between the two observations
      run.helperBySigkill = WIFSIGNALED(status) && WTERMSIG(status) == SIGKILL;
      run.completionMs = reportedMs(run.requestedAt, *run.helperReapedAt);
    } else {
      run.observationError = true;
    }
  }
  if (!run.helperReaped) {
    // Fixture cleanup: SIGKILL the owned orphan and reap it (bounded).
    run.cleanupReaped = false;
    if (kill(helper, SIGKILL) == 0) {
      const auto cleanupDeadline =
          std::chrono::steady_clock::now() + std::chrono::milliseconds(5000);
      while (std::chrono::steady_clock::now() < cleanupDeadline) {
        const ReapResult result = tryReapOrphan(helper, status);
        if (result == ReapResult::Reaped) {
          run.cleanupReaped = WIFSIGNALED(status) && WTERMSIG(status) == SIGKILL;
          break;
        }
        if (result == ReapResult::Error) {
          break;
        }
        std::this_thread::sleep_for(std::chrono::milliseconds(5));
      }
    }
  }
  return run;
}

void caseContainmentParentExit() {
  if (prctl(PR_SET_CHILD_SUBREAPER, 1UL, 0UL, 0UL, 0UL) != 0) {
    expect(false, "t-r2-03-5: the harness could become a child subreaper");
    return;
  }
  // Both completions are compared with the one absolute deadline as time
  // points (completedByDeadline); completion-ms is reported only.
  const auto withinDeadline = [](const ParentExitRun& run) {
    return run.parentTerminated &&
           completedByDeadline(run.parentTerminatedAt, run.deadline) &&
           run.helperReaped &&
           completedByDeadline(run.helperReapedAt, run.deadline);
  };

  // Positive: contained helper, observed continuously from the request.
  const ParentExitRun contained = runParentExit(true, 0);
  expect(contained.launched, "t-r2-03-5 contained: the intermediate launched the helper");
  expect(contained.killRequested && contained.parentTerminated &&
             contained.parentBySigkill,
         "t-r2-03-5 contained: the parent's SIGKILL was requested and it terminated");
  expect(withinDeadline(contained) && contained.helperBySigkill &&
             !contained.observationError,
         "t-r2-03-5 contained: the helper was killed (SIGKILL) and reaped within "
         "2000 ms of the parent's termination request");
  report("t-r2-03-5 contained kill-requested=" + std::string(yesNo(contained.killRequested)) +
         " parent-terminated=" + yesNo(contained.parentTerminated) +
         " parent-by-sigkill=" + yesNo(contained.parentBySigkill) +
         " helper-reaped=" + yesNo(contained.helperReaped) +
         " helper-by-sigkill=" + yesNo(contained.helperBySigkill) +
         " completion-ms=" + std::to_string(contained.completionMs) +
         " deadline-ms=" + std::to_string(kParentExitDeadlineMs) +
         " within-deadline=" + yesNo(withinDeadline(contained)));

  // Negative control: the same contained run, observed only after the
  // deadline has passed. The deadline assertion must reject it.
  const int delayMs = kParentExitDeadlineMs + 300;
  const ParentExitRun delayed = runParentExit(true, delayMs);
  const bool controlDetected =
      delayed.launched && delayed.helperReaped && !withinDeadline(delayed);
  expect(controlDetected,
         "t-r2-03-5 control: a delayed observation fails the deadline assertion");
  report("t-r2-03-5 delayed-observation-control observation-delay-ms=" +
         std::to_string(delayMs) + " helper-reaped=" + yesNo(delayed.helperReaped) +
         " completion-ms=" + std::to_string(delayed.completionMs) +
         " within-deadline=" + yesNo(withinDeadline(delayed)) +
         " control-detected=" + yesNo(controlDetected));

  // Negative control: an uncontained helper is alive at the deadline (an
  // observation error is not counted as alive).
  const ParentExitRun uncontained = runParentExit(false, 0);
  expect(uncontained.launched && uncontained.parentTerminated,
         "t-r2-03-5 uncontained: launched, and the parent terminated");
  expect(uncontained.helperAliveAtDeadline && !uncontained.helperReaped &&
             !uncontained.observationError,
         "t-r2-03-5 uncontained: a default helper outlives its parent (control)");
  expect(uncontained.cleanupReaped,
         "t-r2-03-5 uncontained: the fixture was killed and reaped afterwards");
  expect(contained.parentCleanupReaped && delayed.parentCleanupReaped &&
             uncontained.parentCleanupReaped,
         "t-r2-03-5: every intermediate parent was reaped (bounded)");
  report("t-r2-03-5 uncontained alive-at-deadline=" +
         std::string(yesNo(uncontained.helperAliveAtDeadline)) +
         " observation-error=" + yesNo(uncontained.observationError) +
         " cleanup-reaped=" + yesNo(uncontained.cleanupReaped));

  // Every owned fixture process has been reaped.
  int status = 0;
  const bool noChildren = waitpid(-1, &status, WNOHANG) < 0 && errno == ECHILD;
  expect(noChildren, "t-r2-03-5: no owned fixture process remains");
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
  // E0c-W: the Windows Job Object policy is never available here (Linux and
  // other POSIX platforms; on Windows this smoke never prepares the holder),
  // so the request fails closed before any child and is never downgraded.
  for (const CleanupLane lane : {CleanupLane::Face, CleanupLane::UpperBody}) {
    HelperSessionConfig config = helperConfig(lane, true);
    config.launchContainment = HelperLaunchContainment::WindowsJobObject;
    const Counters before = counters();
    HelperProcessSession session(config);
    expect(!session.start() &&
               session.lastDiagnostic() == HelperDiagnosticCategory::LaunchFailure,
           "a16: an unavailable Windows Job request fails closed");
    expect(!session.testOnlyDirectlyOwnsChild() &&
               !session.testOnlyHasPreparedChildFallback() &&
               counters().forkAttempts == before.forkAttempts,
           "a16: no child exists after an unavailable Windows Job request");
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

// ---------------------------------------------------------------------------
// deadline-boundary: E0b-R2 (F05). The T-R2-03-5 deadline decision
// (completedByDeadline) on synthetic monotonic time points, so the exact
// boundary is exercised without depending on scheduling: a completion just
// before or exactly at the deadline meets it, any later completion does not,
// and a missing observation never does. The truncated whole-millisecond value
// of the later points is reported to show that it alone would have accepted
// them.
// ---------------------------------------------------------------------------
void caseDeadlineBoundary() {
  using std::chrono::microseconds;
  using std::chrono::milliseconds;
  using std::chrono::nanoseconds;
  const SteadyPoint requestedAt{};  // fixed origin; no clock is read
  const SteadyPoint deadline = requestedAt + milliseconds(kParentExitDeadlineMs);
  struct Point {
    const char* label;
    SteadyPoint at;
    bool meets;
  };
  const Point points[] = {
      {"before-1ns", deadline - nanoseconds(1), true},
      {"at", deadline, true},
      {"after-1ns", deadline + nanoseconds(1), false},
      {"after-1us", deadline + microseconds(1), false},
      {"after-999us", deadline + microseconds(999), false},
  };
  std::string line = "deadline-boundary deadline-ms=" +
                     std::to_string(kParentExitDeadlineMs);
  int truncationWouldAccept = 0;
  for (const Point& point : points) {
    const bool accepted = completedByDeadline(point.at, deadline);
    if (point.meets) {
      expect(accepted, std::string("deadline-boundary: a completion ") +
                           point.label + " the deadline is accepted");
    } else {
      expect(!accepted, std::string("deadline-boundary: a completion after the "
                                    "deadline is rejected (") +
                            point.label + ")");
      if (reportedMs(requestedAt, point.at) <= kParentExitDeadlineMs) {
        truncationWouldAccept += 1;
      }
    }
    line += std::string(" ") + point.label + "=" +
            (accepted ? "accepted" : "rejected") + " reported-ms-" + point.label +
            "=" + std::to_string(reportedMs(requestedAt, point.at));
  }
  const bool missingAccepted = completedByDeadline(std::nullopt, deadline);
  expect(!missingAccepted,
         "deadline-boundary: a missing observation never meets the deadline");
  expect(truncationWouldAccept == 3,
         "deadline-boundary: the control points are ones a truncated duration "
         "would have accepted");
  report(line + " missing=" + (missingAccepted ? "accepted" : "rejected") +
         " truncation-would-accept=" + std::to_string(truncationWouldAccept));
}

struct CaseEntry {
  const char* name;
  void (*run)();
};

const CaseEntry kCases[] = {
    {"containment-policy", caseContainmentPolicy},
    {"deadline-boundary", caseDeadlineBoundary},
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
    {"launch-disposition", caseLaunchDisposition},
    {"ownership-resolution", caseOwnershipResolution},
    {"notification-delivery", caseNotificationDelivery},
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
