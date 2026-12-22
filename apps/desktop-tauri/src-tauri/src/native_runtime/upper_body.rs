//! Upper-body observation acceptance and freshness of one session.
//!
//! This implements the consumer rules of `docs/MOTION_PROTOCOL.md` §10.14
//! with the Web Preview's `UpperBodyFreshness` as the reference. There, one
//! object sees every WebSocket message and is read at every rendered frame.
//! Here the webview only polls snapshots and can miss frames between two
//! polls, so the rules run in the backend, on every accepted frame in
//! producer order: ordering, repeats, and the terminal failure never depend
//! on which frames a poll happens to observe.
//!
//! - An observation is usable up to and including its deadline: its receipt
//!   plus what its producer age leaves of the 400 ms contract. A repeat can
//!   only move the deadline earlier, and nothing revives an expired one.
//! - A higher id replaces the observation. A lower id, or a repeat with
//!   another state, other parts or a lower age, makes the effective body
//!   `unobserved` until a valid repeat or a higher id arrives.
//! - `unobserved` and `unavailable` suspend the observation. `failed` drops
//!   it and is final for the session.
//!
//! State is one observation, its deadline and one inactive state, whatever
//! the number of frames. `supervisor.rs` creates it per session and drops it
//! when the session is retired. `fixtures/motion-frames/
//! upper-body-freshness-vectors.json` holds sequences that this module and
//! the Web Preview reference must evaluate identically.

use super::frame::{UpperBodyRegion, PUBLIC_MAX_OBSERVATION_AGE_MS};
use serde::Serialize;
use std::time::{Duration, Instant};

/// The effective body at the time of a read: a private addition to the
/// snapshot, not a MotionFrame. The frame's own `upperBody` is the producer's
/// latest statement; only this value says what may be shown.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EffectiveUpperBody {
    pub region: UpperBodyRegion,
    /// How long the observation in `region` stays usable after the read, in
    /// whole milliseconds rounded down; `None` for a region without one. The
    /// webview has another clock and cannot be given the deadline itself.
    pub remaining_ms: Option<u64>,
}

struct CurrentObservation {
    /// Also the session's high-water mark.
    id: u64,
    deadline: Instant,
    /// Dropped at expiry and on failure; the id and deadline stay.
    region: Option<UpperBodyRegion>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Inactive {
    Unobserved,
    Unavailable,
    /// Final.
    Failed,
}

#[derive(Default)]
pub struct UpperBodyFreshness {
    current: Option<CurrentObservation>,
    /// Overrides `current` while set.
    inactive: Option<Inactive>,
}

/// Id and age of a region that carries an observation.
fn observation(region: &UpperBodyRegion) -> Option<(u64, u64)> {
    match *region {
        UpperBodyRegion::Observed {
            observation_id,
            age_ms,
            ..
        }
        | UpperBodyRegion::Partial {
            observation_id,
            age_ms,
            ..
        }
        | UpperBodyRegion::NoDetection {
            observation_id,
            age_ms,
        } => Some((observation_id, age_ms)),
        UpperBodyRegion::Unobserved | UpperBodyRegion::Unavailable | UpperBodyRegion::Failed => {
            None
        }
    }
}

/// Same state and identical canonical parts, whatever the age.
fn same_content(left: &UpperBodyRegion, right: &UpperBodyRegion) -> bool {
    use UpperBodyRegion::{NoDetection, Observed, Partial};
    match (left, right) {
        (Observed { parts: a, .. }, Observed { parts: b, .. })
        | (Partial { parts: a, .. }, Partial { parts: b, .. }) => a == b,
        (NoDetection { .. }, NoDetection { .. }) => true,
        _ => false,
    }
}

impl UpperBodyFreshness {
    /// Takes the region of one accepted frame. `received_at` is when its line
    /// was received, before it was parsed.
    pub fn accept(&mut self, region: UpperBodyRegion, received_at: Instant) {
        if self.inactive == Some(Inactive::Failed) {
            return;
        }
        self.expire(received_at);

        let Some((id, age_ms)) = observation(&region) else {
            self.inactive = Some(match region {
                UpperBodyRegion::Failed => {
                    if let Some(current) = &mut self.current {
                        current.region = None;
                    }
                    Inactive::Failed
                }
                UpperBodyRegion::Unavailable => Inactive::Unavailable,
                _ => Inactive::Unobserved,
            });
            return;
        };
        let left = PUBLIC_MAX_OBSERVATION_AGE_MS.saturating_sub(age_ms);
        let deadline = received_at + Duration::from_millis(left);

        match &mut self.current {
            Some(current) if id == current.id => {
                let consistent = current.region.is_some_and(|previous| {
                    observation(&previous).is_some_and(|(_, previous_age)| age_ms >= previous_age)
                        && same_content(&region, &previous)
                });
                if consistent {
                    current.deadline = current.deadline.min(deadline);
                    current.region = Some(region);
                    self.inactive = None;
                } else {
                    self.inactive = Some(Inactive::Unobserved);
                }
            }
            Some(current) if id < current.id => self.inactive = Some(Inactive::Unobserved),
            _ => {
                self.current = Some(CurrentObservation {
                    id,
                    deadline,
                    region: Some(region),
                });
                self.inactive = None;
            }
        }
    }

    fn expire(&mut self, now: Instant) {
        if let Some(current) = &mut self.current {
            if now > current.deadline {
                current.region = None;
            }
        }
    }

