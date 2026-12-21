//! Tauri commands of the native runtime.
//!
//! Each command is callable only through its explicit capability permission
//! (see `build.rs` and `capabilities/main-window.json`). None takes an
//! argument: the executable, its arguments, working directory and
//! environment are fixed in Rust, never supplied by the renderer. Start and
//! stop wait (bounded) on a blocking thread; the snapshot never waits.

use super::supervisor::{NativeRuntime, NativeRuntimeSnapshot};
use serde::Serialize;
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

async fn blocking(
    runtime: &NativeRuntime,
    operation: fn(&NativeRuntime) -> NativeRuntimeSnapshot,
) -> Result<NativeRuntimeSnapshot, NativeRuntimeCommandError> {
    let runtime = runtime.clone();
    tauri::async_runtime::spawn_blocking(move || operation(&runtime))
        .await
        .map_err(|_| NativeRuntimeCommandError {
            code: NativeRuntimeCommandErrorCode::OperationFailed,
        })
}

#[tauri::command]
pub async fn native_runtime_start(
    runtime: State<'_, NativeRuntime>,
) -> Result<NativeRuntimeSnapshot, NativeRuntimeCommandError> {
    blocking(&runtime, NativeRuntime::start).await
}

#[tauri::command]
pub async fn native_runtime_stop(
    runtime: State<'_, NativeRuntime>,
) -> Result<NativeRuntimeSnapshot, NativeRuntimeCommandError> {
    blocking(&runtime, NativeRuntime::stop).await
}

#[tauri::command]
pub fn native_runtime_snapshot(runtime: State<'_, NativeRuntime>) -> NativeRuntimeSnapshot {
    runtime.snapshot()
}

/// Bounded, confirmed stop used by the application close lifecycle.
pub async fn shutdown(runtime: &NativeRuntime) {
    let _ = blocking(runtime, NativeRuntime::shutdown).await;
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
