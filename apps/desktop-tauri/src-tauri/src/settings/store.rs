//! Settings file persistence. Independent of Tauri: the directory is injected.
//!
//! Writes are atomic: the document is written to a temporary file in the same
//! directory, flushed to disk, and then renamed over `settings.json`, so a
//! crash or full disk never leaves a partially written settings file.
//!
//! A settings file that cannot be used (malformed, unsupported version,
//! invalid values) is never overwritten in place: it is renamed aside first,
//! defaults are used, and the issue is reported to the caller.

use super::model::{Settings, SettingsDocument, SCHEMA_VERSION};
use serde::Serialize;
use serde_json::Value;
use std::fmt;
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

pub const SETTINGS_FILE_NAME: &str = "settings.json";

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum LoadSource {
    /// Settings were read from the settings file.
    File,
    /// Defaults are in use (no file yet, or the file could not be used).
    Defaults,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum LoadIssueCode {
    /// Not valid JSON, or not a settings document.
    Malformed,
    /// A settings document with a schema version this build does not support.
    UnsupportedVersion,
    /// A supported document whose settings failed validation.
    Invalid,
    /// The file exists but could not be read.
    ReadFailed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadIssue {
    pub code: LoadIssueCode,
    /// File name the unusable file was preserved as, if it was moved aside.
    pub preserved_as: Option<String>,
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadOutcome {
    pub settings: Settings,
    pub source: LoadSource,
    pub issue: Option<LoadIssue>,
}

#[derive(Debug)]
pub struct WriteError {
    detail: String,
}

impl WriteError {
    fn new(context: &str, error: impl fmt::Display) -> Self {
        Self {
            detail: format!("{context}: {error}"),
        }
    }

    pub fn detail(&self) -> &str {
        &self.detail
    }
}

impl fmt::Display for WriteError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.detail)
    }
}

impl std::error::Error for WriteError {}

#[derive(Debug, Clone)]
pub struct SettingsStore {
    dir: PathBuf,
}

enum ParseFailure {
    Malformed(String),
    UnsupportedVersion(String),
    Invalid(String),
}

fn parse_document(bytes: &[u8]) -> Result<Settings, ParseFailure> {
    let value: Value =
        serde_json::from_slice(bytes).map_err(|e| ParseFailure::Malformed(e.to_string()))?;
    let Value::Object(mut object) = value else {
        return Err(ParseFailure::Malformed("not a JSON object".into()));
    };
    let version = match object.get("schemaVersion") {
        Some(Value::Number(n)) => n.as_u64(),
        _ => None,
    }
    .ok_or_else(|| ParseFailure::Malformed("missing or invalid schemaVersion".into()))?;
    if version != u64::from(SCHEMA_VERSION) {
        return Err(ParseFailure::UnsupportedVersion(format!(
            "schemaVersion {version} is not supported (expected {SCHEMA_VERSION})"
        )));
    }
    object.remove("schemaVersion");
    let settings = object
        .remove("settings")
        .ok_or_else(|| ParseFailure::Malformed("missing settings".into()))?;
    if let Some(extra) = object.keys().next() {
        return Err(ParseFailure::Malformed(format!("unknown field `{extra}`")));
    }
    Settings::from_value(settings).map_err(|e| ParseFailure::Invalid(e.message().to_owned()))
}

