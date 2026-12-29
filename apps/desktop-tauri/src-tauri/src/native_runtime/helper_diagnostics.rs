//! The `[helper-session]` records of Native Core.
//!
//! The tracking backend that owns a helper session writes one line to stderr
//! when that session fails, when its single recovery ends, and with the timing
//! of a result timeout (`native/tracker-core/src/tracking_backend.cpp`). A
//! line has one of five fixed forms: closed labels, and counts and whole
//! milliseconds of at most nine digits.
//!
//! This parser accepts exactly these forms, as Electron does
//! (`apps/desktop/src/main/nativePipeline.ts`), and rebuilds every value, so no
//! text of the stream can reach the renderer. Whatever else the stream holds,
//! the `shutdown incomplete` line of the same prefix included, is not a record
//! and leaves no trace.
//!
//! A record is evidence for display only and decides nothing.

use super::pose_diagnostics::number;
use super::route::NativeRoute;
use serde::Serialize;
use std::collections::VecDeque;

/// As in Electron: the newest records of a session, however many it writes.
pub const MAX_HELPER_RECORDS: usize = 20;
/// Native Core saturates every count and duration here.
const MAX_VALUE: u64 = 999_999_999;
const PREFIX: &str = "[helper-session] ";

/// Which helper the records of a session are about.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum HelperAttribution {
    /// The Face helper is the only one of the route.
    Face,
    /// A Face and a Pose helper run, and a record names neither.
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum HelperFailure {
    /// Native Core recorded no category.
    None,
    LaunchFailure,
    ReadyTimeout,
    MalformedMessage,
    ResultTimeout,
    ChildExit,
    ShutdownTimeout,
    FrameWriteTimeout,
    FrameAckMismatch,
}

/// How the process of the failed helper session was released.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum HelperCleanup {
    NotApplicable,
    ConfirmedRelease,
    DeferredRegistryTransfer,
    Unknown,
}

/// One helper session until its result timeout. `None`: Native Core had no
/// value (`na`), because no exchange had succeeded. A measured zero is a value;
/// only that of an inference can also stand for one that the helper did not
/// report, which Native Core writes the same way.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HelperFailureTiming {
    /// 1: the first helper session; 2: its replacement.
    pub generation: u8,
    pub exchanges: u64,
    pub age_ms: u64,
    pub write_ms: u64,
    pub max_gap_ms: u64,
    pub overshoot_ms: u64,
    pub last_wait_ms: Option<u64>,
    pub max_wait_ms: Option<u64>,
    pub slow_waits: u64,
    pub last_inference_ms: Option<u64>,
    pub max_inference_ms: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(tag = "event", rename_all = "camelCase")]
pub enum HelperRecord {
    SessionFailed { category: HelperFailure },
    RecoveryCleanup { disposition: HelperCleanup },
    RecoverySucceeded,
    RecoveryFailed { category: HelperFailure },
    FailureTiming(HelperFailureTiming),
}

/// What the renderer learns about the helper records of a session.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HelperSessionDiagnostics {
    pub helper: HelperAttribution,
    /// In the order received; at most [`MAX_HELPER_RECORDS`].
    pub records: Vec<HelperRecord>,
}

fn failure(field: &str) -> Option<HelperFailure> {
    Some(match field.strip_prefix("category=")? {
        "none" => HelperFailure::None,
        "launch-failure" => HelperFailure::LaunchFailure,
        "ready-timeout" => HelperFailure::ReadyTimeout,
        "malformed-message" => HelperFailure::MalformedMessage,
        "result-timeout" => HelperFailure::ResultTimeout,
        "child-exit" => HelperFailure::ChildExit,
        "shutdown-timeout" => HelperFailure::ShutdownTimeout,
        "frame-write-timeout" => HelperFailure::FrameWriteTimeout,
        "frame-ack-mismatch" => HelperFailure::FrameAckMismatch,
        _ => return None,
    })
}

