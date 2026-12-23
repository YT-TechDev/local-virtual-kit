//! What one producer session publishes: one schema version, strictly
//! increasing timestamps, and one bounded WebSocket text message per frame.

use crate::native_runtime::{MotionFrameVersion, NativeMotionFrame};
use serde::Serialize;
use std::sync::Arc;

/// Construction bound of a serialized canonical projection
/// (`docs/MOTION_PROTOCOL.md` §10.7).
pub const MAX_PAYLOAD_BYTES: usize = 1229;

const FINAL_TEXT_FRAME: u8 = 0x81;
/// Payload length marker: a 16-bit length follows.
const LENGTH_16: u8 = 126;

/// Why a frame was not published. The session is as it was before.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PublishError {
    /// The session has ended. It never publishes again.
    SessionRetired,
    /// The session's first frame had the other schema version.
    VersionMismatch,
    /// `timestampMs` is not greater than that of the last published frame.
    TimestampNotIncreasing,
    /// The canonical text would not fit [`MAX_PAYLOAD_BYTES`]. No frame that
    /// the native runtime accepts is this large.
    PayloadTooLarge,
}

/// The publication state of one producer session, always created empty.
#[derive(Default)]
pub struct Publication {
    /// Version and timestamp of the last published frame.
    last: Option<(MotionFrameVersion, f64)>,
    replay: Option<Arc<[u8]>>,
}

impl Publication {
    /// Takes the next frame and returns its encoded message.
    pub fn accept(&mut self, frame: &NativeMotionFrame) -> Result<Arc<[u8]>, PublishError> {
        let version = frame.version();
        if let Some((session_version, last_timestamp_ms)) = self.last {
            if version != session_version {
                return Err(PublishError::VersionMismatch);
            }
            if frame.timestamp_ms <= last_timestamp_ms {
                return Err(PublishError::TimestampNotIncreasing);
            }
        }
        let message = encode_message(frame)?;
        self.last = Some((version, frame.timestamp_ms));
        // A v2 frame is only ever live: its observation ages while it waits.
        self.replay = match version {
            MotionFrameVersion::V1 => Some(message.clone()),
            MotionFrameVersion::V2 => None,
        };
        Ok(message)
    }

    /// The message that a new client of this session gets first: the latest
    /// v1 frame.
    pub fn replay(&self) -> Option<&[u8]> {
        self.replay.as_deref()
    }
}

/// The canonical JSON of `value` as one unmasked, unfragmented text message.
fn encode_message(value: &impl Serialize) -> Result<Arc<[u8]>, PublishError> {
    // Serializing these plain structs to memory cannot fail.
    let payload = serde_json::to_vec(value).map_err(|_| PublishError::PayloadTooLarge)?;
    let length = u16::try_from(payload.len())
        .ok()
        .filter(|length| usize::from(*length) <= MAX_PAYLOAD_BYTES)
        .ok_or(PublishError::PayloadTooLarge)?;
    let mut message = Vec::with_capacity(4 + payload.len());
    message.push(FINAL_TEXT_FRAME);
    match u8::try_from(length) {
        Ok(short) if short < LENGTH_16 => message.push(short),
        _ => {
            message.push(LENGTH_16);
            message.extend_from_slice(&length.to_be_bytes());
        }
    }
    message.extend_from_slice(&payload);
    Ok(message.into())
}

#[cfg(test)]
mod tests {
    use super::super::tests::{frame, v1_line, v2_line};
    use super::*;
    use crate::native_runtime::parse_native_line;
    use MotionFrameVersion::{V1, V2};

    fn payload(message: &[u8]) -> &str {
        let text = match message[1] {
            126 => &message[4..],
            _ => &message[2..],
        };
        std::str::from_utf8(text).unwrap()
    }

    #[test]
    fn a_message_is_one_unmasked_text_frame() {
        for (length, header) in [
            (125, vec![0x81, 125]),
            (126, vec![0x81, 126, 0, 126]),
            (MAX_PAYLOAD_BYTES, vec![0x81, 126, 0x04, 0xcd]),
        ] {
            // Two bytes are the quotes of the JSON string.
            let text = "x".repeat(length - 2);
            let message = encode_message(&text).unwrap();
            assert_eq!(message[..header.len()], header);
            assert_eq!(message[header.len()..], *format!("\"{text}\"").as_bytes());
        }
        let too_large = "x".repeat(MAX_PAYLOAD_BYTES - 1);
        assert_eq!(
            encode_message(&too_large),
            Err(PublishError::PayloadTooLarge)
        );
        let beyond_16_bits = "x".repeat(70_000);
        assert_eq!(
            encode_message(&beyond_16_bits),
            Err(PublishError::PayloadTooLarge)
        );
    }

