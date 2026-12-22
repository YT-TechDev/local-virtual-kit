//! Native runtime supervisor: at most one Native Core session at a time.
//!
//! - Start, stop and the exit watcher's cleanup are serialized by one
//!   operation lock, so two starts can never create two processes and a
//!   restart can never overlap a stop. Snapshots never wait for it.
//! - Every session has an identity. Its stdout reader may change state only
//!   while that session is the live one; retiring a session (stop or exit)
//!   fences its remaining output, which is drained and discarded so the
//!   tracker never blocks on a full pipe.
//! - Process startup (`starting`) is distinct from MotionFrame reception
//!   (`running`, after the first accepted frame).
//! - A session ends only with confirmation (`TrackerProcess::confirm_released`).
//!   An unconfirmed end is retained and blocks every restart until it is
//!   confirmed later.
//! - The route of the latest admitted start attempt is part of the state, so
//!   the renderer can always tell which route a session, or an unconfirmed
//!   end, belongs to. A route that cannot start fails with its own code; no
//!   other route is ever started instead.
//! - The MotionFrame version of a session is fixed by its route before the
//!   launch; frames of any other version are rejected.
//! - Only the latest accepted projected frame, one upper-body observation
//!   (v2 only) and bounded counters are kept. Raw stdout, stderr, paths and
//!   helper diagnostics never leave this module.

use super::executable::resolve_for_current_exe;
use super::frame::{parse_native_line, MotionFrameVersion, NativeMotionFrame, RejectReason};
use super::framer::LineFramer;
use super::mediapipe_package::has_verified_mediapipe;
use super::process::TrackerProcess;
use super::process::{
    os_launcher, Containment, LaunchError, LaunchPlan, LaunchedTracker, Launcher,
};
use super::route::{NativeRoute, CAMERA_ROUTE_SUPPORTED};
use super::upper_body::{EffectiveUpperBody, UpperBodyFreshness};
use serde::Serialize;
use std::io::{ErrorKind, Read};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::{Duration, Instant};

/// Whole-frame stale threshold, as in Web Preview (`MOTION_PROTOCOL.md`
/// §10.14): an older frame is not served.
pub const STALE_FRAME_MS: u64 = 1800;

const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;
const READ_CHUNK_BYTES: usize = 4096;
const CONFIRM_POLL: Duration = Duration::from_millis(10);
const EXIT_WATCH_SLICE: Duration = Duration::from_millis(500);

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
    Box<dyn Fn(NativeRoute) -> Result<LaunchPlan, RuntimeErrorCode> + Send + Sync>;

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
    /// The camera route is not available on this platform.
    CameraUnsupported,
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
    /// Containment could not be established; the tracker never ran.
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
}

/// Everything the renderer may learn about the native runtime.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeRuntimeSnapshot {
    pub phase: Phase,
    /// The route of the latest admitted start attempt. While a session is
    /// live, or its end is unconfirmed, this is that session's route.
    pub route: Option<NativeRoute>,
    /// Whether this build can start the camera route at all. It says nothing
    /// about a camera, Python or MediaPipe.
    pub camera_supported: bool,
    /// The current, or most recent, session.
    pub session_id: Option<u64>,
    pub containment: Containment,
    /// The latest accepted frame of the live session, unless stale.
    pub frame: Option<NativeMotionFrame>,
    /// Age of the latest accepted frame of the live session.
    pub frame_age_ms: Option<u64>,
    /// What may be shown of the live session's upper body, decided from every
    /// accepted frame and not only from `frame`. `None` without a v2 frame,
    /// so for every route that can be started.
    pub effective_upper_body: Option<EffectiveUpperBody>,
    pub frames_accepted: u64,
    pub frames_rejected: u64,
    pub no_frame_warning: bool,
    /// An ended session's cleanup is unconfirmed; restart is blocked.
    pub cleanup_pending: bool,
    pub error: Option<RuntimeErrorCode>,
    pub exit_code: Option<i64>,
    /// Application shutdown has begun: no session is admitted any more.
    pub shutting_down: bool,
    /// A start, stop or shutdown accepted by the backend has not returned
    /// yet (it may still be waiting to run), so this snapshot may not show
    /// its effect. Observed together with the rest of the snapshot. It says
    /// nothing about requests the backend has not received.
    pub operation_pending: bool,
}

