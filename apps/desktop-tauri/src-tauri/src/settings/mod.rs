//! Settings domain: typed model, validation and file persistence.
//! Nothing in this module depends on Tauri.

mod model;
mod store;

pub use model::{CameraSettings, Settings, ValidationError, SCHEMA_VERSION};
pub use store::{LoadOutcome, SettingsStore, WriteError, WriteErrorKind, SETTINGS_FILE_NAME};
