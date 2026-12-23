//! Settings file persistence. Independent of Tauri: the directory is injected.
//!
//! Writes are atomic: the document is written to a temporary file in the same
//! directory, flushed to disk, and then renamed over `settings.json`, so a
//! crash or full disk never leaves a partially written settings file.
//!
//! A settings file that cannot be used (malformed, unsupported version,
//! invalid values) is never overwritten in place: it is renamed aside first,
//! defaults are used, and the issue is reported to the caller.
//!
//! `save` and `reset` refuse to replace a file at the settings path that is not
//! a valid settings document, or that cannot be read. Such a file is only
//! there if moving it aside failed (or it changed outside the app), so it is
//! left byte-for-byte unchanged until it is preserved or removed.
//!
//! A valid document of schema version 1 is migrated in memory when it is
//! loaded. Loading never writes: the file keeps its version 1 contents until
//! the next save or reset replaces it atomically with a version 2 document, so
//! a migration that fails at any point leaves the original as it was.

use super::model::{Settings, SettingsDocument, SCHEMA_VERSION, SCHEMA_VERSION_1};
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

/// Candidate names tried when preserving an unusable settings file.
const PRESERVE_ATTEMPTS: u32 = 100;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum LoadSource {
    /// Settings were read from the settings file, migrated if necessary.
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

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadOutcome {
    pub settings: Settings,
    pub source: LoadSource,
    pub issue: Option<LoadIssue>,
    /// False when an unusable or unreadable file is still at the settings path
    /// because it could not be preserved; `save` and `reset` are refused then.
    pub writable: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WriteErrorKind {
    /// The file at the settings path is not a valid settings document (or
    /// cannot be read) and has not been preserved, so it was not replaced.
    Protected,
    /// Validation, serialization, or file system failure.
    Failed,
}

#[derive(Debug)]
pub struct WriteError {
    kind: WriteErrorKind,
    detail: String,
}

impl WriteError {
    fn new(context: &str, error: impl fmt::Display) -> Self {
        Self {
            kind: WriteErrorKind::Failed,
            detail: format!("{context}: {error}"),
        }
    }

    fn protected(detail: impl Into<String>) -> Self {
        Self {
            kind: WriteErrorKind::Protected,
            detail: detail.into(),
        }
    }

    pub fn kind(&self) -> WriteErrorKind {
        self.kind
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
    /// Milliseconds used to name preserved files; injectable for tests.
    clock: fn() -> u128,
}

fn unix_millis() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

enum ParseFailure {
    Malformed(String),
    UnsupportedVersion(String),
    Invalid(String),
}

/// Parses a document of any supported version into the current settings.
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
    let parse_settings = match u32::try_from(version) {
        Ok(SCHEMA_VERSION) => Settings::from_value,
        Ok(SCHEMA_VERSION_1) => Settings::from_v1_value,
        _ => {
            return Err(ParseFailure::UnsupportedVersion(format!(
                "schemaVersion {version} is not supported \
                 (expected {SCHEMA_VERSION_1} or {SCHEMA_VERSION})"
            )));
        }
    };
    object.remove("schemaVersion");
    let settings = object
        .remove("settings")
        .ok_or_else(|| ParseFailure::Malformed("missing settings".into()))?;
    if let Some(extra) = object.keys().next() {
        return Err(ParseFailure::Malformed(format!("unknown field `{extra}`")));
    }
    parse_settings(settings).map_err(|e| ParseFailure::Invalid(e.message().to_owned()))
}

impl SettingsStore {
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        Self {
            dir: dir.into(),
            clock: unix_millis,
        }
    }

    #[cfg(test)]
    pub(crate) fn with_clock(dir: impl Into<PathBuf>, clock: fn() -> u128) -> Self {
        Self {
            dir: dir.into(),
            clock,
        }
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
                    writable: true,
                };
            }
            Err(error) => {
                // Left in place: it may be a valid file that is temporarily
                // locked, so it must not be replaced by defaults.
                return LoadOutcome {
                    settings: Settings::default(),
                    source: LoadSource::Defaults,
                    issue: Some(LoadIssue {
                        code: LoadIssueCode::ReadFailed,
                        preserved_as: None,
                        detail: error.to_string(),
                    }),
                    writable: false,
                };
            }
        };

        let (code, detail) = match parse_document(&bytes) {
            Ok(settings) => {
                return LoadOutcome {
                    settings,
                    source: LoadSource::File,
                    issue: None,
                    writable: true,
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
            writable: preserved_as.is_some(),
            issue: Some(LoadIssue {
                code,
                preserved_as,
                detail,
            }),
        }
    }

    /// Validates and atomically writes settings. Returns the stored value.
    ///
    /// Refused with [`WriteErrorKind::Protected`] while the settings path holds
    /// a file that is not a valid settings document or cannot be read.
    pub fn save(&self, settings: Settings) -> Result<Settings, WriteError> {
        let settings = settings
            .validated()
            .map_err(|e| WriteError::new("invalid settings", e))?;
        self.ensure_replaceable()?;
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

    /// Only a missing file or a valid settings document may be replaced.
    fn ensure_replaceable(&self) -> Result<(), WriteError> {
        match fs::read(self.path()) {
            Ok(bytes) => match parse_document(&bytes) {
                Ok(_) => Ok(()),
                Err(_) => Err(WriteError::protected(
                    "the existing settings file is not usable and has not been preserved",
                )),
            },
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(WriteError::protected(format!(
                "the existing settings file could not be read: {error}"
            ))),
        }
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
        let millis = (self.clock)();
        for attempt in 0..PRESERVE_ATTEMPTS {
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
    use super::super::model::{
        AvatarSettings, AxisValues, CalibrationSettings, CameraSettings, ThemePreference,
        TrackingMode, TrackingSettings,
    };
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
            camera: CameraSettings {
                index: 3,
                width: 1280,
                height: 720,
                fps: 29.97,
            },
            calibration: CalibrationSettings {
                center: AxisValues {
                    x: -0.123456,
                    y: 0.30000000000000004,
                    z: 1.0,
                },
                ..defaults.calibration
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
        assert!(outcome.writable, "a preserved file no longer blocks writes");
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
        assert!(outcome.writable);
        assert!(!dir.0.exists(), "loading must not create files");
    }

    #[test]
    fn missing_file_then_save_creates_settings() {
        let dir = TestDir::new("first-run");
        let store = SettingsStore::new(&dir.0);
        assert!(store.load().writable);
        assert_eq!(store.save(customized()).unwrap(), customized());
        let outcome = store.load();
        assert_eq!(outcome.source, LoadSource::File);
        assert_eq!(outcome.settings, customized());
        assert!(outcome.writable);
    }

    const FIXED_MILLIS: u128 = 1_700_000_000_000;

    /// A store whose preservation always fails: its clock is fixed and every
    /// candidate name is already taken by a directory. Deterministic and
    /// independent of file permissions.
    fn store_that_cannot_preserve(dir: &TestDir) -> SettingsStore {
        for attempt in 0..PRESERVE_ATTEMPTS {
            let name = if attempt == 0 {
                format!("settings.rejected-{FIXED_MILLIS}.json")
            } else {
                format!("settings.rejected-{FIXED_MILLIS}-{attempt}.json")
            };
            fs::create_dir(dir.0.join(name)).unwrap();
        }
        SettingsStore::with_clock(&dir.0, || FIXED_MILLIS)
    }

    fn assert_unpreserved_file_is_protected(original: &[u8], expected: LoadIssueCode) {
        let dir = TestDir::create("unpreserved");
        let store = store_that_cannot_preserve(&dir);
        fs::write(store.path(), original).unwrap();
        let entries_before = dir.entries();

        let outcome = store.load();
        assert_eq!(outcome.settings, Settings::default());
        assert_eq!(outcome.source, LoadSource::Defaults);
        assert!(!outcome.writable);
        let issue = outcome.issue.expect("issue reported");
        assert_eq!(issue.code, expected, "detail: {}", issue.detail);
        assert_eq!(issue.preserved_as, None);
        assert!(issue.detail.contains("could not preserve"));

        let error = store.save(customized()).unwrap_err();
        assert_eq!(error.kind(), WriteErrorKind::Protected);
        let error = store.reset().unwrap_err();
        assert_eq!(error.kind(), WriteErrorKind::Protected);

        // Byte-for-byte unchanged, and no temporary or extra files.
        assert_eq!(fs::read(store.path()).unwrap(), original);
        assert_eq!(dir.entries(), entries_before);

        // Still protected on the next launch while preservation keeps failing.
        assert!(
            !SettingsStore::with_clock(&dir.0, || FIXED_MILLIS)
                .load()
                .writable
        );
        assert_eq!(fs::read(store.path()).unwrap(), original);
    }

    #[test]
    fn preservation_failure_blocks_save_and_reset_and_keeps_the_file() {
        assert_unpreserved_file_is_protected(b"{ not json \xff", LoadIssueCode::Malformed);
        assert_unpreserved_file_is_protected(
            br#"{"schemaVersion":3,"settings":{}}"#,
            LoadIssueCode::UnsupportedVersion,
        );
        assert_unpreserved_file_is_protected(
            br#"{"schemaVersion":1,"settings":{}}"#,
            LoadIssueCode::Invalid,
        );
        let mut value = serde_json::to_value(SettingsDocument::new(Settings::default())).unwrap();
        value["settings"]["tracking"]["smoothing"] = serde_json::json!(500);
        assert_unpreserved_file_is_protected(value.to_string().as_bytes(), LoadIssueCode::Invalid);
    }

    #[test]
    fn successful_preservation_then_save_writes_normally() {
        let dir = TestDir::create("preserved-then-save");
        let store = SettingsStore::with_clock(&dir.0, || FIXED_MILLIS);
        fs::write(store.path(), b"{ broken").unwrap();
        let outcome = store.load();
        assert!(outcome.writable);
        let preserved = format!("settings.rejected-{FIXED_MILLIS}.json");
        assert_eq!(outcome.issue.unwrap().preserved_as, Some(preserved.clone()));

        assert_eq!(store.save(customized()).unwrap(), customized());
        assert_eq!(store.load().settings, customized());
        assert_eq!(fs::read(dir.0.join(&preserved)).unwrap(), b"{ broken");
        assert_eq!(
            dir.entries(),
            vec![SETTINGS_FILE_NAME.to_owned(), preserved]
        );
    }

    #[test]
    fn save_never_replaces_an_unusable_file_even_without_a_prior_load() {
        let dir = TestDir::new("changed-outside");
        let store = SettingsStore::new(&dir.0);
        store.save(customized()).unwrap();
        // The file is damaged outside the app after it was loaded.
        fs::write(store.path(), b"garbage").unwrap();
        assert_eq!(
            store.save(Settings::default()).unwrap_err().kind(),
            WriteErrorKind::Protected
        );
        assert_eq!(store.reset().unwrap_err().kind(), WriteErrorKind::Protected);
        assert_eq!(fs::read(store.path()).unwrap(), b"garbage");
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
        // 4294967297 is 1 in the low 32 bits.
        for version in ["3", "0", "4294967297"] {
            assert_rejected(
                &format!(r#"{{"schemaVersion":{version},"settings":{{}}}}"#),
                LoadIssueCode::UnsupportedVersion,
            );
        }
        // A future document is not read, however familiar its contents look.
        let mut value = serde_json::to_value(SettingsDocument::new(customized())).unwrap();
        value["schemaVersion"] = serde_json::json!(SCHEMA_VERSION + 1);
        assert_rejected(&value.to_string(), LoadIssueCode::UnsupportedVersion);
    }

    /// What [`customized_v1`] migrates to.
    fn migrated_v1() -> Settings {
        let defaults = Settings::default();
        Settings {
            camera: defaults.camera,
            calibration: defaults.calibration,
            ..customized()
        }
    }

    /// The settings file of a version 1 installation, with the version 1
    /// preferences of [`customized`].
    fn customized_v1() -> String {
        let mut value: Value = serde_json::from_str(include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../fixtures/settings/default-settings.v1.json"
        )))
        .unwrap();
        let settings = &mut value["settings"];
        settings["theme"] = serde_json::json!("light");
        settings["tracking"]["mode"] = serde_json::json!("faceUpperBody");
        settings["tracking"]["smoothing"] = serde_json::json!(10);
        settings["avatar"]["color"] = serde_json::json!("#112233");
        value.to_string()
    }

    #[test]
    fn a_version_1_file_is_migrated_on_load_and_replaced_only_by_a_save() {
        let dir = TestDir::create("migrate");
        let store = SettingsStore::new(&dir.0);
        let original = customized_v1();
        fs::write(store.path(), &original).unwrap();

        // Loading keeps every preference, reports no issue and writes nothing.
        for _ in 0..2 {
            let outcome = store.load();
            assert_eq!(outcome.settings, migrated_v1());
            assert_eq!(outcome.source, LoadSource::File);
            assert_eq!(outcome.issue, None);
            assert!(outcome.writable);
            assert_eq!(fs::read_to_string(store.path()).unwrap(), original);
            assert_eq!(dir.entries(), vec![SETTINGS_FILE_NAME.to_owned()]);
        }

        // The next save writes a version 2 document, which a restart reads.
        store.save(customized()).unwrap();
        let value: Value = serde_json::from_slice(&fs::read(store.path()).unwrap()).unwrap();
        assert_eq!(value["schemaVersion"], 2);
        let outcome = SettingsStore::new(&dir.0).load();
        assert_eq!(outcome.settings, customized());
        assert_eq!(outcome.source, LoadSource::File);
        assert_eq!(dir.entries(), vec![SETTINGS_FILE_NAME.to_owned()]);
    }

    #[test]
    fn a_version_1_file_can_be_reset() {
        let dir = TestDir::create("migrate-reset");
        let store = SettingsStore::new(&dir.0);
        fs::write(store.path(), customized_v1()).unwrap();
        assert_eq!(store.reset().unwrap(), Settings::default());
        let outcome = store.load();
        assert_eq!(outcome.source, LoadSource::File);
        assert_eq!(outcome.settings, Settings::default());
    }

    #[test]
    fn a_failed_write_after_a_migration_keeps_the_version_1_file() {
        let dir = TestDir::create("migrate-failed-write");
        let store = SettingsStore::new(&dir.0);
        let original = customized_v1();
        fs::write(store.path(), &original).unwrap();
        let migrated = store.load().settings;

        // An invalid edit is refused before the file is touched.
        let mut invalid = migrated.clone();
        invalid.camera.width = 0;
        assert!(store.save(invalid).is_err());
        assert_eq!(fs::read_to_string(store.path()).unwrap(), original);

        // The temporary file cannot be created: its next names are taken. The
        // counter is shared with concurrent tests, so a wide range is taken.
        let next = TEMP_COUNTER.load(Ordering::Relaxed);
        for n in next..next + 2_000 {
            let name = format!("{SETTINGS_FILE_NAME}.{}.{n}.tmp", std::process::id());
            fs::create_dir(dir.0.join(name)).unwrap();
        }
        let error = store.save(migrated.clone()).unwrap_err();
        assert_eq!(error.kind(), WriteErrorKind::Failed);
        assert_eq!(fs::read_to_string(store.path()).unwrap(), original);
        assert_eq!(store.load().settings, migrated);
    }

    #[test]
    fn invalid_version_1_files_are_preserved_and_defaults_used() {
        let mut value: Value = serde_json::from_str(&customized_v1()).unwrap();
        value["settings"]["tracking"]["smoothing"] = serde_json::json!(500);
        assert_rejected(&value.to_string(), LoadIssueCode::Invalid);
        assert_rejected(
            r#"{"schemaVersion":1,"settings":{}}"#,
            LoadIssueCode::Invalid,
        );
        // Version 1 never had the sections of version 2.
        let mut value = serde_json::to_value(SettingsDocument::new(Settings::default())).unwrap();
        value["schemaVersion"] = serde_json::json!(1);
        assert_rejected(&value.to_string(), LoadIssueCode::Invalid);
    }

    #[test]
    fn invalid_values_are_preserved_and_defaults_used() {
        let mut value = serde_json::to_value(SettingsDocument::new(Settings::default())).unwrap();
        value["settings"]["tracking"]["smoothing"] = serde_json::json!(500);
        assert_rejected(&value.to_string(), LoadIssueCode::Invalid);
        assert_rejected(
            r#"{"schemaVersion":2,"settings":{}}"#,
            LoadIssueCode::Invalid,
        );
        let mut value = serde_json::to_value(SettingsDocument::new(Settings::default())).unwrap();
        value["settings"]["camera"]["index"] = serde_json::json!(17);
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
        assert!(!outcome.writable);
        let issue = outcome.issue.unwrap();
        assert_eq!(issue.code, LoadIssueCode::ReadFailed);
        assert_eq!(issue.preserved_as, None);
        assert_eq!(
            store.save(customized()).unwrap_err().kind(),
            WriteErrorKind::Protected
        );
        assert_eq!(store.reset().unwrap_err().kind(), WriteErrorKind::Protected);
        assert!(store.path().is_dir());
        assert_eq!(fs::read_dir(store.path()).unwrap().count(), 0);
    }
}