    /// The longest numbers the parser accepts, in every field, still fit.
    #[test]
    fn the_largest_accepted_frame_fits_the_payload_bound() {
        let long = "-1.2345678901234567e-300";
        let direction = format!(r#"{{"x":0.99999999999999989,"y":{long},"z":{long}}}"#);
        let line = format!(
            r#"{{"schemaVersion":2,"timestampMs":{long},"source":"native","tracking":{{"status":"not_started","confidence":{long}}},"face":{{"position":{{"x":{long},"y":{long},"z":{long}}},"rotation":{{"pitch":{long},"yaw":{long},"roll":{long}}}}},"eyes":{{"leftOpen":{long},"rightOpen":{long},"gaze":{{"x":{long},"y":{long}}}}},"mouth":{{"open":{long},"smile":{long}}},"upperBody":{{"state":"observed","observationId":9007199254740991,"ageMs":400,"parts":{{"shoulderLine":{direction},"leftUpperArm":{direction},"leftForearm":{direction},"rightUpperArm":{direction},"rightForearm":{direction}}}}}}}"#
        );
        let frame = parse_native_line(&line, V2).unwrap();
        let message = Publication::default().accept(&frame).unwrap();
        assert!(message.len() > 1100, "{}", message.len());
        assert!(payload(&message).len() <= MAX_PAYLOAD_BYTES);
        assert_eq!(parse_native_line(payload(&message), V2), Ok(frame));
    }

    #[test]
    fn a_message_carries_the_values_of_the_frame_unchanged() {
        for (line, version) in [(v1_line(17.25), V1), (v2_line(17.25), V2)] {
            let frame = parse_native_line(&line, version).unwrap();
            let message = Publication::default().accept(&frame).unwrap();
            assert_eq!(parse_native_line(payload(&message), version), Ok(frame));
        }
    }

    #[test]
    fn unapproved_fields_never_reach_a_message() {
        let line = v1_line(1.0).replacen('{', r#"{"landmarks":[1,2],"path":"private-marker","#, 1);
        let line = line.replace(r#""gaze":{"#, r#""gaze":{"raw":"private-marker","#);
        let message = Publication::default()
            .accept(&parse_native_line(&line, V1).unwrap())
            .unwrap();
        assert!(line.contains("private-marker") && line.contains("landmarks"));
        assert!(!payload(&message).contains("private-marker"));
        assert!(!payload(&message).contains("landmarks"));
    }

    #[test]
    fn a_session_keeps_the_version_of_its_first_frame() {
        for (first, other) in [(V1, V2), (V2, V1)] {
            let mut session = Publication::default();
            session.accept(&frame(first, 1.0)).unwrap();
            let replay = session.replay().map(<[u8]>::to_vec);
            assert_eq!(
                session.accept(&frame(other, 2.0)),
                Err(PublishError::VersionMismatch)
            );
            assert_eq!(session.replay().map(<[u8]>::to_vec), replay);
            // The refused frame did not move the timestamp either.
            assert!(session.accept(&frame(first, 1.5)).is_ok());
        }
    }

    #[test]
    fn timestamps_strictly_increase() {
        for version in [V1, V2] {
            let mut session = Publication::default();
            // Any first timestamp is accepted, negative ones included.
            session.accept(&frame(version, -5.0)).unwrap();
            session.accept(&frame(version, 10.0)).unwrap();
            let replay = session.replay().map(<[u8]>::to_vec);
            for refused in [10.0, 9.999, -5.0] {
                assert_eq!(
                    session.accept(&frame(version, refused)),
                    Err(PublishError::TimestampNotIncreasing)
                );
            }
            assert_eq!(session.replay().map(<[u8]>::to_vec), replay);
            assert!(session.accept(&frame(version, 10.001)).is_ok());
        }
    }

    #[test]
    fn only_v1_is_replayed_and_only_its_latest_frame() {
        let mut session = Publication::default();
        assert_eq!(session.replay(), None);
        session.accept(&frame(V1, 1.0)).unwrap();
        let latest = session.accept(&frame(V1, 2.0)).unwrap();
        assert_eq!(session.replay(), Some(&*latest));

        let mut session = Publication::default();
        for timestamp in [1.0, 2.0] {
            session.accept(&frame(V2, timestamp)).unwrap();
            assert_eq!(session.replay(), None);
        }
    }
}
