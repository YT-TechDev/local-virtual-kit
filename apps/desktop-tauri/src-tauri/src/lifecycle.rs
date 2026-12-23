//! Coordinated close of the main window.
//!
//! Settings writes are debounced in the frontend, so a close request must not
//! destroy the window before the latest write has finished. A close request
//! is held, the frontend is notified, and the window closes only when the
//! frontend answers through `app_close_response`:
//!
//! - `acknowledge`: the request was received and pending writes are being
//!   completed; repeated close requests are ignored meanwhile.
//! - `close`: settings are written (or the user chose to close without
//!   saving). The close is now committed: Native Core shutdown begins, which
//!   refuses every later start and waits, bounded, for the end of its
//!   process and of the OBS output. The window is destroyed only once both
//!   ends are confirmed.
//! - `cancel`: the user kept the app open after a failed write, or after
//!   Native Core cleanup could not be confirmed.
//!
//! If either end cannot be confirmed, the window stays open and `close` is
//! answered with `nativeCleanupUnconfirmed`; the close request stays pending
//! so the frontend can let the user try again (`close`) or keep the app open
//! (`cancel`). The Windows Job Object (kill-on-close) remains the kernel
//! backstop when Studio exits, but it is not treated as confirmation.
//!
//! If the frontend never acknowledges (it is not running or not responding),
//! a repeated close request after [`UNACKNOWLEDGED_CLOSE_GRACE`] closes the
//! window without it, but never without Native Core cleanup: the window is
//! destroyed once cleanup is confirmed, and otherwise stays open so that a
//! later close request tries again.
//!
//! The state machine is independent of Tauri; only the glue at the bottom
//! touches windows.

use crate::native_runtime::{commands, NativeRuntime, ShutdownOutcome};
use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{Manager, State, WebviewWindow, Window, WindowEvent};

pub const UNACKNOWLEDGED_CLOSE_GRACE: Duration = Duration::from_secs(3);

