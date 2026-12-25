#pragma once

#include "helper_cleanup_lane.h"
#include "helper_message.h"
#include "helper_tracking_result.h"

#include <cstdint>
#include <memory>
#include <string>
#include <vector>

namespace lvk::tracker {

// v0.13.0 reusable, opt-in, Native Core-owned helper session (#533), extended
// with an opt-in bounded private frame transport (#534) and a closed
// child-invocation-mode selector (#568).
//
// Owns a single helper child process, a bounded private control channel
// (parent->child stdin, child->parent stdout, child->parent stderr), and,
// only when HelperSessionConfig::enableFrameTransport is set, a second
// private anonymous pipe carrying exactly one bounded BGR24 frame packet per
// track() exchange (see helper_frame_packet.h for the packet format). By
// default (HelperInvocationMode::SyntheticSession) it drives the existing
// lvk-synthetic-helper in its interactive "--session" mode; in
// HelperInvocationMode::ExactArguments it launches the configured executable
// with the caller's exact argv instead, e.g. a real interpreter/script child.
// Either way this is one bounded request/(frame)/result exchange per track()/
// trackWithFrame() call, mapped to a TrackingSample by the caller through the
// existing createTrackingSampleFromHelperResult boundary.
//
// #533's track() sends NO camera frame pixels and is completely unchanged
// when enableFrameTransport is false (the default). enableFrameTransport
// controls only the private frame endpoint's creation/inheritance and frame
// writes -- it is independent of argv construction, including in
// ExactArguments mode, where it never adds "--session-frame-mode" or any
// other flag. All helper stdout/stderr stay private to Native Core; only
// generic parent diagnostic categories are ever exposed. The session state is
// Native Core-internal and is never added to MotionFrame. This layer adds no
// socket, shared-memory, temp-file, or network behavior; the frame pipe is a
// second private anonymous pipe, not a named pipe, socket, or file.

// v0.13.0 (#580): closed, Native Core-internal helper stderr handling policy.
//
// StrictPrefixedDiagnostics is the existing default and is behaviorally
// unchanged: every non-empty child stderr line must be bounded
// (kHelperMaxLineBytes) and begin with the safe "[helper] " prefix; any
// unsafe, malformed, oversized, or unterminated unprefixed content fails the
// session closed, and only a count -- never raw content -- is ever retained.
//
// BoundedOpaqueDiscard is selected ONLY by the two MediaPipe route factories:
// createMediaPipeHelperRouteConfig() for the explicit MediaPipe Face
// Landmarker development route and, under Phase C R4, the dormant
// createMediaPipePoseHelperRouteConfig() (no production caller at AL-0).
// Their children inherit a compiled third-party native library that writes
// its own unprefixed diagnostic lines directly to the stderr file descriptor,
// outside any Python-level logging. Under it, child stderr bytes are treated as
// untrusted and opaque: never parsed, classified, echoed, forwarded,
// reserialized, logged, or persisted. Only a numeric running total of bytes is
// maintained, bounded to exactly kHelperOpaqueStderrMaxBytes per session, with
// buffered bytes discarded immediately after being safely added to the total.
// Exceeding the bound fails the session closed. This is Native Core-internal
// only: never serialized into MotionFrame and never exposed through a public
// CLI flag.
enum class HelperStderrPolicy {
  StrictPrefixedDiagnostics,
  BoundedOpaqueDiscard,
};

// v0.13.0 (#580): the exact fixed per-session maximum number of opaque child
// stderr bytes tolerated under HelperStderrPolicy::BoundedOpaqueDiscard
// (64 KiB). Not user-configurable and never exposed publicly or in
// MotionFrame. Shared so the deterministic session smoke can prove the exact
// boundary and overflow-safe accounting without a real child.
inline constexpr unsigned long long kHelperOpaqueStderrMaxBytes =
    64ull * 1024ull;

// v0.13.0 (#580): overflow-safe opaque-stderr byte accounting shared by the
// session's BoundedOpaqueDiscard branch and its deterministic smoke. Returns
// true and adds `incoming` to `total` iff the result stays within
// kHelperOpaqueStderrMaxBytes; returns false and leaves `total` unchanged if it
// would exceed the fixed bound. The remaining allowance is computed before the
// addition (total is invariantly <= the bound), so a huge `incoming` can never
// wrap the total. Pure, allocation-free, and noexcept.
bool accumulateOpaqueStderrBytes(
    unsigned long long& total, unsigned long long incoming) noexcept;

// Native Core-internal session lifecycle. Never serialized into MotionFrame.
enum class HelperSessionState {
  NotStarted,
  Starting,
  Ready,
  Running,
  Stopping,
  Stopped,
  Failed,
};

// Generic, safe parent diagnostic categories. The raw child stdout/stderr are
// never surfaced; only these categories may be reported by the parent.
enum class HelperDiagnosticCategory {
  None,
  LaunchFailure,
  ReadyTimeout,
  MalformedMessage,
  ResultTimeout,
  ChildExit,
  ShutdownTimeout,
  // v0.13.0 (#534): frame-transport-specific failures. Both fail the session
  // closed exactly like the existing categories above; no raw frame bytes are
  // ever included in any diagnostic.
  FrameWriteTimeout,
  FrameAckMismatch,
};

const char* helperDiagnosticCategoryLabel(HelperDiagnosticCategory category);

// v0.13.0 (#592): closed, Native Core-internal disposition describing how a
// failed generation's directly owned child was resolved by
// resolveChildCleanup() immediately before the existing #589 single-attempt
// ResultTimeout recovery constructs its replacement. NotApplicable is only
// the pre-resolution default; it is never reported to any owner -- the
// tracking backend normalizes it to Unknown at the reporting boundary before
// emitting the fixed diagnostic line. Never serialized into MotionFrame.
enum class HelperChildCleanupDisposition {
  NotApplicable,
  ConfirmedRelease,
  DeferredRegistryTransfer,
  Unknown,
};

const char* helperChildCleanupDispositionLabel(
    HelperChildCleanupDisposition disposition);

// v0.16.0 Phase E / E6-D (Phase D-R2 section 4.2): the containment
// classification of this session's launch, recorded by start() from the
// exact launch path (never inferred from the generic LaunchFailure category,
// a registry count, or a termination request). Native Core-internal; never
// serialized into MotionFrame.
//
//   NotContained          policy None, or no launch was attempted
//   FailedBeforeChild     contained launch failed before any child existed
//   Verified              the child's containment was affirmatively verified
//                         (Windows: IsProcessInJob succeeded and reported
//                         membership, before READY; Linux: a valid READY
//                         line, which only an exec'd helper can emit, and
//                         exec requires its checked PR_SET_PDEATHSIG and
//                         parent re-check); any later failure is an ordinary
//                         contained-session failure
//   UnverifiedReleased    membership unverified or unknown, release
//                         confirmed: an ordinary launch failure
//   UnverifiedUnresolved  membership unverified or unknown, child committed
//                         to the durable registry: ContainmentCompromise
//   UnverifiedUnknown     membership unverified or unknown, the transfer did
//                         not confirm a commit: ContainmentCompromise
//
// E6-D-R1 (F01): on Linux a clean exec-status EOF (no setup failure
// reported) is NOT affirmative evidence. Such a launch stays unclassified,
// and its contained launch stays in flight (exit admission closed), through
// the READY handshake. READY success classifies it Verified; a READY failure
// resolves the child inside start() (the existing stop() sequence) and
// classifies it from that release outcome. A child is never Verified while
// its classification is unresolved.
//
// For the two compromise values, start() has already stored the process
// integrity latch (containment_integrity.h) before returning.
enum class HelperLaunchIntegrity {
  NotContained,
  FailedBeforeChild,
  Verified,
  UnverifiedReleased,
  UnverifiedUnresolved,
  UnverifiedUnknown,
};

constexpr bool isContainmentCompromise(HelperLaunchIntegrity value) noexcept {
  return value == HelperLaunchIntegrity::UnverifiedUnresolved ||
         value == HelperLaunchIntegrity::UnverifiedUnknown;
}

// Opaque per-platform process/pipe handles, defined in helper_process_session.cpp.
struct HelperSessionHandles;

// v0.13.0 (#534): OpenCV-independent raw BGR24 pixel view supplied by a
// caller after normalization (see normalizeBgr24Rows in
// helper_frame_packet.h). Always tightly packed: the outgoing packet's row
// stride is implicitly width*3. This header never includes OpenCV and never
// touches cv::Mat -- HelperProcessSession only ever sees this raw view.
struct FramePixelView {
  const std::uint8_t* data = nullptr;
  std::uint32_t width = 0;
  std::uint32_t height = 0;
};

// v0.13.0 (#568): closed child-invocation-mode selector. SyntheticSession is
// the existing default compatibility mode: start() builds the same
// "--session"/"--session-frame-mode"/extraArgs argv it always has.
// ExactArguments is an explicit caller-owned argv mode for a real child (e.g.
// an interpreter plus script plus flags): start() passes exactArguments
// verbatim, with no injected session flags and no extraArgs. In both modes
// enableFrameTransport controls only the private frame endpoint's
// creation/inheritance and frame writes; it never alters argv in
// ExactArguments mode. Native Core-internal only -- never serialized into
// MotionFrame and never exposed through a public CLI.
enum class HelperInvocationMode {
  SyntheticSession,
  ExactArguments,
};

// v0.16.0 Phase E / E4b (Phase C R3): closed, Native Core-internal selector
// of the ONE result envelope a session accepts, fixed for the session's
// lifetime. Never auto-detected from child output. FaceV1 is the default:
// the existing "result" envelope through track()/trackWithFrame(), unchanged.
// Pose accepts only the private "poseResult" envelope through
// trackPoseWithFrame(). start() validates the selector before any child is
// launched and fails closed (Failed / MalformedMessage, no launch) when:
//   - the value is outside the closed set;
//   - Pose is selected without expectedReadySource ==
//     kMediaPipePoseLandmarkerReadySource or without enableFrameTransport;
//   - FaceV1 is selected with expectedReadySource ==
//     kMediaPipePoseLandmarkerReadySource.
// Only the dormant E4c factory createMediaPipePoseHelperRouteConfig()
// selects Pose, and no production caller invokes it (AL-0).
enum class HelperResultKind {
  FaceV1,
  Pose,
};

// v0.16.0 Phase E / E0b (Phase C R5/R6, OD-11/OD-13): closed, Native Core-
// internal child-containment launch policy, fixed for the session's lifetime.
// None is the default: the existing launch lifecycle, unchanged. Under
// LinuxParentDeathSignal the POSIX launch first rejects, before fork, an
// executable with S_ISUID/S_ISGID or a security.capability attribute, and the
// child then arms PR_SET_PDEATHSIG(SIGKILL) and re-checks its parent identity
// before exec (Phase C-R2 §5.1-§5.3). A failure of any required step fails
// the launch closed; it never continues without containment. start() rejects
// a value outside the closed set (MalformedMessage) and an unavailable policy
// (LaunchFailure; the policy exists only on Linux) before any child exists.
// At AL-0 only qualification configurations select LinuxParentDeathSignal:
// no CLI flag, environment variable, Electron setting, or production route
// selects it. Mode selection belongs to E0d. Never serialized into
// MotionFrame.
//
// v0.16.0 Phase E / E0c-W (Phase C-R2 §3.2-§3.3, OD-8): WindowsJobObject
// assigns the child, at creation, to the process-lifetime Job Object of
// prepareWindowsJobContainment() through PROC_THREAD_ATTRIBUTE_JOB_LIST in
// the same attribute list as the existing HANDLE_LIST, then requires
// IsProcessInJob(child, job) to succeed and report membership before the
// launch can succeed. It is available only on Windows, and only after an
// explicit successful preparation; start() never prepares the holder itself.
// A failed preparation, attribute setup, CreateProcess, or verification fails
// the launch closed: no retry without JOB_LIST, no suspended assignment, no
// breakaway, and no downgrade to None. A created child whose membership is
// not verified is terminated and confirmed, or transferred to its prepared
// registry entry. At AL-0 no production route selects it.
enum class HelperLaunchContainment {
  None,
  LinuxParentDeathSignal,
  WindowsJobObject,
};

// v0.16.0 Phase E / E0c-W: state of the process-lifetime Windows Job holder.
// NotPrepared until the first prepareWindowsJobContainment() call; that call
// decides Ready or Unavailable exactly once for the life of the process (a
// failed preparation is not retried, matching the single pre-launch decision
// of Phase C-R2 R-CONT-1). Unavailable on every non-Windows platform.
enum class WindowsJobContainmentStatus {
  NotPrepared,
  Ready,
  Unavailable,
};

// v0.16.0 Phase E / E0c-W: explicit, idempotent, thread-safe preparation of
// the single unnamed Job Object used by HelperLaunchContainment::
// WindowsJobObject: CreateJobObjectW, then SetInformationJobObject(
// JobObjectExtendedLimitInformation) with exactly
// JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE (no breakaway permission, no UI
// restriction). The handle is non-inheritable, never duplicated, never passed
// to a child, and never closed after a successful preparation, so the kernel
// closes it last when Native Core terminates. A partial preparation closes
// what it created and publishes nothing. Concurrent callers serialize on one
// mutex, so at most one Job Object is ever created. No production caller
// invokes it at AL-0; the E0d coordinator owns the mode decision.
WindowsJobContainmentStatus prepareWindowsJobContainment() noexcept;
WindowsJobContainmentStatus windowsJobContainmentStatus() noexcept;

struct HelperSessionConfig {
  std::string executablePath;
  // Extra helper arguments appended after "--session" (and after
  // "--session-frame-mode" when enableFrameTransport is set). Only used in the
  // default SyntheticSession invocation mode; empty in normal use, a
  // development-only pass-through used to exercise the synthetic helper's
  // deterministic session fault modes in automated tests. No camera frame
  // data is ever passed here. Must be empty when invocationMode is
  // ExactArguments (start() fails closed on MalformedMessage otherwise).
  std::vector<std::string> extraArgs;
  // v0.13.0 (#568): selects between the default synthetic argv contract and
  // an explicit caller-owned argv. Defaults to SyntheticSession so every
  // existing caller is source- and behavior-compatible.
  HelperInvocationMode invocationMode = HelperInvocationMode::SyntheticSession;
  // v0.13.0 (#568): the exact, ordered child argv used only when
  // invocationMode is ExactArguments; start() passes these entries verbatim
  // with no injected "--session"/"--session-frame-mode" and no extraArgs. An
  // empty vector is valid (some executables require no arguments). Must be
  // empty when invocationMode is SyntheticSession (start() fails closed on
  // MalformedMessage otherwise).
  std::vector<std::string> exactArguments;
  // v0.13.0 (#556): the exact ready source start() requires from the child's
  // "ready" line. Defaults to the existing synthetic route so every current
  // caller is unchanged. Must be one of the two approved identities in
  // helper_message.h; start() validates this before launching the child and
  // fails closed (Failed / MalformedMessage, no launch) if it is not.
  std::string expectedReadySource = kSyntheticHelperReadySource;
  // v0.13.0 (#580): the closed stderr handling policy for this session.
  // Defaults to StrictPrefixedDiagnostics so every existing caller is source-
  // and behavior-compatible. Only the two MediaPipe route factories
  // (createMediaPipeHelperRouteConfig() and the R4 Pose factory
  // createMediaPipePoseHelperRouteConfig()) set BoundedOpaqueDiscard; start()
  // validates this before launching the child and
  // fails closed (Failed / MalformedMessage, no launch) on an out-of-range
  // value, without ever printing the invalid numeric value.
  HelperStderrPolicy stderrPolicy = HelperStderrPolicy::StrictPrefixedDiagnostics;
  // Bounded waits. Kept small so failures surface quickly and deterministically
  // without ever blocking Native Core's frame loop indefinitely.
  int readyTimeoutMs = 2000;
  int resultTimeoutMs = 2000;
  int stopTimeoutMs = 1000;
  // v0.13.0 (#534): opt-in bounded private frame transport. Off by default so
  // #533 result-only sessions are byte-for-byte unchanged. When true, start()
  // establishes a private parent->child frame pipe. SyntheticSession also
  // injects "--session-frame-mode"; ExactArguments keeps argv entirely
  // caller-owned. trackWithFrame() becomes usable.
  bool enableFrameTransport = false;
  // Bounded deadline for one frame packet write (header + payload together,
  // one ceiling). Distinct from resultTimeoutMs because a large payload write
  // is a different bound than waiting for the (always small) result line.
  int frameTimeoutMs = 2000;
  // Bounded deadline used, on Windows only, to confirm that a cancelled
  // frame write has actually completed: both the child-process-exit
  // confirmation inside force-termination and the writer thread's own
  // post-cancellation completion check use this value. Ignored on POSIX
  // (there is no writer thread or cancellation stage there -- a single
  // non-blocking, poll-bounded write already covers the whole deadline via
  // frameTimeoutMs). Exists as a genuine operational parameter, but also
  // lets tests deterministically drive the bounded-cancellation-exhausted
  // path by supplying an artificially small value; production callers
  // should leave this at the default.
  int frameCancelTimeoutMs = 2000;
  // Bounded deadline for the POSIX launch exec-status read: the parent waits
  // at most this long (via poll) to learn whether the forked child exec'd
  // successfully (clean EOF) or reported a setup/exec failure, before
  // treating the outcome as ambiguous and failing closed. Bounds launch so a
  // child that stalls before exec cannot hang start() indefinitely ahead of
  // readyTimeoutMs. Ignored on Windows (CreateProcess reports launch
  // synchronously).
  int launchTimeoutMs = 2000;
  // Private cleanup identity. Existing routes use the default Face lane.
  CleanupLane transportLane = CleanupLane::Face;
  // v0.16.0 Phase E / E4b: the accepted result envelope (see
  // HelperResultKind). Defaults to FaceV1, so every existing caller is
  // source- and behavior-compatible.
  HelperResultKind resultKind = HelperResultKind::FaceV1;
  // v0.16.0 Phase E / E0b: the child-containment launch policy (see
  // HelperLaunchContainment). Defaults to None, so every existing caller is
  // source- and behavior-compatible.
  HelperLaunchContainment launchContainment = HelperLaunchContainment::None;
};

struct HelperTrackOutcome {
  bool ok = false;                // false -> caller must emit safe lost tracking
  HelperTrackingResult result;    // valid only when ok == true
};

// v0.16.0 Phase E / E4b: the typed outcome of one Pose exchange. When ok is
// false, result is always default-constructed (detection None, no parts): no
// partially validated or previous observation is ever exposed. A successful
// noDetection is ok == true.
struct HelperPoseTrackOutcome {
  bool ok = false;
  ParsedPoseResult result;  // complete and correlated only when ok == true
};

// v0.13.0 (#616): the fixed saturation cap for every diagnostic-only helper
// timing value (decimal 0-999999999). Every value is clamped to
// [0, kHelperTimingSaturationCap] BEFORE any signed/unsigned conversion, so no
// value can ever wrap.
inline constexpr unsigned long long kHelperTimingSaturationCap = 999999999ull;

// v0.13.0 (#616): overflow-safe clamps shared by the session's timing snapshot
// and its deterministic smoke. Negative (and, for doubles, non-finite or NaN)
// inputs become 0; anything at or above the cap becomes the cap. The double
// form rounds half up after clamping. Pure, allocation-free, and noexcept.
inline constexpr unsigned long long saturateHelperTimingValue(
    long long value) noexcept {
  if (value <= 0) {
    return 0;
  }
  const unsigned long long magnitude = static_cast<unsigned long long>(value);
  return magnitude >= kHelperTimingSaturationCap ? kHelperTimingSaturationCap
                                                 : magnitude;
}
inline constexpr unsigned long long saturateHelperTimingCount(
    unsigned long long value) noexcept {
  return value >= kHelperTimingSaturationCap ? kHelperTimingSaturationCap
                                             : value;
}
inline constexpr unsigned long long saturateHelperTimingDouble(
    double value) noexcept {
  // `!(value > 0.0)` is true for NaN as well as for any value <= 0.
  if (!(value > 0.0)) {
    return 0;
  }
  if (value >= static_cast<double>(kHelperTimingSaturationCap)) {
    return kHelperTimingSaturationCap;  // includes +infinity
  }
  const unsigned long long rounded =
      static_cast<unsigned long long>(value + 0.5);
  return rounded >= kHelperTimingSaturationCap ? kHelperTimingSaturationCap
                                               : rounded;
}

// v0.13.0 (#616): bounded, Native Core-internal, diagnostic-only timing
// snapshot for ONE helper session generation. Plain values only: no raw
// helper text, frame bytes, path, pid, or handle. All values are monotonic
// steady-clock millisecond quantities, already saturated to
// kHelperTimingSaturationCap. Never serialized into MotionFrame.
//
// The failed-exchange fields (ageMs, writeMs, maxGapMs, overshootMs) are
// meaningful only when hasResultTimeout is true, i.e. only after this session
// reached terminal ResultTimeout on its result wait. The successful-exchange
// fields (lastWaitMs, maxWaitMs, lastInferenceMs, maxInferenceMs) are
// meaningful only when exchanges > 0; the owner prints them as "na" otherwise.
//
// Interpretation limits (see #616): waits describe only SUCCESSFULLY returned
// exchanges and may exceed resultTimeoutMs, because the existing wait loop
// scans for a complete line before it checks the deadline. Inference values
// come from successfully parsed envelopes only (never the timed-out request);
// a missing diag block, a missing/zero/sub-0.5ms field, and a clamped negative
// value all read as 0, so 0 is not evidence of inference work.
struct HelperSessionTimingSnapshot {
  bool hasResultTimeout = false;
  // Successful trackInternal() outcomes (ok == true), including legitimate
  // no-face results.
  unsigned long long exchanges = 0;
  // Ready -> terminal ResultTimeout detection.
  unsigned long long ageMs = 0;
  // Failed exchange: before the control-line write -> frame-packet write
  // return (including Native checksum work).
  unsigned long long writeMs = 0;
  // Failed exchange: largest interval between adjacent deadline checks in the
  // result wait, including the initial entry.
  unsigned long long maxGapMs = 0;
  // Failed exchange: timeout detection minus its deadline (never negative).
  unsigned long long overshootMs = 0;
  unsigned long long lastWaitMs = 0;
  unsigned long long maxWaitMs = 0;
  // Successful waits >= resultTimeoutMs / 2 (integer division).
  unsigned long long slowWaits = 0;
  unsigned long long lastInferenceMs = 0;
  unsigned long long maxInferenceMs = 0;
};

class HelperProcessSession {
 public:
  explicit HelperProcessSession(
      HelperSessionConfig config, std::uint32_t generation = 1);
  ~HelperProcessSession();

