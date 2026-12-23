//! Typed, versioned LVK Studio settings.
//!
//! This module is independent of Tauri. Validation happens here so that every
//! value that reaches the settings file, or is returned to the frontend, has
//! passed the same checks.

use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::Value;
use std::fmt;
use std::ops::RangeInclusive;

/// Version of the on-disk settings document. Increase it only together with
/// an explicit migration; older or newer documents are never guessed at.
pub const SCHEMA_VERSION: u32 = 2;

/// The one older version that is migrated ([`Settings::from_v1_value`]).
pub const SCHEMA_VERSION_1: u32 = 1;

pub const PERCENT_MAX: u8 = 100;
pub const PREVIEW_FPS_VALUES: [u16; 2] = [30, 60];

/// Bounds of the requested camera capture: those of Native Core's own option
/// parser (`native/tracker-core/src/main.cpp`) and of the Electron route.
pub const CAMERA_INDEX_MAX: u8 = 16;
pub const CAMERA_WIDTH_MAX: u16 = 7680;
pub const CAMERA_HEIGHT_MAX: u16 = 4320;
pub const CAMERA_FPS_RANGE: RangeInclusive<f64> = 1.0..=240.0;

/// Bounds of the face-following calibration, as in the Web Preview
/// (`apps/web-preview/src/motion/faceFollowingCalibration.ts`).
pub const CALIBRATION_CENTER_RANGE: RangeInclusive<f64> = -1.0..=1.0;
pub const CALIBRATION_SENSITIVITY_RANGE: RangeInclusive<f64> = 0.0..=8.0;
pub const CALIBRATION_DEADZONE_RANGE: RangeInclusive<f64> = 0.0..=0.45;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LanguagePreference {
    System,
    En,
    Ja,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ThemePreference {
    System,
    Dark,
    Light,
}

/// Simulated tracking mode. Face is the default; Face + Upper Body remains
/// experimental. No real tracking is attached to this value in this build.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TrackingMode {
    Face,
    FaceUpperBody,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum StageBackground {
    Slate,
    Black,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum OutputResolution {
    #[serde(rename = "1920x1080")]
    Landscape1080,
    #[serde(rename = "1280x720")]
    Landscape720,
    #[serde(rename = "1080x1080")]
    Square1080,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum OutputBackground {
    Transparent,
    Solid,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TrackingSettings {
    pub mode: TrackingMode,
    /// 0..=100
    pub smoothing: u8,
    /// 0..=100
    pub amplitude: u8,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AvatarSettings {
    /// `#rrggbb`, stored in lowercase.
    pub color: String,
    pub grid: bool,
    pub stage: StageBackground,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OutputSettings {
    pub resolution: OutputResolution,
    pub background: OutputBackground,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PerformanceSettings {
    /// One of [`PREVIEW_FPS_VALUES`].
    pub preview_fps: u16,
}

/// What the camera routes of Native Core ask the camera for. The camera may
/// deliver something else; nothing here is a measured or supported value.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CameraSettings {
    /// 0..=[`CAMERA_INDEX_MAX`]
    pub index: u8,
    /// 1..=[`CAMERA_WIDTH_MAX`]
    pub width: u16,
    /// 1..=[`CAMERA_HEIGHT_MAX`]
    pub height: u16,
    /// Finite, within [`CAMERA_FPS_RANGE`].
    pub fps: f64,
}

impl Default for CameraSettings {
    fn default() -> Self {
        Self {
            index: 0,
            width: 640,
            height: 480,
            fps: 60.0,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AxisValues {
    pub x: f64,
    pub y: f64,
    pub z: f64,
}

/// Calibration of the avatar's root position in LVK Studio. It is applied by
/// the renderer only; tracking, MotionFrames and the OBS output never see it.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CalibrationSettings {
    /// The normalized face position that counts as neutral.
    pub center: AxisValues,
    pub sensitivity: AxisValues,
    pub deadzone: AxisValues,
}

impl Default for CalibrationSettings {
    fn default() -> Self {
        let zero = AxisValues {
            x: 0.0,
            y: 0.0,
            z: 0.0,
        };
        Self {
            center: zero,
            sensitivity: AxisValues {
                x: 3.2,
                y: 2.4,
                z: 0.9,
            },
            deadzone: zero,
        }
    }
}

/// User preferences. Runtime session state (such as a running simulation) is
/// deliberately not part of this type and is never persisted.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Settings {
    pub language: LanguagePreference,
    pub theme: ThemePreference,
    pub tracking: TrackingSettings,
    pub camera: CameraSettings,
    pub calibration: CalibrationSettings,
    pub avatar: AvatarSettings,
    pub output: OutputSettings,
    pub performance: PerformanceSettings,
}

/// The settings of schema version 1, exactly as that version defined them. The
/// section types are shared because version 2 did not change them; a later
/// change to one of them needs a copy of the old type here.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SettingsV1 {
    language: LanguagePreference,
    theme: ThemePreference,
    tracking: TrackingSettings,
    avatar: AvatarSettings,
    output: OutputSettings,
    performance: PerformanceSettings,
}

impl From<SettingsV1> for Settings {
    fn from(v1: SettingsV1) -> Self {
        Self {
            language: v1.language,
            theme: v1.theme,
            tracking: v1.tracking,
            camera: CameraSettings::default(),
            calibration: CalibrationSettings::default(),
            avatar: v1.avatar,
            output: v1.output,
            performance: v1.performance,
        }
    }
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            language: LanguagePreference::System,
            theme: ThemePreference::Dark,
            tracking: TrackingSettings {
                mode: TrackingMode::Face,
                smoothing: 65,
                amplitude: 75,
            },
            camera: CameraSettings::default(),
            calibration: CalibrationSettings::default(),
            avatar: AvatarSettings {
                color: "#7774e8".to_owned(),
                grid: true,
                stage: StageBackground::Slate,
            },
            output: OutputSettings {
                resolution: OutputResolution::Landscape1080,
                background: OutputBackground::Transparent,
            },
            performance: PerformanceSettings { preview_fps: 60 },
        }
    }
}

/// The on-disk document: a schema version and the settings.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SettingsDocument {
    pub schema_version: u32,
    pub settings: Settings,
}

impl SettingsDocument {
    pub fn new(settings: Settings) -> Self {
        Self {
            schema_version: SCHEMA_VERSION,
            settings,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidationError {
    message: String,
}

impl ValidationError {
    fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }

    pub fn message(&self) -> &str {
        &self.message
    }
}

impl fmt::Display for ValidationError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for ValidationError {}

fn is_hex_color(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 7 && bytes[0] == b'#' && bytes[1..].iter().all(u8::is_ascii_hexdigit)
}

/// A number that is not finite is in no range.
fn check_range(name: &str, value: f64, range: &RangeInclusive<f64>) -> Result<(), ValidationError> {
    if range.contains(&value) {
        return Ok(());
    }
    Err(ValidationError::new(format!(
        "{name} must be {}..={}",
        range.start(),
        range.end()
    )))
}

/// Settings hold no lists, but serde would read one as a section's fields in
/// their order.
fn contains_list(value: &Value) -> bool {
    match value {
        Value::Array(_) => true,
        Value::Object(fields) => fields.values().any(contains_list),
        _ => false,
    }
}

fn parse<T: DeserializeOwned>(value: Value) -> Result<T, ValidationError> {
    if contains_list(&value) {
        return Err(ValidationError::new("settings must not contain a list"));
    }
    serde_json::from_value(value).map_err(|error| ValidationError::new(error.to_string()))
}

impl CameraSettings {
    /// Parses and validates untrusted values. Nothing is rounded, clamped or
    /// filled in.
    pub fn from_value(value: Value) -> Result<Self, ValidationError> {
        parse::<Self>(value)?.validated()
    }

    fn validated(self) -> Result<Self, ValidationError> {
        if self.index > CAMERA_INDEX_MAX {
            return Err(ValidationError::new(format!(
                "camera.index must be 0..={CAMERA_INDEX_MAX}"
            )));
        }
        if !(1..=CAMERA_WIDTH_MAX).contains(&self.width) {
            return Err(ValidationError::new(format!(
                "camera.width must be 1..={CAMERA_WIDTH_MAX}"
            )));
        }
        if !(1..=CAMERA_HEIGHT_MAX).contains(&self.height) {
            return Err(ValidationError::new(format!(
                "camera.height must be 1..={CAMERA_HEIGHT_MAX}"
            )));
        }
        check_range("camera.fps", self.fps, &CAMERA_FPS_RANGE)?;
        Ok(self)
    }
}

impl CalibrationSettings {
    fn validated(self) -> Result<Self, ValidationError> {
        for (name, axes, range) in [
            ("center", self.center, CALIBRATION_CENTER_RANGE),
            (
                "sensitivity",
                self.sensitivity,
                CALIBRATION_SENSITIVITY_RANGE,
            ),
            ("deadzone", self.deadzone, CALIBRATION_DEADZONE_RANGE),
        ] {
            for (axis, value) in [("x", axes.x), ("y", axes.y), ("z", axes.z)] {
                check_range(&format!("calibration.{name}.{axis}"), value, &range)?;
            }
        }
        Ok(self)
    }
}

impl Settings {
    /// Parses and validates untrusted settings (frontend input or file
    /// contents). Unknown fields, unknown enum values, missing fields and
    /// out-of-range values are rejected; nothing is silently coerced except
    /// the color's letter case.
    pub fn from_value(value: Value) -> Result<Self, ValidationError> {
        parse::<Self>(value)?.validated()
    }

    /// Migrates the settings of a version 1 document: they are checked as
    /// strictly as version 1 did, kept, and completed with the defaults of
    /// what version 2 added.
    pub fn from_v1_value(value: Value) -> Result<Self, ValidationError> {
        Self::from(parse::<SettingsV1>(value)?).validated()
    }

    /// Checks the ranges serde cannot express and normalizes the color.
    pub fn validated(mut self) -> Result<Self, ValidationError> {
        if self.tracking.smoothing > PERCENT_MAX {
            return Err(ValidationError::new(format!(
                "tracking.smoothing must be 0..={PERCENT_MAX}"
            )));
        }
        if self.tracking.amplitude > PERCENT_MAX {
            return Err(ValidationError::new(format!(
                "tracking.amplitude must be 0..={PERCENT_MAX}"
            )));
        }
        if !is_hex_color(&self.avatar.color) {
            return Err(ValidationError::new("avatar.color must be #rrggbb"));
        }
        self.avatar.color.make_ascii_lowercase();
        self.camera.validated()?;
        self.calibration.validated()?;
        if !PREVIEW_FPS_VALUES.contains(&self.performance.preview_fps) {
            return Err(ValidationError::new(
                "performance.previewFps must be 30 or 60",
            ));
        }
        Ok(self)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const V1_FIXTURE: &str = include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../fixtures/settings/default-settings.v1.json"
    ));
    const V2_FIXTURE: &str = include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../fixtures/settings/default-settings.v2.json"
    ));
    const VECTORS: &str = include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../fixtures/settings/settings-vectors.json"
    ));

    fn default_value() -> Value {
        serde_json::to_value(Settings::default()).unwrap()
    }

    fn default_v1_value() -> Value {
        let mut document: Value = serde_json::from_str(V1_FIXTURE).unwrap();
        document["settings"].take()
    }

    /// The cases of one list of the shared vectors: a name and the patched
    /// settings.
    fn vectors(version: &str, list: &str, defaults: &Value) -> Vec<(String, Value)> {
        let vectors: Value = serde_json::from_str(VECTORS).unwrap();
        let cases = vectors[version][list].as_array().unwrap();
        assert!(!cases.is_empty());
        cases
            .iter()
            .map(|case| {
                let name = case["name"].as_str().unwrap().to_owned();
                (name, patched(defaults, case))
            })
            .collect()
    }

    /// Applies the `set` and `remove` entries of a shared vector.
    fn patched(defaults: &Value, case: &Value) -> Value {
        /// The object that holds the last key of a dotted path, and that key.
        fn holder<'a, 'p>(
            value: &'a mut Value,
            path: &'p str,
        ) -> (&'a mut serde_json::Map<String, Value>, &'p str) {
            let mut keys = path.split('.');
            let last = keys.next_back().unwrap();
            let holder = keys.fold(value, |holder, key| holder.get_mut(key).unwrap());
            (holder.as_object_mut().unwrap(), last)
        }

        let mut value = defaults.clone();
        for (path, new) in case["set"].as_object().into_iter().flatten() {
            let (object, key) = holder(&mut value, path);
            object.insert(key.to_owned(), new.clone());
        }
        for path in case["remove"].as_array().into_iter().flatten() {
            let (object, key) = holder(&mut value, path.as_str().unwrap());
            assert!(object.remove(key).is_some());
        }
        value
    }

    #[test]
    fn defaults_are_valid_and_deterministic() {
        let defaults = Settings::default();
        assert_eq!(defaults.clone().validated().unwrap(), defaults);
        assert_eq!(defaults, Settings::default());
        assert_eq!(defaults.tracking.mode, TrackingMode::Face);
    }

    #[test]
    fn default_document_matches_shared_fixture() {
        let fixture: Value = serde_json::from_str(V2_FIXTURE).unwrap();
        let document = serde_json::to_value(SettingsDocument::new(Settings::default())).unwrap();
        assert_eq!(document, fixture);
    }

    #[test]
    fn shared_vectors_are_accepted_and_rejected_as_in_typescript() {
        for (name, value) in vectors("v2", "valid", &default_value()) {
            let parsed = Settings::from_value(value.clone())
                .unwrap_or_else(|e| panic!("rejected: {name}: {e}"));
            // Through text, as the file and the IPC do it: nothing is rounded.
            let text = serde_json::to_string(&parsed).unwrap();
            let reparsed = Settings::from_value(serde_json::from_str(&text).unwrap()).unwrap();
            assert_eq!(reparsed, parsed, "{name}");
            assert_eq!(
                Settings::from_value(value).unwrap(),
                reparsed,
                "changed: {name}"
            );
        }
        for (name, value) in vectors("v2", "invalid", &default_value()) {
            assert!(Settings::from_value(value).is_err(), "accepted: {name}");
        }
    }

    #[test]
    fn version_1_settings_migrate_with_every_preference_and_the_new_defaults() {
        let migrated = vectors("v1", "migrates", &default_v1_value());
        let expected = vectors("v1", "migrates", &default_value());
        for ((name, v1), (_, v2)) in migrated.into_iter().zip(expected) {
            let settings =
                Settings::from_v1_value(v1).unwrap_or_else(|e| panic!("rejected: {name}: {e}"));
            assert_eq!(serde_json::to_value(&settings).unwrap(), v2, "{name}");
            assert_eq!(settings.camera, CameraSettings::default());
            assert_eq!(settings.calibration, CalibrationSettings::default());
        }
    }

    #[test]
    fn invalid_version_1_settings_are_not_migrated() {
        for (name, value) in vectors("v1", "rejects", &default_v1_value()) {
            assert!(Settings::from_v1_value(value).is_err(), "migrated: {name}");
        }
        // Neither version is read as the other one.
        assert!(Settings::from_v1_value(default_value()).is_err());
        assert!(Settings::from_value(default_v1_value()).is_err());
    }

    #[test]
    fn numbers_that_json_cannot_carry_are_out_of_range() {
        for bad in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
            let mut settings = Settings::default();
            settings.camera.fps = bad;
            assert!(settings.validated().is_err());
            for set in [
                |c: &mut CalibrationSettings, v| c.center.x = v,
                |c: &mut CalibrationSettings, v| c.sensitivity.y = v,
                |c: &mut CalibrationSettings, v| c.deadzone.z = v,
            ] {
                let mut settings = Settings::default();
                set(&mut settings.calibration, bad);
                assert!(settings.validated().is_err());
            }
        }
    }

    #[test]
    fn wire_format_uses_stable_identifiers() {
        let value = default_value();
        assert_eq!(value["language"], "system");
        assert_eq!(value["theme"], "dark");
        assert_eq!(value["tracking"]["mode"], "face");
        assert_eq!(value["output"]["resolution"], "1920x1080");
        assert_eq!(value["performance"]["previewFps"], 60);

        let mut upper = default_value();
        upper["tracking"]["mode"] = json!("faceUpperBody");
        let parsed = Settings::from_value(upper).unwrap();
        assert_eq!(parsed.tracking.mode, TrackingMode::FaceUpperBody);
    }

    #[test]
    fn round_trips_every_enum_value() {
        let mut value = default_value();
        value["language"] = json!("ja");
        value["theme"] = json!("light");
        value["avatar"]["stage"] = json!("black");
        value["output"]["resolution"] = json!("1080x1080");
        value["output"]["background"] = json!("solid");
        value["performance"]["previewFps"] = json!(30);
        let parsed = Settings::from_value(value.clone()).unwrap();
        assert_eq!(serde_json::to_value(parsed).unwrap(), value);
    }

    #[test]
    fn accepts_range_boundaries() {
        let mut value = default_value();
        value["tracking"]["smoothing"] = json!(0);
        value["tracking"]["amplitude"] = json!(100);
        assert!(Settings::from_value(value).is_ok());
    }

    #[test]
    fn normalizes_color_case() {
        let mut value = default_value();
        value["avatar"]["color"] = json!("#AABBCC");
        assert_eq!(Settings::from_value(value).unwrap().avatar.color, "#aabbcc");
    }

    #[test]
    fn rejects_invalid_values() {
        type Mutation = Box<dyn Fn(&mut Value)>;
        let cases: Vec<(&str, Mutation)> = vec![
            (
                "smoothing > 100",
                Box::new(|v| v["tracking"]["smoothing"] = json!(101)),
            ),
            (
                "amplitude > 100",
                Box::new(|v| v["tracking"]["amplitude"] = json!(250)),
            ),
            (
                "negative",
                Box::new(|v| v["tracking"]["smoothing"] = json!(-1)),
            ),
            (
                "fractional",
                Box::new(|v| v["tracking"]["smoothing"] = json!(10.5)),
            ),
            (
                "string number",
                Box::new(|v| v["tracking"]["amplitude"] = json!("50")),
            ),
            (
                "fps 45",
                Box::new(|v| v["performance"]["previewFps"] = json!(45)),
            ),
            (
                "short color",
                Box::new(|v| v["avatar"]["color"] = json!("#abc")),
            ),
            (
                "named color",
                Box::new(|v| v["avatar"]["color"] = json!("indigo")),
            ),
            (
                "css injection",
                Box::new(|v| v["avatar"]["color"] = json!("#aabbcc;x")),
            ),
            (
                "unknown language",
                Box::new(|v| v["language"] = json!("de")),
            ),
            ("unknown theme", Box::new(|v| v["theme"] = json!("sepia"))),
            (
                "unknown mode",
                Box::new(|v| v["tracking"]["mode"] = json!("fullBody")),
            ),
            (
                "legacy resolution",
                Box::new(|v| v["output"]["resolution"] = json!("1920\u{d7}1080")),
            ),
            (
                "grid not bool",
                Box::new(|v| v["avatar"]["grid"] = json!(1)),
            ),
            ("unknown field", Box::new(|v| v["running"] = json!(true))),
            (
                "unknown nested field",
                Box::new(|v| v["tracking"]["session"] = json!("x")),
            ),
            (
                "missing field",
                Box::new(|v| {
                    v.as_object_mut().unwrap().remove("theme");
                }),
            ),
            ("not an object", Box::new(|v| *v = json!([1, 2]))),
        ];
        for (name, mutate) in cases {
            let mut value = default_value();
            mutate(&mut value);
            assert!(Settings::from_value(value).is_err(), "accepted: {name}");
        }
    }
}
