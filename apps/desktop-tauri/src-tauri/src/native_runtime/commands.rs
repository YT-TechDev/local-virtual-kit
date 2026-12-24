//! Tauri commands of the native runtime.
//!
//! Each command is callable only through its explicit capability permission
//! (see `build.rs` and `capabilities/main-window.json`). The only arguments
//! are the closed [`NativeRoute`] of a start, the four numbers that a camera
//! route requests from the camera, and whether it opens the OBS output: the
//! executable, its arguments, working directory, environment and local files,
//! and the address of the output, are decided in Rust, never supplied by the
//! renderer. Start and stop wait (bounded) on a blocking
//! thread; the snapshot never waits.

use super::capture::CameraCapture;
use super::route::NativeRoute;
use super::supervisor::{NativeRuntime, NativeRuntimeSnapshot, PendingOperation, ShutdownOutcome};
use serde::Serialize;
use serde_json::Value;
use tauri::State;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum NativeRuntimeCommandErrorCode {
    /// The blocking operation could not complete (its task failed).
    OperationFailed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct NativeRuntimeCommandError {
    pub code: NativeRuntimeCommandErrorCode,
}

/// Runs a start, stop or shutdown on a blocking thread. It is registered as
/// pending before it can wait for that thread, so snapshots report it from
/// the moment the command is accepted until it returns.
async fn blocking<T: Send + 'static>(
    runtime: &NativeRuntime,
    operation: impl FnOnce(&NativeRuntime, &PendingOperation) -> T + Send + 'static,
) -> Result<T, NativeRuntimeCommandError> {
    let pending = runtime.register_operation();
    let runtime = runtime.clone();
    tauri::async_runtime::spawn_blocking(move || operation(&runtime, &pending))
        .await
        .map_err(|_| NativeRuntimeCommandError {
            code: NativeRuntimeCommandErrorCode::OperationFailed,
        })
}

/// `camera` is untyped so that every invalid request is refused with the
/// runtime's own code. The dummy route has none.
#[tauri::command]
pub async fn native_runtime_start(
    runtime: State<'_, NativeRuntime>,
    route: NativeRoute,
    camera: Option<Value>,
    obs_output: bool,
) -> Result<NativeRuntimeSnapshot, NativeRuntimeCommandError> {
    let capture = camera.and_then(CameraCapture::parse);
    blocking(&runtime, move |runtime, pending| {
        runtime.start_registered(pending, route, capture, obs_output)
    })
    .await
}

#[tauri::command]
pub async fn native_runtime_stop(
    runtime: State<'_, NativeRuntime>,
) -> Result<NativeRuntimeSnapshot, NativeRuntimeCommandError> {
    blocking(&runtime, NativeRuntime::stop_registered).await
}

#[tauri::command]
pub fn native_runtime_snapshot(runtime: State<'_, NativeRuntime>) -> NativeRuntimeSnapshot {
    runtime.snapshot()
}

/// Application shutdown for the close lifecycle: refuses later starts and
/// waits, bounded, for the end of the process and of the OBS output. A failed
/// blocking task proves nothing, so it is reported as unconfirmed.
pub async fn shutdown(runtime: &NativeRuntime) -> ShutdownOutcome {
    blocking(runtime, NativeRuntime::shutdown_registered)
        .await
        .unwrap_or(ShutdownOutcome::Unconfirmed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn errors_serialize_with_machine_readable_codes() {
        let value = serde_json::to_value(NativeRuntimeCommandError {
            code: NativeRuntimeCommandErrorCode::OperationFailed,
        })
        .unwrap();
        assert_eq!(value, serde_json::json!({ "code": "operationFailed" }));
    }
}