  HelperProcessSession(const HelperProcessSession&) = delete;
  HelperProcessSession& operator=(const HelperProcessSession&) = delete;

  // Launches the child and performs the bounded ready handshake. Returns true
  // only on a clean ready boundary; on any launch/ready failure it transitions
  // to Failed, records a diagnostic category, and returns false (the caller
  // should fail before opening the camera). Safe to call once.
  bool start();

  // Runs one bounded request/result exchange with NO frame packet. If the
  // session is already Failed or Stopped it returns a not-ok outcome
  // immediately without waiting. On any write/timeout/exit/malformed/stale-
  // correlation failure it transitions to Failed and returns a not-ok outcome
  // (caller emits safe lost tracking). Behavior is unchanged from #533.
  // E4b: on a session configured with HelperResultKind::Pose, track() and
  // trackWithFrame() return a not-ok outcome immediately, without sending a
  // request, consuming a request id, or changing the session state.
  HelperTrackOutcome track(long long frameTimestampMs);

  // v0.13.0 (#534): runs one bounded request/frame/result exchange. Only
  // valid when the session was constructed with enableFrameTransport = true;
  // otherwise returns a not-ok outcome immediately without touching the
  // child. Writes exactly one frame packet (see helper_frame_packet.h) whose
  // transport sequence equals the outstanding requestId, then requires and
  // cross-validates a frameAck in the result envelope (sequence, payload
  // length, and an FNV-1a32 checksum computed by Native Core before sending).
  // Any write/timeout/mismatch failure transitions the session to Failed and
  // returns a not-ok outcome without ever retrying or reusing stale tracking.
  HelperTrackOutcome trackWithFrame(
      long long frameTimestampMs, const FramePixelView& frame);

