//! Native runtime supervisor: at most one Native Core session at a time.
//!
//! - Start, stop and the exit watcher's cleanup are serialized by one
//!   operation lock, so two starts can never create two processes and a
//!   restart can never overlap a stop. Snapshots never wait for it.
//! - Every session has an identity. Its stdout reader may change state only
//!   while that session is the live one; retiring a session (stop or exit)
//!   fences its remaining output, which is drained and discarded so the
//!   tracker never blocks on a full pipe. One thing is still taken from it:
//!   the helper records that a tracker wrote before it exited on its own.
//! - Process startup (`starting`) is distinct from MotionFrame reception
//!   (`running`, after the first accepted frame).
//! - The tracker of an admitted route (`StartProtocol::Admitted`) is created
//!   suspended. It runs only after the session is committed as the live one
//!   and all three observers are active, and only if no shutdown has begun.
//!   A refusal at any point ends it like every other session.
//! - A session ends only with confirmation (`TrackerProcess::confirm_released`).
//!   An unconfirmed end is retained and blocks every restart until it is
//!   confirmed later.
//! - The route of the latest admitted start attempt is part of the state, so
//!   the renderer can always tell which route a session, or an unconfirmed
//!   end, belongs to. A route that cannot start fails with its own code; no
//!   other route is ever started instead.
//! - The MotionFrame version of a session is fixed by its route before the
//!   launch; frames of any other version are rejected.
//! - Only the latest accepted projected frame, one upper-body observation, one
//!   parsed Pose report and one parsed Pose recovery record (all three v2
//!   only), the newest parsed helper records (camera routes only) and bounded
//!   counters are kept. Raw stdout, stderr, paths and helper output never leave
//!   this module.
//! - The runtime owns the application's one [`MotionBridge`]. A start that
//!   asks for the OBS output opens it after every other check and before
//!   anything is launched. Unless that output still listens when the start is
//!   admitted (see [`Shared::open_output`]), nothing is launched. An output
//!   that ends later leaves the session running. The stdout reader
//!   publishes exactly the frames it has just accepted, through the producer
//!   session it was started with, so a delayed one can never reach a later
//!   session. Whatever ends the session ends that producer session too, before
//!   any wait for the process. It never starts again on its own.
//! - A session's end is confirmed only when both the process and the output
//!   are released. Each unconfirmed part is retained separately, and either of
//!   them blocks every start.
//!
//! Locks are taken in this order: the operation lock, the state lock, the
//! bridge's own lock. Under the state lock the bridge is only asked for its
//! status; opening and ending it, publishing, and every wait come after it.

use super::camera::upper_body_opt_in;
use super::capture::{CameraCapture, RouteLaunch};
use super::executable::resolve_for_current_exe;
use super::frame::{parse_native_line, MotionFrameVersion, NativeMotionFrame, RejectReason};
use super::framer::LineFramer;
use super::helper_diagnostics::{parse_helper_record, HelperLog, HelperSessionDiagnostics};
use super::mediapipe_package::has_verified_mediapipe;
use super::obs_output::{refusal, ObsOutputSnapshot, OutputState};
use super::pose_diagnostics::{parse_pose_report, PoseDiagnostics, PoseReport};
use super::pose_recovery::{parse_pose_recovery, PoseRecovery};
use super::process::TrackerProcess;
use super::process::{
    os_launcher, Containment, LaunchError, LaunchPlan, LaunchedTracker, Launcher, PreparedTracker,
};
use super::route::{NativeRoute, RouteSupport, StartProtocol, CAMERA_ROUTE_SUPPORTED};
use super::upper_body::{EffectiveUpperBody, UpperBodyFreshness};
use crate::motion_bridge::{CleanupOutcome, MotionBridge, ProducerSession};
use serde::Serialize;
use std::io::{ErrorKind, Read};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::{Duration, Instant};

/// Whole-frame stale threshold, as in Web Preview (`MOTION_PROTOCOL.md`
/// §10.14): an older frame is not served.
pub const STALE_FRAME_MS: u64 = 1800;

pub(super) const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;
const READ_CHUNK_BYTES: usize = 4096;
const CONFIRM_POLL: Duration = Duration::from_millis(10);
const EXIT_WATCH_SLICE: Duration = Duration::from_millis(500);
/// The stdout reader, the stderr drain and the exit watcher.
const OBSERVERS_PER_SESSION: usize = 3;

#[derive(Debug, Clone, Copy)]
pub struct Timeouts {
    /// How long a stop waits for the tracker's exit after terminating it.
    pub stop_exit: Duration,
    /// How long release confirmation is retried after the exit.
    pub release_confirm: Duration,
}

impl Default for Timeouts {
    fn default() -> Self {
        Self {
            stop_exit: Duration::from_secs(3),
            release_confirm: Duration::from_secs(2),
        }
    }
}

pub type Clock = Arc<dyn Fn() -> Instant + Send + Sync>;
/// Builds the plan of a route, or names what is missing. Never launches.
pub type PlanSource =
    Box<dyn Fn(RouteLaunch) -> Result<LaunchPlan, RuntimeErrorCode> + Send + Sync>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Phase {
    Idle,
    /// The process was launched; no valid MotionFrame has been accepted yet.
    Starting,
    /// At least one valid MotionFrame was accepted in this session.
    Running,
    Stopping,
    Stopped,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum RuntimeErrorCode {
    /// No repository-owned Native Core build was found.
    ExecutableNotFound,
    /// The camera routes are not available on this platform.
    CameraUnsupported,
    /// LVK Studio was started without the upper-body opt-in.
    UpperBodyNotEnabled,
    /// Start refused: the requested camera capture is missing or not within
    /// its bounds. Nothing was opened or launched.
    CameraConfigInvalid,
    /// `LVK_MEDIAPIPE_SMOKE_PYTHON` is not set.
    PythonNotConfigured,
    /// It is set, but does not name a usable local program file.
    PythonInvalid,
    /// `LVK_MEDIAPIPE_MODEL_ASSET_PATH` is not set.
    ModelNotConfigured,
    /// It is set, but does not name a usable local file.
    ModelInvalid,
    /// The repository-owned MediaPipe helper script is missing or unusable.
    HelperUnavailable,
    /// Python would not load exactly the MediaPipe build that LVK verified.
    MediapipeUnverified,
    /// `LVK_MEDIAPIPE_POSE_MODEL_ASSET_PATH` is not set.
    PoseModelNotConfigured,
    /// It is set, but does not name a usable local file.
    PoseModelInvalid,
    /// The repository-owned Pose helper script is missing or unusable.
    PoseHelperUnavailable,
    /// The checksum library is not next to the Native Core executable.
    ChecksumLibraryUnavailable,
    /// Containment, or the admission of a prepared tracker, could not be
    /// established. No tracker was left running unless `cleanup_pending`.
    ContainmentFailed,
    /// The operating system refused to start the tracker.
    SpawnFailed,
    /// The tracker exited before its first valid MotionFrame.
    StartupExit,
    /// The tracker exited after MotionFrames were received.
    UnexpectedExit,
    /// A stop was requested but the end of the tracker is not confirmed.
    TerminationUnconfirmed,
    /// Start refused: an earlier session's end is still unconfirmed.
    PreviousSessionUnresolved,
    /// Start refused: another socket uses the port of the OBS output. Nothing
    /// was launched.
    ObsPortInUse,
    /// Start refused: the OBS output could not be opened for another reason.
    /// Nothing was launched.
    ObsOutputFailed,
    /// The process has ended, but the end of the session's OBS output is not
    /// confirmed.
    ObsCleanupUnresolved,
}

/// Everything the renderer may learn about the native runtime.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeRuntimeSnapshot {
    pub phase: Phase,
    /// The route of the latest admitted start attempt. While a session is
    /// live, or its end is unconfirmed, this is that session's route.
    pub route: Option<NativeRoute>,
    /// What the session of `route` was started to request from the camera. It
    /// is not a measurement of what the camera delivers. `None` for the dummy
    /// route, and if the start attempt did not become a session.
    pub requested_capture: Option<CameraCapture>,
    /// Whether this build can start the camera routes at all. It says nothing
    /// about a camera, Python or MediaPipe.
    pub camera_supported: bool,
    /// Whether the upper-body route can be started: the camera routes are
    /// supported and LVK Studio was started with the explicit opt-in. It says
    /// nothing about its files or about Native Core's own requirements.
    pub upper_body_enabled: bool,
    /// The current, or most recent, session.
    pub session_id: Option<u64>,
    pub containment: Containment,
    /// The latest accepted frame of the live session, unless stale.
    pub frame: Option<NativeMotionFrame>,
    /// Age of the latest accepted frame of the live session.
    pub frame_age_ms: Option<u64>,
    /// What may be shown of the live session's upper body, decided from every
    /// accepted frame and not only from `frame`. `None` without a v2 frame,
    /// so always for the Face-only routes.
    pub effective_upper_body: Option<EffectiveUpperBody>,
    /// Native Core's latest Pose report in the live session. `None` until one
    /// has arrived, so always for the Face-only routes. It is evidence for
    /// display only and decides nothing.
    pub pose_diagnostics: Option<PoseDiagnostics>,
    /// Native Core's latest record of the Pose recovery in the live session.
    /// `None` until one has arrived, which is not before the first recoverable
    /// timeout: it says neither that nothing failed nor that anything
    /// recovered. Like the Pose report it decides nothing.
    pub pose_recovery: Option<PoseRecovery>,
    /// The helper records of the current, or most recent, session, also after
    /// its end. Empty while Native Core has recorded nothing. `None` for the
    /// dummy route, and after a start attempt that was refused before it got a
    /// session. Like the Pose report it decides nothing.
    pub helper_session_diagnostics: Option<HelperSessionDiagnostics>,
    pub frames_accepted: u64,
    pub frames_rejected: u64,
    pub no_frame_warning: bool,
    /// The OBS output of the same session.
    pub obs_output: ObsOutputSnapshot,
    /// An ended session's cleanup (its process, its OBS output, or both) is
    /// unconfirmed; restart is blocked.
    pub cleanup_pending: bool,
    pub error: Option<RuntimeErrorCode>,
    pub exit_code: Option<i64>,
    /// Application shutdown has begun: no session is admitted any more.
    pub shutting_down: bool,
    /// A start, stop or shutdown accepted by the backend has not returned
    /// yet (it may still be waiting to run), or the cleanup after an
    /// unexpected exit has not finished, so this snapshot may not show its
    /// effect. Observed together with the rest of the snapshot. It says
    /// nothing about requests the backend has not received.
    pub operation_pending: bool,
}

/// Result of [`NativeRuntime::shutdown`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShutdownOutcome {
    /// Neither a Native Core process nor an OBS output of this runtime is
    /// left: the end of both is confirmed.
    Released,
    /// The end of a process or of an OBS output is not confirmed (yet).
    Unconfirmed,
}

struct Session {
    id: u64,
    process: Arc<dyn TrackerProcess>,
    retired: Arc<AtomicBool>,
}

type Retained = (u64, Arc<dyn TrackerProcess>);

/// The parts of a session that is out of service. Each still has to be ended
/// and confirmed.
struct Retired {
    process: Option<Retained>,
    output: Option<ProducerSession>,
}

struct Inner {
    phase: Phase,
    /// Set only when a start attempt is admitted: a refused start (live or
    /// unresolved session, shutdown) must not relabel the session it found.
    route: Option<NativeRoute>,
    /// Set together with `route`.
    requested_capture: Option<CameraCapture>,
    last_session_id: u64,
    shown_session_id: Option<u64>,
    live: Option<Session>,
    /// The process whose end is not confirmed.
    unresolved: Option<Retained>,
    /// The OBS output, including one whose end is not confirmed.
    output: OutputState,
    started_at: Option<Instant>,
    latest: Option<(NativeMotionFrame, Instant)>,
    last_timestamp_ms: Option<f64>,
    /// Created by the first accepted v2 frame of the live session.
    upper_body: Option<UpperBodyFreshness>,
    /// The latest Pose report of the live session, and when it was received.
    pose_report: Option<(PoseReport, Instant)>,
    /// The latest Pose recovery record of the live session.
    pose_recovery: Option<PoseRecovery>,
    /// The helper records of the shown session; see [`Inner::end_records`].
    helper_log: Option<HelperLog>,
    frames_accepted: u64,
    frames_rejected: u64,
    error: Option<RuntimeErrorCode>,
    exit_code: Option<i64>,
    /// Terminal admission fence raised by [`NativeRuntime::shutdown`].
    shutting_down: bool,
    /// Registered start/stop/shutdown operations that have not returned.
    /// Kept in the same lock as the state they change, and released only
    /// after their last change, so a snapshot never shows an operation as
    /// finished without its effect.
    pending_operations: usize,
}

