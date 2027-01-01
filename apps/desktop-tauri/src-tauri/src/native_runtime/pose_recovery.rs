//! The private `[pose-recovery]` record of Native Core's Face + Pose route.
//!
//! Native Core replaces the Pose helper after a recoverable result timeout, a
//! bounded number of times (`docs/TRACKING_SPEC.md` §18.8). After the first
//! such timeout it writes one line to its stderr whenever its account of that
//! changed, at most once per second. The grammar, and what each field means,
//! is in `docs/POSE_RUNTIME_DIAGNOSTICS.md` §5.
//!
//! This parser accepts exactly that grammar and rebuilds every value, as that
//! of the Pose report does. A record whose values no session of Native Core can
//! have is refused too. Nothing here measures a delay, and a state that was too
//! short to be reported shows only in the counts.
//!
//! A record is evidence for display only and decides nothing.

use super::pose_diagnostics::{failure_reason, Fields, PoseFailureReason, MAX_COUNT};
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
    /// Whether one session can have these values. They follow from the worker in
    /// Native Core and its budget (`pose_lane_worker.cpp`,
    /// `pose_recovery_policy.h`):
    ///
    /// - A recoverable timeout consumes an attempt. Only the last one may not:
    ///   none was left, or a stop came first.
    /// - A consumed attempt launches one replacement. Only the last one may not
    ///   have: it still waits, or the lane ended before.
    /// - A reset ends a streak of one to `LIMIT` attempts whose last replacement
    ///   returned a result.
    fn is_consistent(&self) -> bool {
        use PoseFailureReason::{LaunchFailure, ReadyTimeout, ResultTimeout, Unknown};
        use PoseRecoveryState::*;
        let Self {
            state,
            attempt,
            failure,
            timeouts,
            launched,
            recovered,
            resets,
            ..
        } = *self;
        // One more than a count, as a line reports it: at the bound a line no
        // longer tells them apart.
        let next = |count: u64| (count + 1).min(MAX_COUNT);
        // Whether the ended streaks and this one can have consumed so many. No
        // count exceeds nine digits, so nothing here overflows.
        let budget = |consumed: u64| {
            (resets + attempt).min(MAX_COUNT) <= consumed && consumed <= resets * LIMIT + attempt
        };
        let in_streak = attempt > 0;
        let all_launched = launched == timeouts && budget(timeouts);
        let last_not_launched = in_streak && timeouts == next(launched) && budget(timeouts);
        let last_not_consumed = timeouts == next(launched) && budget(launched);
        let last_without_result = in_streak && all_launched && next(recovered) <= launched;

        let state = match (state, failure) {
            (Idle, None | Some(ResultTimeout)) => !in_streak && all_launched,
            (Backoff, Some(ResultTimeout)) => last_not_launched,
            (Starting, Some(ResultTimeout)) => last_without_result,
            (Recovered, Some(ResultTimeout)) => {
                in_streak && all_launched && next(resets) <= recovered
            }
            (Exhausted, Some(ResultTimeout)) => attempt == LIMIT && last_not_consumed,
            // The old helper was not released, or a stop came first, or the
            // timeout was not a recoverable one.
            (Unrecoverable, Some(ResultTimeout)) => {
                last_not_launched || (attempt < LIMIT && last_not_consumed) || all_launched
            }
            // Only the start of a replacement fails like this.
            (Unrecoverable, Some(LaunchFailure | ReadyTimeout)) => last_without_result,
            // Also an error while the attempt waited.
            (Unrecoverable, Some(Unknown)) => last_not_launched || all_launched,
            (Unrecoverable, Some(_)) => all_launched,
            // Only a result timeout is recovered from.
            _ => false,
        };
        // Ended streaks with a result, and replacements with one.
        let results = resets <= recovered && recovered <= launched;
        state && results && (timeouts > 0) == failure.is_some() && attempt <= LIMIT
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

    /// Native Core's formatter is tested with this line, whose counts its
    /// worker cannot reach: two attempts after one reset are at most five.
    pub const IMPOSSIBLE: &str = "[pose-recovery] v=1 state=recovered attempt=2 limit=3 \
         failure=result-timeout timeouts=6 launched=5 recovered=4 resets=1 end";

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
        for line in [line("initial"), IMPOSSIBLE.into()] {
            assert!(literals.contains(&format!("{line}\\n")), "{line}");
        }
        // The second differs from a record in its numbers only.
        let words = |line: &str| line.replace(|c: char| c.is_ascii_digit(), "");
        assert_eq!(words(IMPOSSIBLE), words(&line("recovered")));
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
        for field in [
            "attempt=2",
            "limit=3",
            "timeouts=4",
            "launched=4",
            "recovered=3",
            "resets=1",
        ] {
            let (key, number) = field.split_once('=').unwrap();
            let arabic = char::from_u32(0x660 + number.parse::<u32>().unwrap()).unwrap();
            for value in [
                "".into(),
                "-".into(),
                "NaN".into(),
                "1000000000".into(),
                format!("-{number}"),
                format!("+{number}"),
                format!("0{number}"),
                format!("{number}.0"),
                format!("{number}e0"),
                format!("0x{number}"),
                arabic.to_string(),
            ] {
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

    /// Every record that can follow this one without one in between, by the
    /// transitions of `PoseLaneWorker::State` in Native Core. The counts are
    /// not saturated.
    fn successors(record: PoseRecovery) -> Vec<PoseRecovery> {
        use PoseFailureReason::*;
        use PoseRecoveryState::*;
        let ended = |failure| PoseRecovery {
            state: Unrecoverable,
            failure: Some(failure),
            ..record
        };
        if matches!(record.state, Exhausted | Unrecoverable) {
            return Vec::new();
        }
        if record.state == Backoff {
            let starting = PoseRecovery {
                state: Starting,
                launched: record.launched + 1,
                ..record
            };
            // admitReplacement(): launched, not released, or an exception.
            return vec![starting, ended(ResultTimeout), ended(Unknown)];
        }
        // beginRecovery() counts the timeout first.
        let timeout = PoseRecovery {
            failure: Some(ResultTimeout),
            timeouts: record.timeouts + 1,
            ..record
        };
        let mut next = if record.attempt == LIMIT {
            vec![PoseRecovery {
                state: Exhausted,
                ..timeout
            }]
        } else {
            let backoff = PoseRecovery {
                state: Backoff,
                attempt: record.attempt + 1,
                ..timeout
            };
            // Or a stop has closed the slot.
            let refused = PoseRecovery {
                state: Unrecoverable,
                ..timeout
            };
            vec![backoff, refused]
        };
        if record.timeouts > 0 {
            // An exchange failed otherwise; before a first timeout no such
            // record is written.
            next.extend(
                [
                    ResultTimeout,
                    FrameWriteTimeout,
                    FrameAckMismatch,
                    MalformedMessage,
                    ChildExit,
                    StderrLimit,
                    Unknown,
                ]
                .map(ended),
            );
        }
        match record.state {
            Starting => {
                next.push(PoseRecovery {
                    state: Recovered,
                    recovered: record.recovered + 1,
                    ..record
                });
                next.extend([LaunchFailure, ReadyTimeout].map(ended));
            }
            Recovered => next.push(PoseRecovery {
                state: Idle,
                attempt: 0,
                resets: record.resets + 1,
                ..record
            }),
            _ => {}
        }
        next
    }

    /// Every record from `first` on with at most so many timeouts.
    fn reachable(first: PoseRecovery, timeouts: u64) -> Vec<PoseRecovery> {
        let mut records = vec![first];
        let mut at = 0;
        while let Some(&record) = records.get(at) {
            at += 1;
            for next in successors(record) {
                // Each is taken after the one before it. That holds over skipped
                // ones too: counts only rise, and nothing follows a final state.
                assert!(next.can_follow(&record), "{next:?} after {record:?}");
                if next.timeouts <= timeouts && !records.contains(&next) {
                    records.push(next);
                }
            }
        }
        records
    }

    #[test]
    fn a_record_is_taken_exactly_when_native_core_can_reach_it() {
        use PoseRecoveryState::*;
        // Two resets and two attempts more.
        const MOST: u64 = 8;
        let records = reachable(parsed("initial"), MOST);
        for record in &records {
            assert!(record.is_consistent(), "{record:?}");
        }
        // So these are all there are, if there are no more of them.
        let mut taken = 0;
        let reasons = [
            "none",
            "launch-failure",
            "ready-timeout",
            "result-timeout",
            "frame-write-timeout",
            "frame-ack-mismatch",
            "malformed-message",
            "child-exit",
            "stderr-limit",
            "unknown",
        ]
        .map(|label| failure_reason(label).unwrap());
        for state in [Idle, Backoff, Starting, Recovered, Exhausted, Unrecoverable] {
            for failure in reasons {
                for attempt in 0..=LIMIT + 1 {
                    for counts in 0..(MOST + 1).pow(4) {
                        let count = |place| counts / (MOST + 1).pow(place) % (MOST + 1);
                        let record = PoseRecovery {
                            state,
                            attempt,
                            limit: LIMIT,
                            failure,
                            timeouts: count(0),
                            launched: count(1),
                            recovered: count(2),
                            resets: count(3),
                        };
                        taken += usize::from(record.is_consistent());
                    }
                }
            }
        }
        assert_eq!(taken, records.len());
    }

    #[test]
    fn the_budget_bounds_the_attempts_of_a_record() {
        assert_refused(IMPOSSIBLE);
        let recovered = |attempt: u64, counts: &str| {
            format!(
                "[pose-recovery] v=1 state=recovered attempt={attempt} limit=3 \
                 failure=result-timeout {counts} end"
            )
        };
        // Before a reset the counts are those of the one streak.
        for (attempt, counts) in [
            (1, "timeouts=1 launched=1 recovered=1 resets=0"),
            (3, "timeouts=3 launched=3 recovered=1 resets=0"),
            // After one they hold one to three attempts more, and after two
            // twice as many.
            (2, "timeouts=3 launched=3 recovered=2 resets=1"),
            (2, "timeouts=5 launched=5 recovered=4 resets=1"),
            (3, "timeouts=9 launched=9 recovered=9 resets=2"),
        ] {
            let line = recovered(attempt, counts);
            assert!(parse_pose_recovery(&line).is_some(), "{line}");
        }
        for (attempt, counts) in [
            (1, "timeouts=2 launched=2 recovered=1 resets=0"),
            (2, "timeouts=2 launched=2 recovered=2 resets=1"),
            (2, "timeouts=6 launched=6 recovered=4 resets=1"),
            (3, "timeouts=10 launched=10 recovered=9 resets=2"),
            // The timeout after the latest launch begins the next backoff.
            (2, "timeouts=5 launched=4 recovered=4 resets=1"),
            // The result that ended the earlier streak was another one.
            (2, "timeouts=5 launched=5 recovered=1 resets=1"),
        ] {
            assert_refused(&recovered(attempt, counts));
        }
    }

    #[test]
    fn saturated_counts_are_compared_as_far_as_they_are_known() {
        // Native Core counts on and writes the bound.
        let written = |record: PoseRecovery| PoseRecovery {
            timeouts: record.timeouts.min(MAX_COUNT),
            launched: record.launched.min(MAX_COUNT),
            recovered: record.recovered.min(MAX_COUNT),
            resets: record.resets.min(MAX_COUNT),
            ..record
        };
        let attempts = MAX_COUNT - 3;
        // As few resets as so many attempts allow, and as many.
        for (recovered, resets) in [
            (attempts / LIMIT, attempts / LIMIT),
            (attempts, attempts / LIMIT),
            (attempts, attempts),
        ] {
            let first = PoseRecovery {
                timeouts: attempts,
                launched: attempts,
                recovered,
                resets,
                ..parsed("reset")
            };
            let records = reachable(first, MAX_COUNT + 3);
            assert!(records.iter().any(|record| record.launched > MAX_COUNT));
            for record in records {
                assert!(written(record).is_consistent(), "{record:?}");
            }
        }
        let bound = |timeouts, launched, recovered, resets| PoseRecovery {
            timeouts,
            launched,
            recovered,
            resets,
            ..parsed("recovered")
        };
        const MAX: u64 = MAX_COUNT;
        assert!(bound(MAX, MAX, MAX, MAX).is_consistent());
        for record in [
            // One of them is below the bound, and so known.
            bound(MAX, MAX - 1, MAX - 1, MAX / 3),
            bound(MAX, MAX, MAX, MAX / 3 - 1),
            bound(MAX - 1, MAX - 1, MAX - 1, MAX - 1),
        ] {
            assert!(!record.is_consistent(), "{record:?}");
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
            ("exhausted", "timeouts=4", "timeouts=5"),
            ("exhausted", "launched=3", "launched=4"),
            // What was launched, and what returned a result, in this state.
            ("backoff", "launched=0", "launched=1"),
            ("starting", "launched=1", "launched=0"),
            ("starting", "recovered=0", "recovered=1"),
            ("recovered", "recovered=3", "recovered=1"),
            ("reset", "resets=1", "resets=0"),
            ("recovered", "timeouts=4", "timeouts=3"),
            ("recovered", "launched=4", "launched=3"),
            ("recovered", "recovered=3", "recovered=5"),
            ("recovered", "resets=1", "resets=4"),
            // A replacement that did not start returned no result.
            ("unrecoverable, later failure", "recovered=0", "recovered=1"),
            ("unrecoverable, later failure", "launched=1", "launched=0"),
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
            whole.replace("timeouts=4", &format!("timeouts={}", "4".repeat(4096))),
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
            timeouts: 5,
            resets: 2,
            ..recovered
        };
        assert!(next.is_consistent() && next.can_follow(&recovered));
        // What was skipped is no contradiction: here two whole streaks.
        let later = parsed("exhausted");
        let later = PoseRecovery {
            timeouts: 10,
            launched: 9,
            recovered: 5,
            resets: 2,
            ..later
        };
        assert!(later.is_consistent() && later.can_follow(&parsed("backoff")));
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