impl SettingsStore {
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        Self { dir: dir.into() }
    }

    pub fn path(&self) -> PathBuf {
        self.dir.join(SETTINGS_FILE_NAME)
    }

    /// Loads settings. Never fails: problems are reported in the outcome and
    /// defaults are used.
    pub fn load(&self) -> LoadOutcome {
        let path = self.path();
        let bytes = match fs::read(&path) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                return LoadOutcome {
                    settings: Settings::default(),
                    source: LoadSource::Defaults,
                    issue: None,
                };
            }
            Err(error) => {
                return LoadOutcome {
                    settings: Settings::default(),
                    source: LoadSource::Defaults,
                    issue: Some(LoadIssue {
                        code: LoadIssueCode::ReadFailed,
                        preserved_as: None,
                        detail: error.to_string(),
                    }),
                };
            }
        };

        let (code, detail) = match parse_document(&bytes) {
            Ok(settings) => {
                return LoadOutcome {
                    settings,
                    source: LoadSource::File,
                    issue: None,
                };
            }
            Err(ParseFailure::Malformed(d)) => (LoadIssueCode::Malformed, d),
            Err(ParseFailure::UnsupportedVersion(d)) => (LoadIssueCode::UnsupportedVersion, d),
            Err(ParseFailure::Invalid(d)) => (LoadIssueCode::Invalid, d),
        };

        let (preserved_as, detail) = match self.preserve_rejected(&path) {
            Ok(name) => (Some(name), detail),
            Err(error) => (None, format!("{detail}; could not preserve file: {error}")),
        };
        LoadOutcome {
            settings: Settings::default(),
            source: LoadSource::Defaults,
            issue: Some(LoadIssue {
                code,
                preserved_as,
                detail,
            }),
        }
    }

    /// Validates and atomically writes settings. Returns the stored value.
    pub fn save(&self, settings: Settings) -> Result<Settings, WriteError> {
        let settings = settings
            .validated()
            .map_err(|e| WriteError::new("invalid settings", e))?;
        let document = SettingsDocument::new(settings);
        let mut bytes = serde_json::to_vec_pretty(&document)
            .map_err(|e| WriteError::new("could not serialize settings", e))?;
        bytes.push(b'\n');
        fs::create_dir_all(&self.dir)
            .map_err(|e| WriteError::new("could not create settings directory", e))?;
        self.write_atomically(&bytes)?;
        Ok(document.settings)
    }

    /// Restores and stores the default settings.
    pub fn reset(&self) -> Result<Settings, WriteError> {
        self.save(Settings::default())
    }

    fn write_atomically(&self, bytes: &[u8]) -> Result<(), WriteError> {
        let temp = self.dir.join(format!(
            "{SETTINGS_FILE_NAME}.{}.{}.tmp",
            std::process::id(),
            TEMP_COUNTER.fetch_add(1, Ordering::Relaxed)
        ));
        let result = (|| {
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&temp)
                .map_err(|e| WriteError::new("could not create temporary file", e))?;
            file.write_all(bytes)
                .map_err(|e| WriteError::new("could not write temporary file", e))?;
            file.sync_all()
                .map_err(|e| WriteError::new("could not flush temporary file", e))?;
            drop(file);
            // `rename` replaces an existing destination on every supported
            // platform (MoveFileExW with MOVEFILE_REPLACE_EXISTING on Windows).
            fs::rename(&temp, self.path())
                .map_err(|e| WriteError::new("could not replace settings file", e))
        })();
        match result {
            Ok(()) => {
                sync_dir(&self.dir);
                Ok(())
            }
            Err(error) => {
                let _ = fs::remove_file(&temp);
                Err(error)
            }
        }
    }

    /// Moves an unusable settings file aside without overwriting an earlier
    /// preserved file.
    fn preserve_rejected(&self, path: &Path) -> io::Result<String> {
        let millis = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        for attempt in 0..100u32 {
            let name = if attempt == 0 {
                format!("settings.rejected-{millis}.json")
            } else {
                format!("settings.rejected-{millis}-{attempt}.json")
            };
            let target = self.dir.join(&name);
            if target.exists() {
                continue;
            }
            fs::rename(path, target)?;
            return Ok(name);
        }
        Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            "no free name for the preserved settings file",
        ))
    }
}

/// Makes the rename durable where the platform supports syncing a directory.
#[cfg(unix)]
fn sync_dir(dir: &Path) {
    if let Ok(handle) = fs::File::open(dir) {
        let _ = handle.sync_all();
    }
}

#[cfg(not(unix))]
fn sync_dir(_dir: &Path) {}

#[cfg(test)]
mod tests {
    use super::super::model::{AvatarSettings, ThemePreference, TrackingMode, TrackingSettings};
    use super::*;

    /// A unique, self-cleaning directory under the system temp directory.
    struct TestDir(PathBuf);

