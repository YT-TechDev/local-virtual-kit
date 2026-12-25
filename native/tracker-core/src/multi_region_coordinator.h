#pragma once

// v0.16.0 Phase E / E6-D (AL-0): the dormant multi-region coordinator.
//
// Composes E0d (ContainmentDecision), E1 (FrameRef), E3 (grid gate, slot),
// E4c (Pose route), E5 (PoseLaneWorker), the existing Face TrackingBackend
// (including the #589 single-attempt replacement), the cleanup registry, and
// the process integrity latch (containment_integrity.h) into the adopted
// Phase C-R2 section 6 and 8 coordinator, amended by Phase D-R2 section 4:
//
//   activation  kMultiRegionQualifiedPlatforms is compiled EMPTY (Phase D-R2
//               section 3.2, OD-D14): no platform is formally qualified.
//               kMultiRegionExperimentalPlatforms separately enables Windows
//               for explicitly selected local development (section 20.12).
//               Every other platform, a host below the prerequisite, and a
//               launch without the private admission capability get the
//               adopted OD-17(b) abort before any helper, camera, or
//               MotionFrame. There is no environment, file, or remote bypass.
//   startup     decision (caller) -> authorized contained Face start and
//               verification -> one Pose worker -> camera start.
//   capture     one camera owner; one synchronous Face exchange per captured
//               frame (OD-6); the same immutable FrameRef offered to Pose
//               through the E3 grid gate and E5 mailbox (never waits).
//   output      MotionFrame v1 by default, through the LP-INT write cycle
//               (Phase D-R2 section 4.4): P(acquire), LP-PUB snapshot,
//               serialize, P(acquire) again, then one write + flush. The
//               version is fixed per run by outputVersion; the production
//               development route (main.cpp) selects v2.
//   shutdown    one absolute steady-clock budget from T0, checkpoints C0-C4
//               (C-R2 section 6.3); fast-exit edges and every self-initiated
//               exit gated by EE (containment_integrity.h); ownership hold
//               while EE is false; no deadline thread (OD-18 rejected).
//
// Legacy Face-only execution never enters this component.

#include "camera_source.h"
#include "captured_frame.h"
#include "containment_setup.h"
#include "frame_preprocessor.h"
#include "helper_process_session.h"
#include "motion_frame_writer.h"
#include "region_fusion.h"
#include "region_schedule_policy.h"
#include "tracking_backend.h"

#include <array>
#include <csignal>
#include <cstdint>
#include <iosfwd>
#include <memory>
#include <optional>
#include <string>

namespace lvk::tracker {

class PoseDiagnosticsSink;
class PoseLaneWorker;

// ---------------------------------------------------------------------------
// Activation boundary.

// The compiled qualified-platform set (Phase D-R2 section 3.2). E6-D: empty.
// E6-Q(p) is the only unit that may add a platform, together with its AG-C(p)
// test list (tools/check-multi-region-activation.mjs).
inline constexpr std::array<ContainmentPlatform, 0>
    kMultiRegionQualifiedPlatforms{};
static_assert(kMultiRegionQualifiedPlatforms.size() == 0,
              "E6-D is AL-0: the qualified-platform set must stay empty");

bool isMultiRegionQualifiedPlatform(ContainmentPlatform platform) noexcept;

// The compiled experimental-development set (TRACKING_SPEC section 20.12):
// platforms whose multi-region route may run for explicitly selected local
// development before formal qualification. Membership is not qualification
// and is never reported as such; every containment, prerequisite, and
// admission requirement applies unchanged.
inline constexpr std::array<ContainmentPlatform, 1>
    kMultiRegionExperimentalPlatforms{ContainmentPlatform::Windows};

bool isMultiRegionExperimentalPlatform(ContainmentPlatform platform) noexcept;

// The only eligibility evidence production code may pass to E0d: membership
// of the build target in each compiled set, kept apart, and the platform
// prerequisite (the Windows version predicate; denied elsewhere).
ContainmentQualification multiRegionQualificationForHost() noexcept;

// ---------------------------------------------------------------------------
// Joint budget (Phase C-R1 section 6.5, Phase C-R2 section 6.2), derived from
// the session constants (T-F04-1).
std::int64_t multiRegionShutdownBudgetMs() noexcept;

// ---------------------------------------------------------------------------
// Capture boundary: one camera owner. next() performs one read and the E1
// single normalization; `frame` is the same immutable FrameRef the Face
// exchange consumes (or null when the read was rejected).
struct CoordinatorFrame {
  PreprocessedFrame preprocessed{};
  FrameRef frame;
};

class CoordinatorCaptureSource {
 public:
  virtual ~CoordinatorCaptureSource() = default;
  virtual bool start() = 0;
  virtual bool next(CoordinatorFrame& out) = 0;
  virtual void stop() = 0;
};

#if LVK_HAS_OPENCV_CAMERA
// The production capture owner: one CameraSource read and the E1
// CapturedFramePreparer per next(); the published FrameRef is the one the
// Face exchange consumes and the one offered to Pose. `camera` must outlive
// the returned source.
std::unique_ptr<CoordinatorCaptureSource> createPreparedCoordinatorCapture(
    CameraSource& camera);
#endif

// ---------------------------------------------------------------------------
// E7a: private Pose snapshot -> public upper-body region (Phase D-R2 section
// 6.2, rows R-1 to R-13).

// Public age bound: inclusive, compared in nanoseconds before rounding down
// to whole milliseconds.
inline constexpr std::uint64_t kPublicMaxObservationAgeNs = 400000000ull;

// One producer session's mapping. It assigns the public observationId: a
// session counter from 1 that advances when a newer record is first mapped to
// a public observation, and never exposes the capture sequence.
class PublicUpperBodyMapper {
 public:
  // `snapshot` is empty when the slot was contended; `terminal` is then the
  // latch mirror, and otherwise the snapshot's own terminal outcome. Returns
  // std::nullopt for a containment-integrity failure, which has no public
  // state: the caller must suppress the frame.
  std::optional<PublicUpperBody> map(
      const std::optional<UpperBodyConsumption>& snapshot,
      LaneTerminalOutcome terminal,
      std::uint32_t currentLaneGeneration) noexcept;