fn cleanup(field: &str) -> Option<HelperCleanup> {
    Some(match field.strip_prefix("disposition=")? {
        "not-applicable" => HelperCleanup::NotApplicable,
        "confirmed-release" => HelperCleanup::ConfirmedRelease,
        "deferred-registry-transfer" => HelperCleanup::DeferredRegistryTransfer,
        "unknown" => HelperCleanup::Unknown,
        _ => return None,
    })
}

/// The fields of a timing record, taken in the order of the grammar.
struct Fields<'a>(std::str::Split<'a, &'static str>);

impl<'a> Fields<'a> {
    fn text(&mut self, key: &str) -> Option<&'a str> {
        self.0.next()?.strip_prefix(key)?.strip_prefix('=')
    }

    fn value(&mut self, key: &str) -> Option<u64> {
        number(self.text(key)?, MAX_VALUE)
    }

    /// The outer `None` is not a value of the grammar.
    fn nullable(&mut self, key: &str) -> Option<Option<u64>> {
        match self.text(key)? {
            "na" => Some(None),
            text => number(text, MAX_VALUE).map(Some),
        }
    }
}

fn timing(text: &str) -> Option<HelperFailureTiming> {
    let mut fields = Fields(text.split(", "));
    // Struct fields are evaluated in the order written: that of the grammar.
    let timing = HelperFailureTiming {
        generation: match fields.text("generation")? {
            "1" => 1,
            "2" => 2,
            _ => return None,
        },
        exchanges: fields.value("exchanges")?,
        age_ms: fields.value("ageMs")?,
        write_ms: fields.value("writeMs")?,
        max_gap_ms: fields.value("maxGapMs")?,
        overshoot_ms: fields.value("overshootMs")?,
        last_wait_ms: fields.nullable("lastWaitMs")?,
        max_wait_ms: fields.nullable("maxWaitMs")?,
        slow_waits: fields.value("slowWaits")?,
        last_inference_ms: fields.nullable("lastInferenceMs")?,
        max_inference_ms: fields.nullable("maxInferenceMs")?,
    };
    fields.0.next().is_none().then_some(timing)
}

/// Parses one complete line, or returns `None` if it is not exactly a record.
pub fn parse_helper_record(line: &str) -> Option<HelperRecord> {
    let text = line.strip_prefix(PREFIX)?;
    if text == "recovery succeeded" {
        return Some(HelperRecord::RecoverySucceeded);
    }
    let (form, fields) = text.strip_suffix(')')?.split_once(" (")?;
    Some(match form {
        "session failed" => HelperRecord::SessionFailed {
            category: failure(fields)?,
        },
        "recovery gen1-cleanup" => HelperRecord::RecoveryCleanup {
            disposition: cleanup(fields)?,
        },
        "recovery failed" => HelperRecord::RecoveryFailed {
            category: failure(fields)?,
        },
        "failure timing" => HelperRecord::FailureTiming(timing(fields)?),
        _ => return None,
    })
}

/// The records of one session. It outlives the session, like its frame counts,
/// so that what ended it can still be read.
#[derive(Debug)]
pub struct HelperLog {
    session: u64,
    helper: HelperAttribution,
    closed: bool,
    records: VecDeque<HelperRecord>,
}

impl HelperLog {
    /// `None` for a route without a helper.
    pub fn new(session: u64, route: NativeRoute) -> Option<Self> {
        Some(Self {
            session,
            helper: route.helper_attribution()?,
            closed: false,
            records: VecDeque::new(),
        })
    }

    /// Takes a record that the tracker of `session` wrote, in place of the
    /// oldest one if the log is full. Changes nothing if this is the log of
    /// another session, or closed.
    pub fn push(&mut self, session: u64, record: HelperRecord) {
        if self.closed || self.session != session {
            return;
        }
        if self.records.len() == MAX_HELPER_RECORDS {
            self.records.pop_front();
        }
        self.records.push_back(record);
    }

