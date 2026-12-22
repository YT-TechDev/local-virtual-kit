//! Native MotionFrame v1 and v2 acceptance and explicit public-field
//! projection.
//!
//! This mirrors the shared contract in `packages/motion-protocol`
//! (`parsePublicMotionFrameText`, `isMotionFrame`, `isMotionFrameV2` and the
//! canonical projections) for one producer session, whose schema version is
//! fixed before it starts (`route.rs`):
//!
//! 1. Text above [`PUBLIC_MOTION_FRAME_MAX_BYTES`] UTF-8 bytes is rejected
//!    before JSON parsing.
//! 2. JSON is parsed (duplicate keys keep the last value, as `JSON.parse`).
//! 3. `schemaVersion` must equal the session's version as a number. Every
//!    other value, the other known version included, is an unsupported
//!    version: a frame is never up- or downgraded.
//! 4. v1 is validated with the existing lenient rules: unknown properties
//!    are allowed at every level and removed by the projection. v2 needs
//!    exactly the public keys at every level and a valid `upperBody` region
//!    (`MOTION_PROTOCOL.md` §10.3). The Face fields have the same numeric
//!    domain in both versions.
//! 5. After successful validation, `source` must be `"native"`.
//!
//! Only a newly built [`NativeMotionFrame`] leaves this module; the parsed
//! JSON value and the raw text never do. Rejection reasons are fixed codes
//! and never contain input. `fixtures/motion-frames/native-v1-vectors.json`
//! and `native-v2-vectors.json` hold the vectors that both this module and
//! the frontend's shared parser must classify identically.

use serde::Serialize;
use serde_json::{Map, Value};

/// Maximum UTF-8 byte length of one public MotionFrame text.
pub const PUBLIC_MOTION_FRAME_MAX_BYTES: usize = 2048;

/// Maximum public `upperBody.ageMs` value (inclusive).
pub const PUBLIC_MAX_OBSERVATION_AGE_MS: u64 = 400;

/// `Number.MAX_SAFE_INTEGER`, the upper bound of `observationId`.
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

/// V-DIR: allowed difference of a direction's norm from 1.
const DIRECTION_NORM_TOLERANCE: f64 = 1e-3;

/// The public MotionFrame schema version of one producer session.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MotionFrameVersion {
    V1,
    /// Consumer support only. No production route selects it, which this
    /// expectation makes the compiler check: constructing it outside tests
    /// is reported as an unfulfilled lint expectation.
    #[cfg_attr(
        not(test),
        expect(dead_code, reason = "no production route emits MotionFrame v2")
    )]
    V2,
}

