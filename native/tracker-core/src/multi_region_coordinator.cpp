#include "multi_region_coordinator.h"

#include "containment_integrity.h"
#include "helper_process_cleanup_registry.h"
#include "mediapipe_helper_route_config.h"
#include "pose_lane_worker.h"
#include "pose_runtime_diagnostics.h"
#include "windows_multi_region_prerequisite.h"

#include <algorithm>
#include <chrono>
#include <exception>
#include <memory>
#include <optional>
#include <ostream>
#include <sstream>
#include <thread>

#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#else
#include <fcntl.h>
#include <unistd.h>
#endif

namespace lvk::tracker {

// ---------------------------------------------------------------------------
// Activation boundary.

bool isMultiRegionQualifiedPlatform(ContainmentPlatform platform) noexcept {
  for (const ContainmentPlatform qualified : kMultiRegionQualifiedPlatforms) {
    if (qualified == platform) {
      return true;
    }
  }
  return false;
}

bool isMultiRegionExperimentalPlatform(ContainmentPlatform platform) noexcept {
  for (const ContainmentPlatform enabled : kMultiRegionExperimentalPlatforms) {
    if (enabled == platform) {
      return true;
    }
  }
  return false;
}

namespace {

// E6-QW-A: the runtime prerequisite of a host already in a compiled
// eligibility set. Windows: the RtlGetVersion predicate
// (windows_multi_region_prerequisite.h). Linux (G-L1 libc identity) and every
// other platform: not implemented, so denied.
bool hostRuntimePrerequisiteMet(ContainmentPlatform platform) noexcept {
  switch (platform) {
    case ContainmentPlatform::Windows:
      return windowsMultiRegionPrerequisiteMet();
    case ContainmentPlatform::Linux:
    case ContainmentPlatform::MacOS:
    case ContainmentPlatform::Unsupported:
      return false;
  }
  return false;
}

}  // namespace

ContainmentQualification multiRegionQualificationForHost() noexcept {
  ContainmentQualification qualification;
  const ContainmentPlatform host = hostContainmentPlatform();
  qualification.platformQualified = isMultiRegionQualifiedPlatform(host);
  qualification.platformExperimental = isMultiRegionExperimentalPlatform(host);
  // The runtime prerequisite is evaluated only for a host in a compiled
  // eligibility set; every other host stays denied.
  qualification.platformPrerequisiteMet =
      qualification.platformEligible() && hostRuntimePrerequisiteMet(host);
  return qualification;
}

// ---------------------------------------------------------------------------
// J_lane (Phase C-R1 section 6.5): max(R_ok + S_run, R_fail, W + S_failed,
// W_ok + S_run) + margin, from the session and route constants. Kept in step
// with HelperSessionConfig defaults by the qualification smoke (T-F04-1).

namespace {

struct BudgetInputs {
  int launchMs;          // POSIX exec-status bound; 0 on Windows
  int readyMs;           // MediaPipe route ready budget
  int resultMs;          // result wait
  int frameMs;           // frame write
  int frameCancelMs;     // Windows cancel confirmation; 0 on POSIX
  int stopMs;            // stop drain and exit wait (each)
  int cleanupMs;         // bounded force terminate / reap
  int marginMs;
};

constexpr int maxOf(int a, int b) { return a > b ? a : b; }

constexpr std::int64_t jointBudgetMs(const BudgetInputs& in) {
  const int stopRunning = in.stopMs + in.stopMs + in.cleanupMs;  // S_run
  const int stopFailed = in.stopMs + in.cleanupMs;               // S_failed
  const int readyOk = in.launchMs + in.readyMs;                  // R_ok
  const int readyFail = readyOk + stopFailed;                    // R_fail
  const int exchange = maxOf(in.frameMs + in.frameCancelMs + in.cleanupMs,
                             in.frameMs + in.resultMs);  // W
  const int exchangeOk = in.frameMs + in.resultMs;       // W_ok
  return static_cast<std::int64_t>(
             maxOf(maxOf(readyOk + stopRunning, readyFail),
                   maxOf(exchange + stopFailed, exchangeOk + stopRunning))) +
         in.marginMs;
}

constexpr BudgetInputs kWindowsBudget{0,    kMediaPipeHelperRouteReadyTimeoutMs,
                                      2000, 2000, 2000, 1000, 2000, 1000};
constexpr BudgetInputs kPosixBudget{2000, kMediaPipeHelperRouteReadyTimeoutMs,
                                    2000, 2000, 0,    1000, 2000, 1000};
static_assert(jointBudgetMs(kWindowsBudget) == 15000,
              "Phase C-R2 section 6.2: J_lane is 15000 ms on Windows");
static_assert(jointBudgetMs(kPosixBudget) == 17000,
              "Phase C-R2 section 6.2: J_lane is 17000 ms on POSIX");

}  // namespace

std::int64_t multiRegionShutdownBudgetMs() noexcept {
#ifdef _WIN32
  return jointBudgetMs(kWindowsBudget);
#else
  return jointBudgetMs(kPosixBudget);
#endif
}

// ---------------------------------------------------------------------------
// E7a public upper-body mapping (Phase D-R2 section 6.2).

std::optional<PublicUpperBody> PublicUpperBodyMapper::map(
    const std::optional<UpperBodyConsumption>& snapshot,
    LaneTerminalOutcome terminal,
    std::uint32_t currentLaneGeneration) noexcept {
  const auto stateOnly = [](PublicUpperBodyState state) {
    PublicUpperBody region;
    region.state = state;
    return region;
  };
  if (terminal == LaneTerminalOutcome::ContainmentIntegrityFailure) {
    return std::nullopt;  // R-1, R-4
  }
  if (terminal == LaneTerminalOutcome::OrdinaryFailure) {
    return stateOnly(PublicUpperBodyState::Failed);  // R-2, R-5: sticky latch
  }
  if (!snapshot) {
    return stateOnly(PublicUpperBodyState::Unobserved);  // R-3
  }
  switch (snapshot->availability) {
    case RegionAvailability::Failed:
      return stateOnly(PublicUpperBodyState::Failed);  // R-6
    case RegionAvailability::Unavailable:
    case RegionAvailability::Stopped:
      return stateOnly(PublicUpperBodyState::Unavailable);  // R-7, R-8
    case RegionAvailability::Available:
      break;
  }
  // R-9 to R-12: no current, well-formed observation of this lane generation
  // within min(E, 400 ms). E is already part of the freshness axis.
  const std::optional<UpperBodyObservation>& record = snapshot->record;
  if (!record || record->laneGeneration != currentLaneGeneration ||
      (snapshot->freshness != RegionFreshness::Fresh &&
       snapshot->freshness != RegionFreshness::Retained) ||
      snapshot->ageNs > kPublicMaxObservationAgeNs ||
      !isWellFormedUpperBodyContent(*record)) {
    return stateOnly(PublicUpperBodyState::Unobserved);
  }
  // The slot accepts strictly increasing capture sequences only, so an older
  // record cannot follow a newer one; if one did, it must not take a new id.
  if (lastObservationId_ != 0 &&
      record->captureSequence < lastCaptureSequence_) {
    return stateOnly(PublicUpperBodyState::Unobserved);
  }
  if (lastObservationId_ == 0 ||
      record->captureSequence != lastCaptureSequence_) {
    ++lastObservationId_;
    lastCaptureSequence_ = record->captureSequence;
  }
  // R-13.
  PublicUpperBody region;
  region.state = record->detection == RegionDetection::Observed
                     ? PublicUpperBodyState::Observed
                 : record->detection == RegionDetection::PartialObserved
                     ? PublicUpperBodyState::Partial
                     : PublicUpperBodyState::NoDetection;
  region.observationId = lastObservationId_;
  region.ageMs = static_cast<int>(snapshot->ageNs / 1000000u);
  static_assert(kPublicUpperBodyPartCount == kUpperBodyPartCount);
  for (std::size_t i = 0; i < kUpperBodyPartCount; ++i) {
    if (const std::optional<UnitDirection3>& part = record->parts[i]) {
      region.parts[i] = Vector3{part->x, part->y, part->z};
    }
  }
  return region;
}

// ---------------------------------------------------------------------------
// Production capture owner.

#if LVK_HAS_OPENCV_CAMERA
namespace {

class PreparedCoordinatorCapture final : public CoordinatorCaptureSource {
 public:
  explicit PreparedCoordinatorCapture(CameraSource& camera) : camera_(camera) {}