  // v0.16.0 Phase E / E4b: runs one bounded request/frame/poseResult exchange
  // through the same request, frame-write, and result-wait path as
  // trackWithFrame(). Only valid on a session configured with
  // HelperResultKind::Pose (which requires frame transport); on any other
  // session it returns a not-ok outcome immediately, without sending a
  // request, consuming a request id, or changing the session state.
  //
  // The line is accepted only if parsePoseResultEnvelope() succeeds and
  // correlatePoseResult() matches the outstanding requestId,
  // frameTimestampMs, and the frame actually sent (sequence, payload length,
  // Native Core's FNV-1a32 checksum). A structural or identity failure
  // transitions the session to Failed with MalformedMessage; a structurally
  // valid acknowledgement that does not match the sent frame fails with
  // FrameAckMismatch. A failed Pose session is never retried or recovered.
  // Before any request is sent, a session whose next request id would exceed
  // INT64_MAX (and so could not round-trip through the parser) fails closed
  // with MalformedMessage. Diagnostic timing is updated only after full
  // validation and correlation.
  HelperPoseTrackOutcome trackPoseWithFrame(
      long long frameTimestampMs, const FramePixelView& frame);

  // Requests a graceful stop, waits a bounded time, then force-terminates if the
  // child has not exited. Idempotent and safe to call in any state.
  void stop();