/// Result of [`NativeRuntime::shutdown`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShutdownOutcome {
    /// No Native Core process of this runtime is left: its end is confirmed.
    Released,
    /// A process was asked to end but its end is not confirmed (yet).
    Unconfirmed,
}

struct Session {
    id: u64,
    process: Arc<dyn TrackerProcess>,
    retired: Arc<AtomicBool>,
}

type Retained = (u64, Arc<dyn TrackerProcess>);

struct Inner {
    phase: Phase,
    /// Set only when a start attempt is admitted: a refused start (live or
    /// unresolved session, shutdown) must not relabel the session it found.
    route: Option<NativeRoute>,
    last_session_id: u64,
    shown_session_id: Option<u64>,
    live: Option<Session>,
    unresolved: Option<Retained>,
    started_at: Option<Instant>,
    latest: Option<(NativeMotionFrame, Instant)>,
    last_timestamp_ms: Option<f64>,
    /// Created by the first accepted v2 frame of the live session.
    upper_body: Option<UpperBodyFreshness>,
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
            last_session_id: 0,
            shown_session_id: None,
            live: None,
            unresolved: None,
            started_at: None,
            latest: None,
            last_timestamp_ms: None,
            upper_body: None,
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
        self.frames_accepted = 0;
        self.frames_rejected = 0;
        self.exit_code = None;
        self.started_at = None;
    }

    fn fail(&mut self, error: RuntimeErrorCode) {
        self.phase = Phase::Error;
        self.error = Some(error);
    }

    /// Takes the live session out of service: its output is fenced at once.
    fn retire_live(&mut self) -> Option<Retained> {
        let session = self.live.take()?;
        session.retired.store(true, Ordering::Release);
        self.latest = None;
        self.upper_body = None;
        Some((session.id, session.process))
    }

    fn is_live(&self, id: u64) -> bool {
        self.live.as_ref().is_some_and(|live| live.id == id)
    }

    fn is_unresolved(&self, id: u64) -> bool {
        self.unresolved
            .as_ref()
            .is_some_and(|(pending, _)| *pending == id)
    }

    /// Takes one parsed line of the live session, received at `now`.
    fn commit(&mut self, outcome: Result<NativeMotionFrame, RejectReason>, now: Instant) {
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
            }
            // Rejected input changes nothing but a private counter.
            _ => self.frames_rejected = bump(self.frames_rejected),
        }
    }

    /// `own` is the number of pending operations taking this snapshot as
    /// their own result; only the others count as pending.
    fn snapshot(
        &mut self,
        now: Instant,
        containment: Containment,
        camera_supported: bool,
        own: usize,
    ) -> NativeRuntimeSnapshot {
        let latest = self.latest.filter(|_| self.live.is_some());
        let age = latest.map(|(_, at)| {
            u64::try_from(now.saturating_duration_since(at).as_millis())
                .unwrap_or(MAX_SAFE_INTEGER)
                .min(MAX_SAFE_INTEGER)
        });
        let frame = latest
            .filter(|_| age.is_some_and(|age| age <= STALE_FRAME_MS))
            .map(|(frame, _)| frame);
        NativeRuntimeSnapshot {
            phase: self.phase,
            route: self.route,
            camera_supported,
            session_id: self.shown_session_id,
            containment,
            frame,
            frame_age_ms: age,
            effective_upper_body: self.upper_body.as_mut().map(|body| body.read(now)),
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
            cleanup_pending: self.unresolved.is_some(),
            error: self.error,
            exit_code: self.exit_code,
            shutting_down: self.shutting_down,
            operation_pending: self.pending_operations > own,
        }
    }
}

struct Shared {
    launcher: Arc<dyn Launcher>,
    camera_supported: bool,
    plan_source: PlanSource,
    /// [`NativeRoute::motion_frame_version`], except in tests.
    frame_version: fn(NativeRoute) -> MotionFrameVersion,
    clock: Clock,
    timeouts: Timeouts,
    operations: Mutex<()>,
    state: Mutex<Inner>,
}

/// One start, stop or shutdown registered as pending: from when the backend
/// accepts it, before it may wait for a blocking thread or the operation
/// lock, until it has returned (dropped).
pub struct PendingOperation {
    shared: Arc<Shared>,
}

