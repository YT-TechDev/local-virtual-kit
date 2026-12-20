//! Tauri command adapters for the settings domain.
//!
//! Each command is callable only through an explicit capability permission
//! (see `build.rs` and `capabilities/main-window.json`). Errors carry
//! machine-readable codes; the frontend translates them for display.

use crate::settings::{LoadOutcome, Settings, SettingsStore, WriteError, WriteErrorKind};
use serde::Serialize;
use serde_json::Value;
use std::sync::Mutex;
use tauri::State;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ErrorCode {
    /// The platform configuration directory could not be resolved.
    ConfigDirUnavailable,
    /// The settings sent by the frontend failed validation.
    InvalidSettings,
    /// The settings file could not be written.
    WriteFailed,
    /// An unusable or unreadable settings file could not be preserved, so it
    /// is protected: saving and resetting are refused until it is resolved.
    RecoveryFailed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandError {
    pub code: ErrorCode,
    pub detail: String,
}

impl CommandError {
    fn new(code: ErrorCode, detail: impl Into<String>) -> Self {
        Self {
            code,
            detail: detail.into(),
        }
    }

    fn from_write(error: WriteError) -> Self {
        let code = match error.kind() {
            WriteErrorKind::Protected => ErrorCode::RecoveryFailed,
            WriteErrorKind::Failed => ErrorCode::WriteFailed,
        };
        Self::new(code, error.detail())
    }
}

/// Application state for settings. Every file operation is serialized.
pub struct SettingsState {
    store: Result<SettingsStore, String>,
    lock: Mutex<()>,
}

impl SettingsState {
    pub fn new(store: Result<SettingsStore, String>) -> Self {
        Self {
            store,
            lock: Mutex::new(()),
        }
    }

    fn with_store<T>(
        &self,
        operation: impl FnOnce(&SettingsStore) -> Result<T, CommandError>,
    ) -> Result<T, CommandError> {
        let store = self
            .store
            .as_ref()
            .map_err(|detail| CommandError::new(ErrorCode::ConfigDirUnavailable, detail.clone()))?;
        // A poisoned lock only means an earlier operation panicked; the file
        // itself is still consistent because writes are atomic.
        let _guard = self.lock.lock().unwrap_or_else(|p| p.into_inner());
        operation(store)
    }
}

pub fn load(state: &SettingsState) -> Result<LoadOutcome, CommandError> {
    state.with_store(|store| Ok(store.load()))
}

pub fn save(state: &SettingsState, value: Value) -> Result<Settings, CommandError> {
    let settings = Settings::from_value(value)
        .map_err(|e| CommandError::new(ErrorCode::InvalidSettings, e.message()))?;
    state.with_store(|store| store.save(settings).map_err(CommandError::from_write))
}

pub fn reset(state: &SettingsState) -> Result<Settings, CommandError> {
    state.with_store(|store| store.reset().map_err(CommandError::from_write))
}

#[tauri::command]
pub async fn settings_load(state: State<'_, SettingsState>) -> Result<LoadOutcome, CommandError> {
    load(&state)
}

/// Accepts untyped JSON so that every invalid payload is reported with the
/// `invalidSettings` code instead of a generic deserialization failure.
#[tauri::command]
pub async fn settings_save(
    state: State<'_, SettingsState>,
    settings: Value,
) -> Result<Settings, CommandError> {
    save(&state, settings)
}

#[tauri::command]
pub async fn settings_reset(state: State<'_, SettingsState>) -> Result<Settings, CommandError> {
    reset(&state)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::path::PathBuf;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "lvk-studio-commands-test-{}-{name}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn save_validates_at_the_boundary() {
        let dir = temp_dir("validate");
        let state = SettingsState::new(Ok(SettingsStore::new(&dir)));
        let mut payload = serde_json::to_value(Settings::default()).unwrap();
        payload["tracking"]["smoothing"] = json!(101);
        let error = save(&state, payload).unwrap_err();
        assert_eq!(error.code, ErrorCode::InvalidSettings);
        assert!(!dir.exists(), "invalid settings must not create files");

        let error = save(&state, json!({ "theme": "dark" })).unwrap_err();
        assert_eq!(error.code, ErrorCode::InvalidSettings);
    }

    #[test]
    fn save_load_and_reset_round_trip() {
        let dir = temp_dir("roundtrip");
        let state = SettingsState::new(Ok(SettingsStore::new(&dir)));
        let mut payload = serde_json::to_value(Settings::default()).unwrap();
        payload["language"] = json!("ja");
        let saved = save(&state, payload.clone()).unwrap();
        assert_eq!(serde_json::to_value(&saved).unwrap(), payload);
        assert_eq!(load(&state).unwrap().settings, saved);
        assert_eq!(reset(&state).unwrap(), Settings::default());
        assert_eq!(load(&state).unwrap().settings, Settings::default());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn unpreserved_settings_file_blocks_save_and_reset_with_a_typed_code() {
        let dir = temp_dir("protected");
        std::fs::create_dir_all(&dir).unwrap();
        let store = SettingsStore::new(&dir);
        // A directory at the settings path cannot be read or moved aside.
        std::fs::create_dir(store.path()).unwrap();
        let state = SettingsState::new(Ok(store));

        let outcome = load(&state).unwrap();
        assert!(!outcome.writable);
        let payload = serde_json::to_value(Settings::default()).unwrap();
        assert_eq!(
            save(&state, payload).unwrap_err().code,
            ErrorCode::RecoveryFailed
        );
        assert_eq!(reset(&state).unwrap_err().code, ErrorCode::RecoveryFailed);
        assert!(dir.join("settings.json").is_dir());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn load_outcome_reports_writability() {
        let dir = temp_dir("writable");
        let state = SettingsState::new(Ok(SettingsStore::new(&dir)));
        let value = serde_json::to_value(load(&state).unwrap()).unwrap();
        assert_eq!(value["writable"], json!(true));
        assert_eq!(value["issue"], json!(null));
    }

    #[test]
    fn missing_config_dir_is_reported_with_a_code() {
        let state = SettingsState::new(Err("no home directory".into()));
        assert_eq!(
            load(&state).unwrap_err().code,
            ErrorCode::ConfigDirUnavailable
        );
        assert_eq!(
            reset(&state).unwrap_err().code,
            ErrorCode::ConfigDirUnavailable
        );
        let payload = serde_json::to_value(Settings::default()).unwrap();
        assert_eq!(
            save(&state, payload).unwrap_err().code,
            ErrorCode::ConfigDirUnavailable
        );
    }

    #[test]
    fn errors_serialize_with_machine_readable_codes() {
        let value =
            serde_json::to_value(CommandError::new(ErrorCode::WriteFailed, "disk full")).unwrap();
        assert_eq!(
            value,
            json!({ "code": "writeFailed", "detail": "disk full" })
        );
        let value = serde_json::to_value(ErrorCode::ConfigDirUnavailable).unwrap();
        assert_eq!(value, json!("configDirUnavailable"));
        let value = serde_json::to_value(ErrorCode::RecoveryFailed).unwrap();
        assert_eq!(value, json!("recoveryFailed"));
    }
}