  bool start() override { return camera_.start(); }

  bool next(CoordinatorFrame& out) override {
    CameraFrame cameraFrame{};
    if (!camera_.nextFrame(cameraFrame)) {
      return false;
    }
    // E1: issues this read's capture identity, normalizes once into an
    // immutable frame, and releases the camera-owned image before
    // publication; no camera-owned Mat is retained or shared.
    out.preprocessed =
        preparer_.prepare(cameraFrame, std::chrono::steady_clock::now());
    out.frame = out.preprocessed.capturedFrame;
    return true;
  }

  void stop() override { camera_.stop(); }

 private:
  CameraSource& camera_;
  CapturedFramePreparer preparer_;
};

}  // namespace

std::unique_ptr<CoordinatorCaptureSource> createPreparedCoordinatorCapture(
    CameraSource& camera) {
  return std::make_unique<PreparedCoordinatorCapture>(camera);
}
#endif

// ---------------------------------------------------------------------------
// Test seam (qualification targets only).

#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
namespace multi_region_test_seam {
namespace {
Hook g_hook = nullptr;
void* g_hookUser = nullptr;
ClockNs g_clock = nullptr;
void* g_clockUser = nullptr;
WorkerCreated g_workerCreated = nullptr;
Counters g_counters;
}  // namespace

void install(Hook hook, void* hookUser, ClockNs clock, void* clockUser,
             WorkerCreated workerCreated) {
  g_hook = hook;
  g_hookUser = hookUser;
  g_clock = clock;
  g_clockUser = clockUser;
  g_workerCreated = workerCreated;
}

Counters counters() noexcept { return g_counters; }

}  // namespace multi_region_test_seam
#endif

namespace {

#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
using multi_region_test_seam::Point;
void hit(Point point, long long frameIndex = -1, bool written = false) {
  if (multi_region_test_seam::g_hook != nullptr) {
    multi_region_test_seam::Context context;
    context.frameIndex = frameIndex;
    context.frameWritten = written;
    multi_region_test_seam::g_hook(point, context,
                                   multi_region_test_seam::g_hookUser);
  }
}
#define LVK_MR_HIT(...) hit(__VA_ARGS__)
#define LVK_MR_COUNT(field) (++multi_region_test_seam::g_counters.field)
#else
#define LVK_MR_HIT(...) static_cast<void>(0)
#define LVK_MR_COUNT(field) static_cast<void>(0)
#endif

std::int64_t nowNs() noexcept {
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  if (multi_region_test_seam::g_clock != nullptr) {
    return multi_region_test_seam::g_clock(multi_region_test_seam::g_clockUser);
  }
#endif
  return steadyClockNanoseconds(std::chrono::steady_clock::now());
}

// Phase C-R2 section 6.6: at most one fixed line, attempted only if it
// cannot block. The exit status is the authoritative signal.
void writeNonBlockingDiagnostic(const char* text, std::size_t length) noexcept {
#ifdef _WIN32
  HANDLE handle = GetStdHandle(STD_ERROR_HANDLE);
  if (handle == nullptr || handle == INVALID_HANDLE_VALUE ||
      GetFileType(handle) != FILE_TYPE_PIPE) {
    return;  // only an anonymous pipe can be switched to PIPE_NOWAIT
  }
  DWORD mode = PIPE_READMODE_BYTE | PIPE_NOWAIT;
  if (!SetNamedPipeHandleState(handle, &mode, nullptr, nullptr)) {
    return;
  }
  DWORD written = 0;
  WriteFile(handle, text, static_cast<DWORD>(length), &written, nullptr);
#else
  const int flags = fcntl(STDERR_FILENO, F_GETFL, 0);
  if (flags < 0 || fcntl(STDERR_FILENO, F_SETFL, flags | O_NONBLOCK) != 0) {
    return;
  }
  const ssize_t ignored = write(STDERR_FILENO, text, length);
  static_cast<void>(ignored);
#endif
}

constexpr char kFastExitDiagnostic[] =
    "[multi-region] shutdown budget exceeded; fast exit\n";

// Phase C-R2 section 6.5 (OD-12), reachable only from contained execution
// and only after tryAdmitContainedExit() succeeded (EE). Skips static
// destructors and atexit handlers. Exit status 1.
[[noreturn]] void fastExitAdmitted() noexcept {
  LVK_MR_HIT(Point::FastExit);
  writeNonBlockingDiagnostic(kFastExitDiagnostic,
                             sizeof(kFastExitDiagnostic) - 1);
#ifdef _WIN32
  TerminateProcess(GetCurrentProcess(), 1);
#endif
  _exit(1);
}

// Phase D-R2 section 4.5 ownership hold: only the existing registry pump; no
// kill, no watchdog, no new mechanism, and no output (every further
// MotionFrame and diagnostic is suppressed while EE is false). Returns only
// once EE holds (the exit is then admitted). Remains here for the life of the
// process otherwise.
void ownershipHold() noexcept {
  LVK_MR_HIT(Point::HoldEnter);
  constexpr auto kHoldSlice = std::chrono::milliseconds(25);
  for (;;) {
    try {
      HelperProcessCleanupRegistry::instance().pump();
    } catch (...) {
      // pump() takes a mutex; any failure leaves ownership unchanged.
    }
    if (tryAdmitContainedExit()) {
      break;
    }
    LVK_MR_COUNT(holdSlices);
    LVK_MR_HIT(Point::HoldSlice);
    std::this_thread::sleep_for(kHoldSlice);
  }
  LVK_MR_HIT(Point::HoldExit);
}

// An EE-gated fast-exit edge: taken only when the exit is admitted.
void fastExitIfEligible() noexcept {
  if (tryAdmitContainedExit()) {
    fastExitAdmitted();
  }
}

// #673: the lane as reported. The terminal outcome is sticky, so a failed
// lane stays Failed through its own cleanup.
PoseDiagnosticsLane poseDiagnosticsLane(LaneStatus status,
                                        LaneTerminalOutcome terminal) noexcept {
  if (terminal != LaneTerminalOutcome::None) {
    return PoseDiagnosticsLane::Failed;
  }
  switch (status) {
    case LaneStatus::NotStarted: return PoseDiagnosticsLane::NotStarted;
    case LaneStatus::Starting:
    case LaneStatus::Recovering: return PoseDiagnosticsLane::Starting;
    case LaneStatus::Available: return PoseDiagnosticsLane::Available;
    case LaneStatus::Failed: return PoseDiagnosticsLane::Failed;
    case LaneStatus::Stopping: return PoseDiagnosticsLane::Stopping;
    case LaneStatus::Stopped:
    case LaneStatus::StopDeferred:
    case LaneStatus::StopUnknown: return PoseDiagnosticsLane::Stopped;
  }
  return PoseDiagnosticsLane::Stopped;
}

// Low-rate bound of the Pose report: at most one attempt per interval,
// whether or not the sink accepted it.
constexpr std::int64_t kPoseDiagnosticsIntervalNs = 1000000000;

class Coordinator {
 public:
  Coordinator(const MultiRegionCoordinatorInputs& in,
              const MultiRegionCoordinatorOptions& options)
      : in_(in), options_(options), outputVersion_(options.outputVersion) {}