/// Dispatched in the page; the frontend listens for it with
/// `window.addEventListener("lvk:close-requested", ...)`.
const CLOSE_REQUESTED_SCRIPT: &str = "window.dispatchEvent(new Event(\"lvk:close-requested\"));";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CloseResponse {
    Acknowledge,
    Close,
    Cancel,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloseRequestDecision {
    /// Let the window close.
    Allow,
    /// Keep the window open and notify the frontend.
    PreventAndNotify,
    /// Keep the window open; this close is already being handled.
    Prevent,
    /// Keep the window open, end Native Core and close once that end is
    /// confirmed (the frontend never acknowledged).
    PreventAndCleanUp,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResponseAction {
    None,
    /// The close is committed: end Native Core, then close the window.
    CleanUpAndClose,
}

/// Whether the end of the Native Core process and that of the OBS output were
/// both confirmed during a close.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CleanupOutcome {
    Confirmed,
    Unconfirmed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CleanupAction {
    DestroyWindow,
    KeepOpen,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum LifecycleErrorCode {
    /// A response arrived while no close request was pending.
    NoCloseRequest,
    /// The window could not be closed.
    CloseFailed,
    /// The end of the Native Core process, or of the OBS output, is not
    /// confirmed; the window stays open and the close request stays pending.
    NativeCleanupUnconfirmed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LifecycleError {
    pub code: LifecycleErrorCode,
    pub detail: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Phase {
    Open,
    Requested {
        at: Instant,
        acknowledged: bool,
    },
    /// The close is committed and Native Core is being ended.
    CleaningUp {
        acknowledged: bool,
    },
    Closing,
}

#[derive(Debug)]
pub struct CloseCoordinator {
    phase: Phase,
}

impl Default for CloseCoordinator {
    fn default() -> Self {
        Self { phase: Phase::Open }
    }
}

impl CloseCoordinator {
    pub fn on_close_requested(&mut self, now: Instant) -> CloseRequestDecision {
        match self.phase {
            Phase::Open => {
                self.phase = Phase::Requested {
                    at: now,
                    acknowledged: false,
                };
                CloseRequestDecision::PreventAndNotify
            }
            Phase::Requested {
                at,
                acknowledged: false,
            } if now.saturating_duration_since(at) >= UNACKNOWLEDGED_CLOSE_GRACE => {
                self.phase = Phase::CleaningUp {
                    acknowledged: false,
                };
                CloseRequestDecision::PreventAndCleanUp
            }
            Phase::Requested { .. } | Phase::CleaningUp { .. } => CloseRequestDecision::Prevent,
            Phase::Closing => CloseRequestDecision::Allow,
        }
    }

    pub fn on_response(
        &mut self,
        response: CloseResponse,
    ) -> Result<ResponseAction, LifecycleError> {
        let Phase::Requested { at, .. } = self.phase else {
            return Err(LifecycleError {
                code: LifecycleErrorCode::NoCloseRequest,
                detail: "no close request is pending".into(),
            });
        };
        Ok(match response {
            CloseResponse::Acknowledge => {
                self.phase = Phase::Requested {
                    at,
                    acknowledged: true,
                };
                ResponseAction::None
            }
            CloseResponse::Close => {
                self.phase = Phase::CleaningUp { acknowledged: true };
                ResponseAction::CleanUpAndClose
            }
            CloseResponse::Cancel => {
                self.phase = Phase::Open;
                ResponseAction::None
            }
        })
    }

    /// Records the end of Native Core cleanup. Only a confirmed end lets the
    /// window close; otherwise the close request is pending again, so a later
    /// `close` response (or, without a frontend, a later close request after
    /// the grace period) tries again.
    pub fn on_cleanup_finished(&mut self, outcome: CleanupOutcome, now: Instant) -> CleanupAction {
        let Phase::CleaningUp { acknowledged } = self.phase else {
            return CleanupAction::KeepOpen;
        };
        match outcome {
            CleanupOutcome::Confirmed => {
                self.phase = Phase::Closing;
                CleanupAction::DestroyWindow
            }
            CleanupOutcome::Unconfirmed => {
                self.phase = Phase::Requested {
                    at: now,
                    acknowledged,
                };
                CleanupAction::KeepOpen
            }
        }
    }
}

#[derive(Default)]
pub struct LifecycleState(Mutex<CloseCoordinator>);

impl LifecycleState {
    fn with<T>(&self, f: impl FnOnce(&mut CloseCoordinator) -> T) -> T {
        f(&mut self.0.lock().unwrap_or_else(|p| p.into_inner()))
    }
}

/// Holds close requests for the main window until the frontend answers.
pub fn handle_window_event(window: &Window, event: &WindowEvent, main_label: &str) {
    let WindowEvent::CloseRequested { api, .. } = event else {
        return;
    };
    if window.label() != main_label {
        return;
    }
    let decision = window
        .state::<LifecycleState>()
        .with(|c| c.on_close_requested(Instant::now()));
    match decision {
        CloseRequestDecision::Allow => {}
        CloseRequestDecision::Prevent => api.prevent_close(),
        CloseRequestDecision::PreventAndCleanUp => {
            api.prevent_close();
            let window = window.clone();
            tauri::async_runtime::spawn(async move {
                let outcome = native_cleanup(&window).await;
                let action = window
                    .state::<LifecycleState>()
                    .with(|c| c.on_cleanup_finished(outcome, Instant::now()));
                if action == CleanupAction::DestroyWindow {
                    // If this fails the window stays open and closing is
                    // allowed from now on.
                    let _ = window.destroy();
                }
            });
        }
        CloseRequestDecision::PreventAndNotify => {
            api.prevent_close();
            // If this fails the frontend never acknowledges, and a repeated
            // close request after the grace period closes the window.
            if let Some(webview) = window.get_webview_window(window.label()) {
                let _ = webview.eval(CLOSE_REQUESTED_SCRIPT);
            }
        }
    }
}

async fn native_cleanup<M: Manager<tauri::Wry>>(manager: &M) -> CleanupOutcome {
    match manager.try_state::<NativeRuntime>() {
        Some(runtime) => end_native(&runtime).await,
        // Without a runtime, neither a process nor an OBS output exists.
        None => CleanupOutcome::Confirmed,
    }
}

/// Begins Native Core shutdown (no session is admitted afterwards) and waits,
/// bounded, for the end of its process and of its OBS output.
pub async fn end_native(runtime: &NativeRuntime) -> CleanupOutcome {
    match commands::shutdown(runtime).await {
        ShutdownOutcome::Released => CleanupOutcome::Confirmed,
        ShutdownOutcome::Unconfirmed => CleanupOutcome::Unconfirmed,
    }
}

#[tauri::command]
pub async fn app_close_response(
    window: WebviewWindow,
    state: State<'_, LifecycleState>,
    response: CloseResponse,
) -> Result<(), LifecycleError> {
    if state.with(|c| c.on_response(response))? == ResponseAction::None {
        return Ok(());
    }
    let outcome = native_cleanup(&window).await;
    match state.with(|c| c.on_cleanup_finished(outcome, Instant::now())) {
        CleanupAction::DestroyWindow => window.destroy().map_err(|error| LifecycleError {
            code: LifecycleErrorCode::CloseFailed,
            detail: error.to_string(),
        }),
        CleanupAction::KeepOpen => Err(LifecycleError {
            code: LifecycleErrorCode::NativeCleanupUnconfirmed,
            detail: "the end of Native Core or of its OBS output is not confirmed".into(),
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn requested(c: &mut CloseCoordinator, now: Instant) {
        assert_eq!(
            c.on_close_requested(now),
            CloseRequestDecision::PreventAndNotify
        );
    }

    #[test]
    fn first_close_request_is_held_and_forwarded() {
        let mut c = CloseCoordinator::default();
        requested(&mut c, Instant::now());
    }

    #[test]
    fn repeated_requests_do_not_start_another_shutdown() {
        let mut c = CloseCoordinator::default();
        let t0 = Instant::now();
        requested(&mut c, t0);
        assert_eq!(c.on_close_requested(t0), CloseRequestDecision::Prevent);
        c.on_response(CloseResponse::Acknowledge).unwrap();
        // Acknowledged: the frontend is saving or asking the user; repeated
        // requests never bypass it, however late they arrive.
        let late = t0 + UNACKNOWLEDGED_CLOSE_GRACE * 10;
        assert_eq!(c.on_close_requested(late), CloseRequestDecision::Prevent);
        assert_eq!(c.on_close_requested(late), CloseRequestDecision::Prevent);
    }

    #[test]
    fn close_response_closes_the_window_once_cleanup_is_confirmed() {
        let mut c = CloseCoordinator::default();
        requested(&mut c, Instant::now());
        c.on_response(CloseResponse::Acknowledge).unwrap();
        assert_eq!(
            c.on_response(CloseResponse::Close).unwrap(),
            ResponseAction::CleanUpAndClose
        );
        // Cleanup is running: nothing closes the window meanwhile.
        assert_eq!(
            c.on_close_requested(Instant::now()),
            CloseRequestDecision::Prevent
        );
        assert_eq!(
            c.on_response(CloseResponse::Close).unwrap_err().code,
            LifecycleErrorCode::NoCloseRequest
        );
        assert_eq!(
            c.on_cleanup_finished(CleanupOutcome::Confirmed, Instant::now()),
            CleanupAction::DestroyWindow
        );
        assert_eq!(
            c.on_close_requested(Instant::now()),
            CloseRequestDecision::Allow
        );
        assert_eq!(
            c.on_response(CloseResponse::Close).unwrap_err().code,
            LifecycleErrorCode::NoCloseRequest
        );
    }

    #[test]
    fn unconfirmed_cleanup_keeps_the_window_open_and_the_request_pending() {
        let mut c = CloseCoordinator::default();
        let t0 = Instant::now();
        requested(&mut c, t0);
        c.on_response(CloseResponse::Acknowledge).unwrap();
        assert_eq!(
            c.on_response(CloseResponse::Close).unwrap(),
            ResponseAction::CleanUpAndClose
        );
        assert_eq!(
            c.on_cleanup_finished(CleanupOutcome::Unconfirmed, t0),
            CleanupAction::KeepOpen
        );
        // The frontend is told and decides; window close requests do not
        // bypass it, however late they arrive.
        let late = t0 + UNACKNOWLEDGED_CLOSE_GRACE * 10;
        assert_eq!(c.on_close_requested(late), CloseRequestDecision::Prevent);
        // Trying again ends Native Core again; only a confirmed end closes.
        assert_eq!(
            c.on_response(CloseResponse::Close).unwrap(),
            ResponseAction::CleanUpAndClose
        );
        assert_eq!(
            c.on_cleanup_finished(CleanupOutcome::Unconfirmed, late),
            CleanupAction::KeepOpen
        );
        assert_eq!(
            c.on_response(CloseResponse::Close).unwrap(),
            ResponseAction::CleanUpAndClose
        );
        assert_eq!(
            c.on_cleanup_finished(CleanupOutcome::Confirmed, late),
            CleanupAction::DestroyWindow
        );
    }

    #[test]
    fn keeping_the_app_open_after_unconfirmed_cleanup_starts_over_later() {
        let mut c = CloseCoordinator::default();
        requested(&mut c, Instant::now());
        c.on_response(CloseResponse::Acknowledge).unwrap();
        c.on_response(CloseResponse::Close).unwrap();
        c.on_cleanup_finished(CleanupOutcome::Unconfirmed, Instant::now());
        assert_eq!(
            c.on_response(CloseResponse::Cancel).unwrap(),
            ResponseAction::None
        );
        requested(&mut c, Instant::now());
    }

    #[test]
    fn cancel_before_commitment_never_cleans_up() {
        let mut c = CloseCoordinator::default();
        requested(&mut c, Instant::now());
        // Acknowledge and cancel never commit the close, so Native Core is
        // never shut down by them.
        assert_eq!(
            c.on_response(CloseResponse::Acknowledge).unwrap(),
            ResponseAction::None
        );
        assert_eq!(
            c.on_response(CloseResponse::Cancel).unwrap(),
            ResponseAction::None
        );
        // A stray cleanup result changes nothing outside a committed close.
        assert_eq!(
            c.on_cleanup_finished(CleanupOutcome::Confirmed, Instant::now()),
            CleanupAction::KeepOpen
        );
        requested(&mut c, Instant::now());
    }

    #[test]
    fn cancel_keeps_the_app_open_and_a_later_close_is_handled_again() {
        let mut c = CloseCoordinator::default();
        requested(&mut c, Instant::now());
        c.on_response(CloseResponse::Acknowledge).unwrap();
        assert_eq!(
            c.on_response(CloseResponse::Cancel).unwrap(),
            ResponseAction::None
        );
        requested(&mut c, Instant::now());
    }

    #[test]
    fn unresponsive_frontend_can_still_close_after_the_grace_period() {
        let mut c = CloseCoordinator::default();
        let t0 = Instant::now();
        requested(&mut c, t0);
        let early = t0 + UNACKNOWLEDGED_CLOSE_GRACE - Duration::from_millis(1);
        assert_eq!(c.on_close_requested(early), CloseRequestDecision::Prevent);
        let t1 = t0 + UNACKNOWLEDGED_CLOSE_GRACE;
        // The frontend is bypassed, Native Core cleanup is not.
        assert_eq!(
            c.on_close_requested(t1),
            CloseRequestDecision::PreventAndCleanUp
        );
        assert_eq!(c.on_close_requested(t1), CloseRequestDecision::Prevent);
        assert_eq!(
            c.on_cleanup_finished(CleanupOutcome::Confirmed, t1),
            CleanupAction::DestroyWindow
        );
        assert_eq!(c.on_close_requested(t1), CloseRequestDecision::Allow);
    }

    #[test]
    fn unacknowledged_close_with_unconfirmed_cleanup_stays_open_and_retries() {
        let mut c = CloseCoordinator::default();
        let t0 = Instant::now();
        requested(&mut c, t0);
        let t1 = t0 + UNACKNOWLEDGED_CLOSE_GRACE;
        assert_eq!(
            c.on_close_requested(t1),
            CloseRequestDecision::PreventAndCleanUp
        );
        assert_eq!(
            c.on_cleanup_finished(CleanupOutcome::Unconfirmed, t1),
            CleanupAction::KeepOpen
        );
        // A later close request, after another grace period, tries again.
        assert_eq!(c.on_close_requested(t1), CloseRequestDecision::Prevent);
        let t2 = t1 + UNACKNOWLEDGED_CLOSE_GRACE;
        assert_eq!(
            c.on_close_requested(t2),
            CloseRequestDecision::PreventAndCleanUp
        );
        assert_eq!(
            c.on_cleanup_finished(CleanupOutcome::Confirmed, t2),
            CleanupAction::DestroyWindow
        );
    }

    #[test]
    fn responses_without_a_pending_request_are_refused() {
        let mut c = CloseCoordinator::default();
        for response in [
            CloseResponse::Acknowledge,
            CloseResponse::Close,
            CloseResponse::Cancel,
        ] {
            assert_eq!(
                c.on_response(response).unwrap_err().code,
                LifecycleErrorCode::NoCloseRequest
            );
        }
        requested(&mut c, Instant::now());
    }

    #[test]
    fn wire_format_is_stable() {
        let parse = |s: &str| serde_json::from_value::<CloseResponse>(serde_json::json!(s));
        assert_eq!(parse("acknowledge").unwrap(), CloseResponse::Acknowledge);
        assert_eq!(parse("close").unwrap(), CloseResponse::Close);
        assert_eq!(parse("cancel").unwrap(), CloseResponse::Cancel);
        assert!(parse("destroy").is_err());
        assert_eq!(
            serde_json::to_value(LifecycleErrorCode::NoCloseRequest).unwrap(),
            serde_json::json!("noCloseRequest")
        );
        assert_eq!(
            serde_json::to_value(LifecycleErrorCode::NativeCleanupUnconfirmed).unwrap(),
            serde_json::json!("nativeCleanupUnconfirmed")
        );
    }
}