impl MotionFrameVersion {
    const fn number(self) -> u8 {
        match self {
            Self::V1 => 1,
            Self::V2 => 2,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum RejectReason {
    TooLarge,
    InvalidJson,
    UnsupportedVersion,
    InvalidFrame,
    NonNativeSource,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TrackingStatus {
    NotStarted,
    Tracking,
    Lost,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct Vector2 {
    pub x: f64,
    pub y: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct Vector3 {
    pub x: f64,
    pub y: f64,
    pub z: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct EulerRotation {
    pub pitch: f64,
    pub yaw: f64,
    pub roll: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct TrackingQuality {
    pub status: TrackingStatus,
    pub confidence: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct FacePose {
    pub position: Vector3,
    pub rotation: EulerRotation,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EyeState {
    pub left_open: f64,
    pub right_open: f64,
    pub gaze: Vector2,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct MouthState {
    pub open: f64,
    pub smile: f64,
}

/// Validated unit directions in Camera Frame C, by anatomical side. A part
/// that was not observed is absent, never a placeholder value.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpperBodyParts {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shoulder_line: Option<Vector3>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub left_upper_arm: Option<Vector3>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub left_forearm: Option<Vector3>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub right_upper_arm: Option<Vector3>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub right_forearm: Option<Vector3>,
}

/// The public v2 `upperBody` region. Serializes with the canonical key order
/// `state, observationId, ageMs, parts`.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(
    tag = "state",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum UpperBodyRegion {
    Observed {
        observation_id: u64,
        age_ms: u64,
        parts: UpperBodyParts,
    },
    Partial {
        observation_id: u64,
        age_ms: u64,
        parts: UpperBodyParts,
    },
    NoDetection {
        observation_id: u64,
        age_ms: u64,
    },
    Unobserved,
    Unavailable,
    Failed,
}

/// Canonical projection of an accepted native frame. Serializes with the
/// canonical key order `schemaVersion, timestampMs, source, tracking, face,
/// eyes, mouth` and, for v2 only, `upperBody`; `source` is always
/// `"native"`.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeMotionFrame {
    schema_version: u8,
    pub timestamp_ms: f64,
    source: &'static str,
    pub tracking: TrackingQuality,
    pub face: FacePose,
    pub eyes: EyeState,
    pub mouth: MouthState,
    /// Present exactly in a v2 frame.
    #[serde(skip_serializing_if = "Option::is_none")]
    upper_body: Option<UpperBodyRegion>,
}

impl NativeMotionFrame {
    /// The region as sent in this frame; `None` for v1. Whether it may be
    /// used is decided by `upper_body.rs`, never by this value alone.
    pub fn upper_body(&self) -> Option<UpperBodyRegion> {
        self.upper_body
    }
}

type Record = Map<String, Value>;

/// What a non-public key does to an object of the frame.
#[derive(Clone, Copy, PartialEq, Eq)]
enum OtherKeys {
    /// v1: tolerated, and dropped by the projection.
    Dropped,
    /// v2: the object must have exactly the public keys.
    Rejected,
}

/// The object at `value`, whose public keys are `keys`.
fn record<'a>(
    others: OtherKeys,
    value: Option<&'a Value>,
    keys: &[&str],
) -> Result<&'a Record, RejectReason> {
    let record = value
        .and_then(Value::as_object)
        .ok_or(RejectReason::InvalidFrame)?;
    if others == OtherKeys::Dropped || has_exact_keys(record, keys) {
        Ok(record)
    } else {
        Err(RejectReason::InvalidFrame)
    }
}

fn has_exact_keys(record: &Record, keys: &[&str]) -> bool {
    record.len() == keys.len() && keys.iter().all(|key| record.contains_key(*key))
}

fn number(value: Option<&Value>) -> Result<f64, RejectReason> {
    value
        .and_then(Value::as_f64)
        .filter(|number| number.is_finite())
        .ok_or(RejectReason::InvalidFrame)
}

/// An integral number in `min..=max`, however it is written (`5`, `5.0`).
fn integer(value: Option<&Value>, min: u64, max: u64) -> Result<u64, RejectReason> {
    let number = number(value)?;
    if number.fract() == 0.0 && number >= min as f64 && number <= max as f64 {
        Ok(number as u64)
    } else {
        Err(RejectReason::InvalidFrame)
    }
}

fn vector2(others: OtherKeys, value: Option<&Value>) -> Result<Vector2, RejectReason> {
    let value = record(others, value, &["x", "y"])?;
    Ok(Vector2 {
        x: number(value.get("x"))?,
        y: number(value.get("y"))?,
    })
}

fn vector3(others: OtherKeys, value: Option<&Value>) -> Result<Vector3, RejectReason> {
    let value = record(others, value, &["x", "y", "z"])?;
    Ok(Vector3 {
        x: number(value.get("x"))?,
        y: number(value.get("y"))?,
        z: number(value.get("z"))?,
    })
}

fn euler(others: OtherKeys, value: Option<&Value>) -> Result<EulerRotation, RejectReason> {
    let value = record(others, value, &["pitch", "yaw", "roll"])?;
    Ok(EulerRotation {
        pitch: number(value.get("pitch"))?,
        yaw: number(value.get("yaw"))?,
        roll: number(value.get("roll"))?,
    })
}

fn tracking_status(value: Option<&Value>) -> Result<TrackingStatus, RejectReason> {
    match value.and_then(Value::as_str) {
        Some("not_started") => Ok(TrackingStatus::NotStarted),
        Some("tracking") => Ok(TrackingStatus::Tracking),
        Some("lost") => Ok(TrackingStatus::Lost),
        _ => Err(RejectReason::InvalidFrame),
    }
}

/// V-DIR: components in `[-1, 1]` and a norm of 1 within the tolerance,
/// computed in the order of the shared validator.
fn direction(value: &Value) -> Result<Vector3, RejectReason> {
    let direction = vector3(OtherKeys::Rejected, Some(value))?;
    let Vector3 { x, y, z } = direction;
    let in_range = [x, y, z].iter().all(|c| (-1.0..=1.0).contains(c));
    let norm = (x * x + y * y + z * z).sqrt();
    if in_range && (norm - 1.0).abs() <= DIRECTION_NORM_TOLERANCE {
        Ok(direction)
    } else {
        Err(RejectReason::InvalidFrame)
    }
}

const UPPER_BODY_PART_NAMES: [&str; 5] = [
    "shoulderLine",
    "leftUpperArm",
    "leftForearm",
    "rightUpperArm",
    "rightForearm",
];

/// One to five known parts, with V-DIR, V-HEMI (the shoulder line points
/// toward +X) and V-DEP (a forearm needs its upper arm).
fn upper_body_parts(value: Option<&Value>) -> Result<(UpperBodyParts, usize), RejectReason> {
    let record = value
        .and_then(Value::as_object)
        .ok_or(RejectReason::InvalidFrame)?;
    let known = record
        .keys()
        .all(|key| UPPER_BODY_PART_NAMES.contains(&key.as_str()));
    let part = |name: &str| record.get(name).map(direction).transpose();
    let parts = UpperBodyParts {
        shoulder_line: part("shoulderLine")?,
        left_upper_arm: part("leftUpperArm")?,
        left_forearm: part("leftForearm")?,
        right_upper_arm: part("rightUpperArm")?,
        right_forearm: part("rightForearm")?,
    };
    let faces_camera = parts.shoulder_line.is_none_or(|line| line.x > 0.0);
    let attached = (parts.left_forearm.is_none() || parts.left_upper_arm.is_some())
        && (parts.right_forearm.is_none() || parts.right_upper_arm.is_some());
    if known && !record.is_empty() && faces_camera && attached {
        Ok((parts, record.len()))
    } else {
        Err(RejectReason::InvalidFrame)
    }
}

/// Validates the `upperBody` region of a v2 frame (`isUpperBodyRegion` of
/// the shared validator) and builds its projection.
fn upper_body_region(value: Option<&Value>) -> Result<UpperBodyRegion, RejectReason> {
    let state = value
        .and_then(|region| region.get("state"))
        .and_then(Value::as_str)
        .ok_or(RejectReason::InvalidFrame)?;
    let keys: &[&str] = match state {
        "observed" | "partial" => &["state", "observationId", "ageMs", "parts"],
        "no_detection" => &["state", "observationId", "ageMs"],
        _ => &["state"],
    };
    let region = record(OtherKeys::Rejected, value, keys)?;
    let observation_id = || integer(region.get("observationId"), 1, MAX_SAFE_INTEGER);
    let age_ms = || integer(region.get("ageMs"), 0, PUBLIC_MAX_OBSERVATION_AGE_MS);
    match state {
        "observed" | "partial" => {
            let (observation_id, age_ms) = (observation_id()?, age_ms()?);
            let (parts, count) = upper_body_parts(region.get("parts"))?;
            match (state, count == UPPER_BODY_PART_NAMES.len()) {
                ("observed", true) => Ok(UpperBodyRegion::Observed {
                    observation_id,
                    age_ms,
                    parts,
                }),
                ("partial", false) => Ok(UpperBodyRegion::Partial {
                    observation_id,
                    age_ms,
                    parts,
                }),
                _ => Err(RejectReason::InvalidFrame),
            }
        }
        "no_detection" => Ok(UpperBodyRegion::NoDetection {
            observation_id: observation_id()?,
            age_ms: age_ms()?,
        }),
        "unobserved" => Ok(UpperBodyRegion::Unobserved),
        "unavailable" => Ok(UpperBodyRegion::Unavailable),
        "failed" => Ok(UpperBodyRegion::Failed),
        _ => Err(RejectReason::InvalidFrame),
    }
}

const V2_FRAME_KEYS: [&str; 8] = [
    "schemaVersion",
    "timestampMs",
    "source",
    "tracking",
    "face",
    "eyes",
    "mouth",
    "upperBody",
];

/// Validates the frame's shape (`isMotionFrame` or `isMotionFrameV2`) and
/// builds the projection by reading allowlisted properties only. Both sources
/// pass this step.
fn project(
    version: MotionFrameVersion,
    frame: &Record,
) -> Result<(NativeMotionFrame, bool), RejectReason> {
    let (others, upper_body) = match version {
        MotionFrameVersion::V1 => (OtherKeys::Dropped, None),
        MotionFrameVersion::V2 => {
            if !has_exact_keys(frame, &V2_FRAME_KEYS) {
                return Err(RejectReason::InvalidFrame);
            }
            let region = upper_body_region(frame.get("upperBody"))?;
            (OtherKeys::Rejected, Some(region))
        }
    };
    let native = match frame.get("source").and_then(Value::as_str) {
        Some("native") => true,
        Some("dummy") => false,
        _ => return Err(RejectReason::InvalidFrame),
    };
    let timestamp_ms = number(frame.get("timestampMs"))?;
    let tracking = record(others, frame.get("tracking"), &["status", "confidence"])?;
    let tracking = TrackingQuality {
        status: tracking_status(tracking.get("status"))?,
        confidence: number(tracking.get("confidence"))?,
    };
    let face = record(others, frame.get("face"), &["position", "rotation"])?;
    let face = FacePose {
        position: vector3(others, face.get("position"))?,
        rotation: euler(others, face.get("rotation"))?,
    };
    let eyes = record(
        others,
        frame.get("eyes"),
        &["leftOpen", "rightOpen", "gaze"],
    )?;
    let eyes = EyeState {
        left_open: number(eyes.get("leftOpen"))?,
        right_open: number(eyes.get("rightOpen"))?,
        gaze: vector2(others, eyes.get("gaze"))?,
    };
    let mouth = record(others, frame.get("mouth"), &["open", "smile"])?;
    let mouth = MouthState {
        open: number(mouth.get("open"))?,
        smile: number(mouth.get("smile"))?,
    };
    let projection = NativeMotionFrame {
        schema_version: version.number(),
        timestamp_ms,
        source: "native",
        tracking,
        face,
        eyes,
        mouth,
        upper_body,
    };
    Ok((projection, native))
}

/// Accepts one framed stdout line of a native session that emits `version`.
pub fn parse_native_line(
    text: &str,
    version: MotionFrameVersion,
) -> Result<NativeMotionFrame, RejectReason> {
    if text.len() > PUBLIC_MOTION_FRAME_MAX_BYTES {
        return Err(RejectReason::TooLarge);
    }
    let value: Value = serde_json::from_str(text).map_err(|_| RejectReason::InvalidJson)?;
    let Value::Object(frame) = &value else {
        return Err(RejectReason::InvalidFrame);
    };
    if frame.get("schemaVersion").and_then(Value::as_f64) != Some(f64::from(version.number())) {
        return Err(RejectReason::UnsupportedVersion);
    }
    let (projection, native) = project(version, frame)?;
    if !native {
        return Err(RejectReason::NonNativeSource);
    }
    Ok(projection)
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use serde::Deserialize;

    const V1_VECTORS: &str = include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../fixtures/motion-frames/native-v1-vectors.json"
    ));
    const V2_VECTORS: &str = include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../fixtures/motion-frames/native-v2-vectors.json"
    ));

    fn parse_native_v1_line(text: &str) -> Result<NativeMotionFrame, RejectReason> {
        parse_native_line(text, MotionFrameVersion::V1)
    }

    #[derive(Deserialize)]
    struct Corpus {
        vectors: Vec<Vector>,
    }

    #[derive(Deserialize)]
    struct Vector {
        name: String,
        line: String,
        accept: Option<Value>,
        reject: Option<RejectReasonName>,
    }

    #[derive(Deserialize, Debug, PartialEq, Eq, Clone, Copy)]
    #[serde(rename_all = "camelCase")]
    enum RejectReasonName {
        TooLarge,
        InvalidJson,
        UnsupportedVersion,
        InvalidFrame,
        NonNativeSource,
    }

    /// JSON equality with numbers compared by value (`17` equals `17.0`).
    pub fn same_json(left: &Value, right: &Value) -> bool {
        match (left, right) {
            (Value::Number(a), Value::Number(b)) => a.as_f64() == b.as_f64(),
            (Value::Object(a), Value::Object(b)) => {
                a.len() == b.len()
                    && a.iter()
                        .all(|(key, value)| b.get(key).is_some_and(|other| same_json(value, other)))
            }
            (Value::Array(a), Value::Array(b)) => {
                a.len() == b.len() && a.iter().zip(b).all(|(x, y)| same_json(x, y))
            }
            _ => left == right,
        }
    }

    fn reason_name(reason: RejectReason) -> RejectReasonName {
        match reason {
            RejectReason::TooLarge => RejectReasonName::TooLarge,
            RejectReason::InvalidJson => RejectReasonName::InvalidJson,
            RejectReason::UnsupportedVersion => RejectReasonName::UnsupportedVersion,
            RejectReason::InvalidFrame => RejectReasonName::InvalidFrame,
            RejectReason::NonNativeSource => RejectReasonName::NonNativeSource,
        }
    }

    fn check_corpus(corpus: &str, version: MotionFrameVersion) {
        let corpus: Corpus = serde_json::from_str(corpus).unwrap();
        assert!(corpus.vectors.len() >= 20);
        for vector in corpus.vectors {
            let result = parse_native_line(&vector.line, version);
            match (vector.accept, vector.reject) {
                (Some(expected), None) => {
                    let frame = result.unwrap_or_else(|reason| {
                        panic!("{}: rejected with {reason:?}", vector.name)
                    });
                    let actual = serde_json::to_value(frame).unwrap();
                    assert!(
                        same_json(&actual, &expected),
                        "{}: {actual} != {expected}",
                        vector.name
                    );
                }
                (None, Some(expected)) => {
                    let reason = result.map(|_| ()).expect_err(&vector.name);
                    assert_eq!(reason_name(reason), expected, "{}", vector.name);
                }
                _ => panic!("{}: exactly one of accept/reject", vector.name),
            }
        }
    }

    #[test]
    fn shared_v1_vectors_are_classified_like_the_shared_parser() {
        check_corpus(V1_VECTORS, MotionFrameVersion::V1);
    }

    #[test]
    fn shared_v2_vectors_are_classified_like_the_shared_parser() {
        check_corpus(V2_VECTORS, MotionFrameVersion::V2);
    }

    /// A session has one version: whatever its other version accepts is an
    /// unsupported version, never an up- or downgraded frame.
    #[test]
    fn a_frame_of_the_other_version_is_unsupported() {
        for (corpus, version) in [
            (V1_VECTORS, MotionFrameVersion::V2),
            (V2_VECTORS, MotionFrameVersion::V1),
        ] {
            let corpus: Corpus = serde_json::from_str(corpus).unwrap();
            let accepted: Vec<_> = corpus
                .vectors
                .into_iter()
                .filter(|vector| vector.accept.is_some())
                .collect();
            assert!(accepted.len() > 5);
            for vector in accepted {
                assert_eq!(
                    parse_native_line(&vector.line, version),
                    Err(RejectReason::UnsupportedVersion),
                    "{}",
                    vector.name
                );
            }
        }
    }

    #[test]
    fn v2_projection_serializes_in_canonical_key_order() {
        let line = r#"{"upperBody":{"parts":{"rightUpperArm":{"z":0,"y":-1,"x":0},"shoulderLine":{"z":0,"y":0,"x":1}},"ageMs":3,"observationId":2,"state":"partial"},"mouth":{"smile":0,"open":0},"eyes":{"gaze":{"y":0,"x":0},"rightOpen":1,"leftOpen":1},"face":{"rotation":{"roll":0,"yaw":0,"pitch":0},"position":{"z":0,"y":0,"x":0}},"tracking":{"confidence":0,"status":"lost"},"source":"native","timestampMs":5,"schemaVersion":2}"#;
        let frame = parse_native_line(line, MotionFrameVersion::V2).unwrap();
        assert_eq!(
            serde_json::to_string(&frame).unwrap(),
            r#"{"schemaVersion":2,"timestampMs":5.0,"source":"native","tracking":{"status":"lost","confidence":0.0},"face":{"position":{"x":0.0,"y":0.0,"z":0.0},"rotation":{"pitch":0.0,"yaw":0.0,"roll":0.0}},"eyes":{"leftOpen":1.0,"rightOpen":1.0,"gaze":{"x":0.0,"y":0.0}},"mouth":{"open":0.0,"smile":0.0},"upperBody":{"state":"partial","observationId":2,"ageMs":3,"parts":{"shoulderLine":{"x":1.0,"y":0.0,"z":0.0},"rightUpperArm":{"x":0.0,"y":-1.0,"z":0.0}}}}"#
        );
    }

    #[test]
    fn projection_serializes_in_canonical_key_order() {
        let line = r#"{"mouth":{"smile":0,"open":0},"eyes":{"gaze":{"y":0,"x":0},"rightOpen":1,"leftOpen":1},"face":{"rotation":{"roll":0,"yaw":0,"pitch":0},"position":{"z":0,"y":0,"x":0}},"tracking":{"confidence":1,"status":"lost"},"source":"native","timestampMs":5,"schemaVersion":1,"extra":true}"#;
        let json = serde_json::to_string(&parse_native_v1_line(line).unwrap()).unwrap();
        assert_eq!(
            json,
            r#"{"schemaVersion":1,"timestampMs":5.0,"source":"native","tracking":{"status":"lost","confidence":1.0},"face":{"position":{"x":0.0,"y":0.0,"z":0.0},"rotation":{"pitch":0.0,"yaw":0.0,"roll":0.0}},"eyes":{"leftOpen":1.0,"rightOpen":1.0,"gaze":{"x":0.0,"y":0.0}},"mouth":{"open":0.0,"smile":0.0}}"#
        );
    }

    #[test]
    fn size_limit_applies_before_parsing() {
        let text = " ".repeat(PUBLIC_MOTION_FRAME_MAX_BYTES + 1);
        assert_eq!(parse_native_v1_line(&text), Err(RejectReason::TooLarge));
        let text = "\u{2603}".repeat(683); // 2049 UTF-8 bytes, 683 chars
        assert_eq!(parse_native_v1_line(&text), Err(RejectReason::TooLarge));
    }

    #[test]
    fn non_finite_numbers_are_rejected() {
        // JSON.parse yields Infinity (invalid frame); serde_json refuses the
        // number (invalid JSON). Either way nothing is accepted.
        let line = r#"{"schemaVersion":1,"timestampMs":1e400,"source":"native"}"#;
        assert!(parse_native_v1_line(line).is_err());
    }
}
