//! The private `[pose-recovery]` record of Native Core's Face + Pose route.
//!
//! Native Core replaces the Pose helper after a recoverable result timeout, a
//! bounded number of times (`docs/TRACKING_SPEC.md` §18.8). After the first
//! such timeout it writes one line to its stderr whenever its account of that
//! changed, at most once per second. The grammar, and what each field means,
//! is in `docs/POSE_RUNTIME_DIAGNOSTICS.md` §5.
//!
//! This parser accepts exactly that grammar and rebuilds every value, as that
//! of the Pose report does. A record whose values contradict each other is
//! refused too. Nothing here measures a delay, and a state that was too short
//! to be reported shows only in the counts.
//!
//! A record is evidence for display only and decides nothing.

use super::pose_diagnostics::{failure_reason, Fields, PoseFailureReason};
use serde::Serialize;

/// Attempts per failure streak; part of the grammar.
const LIMIT: u64 = 3;
const PREFIX: &str = "[pose-recovery] v=1 ";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum PoseRecoveryState {
    /// No attempt is in use.
    Idle,
    /// An attempt is consumed; its replacement is not launched yet.
    Backoff,
    /// The replacement has not returned a result yet.
    Starting,
    /// The replacement returned a result.
    Recovered,
    /// Final for the session: another recoverable timeout, no attempt left.
    Exhausted,
    /// Final for the session: any other failure.
    Unrecoverable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PoseRecovery {
    pub state: PoseRecoveryState,
    /// Attempts consumed by the current failure streak.
    pub attempt: u64,
    pub limit: u64,
    /// The latest failure that interrupted or ended the lane. `None` only
    /// while nothing has failed.
    pub failure: Option<PoseFailureReason>,
    /// The counts are cumulative over the session, saturated at nine digits.
    pub timeouts: u64,
    pub launched: u64,
    pub recovered: u64,
    /// Healthy periods that restored every attempt.
    pub resets: u64,
}

fn state(text: &str) -> Option<PoseRecoveryState> {
    Some(match text {
        "idle" => PoseRecoveryState::Idle,
        "backoff" => PoseRecoveryState::Backoff,
        "starting" => PoseRecoveryState::Starting,
        "recovered" => PoseRecoveryState::Recovered,
        "exhausted" => PoseRecoveryState::Exhausted,
        "unrecoverable" => PoseRecoveryState::Unrecoverable,
        _ => return None,
    })
}

impl PoseRecovery {
    /// Whether the values can be those of one session, by their definitions.
    fn is_consistent(&self) -> bool {
        use PoseRecoveryState::*;
        // A timeout comes before its launch, a launch before its result, and a
        // healthy period after one.
        let counts = self.attempt <= self.timeouts
            && self.launched <= self.timeouts
            && self.recovered <= self.launched
            && self.resets <= self.recovered;
        // Only a result timeout is recovered from, so any other failure ends
        // the lane.
        let failure = match self.failure {
            None => self.timeouts == 0 && self.state == Idle,
            Some(PoseFailureReason::ResultTimeout) => self.timeouts > 0,
            Some(_) => self.timeouts > 0 && self.state == Unrecoverable,
        };
        let state = match self.state {
            Idle => self.attempt == 0 && (self.resets > 0 || self.timeouts == 0),
            Backoff => self.attempt > 0,
            Starting => self.attempt > 0 && self.launched > 0,
            Recovered => self.attempt > 0 && self.recovered > 0,
            Exhausted => self.attempt == LIMIT && self.timeouts > LIMIT,
            Unrecoverable => true,
        };
        self.attempt <= LIMIT && counts && failure && state
    }

    /// Whether this can be a later record of the same session: nothing follows
    /// a final state, and no cumulative count decreases.
    pub fn can_follow(&self, earlier: &Self) -> bool {
        !matches!(
            earlier.state,
            PoseRecoveryState::Exhausted | PoseRecoveryState::Unrecoverable
        ) && self.timeouts >= earlier.timeouts
            && self.launched >= earlier.launched
            && self.recovered >= earlier.recovered
            && self.resets >= earlier.resets
    }
}

/// Parses one complete line, or returns `None` if it is not exactly a record.
pub fn parse_pose_recovery(line: &str) -> Option<PoseRecovery> {
    let mut fields = Fields::new(line.strip_prefix(PREFIX)?);
    // Struct fields are evaluated in the order written: that of the grammar.
    let recovery = PoseRecovery {
        state: state(fields.value("state")?)?,
        attempt: fields.count("attempt")?,
        limit: fields.count("limit").filter(|&limit| limit == LIMIT)?,
        failure: failure_reason(fields.value("failure")?)?,
        timeouts: fields.count("timeouts")?,
        launched: fields.count("launched")?,
        recovered: fields.count("recovered")?,
        resets: fields.count("resets")?,
    };
    (fields.end() && recovery.is_consistent()).then_some(recovery)
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use crate::native_runtime::pose_diagnostics::{parse_pose_report, tests::MEASURED};
    use serde_json::Value;

    /// The records that the Studio tests take as the backend's, with their
    /// lines: both sides use the same wire format.
    fn fixture() -> Vec<Value> {
        let fixture: Value = serde_json::from_str(include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../fixtures/pose-recovery/records.json"
        )))
        .unwrap();
        fixture["records"].as_array().unwrap().clone()
    }

    pub fn line(name: &str) -> String {
        let records = fixture();
        let record = records.iter().find(|record| record["name"] == name);
        record.expect(name)["line"].as_str().unwrap().into()
    }

    fn parsed(name: &str) -> PoseRecovery {
        parse_pose_recovery(&line(name)).expect(name)
    }

    /// The named line with one change, which must apply.
    fn changed(name: &str, from: &str, to: &str) -> String {
        let line = line(name);
        assert_eq!(line.matches(from).count(), 1, "{from}");
        line.replace(from, to)
    }

    fn assert_refused(line: &str) {
        assert_eq!(parse_pose_recovery(line), None, "{line:?}");
    }

    #[test]
    fn the_grammar_is_that_of_native_core() {
        let smoke = include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../native/tracker-core/src/pose_runtime_diagnostics_smoke.cpp"
        ));
        // The C++ literals are split over lines.
        let (_, smoke) = smoke.split_once("void testRecoveryLine()").unwrap();
        let literals: String = smoke.split('"').skip(1).step_by(2).collect();
        // The two lines that Native Core's formatter is required to write.
        for name in ["initial", "recovered"] {
            assert!(literals.contains(&format!("{}\\n", line(name))), "{name}");
        }
        let source = include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../native/tracker-core/src/pose_runtime_diagnostics.cpp"
        ));
        let (_, labels) = source
            .split_once("const char* poseRecoveryStateLabel(")
            .unwrap();
        let (labels, _) = labels.split_once("\n}").unwrap();
        let labels: Vec<_> = labels
            .lines()
            .filter(|line| line.contains("case "))
            .map(|line| line.split('"').nth(1).unwrap())
            .collect();
        assert_eq!(labels.len(), 6);
        assert!(labels.iter().all(|label| state(label).is_some()));
    }

    #[test]
    fn every_state_has_its_wire_format() {
        let mut states = Vec::new();
        for case in fixture() {
            let recovery = parse_pose_recovery(case["line"].as_str().unwrap()).unwrap();
            assert_eq!(
                serde_json::to_value(recovery).unwrap(),
                case["snapshot"],
                "{}",
                case["name"]
            );
            if !states.contains(&recovery.state) {
                states.push(recovery.state);
            }
        }
        assert_eq!(states.len(), 6);
    }

    #[test]
    fn every_failure_reason_is_known_and_no_other() {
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
            let line = changed("unrecoverable, later failure", "ready-timeout", label);
            let recovery = parse_pose_recovery(&line).expect(label);
            assert_eq!(recovery.failure, Some(reason));
        }
        for label in [
            "",
            "none",
            "Ready-Timeout",
            "shutdown-timeout",
            "/home/user",
        ] {
            assert_refused(&changed(
                "unrecoverable, later failure",
                "ready-timeout",
                label,
            ));
        }
        for label in ["", "Idle", "failed", "available", "/home/user"] {
            assert_refused(&changed(
                "backoff",
                "state=backoff",
                &format!("state={label}"),
            ));
        }
    }

    #[test]
    fn numbers_are_canonical_and_bounded() {
        let saturated = changed("recovered", "timeouts=6", "timeouts=999999999");
        assert_eq!(
            parse_pose_recovery(&saturated).unwrap().timeouts,
            999_999_999
        );
        for value in [
            "",
            "-",
            "-1",
            "+6",
            "06",
            "6.0",
            "6e0",
            "0x6",
            "1000000000",
            "NaN",
            "\u{666}",
        ] {
            for field in [
                "attempt=2",
                "limit=3",
                "timeouts=6",
                "launched=5",
                "recovered=4",
                "resets=1",
            ] {
                let (key, _) = field.split_once('=').unwrap();
                assert_refused(&changed(
                    "recovered",
                    &format!(" {field}"),
                    &format!(" {key}={value}"),
                ));
            }
        }
        for limit in ["0", "2", "4"] {
            assert_refused(&changed("recovered", "limit=3", &format!("limit={limit}")));
        }
    }

    #[test]
    fn values_that_contradict_each_other_are_no_record() {
        for (name, from, to) in [
            // No attempt is in use, or one is, and never more than the limit.
            ("reset", "attempt=0", "attempt=1"),
            ("backoff", "attempt=1", "attempt=0"),
            ("starting", "attempt=1", "attempt=0"),
            ("recovered", "attempt=2", "attempt=0"),
            ("recovered", "attempt=2", "attempt=4"),
            ("exhausted", "attempt=3", "attempt=2"),
            ("unrecoverable, later failure", "attempt=1", "attempt=2"),
            // The timeout that exhausted the budget is counted too.
            ("exhausted", "timeouts=4", "timeouts=3"),
            // What was counted in this state, and in this order.
            ("starting", "launched=1", "launched=0"),
            ("recovered", "recovered=4 resets=1", "recovered=0 resets=0"),
            ("reset", "resets=1", "resets=0"),
            ("recovered", "timeouts=6", "timeouts=4"),
            ("recovered", "launched=5", "launched=3"),
            ("recovered", "resets=1", "resets=5"),
            // Only a result timeout is recovered from.
            ("backoff", "result-timeout", "child-exit"),
            ("starting", "result-timeout", "unknown"),
            ("recovered", "result-timeout", "none"),
            ("reset", "result-timeout", "none"),
            ("exhausted", "result-timeout", "ready-timeout"),
            ("initial", "failure=none", "failure=result-timeout"),
            ("initial", "state=idle", "state=unrecoverable"),
        ] {
            assert_refused(&changed(name, from, to));
        }
    }

    #[test]
    fn only_the_complete_line_is_a_record() {
        let whole = line("recovered");
        for end in 0..whole.len() {
            assert_refused(&whole[..end]);
        }
        for line in [
            format!("{whole} "),
            format!(" {whole}"),
            format!("{whole}\r"),
            format!("{whole} end"),
            format!("{whole} elapsed=1"),
            changed("recovered", "v=1", "v=2"),
            changed("recovered", "v=1", "v=01"),
            changed("recovered", " v=1", ""),
            changed("recovered", " attempt=2", ""),
            changed("recovered", " attempt=2", "  attempt=2"),
            changed("recovered", " attempt=2", " attempt=2 attempt=2"),
            changed("recovered", " end", " resets=1 end"),
            changed("recovered", " end", " backoff-ms=1000 end"),
            changed("recovered", "attempt=2 limit=3", "limit=3 attempt=2"),
            changed("recovered", "attempt=2", "attempt:2"),
            changed("recovered", "attempt=2", "attempts=2"),
            changed("recovered", "[pose-recovery]", "[face-recovery]"),
            format!("{}{whole}", "x".repeat(4096)),
            whole.replace("timeouts=6", &format!("timeouts={}", "6".repeat(4096))),
            MEASURED.into(),
            "[helper-session] recovery succeeded".into(),
        ] {
            assert_refused(&line);
        }
        // Neither grammar takes the line of the other.
        assert_eq!(parse_pose_report(&whole), None);
    }

    #[test]
    fn no_record_follows_a_final_state_or_lowers_a_count() {
        let order = ["initial", "backoff", "starting", "reset", "recovered"];
        for pair in order.windows(2) {
            let (earlier, later) = (parsed(pair[0]), parsed(pair[1]));
            assert!(later.can_follow(&earlier), "{pair:?}");
            assert!(!earlier.can_follow(&later), "{pair:?}");
        }
        let recovered = parsed("recovered");
        // The next streak begins with a lower attempt: it is no count.
        let next = PoseRecovery {
            state: PoseRecoveryState::Backoff,
            attempt: 1,
            timeouts: 7,
            resets: 2,
            ..recovered
        };
        assert!(next.can_follow(&recovered));
        let lower = |count: fn(&mut PoseRecovery) -> &mut u64| {
            let mut lower = recovered;
            *count(&mut lower) -= 1;
            lower
        };
        for earlier in [
            lower(|record| &mut record.timeouts),
            lower(|record| &mut record.launched),
            lower(|record| &mut record.recovered),
            lower(|record| &mut record.resets),
        ] {
            assert!(recovered.can_follow(&earlier));
            assert!(!earlier.can_follow(&recovered));
        }
        for name in ["exhausted", "unrecoverable, later failure"] {
            assert!(!recovered.can_follow(&parsed(name)), "{name}");
        }
    }
}
