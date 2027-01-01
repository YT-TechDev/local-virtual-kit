//! The private `[pose-diag]` report of Native Core's Face + Pose route.
//!
//! Native Core writes at most one report per second to its stderr. A report is
//! one line of fixed fields in a fixed order: closed labels, counts of at most
//! nine digits and durations in whole milliseconds. The grammar, and what each
//! field means, is in `docs/POSE_RUNTIME_DIAGNOSTICS.md`.
//!
//! This parser accepts exactly that grammar and rebuilds every value, so no
//! text of the stream can reach the renderer. Whatever else the stream holds
//! (other tracker output, a line cut short, another version) is not a report
//! and leaves no trace.

use serde::Serialize;

/// Native Core saturates every count here.
pub(super) const MAX_COUNT: u64 = 999_999_999;
/// Native Core saturates every duration at `MAX_COUNT` microseconds.
const MAX_DURATION_MS: u64 = 1_000_000;
const PREFIX: &str = "[pose-diag] v=1 ";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum PoseLane {
    /// No Pose worker runs, or it has not begun.
    NotStarted,
    Starting,
    Available,
    /// Final for the session.
    Failed,
    Stopping,
    Stopped,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum PoseFailureReason {
    LaunchFailure,
    ReadyTimeout,
    ResultTimeout,
    FrameWriteTimeout,
    FrameAckMismatch,
    MalformedMessage,
    ChildExit,
    /// The helper wrote more diagnostics than its session tolerates.
    StderrLimit,
    /// Native Core could not tell.
    Unknown,
}

/// One duration over the session, in whole milliseconds.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PoseTiming {
    /// `None`: the newest event of this kind had no value.
    pub last_ms: Option<u64>,
    pub mean_ms: u64,
    pub max_ms: u64,
}

/// `None`: never measured in this session. A measured zero is a value.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PoseTimings {
    pub frame_interval: Option<PoseTiming>,
    pub capture_submit: Option<PoseTiming>,
    pub capture_dispatch: Option<PoseTiming>,
    pub exchange: Option<PoseTiming>,
    pub result_wait: Option<PoseTiming>,
    pub inference: Option<PoseTiming>,
    pub capture_result: Option<PoseTiming>,
    pub observation_interval: Option<PoseTiming>,
    pub observation_age: Option<PoseTiming>,
}

/// Counts since the session began, saturated at nine digits.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PoseCounts {
    pub frames: u64,
    pub offered: u64,
    pub superseded: u64,
    pub skipped_lane: u64,
    pub skipped_contention: u64,
    pub missed_ticks: u64,
    pub dispatched: u64,
    pub completed: u64,
    pub observed: u64,
    pub partial: u64,
    pub no_detection: u64,
    pub on_time: u64,
    pub late: u64,
    pub expired_dispatch: u64,
    pub expired_publish: u64,
    pub expired_output: u64,
    pub snapshot_contention: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PoseReport {
    pub lane: PoseLane,
    /// Present exactly when the lane failed.
    pub failure_reason: Option<PoseFailureReason>,
    pub counts: PoseCounts,
    pub timings: PoseTimings,
}

/// The latest report of the live session at the time of a read.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PoseDiagnostics {
    /// Time since the report was received.
    pub age_ms: u64,
    #[serde(flatten)]
    pub report: PoseReport,
}

/// Canonical decimal digits: no sign, no leading zero, at most nine digits.
pub(super) fn number(text: &str, max: u64) -> Option<u64> {
    let digits = text.as_bytes();
    if digits.is_empty()
        || digits.len() > 9
        || !digits.iter().all(u8::is_ascii_digit)
        || (digits.len() > 1 && digits[0] == b'0')
    {
        return None;
    }
    text.parse().ok().filter(|&value| value <= max)
}

fn lane(text: &str) -> Option<PoseLane> {
    Some(match text {
        "not-started" => PoseLane::NotStarted,
        "starting" => PoseLane::Starting,
        "available" => PoseLane::Available,
        "failed" => PoseLane::Failed,
        "stopping" => PoseLane::Stopping,
        "stopped" => PoseLane::Stopped,
        _ => return None,
    })
}