  // v0.13.0 (#592): the single shared cleanup entry point, returning the
  // final disposition describing how this generation's directly owned child
  // was resolved. If cleanup already completed (cleaned_), returns the
  // already-recorded disposition without doing any further work. Otherwise
  // calls the existing stop(); if stop() throws, catches it with catch(...),
  // runs the existing bounded, noexcept, allocation-free
  // emergencyResolveChildOwnership(), discards all exception information,
  // records and returns Unknown. On a normal return, returns the disposition
  // recorded by stop(). The destructor calls this same method and ignores
  // the return value, so a later destructor call stays inert through the
  // existing cleaned_ guard -- stop() is never called twice. Never
  // serialized into MotionFrame.
  HelperChildCleanupDisposition resolveChildCleanup() noexcept;

  HelperSessionState state() const { return state_; }
  HelperDiagnosticCategory lastDiagnostic() const { return lastDiagnostic_; }
  // #673: diagnostic only. True once a BoundedOpaqueDiscard session's child
  // exceeded kHelperOpaqueStderrMaxBytes, which lastDiagnostic() reports as
  // MalformedMessage like every other stdout/stderr contract violation. Set
  // before that category; never changes the category or any control flow.
  bool stderrLimitExceeded() const noexcept { return stderrLimitExceeded_; }
  // v0.16.0 Phase E / E6-D: see HelperLaunchIntegrity.
  HelperLaunchIntegrity launchIntegrity() const { return launchIntegrity_; }

  // Set by stop() when a session that reached Ready/Running did not shut down
  // cleanly (no strictly-valid stopped line and/or the child did not exit within
  // the bounded wait). None means either a clean graceful stop or a session that
  // never became healthy. Only a generic category is exposed.
  HelperDiagnosticCategory shutdownDiagnostic() const {
    return shutdownDiagnostic_;
  }

  // v0.13.0 (#616): diagnostic-only, saturated timing snapshot for this
  // session generation (see HelperSessionTimingSnapshot). Read-only: never
  // changes session state, timeouts, or control flow.
  HelperSessionTimingSnapshot timingSnapshot() const noexcept;

#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  // Test-only observability for the POSIX pid this session currently directly
  // owns (before any transfer to the durable registry), or -1 if none (either
  // never launched, already resolved, or already transferred -- including on
  // Windows, which owns a process/thread HANDLE pair rather than a pid, so
  // this always returns -1 there; see testOnlyDirectlyOwnsChild() for the
  // cross-platform equivalent). Compiled out of production; never part of the
  // public runtime API.
  long long testOnlyRetainedChildPid() const;
  // True while this session directly owns a live child (POSIX pid >= 0 /
  // Windows process HANDLE != nullptr) that has not yet been either
  // confirmed-released or committed to the durable registry. Cross-platform;
  // exposes no raw pid/HANDLE value.
  bool testOnlyDirectlyOwnsChild() const;
  // True while this session holds its own pre-launch-prepared child-cleanup
  // fallback (registry capacity reserved and a platform cleanup entry
  // allocated before the child was ever created -- see platformLaunch),
  // whether or not it has since adopted a real pid/HANDLE pair. False once
  // the fallback has been released (confirmed clean shutdown) or committed
  // (unresolved shutdown).
  bool testOnlyHasPreparedChildFallback() const;
  // Test-only: runs the destructor's bounded, noexcept emergency
  // ownership-resolution path directly (the exact path ~HelperProcessSession()
  // takes when stop() throws), so its correctness AND idempotence can be
  // asserted deterministically without provoking a real throw. Exposes no raw
  // pid/HANDLE value; compiled out of production.
  void testOnlyRunEmergencyResolveChildOwnership();
  // v0.16.0 Phase E / E4b: test-only. Sets the last issued request id so the
  // Pose request-id exhaustion guard can be exercised without 2^63 exchanges.
  // Compiled out of production.
  void testOnlySetLastRequestId(std::uint64_t lastRequestId);
  // v0.16.0 Phase E / E0c-W: test-only. Closes the parent's write end of the
  // child's stdin (nothing else), so the child observes stdin EOF while the
  // session still owns the child. Returns whether an open end was closed.
  bool testOnlyCloseChildStdin();
  // Test-only bounded wait on the directly owned child (Windows: the process
  // HANDLE; POSIX: always false, no non-reaping wait exists there). True only
  // for a confirmed exit within timeoutMs. Never releases ownership.
  bool testOnlyWaitChildExit(int timeoutMs) const;
  // Test-only, Windows: true only when IsProcessInJob(child, holder job)
  // succeeds and reports membership. False on POSIX.
  bool testOnlyChildInWindowsJob() const;
  // Test-only, Windows: the directly owned child's process id (0 if none),
  // used only by the owned parent-termination harness to open its own
  // waitable handle while this session still holds the child. Never printed.
  unsigned long testOnlyWindowsChildProcessId() const;
#endif

 private:
  // Structured outcome of the bounded graceful-stop drain.
  enum class ShutdownOutcome {
    StoppedCleanly,  // a strictly valid "stopped" line was observed
    Malformed,       // malformed/oversized lifecycle line or unsafe stderr
    ChildExit,       // stdout EOF before any valid "stopped" line
    Timeout,         // bounded drain elapsed without a valid "stopped" line
  };