fn bump(value: u64) -> u64 {
    (value + 1).min(MAX_SAFE_INTEGER)
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    // A poisoned lock only means a holder panicked; the state stays usable.
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl Inner {
    fn new() -> Self {
        Self {
            phase: Phase::Idle,
            route: None,
            requested_capture: None,
            last_session_id: 0,
            shown_session_id: None,
            live: None,
            unresolved: None,
            output: OutputState::Disabled,
            started_at: None,
            latest: None,
            last_timestamp_ms: None,
            upper_body: None,
            pose_report: None,
            pose_recovery: None,
            helper_log: None,
            frames_accepted: 0,
            frames_rejected: 0,
            error: None,
            exit_code: None,
            shutting_down: false,
            pending_operations: 0,
        }
    }

    fn clear_session_data(&mut self) {
        self.latest = None;
        self.last_timestamp_ms = None;
        self.upper_body = None;
        self.pose_report = None;
        self.pose_recovery = None;
        self.helper_log = None;
        self.frames_accepted = 0;
        self.frames_rejected = 0;
        self.exit_code = None;
        self.started_at = None;
    }

    fn fail(&mut self, error: RuntimeErrorCode) {
        self.phase = Phase::Error;
        self.error = Some(error);
    }

    /// Takes the session that is starting or live out of service, with its
    /// OBS output: no later line of it is accepted.
    fn retire(&mut self) -> Option<Retired> {
        let process = self.live.take().map(|session| {
            session.retired.store(true, Ordering::Release);
            self.latest = None;
            self.upper_body = None;
            self.pose_report = None;
            self.pose_recovery = None;
            (session.id, session.process)
        });
        let output = self.output.retire();
        (process.is_some() || output.is_some()).then_some(Retired { process, output })
    }

    /// The tracker is about to be terminated: a helper record that arrives
    /// from now on can be an effect of that, and is not taken as evidence. A
    /// tracker that exited on its own wrote everything before that, and what
    /// is still in its pipe may be what explains the exit.
    fn end_records(&mut self) {
        if let Some(log) = &mut self.helper_log {
            log.close();
        }
    }

    /// Retires the session because it is asked to end, not as a failure.
    fn begin_stop(&mut self) -> Option<Retired> {
        let retired = self.retire()?;
        self.end_records();
        self.phase = Phase::Stopping;
        Some(retired)
    }

    fn stopped(&mut self) {
        self.phase = Phase::Stopped;
        self.error = None;
        self.exit_code = None;
    }

    fn is_live(&self, id: u64) -> bool {
        self.live.as_ref().is_some_and(|live| live.id == id)
    }

    fn is_unresolved(&self, id: u64) -> bool {
        self.unresolved
            .as_ref()
            .is_some_and(|(pending, _)| *pending == id)
    }

    fn cleanup_pending(&self) -> bool {
        self.unresolved.is_some() || self.output.is_unresolved()
    }

    /// The error of an unconfirmed end: `process` if that of the process is
    /// unconfirmed, whatever the state of the output.
    fn unresolved_error(&self, process: RuntimeErrorCode) -> Option<RuntimeErrorCode> {
        if self.unresolved.is_some() {
            Some(process)
        } else if self.output.is_unresolved() {
            Some(RuntimeErrorCode::ObsCleanupUnresolved)
        } else {
            None
        }
    }

    /// Takes one parsed line of the live session, received at `now`. Returns
    /// the frame if it was accepted.
    fn commit(
        &mut self,
        outcome: Result<NativeMotionFrame, RejectReason>,
        now: Instant,
    ) -> Option<NativeMotionFrame> {
        match outcome {
            Ok(frame)
                if self
                    .last_timestamp_ms
                    .is_none_or(|last| frame.timestamp_ms > last) =>
            {
                self.last_timestamp_ms = Some(frame.timestamp_ms);
                self.latest = Some((frame, now));
                // An anomaly in the body never costs the frame its Face data.
                if let Some(region) = frame.upper_body() {
                    self.upper_body.get_or_insert_default().accept(region, now);
                }
                self.frames_accepted = bump(self.frames_accepted);
                if self.phase == Phase::Starting {
                    self.phase = Phase::Running;
                }
                Some(frame)
            }
            // Rejected input changes nothing but a private counter.
            _ => {
                self.frames_rejected = bump(self.frames_rejected);
                None
            }
        }
    }

    /// `own` is the number of pending operations taking this snapshot as
    /// their own result; only the others count as pending.
    fn snapshot(
        &mut self,
        now: Instant,
        containment: Containment,
        support: RouteSupport,
        bridge: &MotionBridge,
        own: usize,
    ) -> NativeRuntimeSnapshot {
        let latest = self.latest.filter(|_| self.live.is_some());
        let age_of = |at: Instant| {
            u64::try_from(now.saturating_duration_since(at).as_millis())
                .unwrap_or(MAX_SAFE_INTEGER)
                .min(MAX_SAFE_INTEGER)
        };
        let age = latest.map(|(_, at)| age_of(at));
        let frame = latest
            .filter(|_| age.is_some_and(|age| age <= STALE_FRAME_MS))
            .map(|(frame, _)| frame);
        NativeRuntimeSnapshot {
            phase: self.phase,
            route: self.route,
            requested_capture: self.requested_capture,
            camera_supported: support.camera,
            upper_body_enabled: support.upper_body(),
            session_id: self.shown_session_id,
            containment,
            frame,
            frame_age_ms: age,
            effective_upper_body: self.upper_body.as_mut().map(|body| body.read(now)),
            pose_diagnostics: self.pose_report.map(|(report, at)| PoseDiagnostics {
                age_ms: age_of(at),
                report,
            }),
            pose_recovery: self.pose_recovery,
            helper_session_diagnostics: self.helper_log.as_ref().map(HelperLog::diagnostics),
            frames_accepted: self.frames_accepted,
            frames_rejected: self.frames_rejected,
            no_frame_warning: self.phase == Phase::Starting
                && self.live.is_some()
                && self
                    .route
                    .zip(self.started_at)
                    .is_some_and(|(route, started)| {
                        now.saturating_duration_since(started) >= route.no_frame_warning_after()
                    }),
            obs_output: self.output.snapshot(bridge),
            cleanup_pending: self.cleanup_pending(),
            error: self.error,
            exit_code: self.exit_code,
            shutting_down: self.shutting_down,
            operation_pending: self.pending_operations > own,
        }
    }
}

struct Shared {
    launcher: Arc<dyn Launcher>,
    support: RouteSupport,
    plan_source: PlanSource,
    clock: Clock,
    timeouts: Timeouts,
    /// The only owner of the transport. It listens only between the start and
    /// the end of a session's output.
    bridge: MotionBridge,
    operations: Mutex<()>,
    state: Mutex<Inner>,
    #[cfg(test)]
    test_hook: std::sync::OnceLock<TestHook>,
}

/// Where a test can hold the runtime, or make it fail.
#[cfg(test)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TestPoint {
    /// The OBS output is open; the shutdown fence is read next.
    OutputOpened,
    /// A frame was accepted; it is published next.
    FrameAccepted { session: u64 },
    /// An observer thread is about to be created.
    ObserverStart(&'static str),
    /// A diagnostic line was parsed; the state is locked next.
    DiagnosticParsed { session: u64 },
    /// The stderr of a camera session was read to its end.
    DiagnosticsEnded { session: u64 },
}

/// Returns false to make the step that follows the point fail.
#[cfg(test)]
type TestHook = Box<dyn Fn(TestPoint) -> bool + Send + Sync>;

/// One start, stop or shutdown registered as pending: from when the backend
/// accepts it, before it may wait for a blocking thread or the operation
/// lock, until it has returned (dropped). The cleanup after an unexpected
/// exit registers itself in the same way.
pub struct PendingOperation {
    shared: Arc<Shared>,
}

impl PendingOperation {
    /// `state` is that of `shared`, so the registration becomes visible
    /// together with whatever else changes under the same lock.
    fn register(shared: &Arc<Shared>, state: &mut Inner) -> Self {
        state.pending_operations += 1;
        Self {
            shared: shared.clone(),
        }
    }
}

impl Drop for PendingOperation {
    fn drop(&mut self) {
        let mut state = lock(&self.shared.state);
        state.pending_operations = state.pending_operations.saturating_sub(1);
    }
}

/// The observers of one session that are still observing.
#[derive(Clone, Default)]
struct Observers(Arc<AtomicUsize>);

/// Held by one observer for as long as it observes.
struct Observing(Arc<AtomicUsize>);

impl Observers {
    /// Called before the observer's thread is started. If the thread cannot
    /// be started, its closure, and this with it, is dropped.
    fn begin(&self) -> Observing {
        self.0.fetch_add(1, Ordering::AcqRel);
        Observing(self.0.clone())
    }

    fn all_active(&self) -> bool {
        self.0.load(Ordering::Acquire) == OBSERVERS_PER_SESSION
    }
}

impl Drop for Observing {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

fn confirm_within(process: &dyn TrackerProcess, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        if process.confirm_released() {
            return true;
        }
        let now = Instant::now();
        if now >= deadline {
            return false;
        }
        std::thread::sleep(CONFIRM_POLL.min(deadline - now));
    }
}

impl Shared {
    /// State and pending operations are read in one critical section.
    fn observe(&self, own: usize) -> NativeRuntimeSnapshot {
        let containment = self.launcher.containment();
        let mut state = lock(&self.state);
        // Read under the lock: never earlier than the receipt of a frame that
        // this snapshot includes.
        let now = (self.clock)();
        state.snapshot(now, containment, self.support, &self.bridge, own)
    }

    #[cfg(test)]
    fn passes(&self, point: TestPoint) -> bool {
        self.test_hook.get().is_none_or(|hook| hook(point))
    }

    fn snapshot(&self) -> NativeRuntimeSnapshot {
        self.observe(0)
    }

    /// The result of a start or stop, taken while it is still registered as
    /// pending: only other operations make it report one.
    fn operation_result(&self) -> NativeRuntimeSnapshot {
        self.observe(1)
    }

    /// The launch plan of a route with its configuration, or the reason it
    /// cannot start here.
    fn plan(
        &self,
        route: NativeRoute,
        capture: Option<CameraCapture>,
    ) -> Result<(RouteLaunch, LaunchPlan), RuntimeErrorCode> {
        let missing = match route {
            NativeRoute::Dummy => None,
            NativeRoute::Camera | NativeRoute::CameraUpperBody if !self.support.camera => {
                Some(RuntimeErrorCode::CameraUnsupported)
            }
            NativeRoute::CameraUpperBody if !self.support.upper_body() => {
                Some(RuntimeErrorCode::UpperBodyNotEnabled)
            }
            NativeRoute::Camera | NativeRoute::CameraUpperBody => None,
        };
        if let Some(error) = missing {
            return Err(error);
        }
        let launch =
            RouteLaunch::new(route, capture).ok_or(RuntimeErrorCode::CameraConfigInvalid)?;
        (self.plan_source)(launch).map(|plan| (launch, plan))
    }

    /// Terminates a retired process and confirms its end (bounded).
    fn end_process(&self, process: &dyn TrackerProcess) -> bool {
        process.terminate();
        process.wait_exit(self.timeouts.stop_exit).is_some()
            && confirm_within(process, self.timeouts.release_confirm)
    }

    /// Opens the OBS output of a start and then admits the start, before
    /// anything is launched. `None`: the start is over, and nothing of it is
    /// left open or its end is retained.
    ///
    /// The bridge can end at any time, also right after it was opened. What
    /// counts is one point: the read of the bridge's status below. The state
    /// lock is held, so no shutdown can raise its fence at that point. If the
    /// fence is down and the bridge listens for exactly this producer session
    /// there, the start is admitted. Otherwise nothing is launched or
    /// prepared. An end of the bridge after that point is one of a running
    /// session, which goes on without its output.
    fn open_output(&self) -> Option<ProducerSession> {
        let opened = self.bridge.start();
        #[cfg(test)]
        self.passes(TestPoint::OutputOpened);
        let mut state = lock(&self.state);
        let session = match opened {
            Ok(session) => session,
            Err(error) => {
                state.output = OutputState::Refused;
                state.fail(refusal(error));
                return None;
            }
        };
        state.output = OutputState::Open(session.clone());
        if state.shutting_down {
            // It would end the session as soon as it exists.
            let retired = state.begin_stop();
            drop(state);
            if let Some(retired) = retired {
                self.stop_retired(retired);
            }
            return None;
        }
        // Another generation than this session's cannot be active, but only
        // its own proves that it listens.
        if self.bridge.status().generation == Some(session.generation()) {
            return Some(session);
        }
        state.fail(RuntimeErrorCode::ObsOutputFailed);
        let retired = state.retire();
        drop(state);
        if let Some(retired) = retired {
            // As for a listener that could not be opened, once the end of
            // this one is confirmed.
            self.finish_retired(retired, |state| state.output = OutputState::Refused);
        }
        None
    }

    /// Closes the listener and all connections of a retired output at once,
    /// then waits, bounded, for its worker and records the outcome.
    fn end_output(&self, session: &ProducerSession) {
        let released = self.bridge.end(session) == CleanupOutcome::Released;
        lock(&self.state).output.ended(session, released);
    }

    /// Retries each retained unconfirmed end. True when nothing of an earlier
    /// session is left unconfirmed.
    fn resolve_unresolved(&self) -> bool {
        let (output, process) = {
            let state = lock(&self.state);
            let output = state.output.unresolved().cloned();
            (output, state.unresolved.clone())
        };
        if let Some(session) = output {
            self.end_output(&session);
        }
        if let Some((id, process)) = process {
            if self.end_process(&*process) {
                let mut state = lock(&self.state);
                if state.is_unresolved(id) {
                    state.unresolved = None;
                }
            }
        }
        !lock(&self.state).cleanup_pending()
    }

    /// Ends what is left of a retired session, recording the outcome of each
    /// part. `on_released` runs only if nothing is left unconfirmed.
    fn finish_retired(&self, retired: Retired, on_released: impl FnOnce(&mut Inner)) {
        // The output comes first: its clients are disconnected at once, while
        // the end of a process can take seconds.
        if let Some(session) = &retired.output {
            self.end_output(session);
        }
        let unconfirmed = retired
            .process
            .filter(|(_, process)| !self.end_process(&**process));
        let mut state = lock(&self.state);
        if unconfirmed.is_some() {
            state.unresolved = unconfirmed;
        }
        if !state.cleanup_pending() {
            on_released(&mut state);
        }
    }

    /// Ends a session retired by [`Inner::begin_stop`].
    fn stop_retired(&self, retired: Retired) {
        self.finish_retired(retired, Inner::stopped);
        let mut state = lock(&self.state);
        if let Some(error) = state.unresolved_error(RuntimeErrorCode::TerminationUnconfirmed) {
            state.fail(error);
        }
    }

    /// A launch that did not become a session.
    fn launch_refused(&self, id: u64, error: LaunchError) {
        let retired = {
            let mut state = lock(&self.state);
            match error {
                LaunchError::Containment { retained, .. } => {
                    state.fail(RuntimeErrorCode::ContainmentFailed);
                    if let Some(process) = retained {
                        state.unresolved = Some((id, process));
                    }
                }
                LaunchError::Spawn(_) => state.fail(RuntimeErrorCode::SpawnFailed),
            }
            state.retire()
        };
        if let Some(retired) = retired {
            self.finish_retired(retired, |_| {});
        }
    }

    /// Ends the live session because it failed to start.
    fn abort_start(&self, error: RuntimeErrorCode) {
        let retired = {
            let mut state = lock(&self.state);
            state.fail(error);
            state.end_records();
            state.retire()
        };
        if let Some(retired) = retired {
            self.finish_retired(retired, |_| {});
        }
    }

    /// Starts one observer thread, which observes until `observe` drops what
    /// it is given. False: the system refused the thread.
    fn spawn_observer(
        &self,
        name: &'static str,
        observers: &Observers,
        observe: impl FnOnce(Observing) + Send + 'static,
    ) -> bool {
        #[cfg(test)]
        if !self.passes(TestPoint::ObserverStart(name)) {
            return false;
        }
        let observing = observers.begin();
        std::thread::Builder::new()
            .name(name.into())
            .spawn(move || observe(observing))
            .is_ok()
    }
}

fn read_stdout(
    shared: Arc<Shared>,
    id: u64,
    version: MotionFrameVersion,
    retired: Arc<AtomicBool>,
    output: Option<ProducerSession>,
    mut stdout: Box<dyn Read + Send>,
) {
    let mut framer = LineFramer::new();
    let mut buffer = [0u8; READ_CHUNK_BYTES];
    let mut dropped_reported = 0u64;
    // Lines the framer dropped (oversized, invalid UTF-8, unterminated at
    // EOF) are rejections too.
    let mut report_dropped = |framer: &LineFramer| {
        let counters = framer.counters();
        let dropped = counters
            .overflow_lines
            .saturating_add(counters.invalid_utf8_lines)
            .saturating_add(counters.partial_lines_at_eof);
        if dropped > dropped_reported {
            let mut state = lock(&shared.state);
            if !retired.load(Ordering::Acquire) && state.is_live(id) {
                for _ in dropped_reported..dropped {
                    state.frames_rejected = bump(state.frames_rejected);
                }
            }
            dropped_reported = dropped;
        }
    };
    loop {
        let count = match stdout.read(&mut buffer) {
            Ok(0) => break,
            Ok(count) => count,
            Err(error) if error.kind() == ErrorKind::Interrupted => continue,
            Err(_) => break,
        };
        if retired.load(Ordering::Acquire) {
            continue; // Drain and discard a retired session's output.
        }
        framer.push(&buffer[..count], |line| {
            let now = (shared.clock)();
            let outcome = parse_native_line(line, version);
            let accepted = {
                let mut state = lock(&shared.state);
                if !retired.load(Ordering::Acquire) && state.is_live(id) {
                    state.commit(outcome, now)
                } else {
                    None
                }
            };
            let Some(frame) = accepted else {
                return;
            };
            #[cfg(test)]
            shared.passes(TestPoint::FrameAccepted { session: id });
            if let Some(output) = &output {
                // Never waits for a client. This is the only publisher of the
                // session, so the order is that of acceptance, and the bridge
                // applies the same version and timestamp rules. What it can
                // refuse is a frame of an output that has ended meanwhile.
                let _ = output.publish(&frame);
            }
        });
        report_dropped(&framer);
    }
    framer.end();
    report_dropped(&framer);
}

/// Reads the stderr of a camera session to its end, like [`drain`], and keeps
/// three kinds of line: the helper records and, on the upper-body route, the
/// latest Pose report and the latest Pose recovery record of the live session.
/// Every other line, and one that exceeds the framer's bound, is discarded
/// uncounted. Like the exit watcher it does not keep the runtime alive.
fn read_diagnostics(
    shared: Weak<Shared>,
    id: u64,
    route: NativeRoute,
    retired: Arc<AtomicBool>,
    mut stderr: Box<dyn Read + Send>,
) {
    let has_pose = route == NativeRoute::CameraUpperBody;
    let mut framer = LineFramer::new();
    let mut buffer = [0u8; READ_CHUNK_BYTES];
    loop {
        let count = match stderr.read(&mut buffer) {
            Ok(0) => break,
            Ok(count) => count,
            Err(error) if error.kind() == ErrorKind::Interrupted => continue,
            Err(_) => break,
        };
        // Also after the session was retired: what may still change the state
        // is decided with the state locked.
        framer.push(&buffer[..count], |line| {
            let record = parse_helper_record(line);
            let report = parse_pose_report(line).filter(|_| has_pose);
            let recovery = parse_pose_recovery(line).filter(|_| has_pose);
            if record.is_none() && report.is_none() && recovery.is_none() {
                return;
            }
            let Some(shared) = shared.upgrade() else {
                return;
            };
            #[cfg(test)]
            shared.passes(TestPoint::DiagnosticParsed { session: id });
            let now = (shared.clock)();
            let mut state = lock(&shared.state);
            if !retired.load(Ordering::Acquire) && state.is_live(id) {
                if let Some(report) = report {
                    state.pose_report = Some((report, now));
                }
                if let Some(recovery) = recovery {
                    let kept = state.pose_recovery.as_ref();
                    if kept.is_none_or(|kept| recovery.can_follow(kept)) {
                        state.pose_recovery = Some(recovery);
                    }
                }
            }
            if let Some((log, record)) = state.helper_log.as_mut().zip(record) {
                log.push(id, record);
            }
        });
    }
    #[cfg(test)]
    if let Some(shared) = shared.upgrade() {
        shared.passes(TestPoint::DiagnosticsEnded { session: id });
    }
}

fn drain(mut stream: Box<dyn Read + Send>) {
    let mut buffer = [0u8; READ_CHUNK_BYTES];
    loop {
        match stream.read(&mut buffer) {
            Ok(0) => break,
            Ok(_) => {}
            Err(error) if error.kind() == ErrorKind::Interrupted => {}
            Err(_) => break,
        }
    }
}

fn watch_exit(
    shared: Weak<Shared>,
    id: u64,
    process: Arc<dyn TrackerProcess>,
    observing: Observing,
) {
    let exit = loop {
        if let Some(exit) = process.wait_exit(EXIT_WATCH_SLICE) {
            break exit;
        }
        if shared.strong_count() == 0 {
            return;
        }
    };
    drop(observing);
    let Some(shared) = shared.upgrade() else {
        return;
    };
    let _operation = lock(&shared.operations);
    let mut state = lock(&shared.state);
    if state.is_live(id) {
        // Not requested: a stop retires the session before terminating it.
        let received = state.frames_accepted > 0;
        let retired = state.retire();
        state.fail(if received {
            RuntimeErrorCode::UnexpectedExit
        } else {
            RuntimeErrorCode::StartupExit
        });
        state.exit_code = exit.code;
        // Nobody asked for this cleanup, so it is reported as pending:
        // otherwise the failure would look like the final state before an
        // unconfirmed end is known.
        let _pending = PendingOperation::register(&shared, &mut state);
        drop(state);
        if let Some(retired) = retired {
            // End the OBS output and anything left in the containment.
            shared.finish_retired(retired, |_| {});
        }
        return;
    }
    // Retired earlier: confirm an end that a stop could not confirm.
    let pending = state.is_unresolved(id);
    drop(state);
    if pending && confirm_within(&*process, shared.timeouts.release_confirm) {
        let mut state = lock(&shared.state);
        if state.is_unresolved(id) {
            state.unresolved = None;
            if state.live.is_none() && state.error == Some(RuntimeErrorCode::TerminationUnconfirmed)
            {
                if state.output.is_unresolved() {
                    state.fail(RuntimeErrorCode::ObsCleanupUnresolved);
                } else {
                    state.phase = Phase::Stopped;
                    state.error = None;
                }
            }
        }
    }
}

/// Cheap to clone: every clone drives the same runtime.
#[derive(Clone)]
pub struct NativeRuntime {
    shared: Arc<Shared>,
}

impl NativeRuntime {
    /// Opens nothing and starts nothing.
    pub fn new(
        launcher: Arc<dyn Launcher>,
        support: RouteSupport,
        plan_source: PlanSource,
        clock: Clock,
        timeouts: Timeouts,
    ) -> Self {
        Self {
            shared: Arc::new(Shared {
                launcher,
                support,
                plan_source,
                clock,
                timeouts,
                bridge: MotionBridge::new(),
                operations: Mutex::new(()),
                state: Mutex::new(Inner::new()),
                #[cfg(test)]
                test_hook: std::sync::OnceLock::new(),
            }),
        }
    }

    /// The native routes of the repository's development build. This process'
    /// environment is read again at every camera start; only the upper-body
    /// opt-in is decided once, here.
    pub fn production() -> Self {
        Self::new(
            os_launcher(),
            RouteSupport {
                camera: CAMERA_ROUTE_SUPPORTED,
                upper_body_opt_in: upper_body_opt_in(&|name| std::env::var_os(name)),
            },
            Box::new(|launch| {
                let tracker =
                    resolve_for_current_exe().ok_or(RuntimeErrorCode::ExecutableNotFound)?;
                LaunchPlan::for_route(
                    launch,
                    &tracker,
                    &|name| std::env::var_os(name),
                    &has_verified_mediapipe,
                )
            }),
            Arc::new(Instant::now),
            Timeouts::default(),
        )
    }

    /// The dummy route with the repository's real Native Core. It is found
    /// from the crate, because where Cargo puts test executables varies.
    #[cfg(test)]
    pub fn repository_dummy() -> Self {
        let crate_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let tracker =
            super::executable::resolve_from(crate_dir).expect("build native/tracker-core first");
        let plan = LaunchPlan::native_dummy(&tracker);
        Self::new(
            os_launcher(),
            RouteSupport {
                camera: false,
                upper_body_opt_in: false,
            },
            Box::new(move |_| Ok(plan.clone())),
            Arc::new(Instant::now),
            Timeouts::default(),
        )
    }

    pub fn snapshot(&self) -> NativeRuntimeSnapshot {
        self.shared.snapshot()
    }

    /// Registers a start, stop or shutdown as pending. Commands call this as
    /// soon as they are accepted, before waiting for a blocking thread, and
    /// pass the registration to the matching `*_registered` operation.
    pub fn register_operation(&self) -> PendingOperation {
        PendingOperation::register(&self.shared, &mut lock(&self.shared.state))
    }

    /// [`Self::start_registered`] with its own registration (tests).
    #[cfg(test)]
    pub fn start(&self) -> NativeRuntimeSnapshot {
        self.start_route(NativeRoute::Dummy)
    }

    /// A start of a route with the default camera settings.
    #[cfg(test)]
    pub fn start_route(&self, route: NativeRoute) -> NativeRuntimeSnapshot {
        let pending = self.register_operation();
        self.start_registered(&pending, route, Some(CameraCapture::defaults()), false)
    }

    /// [`Self::start_route`] with the OBS output.
    #[cfg(test)]
    pub fn start_with_output(&self, route: NativeRoute) -> NativeRuntimeSnapshot {
        let pending = self.register_operation();
        self.start_registered(&pending, route, Some(CameraCapture::defaults()), true)
    }

    /// [`Self::stop_registered`] with its own registration (tests).
    #[cfg(test)]
    pub fn stop(&self) -> NativeRuntimeSnapshot {
        let pending = self.register_operation();
        self.stop_registered(&pending)
    }

    /// [`Self::shutdown_registered`] with its own registration, for the
    /// final exit path.
    pub fn shutdown(&self) -> ShutdownOutcome {
        let pending = self.register_operation();
        self.shutdown_registered(&pending)
    }

    /// Starts a session of `route` unless one is live or shutdown has begun
    /// (then nothing changes, whichever route is live).
    ///
    /// `capture` is what a camera route requests from the camera, `None` if
    /// the request had no valid one: that start fails before anything is
    /// opened or launched. The session keeps the value it was started with.
    ///
    /// `obs_output` opens the OBS output for exactly this session; it cannot
    /// be changed later. If it cannot be opened, or has ended again before
    /// [`Shared::open_output`] admits the start, the start fails, and Native
    /// Core is not launched without it.
    ///
    /// Admission is decided while holding the operation lock. A shutdown
    /// raises its fence first and then waits for that lock, so a start that
    /// is queued behind it, or arrives later, is refused before it can
    /// launch; a start that was already admitted finishes first and its
    /// process is then ended by the shutdown. The fence is looked at once
    /// more after the OBS output was opened, and for a prepared tracker: see
    /// [`Self::admit`].
    pub fn start_registered(
        &self,
        pending: &PendingOperation,
        route: NativeRoute,
        capture: Option<CameraCapture>,
        obs_output: bool,
    ) -> NativeRuntimeSnapshot {
        let shared = &self.shared;
        debug_assert!(Arc::ptr_eq(&pending.shared, shared));
        let _operation = lock(&shared.operations);
        {
            let state = lock(&shared.state);
            if state.shutting_down || state.live.is_some() {
                drop(state);
                return shared.operation_result();
            }
        }
        if !shared.resolve_unresolved() {
            let mut state = lock(&shared.state);
            state.clear_session_data();
            // The route stays that of the unresolved session.
            let unresolved = RuntimeErrorCode::PreviousSessionUnresolved;
            let error = state.unresolved_error(unresolved).unwrap_or(unresolved);
            state.fail(error);
            drop(state);
            return shared.operation_result();
        }
        let (launch, plan) = match shared.plan(route, capture) {
            Ok(planned) => planned,
            Err(error) => {
                let mut state = lock(&shared.state);
                state.clear_session_data();
                state.route = Some(route);
                state.requested_capture = None;
                state.output = OutputState::Disabled;
                state.fail(error);
                drop(state);
                return shared.operation_result();
            }
        };

        let id = {
            let mut state = lock(&shared.state);
            // Checked again where the session is committed: nothing above
            // launched a process.
            if state.shutting_down {
                drop(state);
                return shared.operation_result();
            }
            state.last_session_id += 1;
            let id = state.last_session_id;
            state.clear_session_data();
            state.route = Some(route);
            state.requested_capture = launch.capture();
            state.output = if obs_output {
                OutputState::Starting
            } else {
                OutputState::Disabled
            };
            state.phase = Phase::Starting;
            state.error = None;
            state.shown_session_id = Some(id);
            state.helper_log = HelperLog::new(id, route);
            state.started_at = Some((shared.clock)());
            id
        };

        let output = if obs_output {
            let Some(session) = shared.open_output() else {
                return shared.operation_result();
            };
            Some(session)
        } else {
            None
        };

        match route.start_protocol() {
            StartProtocol::Direct => match shared.launcher.launch(&plan) {
                Ok(launched) => {
                    self.observe(id, route, launched, output);
                }
                Err(error) => shared.launch_refused(id, error),
            },
            StartProtocol::Admitted => match shared.launcher.prepare(&plan) {
                Ok(prepared) => self.admit(id, route, prepared, output),
                Err(error) => shared.launch_refused(id, error),
            },
        }
        shared.operation_result()
    }

    /// Makes a prepared tracker the live session, starts its observers, and
    /// only then lets it run. The operation lock is held throughout, so no
    /// stop or exit cleanup can come between the commitment and the resume.
    ///
    /// A shutdown raises its fence without waiting for that lock, so the state
    /// lock orders the two. The fence is raised under it, and it is held here
    /// from reading the fence until the tracker is signaled and resumed:
    ///
    /// - fence first: the tracker is neither signaled nor resumed, and ended;
    /// - admission first: it is complete before the fence exists, and the
    ///   shutdown, waiting for the operation lock, then ends the session.
    fn admit(
        &self,
        id: u64,
        route: NativeRoute,
        prepared: PreparedTracker,
        output: Option<ProducerSession>,
    ) {
        let shared = &self.shared;
        let PreparedTracker { tracker, gate } = prepared;
        let Some(observers) = self.observe(id, route, tracker, output) else {
            return;
        };
        let verified = gate.verify(&|| lock(&shared.state).is_live(id) && observers.all_active());
        let mut fenced = None;
        let admitted = {
            // Nothing in this block waits, and `gate` takes no lock.
            let mut state = lock(&shared.state);
            if state.shutting_down {
                fenced = state.begin_stop();
                false
            } else {
                verified.is_ok() && gate.admit().is_ok()
            }
        };
        // Ending a tracker waits, so it comes after the state lock.
        if let Some(retired) = fenced {
            shared.stop_retired(retired);
        } else if !admitted {
            shared.abort_start(RuntimeErrorCode::ContainmentFailed);
        }
    }

    /// Makes a launched or prepared tracker the live session and starts its
    /// observers. The stdout reader publishes to `output`, which is already
    /// open. `None`: it could not be observed and has been ended.
    fn observe(
        &self,
        id: u64,
        route: NativeRoute,
        launched: LaunchedTracker,
        output: Option<ProducerSession>,
    ) -> Option<Observers> {
        let shared = &self.shared;
        let version = route.motion_frame_version();
        let observers = Observers::default();
        let retired = Arc::new(AtomicBool::new(false));
        lock(&shared.state).live = Some(Session {
            id,
            process: launched.process.clone(),
            retired: retired.clone(),
        });

        let LaunchedTracker {
            process,
            stdout,
            stderr,
        } = launched;
        let errors = {
            let (shared, retired) = (Arc::downgrade(shared), retired.clone());
            move |_observing| match route {
                NativeRoute::Dummy => drain(stderr),
                NativeRoute::Camera | NativeRoute::CameraUpperBody => {
                    read_diagnostics(shared, id, route, retired, stderr);
                }
            }
        };
        let reader = {
            let shared = shared.clone();
            move |_observing| read_stdout(shared, id, version, retired, output, stdout)
        };
        let watcher = {
            let shared = Arc::downgrade(shared);
            move |observing| watch_exit(shared, id, process, observing)
        };
        let observed = shared.spawn_observer("lvk-native-stdout", &observers, reader)
            && shared.spawn_observer("lvk-native-stderr", &observers, errors)
            && shared.spawn_observer("lvk-native-exit", &observers, watcher);
        if !observed {
            // A tracker that cannot be observed is ended immediately.
            shared.abort_start(RuntimeErrorCode::SpawnFailed);
            return None;
        }
        Some(observers)
    }

    /// Stops the live session (or retries each unconfirmed end) and waits,
    /// bounded, for confirmation.
    pub fn stop_registered(&self, pending: &PendingOperation) -> NativeRuntimeSnapshot {
        let shared = &self.shared;
        debug_assert!(Arc::ptr_eq(&pending.shared, shared));
        let _operation = lock(&shared.operations);
        let retired = lock(&shared.state).begin_stop();
        if let Some(retired) = retired {
            shared.stop_retired(retired);
        } else if lock(&shared.state).cleanup_pending() {
            shared.resolve_unresolved();
            let mut state = lock(&shared.state);
            match state.unresolved_error(RuntimeErrorCode::TerminationUnconfirmed) {
                Some(error) => state.fail(error),
                None => state.stopped(),
            }
        }
        shared.operation_result()
    }

    /// Application shutdown: refuses every later start, then performs the
    /// bounded, confirmed stop and reports whether the end of both the
    /// process and the OBS output is confirmed.
    ///
    /// Idempotent: a repeated call keeps the fence and retries confirming an
    /// earlier unconfirmed end. Unlike [`Self::stop`], the fence is never
    /// lifted, so no process can be admitted after shutdown has begun.
    pub fn shutdown_registered(&self, pending: &PendingOperation) -> ShutdownOutcome {
        lock(&self.shared.state).shutting_down = true;
        let snapshot = self.stop_registered(pending);
        if snapshot.cleanup_pending || snapshot.phase == Phase::Stopping {
            ShutdownOutcome::Unconfirmed
        } else {
            ShutdownOutcome::Released
        }
    }
}

#[cfg(test)]
mod tests {
    mod camera_capture;
    mod helper_session;
    mod obs_output;

    use super::*;
    use crate::native_runtime::camera::test_files::Fixture;
    use crate::native_runtime::frame::{tests::same_json, UpperBodyRegion};
    use crate::native_runtime::framer::MAX_LINE_BYTES;
    use crate::native_runtime::pose_diagnostics::tests::{MEASURED, UNMEASURED};
    use crate::native_runtime::pose_recovery::{
        tests::{line as recovery_line, IMPOSSIBLE},
        PoseRecoveryState,
    };
    use crate::native_runtime::process::{ExitInfo, ResumeGate};
    use std::collections::{BTreeSet, VecDeque};
    use std::io;
    use std::path::PathBuf;
    use std::sync::atomic::AtomicU64;
    use std::sync::mpsc::{channel, Receiver, Sender};
    use std::sync::{Barrier, Condvar, TryLockError};

    // ---- fakes -------------------------------------------------------------

    struct ChannelReader {
        receiver: Receiver<Vec<u8>>,
        pending: Vec<u8>,
        offset: usize,
    }

    impl Read for ChannelReader {
        fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
            while self.offset >= self.pending.len() {
                match self.receiver.recv() {
                    Ok(chunk) => {
                        self.pending = chunk;
                        self.offset = 0;
                    }
                    Err(_) => return Ok(0),
                }
            }
            let count = buffer.len().min(self.pending.len() - self.offset);
            buffer[..count].copy_from_slice(&self.pending[self.offset..self.offset + count]);
            self.offset += count;
            Ok(count)
        }
    }

    #[derive(Default, Clone, Copy)]
    struct Behavior {
        ignore_terminate: bool,
        keep_stdout_after_exit: bool,
    }

    struct FakeProcess {
        ignore_terminate: AtomicBool,
        keep_stdout_after_exit: bool,
        stdout: Mutex<Option<Sender<Vec<u8>>>>,
        stderr: Mutex<Option<Sender<Vec<u8>>>>,
        exit: Mutex<Option<ExitInfo>>,
        exited: Condvar,
        terminate_calls: AtomicUsize,
    }

    impl FakeProcess {
        fn new(
            stdout: Option<Sender<Vec<u8>>>,
            stderr: Option<Sender<Vec<u8>>>,
            behavior: Behavior,
        ) -> Self {
            Self {
                ignore_terminate: AtomicBool::new(behavior.ignore_terminate),
                keep_stdout_after_exit: behavior.keep_stdout_after_exit,
                stdout: Mutex::new(stdout),
                stderr: Mutex::new(stderr),
                exit: Mutex::new(None),
                exited: Condvar::new(),
                terminate_calls: AtomicUsize::new(0),
            }
        }

        fn write(&self, bytes: &[u8]) {
            if let Some(sender) = lock(&self.stdout).as_ref() {
                let _ = sender.send(bytes.to_vec());
            }
        }

        fn line(&self, line: &str) {
            self.write(format!("{line}\n").as_bytes());
        }

        fn error_output(&self, bytes: &[u8]) {
            if let Some(sender) = lock(&self.stderr).as_ref() {
                let _ = sender.send(bytes.to_vec());
            }
        }

        fn exit(&self, code: Option<i64>) {
            let mut exit = lock(&self.exit);
            if exit.is_none() {
                *exit = Some(ExitInfo { code });
            }
            self.exited.notify_all();
            drop(exit);
            if !self.keep_stdout_after_exit {
                lock(&self.stdout).take();
                lock(&self.stderr).take();
            }
        }

        fn running(&self) -> bool {
            lock(&self.exit).is_none()
        }
    }

    impl TrackerProcess for FakeProcess {
        fn terminate(&self) {
            self.terminate_calls.fetch_add(1, Ordering::SeqCst);
            if !self.ignore_terminate.load(Ordering::SeqCst) {
                self.exit(Some(1));
            }
        }

        fn wait_exit(&self, timeout: Duration) -> Option<ExitInfo> {
            let exit = lock(&self.exit);
            let (exit, _) = self
                .exited
                .wait_timeout_while(exit, timeout, |exit| exit.is_none())
                .unwrap_or_else(|p| p.into_inner());
            *exit
        }

        fn confirm_released(&self) -> bool {
            lock(&self.exit).is_some()
        }
    }

    enum Step {
        Spawn,
        /// Blocks inside the launcher until released, then spawns.
        GatedSpawn(Receiver<()>),
        ContainmentFailure {
            retain: bool,
        },
        SpawnFailure,
        /// Prepares a tracker whose verification waits for a signal and then
        /// passes.
        GatedVerification(Receiver<()>),
        /// Prepares a tracker that the final barrier refuses, before or during
        /// the final admission.
        VerificationRefusal,
        AdmissionRefusal,
        /// Prepares a tracker that is gone, or whose output ends, before the
        /// resume.
        ExitBeforeResume,
        OutputEndsBeforeResume,
    }

    /// Called by a fake gate at the start of one of its steps.
    type GateProbe = Box<dyn Fn() + Send>;

    #[derive(Default)]
    struct FakeLauncher {
        script: Mutex<VecDeque<Step>>,
        behavior: Mutex<Behavior>,
        /// Launches and preparations.
        launches: AtomicUsize,
        prepared: AtomicUsize,
        /// The plan of each of them.
        plans: Mutex<Vec<LaunchPlan>>,
        /// Final admissions that passed: signaled and resumed.
        resumed: Arc<AtomicUsize>,
        verify_probe: Mutex<Option<GateProbe>>,
        /// Runs with the supervisor's state locked.
        admit_probe: Mutex<Option<GateProbe>>,
        processes: Mutex<Vec<Arc<FakeProcess>>>,
    }

    /// Like the real gate it asks for the observers first and ends the
    /// tracker if it refuses.
    struct FakeGate {
        process: Arc<FakeProcess>,
        step: Step,
        verify_probe: Option<GateProbe>,
        admit_probe: Option<GateProbe>,
        resumed: Arc<AtomicUsize>,
    }

    impl FakeGate {
        fn refuse(&self, stage: &'static str) -> Result<(), &'static str> {
            self.process.terminate();
            Err(stage)
        }
    }

    impl ResumeGate for FakeGate {
        fn verify(&self, observers_active: &dyn Fn() -> bool) -> Result<(), &'static str> {
            if let Some(probe) = &self.verify_probe {
                probe();
            }
            match &self.step {
                Step::GatedVerification(gate) => {
                    let _ = gate.recv();
                }
                // The observer notices the loss on its own thread.
                Step::ExitBeforeResume | Step::OutputEndsBeforeResume => {
                    wait_until("lost observer", || !observers_active());
                }
                _ => {}
            }
            if !observers_active() {
                return self.refuse("observer-failed");
            }
            if matches!(self.step, Step::VerificationRefusal) {
                return self.refuse("test");
            }
            Ok(())
        }

        fn admit(self: Box<Self>) -> Result<(), &'static str> {
            if let Some(probe) = &self.admit_probe {
                probe();
            }
            if matches!(self.step, Step::AdmissionRefusal) {
                return self.refuse("test");
            }
            self.resumed.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }
    }

    impl FakeLauncher {
        fn then(&self, step: Step) {
            lock(&self.script).push_back(step);
        }

        fn process(&self, index: usize) -> Arc<FakeProcess> {
            lock(&self.processes)[index].clone()
        }

        fn launches(&self) -> usize {
            self.launches.load(Ordering::SeqCst)
        }

        fn prepared(&self) -> usize {
            self.prepared.load(Ordering::SeqCst)
        }

        fn resumed(&self) -> usize {
            self.resumed.load(Ordering::SeqCst)
        }

        fn running(&self) -> usize {
            lock(&self.processes).iter().filter(|p| p.running()).count()
        }

        /// A launched process, or the outcome of a failure step.
        fn create(&self, step: Step) -> Result<LaunchedTracker, LaunchError> {
            let behavior = *lock(&self.behavior);
            match step {
                Step::ContainmentFailure { retain } => Err(LaunchError::Containment {
                    stage: "test",
                    retained: retain.then(|| {
                        let behavior = Behavior {
                            ignore_terminate: true,
                            ..behavior
                        };
                        let process = Arc::new(FakeProcess::new(None, None, behavior));
                        lock(&self.processes).push(process.clone());
                        process as Arc<dyn TrackerProcess>
                    }),
                }),
                Step::SpawnFailure => Err(LaunchError::Spawn(ErrorKind::NotFound)),
                step => {
                    if let Step::GatedSpawn(gate) = step {
                        let _ = gate.recv();
                    }
                    let (sender, receiver) = channel();
                    let (error_sender, error_receiver) = channel();
                    let process =
                        Arc::new(FakeProcess::new(Some(sender), Some(error_sender), behavior));
                    lock(&self.processes).push(process.clone());
                    Ok(LaunchedTracker {
                        process,
                        stdout: Box::new(ChannelReader {
                            receiver,
                            pending: Vec::new(),
                            offset: 0,
                        }),
                        stderr: Box::new(io::repeat(b'e').take(100_000).chain(ChannelReader {
                            receiver: error_receiver,
                            pending: Vec::new(),
                            offset: 0,
                        })),
                    })
                }
            }
        }

        fn gated(&self, tracker: LaunchedTracker, step: Step) -> PreparedTracker {
            self.prepared.fetch_add(1, Ordering::SeqCst);
            let process = lock(&self.processes).last().unwrap().clone();
            match step {
                Step::ExitBeforeResume => process.exit(Some(5)),
                Step::OutputEndsBeforeResume => drop(lock(&process.stdout).take()),
                _ => {}
            }
            PreparedTracker {
                tracker,
                gate: Box::new(FakeGate {
                    process,
                    step,
                    verify_probe: lock(&self.verify_probe).take(),
                    admit_probe: lock(&self.admit_probe).take(),
                    resumed: self.resumed.clone(),
                }),
            }
        }

        fn next_step(&self, plan: &LaunchPlan) -> Step {
            lock(&self.plans).push(plan.clone());
            self.launches.fetch_add(1, Ordering::SeqCst);
            lock(&self.script).pop_front().unwrap_or(Step::Spawn)
        }
    }

    impl Launcher for FakeLauncher {
        fn containment(&self) -> Containment {
            Containment::WindowsJobObject
        }

        fn launch(&self, plan: &LaunchPlan) -> Result<LaunchedTracker, LaunchError> {
            self.create(self.next_step(plan))
        }

        fn prepare(&self, plan: &LaunchPlan) -> Result<PreparedTracker, LaunchError> {
            let step = self.next_step(plan);
            if matches!(
                step,
                Step::ContainmentFailure { .. } | Step::SpawnFailure | Step::GatedSpawn(_)
            ) {
                return self
                    .create(step)
                    .map(|tracker| self.gated(tracker, Step::Spawn));
            }
            self.create(Step::Spawn)
                .map(|tracker| self.gated(tracker, step))
        }
    }

    struct ManualClock {
        base: Instant,
        offset_ms: AtomicU64,
    }

    impl ManualClock {
        fn advance(&self, ms: u64) {
            self.offset_ms.fetch_add(ms, Ordering::SeqCst);
        }
    }

    struct Harness {
        runtime: NativeRuntime,
        launcher: Arc<FakeLauncher>,
        clock: Arc<ManualClock>,
    }

    fn test_plan() -> LaunchPlan {
        LaunchPlan {
            executable: PathBuf::from("lvk-tracker-core"),
            args: Vec::new(),
            cwd: PathBuf::from("."),
        }
    }

    const EVERY_ROUTE: RouteSupport = RouteSupport {
        camera: true,
        upper_body_opt_in: true,
    };

    const ROUTES: [NativeRoute; 3] = [
        NativeRoute::Dummy,
        NativeRoute::Camera,
        NativeRoute::CameraUpperBody,
    ];

    fn harness_with(support: RouteSupport, plan_source: PlanSource) -> Harness {
        let launcher = Arc::new(FakeLauncher::default());
        let clock = Arc::new(ManualClock {
            base: Instant::now(),
            offset_ms: AtomicU64::new(0),
        });
        let tick = clock.clone();
        let runtime = NativeRuntime::new(
            launcher.clone(),
            support,
            plan_source,
            Arc::new(move || {
                tick.base + Duration::from_millis(tick.offset_ms.load(Ordering::SeqCst))
            }),
            Timeouts {
                stop_exit: Duration::from_millis(100),
                release_confirm: Duration::from_millis(100),
            },
        );
        Harness {
            runtime,
            launcher,
            clock,
        }
    }

    fn harness() -> Harness {
        harness_with(EVERY_ROUTE, Box::new(|_| Ok(test_plan())))
    }

    fn wait_for(
        runtime: &NativeRuntime,
        what: &str,
        condition: impl Fn(&NativeRuntimeSnapshot) -> bool,
    ) -> NativeRuntimeSnapshot {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let snapshot = runtime.snapshot();
            if condition(&snapshot) {
                return snapshot;
            }
            assert!(
                Instant::now() < deadline,
                "timed out waiting for {what}: {snapshot:?}"
            );
            std::thread::sleep(Duration::from_millis(2));
        }
    }

    fn wait_until(what: &str, condition: impl Fn() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while !condition() {
            assert!(Instant::now() < deadline, "timed out waiting for {what}");
            std::thread::sleep(Duration::from_millis(2));
        }
    }

    fn frame(timestamp_ms: u64) -> String {
        format!(
            r#"{{"schemaVersion":1,"timestampMs":{timestamp_ms},"source":"native","tracking":{{"status":"tracking","confidence":1}},"face":{{"position":{{"x":0.1,"y":0.2,"z":0}},"rotation":{{"pitch":0.01,"yaw":0.02,"roll":0.03}}}},"eyes":{{"leftOpen":0.9,"rightOpen":0.8,"gaze":{{"x":0,"y":0}}}},"mouth":{{"open":0.25,"smile":0.35}}}}"#
        )
    }

    // ---- lifecycle ---------------------------------------------------------

    #[test]
    fn start_receive_stop_and_restart() {
        let h = harness();
        assert_eq!(h.runtime.snapshot().phase, Phase::Idle);

        let started = h.runtime.start();
        assert_eq!(started.phase, Phase::Starting);
        assert_eq!(started.session_id, Some(1));
        assert_eq!(started.frame, None);
        assert_eq!(started.containment, Containment::WindowsJobObject);

        h.launcher.process(0).line(&frame(10));
        let running = wait_for(&h.runtime, "running", |s| s.phase == Phase::Running);
        assert_eq!(running.frames_accepted, 1);
        assert_eq!(running.frame.unwrap().timestamp_ms, 10.0);
        assert_eq!(running.frame_age_ms, Some(0));

        let stopped = h.runtime.stop();
        assert_eq!(stopped.phase, Phase::Stopped);
        assert_eq!(stopped.frame, None);
        assert!(!stopped.cleanup_pending);
        assert_eq!(h.launcher.running(), 0);

        let restarted = h.runtime.start();
        assert_eq!(restarted.phase, Phase::Starting);
        assert_eq!(restarted.session_id, Some(2));
        assert_eq!(restarted.frames_accepted, 0);
        // A new session opens a new timestamp domain.
        h.launcher.process(1).line(&frame(1));
        wait_for(&h.runtime, "second session running", |s| {
            s.frames_accepted == 1
        });
        assert_eq!(h.runtime.stop().phase, Phase::Stopped);
        assert_eq!(h.launcher.launches(), 2);
    }

    #[test]
    fn duplicate_start_is_a_no_op() {
        let h = harness();
        let first = h.runtime.start();
        let second = h.runtime.start();
        assert_eq!(first.session_id, second.session_id);
        assert_eq!(h.launcher.launches(), 1);
        h.runtime.stop();
    }

    #[test]
    fn concurrent_starts_create_one_process() {
        let h = Arc::new(harness());
        let threads: Vec<_> = (0..8)
            .map(|_| {
                let h = h.clone();
                std::thread::spawn(move || h.runtime.start().session_id)
            })
            .collect();
        let ids: Vec<_> = threads.into_iter().map(|t| t.join().unwrap()).collect();
        assert!(ids.iter().all(|id| *id == Some(1)));
        assert_eq!(h.launcher.launches(), 1);
        h.runtime.stop();
    }

    #[test]
    fn concurrent_start_and_stop_never_overlap_sessions() {
        let h = Arc::new(harness());
        let threads: Vec<_> = (0..16)
            .map(|i| {
                let h = h.clone();
                std::thread::spawn(move || {
                    if i % 2 == 0 {
                        h.runtime.start();
                    } else {
                        h.runtime.stop();
                    }
                    assert!(h.launcher.running() <= 1, "overlapping sessions");
                })
            })
            .collect();
        for thread in threads {
            thread.join().unwrap();
        }
        let final_state = h.runtime.stop();
        assert_eq!(h.launcher.running(), 0);
        assert!(matches!(final_state.phase, Phase::Stopped | Phase::Idle));
    }

    #[test]
    fn stop_without_a_session_changes_nothing() {
        let h = harness();
        assert_eq!(h.runtime.stop().phase, Phase::Idle);
        assert_eq!(h.launcher.launches(), 0);
    }

    // ---- application shutdown ----------------------------------------------

    #[test]
    fn shutdown_stops_the_live_session_and_refuses_later_starts() {
        let h = harness();
        h.runtime.start();
        assert_eq!(h.runtime.shutdown(), ShutdownOutcome::Released);
        assert_eq!(h.launcher.running(), 0);
        let after = h.runtime.snapshot();
        assert_eq!(after.phase, Phase::Stopped);
        assert!(after.shutting_down);

        let refused = h.runtime.start();
        assert_eq!(h.launcher.launches(), 1);
        assert_eq!(refused.phase, Phase::Stopped);
        assert_eq!(refused.session_id, Some(1));
        assert!(refused.shutting_down);
        assert_eq!(h.launcher.running(), 0);
    }

    #[test]
    fn shutdown_without_a_session_is_released_and_fenced() {
        let h = harness();
        assert_eq!(h.runtime.shutdown(), ShutdownOutcome::Released);
        assert_eq!(h.runtime.start().phase, Phase::Idle);
        assert_eq!(h.launcher.launches(), 0);
    }

    #[test]
    fn start_racing_shutdown_cannot_bypass_the_fence() {
        let h = Arc::new(harness());
        let (release, gate) = channel();
        h.launcher.then(Step::GatedSpawn(gate));
        // This start is admitted and blocks inside the launcher.
        let admitted = {
            let h = h.clone();
            std::thread::spawn(move || h.runtime.start())
        };
        wait_until("launch in progress", || h.launcher.launches() == 1);
        let shutdown = {
            let h = h.clone();
            std::thread::spawn(move || h.runtime.shutdown())
        };
        wait_for(&h.runtime, "fence", |s| s.shutting_down);
        release.send(()).unwrap();
        let admitted = admitted.join().unwrap();
        // The admitted start completed, and the shutdown ended its process.
        assert_eq!(admitted.session_id, Some(1));
        assert_eq!(shutdown.join().unwrap(), ShutdownOutcome::Released);
        assert_eq!(h.launcher.running(), 0);
        // Nothing launches afterwards.
        h.runtime.start();
        assert_eq!(h.launcher.launches(), 1);
        assert_eq!(h.launcher.running(), 0);
    }

    #[test]
    fn queued_start_cannot_launch_after_shutdown() {
        let h = Arc::new(harness());
        let (release, gate) = channel();
        h.launcher.then(Step::GatedSpawn(gate));
        let first = {
            let h = h.clone();
            std::thread::spawn(move || h.runtime.start())
        };
        wait_until("launch in progress", || h.launcher.launches() == 1);
        let shutdown = {
            let h = h.clone();
            std::thread::spawn(move || h.runtime.shutdown())
        };
        wait_for(&h.runtime, "fence", |s| s.shutting_down);
        // Queued behind the first start (and the shutdown) on the operation
        // lock: whichever order it gets the lock in, it must not launch.
        let queued = {
            let h = h.clone();
            std::thread::spawn(move || h.runtime.start())
        };
        std::thread::sleep(Duration::from_millis(20));
        release.send(()).unwrap();
        first.join().unwrap();
        assert_eq!(shutdown.join().unwrap(), ShutdownOutcome::Released);
        let queued = queued.join().unwrap();
        assert!(queued.shutting_down);
        assert!(!matches!(queued.phase, Phase::Starting | Phase::Running));
        assert_eq!(h.launcher.launches(), 1);
        assert_eq!(h.launcher.running(), 0);
        assert!(!matches!(
            h.runtime.snapshot().phase,
            Phase::Starting | Phase::Running
        ));
    }

    #[test]
    fn snapshots_report_a_pending_operation_until_it_returns() {
        let h = Arc::new(harness());
        assert!(!h.runtime.snapshot().operation_pending);
        let (release, gate) = channel();
        h.launcher.then(Step::GatedSpawn(gate));
        let start = {
            let h = h.clone();
            std::thread::spawn(move || h.runtime.start())
        };
        wait_until("launch in progress", || h.launcher.launches() == 1);
        assert!(h.runtime.snapshot().operation_pending);
        release.send(()).unwrap();
        let started = start.join().unwrap();
        assert!(!started.operation_pending, "its own result is settled");
        assert!(!h.runtime.snapshot().operation_pending);
        h.runtime.stop();
        assert!(!h.runtime.snapshot().operation_pending);
    }

    #[test]
    fn an_accepted_operation_is_pending_while_it_waits_to_execute() {
        let h = Arc::new(harness());
        h.runtime.start();
        // Accepted (registered), then waiting before it runs, as a command
        // does while it waits for a blocking thread.
        let pending = h.runtime.register_operation();
        let (release, gate) = channel::<()>();
        let stop = {
            let h = h.clone();
            std::thread::spawn(move || {
                gate.recv().unwrap();
                h.runtime.stop_registered(&pending)
            })
        };
        let waiting = h.runtime.snapshot();
        assert!(waiting.operation_pending);
        assert_eq!(waiting.phase, Phase::Starting, "nothing has run yet");
        release.send(()).unwrap();
        let stopped = stop.join().unwrap();
        // Its own result does not count itself; afterwards nothing is pending.
        assert_eq!(stopped.phase, Phase::Stopped);
        assert!(!stopped.operation_pending);
        let settled = h.runtime.snapshot();
        assert!(!settled.operation_pending);
        assert_eq!(settled.phase, Phase::Stopped);
    }

    #[test]
    fn operation_results_report_other_pending_operations() {
        let h = harness();
        let other = h.runtime.register_operation();
        let started = h.runtime.start();
        assert_eq!(started.phase, Phase::Starting);
        assert!(started.operation_pending, "another operation is pending");
        let stopped = h.runtime.stop();
        assert_eq!(stopped.phase, Phase::Stopped);
        assert!(stopped.operation_pending);
        drop(other);
        assert!(!h.runtime.snapshot().operation_pending);
        assert!(!h.runtime.stop().operation_pending);
    }

    #[test]
    fn a_snapshot_reads_state_and_pending_operations_together() {
        let containment = Containment::WindowsJobObject;
        let now = Instant::now();
        let bridge = MotionBridge::new();
        let mut inner = Inner::new();
        inner.phase = Phase::Stopping;
        inner.pending_operations = 1;
        // One observation of one locked state: a stop in progress is never
        // reported as settled, and its own result does not count itself.
        let pending = |inner: &mut Inner, own| {
            inner
                .snapshot(now, containment, EVERY_ROUTE, &bridge, own)
                .operation_pending
        };
        assert!(pending(&mut inner, 0));
        assert!(!pending(&mut inner, 1));
        inner.phase = Phase::Stopped;
        inner.pending_operations = 0;
        assert!(!pending(&mut inner, 0));
    }

    #[test]
    fn snapshots_are_coherent_during_concurrent_transitions() {
        let h = Arc::new(harness());
        let done = Arc::new(AtomicBool::new(false));
        let readers: Vec<_> = (0..2)
            .map(|_| {
                let h = h.clone();
                let done = done.clone();
                std::thread::spawn(move || {
                    let mut seen = 0u64;
                    while !done.load(Ordering::SeqCst) {
                        let s = h.runtime.snapshot();
                        if !s.operation_pending {
                            // Stopping exists only inside a stop: a settled
                            // snapshot can never show it.
                            assert_ne!(s.phase, Phase::Stopping, "{s:?}");
                        }
                        seen += 1;
                    }
                    seen
                })
            })
            .collect();
        let workers: Vec<_> = (0..2)
            .map(|_| {
                let h = h.clone();
                std::thread::spawn(move || {
                    for _ in 0..100 {
                        h.runtime.start();
                        h.runtime.stop();
                    }
                })
            })
            .collect();
        for worker in workers {
            worker.join().unwrap();
        }
        done.store(true, Ordering::SeqCst);
        for reader in readers {
            assert!(reader.join().unwrap() > 0);
        }
        let settled = h.runtime.snapshot();
        assert!(!settled.operation_pending);
        assert_eq!(settled.phase, Phase::Stopped);
        assert_eq!(h.launcher.running(), 0);
    }

    #[test]
    fn concurrent_starts_and_shutdown_leave_no_process() {
        let h = Arc::new(harness());
        let threads: Vec<_> = (0..12)
            .map(|i| {
                let h = h.clone();
                std::thread::spawn(move || {
                    if i == 5 {
                        h.runtime.shutdown();
                    } else {
                        h.runtime.start();
                    }
                })
            })
            .collect();
        for thread in threads {
            thread.join().unwrap();
        }
        // A start admitted before the fence was ended by the shutdown, which
        // runs after it; none launched after it.
        assert!(h.launcher.launches() <= 1);
        assert_eq!(h.launcher.running(), 0);
        h.runtime.start();
        assert!(h.launcher.launches() <= 1);
        assert_eq!(h.launcher.running(), 0);
    }

    #[test]
    fn ordinary_stop_keeps_restart_available() {
        let h = harness();
        h.runtime.start();
        let stopped = h.runtime.stop();
        assert_eq!(stopped.phase, Phase::Stopped);
        assert!(!stopped.shutting_down);
        let restarted = h.runtime.start();
        assert_eq!(restarted.phase, Phase::Starting);
        assert_eq!(restarted.session_id, Some(2));
        assert_eq!(h.launcher.launches(), 2);
        h.runtime.stop();
    }

    #[test]
    fn repeated_shutdown_is_idempotent() {
        let h = harness();
        h.runtime.start();
        assert_eq!(h.runtime.shutdown(), ShutdownOutcome::Released);
        let first = h.runtime.snapshot();
        assert_eq!(h.runtime.shutdown(), ShutdownOutcome::Released);
        assert_eq!(h.runtime.shutdown(), ShutdownOutcome::Released);
        let again = h.runtime.snapshot();
        assert_eq!(again.phase, first.phase);
        assert_eq!(again.session_id, first.session_id);
        assert!(again.shutting_down);
        assert_eq!(h.launcher.launches(), 1);
        assert_eq!(
            h.launcher.process(0).terminate_calls.load(Ordering::SeqCst),
            1
        );
    }

    #[test]
    fn unconfirmed_shutdown_is_reported_and_later_confirmed() {
        let h = harness();
        lock(&h.launcher.behavior).ignore_terminate = true;
        h.runtime.start();
        assert_eq!(h.runtime.shutdown(), ShutdownOutcome::Unconfirmed);
        let pending = h.runtime.snapshot();
        assert!(pending.cleanup_pending);
        assert!(pending.shutting_down);
        assert_eq!(
            pending.error,
            Some(RuntimeErrorCode::TerminationUnconfirmed)
        );
        assert_eq!(h.launcher.running(), 1);
        // Still unconfirmed on retry, and nothing new launches.
        assert_eq!(h.runtime.shutdown(), ShutdownOutcome::Unconfirmed);
        h.runtime.start();
        assert_eq!(h.launcher.launches(), 1);

        // The process ends; the retry confirms it.
        h.launcher.process(0).exit(Some(0));
        wait_for(&h.runtime, "confirmed end", |s| !s.cleanup_pending);
        assert_eq!(h.runtime.shutdown(), ShutdownOutcome::Released);
        assert_eq!(h.launcher.running(), 0);
        assert_eq!(h.launcher.launches(), 1);
    }

    // ---- launch failures ---------------------------------------------------

    #[test]
    fn missing_executable_is_reported_without_launching() {
        let h = harness_with(
            EVERY_ROUTE,
            Box::new(|_| Err(RuntimeErrorCode::ExecutableNotFound)),
        );
        let snapshot = h.runtime.start();
        assert_eq!(snapshot.phase, Phase::Error);
        assert_eq!(snapshot.error, Some(RuntimeErrorCode::ExecutableNotFound));
        assert_eq!(h.launcher.launches(), 0);
    }

    #[test]
    fn spawn_failure_is_reported() {
        let h = harness();
        h.launcher.then(Step::SpawnFailure);
        let snapshot = h.runtime.start();
        assert_eq!(snapshot.error, Some(RuntimeErrorCode::SpawnFailed));
        assert_eq!(snapshot.phase, Phase::Error);
        // The next attempt is an ordinary new start.
        assert_eq!(h.runtime.start().phase, Phase::Starting);
        h.runtime.stop();
    }

    #[test]
    fn containment_failure_never_falls_back() {
        let h = harness();
        h.launcher.then(Step::ContainmentFailure { retain: false });
        let snapshot = h.runtime.start();
        assert_eq!(snapshot.phase, Phase::Error);
        assert_eq!(snapshot.error, Some(RuntimeErrorCode::ContainmentFailed));
        assert!(!snapshot.cleanup_pending);
        // Exactly one attempt: no retry with weaker containment.
        assert_eq!(h.launcher.launches(), 1);
        assert_eq!(h.launcher.running(), 0);
    }

    #[test]
    fn unconfirmed_refused_launch_blocks_restart() {
        let h = harness();
        h.launcher.then(Step::ContainmentFailure { retain: true });
        let snapshot = h.runtime.start();
        assert_eq!(snapshot.error, Some(RuntimeErrorCode::ContainmentFailed));
        assert!(snapshot.cleanup_pending);

        let refused = h.runtime.start();
        assert_eq!(
            refused.error,
            Some(RuntimeErrorCode::PreviousSessionUnresolved)
        );
        assert_eq!(h.launcher.launches(), 1);

        h.launcher.process(0).exit(Some(1));
        let started = h.runtime.start();
        assert_eq!(started.phase, Phase::Starting);
        assert!(!started.cleanup_pending);
        assert_eq!(h.launcher.launches(), 2);
        h.runtime.stop();
    }

    // ---- exits -------------------------------------------------------------

    #[test]
    fn exit_before_the_first_frame_is_a_startup_exit() {
        let h = harness();
        h.runtime.start();
        h.launcher.process(0).exit(Some(3221225781));
        let snapshot = wait_for(&h.runtime, "startup exit", |s| s.phase == Phase::Error);
        assert_eq!(snapshot.error, Some(RuntimeErrorCode::StartupExit));
        assert_eq!(snapshot.exit_code, Some(3221225781));
        assert!(!snapshot.cleanup_pending);
        assert_eq!(h.runtime.start().phase, Phase::Starting);
        h.runtime.stop();
    }

    #[test]
    fn exit_after_frames_is_an_unexpected_exit_and_cleans_up() {
        let h = harness();
        h.runtime.start();
        let process = h.launcher.process(0);
        process.line(&frame(1));
        wait_for(&h.runtime, "running", |s| s.phase == Phase::Running);
        process.exit(Some(2));
        // The cleanup counts as a pending operation until it has finished.
        let snapshot = wait_for(&h.runtime, "unexpected exit", |s| {
            s.phase == Phase::Error && !s.operation_pending
        });
        assert_eq!(snapshot.error, Some(RuntimeErrorCode::UnexpectedExit));
        assert_eq!(snapshot.exit_code, Some(2));
        assert_eq!(snapshot.frame, None, "no frame after the session ended");
        // The containment of the ended session was terminated as well.
        assert!(process.terminate_calls.load(Ordering::SeqCst) >= 1);
        assert!(!snapshot.cleanup_pending);
    }

    #[test]
    fn unconfirmed_termination_blocks_restart_until_confirmed() {
        let h = harness();
        *lock(&h.launcher.behavior) = Behavior {
            ignore_terminate: true,
            ..Behavior::default()
        };
        h.runtime.start();
        let stopped = h.runtime.stop();
        assert_eq!(stopped.phase, Phase::Error);
        assert_eq!(
            stopped.error,
            Some(RuntimeErrorCode::TerminationUnconfirmed)
        );
        assert!(stopped.cleanup_pending);

        let refused = h.runtime.start();
        assert_eq!(
            refused.error,
            Some(RuntimeErrorCode::PreviousSessionUnresolved)
        );
        assert!(refused.cleanup_pending);
        assert_eq!(h.launcher.launches(), 1);

        // The tracker finally ends: its exit watcher confirms the release.
        h.launcher.process(0).exit(Some(0));
        let resolved = wait_for(&h.runtime, "resolved", |s| !s.cleanup_pending);
        assert_eq!(
            resolved.phase,
            Phase::Error,
            "the refused start stays reported"
        );
        *lock(&h.launcher.behavior) = Behavior::default();
        assert_eq!(h.runtime.start().phase, Phase::Starting);
        assert_eq!(h.launcher.launches(), 2);
        h.runtime.stop();
    }

    #[test]
    fn a_stop_retry_confirms_a_late_exit() {
        let h = harness();
        *lock(&h.launcher.behavior) = Behavior {
            ignore_terminate: true,
            ..Behavior::default()
        };
        h.runtime.start();
        assert_eq!(
            h.runtime.stop().error,
            Some(RuntimeErrorCode::TerminationUnconfirmed)
        );
        let process = h.launcher.process(0);
        process.ignore_terminate.store(false, Ordering::SeqCst);
        let retried = h.runtime.stop();
        assert_eq!(retried.phase, Phase::Stopped);
        assert!(!retried.cleanup_pending);
    }

    // ---- frames ------------------------------------------------------------

    #[test]
    fn invalid_frames_are_rejected_without_changing_state() {
        let h = harness();
        h.runtime.start();
        let process = h.launcher.process(0);
        let oversized = format!("{{\"pad\":\"{}\"}}", "x".repeat(3000));
        let v2 = frame(5).replace("\"schemaVersion\":1", "\"schemaVersion\":2");
        let dummy = frame(6).replace("\"native\"", "\"dummy\"");
        for line in [
            "not json".to_owned(),
            "{\"timestampMs\":1}".to_owned(),
            oversized,
            v2,
            dummy,
            frame(7)[..50].to_owned(),
        ] {
            process.line(&line);
        }
        process.write(b"\xff\xfe\n");
        // Five parser rejections plus two framer drops (oversized, bad UTF-8).
        let snapshot = wait_for(&h.runtime, "rejections", |s| s.frames_rejected == 7);
        assert_eq!(
            snapshot.phase,
            Phase::Starting,
            "rejected lines are not reception"
        );
        assert_eq!(snapshot.frames_accepted, 0);
        assert_eq!(snapshot.frame, None);

        // Fragmented CRLF input of a valid frame still frames correctly.
        let valid = format!("{}\r\n", frame(8));
        let (head, tail) = valid.split_at(40);
        process.write(head.as_bytes());
        process.write(tail.as_bytes());
        let snapshot = wait_for(&h.runtime, "valid frame", |s| s.phase == Phase::Running);
        assert_eq!(snapshot.frames_accepted, 1);
        h.runtime.stop();
    }

    #[test]
    fn timestamps_must_increase_within_a_session() {
        let h = harness();
        h.runtime.start();
        let process = h.launcher.process(0);
        for ts in [10, 10, 9, 11] {
            process.line(&frame(ts));
        }
        let snapshot = wait_for(&h.runtime, "ordering", |s| {
            s.frames_accepted + s.frames_rejected == 4
        });
        assert_eq!(snapshot.frames_accepted, 2);
        assert_eq!(snapshot.frames_rejected, 2);
        assert_eq!(snapshot.frame.unwrap().timestamp_ms, 11.0);
        h.runtime.stop();
    }

    #[test]
    fn retired_session_output_never_reaches_the_next_session() {
        let h = harness();
        *lock(&h.launcher.behavior) = Behavior {
            keep_stdout_after_exit: true,
            ..Behavior::default()
        };
        h.runtime.start();
        let retired = h.launcher.process(0);
        h.runtime.stop();
        h.runtime.start();
        assert_eq!(h.runtime.snapshot().session_id, Some(2));

        // Late output of session 1 is drained and discarded.
        retired.line(&frame(100));
        retired.line(&frame(101));
        std::thread::sleep(Duration::from_millis(50));
        let snapshot = h.runtime.snapshot();
        assert_eq!(snapshot.frames_accepted, 0);
        assert_eq!(snapshot.frames_rejected, 0);
        assert_eq!(snapshot.frame, None);

        h.launcher.process(1).line(&frame(1));
        let snapshot = wait_for(&h.runtime, "session 2 frame", |s| s.frames_accepted == 1);
        assert_eq!(snapshot.frame.unwrap().timestamp_ms, 1.0);
        h.runtime.stop();
        lock(&retired.stdout).take();
    }

    #[test]
    fn stale_frames_are_not_served() {
        let h = harness();
        h.runtime.start();
        h.launcher.process(0).line(&frame(1));
        wait_for(&h.runtime, "frame", |s| s.frame.is_some());

        h.clock.advance(STALE_FRAME_MS);
        let fresh = h.runtime.snapshot();
        assert!(fresh.frame.is_some(), "inclusive threshold");
        h.clock.advance(1);
        let stale = h.runtime.snapshot();
        assert_eq!(stale.frame, None);
        assert_eq!(stale.frame_age_ms, Some(STALE_FRAME_MS + 1));
        assert_eq!(stale.phase, Phase::Running, "the process is still running");

        h.launcher.process(0).line(&frame(2));
        let recovered = wait_for(&h.runtime, "fresh frame", |s| s.frame.is_some());
        assert_eq!(recovered.frame_age_ms, Some(0));
        h.runtime.stop();
    }

    #[test]
    fn a_missing_first_frame_raises_a_warning() {
        let h = harness();
        h.runtime.start();
        assert!(!h.runtime.snapshot().no_frame_warning);
        let warning_after = NativeRoute::Dummy.no_frame_warning_after();
        assert_eq!(warning_after, Duration::from_secs(5));
        h.clock.advance(warning_after.as_millis() as u64);
        let snapshot = h.runtime.snapshot();
        assert!(snapshot.no_frame_warning);
        assert_eq!(snapshot.phase, Phase::Starting);
        h.launcher.process(0).line(&frame(1));
        let snapshot = wait_for(&h.runtime, "running", |s| s.phase == Phase::Running);
        assert!(!snapshot.no_frame_warning);
        h.runtime.stop();
    }

    #[test]
    fn snapshot_wire_format_is_stable() {
        let h = harness();
        let value = serde_json::to_value(h.runtime.snapshot()).unwrap();
        assert_eq!(
            value,
            serde_json::json!({
                "phase": "idle",
                "route": null,
                "requestedCapture": null,
                "cameraSupported": true,
                "upperBodyEnabled": true,
                "sessionId": null,
                "containment": "windowsJobObject",
                "frame": null,
                "frameAgeMs": null,
                "effectiveUpperBody": null,
                "poseDiagnostics": null,
                "poseRecovery": null,
                "helperSessionDiagnostics": null,
                "framesAccepted": 0,
                "framesRejected": 0,
                "noFrameWarning": false,
                "obsOutput": {
                    "phase": "disabled",
                    "generation": null,
                    "clients": 0,
                    "framesPublished": 0,
                    "acceptFailing": false
                },
                "cleanupPending": false,
                "error": null,
                "exitCode": null,
                "shuttingDown": false,
                "operationPending": false
            })
        );
        assert_eq!(
            serde_json::to_value(RuntimeErrorCode::PreviousSessionUnresolved).unwrap(),
            serde_json::json!("previousSessionUnresolved")
        );
        let started = serde_json::to_value(h.runtime.start_route(NativeRoute::Camera)).unwrap();
        assert_eq!(started["route"], "camera");
        assert_eq!(
            started["requestedCapture"],
            serde_json::json!({ "index": 0, "width": 640, "height": 480, "fps": 60.0 })
        );
        h.runtime.stop();
        for (code, wire) in [
            (RuntimeErrorCode::CameraUnsupported, "cameraUnsupported"),
            (RuntimeErrorCode::PythonNotConfigured, "pythonNotConfigured"),
            (RuntimeErrorCode::PythonInvalid, "pythonInvalid"),
            (RuntimeErrorCode::ModelNotConfigured, "modelNotConfigured"),
            (RuntimeErrorCode::ModelInvalid, "modelInvalid"),
            (RuntimeErrorCode::HelperUnavailable, "helperUnavailable"),
            (RuntimeErrorCode::MediapipeUnverified, "mediapipeUnverified"),
            (RuntimeErrorCode::UpperBodyNotEnabled, "upperBodyNotEnabled"),
            (RuntimeErrorCode::CameraConfigInvalid, "cameraConfigInvalid"),
            (
                RuntimeErrorCode::PoseModelNotConfigured,
                "poseModelNotConfigured",
            ),
            (RuntimeErrorCode::PoseModelInvalid, "poseModelInvalid"),
            (
                RuntimeErrorCode::PoseHelperUnavailable,
                "poseHelperUnavailable",
            ),
            (
                RuntimeErrorCode::ChecksumLibraryUnavailable,
                "checksumLibraryUnavailable",
            ),
            (RuntimeErrorCode::ObsPortInUse, "obsPortInUse"),
            (RuntimeErrorCode::ObsOutputFailed, "obsOutputFailed"),
            (
                RuntimeErrorCode::ObsCleanupUnresolved,
                "obsCleanupUnresolved",
            ),
        ] {
            assert_eq!(serde_json::to_value(code).unwrap(), serde_json::json!(wire));
        }
    }

    /// Every `RuntimeErrorCode`. The names are listed once, for the result and
    /// for a match without a wildcard: a new variant does not compile here
    /// until it is listed, and then it is part of the result.
    fn every_error_code() -> Vec<RuntimeErrorCode> {
        macro_rules! every {
            ($($variant:ident),+ $(,)?) => {{
                let _exhaustive = |code: RuntimeErrorCode| match code {
                    $(RuntimeErrorCode::$variant => (),)+
                };
                vec![$(RuntimeErrorCode::$variant),+]
            }};
        }
        every![
            ExecutableNotFound,
            CameraUnsupported,
            UpperBodyNotEnabled,
            CameraConfigInvalid,
            PythonNotConfigured,
            PythonInvalid,
            ModelNotConfigured,
            ModelInvalid,
            HelperUnavailable,
            MediapipeUnverified,
            PoseModelNotConfigured,
            PoseModelInvalid,
            PoseHelperUnavailable,
            ChecksumLibraryUnavailable,
            ContainmentFailed,
            SpawnFailed,
            StartupExit,
            UnexpectedExit,
            TerminationUnconfirmed,
            PreviousSessionUnresolved,
            ObsPortInUse,
            ObsOutputFailed,
            ObsCleanupUnresolved,
        ]
    }

    /// The error codes that `src/runtime/nativeErrorCodes.test.ts` requires of
    /// the webview: both sides use the same names, in any order.
    #[test]
    fn error_codes_match_the_shared_contract() {
        let fixture: serde_json::Value = serde_json::from_str(include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../fixtures/native-runtime/error-codes.json"
        )))
        .unwrap();
        let mut contract = BTreeSet::new();
        for code in fixture["errorCodes"].as_array().unwrap() {
            let code = code.as_str().unwrap().to_owned();
            assert!(contract.insert(code.clone()), "{code} is listed twice");
        }
        let mut wire = BTreeSet::new();
        for code in every_error_code() {
            let value = serde_json::to_value(code).unwrap();
            let name = value.as_str().unwrap().to_owned();
            let variant = format!("{code:?}");
            let (first, rest) = variant.split_at(1);
            assert_eq!(name, first.to_ascii_lowercase() + rest, "{variant}");
            assert!(wire.insert(name), "{variant} repeats a wire name");
        }
        let missing: Vec<_> = contract.difference(&wire).collect();
        let unexpected: Vec<_> = wire.difference(&contract).collect();
        assert!(
            missing.is_empty() && unexpected.is_empty(),
            "missing from the backend: {missing:?}; not in the contract: {unexpected:?}"
        );
    }

    // ---- upper body --------------------------------------------------------

    /// A started session of the upper-body route.
    fn upper_body_session() -> Harness {
        let h = harness();
        let started = h.runtime.start_route(NativeRoute::CameraUpperBody);
        assert_eq!(started.phase, Phase::Starting);
        assert_eq!(started.route, Some(NativeRoute::CameraUpperBody));
        h
    }

    fn v2_frame(timestamp_ms: u64, upper_body: &str) -> String {
        let v1 = frame(timestamp_ms).replace("\"schemaVersion\":1", "\"schemaVersion\":2");
        let open = v1.strip_suffix('}').unwrap();
        format!("{open},\"upperBody\":{upper_body}}}")
    }

    fn partial_body(id: u64, age_ms: u64) -> String {
        format!(
            r#"{{"state":"partial","observationId":{id},"ageMs":{age_ms},"parts":{{"leftUpperArm":{{"x":0,"y":-1,"z":0}}}}}}"#
        )
    }

    /// Sends frames and returns the snapshot after all of them were handled.
    fn send(h: &Harness, session: usize, lines: &[String]) -> NativeRuntimeSnapshot {
        let handled = |s: &NativeRuntimeSnapshot| s.frames_accepted + s.frames_rejected;
        let before = handled(&h.runtime.snapshot());
        for line in lines {
            h.launcher.process(session).line(line);
        }
        let expected = before + lines.len() as u64;
        wait_for(&h.runtime, "handled frames", |s| handled(s) == expected)
    }

    /// State of the effective body and how long it stays usable.
    fn body_of(snapshot: &NativeRuntimeSnapshot) -> (String, Option<u64>) {
        let body = snapshot.effective_upper_body.expect("a v2 session");
        let value = serde_json::to_value(body.region).unwrap();
        (value["state"].as_str().unwrap().into(), body.remaining_ms)
    }

    fn state(state: &str, remaining_ms: Option<u64>) -> (String, Option<u64>) {
        (state.into(), remaining_ms)
    }

    #[test]
    fn every_route_accepts_only_its_own_version() {
        let v2 = |timestamp_ms| v2_frame(timestamp_ms, &partial_body(timestamp_ms, 0));
        for route in [NativeRoute::Dummy, NativeRoute::Camera] {
            let h = harness();
            h.runtime.start_route(route);
            let snapshot = send(&h, 0, &[frame(1), v2(2)]);
            assert_eq!((snapshot.frames_accepted, snapshot.frames_rejected), (1, 1));
            assert_eq!(snapshot.frame.unwrap().timestamp_ms, 1.0);
            assert_eq!(snapshot.effective_upper_body, None);
            h.runtime.stop();
        }
        // The version is fixed before the first frame, so a Face-only frame
        // neither starts nor continues an upper-body session.
        let h = upper_body_session();
        let first = send(&h, 0, &[frame(1)]);
        assert_eq!(first.phase, Phase::Starting);
        assert_eq!((first.frames_accepted, first.frames_rejected), (0, 1));
        let snapshot = send(&h, 0, &[v2(2), frame(3)]);
        assert_eq!((snapshot.frames_accepted, snapshot.frames_rejected), (1, 2));
        assert_eq!(snapshot.frame.unwrap().timestamp_ms, 2.0);
        assert_eq!(body_of(&snapshot), state("partial", Some(400)));
        h.runtime.stop();
    }

    /// The steps that `src/avatar/character.test.ts` replays through
    /// the webview: both sides use the same snapshots.
    #[test]
    fn shared_v2_session_produces_the_expected_snapshots() {
        let fixture: serde_json::Value = serde_json::from_str(include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../fixtures/motion-frames/native-v2-session.json"
        )))
        .unwrap();
        let h = upper_body_session();
        let steps = fixture["steps"].as_array().unwrap();
        assert!(!steps.is_empty());
        for step in steps {
            h.clock.advance(step["advanceMs"].as_u64().unwrap());
            let frames = step["frames"].as_array().unwrap();
            let lines: Vec<_> = frames.iter().map(ToString::to_string).collect();
            let actual = serde_json::to_value(send(&h, 0, &lines)).unwrap();
            assert!(
                same_json(&actual, &step["snapshot"]),
                "{}: {actual}",
                step["name"]
            );
        }
        h.runtime.stop();
    }

    #[test]
    fn a_body_expires_without_new_input_and_snapshots_do_not_extend_it() {
        let h = upper_body_session();
        let first = send(&h, 0, &[v2_frame(1, &partial_body(1, 100))]);
        assert_eq!(body_of(&first), state("partial", Some(300)));
        for elapsed in 1..=300 {
            h.clock.advance(1);
            let snapshot = h.runtime.snapshot();
            assert_eq!(body_of(&snapshot), state("partial", Some(300 - elapsed)));
        }
        h.clock.advance(1);
        let expired = h.runtime.snapshot();
        assert_eq!(body_of(&expired), state("unobserved", None));
        // The Face has its own, longer freshness.
        assert!(expired.frame.is_some());
        assert_eq!(expired.phase, Phase::Running);
        h.runtime.stop();
    }

    #[test]
    fn repeats_at_the_frame_rate_do_not_extend_a_body() {
        let h = upper_body_session();
        send(&h, 0, &[v2_frame(1, &partial_body(1, 0))]);
        for (index, age_ms) in [33, 66, 66, 66].into_iter().enumerate() {
            h.clock.advance(100);
            let elapsed = 100 * (index as u64 + 1);
            let repeated = send(&h, 0, &[v2_frame(1 + elapsed, &partial_body(1, age_ms))]);
            assert_eq!(body_of(&repeated), state("partial", Some(400 - elapsed)));
        }
        h.clock.advance(1);
        let expired = send(&h, 0, &[v2_frame(900, &partial_body(1, 66))]);
        assert_eq!(body_of(&expired), state("unobserved", None));
        let next = send(&h, 0, &[v2_frame(901, &partial_body(2, 0))]);
        assert_eq!(body_of(&next), state("partial", Some(400)));
        h.runtime.stop();
    }

    #[test]
    fn a_failure_between_two_snapshots_stays_visible() {
        let h = upper_body_session();
        // Only the last of these frames is ever served.
        let snapshot = send(
            &h,
            0,
            &[
                v2_frame(1, &partial_body(1, 0)),
                v2_frame(2, r#"{"state":"failed"}"#),
                v2_frame(3, &partial_body(2, 0)),
                v2_frame(4, r#"{"state":"unavailable"}"#),
                v2_frame(5, &partial_body(3, 0)),
            ],
        );
        assert_eq!(snapshot.frames_accepted, 5);
        assert!(matches!(
            snapshot.frame.unwrap().upper_body(),
            Some(UpperBodyRegion::Partial { .. })
        ));
        assert_eq!(body_of(&snapshot), state("failed", None));
        h.runtime.stop();
    }

    #[test]
    fn an_anomaly_between_two_snapshots_is_not_lost() {
        let h = upper_body_session();
        // Id 2 was seen, so the final frame is out of order for the consumer
        // even though no snapshot ever showed id 2.
        let snapshot = send(
            &h,
            0,
            &[
                v2_frame(1, &partial_body(1, 0)),
                v2_frame(2, &partial_body(2, 0)),
                v2_frame(3, &partial_body(1, 10)),
            ],
        );
        assert_eq!(snapshot.frames_accepted, 3, "the Face of each frame counts");
        assert_eq!(body_of(&snapshot), state("unobserved", None));
        h.runtime.stop();
    }

    #[test]
    fn rejected_frames_change_no_body_state() {
        let h = upper_body_session();
        let accepted = send(&h, 0, &[v2_frame(10, &partial_body(5, 0))]);
        let failed = r#"{"state":"failed"}"#;
        let rejected = send(
            &h,
            0,
            &[
                // Another version, a repeated and an older timestamp, a frame
                // that is not native, and an invalid body.
                frame(11),
                v2_frame(10, failed),
                v2_frame(9, failed),
                v2_frame(12, failed).replace("\"native\"", "\"dummy\""),
                v2_frame(13, r#"{"state":"failed","observationId":6}"#),
                v2_frame(14, &partial_body(6, 401)),
                format!("{}{}", v2_frame(15, failed), " ".repeat(2048)),
            ],
        );
        assert_eq!(rejected.frames_rejected, 7);
        assert_eq!(rejected.frame, accepted.frame);
        assert_eq!(rejected.effective_upper_body, accepted.effective_upper_body);
        assert_eq!(body_of(&rejected), state("partial", Some(400)));
        // The rejected timestamps did not advance the accepted one either.
        let next = send(&h, 0, &[v2_frame(11, &partial_body(5, 10))]);
        assert_eq!(next.frames_accepted, 2);
        assert_eq!(body_of(&next), state("partial", Some(390)));
        h.runtime.stop();
    }

    #[test]
    fn a_body_never_crosses_into_another_session() {
        let h = harness();
        *lock(&h.launcher.behavior) = Behavior {
            keep_stdout_after_exit: true,
            ..Behavior::default()
        };
        let route = NativeRoute::CameraUpperBody;
        h.runtime.start_route(route);
        send(&h, 0, &[v2_frame(1, r#"{"state":"failed"}"#)]);
        assert_eq!(h.runtime.stop().effective_upper_body, None);

        // Stop and restart: high-water mark and failure are the session's own.
        let started = h.runtime.start_route(route);
        assert_eq!(started.effective_upper_body, None);
        let retired = h.launcher.process(0);
        retired.line(&v2_frame(100, &partial_body(90, 0)));
        std::thread::sleep(Duration::from_millis(50));
        assert_eq!(h.runtime.snapshot().effective_upper_body, None);
        let second = send(&h, 1, &[v2_frame(1, &partial_body(1, 0))]);
        assert_eq!(second.session_id, Some(2));
        assert_eq!(body_of(&second), state("partial", Some(400)));

        // An unexpected exit retires the body with the session.
        let process = h.launcher.process(1);
        process.exit(Some(3));
        let ended = wait_for(&h.runtime, "exit", |s| s.phase == Phase::Error);
        assert_eq!(ended.effective_upper_body, None);
        assert_eq!(ended.frame, None);
        process.line(&v2_frame(2, &partial_body(2, 0)));
        std::thread::sleep(Duration::from_millis(50));
        assert_eq!(h.runtime.snapshot().effective_upper_body, None);

        // Neither does it reach a session of a Face-only route.
        let third = h.runtime.start();
        assert_eq!(third.session_id, Some(3));
        assert_eq!(third.effective_upper_body, None);
        h.runtime.stop();
        for index in 0..3 {
            lock(&h.launcher.process(index).stdout).take();
        }
    }

    // ---- Pose reports ------------------------------------------------------

    fn report_line(frames: u64) -> Vec<u8> {
        let line = UNMEASURED.replace("frames=0", &format!("frames={frames}"));
        format!("{line}\n").into_bytes()
    }

    fn reported_frames(snapshot: &NativeRuntimeSnapshot) -> Option<u64> {
        snapshot.pose_diagnostics.map(|d| d.report.counts.frames)
    }

    /// Sends one report and returns the snapshot that shows it.
    fn send_report(h: &Harness, session: usize, frames: u64) -> NativeRuntimeSnapshot {
        h.launcher
            .process(session)
            .error_output(&report_line(frames));
        wait_for(&h.runtime, "a Pose report", |s| {
            reported_frames(s) == Some(frames)
        })
    }

    #[test]
    fn a_pose_report_is_shown_with_its_age_and_replaced_by_the_next() {
        let h = upper_body_session();
        assert_eq!(h.runtime.snapshot().pose_diagnostics, None);
        h.launcher.process(0).error_output(b"\n"); // ends the fake's first output
        let first = send_report(&h, 0, 1);
        assert_eq!(first.pose_diagnostics.unwrap().age_ms, 0);
        h.clock.advance(1500);
        let aged = h.runtime.snapshot();
        assert_eq!(aged.pose_diagnostics.unwrap().age_ms, 1500);
        assert_eq!(
            aged.pose_diagnostics.unwrap().report,
            first.pose_diagnostics.unwrap().report
        );
        assert_eq!(
            send_report(&h, 0, 2).pose_diagnostics.unwrap().age_ms,
            0,
            "the age is that of the latest report"
        );

        // It changes nothing about the session or its frames.
        assert_eq!(first.phase, Phase::Starting);
        assert_eq!((first.frames_accepted, first.frames_rejected), (0, 0));
        let failed = MEASURED.replace("frames=1 ", "frames=3 ");
        h.launcher
            .process(0)
            .error_output(format!("{failed}\n").as_bytes());
        let failed = wait_for(&h.runtime, "the failure", |s| reported_frames(s) == Some(3));
        assert_eq!(failed.phase, Phase::Starting);
        assert_eq!(failed.error, None);
        let running = send(&h, 0, &[v2_frame(1, &partial_body(1, 0))]);
        assert_eq!(running.phase, Phase::Running);
        assert_eq!(body_of(&running), state("partial", Some(400)));
        assert_eq!(reported_frames(&running), Some(3));
        h.runtime.stop();
    }

    #[test]
    fn other_stderr_output_is_discarded_and_never_blocks_a_report() {
        let h = upper_body_session();
        let process = h.launcher.process(0);
        process.error_output(b"\n");
        send_report(&h, 0, 1);
        let private = "/home/private/secret-model.task";
        let mut noise = Vec::new();
        for line in [
            format!("[camera] {private}"),
            format!("[pose-diag] v=1 lane={private}"),
            UNMEASURED.replace("v=1", "v=2"),
            UNMEASURED.replace("frames=0", "frames=1000000000"),
            UNMEASURED[..200].to_owned(),
            format!("{UNMEASURED} {private}"),
            format!("{}{UNMEASURED}", "x".repeat(2 * MAX_LINE_BYTES)),
        ] {
            noise.extend_from_slice(line.as_bytes());
            noise.push(b'\n');
        }
        noise.extend_from_slice(b"\xff\xfe\n");
        process.error_output(&noise);
        // Longer than any buffer, and never ended by a newline until later.
        process.error_output(&vec![b'z'; 300_000]);
        process.error_output(b"\n");
        // A report split over chunks at every byte is one report.
        for byte in report_line(2) {
            process.error_output(&[byte]);
        }
        let snapshot = wait_for(&h.runtime, "the split report", |s| {
            reported_frames(s) == Some(2)
        });
        assert_eq!((snapshot.frames_accepted, snapshot.frames_rejected), (0, 0));
        let wire = serde_json::to_string(&snapshot).unwrap();
        assert!(!wire.contains("private"), "{wire}");
        // Nothing invalid replaces a report.
        process.error_output(&noise);
        send(&h, 0, &[v2_frame(1, &partial_body(1, 0))]);
        std::thread::sleep(Duration::from_millis(50));
        assert_eq!(reported_frames(&h.runtime.snapshot()), Some(2));
        // An unterminated report is not one.
        process.error_output(UNMEASURED.as_bytes());
        std::thread::sleep(Duration::from_millis(50));
        assert_eq!(reported_frames(&h.runtime.snapshot()), Some(2));
        h.runtime.stop();
    }

    #[test]
    fn a_pose_report_never_crosses_into_another_session() {
        let h = harness();
        *lock(&h.launcher.behavior) = Behavior {
            keep_stdout_after_exit: true,
            ..Behavior::default()
        };
        let route = NativeRoute::CameraUpperBody;
        h.runtime.start_route(route);
        let retired = h.launcher.process(0);
        retired.error_output(b"\n");
        send_report(&h, 0, 1);
        assert_eq!(h.runtime.stop().pose_diagnostics, None);
        retired.error_output(&report_line(8));
        std::thread::sleep(Duration::from_millis(50));
        assert_eq!(h.runtime.snapshot().pose_diagnostics, None);

        // Nothing of the first session reaches the second one.
        assert_eq!(h.runtime.start_route(route).pose_diagnostics, None);
        retired.error_output(&report_line(9));
        std::thread::sleep(Duration::from_millis(50));
        assert_eq!(h.runtime.snapshot().pose_diagnostics, None);
        let process = h.launcher.process(1);
        process.error_output(b"\n");
        assert_eq!(send_report(&h, 1, 2).session_id, Some(2));
        retired.error_output(&report_line(9));
        std::thread::sleep(Duration::from_millis(50));
        assert_eq!(reported_frames(&h.runtime.snapshot()), Some(2));

        // An unexpected exit retires the report with the session.
        process.exit(Some(3));
        let ended = wait_for(&h.runtime, "exit", |s| s.phase == Phase::Error);
        assert_eq!(ended.pose_diagnostics, None);
        process.error_output(&report_line(9));
        std::thread::sleep(Duration::from_millis(50));
        assert_eq!(h.runtime.snapshot().pose_diagnostics, None);
        for index in 0..2 {
            lock(&h.launcher.process(index).stdout).take();
            lock(&h.launcher.process(index).stderr).take();
        }
    }

    #[test]
    fn face_only_routes_read_no_pose_report() {
        for route in [NativeRoute::Dummy, NativeRoute::Camera] {
            let h = harness();
            h.runtime.start_route(route);
            let process = h.launcher.process(0);
            process.error_output(b"\n");
            process.error_output(&report_line(1));
            let snapshot = send(&h, 0, &[frame(1)]);
            assert_eq!(snapshot.frames_accepted, 1);
            std::thread::sleep(Duration::from_millis(50));
            assert_eq!(h.runtime.snapshot().pose_diagnostics, None);
            h.runtime.stop();
        }
    }

    // ---- the Pose recovery -------------------------------------------------

    /// Writes the named lines of the fixture. Lines are read in order, so the
    /// snapshot of a Pose report that is sent afterwards shows their effect.
    fn write_recovery(h: &Harness, session: usize, names: &[&str]) {
        for name in names {
            let line = format!("{}\n", recovery_line(name));
            h.launcher.process(session).error_output(line.as_bytes());
        }
    }

    fn recovery_state(snapshot: &NativeRuntimeSnapshot) -> Option<PoseRecoveryState> {
        snapshot.pose_recovery.map(|recovery| recovery.state)
    }

    #[test]
    fn the_latest_recovery_record_is_shown_and_changes_nothing_else() {
        let h = upper_body_session();
        h.launcher.process(0).error_output(b"\n"); // ends the fake's first output

        // No record is no recovery, whatever the Pose report says.
        assert_eq!(send_report(&h, 0, 1).pose_recovery, None);
        for (frames, name, state) in [
            (2, "backoff", PoseRecoveryState::Backoff),
            (3, "starting", PoseRecoveryState::Starting),
            (4, "reset", PoseRecoveryState::Idle),
            (5, "recovered", PoseRecoveryState::Recovered),
        ] {
            write_recovery(&h, 0, &[name]);
            let snapshot = send_report(&h, 0, frames);
            assert_eq!(recovery_state(&snapshot), Some(state));
            assert_eq!(snapshot.phase, Phase::Starting);
            assert_eq!(snapshot.error, None);
            assert_eq!((snapshot.frames_accepted, snapshot.frames_rejected), (0, 0));
            // The Face and the Pose helper sessions have records of their own.
            let helper = snapshot.helper_session_diagnostics.unwrap();
            assert_eq!(helper.records, []);
        }
        // Counts are cumulative: a lower one is older, and not taken.
        write_recovery(&h, 0, &["reset", "backoff", "initial"]);
        let kept = send_report(&h, 0, 6);
        assert_eq!(recovery_state(&kept), Some(PoseRecoveryState::Recovered));
        assert_eq!(kept.pose_recovery.unwrap().timeouts, 4);
        // A record does not age, and a frame neither needs nor clears it.
        h.clock.advance(60_000);
        let running = send(&h, 0, &[v2_frame(1, &partial_body(1, 0))]);
        assert_eq!(running.phase, Phase::Running);
        assert_eq!(body_of(&running), state("partial", Some(400)));
        assert_eq!(running.pose_recovery, kept.pose_recovery);
        h.runtime.stop();
    }

    #[test]
    fn a_final_recovery_record_stays_until_the_session_ends() {
        for (name, state) in [
            ("exhausted", PoseRecoveryState::Exhausted),
            (
                "unrecoverable, later failure",
                PoseRecoveryState::Unrecoverable,
            ),
        ] {
            let h = upper_body_session();
            h.launcher.process(0).error_output(b"\n");
            write_recovery(&h, 0, &["backoff", name, "recovered"]);
            let ended = send_report(&h, 0, 1);
            assert_eq!(recovery_state(&ended), Some(state));
            // The Pose half has failed, not the session.
            assert_eq!((ended.phase, ended.error), (Phase::Starting, None));
            let running = send(&h, 0, &[v2_frame(1, &partial_body(1, 0))]);
            assert_eq!(running.phase, Phase::Running);
            assert_eq!(recovery_state(&running), Some(state));
            assert_eq!(h.runtime.stop().pose_recovery, None);
        }
    }

    #[test]
    fn nothing_but_a_valid_recovery_record_is_taken() {
        let h = upper_body_session();
        let process = h.launcher.process(0);
        process.error_output(b"\n");
        let private = "/home/private/secret-model.task";
        let line = recovery_line("recovered");
        let mut noise = Vec::new();
        for line in [
            format!("[pose-recovery] v=1 state={private}"),
            format!("{line} {private}"),
            format!("{}{line}", "x".repeat(2 * MAX_LINE_BYTES)),
            line.replace("v=1", "v=2"),
            line.replace("attempt=2", "attempt=4"),
            line.replace("timeouts=4", "timeouts=4 timeouts=4"),
            IMPOSSIBLE.into(),
            line[..40].to_owned(),
        ] {
            noise.extend_from_slice(line.as_bytes());
            noise.push(b'\n');
        }
        process.error_output(&noise);
        assert_eq!(send_report(&h, 0, 1).pose_recovery, None);
        // Split at every byte it is one record, and nothing invalid replaces it.
        for byte in format!("{line}\n").into_bytes() {
            process.error_output(&[byte]);
        }
        process.error_output(&noise);
        let taken = send_report(&h, 0, 2);
        assert_eq!(recovery_state(&taken), Some(PoseRecoveryState::Recovered));
        let wire = serde_json::to_string(&taken).unwrap();
        assert!(
            !wire.contains("private") && !wire.contains("pose-recovery"),
            "{wire}"
        );
        // One that the end of the stream cuts short is none.
        let last = recovery_line("exhausted")
            .replace("timeouts=4 launched=3", "timeouts=7 launched=6")
            .replace("resets=0", "resets=1");
        assert!(parse_pose_recovery(&last).is_some());
        process.error_output(last.as_bytes());
        lock(&process.stderr).take();
        send(&h, 0, &[v2_frame(1, &partial_body(1, 0))]);
        std::thread::sleep(Duration::from_millis(50));
        assert_eq!(h.runtime.snapshot().pose_recovery, taken.pose_recovery);
        h.runtime.stop();
    }

    #[test]
    fn a_recovery_record_never_crosses_into_another_session() {
        let h = harness();
        *lock(&h.launcher.behavior) = Behavior {
            keep_stdout_after_exit: true,
            ..Behavior::default()
        };
        let route = NativeRoute::CameraUpperBody;
        let settle = || std::thread::sleep(Duration::from_millis(50));
        h.runtime.start_route(route);
        h.launcher.process(0).error_output(b"\n");
        write_recovery(&h, 0, &["exhausted"]);
        assert!(send_report(&h, 0, 1).pose_recovery.is_some());
        assert_eq!(h.runtime.stop().pose_recovery, None);
        write_recovery(&h, 0, &["exhausted"]);
        settle();
        assert_eq!(h.runtime.snapshot().pose_recovery, None);

        // The next session begins without one, and takes only its own, however
        // much the first one had counted.
        assert_eq!(h.runtime.start_route(route).pose_recovery, None);
        write_recovery(&h, 0, &["exhausted"]);
        settle();
        assert_eq!(h.runtime.snapshot().pose_recovery, None);
        h.launcher.process(1).error_output(b"\n");
        write_recovery(&h, 1, &["backoff"]);
        let own = send_report(&h, 1, 2);
        assert_eq!(own.session_id, Some(2));
        assert_eq!(recovery_state(&own), Some(PoseRecoveryState::Backoff));
        write_recovery(&h, 0, &["recovered"]);
        settle();
        assert_eq!(h.runtime.snapshot().pose_recovery, own.pose_recovery);

        // An unexpected exit ends it with the session.
        h.launcher.process(1).exit(Some(3));
        let ended = wait_for(&h.runtime, "exit", |s| s.phase == Phase::Error);
        assert_eq!(ended.pose_recovery, None);
        write_recovery(&h, 1, &["recovered"]);
        settle();
        assert_eq!(h.runtime.snapshot().pose_recovery, None);
        for index in 0..2 {
            lock(&h.launcher.process(index).stdout).take();
            lock(&h.launcher.process(index).stderr).take();
        }
    }

    #[test]
    fn face_helper_records_and_the_pose_recovery_stay_apart() {
        // A route without a Pose half takes no recovery record.
        for route in [NativeRoute::Dummy, NativeRoute::Camera] {
            let h = harness();
            h.runtime.start_route(route);
            h.launcher.process(0).error_output(b"\n");
            write_recovery(&h, 0, &["recovered"]);
            send(&h, 0, &[frame(1)]);
            std::thread::sleep(Duration::from_millis(50));
            assert_eq!(h.runtime.snapshot().pose_recovery, None);
            h.runtime.stop();
        }
        // A helper record says nothing about the Pose recovery, nor the other
        // way round, although both speak of a recovery.
        let h = upper_body_session();
        let process = h.launcher.process(0);
        process.error_output(b"\n[helper-session] recovery succeeded\n");
        let helper_only = send_report(&h, 0, 1);
        assert_eq!(helper_only.pose_recovery, None);
        let records = |snapshot: &NativeRuntimeSnapshot| {
            let helper = snapshot.helper_session_diagnostics.clone().unwrap();
            helper.records.len()
        };
        assert_eq!(records(&helper_only), 1);
        write_recovery(&h, 0, &["exhausted"]);
        let both = send_report(&h, 0, 2);
        assert_eq!(recovery_state(&both), Some(PoseRecoveryState::Exhausted));
        assert_eq!(records(&both), 1);
        h.runtime.stop();
    }

    // ---- routes ------------------------------------------------------------

    /// The production plan source over a synthetic repository.
    fn camera_harness(
        fixture: &Fixture,
        env: impl Fn(&str) -> Option<std::ffi::OsString> + Send + Sync + 'static,
        has_verified_mediapipe: fn(&std::path::Path) -> bool,
    ) -> Harness {
        let tracker = fixture.tracker();
        harness_with(
            EVERY_ROUTE,
            Box::new(move |launch| {
                LaunchPlan::for_route(launch, &tracker, &env, &has_verified_mediapipe)
            }),
        )
    }

    #[test]
    fn the_route_of_a_session_is_reported_until_the_next_one() {
        let h = harness();
        assert_eq!(h.runtime.snapshot().route, None);

        let started = h.runtime.start_route(NativeRoute::Camera);
        assert_eq!(started.route, Some(NativeRoute::Camera));
        assert_eq!(started.phase, Phase::Starting);
        h.launcher.process(0).line(&frame(1));
        let running = wait_for(&h.runtime, "running", |s| s.phase == Phase::Running);
        assert_eq!(running.route, Some(NativeRoute::Camera));

        // A start of the other route while one is live changes nothing.
        let refused = h.runtime.start_route(NativeRoute::Dummy);
        assert_eq!(refused.route, Some(NativeRoute::Camera));
        assert_eq!(refused.session_id, Some(1));
        assert_eq!(h.launcher.launches(), 1);

        assert_eq!(h.runtime.stop().route, Some(NativeRoute::Camera));
        let upper_body = NativeRoute::CameraUpperBody;
        assert_eq!(h.runtime.start_route(upper_body).route, Some(upper_body));
        assert_eq!(
            h.runtime.start_route(NativeRoute::Camera).route,
            Some(upper_body)
        );
        assert_eq!(h.runtime.stop().route, Some(upper_body));
        assert_eq!(h.runtime.start().route, Some(NativeRoute::Dummy));
        h.launcher.process(2).exit(Some(1));
        let ended = wait_for(&h.runtime, "exit", |s| s.phase == Phase::Error);
        assert_eq!(ended.route, Some(NativeRoute::Dummy));
    }

    #[test]
    fn concurrent_starts_of_all_routes_create_one_session_of_one_route() {
        let h = Arc::new(harness());
        let threads: Vec<_> = (0..9)
            .map(|i| {
                let h = h.clone();
                std::thread::spawn(move || h.runtime.start_route(ROUTES[i % ROUTES.len()]))
            })
            .collect();
        let results: Vec<_> = threads.into_iter().map(|t| t.join().unwrap()).collect();
        let route = h.runtime.snapshot().route;
        assert!(route.is_some());
        assert!(results
            .iter()
            .all(|s| s.route == route && s.session_id == Some(1)));
        assert_eq!(h.launcher.launches(), 1);
        h.runtime.stop();
    }

    #[test]
    fn an_unresolved_camera_session_keeps_its_route_and_blocks_every_route() {
        for camera in [NativeRoute::Camera, NativeRoute::CameraUpperBody] {
            let h = harness();
            lock(&h.launcher.behavior).ignore_terminate = true;
            h.runtime.start_route(camera);
            let stopped = h.runtime.stop();
            assert!(stopped.cleanup_pending);
            assert_eq!(stopped.route, Some(camera));
            for route in ROUTES {
                let refused = h.runtime.start_route(route);
                assert_eq!(
                    refused.error,
                    Some(RuntimeErrorCode::PreviousSessionUnresolved)
                );
                // The camera session may still run: it is not relabelled.
                assert_eq!(refused.route, Some(camera));
            }
            assert_eq!(h.launcher.launches(), 1);

            lock(&h.launcher.behavior).ignore_terminate = false;
            h.launcher.process(0).exit(Some(0));
            wait_for(&h.runtime, "confirmed end", |s| !s.cleanup_pending);
            assert_eq!(h.runtime.start().route, Some(NativeRoute::Dummy));
            h.runtime.stop();
        }
    }

    #[test]
    fn a_start_refused_by_shutdown_keeps_the_route() {
        let h = harness();
        h.runtime.start_route(NativeRoute::Camera);
        assert_eq!(h.runtime.shutdown(), ShutdownOutcome::Released);
        let refused = h.runtime.start();
        assert!(refused.shutting_down);
        assert_eq!(refused.route, Some(NativeRoute::Camera));
        assert_eq!(h.launcher.launches(), 1);
    }

    #[test]
    fn an_unavailable_route_is_refused_without_a_fallback() {
        let unsupported = RouteSupport {
            camera: false,
            upper_body_opt_in: true,
        };
        let not_opted_in = RouteSupport {
            camera: true,
            upper_body_opt_in: false,
        };
        for (support, route, error) in [
            (
                unsupported,
                NativeRoute::Camera,
                RuntimeErrorCode::CameraUnsupported,
            ),
            (
                unsupported,
                NativeRoute::CameraUpperBody,
                RuntimeErrorCode::CameraUnsupported,
            ),
            (
                not_opted_in,
                NativeRoute::CameraUpperBody,
                RuntimeErrorCode::UpperBodyNotEnabled,
            ),
        ] {
            let h = harness_with(
                support,
                Box::new(|launch| {
                    assert_eq!(launch, RouteLaunch::Dummy, "configuration was read");
                    Ok(test_plan())
                }),
            );
            let idle = h.runtime.snapshot();
            assert_eq!(idle.camera_supported, support.camera);
            assert!(!idle.upper_body_enabled);
            let refused = h.runtime.start_route(route);
            assert_eq!(refused.phase, Phase::Error);
            assert_eq!(refused.error, Some(error));
            assert_eq!(refused.route, Some(route));
            assert_eq!(h.launcher.launches(), 0);
            // The dummy route is unaffected, and starts only when asked to.
            assert_eq!(h.runtime.start().phase, Phase::Starting);
            h.runtime.stop();
        }
    }

    #[test]
    fn the_opt_in_starts_nothing_by_itself() {
        let h = harness();
        let snapshot = h.runtime.snapshot();
        assert!(snapshot.upper_body_enabled);
        assert_eq!((snapshot.phase, snapshot.route), (Phase::Idle, None));
        assert_eq!(h.launcher.launches(), 0);
        // Nor does it change what another route starts.
        assert_eq!(
            h.runtime.start_route(NativeRoute::Camera).route,
            Some(NativeRoute::Camera)
        );
        assert_eq!(h.launcher.prepared(), 0);
        h.runtime.stop();
    }

    #[test]
    fn invalid_pose_configuration_refuses_the_start_without_launching() {
        use crate::native_runtime::camera::POSE_MODEL_ENV;
        type Break = fn(&Fixture) -> Option<std::ffi::OsString>;
        let cases: [(Break, RuntimeErrorCode); 4] = [
            (|_| None, RuntimeErrorCode::PoseModelNotConfigured),
            (
                |f| Some(f.pose_model.with_extension("gone").into()),
                RuntimeErrorCode::PoseModelInvalid,
            ),
            (
                |f| {
                    let _ = std::fs::remove_file(f.pose_helper_script());
                    Some(f.pose_model.clone().into())
                },
                RuntimeErrorCode::PoseHelperUnavailable,
            ),
            (
                |f| {
                    let _ = std::fs::remove_file(f.checksum_library());
                    Some(f.pose_model.clone().into())
                },
                RuntimeErrorCode::ChecksumLibraryUnavailable,
            ),
        ];
        for (index, (pose_model, expected)) in cases.into_iter().enumerate() {
            let fixture = Arc::new(Fixture::new(&format!("pose start {index}")));
            let h = {
                let files = fixture.clone();
                camera_harness(
                    &fixture,
                    move |name| match name {
                        POSE_MODEL_ENV => pose_model(&files),
                        name => files.env()(name),
                    },
                    Fixture::verified,
                )
            };
            let refused = h.runtime.start_route(NativeRoute::CameraUpperBody);
            assert_eq!(refused.phase, Phase::Error);
            assert_eq!(refused.error, Some(expected));
            assert_eq!(refused.route, Some(NativeRoute::CameraUpperBody));
            assert_eq!(refused.session_id, None);
            assert_eq!(h.launcher.launches(), 0, "{expected:?}");
            let text = format!("{refused:?}{}", serde_json::to_string(&refused).unwrap());
            for private in ["private files", "repo root", "landmarker", "lvk"] {
                assert!(!text.contains(private), "{private} in {text}");
            }
            // The same configuration still starts the Face-only route.
            assert_eq!(
                h.runtime.start_route(NativeRoute::Camera).phase,
                Phase::Starting
            );
            h.runtime.stop();
        }
    }

    #[test]
    fn invalid_camera_configuration_refuses_the_start_without_launching() {
        use crate::native_runtime::camera::{MODEL_ENV, PYTHON_ENV};
        use std::ffi::OsString;
        type Break = fn(&Fixture, &str) -> Option<OsString>;
        let cases: [(Break, RuntimeErrorCode); 6] = [
            (|_, _| None, RuntimeErrorCode::PythonNotConfigured),
            (
                |f, name| (name == PYTHON_ENV).then(|| f.python.with_extension("gone").into()),
                RuntimeErrorCode::PythonInvalid,
            ),
            (
                |f, name| (name == PYTHON_ENV).then(|| f.python.clone().into()),
                RuntimeErrorCode::ModelNotConfigured,
            ),
            (
                |f, name| {
                    Some(match name {
                        MODEL_ENV => f.model.with_extension("gone").into(),
                        _ => f.python.clone().into(),
                    })
                },
                RuntimeErrorCode::ModelInvalid,
            ),
            (
                |f, name| {
                    let _ = std::fs::remove_file(f.helper_script());
                    f.env()(name)
                },
                RuntimeErrorCode::HelperUnavailable,
            ),
            // The production check, on a Python without any environment.
            (
                |f, name| f.env()(name),
                RuntimeErrorCode::MediapipeUnverified,
            ),
        ];
        for (index, (env, expected)) in cases.into_iter().enumerate() {
            let fixture = Arc::new(Fixture::new(&format!("start {index}")));
            let h = {
                let files = fixture.clone();
                camera_harness(
                    &fixture,
                    move |name| env(&files, name),
                    has_verified_mediapipe,
                )
            };
            let refused = h.runtime.start_route(NativeRoute::Camera);
            assert_eq!(refused.phase, Phase::Error);
            assert_eq!(refused.error, Some(expected));
            assert_eq!(refused.route, Some(NativeRoute::Camera));
            assert_eq!(refused.session_id, None);
            assert!(!refused.cleanup_pending);
            assert_eq!(h.launcher.launches(), 0, "{expected:?}");
            // Nothing the renderer or a log could show contains a path.
            for text in [
                serde_json::to_string(&refused).unwrap(),
                format!("{refused:?}"),
            ] {
                for private in ["private files", "repo root", "python.", "landmarker", "lvk"] {
                    assert!(!text.contains(private), "{private} in {text}");
                }
            }
        }
    }

    #[test]
    fn a_corrected_camera_configuration_starts_without_a_restart() {
        let fixture = Fixture::new("corrected");
        let configured = Arc::new(AtomicBool::new(false));
        let h = {
            let (configured, env) = (configured.clone(), fixture.env());
            camera_harness(
                &fixture,
                move |name| configured.load(Ordering::SeqCst).then(|| env(name))?,
                Fixture::verified,
            )
        };
        assert_eq!(
            h.runtime.start_route(NativeRoute::Camera).error,
            Some(RuntimeErrorCode::PythonNotConfigured)
        );
        configured.store(true, Ordering::SeqCst);
        let started = h.runtime.start_route(NativeRoute::Camera);
        assert_eq!(started.phase, Phase::Starting);
        assert_eq!(started.error, None);
        assert_eq!(h.launcher.launches(), 1);
        h.runtime.stop();
    }

    #[test]
    fn a_failed_camera_start_is_never_replaced_by_another_session() {
        for route in [NativeRoute::Camera, NativeRoute::CameraUpperBody] {
            let h = harness();
            h.runtime.start_route(route);
            // Native Core exits when it refuses to run, or when MediaPipe or
            // the camera cannot start.
            h.launcher.process(0).exit(Some(1));
            let failed = wait_for(&h.runtime, "startup exit", |s| s.phase == Phase::Error);
            assert_eq!(failed.error, Some(RuntimeErrorCode::StartupExit));
            assert_eq!(failed.exit_code, Some(1));
            assert_eq!(failed.route, Some(route));
            assert_eq!(failed.frame, None);
            std::thread::sleep(Duration::from_millis(30));
            assert_eq!(h.launcher.launches(), 1);
            assert_eq!(h.launcher.running(), 0);
        }
    }

    #[test]
    fn a_camera_cold_start_is_not_reported_as_a_problem_too_early() {
        for route in [NativeRoute::Camera, NativeRoute::CameraUpperBody] {
            let h = harness();
            h.runtime.start_route(route);
            h.clock
                .advance(NativeRoute::Dummy.no_frame_warning_after().as_millis() as u64);
            assert!(!h.runtime.snapshot().no_frame_warning);
            h.clock.advance(10_000);
            assert!(h.runtime.snapshot().no_frame_warning);
            h.runtime.stop();
        }
    }

    // ---- admission (prepare, commit, resume) ---------------------------------

    #[test]
    fn an_admitted_tracker_runs_only_after_its_session_is_committed() {
        let h = harness();
        let (seen, at_resume) = channel();
        let (runtime, launcher) = (h.runtime.clone(), h.launcher.clone());
        *lock(&h.launcher.verify_probe) = Some(Box::new(move || {
            // Reads the committed state without waiting for the start, which
            // still holds the operation lock.
            let live = lock(&runtime.shared.state).is_live(1);
            seen.send((
                runtime.snapshot(),
                live,
                launcher.prepared(),
                launcher.resumed(),
            ))
            .unwrap();
        }));
        let started = h.runtime.start_route(NativeRoute::CameraUpperBody);
        assert_eq!(started.phase, Phase::Starting);
        assert_eq!(started.error, None);
        let (snapshot, live, prepared, resumed) = at_resume.try_recv().expect("one resume");
        assert!(live, "the session is live before the tracker runs");
        assert_eq!(snapshot.phase, Phase::Starting);
        assert_eq!(snapshot.route, Some(NativeRoute::CameraUpperBody));
        assert_eq!(snapshot.session_id, Some(1));
        assert!(snapshot.operation_pending);
        // That the observers were active is what the gate itself requires.
        assert_eq!((prepared, resumed), (1, 0));
        assert_eq!(h.launcher.resumed(), 1);

        let running = send(&h, 0, &[v2_frame(1, &partial_body(1, 0))]);
        assert_eq!(running.phase, Phase::Running);
        assert_eq!(h.runtime.stop().phase, Phase::Stopped);
        assert_eq!(h.launcher.running(), 0);
    }

    #[test]
    fn only_the_upper_body_route_is_prepared() {
        for (route, prepared) in [
            (NativeRoute::Dummy, 0),
            (NativeRoute::Camera, 0),
            (NativeRoute::CameraUpperBody, 1),
        ] {
            let h = harness();
            h.runtime.start_route(route);
            assert_eq!(h.launcher.launches(), 1);
            assert_eq!(h.launcher.prepared(), prepared, "{route:?}");
            assert_eq!(h.launcher.resumed(), prepared, "{route:?}");
            h.runtime.stop();
        }
    }

    #[test]
    fn a_refused_resume_ends_the_tracker_and_starts_nothing_else() {
        for step in [
            Step::VerificationRefusal,
            Step::AdmissionRefusal,
            Step::ExitBeforeResume,
            Step::OutputEndsBeforeResume,
        ] {
            let h = harness();
            h.launcher.then(step);
            let refused = h.runtime.start_route(NativeRoute::CameraUpperBody);
            assert_eq!(refused.phase, Phase::Error);
            assert_eq!(refused.error, Some(RuntimeErrorCode::ContainmentFailed));
            assert_eq!(refused.route, Some(NativeRoute::CameraUpperBody));
            assert_eq!(refused.exit_code, None);
            assert!(!refused.cleanup_pending, "the end is confirmed");
            assert_eq!(h.launcher.resumed(), 0);
            assert_eq!(h.launcher.running(), 0);
            // The exit watcher adds nothing to a refusal, and nothing starts
            // in its place.
            std::thread::sleep(Duration::from_millis(30));
            assert_eq!(h.launcher.launches(), 1);
            assert_eq!(h.runtime.snapshot(), refused);

            // The refusal is over: the next start is a new session.
            let again = h.runtime.start_route(NativeRoute::CameraUpperBody);
            assert_eq!(again.session_id, Some(2));
            assert_eq!(again.error, None);
            assert_eq!(h.runtime.stop().phase, Phase::Stopped);
        }
    }

    #[test]
    fn an_unconfirmed_refusal_is_retained_and_blocks_every_route() {
        for step in [
            Step::VerificationRefusal,
            Step::AdmissionRefusal,
            Step::ContainmentFailure { retain: true },
        ] {
            let h = harness();
            lock(&h.launcher.behavior).ignore_terminate = true;
            h.launcher.then(step);
            let refused = h.runtime.start_route(NativeRoute::CameraUpperBody);
            assert_eq!(refused.error, Some(RuntimeErrorCode::ContainmentFailed));
            assert!(refused.cleanup_pending);
            for route in ROUTES {
                let blocked = h.runtime.start_route(route);
                assert_eq!(
                    blocked.error,
                    Some(RuntimeErrorCode::PreviousSessionUnresolved)
                );
                assert_eq!(blocked.route, Some(NativeRoute::CameraUpperBody));
                assert!(blocked.cleanup_pending);
            }
            assert_eq!(h.launcher.launches(), 1);
            assert_eq!(h.runtime.shutdown(), ShutdownOutcome::Unconfirmed);

            h.launcher.process(0).exit(Some(1));
            assert_eq!(h.runtime.shutdown(), ShutdownOutcome::Released);
            assert!(!h.runtime.snapshot().cleanup_pending);
        }
    }

    #[test]
    fn a_failed_preparation_never_becomes_a_direct_launch() {
        for (step, error) in [
            (
                Step::ContainmentFailure { retain: false },
                RuntimeErrorCode::ContainmentFailed,
            ),
            (Step::SpawnFailure, RuntimeErrorCode::SpawnFailed),
        ] {
            let h = harness();
            h.launcher.then(step);
            let refused = h.runtime.start_route(NativeRoute::CameraUpperBody);
            assert_eq!(refused.error, Some(error));
            assert!(!refused.cleanup_pending);
            assert_eq!(h.launcher.launches(), 1);
            assert_eq!(h.launcher.running(), 0);
        }
    }

    #[test]
    fn a_shutdown_during_the_preparation_prevents_the_resume() {
        let h = Arc::new(harness());
        let (release, gate) = channel();
        h.launcher.then(Step::GatedSpawn(gate));
        let start = {
            let h = h.clone();
            std::thread::spawn(move || h.runtime.start_route(NativeRoute::CameraUpperBody))
        };
        wait_until("preparation in progress", || h.launcher.launches() == 1);
        let shutdown = {
            let h = h.clone();
            std::thread::spawn(move || h.runtime.shutdown())
        };
        wait_for(&h.runtime, "fence", |s| s.shutting_down);
        release.send(()).unwrap();
        let started = start.join().unwrap();
        assert_eq!(started.phase, Phase::Stopped);
        assert_eq!(started.error, None);
        assert_eq!(shutdown.join().unwrap(), ShutdownOutcome::Released);
        // Prepared, but it never ran.
        assert_eq!((h.launcher.prepared(), h.launcher.resumed()), (1, 0));
        assert_eq!(h.launcher.running(), 0);
        h.runtime.start_route(NativeRoute::CameraUpperBody);
        assert_eq!(h.launcher.launches(), 1);
    }

    /// Starts the upper-body route and shuts down twice, and starts another
    /// route, after the session is committed and before its final admission.
    /// Returns the result of the start.
    fn start_overtaken_by_shutdown(h: &Arc<Harness>) -> NativeRuntimeSnapshot {
        let (release, gate) = channel();
        h.launcher.then(Step::GatedVerification(gate));
        let start = {
            let h = h.clone();
            std::thread::spawn(move || h.runtime.start_route(NativeRoute::CameraUpperBody))
        };
        wait_until("commitment", || lock(&h.runtime.shared.state).is_live(1));
        let others: Vec<_> = [true, true, false]
            .map(|shutdown| {
                let h = h.clone();
                std::thread::spawn(move || {
                    if shutdown {
                        h.runtime.shutdown();
                    } else {
                        h.runtime.start();
                    }
                })
            })
            .into();
        wait_for(&h.runtime, "fence", |s| s.shutting_down);
        // Nothing can come between the commitment and the final admission: the
        // tracker is still there, suspended.
        assert_eq!((h.launcher.running(), h.launcher.resumed()), (1, 0));
        release.send(()).unwrap();
        let started = start.join().unwrap();
        for other in others {
            other.join().unwrap();
        }
        started
    }

    /// This used to expect that the start completes and that the shutdown then
    /// ends the running tracker. That was the race itself: the fence was
    /// already raised when the tracker was resumed.
    #[test]
    fn a_shutdown_after_the_commitment_prevents_the_final_admission() {
        let h = Arc::new(harness());
        let started = start_overtaken_by_shutdown(&h);
        assert_eq!(h.launcher.resumed(), 0, "the tracker ran after the fence");
        assert_eq!(started.session_id, Some(1));
        assert_eq!(started.phase, Phase::Stopped);
        assert_eq!(started.error, None);
        for _ in 0..2 {
            assert_eq!(h.runtime.shutdown(), ShutdownOutcome::Released);
        }
        assert_eq!(h.launcher.launches(), 1);
        assert_eq!(h.launcher.running(), 0);
        assert_eq!(h.runtime.snapshot().phase, Phase::Stopped);
    }

    #[test]
    fn a_shutdown_during_the_final_admission_comes_after_it() {
        let h = harness();
        let (seen, during) = channel();
        let runtime = h.runtime.clone();
        *lock(&h.launcher.admit_probe) = Some(Box::new(move || {
            // Raising the fence takes this lock.
            let ordered = matches!(
                runtime.shared.state.try_lock(),
                Err(TryLockError::WouldBlock)
            );
            let runtime = runtime.clone();
            let shutdown = std::thread::spawn(move || runtime.shutdown());
            seen.send((ordered, shutdown)).unwrap();
        }));
        let started = h.runtime.start_route(NativeRoute::CameraUpperBody);
        let (ordered, shutdown) = during.try_recv().expect("one final admission");
        assert!(
            ordered,
            "a fence could be raised during the final admission"
        );
        assert_eq!(started.phase, Phase::Starting);
        assert_eq!(h.launcher.resumed(), 1);
        // The session exists, so the shutdown ends it and confirms its end.
        assert_eq!(shutdown.join().unwrap(), ShutdownOutcome::Released);
        assert_eq!(h.launcher.running(), 0);
        let ended = h.runtime.snapshot();
        assert_eq!(ended.phase, Phase::Stopped);
        assert!(!ended.cleanup_pending);
        assert_eq!(h.launcher.launches(), 1);
    }

    #[test]
    fn a_shutdown_racing_the_final_admission_has_only_two_outcomes() {
        for _ in 0..200 {
            let h = Arc::new(harness());
            let ready = Arc::new(Barrier::new(3));
            let fence_seen = Arc::new(AtomicBool::new(false));
            let admitted_after_fence = Arc::new(AtomicBool::new(false));
            let verified = ready.clone();
            *lock(&h.launcher.verify_probe) = Some(Box::new(move || {
                verified.wait();
            }));
            let (seen, late) = (fence_seen.clone(), admitted_after_fence.clone());
            *lock(&h.launcher.admit_probe) = Some(Box::new(move || {
                late.store(seen.load(Ordering::SeqCst), Ordering::SeqCst);
            }));
            let start = {
                let h = h.clone();
                std::thread::spawn(move || h.runtime.start_route(NativeRoute::CameraUpperBody))
            };
            let shutdown = {
                let (h, ready) = (h.clone(), ready.clone());
                std::thread::spawn(move || {
                    ready.wait();
                    h.runtime.shutdown()
                })
            };
            ready.wait();
            while !h.runtime.snapshot().shutting_down {
                std::hint::spin_loop();
            }
            fence_seen.store(true, Ordering::SeqCst);

            let started = start.join().unwrap();
            assert_eq!(shutdown.join().unwrap(), ShutdownOutcome::Released);
            assert!(!admitted_after_fence.load(Ordering::SeqCst));
            match h.launcher.resumed() {
                0 => assert_eq!(started.phase, Phase::Stopped),
                1 => assert_eq!(started.phase, Phase::Starting),
                resumed => panic!("{resumed} admissions"),
            }
            assert_eq!(started.error, None);
            assert_eq!(h.launcher.launches(), 1);
            assert_eq!(h.launcher.running(), 0);
            assert_eq!(h.runtime.snapshot().phase, Phase::Stopped);
        }
    }

    #[test]
    fn an_unconfirmed_end_stays_owned_whichever_came_first() {
        for fence_first in [true, false] {
            let h = Arc::new(harness());
            lock(&h.launcher.behavior).ignore_terminate = true;
            if fence_first {
                let started = start_overtaken_by_shutdown(&h);
                assert_eq!(
                    started.error,
                    Some(RuntimeErrorCode::TerminationUnconfirmed)
                );
            } else {
                h.runtime.start_route(NativeRoute::CameraUpperBody);
            }
            assert_eq!(h.launcher.resumed(), usize::from(!fence_first));
            for _ in 0..2 {
                assert_eq!(h.runtime.shutdown(), ShutdownOutcome::Unconfirmed);
                assert!(h.runtime.start().cleanup_pending);
            }
            assert!(lock(&h.runtime.shared.state).is_unresolved(1));
            assert_eq!(h.launcher.launches(), 1);

            h.launcher.process(0).exit(Some(1));
            assert_eq!(h.runtime.shutdown(), ShutdownOutcome::Released);
            assert!(!h.runtime.snapshot().cleanup_pending);
            assert_eq!(h.launcher.launches(), 1);
        }
    }

    #[cfg(not(windows))]
    #[test]
    fn a_platform_without_admission_refuses_the_route() {
        let runtime = shell_runtime("exec sleep 30".into());
        let refused = runtime.start_route(NativeRoute::CameraUpperBody);
        assert_eq!(refused.phase, Phase::Error);
        assert_eq!(refused.error, Some(RuntimeErrorCode::ContainmentFailed));
        assert!(!refused.cleanup_pending);
        assert_eq!(runtime.shutdown(), ShutdownOutcome::Released);
    }

    #[test]
    fn frames_without_a_tracked_face_are_reception_not_tracking() {
        let h = harness();
        h.runtime.start_route(NativeRoute::Camera);
        let lost = frame(5).replace(
            r#""status":"tracking","confidence":1"#,
            r#""status":"lost","confidence":0"#,
        );
        h.launcher.process(0).line(&lost);
        let snapshot = wait_for(&h.runtime, "lost frame", |s| s.phase == Phase::Running);
        let value = serde_json::to_value(snapshot).unwrap();
        assert_eq!(value["frame"]["tracking"]["status"], "lost");
        assert_eq!(value["framesAccepted"], 1);
        h.runtime.stop();
    }

    // ---- real processes ----------------------------------------------------

    #[cfg(unix)]
    fn shell_runtime(script: String) -> NativeRuntime {
        use std::ffi::OsString;
        let plan = LaunchPlan {
            executable: PathBuf::from("/bin/sh"),
            args: vec![OsString::from("-c"), OsString::from(script)],
            cwd: std::env::temp_dir(),
        };
        NativeRuntime::new(
            os_launcher(),
            EVERY_ROUTE,
            Box::new(move |_| Ok(plan.clone())),
            Arc::new(Instant::now),
            Timeouts::default(),
        )
    }

    #[cfg(unix)]
    #[test]
    fn real_child_process_frames_stop_and_restart() {
        let script = format!(
            "printf '%s\\n' '{}' '{}'; exec sleep 30",
            frame(1),
            frame(2)
        );
        let runtime = shell_runtime(script);
        runtime.start();
        let running = wait_for(&runtime, "two frames", |s| s.frames_accepted == 2);
        assert_eq!(running.phase, Phase::Running);
        assert_eq!(running.containment, Containment::ChildProcess);
        assert_eq!(runtime.stop().phase, Phase::Stopped);
        runtime.start();
        wait_for(&runtime, "restart", |s| {
            s.session_id == Some(2) && s.frames_accepted == 2
        });
        assert_eq!(runtime.stop().phase, Phase::Stopped);
    }

    #[cfg(unix)]
    #[test]
    fn real_child_process_startup_exit_code() {
        // The pause lets the line be read before the exit retires the session.
        let runtime = shell_runtime("echo 'not a frame'; echo noise >&2; sleep 0.3; exit 3".into());
        runtime.start();
        let snapshot = wait_for(&runtime, "exit", |s| s.phase == Phase::Error);
        assert_eq!(snapshot.error, Some(RuntimeErrorCode::StartupExit));
        assert_eq!(snapshot.exit_code, Some(3));
        assert_eq!(snapshot.frames_rejected, 1);
    }

    /// Runs the repository's real Native Core dummy route. Needs a built
    /// `native/tracker-core/build/.../lvk-tracker-core`:
    /// `cargo test -- --ignored real_native_core`.
    #[test]
    #[ignore = "requires a local Native Core build"]
    fn real_native_core_dummy_route() {
        use crate::native_runtime::executable::resolve_from;
        let tracker = resolve_from(std::path::Path::new(env!("CARGO_MANIFEST_DIR")))
            .expect("build native/tracker-core first");
        let plan = LaunchPlan::native_dummy(&tracker);
        let runtime = NativeRuntime::new(
            os_launcher(),
            EVERY_ROUTE,
            Box::new(move |_| Ok(plan.clone())),
            Arc::new(Instant::now),
            Timeouts::default(),
        );
        for session in 1..=2 {
            let started = runtime.start();
            assert_eq!(started.session_id, Some(session));
            #[cfg(windows)]
            assert_eq!(started.containment, Containment::WindowsJobObject);
            let running = wait_for(&runtime, "native frames", |s| s.frames_accepted >= 30);
            assert_eq!(running.phase, Phase::Running);
            assert_eq!(running.frames_rejected, 0);
            let frame = running.frame.expect("fresh frame");
            let value = serde_json::to_value(frame).unwrap();
            assert_eq!(value["schemaVersion"], 1);
            assert_eq!(value["source"], "native");
            let stopped = runtime.stop();
            assert_eq!(stopped.phase, Phase::Stopped);
            assert!(!stopped.cleanup_pending);
        }
        // Application shutdown ends a running tracker with a confirmed end
        // and admits no session afterwards.
        runtime.start();
        wait_for(&runtime, "native frames", |s| s.frames_accepted >= 1);
        assert_eq!(runtime.shutdown(), ShutdownOutcome::Released);
        let refused = runtime.start();
        assert!(refused.shutting_down);
        assert_eq!(refused.session_id, Some(3));
        assert_eq!(refused.phase, Phase::Stopped);
    }

    /// Runs the real Native Core with the camera route's real arguments and
    /// the repository's helper, but with empty files in place of Python and
    /// the model: the helper cannot start, which Native Core requires before
    /// it opens a camera. The start must fail explicitly and nothing else may
    /// take its place. Uses no camera and no MediaPipe.
    #[test]
    #[ignore = "requires a local Native Core build"]
    fn real_native_core_camera_route_fails_without_mediapipe() {
        use crate::native_runtime::executable::resolve_from;
        let tracker = resolve_from(std::path::Path::new(env!("CARGO_MANIFEST_DIR")))
            .expect("build native/tracker-core first");
        let fixture = Fixture::new("real native core");
        let env = fixture.env();
        let runtime = NativeRuntime::new(
            os_launcher(),
            EVERY_ROUTE,
            Box::new(move |launch| {
                LaunchPlan::for_route(launch, &tracker, &env, &Fixture::verified)
            }),
            Arc::new(Instant::now),
            Timeouts::default(),
        );
        let started = runtime.start_route(NativeRoute::Camera);
        assert_eq!(started.session_id, Some(1), "{started:?}");
        let deadline = Instant::now() + Duration::from_secs(30);
        let failed = loop {
            let snapshot = runtime.snapshot();
            if snapshot.phase == Phase::Error || Instant::now() >= deadline {
                break snapshot;
            }
            std::thread::sleep(Duration::from_millis(20));
        };
        assert_eq!(failed.error, Some(RuntimeErrorCode::StartupExit));
        assert_eq!(failed.exit_code, Some(1));
        assert_eq!(failed.route, Some(NativeRoute::Camera));
        assert_eq!(failed.frames_accepted, 0);
        assert_eq!(failed.frame, None);
        assert_eq!(runtime.shutdown(), ShutdownOutcome::Released);
    }
}
