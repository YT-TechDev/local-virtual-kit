//! Typed, versioned LVK Studio settings.
//!
//! This module is independent of Tauri. Validation happens here so that every
//! value that reaches the settings file, or is returned to the frontend, has
//! passed the same checks.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fmt;

/// Version of the on-disk settings document. Increase it only together with
/// an explicit migration; older or newer documents are never guessed at.
pub const SCHEMA_VERSION: u32 = 1;

pub const PERCENT_MAX: u8 = 100;
pub const PREVIEW_FPS_VALUES: [u16; 2] = [30, 60];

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

/// User preferences. Runtime session state (such as a running simulation) is
/// deliberately not part of this type and is never persisted.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Settings {
    pub language: LanguagePreference,
    pub theme: ThemePreference,
    pub tracking: TrackingSettings,
    pub avatar: AvatarSettings,
    pub output: OutputSettings,
    pub performance: PerformanceSettings,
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
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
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

impl Settings {
    /// Parses and validates untrusted settings (frontend input or file
    /// contents). Unknown fields, unknown enum values, missing fields and
    /// out-of-range values are rejected; nothing is silently coerced except
    /// the color's letter case.
    pub fn from_value(value: Value) -> Result<Self, ValidationError> {
        let settings: Settings = serde_json::from_value(value)
            .map_err(|error| ValidationError::new(error.to_string()))?;
        settings.validated()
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

    const DEFAULT_FIXTURE: &str = include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../fixtures/settings/default-settings.v1.json"
    ));

    fn default_value() -> Value {
        serde_json::to_value(Settings::default()).unwrap()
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
        let fixture: Value = serde_json::from_str(DEFAULT_FIXTURE).unwrap();
        let document = serde_json::to_value(SettingsDocument::new(Settings::default())).unwrap();
        assert_eq!(document, fixture);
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