 private:
  std::uint64_t lastObservationId_ = 0;
  std::uint64_t lastCaptureSequence_ = 0;  // valid once lastObservationId_ > 0
};

enum class MotionFrameOutputVersion : std::uint8_t { V1, V2 };

struct MultiRegionCoordinatorOptions {
  int frameCount = 0;
  bool continuous = false;
  bool realtime = false;
  // The process stop flag (SIGINT/SIGTERM); may be null.
  volatile std::sig_atomic_t* stopFlag = nullptr;
  // Read once when the run starts and fixed for the producer session. The
  // production development route selects V2.
  MotionFrameOutputVersion outputVersion = MotionFrameOutputVersion::V1;
};

struct MultiRegionCoordinatorInputs {
  // Must be Contained; anything else returns the OD-17(b) status untouched.
  const ContainmentDecision* decision = nullptr;
  CoordinatorCaptureSource* capture = nullptr;
  // The Face lane: an existing TrackingBackend constructed from a
  // configuration authorized by `decision` (createContainedFaceConfig).
  TrackingBackend* face = nullptr;
  std::string faceBackendLabel;
  std::string cameraSourceLabel;
  // The Pose route (E4c); authorized by PoseLaneWorker::create.
  HelperSessionConfig poseRouteConfig;
  UpperBodySchedulePolicy posePolicy = UpperBodySchedulePolicy::nominal();
  std::ostream* out = nullptr;  // MotionFrame lines (outputVersion)
  std::ostream* err = nullptr;  // existing fixed diagnostics
  // #673: receives one aggregate Pose report about once per second, on the
  // coordinator thread, after an admitted frame was written. Null (the
  // default) reports nothing.
  PoseDiagnosticsSink* poseDiagnostics = nullptr;
};

// Runs contained multi-region execution and returns the exit status for a
// normal return from main (0, or 1 after a startup failure, capture failure,
// or integrity compromise). A fast exit never returns. The ownership hold
// returns only once EE holds.
int runMultiRegionCoordinator(const MultiRegionCoordinatorInputs& inputs,
                              const MultiRegionCoordinatorOptions& options);

#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
namespace multi_region_test_seam {

enum class Point : std::uint8_t {
  FaceStartReturned,
  PoseStarted,
  CameraStarted,
  IterationBoundary,
  FaceTrackReturned,
  PoseOffered,
  WriteBeforeP1,
  WriteAfterP1,
  WriteAfterSnapshot,
  WriteAfterSerialize,
  WriteAfterP2,
  WriteAfterFlush,
  ShutdownT0,
  C0Done,
  C1,
  CameraStopReturned,
  C2,
  FaceStopReturned,
  C3,
  C3Joined,
  C3NotJoined,
  HoldEnter,
  HoldSlice,
  HoldExit,
  FastExit,
  NormalReturn,
  // E6-D-R1 (F02): the main thread's first end observation (stop flag,
  // capture start or read failure, integrity, completion); T0 is already
  // recorded when this fires, before any diagnostic is written.
  EndObserved,
  // E6-D-R1 (F01): Face start failed with a compromise; the Face backend (the
  // direct owner of any retained child) was stopped before the hold.
  FaceDirectCleanupReturned,
  // E6-D-R2: the Face start threw with P intact; exit admission is taken
  // (holding while EE is false) before the exception is rethrown.
  FaceStartException,
};

struct Context {
  long long frameIndex = -1;
  bool frameWritten = false;
};

using Hook = void (*)(Point point, const Context& context, void* user);
using ClockNs = std::int64_t (*)(void* user) noexcept;

// Invoked once on the coordinator thread after the single Pose worker was
// created and before its start(), so qualification can install E5 hooks and
// join faults on the coordinator-owned worker.
using WorkerCreated = void (*)(PoseLaneWorker& worker, void* user);

// Installed before runMultiRegionCoordinator(); qualification targets only.
void install(Hook hook, void* hookUser, ClockNs clock, void* clockUser,
             WorkerCreated workerCreated = nullptr);

struct Counters {
  long long framesAdmitted = 0;
  long long framesSuppressedP1 = 0;
  long long framesSuppressedSnapshot = 0;
  long long framesSuppressedP2 = 0;
  long long faceExchanges = 0;
  long long poseOffers = 0;
  long long snapshotsContended = 0;
  long long holdSlices = 0;
};
Counters counters() noexcept;

}  // namespace multi_region_test_seam
#endif

}  // namespace lvk::tracker