    impl TestDir {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "lvk-studio-settings-test-{}-{}-{name}",
                std::process::id(),
                TEMP_COUNTER.fetch_add(1, Ordering::Relaxed)
            ));
            let _ = fs::remove_dir_all(&dir);
            Self(dir)
        }

        fn create(name: &str) -> Self {
            let dir = Self::new(name);
            fs::create_dir_all(&dir.0).unwrap();
            dir
        }

        fn entries(&self) -> Vec<String> {
            let mut names: Vec<String> = fs::read_dir(&self.0)
                .unwrap()
                .map(|e| e.unwrap().file_name().into_string().unwrap())
                .collect();
            names.sort();
            names
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn customized() -> Settings {
        let defaults = Settings::default();
        Settings {
            theme: ThemePreference::Light,
            tracking: TrackingSettings {
                mode: TrackingMode::FaceUpperBody,
                smoothing: 10,
                ..defaults.tracking
            },
            avatar: AvatarSettings {
                color: "#112233".into(),
                ..defaults.avatar
            },
            ..defaults
        }
    }

    fn assert_rejected(contents: &str, expected: LoadIssueCode) {
        let dir = TestDir::create("rejected");
        let store = SettingsStore::new(&dir.0);
        fs::write(store.path(), contents).unwrap();

        let outcome = store.load();
        assert_eq!(outcome.settings, Settings::default());
        assert_eq!(outcome.source, LoadSource::Defaults);
        let issue = outcome.issue.expect("issue reported");
        assert_eq!(issue.code, expected, "detail: {}", issue.detail);

        // The original file is preserved byte-for-byte, not overwritten.
        let preserved = issue.preserved_as.expect("file preserved");
        assert!(preserved.starts_with("settings.rejected-"));
        assert_eq!(
            fs::read_to_string(dir.0.join(&preserved)).unwrap(),
            contents
        );
        assert!(!store.path().exists());

        // A later save does not touch the preserved copy.
        store.save(customized()).unwrap();
        assert_eq!(
            fs::read_to_string(dir.0.join(&preserved)).unwrap(),
            contents
        );
    }

    #[test]
    fn missing_file_yields_defaults_without_issue() {
        let dir = TestDir::new("missing");
        let outcome = SettingsStore::new(&dir.0).load();
        assert_eq!(outcome.settings, Settings::default());
        assert_eq!(outcome.source, LoadSource::Defaults);
        assert_eq!(outcome.issue, None);
        assert!(!dir.0.exists(), "loading must not create files");
    }

    #[test]
    fn save_then_load_round_trips_across_store_instances() {
        let dir = TestDir::new("roundtrip");
        let saved = SettingsStore::new(&dir.0).save(customized()).unwrap();
        assert_eq!(saved, customized());

        // A fresh store simulates an application restart.
        let outcome = SettingsStore::new(&dir.0).load();
        assert_eq!(outcome.source, LoadSource::File);
        assert_eq!(outcome.issue, None);
        assert_eq!(outcome.settings, customized());
    }

    #[test]
    fn saved_file_is_a_versioned_document() {
        let dir = TestDir::new("document");
        let store = SettingsStore::new(&dir.0);
        store.save(Settings::default()).unwrap();
        let value: Value = serde_json::from_slice(&fs::read(store.path()).unwrap()).unwrap();
        assert_eq!(value["schemaVersion"], SCHEMA_VERSION);
        assert_eq!(value["settings"]["tracking"]["mode"], "face");
        assert!(value["settings"].get("running").is_none());
    }

    #[test]
    fn save_replaces_existing_file_and_leaves_no_temporary_files() {
        let dir = TestDir::new("replace");
        let store = SettingsStore::new(&dir.0);
        store.save(Settings::default()).unwrap();
        store.save(customized()).unwrap();
        assert_eq!(store.load().settings, customized());
        assert_eq!(dir.entries(), vec![SETTINGS_FILE_NAME.to_owned()]);
    }

    #[test]
    fn save_rejects_invalid_settings_without_writing() {
        let dir = TestDir::new("invalid-save");
        let store = SettingsStore::new(&dir.0);
        store.save(customized()).unwrap();
        let mut invalid = customized();
        invalid.tracking.amplitude = 101;
        assert!(store.save(invalid).is_err());
        assert_eq!(store.load().settings, customized());
    }

    #[test]
    fn save_reports_write_failures() {
        let dir = TestDir::create("write-failure");
        // The settings directory path is occupied by a regular file.
        let blocked = dir.0.join("not-a-directory");
        fs::write(&blocked, b"x").unwrap();
        let error = SettingsStore::new(&blocked).save(Settings::default());
        assert!(error.is_err());
        assert_eq!(fs::read(&blocked).unwrap(), b"x");
    }

    #[test]
    fn reset_stores_defaults() {
        let dir = TestDir::new("reset");
        let store = SettingsStore::new(&dir.0);
        store.save(customized()).unwrap();
        assert_eq!(store.reset().unwrap(), Settings::default());
        let outcome = store.load();
        assert_eq!(outcome.source, LoadSource::File);
        assert_eq!(outcome.settings, Settings::default());
    }

    #[test]
    fn malformed_json_is_preserved_and_defaults_used() {
        assert_rejected("{ not json", LoadIssueCode::Malformed);
        assert_rejected("", LoadIssueCode::Malformed);
        assert_rejected("[]", LoadIssueCode::Malformed);
        assert_rejected(r#"{"settings":{}}"#, LoadIssueCode::Malformed);
        assert_rejected(
            r#"{"schemaVersion":"1","settings":{}}"#,
            LoadIssueCode::Malformed,
        );
        assert_rejected(r#"{"schemaVersion":1}"#, LoadIssueCode::Malformed);
    }

    #[test]
    fn unsupported_versions_are_preserved_and_defaults_used() {
        assert_rejected(
            r#"{"schemaVersion":2,"settings":{}}"#,
            LoadIssueCode::UnsupportedVersion,
        );
        assert_rejected(
            r#"{"schemaVersion":0,"settings":{}}"#,
            LoadIssueCode::UnsupportedVersion,
        );
    }

    #[test]
    fn invalid_values_are_preserved_and_defaults_used() {
        let mut value = serde_json::to_value(SettingsDocument::new(Settings::default())).unwrap();
        value["settings"]["tracking"]["smoothing"] = serde_json::json!(500);
        assert_rejected(&value.to_string(), LoadIssueCode::Invalid);

        let mut value = serde_json::to_value(SettingsDocument::new(Settings::default())).unwrap();
        value["settings"]["running"] = serde_json::json!(true);
        assert_rejected(&value.to_string(), LoadIssueCode::Invalid);
    }

    #[test]
    fn repeated_rejections_never_overwrite_preserved_files() {
        let dir = TestDir::create("repeated");
        let store = SettingsStore::new(&dir.0);
        let mut preserved = Vec::new();
        for contents in ["{ first", "{ second", "{ third"] {
            fs::write(store.path(), contents).unwrap();
            let issue = store.load().issue.unwrap();
            preserved.push((issue.preserved_as.unwrap(), contents));
        }
        for (name, contents) in &preserved {
            assert_eq!(fs::read_to_string(dir.0.join(name)).unwrap(), *contents);
        }
        assert_eq!(dir.entries().len(), 3);
    }

    #[test]
    fn unknown_top_level_fields_are_rejected() {
        let mut value = serde_json::to_value(SettingsDocument::new(Settings::default())).unwrap();
        value["extra"] = serde_json::json!(1);
        assert_rejected(&value.to_string(), LoadIssueCode::Malformed);
    }

    #[test]
    fn unreadable_file_is_reported_and_left_in_place() {
        let dir = TestDir::create("unreadable");
        let store = SettingsStore::new(&dir.0);
        // A directory where the file should be cannot be read as a file.
        fs::create_dir(store.path()).unwrap();
        let outcome = store.load();
        assert_eq!(outcome.settings, Settings::default());
        assert_eq!(outcome.source, LoadSource::Defaults);
        let issue = outcome.issue.unwrap();
        assert_eq!(issue.code, LoadIssueCode::ReadFailed);
        assert_eq!(issue.preserved_as, None);
        assert!(store.path().is_dir());
    }
}