    /// The effective body at `now`.
    pub fn read(&mut self, now: Instant) -> EffectiveUpperBody {
        self.expire(now);
        let without_observation = |region| EffectiveUpperBody {
            region,
            remaining_ms: None,
        };
        match (self.inactive, &self.current) {
            (Some(Inactive::Unobserved), _) => without_observation(UpperBodyRegion::Unobserved),
            (Some(Inactive::Unavailable), _) => without_observation(UpperBodyRegion::Unavailable),
            (Some(Inactive::Failed), _) => without_observation(UpperBodyRegion::Failed),
            (
                None,
                Some(CurrentObservation {
                    region: Some(region),
                    deadline,
                    ..
                }),
            ) => {
                let left = deadline.saturating_duration_since(now).as_millis();
                EffectiveUpperBody {
                    region: *region,
                    // Within the contract's 400 ms, so the cast is exact.
                    remaining_ms: Some(left as u64),
                }
            }
            (None, _) => without_observation(UpperBodyRegion::Unobserved),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native_runtime::frame::{parse_native_line, MotionFrameVersion};
    use serde_json::{json, Value};

    const VECTORS: &str = include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../fixtures/motion-frames/upper-body-freshness-vectors.json"
    ));

    /// Regions exist only as parts of accepted frames, so tests take the
    /// same way in.
    fn region(value: &Value) -> UpperBodyRegion {
        let line = json!({
            "schemaVersion": 2, "timestampMs": 0, "source": "native",
            "tracking": { "status": "lost", "confidence": 0 },
            "face": {
                "position": { "x": 0, "y": 0, "z": 0 },
                "rotation": { "pitch": 0, "yaw": 0, "roll": 0 }
            },
            "eyes": { "leftOpen": 1, "rightOpen": 1, "gaze": { "x": 0, "y": 0 } },
            "mouth": { "open": 0, "smile": 0 },
            "upperBody": value
        });
        parse_native_line(&line.to_string(), MotionFrameVersion::V2)
            .unwrap()
            .upper_body()
            .unwrap()
    }

    fn partial(id: u64, age_ms: u64) -> UpperBodyRegion {
        region(&json!({
            "state": "partial", "observationId": id, "ageMs": age_ms,
            "parts": { "leftUpperArm": { "x": 0, "y": -1, "z": 0 } }
        }))
    }

    #[test]
    fn shared_sequences_are_evaluated_like_the_web_preview() {
        let vectors: Value = serde_json::from_str(VECTORS).unwrap();
        let sequences = vectors["sequences"].as_array().unwrap();
        assert!(sequences.len() >= 20);
        for sequence in sequences {
            let start = Instant::now();
            let mut body = UpperBodyFreshness::default();
            let mut reads = 0;
            for step in sequence["steps"].as_array().unwrap() {
                let at_ms = step["atMs"].as_u64().unwrap();
                let at = start + Duration::from_millis(at_ms);
                if let Some(accepted) = step.get("accept") {
                    body.accept(region(accepted), at);
                    continue;
                }
                let expected = &step["read"];
                let actual = body.read(at);
                let context = format!("{} at {at_ms}", sequence["name"]);
                let value = &expected["region"];
                assert_eq!(actual.region, region(value), "{context}");
                assert_eq!(
                    actual.remaining_ms,
                    expected["remainingMs"].as_u64(),
                    "{context}"
                );
                reads += 1;
            }
            assert!(reads > 0, "{}", sequence["name"]);
        }
    }

    #[test]
    fn remaining_time_is_rounded_down() {
        let start = Instant::now();
        let mut body = UpperBodyFreshness::default();
        body.accept(partial(1, 0), start);
        let late = start + Duration::from_micros(400_000);
        assert_eq!(body.read(start).remaining_ms, Some(400));
        assert_eq!(
            body.read(start + Duration::from_micros(1)).remaining_ms,
            Some(399)
        );
        assert_eq!(body.read(late).remaining_ms, Some(0));
        let after = body.read(late + Duration::from_micros(1));
        assert_eq!(after.region, UpperBodyRegion::Unobserved);
        assert_eq!(after.remaining_ms, None);
    }

    #[test]
    fn reading_does_not_change_the_outcome() {
        let start = Instant::now();
        let at = |ms| start + Duration::from_millis(ms);
        let mut read_often = UpperBodyFreshness::default();
        let mut read_once = UpperBodyFreshness::default();
        for (ms, id, age) in [(0, 1, 0), (100, 1, 90), (200, 2, 300), (290, 2, 390)] {
            read_often.accept(partial(id, age), at(ms));
            read_once.accept(partial(id, age), at(ms));
            for step in 0..10 {
                read_often.read(at(ms + step));
            }
        }
        assert_eq!(read_often.read(at(299)), read_once.read(at(299)));
        assert_eq!(read_once.read(at(300)).remaining_ms, Some(0));
        assert_eq!(read_once.read(at(301)).region, UpperBodyRegion::Unobserved);
    }

    #[test]
    fn effective_body_wire_format_is_stable() {
        let start = Instant::now();
        let mut body = UpperBodyFreshness::default();
        body.accept(partial(3, 20), start);
        assert_eq!(
            serde_json::to_value(body.read(start + Duration::from_millis(30))).unwrap(),
            json!({
                "region": {
                    "state": "partial", "observationId": 3, "ageMs": 20,
                    "parts": { "leftUpperArm": { "x": 0.0, "y": -1.0, "z": 0.0 } }
                },
                "remainingMs": 350
            })
        );
        body.accept(region(&json!({ "state": "failed" })), start);
        assert_eq!(
            serde_json::to_value(body.read(start)).unwrap(),
            json!({ "region": { "state": "failed" }, "remainingMs": null })
        );
    }
}