impl Drop for PendingOperation {
    fn drop(&mut self) {
        let mut state = lock(&self.shared.state);
        state.pending_operations = state.pending_operations.saturating_sub(1);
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
        state.snapshot(now, containment, self.camera_supported, own)
    }

    fn snapshot(&self) -> NativeRuntimeSnapshot {
        self.observe(0)
    }

    /// The result of a start or stop, taken while it is still registered as
    /// pending: only other operations make it report one.
    fn operation_result(&self) -> NativeRuntimeSnapshot {
        self.observe(1)
    }

    /// The launch plan of a route, or the reason it cannot start here.
    fn plan(&self, route: NativeRoute) -> Result<LaunchPlan, RuntimeErrorCode> {
        if route == NativeRoute::Camera && !self.camera_supported {
            return Err(RuntimeErrorCode::CameraUnsupported);
        }
        (self.plan_source)(route)
    }

    /// Terminates a retired process and confirms its end (bounded).
    fn end_process(&self, process: &dyn TrackerProcess) -> bool {
        process.terminate();
        process.wait_exit(self.timeouts.stop_exit).is_some()
            && confirm_within(process, self.timeouts.release_confirm)
    }

    /// Retries the retained unconfirmed end, if any. True when nothing of an
    /// earlier session is left unconfirmed.
    fn resolve_unresolved(&self) -> bool {
        let Some((id, process)) = lock(&self.state).unresolved.clone() else {
            return true;
        };
        if !self.end_process(&*process) {
            return false;
        }
        let mut state = lock(&self.state);
        if state.is_unresolved(id) {
            state.unresolved = None;
        }
        true
    }

    /// Ends a session that is already retired, recording the outcome.
    fn finish_retired(&self, (id, process): Retained, on_released: impl FnOnce(&mut Inner)) {
        let released = self.end_process(&*process);
        let mut state = lock(&self.state);
        if released {
            on_released(&mut state);
        } else {
            state.unresolved = Some((id, process));
        }
    }
}

fn read_stdout(
    shared: Arc<Shared>,
    id: u64,
    version: MotionFrameVersion,
    retired: Arc<AtomicBool>,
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
            let mut state = lock(&shared.state);
            if !retired.load(Ordering::Acquire) && state.is_live(id) {
                state.commit(outcome, now);
            }
        });
        report_dropped(&framer);
    }
    framer.end();
    report_dropped(&framer);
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