/// The outer `None` is not a label of the grammar.
pub(super) fn failure_reason(text: &str) -> Option<Option<PoseFailureReason>> {
    Some(match text {
        "none" => None,
        "launch-failure" => Some(PoseFailureReason::LaunchFailure),
        "ready-timeout" => Some(PoseFailureReason::ReadyTimeout),
        "result-timeout" => Some(PoseFailureReason::ResultTimeout),
        "frame-write-timeout" => Some(PoseFailureReason::FrameWriteTimeout),
        "frame-ack-mismatch" => Some(PoseFailureReason::FrameAckMismatch),
        "malformed-message" => Some(PoseFailureReason::MalformedMessage),
        "child-exit" => Some(PoseFailureReason::ChildExit),
        "stderr-limit" => Some(PoseFailureReason::StderrLimit),
        "unknown" => Some(PoseFailureReason::Unknown),
        _ => return None,
    })
}

/// `last/mean/max`. The outer `None` is not a duration of the grammar.
fn timing(text: &str, last_may_be_missing: bool) -> Option<Option<PoseTiming>> {
    if text == "-/-/-" {
        return Some(None);
    }
    let mut parts = text.split('/');
    let (last, mean, max) = (parts.next()?, parts.next()?, parts.next()?);
    if parts.next().is_some() {
        return None;
    }
    let last_ms = match last {
        "-" if last_may_be_missing => None,
        last => Some(number(last, MAX_DURATION_MS)?),
    };
    let mean_ms = number(mean, MAX_DURATION_MS)?;
    let max_ms = number(max, MAX_DURATION_MS)?;
    (mean_ms <= max_ms && last_ms.is_none_or(|last| last <= max_ms)).then_some(Some(PoseTiming {
        last_ms,
        mean_ms,
        max_ms,
    }))
}

/// The fields of one line, taken in the order of the grammar.
pub(super) struct Fields<'a>(std::str::Split<'a, char>);

impl<'a> Fields<'a> {
    pub(super) fn new(text: &'a str) -> Self {
        Self(text.split(' '))
    }

    pub(super) fn value(&mut self, key: &str) -> Option<&'a str> {
        self.0.next()?.strip_prefix(key)?.strip_prefix('=')
    }

    pub(super) fn count(&mut self, key: &str) -> Option<u64> {
        number(self.value(key)?, MAX_COUNT)
    }

    /// Whether `end` is what is left, which closes every line.
    pub(super) fn end(mut self) -> bool {
        self.0.next() == Some("end") && self.0.next().is_none()
    }

    fn timing(&mut self, key: &str) -> Option<Option<PoseTiming>> {
        timing(self.value(key)?, false)
    }
}