  int run();

 private:
  enum class EndReason { Completed, Stop, CaptureFailure, Integrity };

  bool admitFrame(const TrackingSample& sample, long long frameIndex);
  void observePoseCapture(std::int64_t captureReadDoneNs) noexcept;
  void observePoseSnapshot(
      const std::optional<UpperBodyConsumption>& snapshot) noexcept;
  void reportPoseDiagnostics() noexcept;
  std::int64_t observeEnd();
  int shutdown(EndReason reason, std::int64_t t0);
  int exitAfterHoldIfNeeded(int status);

  const MultiRegionCoordinatorInputs& in_;
  const MultiRegionCoordinatorOptions& options_;
  // One schema version per producer session.
  const MotionFrameOutputVersion outputVersion_;
  PublicUpperBodyMapper publicUpperBody_;
  // Exactly one Pose worker (E5-R1). Destroyed only after a confirmed join.
  std::unique_ptr<PoseLaneWorker> pose_;
  bool poseThreadStarted_ = false;
  bool cameraStarted_ = false;
  // #673: capture-thread evidence of the report under construction.
  PoseRuntimeDiagnostics poseReport_;
  std::optional<std::int64_t> lastCaptureReadDoneNs_;
  std::optional<std::int64_t> lastPoseReportNs_;
  // #676: the recovery line last accepted by the sink.
  PoseRecoveryDiagnostics lastPoseRecovery_;
};

void Coordinator::observePoseCapture(std::int64_t captureReadDoneNs) noexcept {
  if (lastCaptureReadDoneNs_) {
    poseReport_.frameInterval.recordBetweenNs(*lastCaptureReadDoneNs_,
                                              captureReadDoneNs);
  }
  lastCaptureReadDoneNs_ = captureReadDoneNs;
}

void Coordinator::observePoseSnapshot(
    const std::optional<UpperBodyConsumption>& snapshot) noexcept {
  // Without a snapshot or a consistent record this frame has no age:
  // unavailable, never 0 and never the age of an earlier frame.
  poseReport_.observationAgeCurrent =
      snapshot && snapshot->record.has_value() &&
      snapshot->freshness != RegionFreshness::InconsistentTime;
  if (poseReport_.observationAgeCurrent) {
    poseReport_.observationAge.recordUs(snapshot->ageNs / 1000u);
  }
}

void Coordinator::reportPoseDiagnostics() noexcept {
  if (in_.poseDiagnostics == nullptr ||
      loadProcessIntegrity() == ProcessIntegrity::Compromised) {
    return;
  }
  if (poseReport_.outputFrames < kPoseDiagnosticsCap) {
    ++poseReport_.outputFrames;
  }
  const std::int64_t now = nowNs();
  if (lastPoseReportNs_ && now >= *lastPoseReportNs_ &&
      now - *lastPoseReportNs_ < kPoseDiagnosticsIntervalNs) {
    return;
  }
  PoseRuntimeDiagnostics report = poseReport_;
  PoseRecoveryDiagnostics recovery;
  if (pose_) {
    // Status, then outcome, then the worker's copy: a failure's reason is
    // published before its outcome, and its outcome before any later status.
    const LaneStatus status = pose_->statusMirror();
    const LaneTerminalOutcome terminal = pose_->terminalOutcomeMirror();
    const PoseWorkerDiagnostics worker = pose_->latestDiagnostics();
    report.lane = poseDiagnosticsLane(status, terminal);
    if (report.lane == PoseDiagnosticsLane::Failed) {
      report.failureReason = worker.failureReason == PoseFailureReason::None
                                 ? PoseFailureReason::Unknown
                                 : worker.failureReason;
    }
    const UpperBodyRegionCounters& capture = pose_->captureCounters();
    report.offered = capture.offered;
    report.superseded = capture.superseded;
    report.skippedLaneUnavailable = capture.skippedLaneUnavailable;
    report.skippedContention = capture.skippedContention;
    report.missedTicks = capture.missedTicks;
    report.expiredAtOutput = capture.expiredAtConsumption;
    report.snapshotContention = pose_->snapshotContention();
    report.dispatched = worker.counters.dispatched;
    report.completed = worker.completed;
    report.observed = worker.counters.completedObserved;
    report.partial = worker.counters.completedPartial;
    report.noDetection = worker.counters.completedNoDetection;
    report.onTime = worker.counters.onTime;
    report.late = worker.counters.lateAccepted;
    report.expiredBeforeDispatch = worker.counters.expiredBeforeDispatch;
    report.expiredAtPublication = worker.counters.expiredAtPublication;
    report.captureToDispatch = worker.captureToDispatch;
    report.exchange = worker.exchange;
    report.resultWait = worker.resultWait;
    report.inference = worker.inference;
    report.captureToResult = worker.captureToResult;
    report.observationInterval = worker.observationInterval;
    recovery = worker.recovery;
  }
  lastPoseReportNs_ = now;
  char line[kPoseDiagnosticsMaxLineBytes];
  // #676: only once a recoverable timeout happened, only when it says
  // something new, and in this same slot. First, because it is the rarer
  // line; a refused one is offered again in the next slot.
  if (recovery.timeouts > 0 && !(recovery == lastPoseRecovery_)) {
    const std::size_t recoveryLength =
        formatPoseRecoveryDiagnostics(recovery, line, sizeof(line));
    if (recoveryLength > 0 &&
        in_.poseDiagnostics->tryWriteLine(line, recoveryLength)) {
      lastPoseRecovery_ = recovery;
    }
  }
  const std::size_t length =
      formatPoseRuntimeDiagnostics(report, line, sizeof(line));
  if (length > 0) {
    // A dropped report is not retried: the next one supersedes it.
    static_cast<void>(in_.poseDiagnostics->tryWriteLine(line, length));
  }
}

bool Coordinator::admitFrame(const TrackingSample& sample,
                             long long frameIndex) {
  // Phase D-R2 section 4.4, steps 1-5.
  static_cast<void>(frameIndex);  // test-seam context only
  LVK_MR_HIT(Point::WriteBeforeP1, frameIndex);
  if (loadProcessIntegrity() == ProcessIntegrity::Compromised) {  // R-0
    LVK_MR_COUNT(framesSuppressedP1);
    return false;
  }
  LVK_MR_HIT(Point::WriteAfterP1, frameIndex);
  PublicUpperBody upperBody;  // Unavailable while no Pose lane exists.
  if (pose_) {
    // LP-PUB: a non-blocking private snapshot (v1 does not serialize it).
    const std::optional<UpperBodyConsumption> snapshot = pose_->trySnapshot();
    const LaneTerminalOutcome terminal =
        snapshot ? snapshot->terminalOutcome : pose_->terminalOutcomeMirror();
    if (!snapshot) {
      LVK_MR_COUNT(snapshotsContended);
    }
    observePoseSnapshot(snapshot);
    if (terminal == LaneTerminalOutcome::ContainmentIntegrityFailure) {
      LVK_MR_COUNT(framesSuppressedSnapshot);  // R-1 / R-4
      return false;
    }
    if (outputVersion_ == MotionFrameOutputVersion::V2) {
      const std::optional<PublicUpperBody> mapped = publicUpperBody_.map(
          snapshot, terminal, snapshot ? snapshot->laneGeneration : 0);
      if (!mapped) {
        return false;  // integrity only, already suppressed above
      }
      upperBody = *mapped;
    }
  }
  LVK_MR_HIT(Point::WriteAfterSnapshot, frameIndex);
  std::ostringstream serialized;
  if (outputVersion_ == MotionFrameOutputVersion::V2) {
    writeMotionFrameV2Json(serialized, sample, upperBody);
  } else {
    writeMotionFrameJson(serialized, sample);
  }
  const std::string line = serialized.str();
  LVK_MR_HIT(Point::WriteAfterSerialize, frameIndex);
  if (loadProcessIntegrity() == ProcessIntegrity::Compromised) {  // LP-INT
    LVK_MR_COUNT(framesSuppressedP2);
    return false;
  }
  LVK_MR_HIT(Point::WriteAfterP2, frameIndex);
  // Admitted: the single writer completes the whole line (never aborted).
  in_.out->write(line.data(), static_cast<std::streamsize>(line.size()));
  in_.out->flush();
  LVK_MR_COUNT(framesAdmitted);
  LVK_MR_HIT(Point::WriteAfterFlush, frameIndex, true);
  return true;
}

// Phase C-R2 section 6.2 (E6-D-R1 F02): T0 is read immediately at the main
// thread's first end observation -- the stop flag, a capture start or read
// failure, integrity, or completion -- before any diagnostic is written. The
// single absolute deadline is derived from it once, in shutdown(); it is
// never re-read, reset, or extended.
std::int64_t Coordinator::observeEnd() {
  const std::int64_t t0 = nowNs();
  LVK_MR_HIT(Point::EndObserved);
  return t0;
}

int Coordinator::exitAfterHoldIfNeeded(int status) {
  // C4 / every startup exit: a normal return is self-initiated too.
  if (!tryAdmitContainedExit()) {
    ownershipHold();
  }
  return status;
}

int Coordinator::run() {
  std::ostream& err = *in_.err;
  // 1. The immutable decision was established by the caller (Contained).
  // 2-3. Authorized contained Face start, before the camera (existing order).
  // E6-D-R2: an exception out of the Face start never bypasses EE or the
  // ownership hold. The session's start() scope guard has already classified
  // a still-unclassified contained launch (resolving its release, storing P
  // and the child's witness) before the exception reached here.
  bool faceStarted = false;
  std::exception_ptr faceStartException;
  try {
    faceStarted = in_.face->start();
  } catch (...) {
    faceStartException = std::current_exception();
  }
  LVK_MR_HIT(Point::FaceStartReturned);
  if (!faceStarted) {
    if (loadProcessIntegrity() == ProcessIntegrity::Compromised) {
      // Phase D-R2 section 4.5: no camera; ownership hold; exit 1.
      // E6-D-R1 (F01): the Face backend is the direct owner of a child its
      // failed launch retained (the transfer did not confirm a commit). Its
      // existing stop() is that owner's authorized cleanup (bounded; it
      // confirms the exact witness on its own confirmed reap, or commits the
      // child with its witness to the registry), so it runs before the
      // registry-only hold, which could otherwise never observe the release.
      in_.face->stop();
      LVK_MR_HIT(Point::FaceDirectCleanupReturned);
      ownershipHold();
      return 1;
    }
    if (faceStartException) {
      // Integrity intact: the ordinary exception propagates unchanged, but
      // only once exit is admitted (EE), like every self-initiated exit.
      LVK_MR_HIT(Point::FaceStartException);
      if (!tryAdmitContainedExit()) {
        ownershipHold();
      }
      std::rethrow_exception(faceStartException);
    }
    err << "Failed to start tracking backend: " << in_.faceBackendLabel
        << ".\n";
    return exitAfterHoldIfNeeded(1);
  }
  // 4. Exactly one Pose worker, authorized by the same decision. A refusal,
  // a failed thread start, or a later ordinary Pose failure is lane-local:
  // Face continues contained (OD-2). The worker's own bounded replacement of
  // a timed-out session (#676) stays inside it and reuses its authorized
  // configuration: there is no second worker and no retry with weaker
  // containment.
  {
    PoseLaneWorker::CreateResult created = PoseLaneWorker::create(
        *in_.decision, in_.poseRouteConfig, in_.posePolicy);
    pose_ = std::move(created.worker);
    if (pose_) {
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
      if (multi_region_test_seam::g_workerCreated != nullptr) {
        multi_region_test_seam::g_workerCreated(
            *pose_, multi_region_test_seam::g_hookUser);
      }
#endif
      poseThreadStarted_ = pose_->start();
    }
  }
  LVK_MR_HIT(Point::PoseStarted);
  // 5. Camera only after the startup decisions (the existing backend-first
  // order). A failure ends through the shutdown checkpoints, which stop and
  // confirm the lanes already started.
  if (!in_.capture->start()) {
    const std::int64_t t0 = observeEnd();
    err << "Failed to start local camera source: " << in_.cameraSourceLabel
        << ".\n";
    return shutdown(EndReason::CaptureFailure, t0);
  }
  cameraStarted_ = true;
  LVK_MR_HIT(Point::CameraStarted);

  auto nextFrameTime = std::chrono::steady_clock::now();
  EndReason reason = EndReason::Completed;
  std::int64_t t0 = 0;
  for (long long frameIndex = 0;; ++frameIndex) {
    // Iteration boundary: stop, integrity, completion (T0 observations).
    LVK_MR_HIT(Point::IterationBoundary, frameIndex);
    if (options_.stopFlag != nullptr && *options_.stopFlag != 0) {
      t0 = observeEnd();
      reason = EndReason::Stop;
      break;
    }
    if (loadProcessIntegrity() == ProcessIntegrity::Compromised) {
      t0 = observeEnd();
      reason = EndReason::Integrity;
      break;
    }
    if (!options_.continuous && frameIndex >= options_.frameCount) {
      t0 = observeEnd();
      reason = EndReason::Completed;
      break;
    }
    CoordinatorFrame captured;
    if (!in_.capture->next(captured)) {
      t0 = observeEnd();
      err << "Local camera source stopped before all frames were emitted.\n";
      reason = EndReason::CaptureFailure;
      break;
    }
    // OD-6: one synchronous Face exchange per captured frame; never waits
    // for Pose. The #589 replacement (if any) runs inside this call.
    const TrackingSample sample = in_.face->track(captured.preprocessed);
    LVK_MR_COUNT(faceExchanges);
    LVK_MR_HIT(Point::FaceTrackReturned, frameIndex);
    if (captured.frame) {
      observePoseCapture(captured.frame->captureReadDoneNs());
    }
    if (pose_ && poseThreadStarted_ && captured.frame) {
      // The same immutable frame; the grid gate and mailbox never wait.
      const PoseLaneWorker::CaptureOffer offer =
          pose_->offerCapturedFrame(captured.frame);
      LVK_MR_COUNT(poseOffers);
      if (offer.gate.decision == GridGateDecision::Offer) {
        poseReport_.captureToSubmit.recordBetweenNs(
            captured.frame->captureReadDoneNs(), nowNs());
      }
    }
    LVK_MR_HIT(Point::PoseOffered, frameIndex);
    if (admitFrame(sample, frameIndex)) {
      reportPoseDiagnostics();
    }
    const double nominalFps = captured.preprocessed.cameraFrame.nominalFps;
    // Release this iteration's frame references before pacing or the next
    // read (capture holds at most one CapturedFrame).
    captured = CoordinatorFrame{};
    if (options_.realtime && nominalFps > 0.0 &&
        (options_.continuous || frameIndex + 1 < options_.frameCount)) {
      nextFrameTime +=
          std::chrono::duration_cast<std::chrono::steady_clock::duration>(
              std::chrono::duration<double>(1.0 / nominalFps));
      std::this_thread::sleep_until(nextFrameTime);
    }
  }
  return shutdown(reason, t0);
}

int Coordinator::shutdown(EndReason reason, std::int64_t t0) {
  // T0 was read at the first end observation (observeEnd), before any
  // diagnostic; the single absolute deadline is derived from it here.
  const std::int64_t deadline = t0 + multiRegionShutdownBudgetMs() * 1000000;
  LVK_MR_HIT(Point::ShutdownT0);
  // C0: stopRequested, mailbox close, slot close.
  if (pose_) {
    pose_->requestStop();
  }
  LVK_MR_HIT(Point::C0Done);
  // C1.
  LVK_MR_HIT(Point::C1);
  if (nowNs() >= deadline) {
    fastExitIfEligible();
  }
  if (cameraStarted_) {
    in_.capture->stop();
  }
  LVK_MR_HIT(Point::CameraStopReturned);
  // C2.
  LVK_MR_HIT(Point::C2);
  if (nowNs() >= deadline) {
    fastExitIfEligible();
  }
  in_.face->stop();
  LVK_MR_HIT(Point::FaceStopReturned);
  // C3: confirmed native termination within the remaining budget. The
  // completion notification is never consulted; a join error is not a
  // confirmation; the deadline is never restarted or extended.
  LVK_MR_HIT(Point::C3);
  bool joined = true;
  if (pose_ && poseThreadStarted_) {
    const std::int64_t remainingNs = std::max<std::int64_t>(0, deadline - nowNs());
    const PoseLaneJoinResult result = pose_->timedJoin(
        std::chrono::milliseconds((remainingNs + 999999) / 1000000));
    joined = result == PoseLaneJoinResult::Joined;
  }
  if (!joined) {
    LVK_MR_HIT(Point::C3NotJoined);
    fastExitIfEligible();
    // EE false: no fast exit; hold ownership until EE, then the now
    // eligible fast exit (the Pose thread is still unconfirmed, so main must
    // not return into static destruction).
    ownershipHold();
    fastExitAdmitted();
  }
  LVK_MR_HIT(Point::C3Joined);
  // A compromise observed at any point (including during shutdown) makes
  // the exit status 1.
  const int status =
      reason == EndReason::CaptureFailure || reason == EndReason::Integrity ||
              loadProcessIntegrity() == ProcessIntegrity::Compromised
          ? 1
          : 0;
  const int result = exitAfterHoldIfNeeded(status);
  // C4: normal destruction only after confirmed termination.
  pose_.reset();
  LVK_MR_HIT(Point::NormalReturn);
  return result;
}

}  // namespace

int runMultiRegionCoordinator(const MultiRegionCoordinatorInputs& inputs,
                              const MultiRegionCoordinatorOptions& options) {
  if (inputs.decision == nullptr ||
      inputs.decision->kind() != ContainmentDecisionKind::Contained ||
      inputs.capture == nullptr || inputs.face == nullptr ||
      inputs.out == nullptr || inputs.err == nullptr) {
    // Never reached by a valid caller; nothing has been launched.
    if (inputs.err != nullptr) {
      *inputs.err << kContainmentStartupAbortDiagnostic << "\n";
    }
    return kContainmentStartupAbortExitCode;
  }
  Coordinator coordinator(inputs, options);
  return coordinator.run();
}

}  // namespace lvk::tracker
