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
//!   saving); Native Core is stopped (bounded, confirmed) and the window is
//!   destroyed.
//! - `cancel`: the user kept the app open after a failed write.
//!
//! If the frontend never acknowledges (it is not running or not responding),
//! a repeated close request after [`UNACKNOWLEDGED_CLOSE_GRACE`] closes the
//! window, so a close can never hang indefinitely.
//!
//! The state machine is independent of Tauri; only the glue at the bottom
//! touches windows.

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
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResponseAction {
    None,
    CloseWindow,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum LifecycleErrorCode {
    /// A response arrived while no close request was pending.
    NoCloseRequest,
    /// The window could not be closed.
    CloseFailed,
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
    Requested { at: Instant, acknowledged: bool },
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
                self.phase = Phase::Closing;
                CloseRequestDecision::Allow
            }
            Phase::Requested { .. } => CloseRequestDecision::Prevent,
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
                self.phase = Phase::Closing;
                ResponseAction::CloseWindow
            }
            CloseResponse::Cancel => {
                self.phase = Phase::Open;
                ResponseAction::None
            }
        })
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

#[tauri::command]
pub async fn app_close_response(
    window: WebviewWindow,
    state: State<'_, LifecycleState>,
    response: CloseResponse,
) -> Result<(), LifecycleError> {
    if state.with(|c| c.on_response(response))? == ResponseAction::CloseWindow {
        if let Some(runtime) = window.try_state::<crate::native_runtime::NativeRuntime>() {
            crate::native_runtime::commands::shutdown(&runtime).await;
        }
        window.destroy().map_err(|error| LifecycleError {
            code: LifecycleErrorCode::CloseFailed,
            detail: error.to_string(),
        })?;
    }
    Ok(())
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
    fn close_response_closes_the_window_once() {
        let mut c = CloseCoordinator::default();
        requested(&mut c, Instant::now());
        c.on_response(CloseResponse::Acknowledge).unwrap();
        assert_eq!(
            c.on_response(CloseResponse::Close).unwrap(),
            ResponseAction::CloseWindow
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
        assert_eq!(
            c.on_close_requested(t0 + UNACKNOWLEDGED_CLOSE_GRACE),
            CloseRequestDecision::Allow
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
    }
}