  // v0.13.0 (#616): bounded result-wait timing samples, filled only when a
  // caller passes a non-null pointer to nextStdoutLine(). Every value reuses
  // the wait loop's existing deadline-check clock samples; the only extra
  // sample is one per successful line (endMs).
  struct WaitTiming {
    long long startMs = 0;      // deadline setup
    long long endMs = 0;        // complete line found, or timeout detected
    long long maxGapMs = 0;     // largest adjacent deadline-check interval
    long long overshootMs = 0;  // timeout detection minus deadline
  };

  bool nextStdoutLine(
      std::string& lineOut,
      int timeoutMs,
      HelperDiagnosticCategory timeoutCategory,
      WaitTiming* timing = nullptr);
  bool drainStderr();
  // v0.13.0 (#580): the BoundedOpaqueDiscard branch of drainStderr(). Consumes
  // and discards all currently buffered child stderr bytes after adding their
  // count to opaqueStderrByteTotal_ via the overflow-safe accounting; returns
  // false (fail closed) once the fixed 64 KiB total would be exceeded. Never
  // parses, echoes, forwards, or retains the raw bytes.
  bool drainStderrOpaque();
  ShutdownOutcome drainUntilStopped(int timeoutMs);
  bool writeControlLine(const std::string& line);
  // v0.16.0 Phase E / E4b: one in-flight exchange of the shared
  // request/(frame)/result path. The expected frame fields are set only when
  // a frame was sent.
  struct ExchangeState {
    std::uint64_t requestId = 0;
    std::uint32_t expectedChecksum = 0;
    std::uint64_t expectedPayloadBytes = 0;
    WaitTiming waitTiming;
    std::string line;
  };
  // The kind-independent part of every exchange (unchanged from #533/#534):
  // Ready->Running, request id assignment, control-line write, optional
  // frame write, and the bounded result-line wait. Returns false, with the
  // session already Failed (or not running), when no result line is
  // available; the caller then returns its not-ok outcome.
  bool beginExchange(
      long long frameTimestampMs,
      const FramePixelView* frame,
      ExchangeState& exchange);
  // Diagnostic-only per-generation aggregates for one fully validated and
  // correlated exchange (unchanged #616 semantics).
  void recordSuccessfulExchange(const WaitTiming& waitTiming, double inferenceMs);
  // v0.13.0 (#534): shared request/(frame)/result exchange. `frame` is null
  // for the #533 result-only path (track()) and non-null for trackWithFrame().
  HelperTrackOutcome trackInternal(
      long long frameTimestampMs, const FramePixelView* frame);
  // v0.13.0 (#534 allocation-free final cleanup): the minimal, bounded,
  // noexcept, allocation-free child-ownership resolution the destructor runs
  // when stop() throws before resolving ownership. Performs NO graceful
  // protocol and no parsing: closes local pipe endpoints, makes one bounded
  // force-terminate/reap attempt, then either releases the confirmed-dead
  // child or commits the already-prepared durable fallback (no allocation --
  // the entry, registry capacity, and POSIX pid-claim node were all reserved
  // pre-launch). Idempotent and safe after any partial progress inside stop(),
  // after an already-released child, and after an already-committed child.
  void emergencyResolveChildOwnership() noexcept;
  // v0.16.0 Phase E / E6-D-R1 (F01): resolves and classifies a contained
  // launch whose child never affirmed its membership (no valid READY). See
  // the definition.
  void classifyUnverifiedAfterReadyFailure() noexcept;
  // Encodes and writes exactly one bounded frame packet whose transport
  // sequence is `sequence`. Returns false on any timeout/write failure
  // (session is left for the caller to transition to Failed). On success,
  // `checksumOut` holds the FNV-1a32 checksum of the exact payload bytes
  // sent, for later cross-validation against the helper's frameAck.
  bool writeFramePacket(
      std::uint64_t sequence,
      long long frameTimestampMs,
      const FramePixelView& frame,
      std::uint32_t& checksumOut,
      std::uint64_t& payloadBytesOut);

  const HelperSessionConfig config_;
  const std::uint32_t generation_;  // owner-attributed cleanup metadata
  std::unique_ptr<HelperSessionHandles> handles_;
  HelperSessionState state_ = HelperSessionState::NotStarted;
  HelperDiagnosticCategory lastDiagnostic_ = HelperDiagnosticCategory::None;
  HelperDiagnosticCategory shutdownDiagnostic_ = HelperDiagnosticCategory::None;
  // v0.13.0 (#592): the disposition recorded by resolveChildCleanup() (see
  // above), initialized to the closed enum's NotApplicable default until
  // cleanup actually resolves ownership. Never exposed publicly except
  // through resolveChildCleanup()'s return value; never serialized into
  // MotionFrame.
  HelperChildCleanupDisposition childCleanupDisposition_ =
      HelperChildCleanupDisposition::NotApplicable;
  // v0.16.0 Phase E / E6-D: recorded once by start().
  HelperLaunchIntegrity launchIntegrity_ = HelperLaunchIntegrity::NotContained;
  std::string stdoutBuffer_;
  std::string stderrBuffer_;
  bool stdoutEof_ = false;
  bool stderrEof_ = false;
  bool cleaned_ = false;
  // Durability for an unresolved child lives in the process-local
  // HelperProcessCleanupRegistry: on a reap/terminate timeout, stop()
  // commits the child (POSIX pid / Windows process+thread handles) to that
  // registry, which outlives this session and eventually releases it. The
  // commit is infallible -- the durable-registry capacity and the platform
  // cleanup entry were both reserved/allocated before this session's child
  // was ever created (see platformLaunch) -- so there is no allocation-
  // failure corner left at shutdown/destruction time requiring a retry flag.
  std::uint64_t nextRequestId_ = 0;
  unsigned long long stderrDiagnosticCount_ = 0;  // count only; no raw history
  // v0.13.0 (#580): running total of opaque child stderr bytes under
  // HelperStderrPolicy::BoundedOpaqueDiscard. Count only; the raw bytes are
  // discarded immediately after being added and are never retained, parsed, or
  // forwarded. Invariantly <= kHelperOpaqueStderrMaxBytes. Never exposed
  // publicly or in MotionFrame.
  unsigned long long opaqueStderrByteTotal_ = 0;
  bool stderrLimitExceeded_ = false;  // see stderrLimitExceeded()

