//! Native MotionFrame v1 acceptance and explicit public-field projection.
//!
//! This mirrors the shared contract in `packages/motion-protocol`
//! (`parsePublicMotionFrameText`, `isMotionFrame`, `projectMotionFrameV1`)
//! for the one route this module serves:
//!
//! 1. Text above [`PUBLIC_MOTION_FRAME_MAX_BYTES`] UTF-8 bytes is rejected
//!    before JSON parsing.
//! 2. JSON is parsed (duplicate keys keep the last value, as `JSON.parse`).
//! 3. `schemaVersion` must equal the number `1`. Every other value, v2
//!    included, is an unsupported version: v2 is not activated here and is
//!    never downgraded.
//! 4. v1 is validated with the existing lenient rules: unknown properties
//!    are allowed at every level and removed by the projection.
//! 5. After successful validation, `source` must be `"native"`.
//!
//! Only a newly built [`NativeMotionFrame`] leaves this module; the parsed
//! JSON value and the raw text never do. Rejection reasons are fixed codes
//! and never contain input. `fixtures/motion-frames/native-v1-vectors.json`
//! holds the vectors that both this module and the frontend's shared parser
//! must classify identically.

use serde::Serialize;
use serde_json::{Map, Value};

/// Maximum UTF-8 byte length of one public MotionFrame text.
pub const PUBLIC_MOTION_FRAME_MAX_BYTES: usize = 2048;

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

/// Canonical v1 projection of an accepted native frame. Serializes with the
/// canonical key order `schemaVersion, timestampMs, source, tracking, face,
/// eyes, mouth`; `schemaVersion` is always `1` and `source` always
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
}

type Record = Map<String, Value>;

fn record(value: Option<&Value>) -> Result<&Record, RejectReason> {
    value
        .and_then(Value::as_object)
        .ok_or(RejectReason::InvalidFrame)
}

fn number(value: Option<&Value>) -> Result<f64, RejectReason> {
    value
        .and_then(Value::as_f64)
        .filter(|number| number.is_finite())
        .ok_or(RejectReason::InvalidFrame)
}

fn vector2(value: Option<&Value>) -> Result<Vector2, RejectReason> {
    let value = record(value)?;
    Ok(Vector2 {
        x: number(value.get("x"))?,
        y: number(value.get("y"))?,
    })
}

fn vector3(value: Option<&Value>) -> Result<Vector3, RejectReason> {
    let value = record(value)?;
    Ok(Vector3 {
        x: number(value.get("x"))?,
        y: number(value.get("y"))?,
        z: number(value.get("z"))?,
    })
}

fn euler(value: Option<&Value>) -> Result<EulerRotation, RejectReason> {
    let value = record(value)?;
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

/// Validates the v1 shape (`isMotionFrame`) and builds the projection by
/// reading allowlisted properties only. Both sources pass this step.
fn project_v1(frame: &Record) -> Result<(NativeMotionFrame, bool), RejectReason> {
    let native = match frame.get("source").and_then(Value::as_str) {
        Some("native") => true,
        Some("dummy") => false,
        _ => return Err(RejectReason::InvalidFrame),
    };
    let timestamp_ms = number(frame.get("timestampMs"))?;
    let tracking = record(frame.get("tracking"))?;
    let tracking = TrackingQuality {
        status: tracking_status(tracking.get("status"))?,
        confidence: number(tracking.get("confidence"))?,
    };
    let face = record(frame.get("face"))?;
    let face = FacePose {
        position: vector3(face.get("position"))?,
        rotation: euler(face.get("rotation"))?,
    };
    let eyes = record(frame.get("eyes"))?;
    let eyes = EyeState {
        left_open: number(eyes.get("leftOpen"))?,
        right_open: number(eyes.get("rightOpen"))?,
        gaze: vector2(eyes.get("gaze"))?,
    };
    let mouth = record(frame.get("mouth"))?;
    let mouth = MouthState {
        open: number(mouth.get("open"))?,
        smile: number(mouth.get("smile"))?,
    };
    let projection = NativeMotionFrame {
        schema_version: 1,
        timestamp_ms,
        source: "native",
        tracking,
        face,
        eyes,
        mouth,
    };
    Ok((projection, native))
}

/// Accepts one framed stdout line of the native dummy route.
pub fn parse_native_v1_line(text: &str) -> Result<NativeMotionFrame, RejectReason> {
    if text.len() > PUBLIC_MOTION_FRAME_MAX_BYTES {
        return Err(RejectReason::TooLarge);
    }
    let value: Value = serde_json::from_str(text).map_err(|_| RejectReason::InvalidJson)?;
    let Value::Object(frame) = &value else {
        return Err(RejectReason::InvalidFrame);
    };
    if frame.get("schemaVersion").and_then(Value::as_f64) != Some(1.0) {
        return Err(RejectReason::UnsupportedVersion);
    }
    let (projection, native) = project_v1(frame)?;
    if !native {
        return Err(RejectReason::NonNativeSource);
    }
    Ok(projection)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;

    const VECTORS: &str = include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../fixtures/motion-frames/native-v1-vectors.json"
    ));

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
    fn same_json(left: &Value, right: &Value) -> bool {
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

    #[test]
    fn shared_vectors_are_classified_like_the_shared_parser() {
        let corpus: Corpus = serde_json::from_str(VECTORS).unwrap();
        assert!(corpus.vectors.len() >= 20);
        for vector in corpus.vectors {
            let result = parse_native_v1_line(&vector.line);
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