fn watch_exit(shared: Weak<Shared>, id: u64, process: Arc<dyn TrackerProcess>) {
    let exit = loop {
        if let Some(exit) = process.wait_exit(EXIT_WATCH_SLICE) {
            break exit;
        }
        if shared.strong_count() == 0 {
            return;
        }
    };
    let Some(shared) = shared.upgrade() else {
        return;
    };
    let _operation = lock(&shared.operations);
    let mut state = lock(&shared.state);
    if state.is_live(id) {
        // Not requested: a stop retires the session before terminating it.
        let received = state.frames_accepted > 0;
        let retained = state.retire_live();
        state.fail(if received {
            RuntimeErrorCode::UnexpectedExit
        } else {
            RuntimeErrorCode::StartupExit
        });
        state.exit_code = exit.code;
        drop(state);
        if let Some(retained) = retained {
            // End anything left in the session's containment.
            shared.finish_retired(retained, |_| {});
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
                state.phase = Phase::Stopped;
                state.error = None;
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
    pub fn new(
        launcher: Arc<dyn Launcher>,
        camera_supported: bool,
        plan_source: PlanSource,
        clock: Clock,
        timeouts: Timeouts,
    ) -> Self {
        Self {
            shared: Arc::new(Shared {
                launcher,
                camera_supported,
                plan_source,
                frame_version: NativeRoute::motion_frame_version,
                clock,
                timeouts,
                operations: Mutex::new(()),
                state: Mutex::new(Inner::new()),
            }),
        }
    }

    /// The native routes of the repository's development build. This process'
    /// environment is read again at every camera start.
    pub fn production() -> Self {
        Self::new(
            os_launcher(),
            CAMERA_ROUTE_SUPPORTED,
            Box::new(|route| {
                let tracker =
                    resolve_for_current_exe().ok_or(RuntimeErrorCode::ExecutableNotFound)?;
                LaunchPlan::for_route(
                    route,
                    &tracker,
                    &|name| std::env::var_os(name),
                    &has_verified_mediapipe,
                )
            }),
            Arc::new(Instant::now),
            Timeouts::default(),
        )
    }

    /// Makes the sessions of a test expect a v2 producer. This is the only
    /// way to v2, and it does not exist outside tests.
    #[cfg(test)]
    fn expecting_v2(mut self) -> Self {
        let shared = Arc::get_mut(&mut self.shared).expect("not started yet");
        shared.frame_version = |_| MotionFrameVersion::V2;
        self
    }

    pub fn snapshot(&self) -> NativeRuntimeSnapshot {
        self.shared.snapshot()
    }

    /// Registers a start, stop or shutdown as pending. Commands call this as
    /// soon as they are accepted, before waiting for a blocking thread, and
    /// pass the registration to the matching `*_registered` operation.
    pub fn register_operation(&self) -> PendingOperation {
        lock(&self.shared.state).pending_operations += 1;
        PendingOperation {
            shared: self.shared.clone(),
        }
    }

    /// [`Self::start_registered`] with its own registration (tests).
    #[cfg(test)]
    pub fn start(&self) -> NativeRuntimeSnapshot {
        self.start_route(NativeRoute::Dummy)
    }

    #[cfg(test)]
    pub fn start_route(&self, route: NativeRoute) -> NativeRuntimeSnapshot {
        let pending = self.register_operation();
        self.start_registered(&pending, route)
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
    /// Admission is decided while holding the operation lock. A shutdown
    /// raises its fence first and then waits for that lock, so a start that
    /// is queued behind it, or arrives later, is refused before it can
    /// launch; a start that was already admitted finishes first and its
    /// process is then ended by the shutdown.
    pub fn start_registered(
        &self,
        pending: &PendingOperation,
        route: NativeRoute,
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
            state.fail(RuntimeErrorCode::PreviousSessionUnresolved);
            drop(state);
            return shared.operation_result();
        }
        let plan = match shared.plan(route) {
            Ok(plan) => plan,
            Err(error) => {
                let mut state = lock(&shared.state);
                state.clear_session_data();
                state.route = Some(route);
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
            state.phase = Phase::Starting;
            state.error = None;
            state.shown_session_id = Some(id);
            state.started_at = Some((shared.clock)());
            id
        };

        match shared.launcher.launch(&plan) {
            Err(LaunchError::Containment { retained, .. }) => {
                let mut state = lock(&shared.state);
                state.fail(RuntimeErrorCode::ContainmentFailed);
                if let Some(process) = retained {
                    state.unresolved = Some((id, process));
                }
            }
            Err(LaunchError::Spawn(_)) => lock(&shared.state).fail(RuntimeErrorCode::SpawnFailed),
            Ok(launched) => self.observe(id, (shared.frame_version)(route), launched),
        }
        shared.operation_result()
    }

    /// Makes a launched tracker the live session and starts its observers.
    fn observe(&self, id: u64, version: MotionFrameVersion, launched: LaunchedTracker) {
        let shared = &self.shared;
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
        let reader = {
            let shared = shared.clone();
            let retired = retired.clone();
            std::thread::Builder::new()
                .name("lvk-native-stdout".into())
                .spawn(move || read_stdout(shared, id, version, retired, stdout))
        };
        let observed = reader.is_ok()
            && std::thread::Builder::new()
                .name("lvk-native-stderr".into())
                .spawn(move || drain(stderr))
                .is_ok()
            && {
                let shared = Arc::downgrade(shared);
                let process = process.clone();
                std::thread::Builder::new()
                    .name("lvk-native-exit".into())
                    .spawn(move || watch_exit(shared, id, process))
                    .is_ok()
            };
        if !observed {
            // A tracker that cannot be observed is ended immediately.
            let retained = {
                let mut state = lock(&shared.state);
                state.fail(RuntimeErrorCode::SpawnFailed);
                state.retire_live()
            };
            if let Some(retained) = retained {
                shared.finish_retired(retained, |_| {});
            }
        }
    }

    /// Stops the live session (or retries an unconfirmed end) and waits,
    /// bounded, for confirmation.
    pub fn stop_registered(&self, pending: &PendingOperation) -> NativeRuntimeSnapshot {
        let shared = &self.shared;
        debug_assert!(Arc::ptr_eq(&pending.shared, shared));
        let _operation = lock(&shared.operations);
        let retired = {
            let mut state = lock(&shared.state);
            let retired = state.retire_live();
            if retired.is_some() {
                state.phase = Phase::Stopping;
            }
            retired
        };
        let stopped = |state: &mut Inner| {
            state.phase = Phase::Stopped;
            state.error = None;
            state.exit_code = None;
        };
        if let Some(retired) = retired {
            shared.finish_retired(retired, stopped);
            let mut state = lock(&shared.state);
            if state.phase == Phase::Stopping {
                state.fail(RuntimeErrorCode::TerminationUnconfirmed);
            }
        } else if lock(&shared.state).unresolved.is_some() {
            let resolved = shared.resolve_unresolved();
            let mut state = lock(&shared.state);
            if resolved {
                stopped(&mut state);
            } else {
                state.fail(RuntimeErrorCode::TerminationUnconfirmed);
            }
        }
        shared.operation_result()
    }

    /// Application shutdown: refuses every later start, then performs the
    /// bounded, confirmed stop and reports whether the end is confirmed.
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
    use super::*;
    use crate::native_runtime::camera::test_files::Fixture;
    use crate::native_runtime::executable::ResolvedTracker;
    use crate::native_runtime::frame::{tests::same_json, UpperBodyRegion};
    use crate::native_runtime::process::ExitInfo;
    use std::collections::VecDeque;
    use std::io;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, AtomicUsize};
    use std::sync::mpsc::{channel, Receiver, Sender};
    use std::sync::Condvar;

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
        exit: Mutex<Option<ExitInfo>>,
        exited: Condvar,
        terminate_calls: AtomicUsize,
    }

    impl FakeProcess {
        fn new(stdout: Option<Sender<Vec<u8>>>, behavior: Behavior) -> Self {
            Self {
                ignore_terminate: AtomicBool::new(behavior.ignore_terminate),
                keep_stdout_after_exit: behavior.keep_stdout_after_exit,
                stdout: Mutex::new(stdout),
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

        fn exit(&self, code: Option<i64>) {
            let mut exit = lock(&self.exit);
            if exit.is_none() {
                *exit = Some(ExitInfo { code });
            }
            self.exited.notify_all();
            drop(exit);
            if !self.keep_stdout_after_exit {
                lock(&self.stdout).take();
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
    }

    #[derive(Default)]
    struct FakeLauncher {
        script: Mutex<VecDeque<Step>>,
        behavior: Mutex<Behavior>,
        launches: AtomicUsize,
        processes: Mutex<Vec<Arc<FakeProcess>>>,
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

        fn running(&self) -> usize {
            lock(&self.processes).iter().filter(|p| p.running()).count()
        }
    }

    impl Launcher for FakeLauncher {
        fn containment(&self) -> Containment {
            Containment::WindowsJobObject
        }

        fn launch(&self, _plan: &LaunchPlan) -> Result<LaunchedTracker, LaunchError> {
            self.launches.fetch_add(1, Ordering::SeqCst);
            let behavior = *lock(&self.behavior);
            let step = lock(&self.script).pop_front().unwrap_or(Step::Spawn);
            let step = match step {
                Step::GatedSpawn(gate) => {
                    let _ = gate.recv();
                    Step::Spawn
                }
                step => step,
            };
            match step {
                Step::Spawn => {
                    let (sender, receiver) = channel();
                    let process = Arc::new(FakeProcess::new(Some(sender), behavior));
                    lock(&self.processes).push(process.clone());
                    Ok(LaunchedTracker {
                        process,
                        stdout: Box::new(ChannelReader {
                            receiver,
                            pending: Vec::new(),
                            offset: 0,
                        }),
                        stderr: Box::new(io::repeat(b'e').take(100_000)),
                    })
                }
                Step::ContainmentFailure { retain } => Err(LaunchError::Containment {
                    stage: "test",
                    retained: retain.then(|| {
                        let behavior = Behavior {
                            ignore_terminate: true,
                            ..behavior
                        };
                        let process = Arc::new(FakeProcess::new(None, behavior));
                        lock(&self.processes).push(process.clone());
                        process as Arc<dyn TrackerProcess>
                    }),
                }),
                Step::SpawnFailure => Err(LaunchError::Spawn(ErrorKind::NotFound)),
                Step::GatedSpawn(_) => unreachable!("released above"),
            }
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

    fn harness_with(camera_supported: bool, plan_source: PlanSource) -> Harness {
        let launcher = Arc::new(FakeLauncher::default());
        let clock = Arc::new(ManualClock {
            base: Instant::now(),
            offset_ms: AtomicU64::new(0),
        });
        let tick = clock.clone();
        let runtime = NativeRuntime::new(
            launcher.clone(),
            camera_supported,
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
        harness_with(true, Box::new(|_| Ok(test_plan())))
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
        let mut inner = Inner::new();
        inner.phase = Phase::Stopping;
        inner.pending_operations = 1;
        // One observation of one locked state: a stop in progress is never
        // reported as settled, and its own result does not count itself.
        assert!(inner.snapshot(now, containment, true, 0).operation_pending);
        assert!(!inner.snapshot(now, containment, true, 1).operation_pending);
        inner.phase = Phase::Stopped;
        inner.pending_operations = 0;
        assert!(!inner.snapshot(now, containment, true, 0).operation_pending);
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
            true,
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
        let snapshot = wait_for(&h.runtime, "unexpected exit", |s| s.phase == Phase::Error);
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
                "cameraSupported": true,
                "sessionId": null,
                "containment": "windowsJobObject",
                "frame": null,
                "frameAgeMs": null,
                "effectiveUpperBody": null,
                "framesAccepted": 0,
                "framesRejected": 0,
                "noFrameWarning": false,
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
        h.runtime.stop();
        for (code, wire) in [
            (RuntimeErrorCode::CameraUnsupported, "cameraUnsupported"),
            (RuntimeErrorCode::PythonNotConfigured, "pythonNotConfigured"),
            (RuntimeErrorCode::PythonInvalid, "pythonInvalid"),
            (RuntimeErrorCode::ModelNotConfigured, "modelNotConfigured"),
            (RuntimeErrorCode::ModelInvalid, "modelInvalid"),
            (RuntimeErrorCode::HelperUnavailable, "helperUnavailable"),
            (RuntimeErrorCode::MediapipeUnverified, "mediapipeUnverified"),
        ] {
            assert_eq!(serde_json::to_value(code).unwrap(), serde_json::json!(wire));
        }
    }

    // ---- upper body (v2 producers exist only in these tests) ----------------

    fn v2_harness() -> Harness {
        let h = harness();
        Harness {
            runtime: h.runtime.expecting_v2(),
            ..h
        }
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
    fn startable_routes_reject_v2_frames_and_have_no_body() {
        for route in [NativeRoute::Dummy, NativeRoute::Camera] {
            let h = harness();
            h.runtime.start_route(route);
            let snapshot = send(&h, 0, &[frame(1), v2_frame(2, &partial_body(1, 0))]);
            assert_eq!((snapshot.frames_accepted, snapshot.frames_rejected), (1, 1));
            assert_eq!(snapshot.frame.unwrap().timestamp_ms, 1.0);
            assert_eq!(snapshot.effective_upper_body, None);
            h.runtime.stop();
        }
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
        let h = v2_harness();
        h.runtime.start();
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
        let h = v2_harness();
        h.runtime.start();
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
        let h = v2_harness();
        h.runtime.start();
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
        let h = v2_harness();
        h.runtime.start();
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
        let h = v2_harness();
        h.runtime.start();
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
        let h = v2_harness();
        h.runtime.start();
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
        let h = v2_harness();
        *lock(&h.launcher.behavior) = Behavior {
            keep_stdout_after_exit: true,
            ..Behavior::default()
        };
        h.runtime.start_route(NativeRoute::Dummy);
        send(&h, 0, &[v2_frame(1, r#"{"state":"failed"}"#)]);
        assert_eq!(h.runtime.stop().effective_upper_body, None);

        // Stop, restart and a change of route: high-water mark and failure
        // are the session's own.
        let started = h.runtime.start_route(NativeRoute::Camera);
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

        let third = h.runtime.start();
        assert_eq!(third.session_id, Some(3));
        assert_eq!(third.effective_upper_body, None);
        h.runtime.stop();
        for index in 0..3 {
            lock(&h.launcher.process(index).stdout).take();
        }
    }

    // ---- routes ------------------------------------------------------------

    /// The production plan source over a synthetic repository.
    fn camera_harness(
        fixture: &Fixture,
        env: impl Fn(&str) -> Option<std::ffi::OsString> + Send + Sync + 'static,
        has_verified_mediapipe: fn(&std::path::Path) -> bool,
    ) -> Harness {
        let tracker = ResolvedTracker {
            executable: fixture.root.join("lvk-tracker-core"),
            repo_root: fixture.root.clone(),
        };
        harness_with(
            true,
            Box::new(move |route| {
                LaunchPlan::for_route(route, &tracker, &env, &has_verified_mediapipe)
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
        assert_eq!(h.runtime.start().route, Some(NativeRoute::Dummy));
        h.launcher.process(1).exit(Some(1));
        let ended = wait_for(&h.runtime, "exit", |s| s.phase == Phase::Error);
        assert_eq!(ended.route, Some(NativeRoute::Dummy));
    }

    #[test]
    fn concurrent_starts_of_both_routes_create_one_session_of_one_route() {
        let h = Arc::new(harness());
        let threads: Vec<_> = (0..8)
            .map(|i| {
                let h = h.clone();
                std::thread::spawn(move || {
                    h.runtime.start_route(if i % 2 == 0 {
                        NativeRoute::Camera
                    } else {
                        NativeRoute::Dummy
                    })
                })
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
    fn an_unresolved_camera_session_keeps_its_route_and_blocks_both_routes() {
        let h = harness();
        lock(&h.launcher.behavior).ignore_terminate = true;
        h.runtime.start_route(NativeRoute::Camera);
        let stopped = h.runtime.stop();
        assert!(stopped.cleanup_pending);
        assert_eq!(stopped.route, Some(NativeRoute::Camera));
        for route in [NativeRoute::Dummy, NativeRoute::Camera] {
            let refused = h.runtime.start_route(route);
            assert_eq!(
                refused.error,
                Some(RuntimeErrorCode::PreviousSessionUnresolved)
            );
            // The camera session may still run: it is not relabelled.
            assert_eq!(refused.route, Some(NativeRoute::Camera));
        }
        assert_eq!(h.launcher.launches(), 1);

        lock(&h.launcher.behavior).ignore_terminate = false;
        h.launcher.process(0).exit(Some(0));
        wait_for(&h.runtime, "confirmed end", |s| !s.cleanup_pending);
        assert_eq!(h.runtime.start().route, Some(NativeRoute::Dummy));
        h.runtime.stop();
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
    fn an_unsupported_camera_route_is_refused_without_a_fallback() {
        let h = harness_with(
            false,
            Box::new(|route| {
                assert_eq!(route, NativeRoute::Dummy, "configuration was read");
                Ok(test_plan())
            }),
        );
        assert!(!h.runtime.snapshot().camera_supported);
        let refused = h.runtime.start_route(NativeRoute::Camera);
        assert_eq!(refused.phase, Phase::Error);
        assert_eq!(refused.error, Some(RuntimeErrorCode::CameraUnsupported));
        assert_eq!(refused.route, Some(NativeRoute::Camera));
        assert_eq!(h.launcher.launches(), 0);
        // The dummy route is unaffected, and starts only when asked to.
        assert_eq!(h.runtime.start().phase, Phase::Starting);
        h.runtime.stop();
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
        let h = harness();
        h.runtime.start_route(NativeRoute::Camera);
        // Native Core exits when MediaPipe or the camera cannot start.
        h.launcher.process(0).exit(Some(1));
        let failed = wait_for(&h.runtime, "startup exit", |s| s.phase == Phase::Error);
        assert_eq!(failed.error, Some(RuntimeErrorCode::StartupExit));
        assert_eq!(failed.route, Some(NativeRoute::Camera));
        assert_eq!(failed.frame, None);
        std::thread::sleep(Duration::from_millis(30));
        assert_eq!(h.launcher.launches(), 1);
        assert_eq!(h.launcher.running(), 0);
    }

    #[test]
    fn a_camera_cold_start_is_not_reported_as_a_problem_too_early() {
        let h = harness();
        h.runtime.start_route(NativeRoute::Camera);
        h.clock
            .advance(NativeRoute::Dummy.no_frame_warning_after().as_millis() as u64);
        assert!(!h.runtime.snapshot().no_frame_warning);
        h.clock.advance(10_000);
        assert!(h.runtime.snapshot().no_frame_warning);
        h.runtime.stop();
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
            true,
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
            true,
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
            true,
            Box::new(move |route| LaunchPlan::for_route(route, &tracker, &env, &Fixture::verified)),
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