  // v0.13.0 (#616): diagnostic-only per-generation timing state behind
  // timingSnapshot(). Raw steady-clock millisecond values; saturated only when
  // the snapshot is produced. Never alters control flow and never leaves
  // Native Core except as the owner's fixed, saturated timing line.
  long long readyAtMs_ = 0;
  bool timingHasResultTimeout_ = false;
  long long timingFailedAtMs_ = 0;
  long long timingFailedWriteMs_ = 0;
  long long timingFailedMaxGapMs_ = 0;
  long long timingFailedOvershootMs_ = 0;
  unsigned long long timingExchanges_ = 0;
  long long timingLastWaitMs_ = 0;
  long long timingMaxWaitMs_ = 0;
  unsigned long long timingSlowWaits_ = 0;
  unsigned long long timingLastInferenceMs_ = 0;  // already saturated
  unsigned long long timingMaxInferenceMs_ = 0;   // already saturated
};

#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
// Native Core-internal, test-target-only lifecycle fault injection. These
// symbols are declared and defined ONLY when LVK_HELPER_LIFECYCLE_TEST_SEAM
// is defined, which the build sets solely on the frame-transport smoke
// target -- never on lvk-tracker-core -- so production binaries contain no
// fault-injection surface. They inject only local process/thread/exec
// lifecycle syscall outcomes; they never touch the packet protocol,
// MotionFrame, or any public API, and expose no handle/pid/errno/path.
namespace test_seam {

// Force the Windows frame-write cancellation sequence to skip its real
// CancelSynchronousIo + child termination and take the "transfer the writer
// to the durable registry" branch deterministically (the writer is left
// genuinely blocked; the caller's later stop() performs the real
// termination that finally unblocks it). No-op on POSIX (no writer thread).
void setForceFrameWriteUnresolvedTransfer(bool enabled);

// Force the next bounded child termination (POSIX kill+reap / Windows
// terminate+wait) to report a timeout WITHOUT actually reaping/closing, so
// the durable-ownership transfer path runs deterministically. The kill /
// TerminateProcess request is still issued, so the child does die and the
// registry entry can later reap/close it. One-shot: consumed by the next
// termination attempt.
void setForceNextChildCleanupTimeout(bool enabled);
// v0.16.0 Phase E / E6-D: the same unconfirmed-termination model, armed only
// for the next launch-failure cleanup (post-create verification failure or a
// failed child startup) on `lane`. Earlier generations' cleanups never
// consume it. One-shot. E6-D-R1: also the READY-failure resolution of a
// still-unclassified contained launch (it models only the force-termination
// step; the bounded exit wait before it still runs).
void setForceNextLaunchFailureCleanupTimeout(CleanupLane lane);
// v0.16.0 Phase E / E6-D-R2: throw a std::runtime_error from the next start()
// on `lane` at the READY wait (the child is launched; no READY line has been
// read), modelling an exception escaping the handshake. One-shot;
// platform-independent (the same start() code on Windows and POSIX).
void setNextReadyWaitException(CleanupLane lane);
// E6-D-R2: observe the start of an unverified launch classification (a READY
// failure or an exceptional exit of a still-unclassified contained launch),
// before the child's release is resolved and before the launch leaves
// flight. Called on the launching thread; the hook must not throw. nullptr
// uninstalls.
using UnverifiedClassificationHook = void (*)(void* user);
void setUnverifiedClassificationHook(UnverifiedClassificationHook hook,
                                     void* user);

// Force the classification of the next POSIX launch's exec-status read.
// One-shot. No-op on Windows.
enum class ExecStatusInjection { None, Timeout, PartialEof, HardError };
void setNextExecStatusInjection(ExecStatusInjection injection);

// Directly exercise the POSIX pid-ownership dedup guard (the same
// ownedPidSet() uniqueness PidCleanup::activateClaim relies on for exact-once
// waitpid ownership; worker-independent, so a duplicate-rejection test is
// deterministic). claim returns false if the pid is already owned. No-op stubs
// on Windows (claim always returns true).
bool claimPidOwnershipForTest(long long pid);
void releasePidOwnershipForTest(long long pid);

// v0.13.0 (#534 allocation-free final cleanup): force the next POSIX
// PidCleanup::prepareClaim() (the pre-fork pid-claim node preallocation) to
// fail, so start() failing closed strictly BEFORE child creation -- with no
// child, no retained pid, no pending registry entry, and no outstanding
// child-fallback reservation -- can be asserted deterministically. One-shot;
// consumed by the next launch's prepareClaim(). No-op on Windows (no pid
// claim there).
void setForceNextPidClaimPreparationFailure(bool enabled);

// v0.13.0 (#534 allocation-free final cleanup): force the graceful part of the
// next stop() to throw (modelling an OOM from its string/buffer work) before
// child ownership is resolved, so ~HelperProcessSession()'s separate bounded,
// noexcept emergency ownership-resolution path can be exercised
// deterministically. One-shot; consumed by the next stop(). Cross-platform.
void setForceNextGracefulStopThrow(bool enabled);

// v0.13.0 (#592): a separate, dedicated one-shot LVK_HELPER_LIFECYCLE_TEST_SEAM
// -only throw seam, distinct from setForceNextGracefulStopThrow above (which
// is intentionally reachable ONLY from the graceful Ready/Running stop()
// branch and is left unchanged). Forces the NEXT stop() call to throw
// immediately after the existing cleaned_ guard and before any
// ownership-resolution work, so it is reachable even when the session state
// is already Failed -- the exact shape of a #589 recovery attempt's gen1
// cleanup. Proves resolveChildCleanup() catches an unexpected cleanup
// exception, runs the existing bounded, noexcept, allocation-free
// emergencyResolveChildOwnership(), reports the fixed Unknown disposition,
// and leaves a later destructor call inert. One-shot: consumed by the next
// stop(). Never exposed through a CLI, environment variable, runtime
// configuration, or production binary.
void setForceNextCleanupResolveThrow(bool enabled);

// v0.13.0 (#534 pid-reuse serialization): exercises the POSIX claim-aware reap
// transition entirely on stack-local durable-owner entries over a fake pid
// (never a real child), proving that confirmed reap/ECHILD removes a pid claim
// atomically with respect to new claim activation -- so a reused numeric pid is
// never attributed to a stale owner. Returns true iff every step of the
// activate -> duplicate-reject -> claim-aware-reap -> reactivate-same-pid ->
// idempotent-resolve sequence holds and the process-wide claim set returns to
// baseline. Models pid reuse WITHOUT relying on OS timing; touches no real
// child, registry entry, or reservation. Always returns true on Windows (no
// pid claim there). Exposes no raw pid value; compiled out of production.
bool exercisePidClaimReuseForTest(long long pidValue);

// v0.16.0 Phase E / E0b (Phase C R5/R6, OD-11/OD-13) qualification seams.
// POSIX-only in effect; the Windows definitions are inert stubs (counters stay
// zero, the plan probe reports built == false). A lane-scoped one-shot is
// consumed only by the next launch whose transportLane matches, so a
// concurrent launch on the other lane can never consume it; every existing
// global one-shot above keeps its semantics unchanged.

// Lane-scoped variant of setNextExecStatusInjection.
void setNextExecStatusInjectionForLane(
    ExecStatusInjection injection, CleanupLane lane);

// Lane-scoped variant of setForceNextPidClaimPreparationFailure: the next
// launch on `lane` fails exactly where a failed PidCleanup::prepareClaim()
// fails, before any descriptor or child exists.
void setForceNextPidClaimPreparationFailureForLane(CleanupLane lane);

// Forces one required Linux child setup step of the next contained launch on
// `lane` to fail: PR_SET_PDEATHSIG reports failure, or the parent identity
// recheck observes a mismatch. The child reports through the private
// exec-status pipe exactly like a real failure.
enum class ChildSetupFault {
  None,
  ParentDeathSignalFailure,
  ParentIdentityMismatch,
};
void setNextChildSetupFault(ChildSetupFault fault, CleanupLane lane);

// Stalls the next child on `lane` for stallMs, with an async-signal-safe
// poll(), after descriptor setup and immediately before exec. The parent's
// exec-status wait then demonstrably runs outside the launch critical section.
void setNextPreExecStall(int stallMs, CleanupLane lane);

// Forces the next launch-descriptor creation step to fail. One-shot.
enum class LaunchDescriptorFailure {
  None,
  StdinPipe,
  StdoutPipe,
  StderrPipe,
  ExecStatusPipe,
  FramePipe,
  Relocation,
  // E6-D-R1 (F01): the frame write end's O_NONBLOCK setup after a clean
  // exec-status EOF and before READY (the child already exists).
  FrameNonBlock,
};
void setNextLaunchDescriptorFailure(LaunchDescriptorFailure stage);

// E0b-R1 (F07): substitutes the (result, errno) pair of the next contained
// launch's security.capability inspection, which then goes through the
// production classification and decision unchanged. One-shot. The file-type,
// mode-bit, and executable-format checks still run on the real file.
//   CapabilityPresent      -> result >= 0            (attribute present)
//   CapabilityAbsent       -> -1 / ENODATA           (attribute absent)
//   AttributesUnsupported  -> -1 / ENOTSUP           (no xattr support)
//   InspectionError        -> -1 / EIO               (unexpected error)
//   PermissionDenied       -> -1 / EACCES            (unexpected error)
enum class ExecutableInspectionFault {
  None,
  CapabilityPresent,
  InspectionError,
  CapabilityAbsent,
  AttributesUnsupported,
  PermissionDenied,
};
void setNextExecutableInspectionFault(ExecutableInspectionFault fault);

// E0b-R1 (F01): the next durable-registry transfer of an unresolved child
// (launch failure or stop) reports an unconfirmed result. One-shot.
//   CommitUnconfirmed -> the commit happens, but the call reports false (the
//                        registry still owns and reaps the child).
//   ClaimUnavailable  -> a temporary rejection with the prepared claim node
//                        INTACT: nothing is committed and the pid and fallback
//                        stay with the caller; a later transfer can still
//                        commit. Production cannot produce this outcome (with
//                        an intact node a transfer is always Claimed or
//                        DuplicateActive); it models no real failure.
//   MissingClaimNode  -> E0b-R2: the actual invariant breach. The prepared
//                        entry is replaced by an unprepared one, so the real
//                        activateClaim() reports NoPreparedNode for this and
//                        EVERY later transfer of the same child (permanent).
enum class RegistryTransferFault {
  None,
  CommitUnconfirmed,
  ClaimUnavailable,
  MissingClaimNode,
};
void setNextRegistryTransferFault(RegistryTransferFault fault);

// E0b-R1 (F02): fault injection for the next launch child's private failure
// notification on `lane` (exec-status pipe). Applied only when the child
// reports a failure.
//   InterruptFirstAttempt    -> the first write() fails with EINTR
//   ShortFirstWrite          -> the first write() transfers one byte
//   ShortWriteThenFailure    -> one byte, then every later write() fails
//   PermanentFailure         -> every write() fails (EPIPE)
//   InterruptEveryAttempt    -> every write() fails with EINTR (bound)
enum class ChildNotificationFault {
  None,
  InterruptFirstAttempt,
  ShortFirstWrite,
  ShortWriteThenFailure,
  PermanentFailure,
  InterruptEveryAttempt,
};
void setNextChildNotificationFault(
    ChildNotificationFault fault, CleanupLane lane);

// E0b-R1 (F04) negative control: the parent keeps a close-on-exec duplicate
// of the next launch's child stdout write end on `lane`, so the helper's
// exit cannot produce stdout EOF. Released (closed) only by
// releaseRetainedChildStdoutWriter(). Returns whether a writer was retained.
void setRetainNextChildStdoutWriter(CleanupLane lane);
bool releaseRetainedChildStdoutWriter();

// Forces the next bounded child termination to report TerminateFailed
// WITHOUT issuing any kill, modelling a failed termination request. Unlike
// setForceNextChildCleanupTimeout, the child is not signalled, so a durable
// entry taking it over must retry the kill. One-shot.
void setForceNextChildTerminateFailure(bool enabled);

// Process-wide monotonic launch counters (tests compare deltas). No pid, fd
// number, path, or errno is exposed.
struct PosixLaunchCounters {
  long long forkAttempts = 0;
  long long forksInsideCriticalSection = 0;
  long long descriptorSetupsOutsideCriticalSection = 0;
  long long descriptorsWithoutCloexec = 0;
  long long relocatedDescriptors = 0;
  long long lowDescriptorsAfterSetup = 0;
  long long execWaitsEntered = 0;
  long long execWaitsInsideCriticalSection = 0;
  long long failureCleanupsInsideCriticalSection = 0;
  // E0b-R1 (F02): a zero-byte EOF on the exec-status pipe. The child did not
  // report a failure; this alone does not prove exec (READY does).
  long long execNoFailureReported = 0;
  long long execChildReportedFailure = 0;
  long long execAmbiguous = 0;
  long long containedLaunches = 0;
  long long credentialRejections = 0;
  long long durableKillRetries = 0;
  // E0b-R1 (F01): launch-failure ownership outcomes.
  long long launchFailuresReleased = 0;
  long long launchFailuresTransferred = 0;
  long long launchFailuresUnconfirmed = 0;
  long long launchFailuresRetained = 0;
  // E0b-R1 (F03/F07): executable eligibility classification.
  long long executableFormatRejections = 0;
  long long capabilityPresent = 0;
  long long capabilityAbsent = 0;
  long long capabilityUnsupported = 0;
  long long capabilityInspectionErrors = 0;
  // E0b-R1 (F04): how stdout ended and where ChildExit was decided.
  long long stdoutZeroByteEof = 0;
  long long stdoutReadErrorEof = 0;
  long long requestWriteFailures = 0;
  long long readPathChildExits = 0;
};
PosixLaunchCounters posixLaunchCountersForTest();
// True while the calling thread holds the POSIX launch mutex.
bool posixLaunchMutexHeldByThisThreadForTest();

// The pre-fork launch plan the session would build for `config` (argument
// selection plus argv storage), without creating any descriptor or child.
struct PosixLaunchPlanProbe {
  bool built = false;
  std::vector<std::string> argv;  // argv[0 .. argc-1], copied
  bool terminated = false;        // argv[argc] is the null terminator
  bool executableIsArgvZero = false;
  bool parentDeathSignal = false;
};
PosixLaunchPlanProbe inspectPosixLaunchPlanForTest(
    const HelperSessionConfig& config);

// v0.13.0 (#534 final-ownership hardening): count of Windows child
// process/thread HANDLE pairs currently adopted by a durable
// ProcessHandleCleanup registry entry (i.e. committed via
// transferChildProcessToRegistry and not yet resolved): incremented the
// instant adopt() is called (noexcept, right after a successful commit),
// decremented at the exact point both handles are finally closed (a
// confirmed poll(), or the destructor at process teardown). Always 0 on
// POSIX (no such entry exists there; use testOnlyRetainedChildPid()/exact
// waitpid ECHILD evidence instead).
long long durableChildProcessHandleCountForTest();

// v0.13.0 (#534 hardening; repaired further): force the Windows frame-
// writer's pre-thread setup (registry reservation -> DuplicateHandle ->
// FrameWriteOperationState alloc -> packet-buffer alloc -> durable
// ThreadOwnedWriterCleanup entry alloc -> writer-thread start) to throw
// immediately before the named boundary, so platformWriteFrame's exception-
// safe rollback path can be exercised deterministically. Every one of these
// allocations happens BEFORE the writer thread is started, so injecting a
// failure at any stage -- including DurableEntryAllocation -- always means
// no writer thread was ever started; there is no post-start allocation
// failure mode left to exercise. One-shot: consumed the next time the
// matching boundary is reached, then reset to None. No-op on POSIX (there is
// no writer thread or throwing setup step there).
enum class FrameWriterSetupFailure {
  None,
  StateAllocation,
  BufferAllocation,
  DurableEntryAllocation,
  ThreadConstruction,
};
void setNextFrameWriterSetupFailure(FrameWriterSetupFailure stage);

// Count of the Windows frame-writer's duplicated pipe HANDLE
// (platformWriteFrame's ownHandle) currently open: incremented immediately
// after a successful DuplicateHandle, decremented at the exact point it is
// closed (either the pre-thread rollback guard on a setup failure, or the
// writer thread's own close on every post-thread-construction exit path).
// Always 0 on POSIX (no such handle exists there).
long long frameWriterDuplicatedHandleCountForTest();

// Count of writer thread HANDLEs currently adopted by a durable
// ThreadOwnedWriterCleanup entry (see platformWriteFrame): incremented the
// instant a just-started writer thread's HANDLE is adopted (noexcept, right
// after a successful thread start), decremented at the exact point it is
// released (a confirmed poll(), or the destructor at process teardown).
// Always 0 on POSIX (no such entry exists there).
long long durableWriterThreadHandleCountForTest();

// v0.13.0 (#534 repaired further): overrides ONLY the single bounded wait
// inside ThreadOwnedWriterCleanup's destructor (the process-teardown-only
// last resort -- never reached from platformWriteFrame's own return path)
// with a deterministic unconfirmed outcome, so its "otherwise" branch (no
// join, no second wait, HANDLE closed exactly once, entry-owned references
// released) can be exercised without a real timing race or ever leaving a
// genuinely-blocked thread running past a test. Never hooks
// WaitForSingleObject globally: only that one destructor call site consults
// it. One-shot: consumed the next time that exact wait completes, then reset
// to false. No-op on POSIX.
void setForceNextWriterTeardownWaitUnconfirmed(bool enabled);

// Test-only harness that exercises ThreadOwnedWriterCleanup's destructor in
// isolation from platformWriteFrame and the durable registry (whose own
// destructor only ever runs at real process exit, which a live test cannot
// safely trigger): constructs an entry exactly as platformWriteFrame does,
// starts a trivial, immediately-self-terminating writer thread, adopts its
// HANDLE, waits (a real, bounded wait) for it to actually finish so nothing
// is ever left running past this call, then destroys the entry -- honoring
// whatever setForceNextWriterTeardownWaitUnconfirmed was armed with. Returns
// true iff the probe thread started and the entry's HANDLE-owning count
// round-tripped back to its pre-call baseline. No-op (returns true
// trivially) on POSIX.
bool exerciseWriterTeardownForTest();

// v0.13.0 (#616): one-shot, controlled stall inside the NEXT result wait
// (nextStdoutLine() with the ResultTimeout category only -- never the ready
// handshake or shutdown drain), so the diagnostic-only timing fields can be
// asserted relationally without timing-flaky child behavior.
//   AfterFirstPump: sleep stallMs immediately after that wait's first
//     platform pump returns.
//   AfterCompleteLineBuffered: sleep stallMs immediately after a pump grows
//     stdout AND the buffer already holds a complete ('\n'-terminated) line,
//     so the following scan deterministically accepts that line even when the
//     stall pushed it past the deadline (the existing scan-before-deadline
//     ordering).
// Consumed (reset to None) when it fires. Changes no timeout, state, or
// protocol behavior; compiled out of production.
enum class ResultWaitStallMode {
  None,
  AfterFirstPump,
  AfterCompleteLineBuffered,
};
void setNextResultWaitStall(ResultWaitStallMode mode, int stallMs);
// True while a stall armed above has not fired yet.
bool resultWaitStallArmedForTest();

#ifdef _WIN32
// Windows-only fault injection for the session-owned, optional high-resolution
// idle-wait timer (never a global synchronization API hook). Stays armed until
// reset to None. Injected wait outcomes return immediately, without waiting.
// None leaves the real Win32 timer wait in place (scheduling-dependent: a real
// wait may legitimately time out), so deterministic decision tests use
// InjectedWaitSignalled for successful waits instead.
enum class IdleTimerFault {
  None = 0,
  CreateFailure = 1,
  UnsupportedHighResolution = 2,
  ArmFailure = 3,
  WaitFailure = 4,
  WaitTimeout = 5,
  UnexpectedWaitOutcome = 6,
  // Not a fault: a deterministic WAIT_OBJECT_0 (signalled) outcome without a
  // real wait. Arming still goes through the real SetWaitableTimer.
  InjectedWaitSignalled = 7,
};
void setIdleTimerFault(IdleTimerFault fault);
// Process-wide monotonic counters (tests compare deltas).
struct IdleTimerCounters {
  long long created = 0;
  long long createFailures = 0;
  long long closed = 0;
  long long disables = 0;
  long long timerWaits = 0;
  long long timerTimeouts = 0;
  // Session pumps that entered the idle branch; each ends in exactly one of
  // a served timer wait, a fallback Sleep, or a return without any wait.
  long long idleWaitEntries = 0;
  long long fallbackSleeps = 0;
  long long returnsWithoutWait = 0;
};
IdleTimerCounters idleTimerCountersForTest();
// Drives one standalone idle timer (outside any session): creates it under the
// currently armed fault, performs `calls` waits of `remainingMs` with
// waitFaults[i] armed for call i, resets the fault to None, then releases it
// twice plus its destructor -- exercising the per-outcome decisions and the
// exactly-once release deterministically.
struct IdleTimerWaitProbe {
  bool created = false;
  int waited = 0;
  int fallbackSleeps = 0;
  int returnedWithoutWait = 0;
  bool availableAfter = false;
};
IdleTimerWaitProbe exerciseIdleTimerWaitForTest(
    int remainingMs, const IdleTimerFault* waitFaults, int calls);

// v0.16.0 Phase E / E0c-W qualification seams (Windows only). Each one-shot
// is consumed by the step it names; a lane-scoped one-shot only by the next
// launch whose transportLane matches. Faults are injected at the call site
// of the real API: the result that the production decision then classifies
// is substituted, nothing else changes.
//
// Job holder preparation: CreateFailure skips CreateJobObjectW and reports a
// failure; LimitFailure creates the real Job Object, then reports a failed
// SetInformationJobObject, so the partial-preparation cleanup runs for real.
enum class WindowsJobSetupFault { None, CreateFailure, LimitFailure };
void setNextWindowsJobSetupFault(WindowsJobSetupFault fault);
// Attribute list of the next launch on `lane`.
enum class WindowsAttributeListFault {
  None,
  InitializeFailure,
  HandleListFailure,
  JobListFailure,
};
void setNextWindowsAttributeListFault(
    WindowsAttributeListFault fault, CleanupLane lane);
// Post-create verification of the next contained launch on `lane`. The real
// IsProcessInJob still runs; QueryFailure substitutes a failed call and
// NotInJob a successful call reporting FALSE.
enum class WindowsJobMembershipFault { None, QueryFailure, NotInJob };
void setNextWindowsJobMembershipFault(
    WindowsJobMembershipFault fault, CleanupLane lane);
// Process-wide monotonic counters (tests compare deltas). No HANDLE value,
// pid, or path is exposed.
struct WindowsJobCounters {
  long long jobCreateCalls = 0;
  long long jobPreparationFailures = 0;
  long long partialJobHandlesClosed = 0;
  long long launches = 0;
  long long containedLaunches = 0;
  long long lastAttributeCount = 0;
  long long lastHandleListEntries = 0;
  long long jobListApplied = 0;
  long long jobHandleInHandleList = 0;
  long long containedCreateWithoutJobList = 0;
  long long attributeListFailures = 0;
  long long createProcessFailures = 0;
  long long membershipVerified = 0;
  long long membershipQueryFailures = 0;
  long long membershipNotInJob = 0;
  long long verificationFailuresReleased = 0;
  long long verificationFailuresTransferred = 0;
  long long verificationFailuresUnconfirmed = 0;
};
WindowsJobCounters windowsJobCountersForTest();
// Properties of the published holder, queried from the kernel object.
struct WindowsJobHolderProbe {
  bool ready = false;
  bool handleValid = false;
  bool inheritable = false;
  bool killOnJobClose = false;
  bool breakawayOk = false;
  bool silentBreakawayOk = false;
  unsigned long limitFlags = 0;
  unsigned long uiRestrictions = 0;
  long long activeProcesses = -1;
};
WindowsJobHolderProbe inspectWindowsJobHolderForTest();
// T-R2-01-8 observation: while set, every contained launch increments
// phase[1] (the attempt sequence) and then stores 1 into phase[0]
// immediately before CreateProcessA, and stores 2 into phase[0]
// immediately after it returns (all interlocked). The markers bracket the
// API call; they do not identify an instruction or kernel stage. The
// storage (at least two longs) belongs to the caller (the owned harness's
// shared mapping). nullptr disables it.
void setWindowsLaunchPhaseObserver(volatile long* phase);
#endif

}  // namespace test_seam
#endif

}  // namespace lvk::tracker