    /// Refuses every later record and keeps those it has.
    pub fn close(&mut self) {
        self.closed = true;
    }

    pub fn diagnostics(&self) -> HelperSessionDiagnostics {
        HelperSessionDiagnostics {
            helper: self.helper,
            records: self.records.iter().copied().collect(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native_runtime::framer::{LineFramer, MAX_LINE_BYTES};
    use serde_json::{json, Value};
    use std::collections::BTreeSet;

    const TIMING: &str = "[helper-session] failure timing (generation=1, exchanges=3, ageMs=147, writeMs=1, maxGapMs=18, overshootMs=14, lastWaitMs=13, maxWaitMs=15, slowWaits=0, lastInferenceMs=0, maxInferenceMs=12)";
    const VALUES: [(&str, &str); 6] = [
        ("exchanges", "3"),
        ("ageMs", "147"),
        ("writeMs", "1"),
        ("maxGapMs", "18"),
        ("overshootMs", "14"),
        ("slowWaits", "0"),
    ];
    const NULLABLE_VALUES: [(&str, &str); 4] = [
        ("lastWaitMs", "13"),
        ("maxWaitMs", "15"),
        ("lastInferenceMs", "0"),
        ("maxInferenceMs", "12"),
    ];

    /// `TIMING` with one change, which must apply.
    fn changed(from: &str, to: &str) -> String {
        assert_eq!(TIMING.matches(from).count(), 1, "{from}");
        TIMING.replace(from, to)
    }

    fn assert_refused(line: &str) {
        assert_eq!(parse_helper_record(line), None, "{line:?}");
    }

    /// The lines with their records: the Studio tests take the same records as
    /// the backend's.
    fn fixture() -> Vec<(String, Value)> {
        let fixture: Value = serde_json::from_str(include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../fixtures/helper-session/records.json"
        )))
        .unwrap();
        let cases = fixture["records"].as_array().unwrap();
        cases
            .iter()
            .map(|case| {
                (
                    case["line"].as_str().unwrap().into(),
                    case["record"].clone(),
                )
            })
            .collect()
    }

    fn native_source(name: &str) -> String {
        let source = match name {
            "tracking_backend.cpp" => include_str!(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../../../native/tracker-core/src/tracking_backend.cpp"
            )),
            _ => include_str!(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../../../native/tracker-core/src/helper_process_session.cpp"
            )),
        };
        source.replace('\r', "")
    }

    /// The string literals that follow `before` in one function.
    fn literals(source: &str, function: &str, before: &str) -> Vec<String> {
        let (_, body) = source.split_once(function).expect(function);
        let (body, _) = body.split_once("\n}\n").unwrap();
        body.split(before)
            .skip(1)
            .map(|rest| rest.split('"').next().unwrap().to_owned())
            .collect()
    }

    // ---- the grammar -------------------------------------------------------

    #[test]
    fn the_grammar_is_that_of_native_core() {
        let backend = native_source("tracking_backend.cpp");
        let written: BTreeSet<_> = backend
            .split("std::cerr << \"[helper-session] ")
            .skip(1)
            .map(|rest| rest.split('"').next().unwrap())
            .collect();
        let known = [
            "recovery failed (category=",
            "recovery gen1-cleanup (disposition=",
            "recovery succeeded\\n",
            "session failed (category=",
            "shutdown incomplete (category=", // not a record
        ];
        assert_eq!(written, BTreeSet::from(known));

        let keys = literals(
            &backend,
            "static void reportHelperSessionFailureTiming(",
            "line += \"",
        );
        let mut without_values = String::new();
        for part in TIMING.split_inclusive('=') {
            without_values.push_str(part.trim_start_matches(|c: char| c.is_ascii_digit()));
        }
        assert_eq!(keys.concat(), format!("{without_values}\\n"));

        let session = native_source("helper_process_session.cpp");
        for (function, form) in [
            ("helperDiagnosticCategoryLabel(", "session failed (category"),
            (
                "helperDiagnosticCategoryLabel(",
                "recovery failed (category",
            ),
            (
                "helperChildCleanupDispositionLabel(",
                "recovery gen1-cleanup (disposition",
            ),
        ] {
            let prefix = format!("[helper-session] {form}=");
            let labels: BTreeSet<_> =
                literals(&session, &format!("const char* {function}"), "return \"")
                    .into_iter()
                    .collect();
            let known: BTreeSet<_> = fixture()
                .iter()
                .filter_map(|(line, _)| line.strip_prefix(&prefix)?.strip_suffix(')'))
                .map(str::to_owned)
                .collect();
            assert_eq!(labels, known, "{form}");
        }
    }

    #[test]
    fn every_form_and_label_has_its_wire_format() {
        let cases = fixture();
        assert_eq!(cases.len(), 9 + 9 + 4 + 1 + 3);
        for (line, record) in &cases {
            let parsed = parse_helper_record(line).unwrap_or_else(|| panic!("{line}"));
            assert_eq!(&serde_json::to_value(parsed).unwrap(), record, "{line}");
        }
    }

    #[test]
    fn a_timing_is_rebuilt_field_by_field() {
        assert_eq!(
            serde_json::to_value(parse_helper_record(TIMING)).unwrap(),
            json!({
                "event": "failureTiming",
                "generation": 1,
                "exchanges": 3,
                "ageMs": 147,
                "writeMs": 1,
                "maxGapMs": 18,
                "overshootMs": 14,
                "lastWaitMs": 13,
                "maxWaitMs": 15,
                "slowWaits": 0,
                "lastInferenceMs": 0,
                "maxInferenceMs": 12,
            })
        );
        let second = parse_helper_record(&changed("generation=1", "generation=2"));
        assert!(matches!(
            second,
            Some(HelperRecord::FailureTiming(HelperFailureTiming {
                generation: 2,
                ..
            }))
        ));
    }

    #[test]
    fn values_are_canonical_and_bounded_and_only_some_may_be_missing() {
        let value_of = |line: &str, key: &str| {
            serde_json::to_value(parse_helper_record(line)?).unwrap()[key]
                .as_u64()
                .map(Some)
                .or(Some(None))
        };
        for (key, value) in VALUES.into_iter().chain(NULLABLE_VALUES) {
            let with = |text: &str| changed(&format!("{key}={value}"), &format!("{key}={text}"));
            for (text, expected) in [("0", 0), ("999999999", 999_999_999)] {
                assert_eq!(value_of(&with(text), key), Some(Some(expected)), "{key}");
            }
            for text in [
                "",
                "-1",
                "+1",
                "-0",
                "00",
                "01",
                "1000000000",
                "1.5",
                "1e3",
                "0x1",
                " 1",
                "1 ",
                "NA",
                "n/a",
                "null",
                "NaN",
                "\u{661}",
                "/home/user",
            ] {
                assert_refused(&with(text));
            }
            // A missing value is neither a zero nor allowed everywhere.
            let nullable = NULLABLE_VALUES.iter().any(|(name, _)| *name == key);
            let missing = value_of(&with("na"), key);
            assert_eq!(missing, nullable.then_some(None), "{key}");
        }
        for generation in ["", "0", "3", "01", "-1", "+1", "12", "na", "1.0"] {
            assert_refused(&changed(
                "generation=1",
                &format!("generation={generation}"),
            ));
        }
    }

    #[test]
    fn a_label_belongs_to_its_own_closed_set() {
        for form in ["session failed (category", "recovery failed (category"] {
            for label in [
                "",
                "Result-Timeout",
                "resultTimeout",
                "stderr-limit",
                "confirmed-release",
                "result-timeout ",
                "result-timeout)",
                "result-timeout, child-exit",
                "/home/user/model.task",
            ] {
                assert_refused(&format!("[helper-session] {form}={label})"));
            }
        }
        for label in ["", "none", "Unknown", "result-timeout", "confirmed", "4"] {
            assert_refused(&format!(
                "[helper-session] recovery gen1-cleanup (disposition={label})"
            ));
        }
    }

    #[test]
    fn only_the_exact_complete_line_is_a_record() {
        for (line, _) in fixture() {
            for end in 0..line.len() {
                assert_refused(&line[..end]);
            }
            for changed in [
                format!(" {line}"),
                format!("{line} "),
                format!("{line}\r"),
                format!("{line})"),
                format!("{line} /home/user/secret"),
                format!("{line}{line}"),
                format!("{line}\n{line}"),
                format!("x{line}"),
                format!("[pose-diag] v=1 lane=failed {line}"),
                line.replace("[helper-session] ", "[helper-session]"),
                line.replace("[helper-session] ", "[helper-session]  "),
                line.replace("[helper-session]", "[Helper-Session]"),
                line.replace(' ', "\u{a0}"),
            ] {
                assert_refused(&changed);
            }
        }
    }

    #[test]
    fn a_timing_has_every_field_once_and_in_order() {
        let (head, rest) = TIMING.split_once('(').unwrap();
        let fields: Vec<_> = rest.strip_suffix(')').unwrap().split(", ").collect();
        assert_eq!(fields.len(), 11);
        let line = |fields: &[&str], separator| format!("{head}({})", fields.join(separator));
        assert!(parse_helper_record(&line(&fields, ", ")).is_some());
        for index in 0..fields.len() {
            let mut missing = fields.clone();
            missing.remove(index);
            assert_refused(&line(&missing, ", "));
            let mut repeated = fields.clone();
            repeated.insert(index, fields[index]);
            assert_refused(&line(&repeated, ", "));
            if index > 0 {
                let mut swapped = fields.clone();
                swapped.swap(index - 1, index);
                assert_refused(&line(&swapped, ", "));
            }
        }
        for extra in ["extraMs=1", "path=/home/user", ""] {
            assert_refused(&line(&[&fields[..], &[extra]].concat(), ", "));
        }
        for separator in [",", ",  ", " , ", "; ", "\t"] {
            assert_refused(&line(&fields, separator));
        }
        assert_refused(&changed("ageMs=", "AgeMs="));
        assert_refused(&changed("ageMs=", "ageMs:"));
        assert_refused(&changed("ageMs=", "ageMs = "));
    }

    #[test]
    fn everything_else_is_not_a_record() {
        for line in [
            "",
            "[helper-session]",
            "[helper-session] ",
            "[helper-session] recovery succeeded (category=none)",
            "[helper-session] recovery succeeded ()",
            "[helper-session] session failed",
            "[helper-session] session failed ()",
            "[helper-session] session failed (disposition=unknown)",
            "[helper-session] recovery gen2-cleanup (disposition=unknown)",
            // Native Core writes this one, but it was never part of the set.
            "[helper-session] shutdown incomplete (category=child-exit)",
            "[helper-session] started (category=none)",
            "[helper] session: starting (source=synthetic-helper)",
            "[pipeline] periodic (frames=30)",
            "[camera] opened index=0",
            "Traceback (most recent call last):",
            "  File \"C:\\Users\\someone\\helper.py\", line 1",
        ] {
            assert_refused(line);
        }
    }

    // ---- the stream --------------------------------------------------------

    fn records_of(chunks: &[&[u8]]) -> Vec<HelperRecord> {
        let mut framer = LineFramer::new();
        let mut records = Vec::new();
        for chunk in chunks {
            framer.push(chunk, |line| records.extend(parse_helper_record(line)));
            assert!(framer.carry_len() <= MAX_LINE_BYTES);
        }
        records
    }

    #[test]
    fn a_split_line_is_one_record_with_either_line_ending() {
        for (line, _) in fixture() {
            let record = parse_helper_record(&line).unwrap();
            for ending in ["\n", "\r\n"] {
                let bytes = format!("{line}{ending}{line}{ending}").into_bytes();
                for split in 0..=bytes.len() {
                    let (first, second) = bytes.split_at(split);
                    assert_eq!(records_of(&[first, second]), [record, record]);
                }
                let single: Vec<_> = bytes.chunks(1).collect();
                assert_eq!(records_of(&single), [record, record]);
            }
            // Not ended, so not complete.
            assert_eq!(records_of(&[line.as_bytes()]), []);
        }
    }

    #[test]
    fn no_part_of_an_oversized_or_undecodable_line_is_a_record() {
        let good = b"[helper-session] recovery succeeded\n";
        for padding in [MAX_LINE_BYTES, 10 * MAX_LINE_BYTES] {
            let mut input = vec![b'x'; padding];
            input.extend_from_slice(good);
            // The end of the line is, by itself, a record.
            assert_eq!(records_of(&[&input]), []);
            assert_eq!(records_of(&[&input[..padding], &input[padding..]]), []);
            for chunk in [1, 7, 4096] {
                let chunks: Vec<_> = input.chunks(chunk).chain([&good[..]]).collect();
                assert_eq!(records_of(&chunks), [HelperRecord::RecoverySucceeded]);
            }
        }
        let undecodable = b"\xff\xfe[helper-session] recovery succeeded\n\xc3\n";
        assert_eq!(records_of(&[undecodable]), []);
        assert_eq!(
            records_of(&[undecodable, good]),
            [HelperRecord::RecoverySucceeded]
        );
    }

    // ---- the log -----------------------------------------------------------

    fn timing_of(exchanges: u64) -> HelperRecord {
        parse_helper_record(&changed("exchanges=3", &format!("exchanges={exchanges}"))).unwrap()
    }

    #[test]
    fn a_log_keeps_the_newest_records_in_order() {
        let mut log = HelperLog::new(7, NativeRoute::Camera).unwrap();
        assert_eq!(log.diagnostics().records, []);
        for count in 1..=1000 {
            log.push(7, timing_of(count));
            let first = count.saturating_sub(MAX_HELPER_RECORDS as u64) + 1;
            let expected: Vec<_> = (first..=count).map(timing_of).collect();
            assert_eq!(log.diagnostics().records, expected);
        }
        assert!(log.records.capacity() <= 2 * MAX_HELPER_RECORDS);
        // Even full, with the longest records, it is a small snapshot.
        let longest = fixture().last().unwrap().0.clone();
        for _ in 0..MAX_HELPER_RECORDS {
            log.push(7, parse_helper_record(&longest).unwrap());
        }
        let wire = serde_json::to_string(&log.diagnostics()).unwrap();
        assert!(wire.len() < 8 * 1024, "{}", wire.len());
    }

    #[test]
    fn a_log_takes_records_of_its_own_session_until_it_is_closed() {
        let mut log = HelperLog::new(2, NativeRoute::CameraUpperBody).unwrap();
        log.push(1, timing_of(1));
        log.push(3, timing_of(3));
        assert_eq!(log.diagnostics().records, []);
        log.push(2, timing_of(2));
        log.close();
        log.push(2, timing_of(4));
        assert_eq!(log.diagnostics().records, [timing_of(2)]);
    }

    #[test]
    fn records_are_attributed_only_where_a_single_helper_runs() {
        let helper = |route| HelperLog::new(1, route).map(|log| log.diagnostics().helper);
        assert_eq!(helper(NativeRoute::Dummy), None);
        assert_eq!(helper(NativeRoute::Camera), Some(HelperAttribution::Face));
        assert_eq!(
            helper(NativeRoute::CameraUpperBody),
            Some(HelperAttribution::Unknown)
        );
    }
}