/// Parses one complete line, or returns `None` if it is not exactly a report.
pub fn parse_pose_report(line: &str) -> Option<PoseReport> {
    let mut fields = Fields::new(line.strip_prefix(PREFIX)?);
    // Struct fields are evaluated in the order written: that of the grammar.
    let report = PoseReport {
        lane: lane(fields.value("lane")?)?,
        failure_reason: failure_reason(fields.value("reason")?)?,
        counts: PoseCounts {
            frames: fields.count("frames")?,
            offered: fields.count("offered")?,
            superseded: fields.count("superseded")?,
            skipped_lane: fields.count("skipped-lane")?,
            skipped_contention: fields.count("skipped-contention")?,
            missed_ticks: fields.count("missed-ticks")?,
            dispatched: fields.count("dispatched")?,
            completed: fields.count("completed")?,
            observed: fields.count("observed")?,
            partial: fields.count("partial")?,
            no_detection: fields.count("no-detection")?,
            on_time: fields.count("on-time")?,
            late: fields.count("late")?,
            expired_dispatch: fields.count("expired-dispatch")?,
            expired_publish: fields.count("expired-publish")?,
            expired_output: fields.count("expired-output")?,
            snapshot_contention: fields.count("snapshot-contention")?,
        },
        timings: PoseTimings {
            frame_interval: fields.timing("frame-interval")?,
            capture_submit: fields.timing("capture-submit")?,
            capture_dispatch: fields.timing("capture-dispatch")?,
            exchange: fields.timing("exchange")?,
            result_wait: fields.timing("result-wait")?,
            inference: fields.timing("inference")?,
            capture_result: fields.timing("capture-result")?,
            observation_interval: fields.timing("observation-interval")?,
            observation_age: timing(fields.value("observation-age")?, true)?,
        },
    };
    let consistent = (report.lane == PoseLane::Failed) == report.failure_reason.is_some();
    (fields.end() && consistent).then_some(report)
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;

    /// The two lines that `pose_runtime_diagnostics_smoke.cpp` requires from
    /// Native Core's formatter.
    pub const UNMEASURED: &str = "[pose-diag] v=1 lane=not-started reason=none frames=0 offered=0 superseded=0 skipped-lane=0 skipped-contention=0 missed-ticks=0 dispatched=0 completed=0 observed=0 partial=0 no-detection=0 on-time=0 late=0 expired-dispatch=0 expired-publish=0 expired-output=0 snapshot-contention=0 frame-interval=-/-/- capture-submit=-/-/- capture-dispatch=-/-/- exchange=-/-/- result-wait=-/-/- inference=-/-/- capture-result=-/-/- observation-interval=-/-/- observation-age=-/-/- end";
    pub const MEASURED: &str = "[pose-diag] v=1 lane=failed reason=result-timeout frames=1 offered=2 superseded=3 skipped-lane=4 skipped-contention=5 missed-ticks=6 dispatched=7 completed=8 observed=9 partial=10 no-detection=11 on-time=12 late=13 expired-dispatch=14 expired-publish=15 expired-output=16 snapshot-contention=17 frame-interval=33/35/36 capture-submit=0/0/0 capture-dispatch=40/40/40 exchange=50/50/50 result-wait=49/49/49 inference=-/-/- capture-result=90/90/90 observation-interval=200/200/200 observation-age=-/150/250 end";

    fn timing_of(last_ms: Option<u64>, mean_ms: u64, max_ms: u64) -> Option<PoseTiming> {
        Some(PoseTiming {
            last_ms,
            mean_ms,
            max_ms,
        })
    }

    /// `MEASURED` with one change, which must apply.
    fn changed(from: &str, to: &str) -> String {
        assert_eq!(MEASURED.matches(from).count(), 1, "{from}");
        MEASURED.replace(from, to)
    }

    #[test]
    fn the_grammar_is_that_of_native_core() {
        let smoke = include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../native/tracker-core/src/pose_runtime_diagnostics_smoke.cpp"
        ));
        // The C++ literals are split over lines.
        let literals: String = smoke
            .lines()
            .filter_map(|line| line.trim().strip_prefix('"'))
            .filter_map(|line| line.trim_end_matches(';').strip_suffix('"'))
            .collect();
        for line in [UNMEASURED, MEASURED] {
            assert!(literals.contains(&format!("{line}\\n")), "{line}");
        }
    }

    #[test]
    fn a_report_is_rebuilt_field_by_field() {
        let report = parse_pose_report(MEASURED).unwrap();
        assert_eq!(report.lane, PoseLane::Failed);
        assert_eq!(
            report.failure_reason,
            Some(PoseFailureReason::ResultTimeout)
        );
        let counts = serde_json::to_value(report.counts).unwrap();
        for (index, key) in [
            "frames",
            "offered",
            "superseded",
            "skippedLane",
            "skippedContention",
            "missedTicks",
            "dispatched",
            "completed",
            "observed",
            "partial",
            "noDetection",
            "onTime",
            "late",
            "expiredDispatch",
            "expiredPublish",
            "expiredOutput",
            "snapshotContention",
        ]
        .iter()
        .enumerate()
        {
            assert_eq!(counts[key], index as u64 + 1, "{key}");
        }
        assert_eq!(counts.as_object().unwrap().len(), 17);
        let timings = report.timings;
        assert_eq!(timings.frame_interval, timing_of(Some(33), 35, 36));
        assert_eq!(timings.observation_age, timing_of(None, 150, 250));
    }

    #[test]
    fn an_unmeasured_duration_is_not_a_measured_zero() {
        let unmeasured = parse_pose_report(UNMEASURED).unwrap();
        assert_eq!(unmeasured.failure_reason, None);
        assert_eq!(unmeasured.counts.frames, 0);
        let timings = serde_json::to_value(unmeasured.timings).unwrap();
        let timings = timings.as_object().unwrap();
        assert_eq!(timings.len(), 9);
        assert!(timings.values().all(serde_json::Value::is_null));

        let measured = parse_pose_report(MEASURED).unwrap().timings;
        assert_eq!(measured.capture_submit, timing_of(Some(0), 0, 0));
        assert_eq!(measured.inference, None);
    }

    #[test]
    fn every_label_of_native_core_is_known_and_no_other() {
        for (label, lane) in [
            ("not-started", PoseLane::NotStarted),
            ("starting", PoseLane::Starting),
            ("available", PoseLane::Available),
            ("stopping", PoseLane::Stopping),
            ("stopped", PoseLane::Stopped),
        ] {
            let line = UNMEASURED.replace("not-started", label);
            assert_eq!(parse_pose_report(&line).unwrap().lane, lane);
        }
        for (label, reason) in [
            ("launch-failure", PoseFailureReason::LaunchFailure),
            ("ready-timeout", PoseFailureReason::ReadyTimeout),
            ("result-timeout", PoseFailureReason::ResultTimeout),
            ("frame-write-timeout", PoseFailureReason::FrameWriteTimeout),
            ("frame-ack-mismatch", PoseFailureReason::FrameAckMismatch),
            ("malformed-message", PoseFailureReason::MalformedMessage),
            ("child-exit", PoseFailureReason::ChildExit),
            ("stderr-limit", PoseFailureReason::StderrLimit),
            ("unknown", PoseFailureReason::Unknown),
        ] {
            let line = changed("result-timeout", label);
            assert_eq!(
                parse_pose_report(&line).unwrap().failure_reason,
                Some(reason)
            );
        }
        for label in ["", "Result-Timeout", "shutdown-timeout", "/home/user"] {
            assert_eq!(parse_pose_report(&changed("result-timeout", label)), None);
        }
        // A reason belongs to a failure, and a failure has one.
        assert_eq!(parse_pose_report(&changed("result-timeout", "none")), None);
        assert_eq!(parse_pose_report(&changed("failed", "available")), None);
    }

    #[test]
    fn numbers_are_canonical_and_bounded() {
        let saturated = parse_pose_report(&changed("frames=1 ", "frames=999999999 ")).unwrap();
        assert_eq!(saturated.counts.frames, MAX_COUNT);
        for value in [
            "",
            "-1",
            "+1",
            "01",
            "1.0",
            "1e3",
            "0x1",
            "1000000000",
            "NaN",
            "\u{661}",
        ] {
            let line = changed("frames=1 ", &format!("frames={value} "));
            assert_eq!(parse_pose_report(&line), None, "{value}");
        }
        let longest = changed("33/35/36", "1000000/1000000/1000000");
        assert_eq!(
            parse_pose_report(&longest).unwrap().timings.frame_interval,
            timing_of(Some(MAX_DURATION_MS), MAX_DURATION_MS, MAX_DURATION_MS)
        );
        for value in [
            "1/1/1000001",
            "33/35",
            "33/35/36/37",
            "33/37/36",
            "37/35/36",
            "-/35/36", // only the observation age may lack its last value
            "33/-/36",
            "33/35/-",
            "-",
            "",
        ] {
            assert_eq!(
                parse_pose_report(&changed("33/35/36", value)),
                None,
                "{value}"
            );
        }
        for value in ["-/-/250", "-/251/250", "-/150/-"] {
            assert_eq!(parse_pose_report(&changed("-/150/250", value)), None);
        }
    }

    #[test]
    fn only_the_complete_line_is_a_report() {
        for end in 0..MEASURED.len() {
            assert_eq!(parse_pose_report(&MEASURED[..end]), None, "{end}");
        }
        for line in [
            format!("{MEASURED} "),
            format!(" {MEASURED}"),
            format!("{MEASURED} extra=1"),
            format!("{MEASURED}\r"),
            changed("v=1", "v=2"),
            changed(" frames=1 ", "  frames=1 "),
            changed(" offered=2", ""),
            changed(" offered=2", " offered=2 offered=2"),
            changed("offered=2 superseded=3", "superseded=3 offered=2"),
            changed("offered=2", "offered:2"),
            changed("offered=2", "offered-x=2"),
            "[helper-session] event=helper-session-failed category=result-timeout".into(),
            "[camera] opened index=0".into(),
            "Traceback (most recent call last):".into(),
        ] {
            assert_eq!(parse_pose_report(&line), None, "{line}");
        }
    }

    /// The reports that the Studio tests take as the backend's: both sides use
    /// the same wire format.
    #[test]
    fn shared_reports_have_the_expected_wire_format() {
        let fixture: serde_json::Value = serde_json::from_str(include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../fixtures/pose-diagnostics/reports.json"
        )))
        .unwrap();
        let reports = fixture["reports"].as_array().unwrap();
        for line in [UNMEASURED, MEASURED] {
            assert!(reports.iter().any(|report| report["line"] == line));
        }
        for case in reports {
            let report = parse_pose_report(case["line"].as_str().unwrap()).unwrap();
            let age_ms = case["snapshot"]["ageMs"].as_u64().unwrap();
            assert_eq!(
                serde_json::to_value(PoseDiagnostics { age_ms, report }).unwrap(),
                case["snapshot"],
                "{}",
                case["name"]
            );
        }
    }
}
