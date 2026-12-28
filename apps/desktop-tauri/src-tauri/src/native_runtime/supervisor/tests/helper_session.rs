//! The helper records of a session: from the stderr of its tracker to the
//! snapshot, over the end of the session, and never into another one. The
//! launcher is the fake of the parent module.
//!
//! Nothing here waits for something not to happen: a test that expects no
//! effect first reads the stream to its end, or holds the reader at the point
//! in question.

use super::*;
use crate::native_runtime::helper_diagnostics::{
    parse_helper_record, HelperAttribution, HelperRecord, MAX_HELPER_RECORDS,
};
use std::sync::mpsc::RecvTimeoutError;

const CAMERA_ROUTES: [NativeRoute; 2] = [NativeRoute::Camera, NativeRoute::CameraUpperBody];
const TIMEOUT: &str = "[helper-session] session failed (category=result-timeout)";
const TIMING: &str = "[helper-session] failure timing (generation=1, exchanges=240, ageMs=8123, writeMs=3, maxGapMs=18, overshootMs=14, lastWaitMs=31, maxWaitMs=70, slowWaits=2, lastInferenceMs=0, maxInferenceMs=60)";
const CLEANUP: &str = "[helper-session] recovery gen1-cleanup (disposition=confirmed-release)";
const RECOVERED: &str = "[helper-session] recovery succeeded";
const EXITED: &str = "[helper-session] session failed (category=child-exit)";

fn numbered(exchanges: u64) -> String {
    TIMING.replace("exchanges=240", &format!("exchanges={exchanges}"))
}

fn parsed<T: AsRef<str>>(lines: &[T]) -> Vec<HelperRecord> {
    let record = |line: &T| parse_helper_record(line.as_ref()).unwrap();
    lines.iter().map(record).collect()
}

fn records(snapshot: &NativeRuntimeSnapshot) -> Vec<HelperRecord> {
    let diagnostics = snapshot.helper_session_diagnostics.as_ref();
    diagnostics.expect("a helper log").records.clone()
}

/// A session whose tracker keeps its streams open after its end.
fn started(route: NativeRoute) -> Harness {
    let h = harness();
    *lock(&h.launcher.behavior) = Behavior {
        keep_stdout_after_exit: true,
        ..Behavior::default()
    };
    begin(&h, route);
    h
}

fn begin(h: &Harness, route: NativeRoute) {
    let started = h.runtime.start_route(route);
    assert_eq!(started.phase, Phase::Starting);
    // Nothing of an earlier session.
    let diagnostics = started.helper_session_diagnostics;
    assert_eq!(
        diagnostics.as_ref().map(|d| d.records.len()),
        (route != NativeRoute::Dummy).then_some(0)
    );
    // Ends the fake's first output.
    let latest = lock(&h.launcher.processes).last().unwrap().clone();
    latest.error_output(b"\n");
}

fn write<T: AsRef<str>>(h: &Harness, session: usize, lines: &[T]) {
    let process = h.launcher.process(session);
    for line in lines {
        process.error_output(format!("{}\n", line.as_ref()).as_bytes());
    }
}

/// Writes records and returns the snapshot that shows exactly `expected`.
fn written<T: AsRef<str>, E: AsRef<str>>(
    h: &Harness,
    session: usize,
    lines: &[T],
    expected: &[E],
) -> NativeRuntimeSnapshot {
    write(h, session, lines);
    let expected = parsed(expected);
    wait_for(&h.runtime, "the records", |s| records(s) == expected)
}

/// Tells when a reader has a parsed line, and holds it there if asked to, and
/// when it has read everything.
struct Readers {
    parsed: Receiver<u64>,
    /// Lets a held reader go on; dropped, it holds none any more.
    release: Option<Sender<()>>,
    ended: Receiver<u64>,
}

impl Readers {
    fn hook(h: &Harness, hold: bool) -> Self {
        let (parsed_sender, parsed) = channel();
        let (ended_sender, ended) = channel();
        let (release, released) = channel::<()>();
        let senders = Mutex::new((parsed_sender, ended_sender));
        let released = Mutex::new(released);
        let hook = move |point| {
            match point {
                TestPoint::DiagnosticParsed { session } if hold => {
                    let _ = lock(&senders).0.send(session);
                    let _ = lock(&released).recv();
                }
                TestPoint::DiagnosticsEnded { session } => {
                    let _ = lock(&senders).1.send(session);
                }
                _ => {}
            }
            true
        };
        assert!(h.runtime.shared.test_hook.set(Box::new(hook)).is_ok());
        Self {
            parsed,
            release: Some(release),
            ended,
        }
    }

    fn wait_parsed(&self, session: u64) {
        assert_eq!(
            self.parsed.recv_timeout(Duration::from_secs(5)),
            Ok(session)
        );
    }

    /// Ends the stderr of a tracker and waits until all of it has been read.
    fn finish(&self, h: &Harness, session: u64) {
        let process = h.launcher.process(session as usize - 1);
        drop(lock(&process.stderr).take());
        assert_eq!(self.ended.recv_timeout(Duration::from_secs(5)), Ok(session));
    }
}

/// Ends the helper threads of a test, also when the test fails.
struct SetOnDrop<'a>(&'a AtomicBool);

impl Drop for SetOnDrop<'_> {
    fn drop(&mut self) {
        self.0.store(true, Ordering::SeqCst);
    }
}

fn close_streams(h: &Harness) {
    for process in lock(&h.launcher.processes).iter() {
        lock(&process.stdout).take();
        lock(&process.stderr).take();
    }
}

// ---- routes ----------------------------------------------------------------

#[test]
fn both_camera_routes_show_their_records_in_order() {
    let sequence = [TIMEOUT, TIMING, CLEANUP, RECOVERED, EXITED];
    for (route, helper) in [
        (NativeRoute::Camera, HelperAttribution::Face),
        (NativeRoute::CameraUpperBody, HelperAttribution::Unknown),
    ] {
        let h = started(route);
        let shown = written(&h, 0, &sequence, &sequence);
        assert_eq!(
            shown.helper_session_diagnostics.as_ref().unwrap().helper,
            helper
        );
        // Evidence only: a failed helper session is not a failed session, and
        // on the upper-body route not a failed Pose either.
        assert_eq!((shown.phase, shown.error), (Phase::Starting, None));
        assert_eq!(shown.pose_diagnostics, None);
        assert_eq!((shown.frames_accepted, shown.frames_rejected), (0, 0));
        assert!(!shown.cleanup_pending && !shown.operation_pending);
        h.runtime.stop();
        close_streams(&h);
    }
}

#[test]
fn the_dummy_route_has_no_records() {
    let h = started(NativeRoute::Dummy);
    write(&h, 0, &[TIMEOUT, RECOVERED]);
    h.launcher.process(0).line(&frame(1));
    let running = wait_for(&h.runtime, "running", |s| s.phase == Phase::Running);
    assert_eq!(running.helper_session_diagnostics, None);
    // Its stderr is still read to the end, so the tracker never blocks.
    let stopped = h.runtime.stop();
    assert_eq!(stopped.phase, Phase::Stopped);
    assert_eq!(stopped.helper_session_diagnostics, None);
    close_streams(&h);
}

#[test]
fn records_and_pose_reports_share_the_stream_without_loss() {
    let h = started(NativeRoute::CameraUpperBody);
    let failed = String::from_utf8(report_line(0)).unwrap();
    let mut stream = Vec::new();
    for count in 1..=200 {
        stream.extend_from_slice(&report_line(count));
        if count % 50 == 0 {
            stream.extend_from_slice(numbered(count).as_bytes());
            stream.extend_from_slice(b"\r\n");
        }
        // Neither glued to the other is one of them.
        stream.extend_from_slice(format!("{}{TIMEOUT}\n", failed.trim_end()).as_bytes());
        stream.extend_from_slice(format!("{TIMEOUT}{failed}").as_bytes());
    }
    // Reads that end anywhere, also between and within the lines.
    for chunk in stream.chunks(997) {
        h.launcher.process(0).error_output(chunk);
    }
    let last = wait_for(&h.runtime, "the last report", |s| {
        reported_frames(s) == Some(200) && records(s).len() == 4
    });
    assert_eq!(records(&last), parsed(&[50, 100, 150, 200].map(numbered)));
    // The one does not replace or refresh the other.
    h.clock.advance(700);
    let aged = written(
        &h,
        0,
        &[EXITED],
        &[
            numbered(50),
            numbered(100),
            numbered(150),
            numbered(200),
            EXITED.into(),
        ],
    );
    assert_eq!(aged.pose_diagnostics.unwrap().age_ms, 700);
    assert_eq!(
        aged.pose_diagnostics.unwrap().report,
        last.pose_diagnostics.unwrap().report
    );
    h.runtime.stop();
    close_streams(&h);
}

// ---- bounds ----------------------------------------------------------------

#[test]
fn a_flood_leaves_only_the_newest_records_and_no_text() {
    for route in CAMERA_ROUTES {
        let h = started(route);
        let readers = Readers::hook(&h, false);
        let private = "/home/private/secret-model.task";
        let noise = [
            format!("[helper-session] session failed (category={private})"),
            format!("{TIMEOUT} {private}"),
            format!("{private} {TIMEOUT}"),
            "[helper-session] shutdown incomplete (category=child-exit)".into(),
            TIMING.replace("ageMs=8123", "ageMs=1000000000"),
            TIMING.replace("generation=1", "generation=3"),
            format!("{}{TIMEOUT}", "x".repeat(2 * MAX_LINE_BYTES)),
            "[camera] periodic".into(),
        ]
        .join("\n");
        let process = h.launcher.process(0);
        for count in 1..=500 {
            process.error_output(noise.as_bytes());
            process.error_output(b"\n\xff\n");
            process.error_output(format!("{}\n", numbered(count)).as_bytes());
        }
        // Longer than any buffer, ended by a newline, then ended by nothing.
        process.error_output(&vec![b'z'; 1_000_000]);
        process.error_output(format!("\n{RECOVERED}\n{EXITED}").as_bytes());
        // The session goes on meanwhile.
        let version_line = match route {
            NativeRoute::CameraUpperBody => v2_frame(1, &partial_body(1, 0)),
            _ => frame(1),
        };
        assert_eq!(send(&h, 0, &[version_line]).phase, Phase::Running);
        readers.finish(&h, 1);

        let snapshot = h.runtime.snapshot();
        let mut expected: Vec<_> = (482..=500).map(numbered).collect();
        expected.push(RECOVERED.into());
        assert_eq!(expected.len(), MAX_HELPER_RECORDS);
        assert_eq!(records(&snapshot), parsed(&expected));
        assert_eq!((snapshot.frames_accepted, snapshot.frames_rejected), (1, 0));
        let wire = serde_json::to_string(&snapshot).unwrap();
        assert!(!wire.contains("private") && !wire.contains("helper-session]"));
        assert!(wire.len() < 16 * 1024, "{}", wire.len());
        assert_eq!(h.runtime.stop().phase, Phase::Stopped);
        close_streams(&h);
    }
}

// ---- the end of a session --------------------------------------------------

#[test]
fn records_stay_readable_after_the_session_until_the_next_start() {
    for route in CAMERA_ROUTES {
        // A requested stop.
        let h = started(route);
        written(&h, 0, &[TIMEOUT, TIMING], &[TIMEOUT, TIMING]);
        let stopped = h.runtime.stop();
        assert_eq!(
            (stopped.phase, stopped.session_id),
            (Phase::Stopped, Some(1))
        );
        assert_eq!(records(&stopped), parsed(&[TIMEOUT, TIMING]));
        assert_eq!(stopped.pose_diagnostics, None);

        // An unexpected exit; `begin` checks that the first records are gone.
        begin(&h, route);
        written(&h, 1, &[EXITED], &[EXITED]);
        h.launcher.process(1).exit(Some(3));
        let ended = wait_for(&h.runtime, "exit", |s| {
            s.phase == Phase::Error && !s.operation_pending
        });
        assert_eq!((ended.session_id, ended.exit_code), (Some(2), Some(3)));
        assert_eq!(records(&ended), parsed(&[EXITED]));

        // The dummy route shows none of them.
        begin(&h, NativeRoute::Dummy);
        h.runtime.stop();
        close_streams(&h);
    }
}

#[test]
fn a_refused_start_shows_no_records_of_the_session_before_it() {
    let h = harness_with(
        EVERY_ROUTE,
        Box::new(|launch| match launch {
            RouteLaunch::CameraUpperBody(_) => Err(RuntimeErrorCode::PoseModelInvalid),
            _ => Ok(test_plan()),
        }),
    );
    let readers = Readers::hook(&h, false);
    *lock(&h.launcher.behavior) = Behavior {
        keep_stdout_after_exit: true,
        ..Behavior::default()
    };
    begin(&h, NativeRoute::Camera);
    written(&h, 0, &[TIMEOUT], &[TIMEOUT]);
    // While it is live, another start changes nothing.
    let live = h.runtime.start_route(NativeRoute::CameraUpperBody);
    assert_eq!(records(&live), parsed(&[TIMEOUT]));
    h.launcher.process(0).exit(Some(1));
    wait_for(&h.runtime, "exit", |s| {
        s.phase == Phase::Error && !s.operation_pending
    });

    // The snapshot now names a route that those records are not about.
    let refused = h.runtime.start_route(NativeRoute::CameraUpperBody);
    assert_eq!(refused.route, Some(NativeRoute::CameraUpperBody));
    assert_eq!(refused.error, Some(RuntimeErrorCode::PoseModelInvalid));
    assert_eq!(refused.helper_session_diagnostics, None);
    write(&h, 0, &[EXITED]);
    readers.finish(&h, 1);
    assert_eq!(h.runtime.snapshot().helper_session_diagnostics, None);
    close_streams(&h);
}

#[test]
fn a_record_written_before_an_unexpected_exit_is_not_lost() {
    for route in CAMERA_ROUTES {
        let h = started(route);
        let mut readers = Readers::hook(&h, true);
        // The reader has the record when the exit retires the session.
        write(&h, 0, &[EXITED, TIMEOUT]);
        readers.wait_parsed(1);
        h.launcher.process(0).exit(Some(3));
        let ended = wait_for(&h.runtime, "exit", |s| {
            s.phase == Phase::Error && !s.operation_pending
        });
        assert_eq!(ended.error, Some(RuntimeErrorCode::StartupExit));
        assert_eq!(records(&ended), []);
        // It is that session's evidence, as is what is left in the pipe.
        drop(readers.release.take());
        readers.finish(&h, 1);
        let snapshot = h.runtime.snapshot();
        assert_eq!(records(&snapshot), parsed(&[EXITED, TIMEOUT]));
        assert_eq!((snapshot.phase, snapshot.error), (ended.phase, ended.error));
        close_streams(&h);
    }
}

#[test]
fn a_pose_report_written_before_an_exit_is_still_dropped_with_its_session() {
    let h = started(NativeRoute::CameraUpperBody);
    let mut readers = Readers::hook(&h, true);
    h.launcher.process(0).error_output(&report_line(1));
    readers.wait_parsed(1);
    h.launcher.process(0).exit(Some(3));
    wait_for(&h.runtime, "exit", |s| s.phase == Phase::Error);
    drop(readers.release.take());
    readers.finish(&h, 1);
    assert_eq!(h.runtime.snapshot().pose_diagnostics, None);
    close_streams(&h);
}

/// Terminating a tracker and its helpers can make the tracker see the end of a
/// helper first. That is no evidence of a failure.
#[test]
fn a_record_that_arrives_after_a_requested_stop_is_not_evidence() {
    for route in CAMERA_ROUTES {
        let h = started(route);
        let mut readers = Readers::hook(&h, true);
        write(&h, 0, &[EXITED]);
        readers.wait_parsed(1);
        assert_eq!(records(&h.runtime.stop()), []);
        write(&h, 0, &[EXITED, TIMEOUT]);
        drop(readers.release.take());
        readers.finish(&h, 1);
        let snapshot = h.runtime.snapshot();
        assert_eq!(
            (snapshot.phase, records(&snapshot)),
            (Phase::Stopped, vec![])
        );
        close_streams(&h);
    }
}

#[test]
fn an_unconfirmed_end_keeps_the_records_and_takes_no_later_one() {
    let h = started(NativeRoute::Camera);
    let readers = Readers::hook(&h, false);
    let process = h.launcher.process(0);
    process.ignore_terminate.store(true, Ordering::SeqCst);
    written(&h, 0, &[TIMEOUT], &[TIMEOUT]);
    let stopped = h.runtime.stop();
    assert_eq!(
        stopped.error,
        Some(RuntimeErrorCode::TerminationUnconfirmed)
    );
    assert!(stopped.cleanup_pending);
    assert_eq!(records(&stopped), parsed(&[TIMEOUT]));
    write(&h, 0, &[EXITED]);
    readers.finish(&h, 1);
    let snapshot = h.runtime.snapshot();
    assert_eq!(records(&snapshot), parsed(&[TIMEOUT]));
    // The records change nothing about the cleanup and its confirmation.
    assert!(snapshot.cleanup_pending);
    process.exit(Some(0));
    let resolved = wait_for(&h.runtime, "resolved", |s| !s.cleanup_pending);
    assert_eq!(resolved.phase, Phase::Stopped);
    close_streams(&h);
}

// ---- other sessions --------------------------------------------------------

#[test]
fn a_reader_of_an_earlier_session_never_changes_the_next_one() {
    for route in CAMERA_ROUTES {
        for next in CAMERA_ROUTES {
            for exits in [false, true] {
                let h = started(route);
                let mut readers = Readers::hook(&h, true);
                // Held between parsing a line and locking the state.
                write(&h, 0, &[TIMEOUT]);
                readers.wait_parsed(1);
                if exits {
                    h.launcher.process(0).exit(Some(3));
                    wait_for(&h.runtime, "exit", |s| {
                        s.phase == Phase::Error && !s.operation_pending
                    });
                } else {
                    h.runtime.stop();
                }
                begin(&h, next);
                assert_eq!(h.runtime.snapshot().session_id, Some(2));
                drop(readers.release.take());
                // And more of it, while the second session has its own.
                write(&h, 0, &[EXITED]);
                written(&h, 1, &[RECOVERED], &[RECOVERED]);
                write(&h, 0, &[EXITED]);
                readers.finish(&h, 1);
                assert_eq!(records(&h.runtime.snapshot()), parsed(&[RECOVERED]));
                h.runtime.stop();
                close_streams(&h);
            }
        }
    }
}

#[test]
fn records_of_restarting_sessions_are_never_mixed() {
    let h = harness();
    let done = AtomicBool::new(false);
    let sessions = 40;
    std::thread::scope(|scope| {
        // Each tracker writes only its own number, before and during its stop.
        scope.spawn(|| {
            while !done.load(Ordering::SeqCst) {
                let processes = lock(&h.launcher.processes).clone();
                for (index, process) in processes.iter().enumerate() {
                    let line = numbered(index as u64 + 1);
                    process.error_output(format!("\n{line}\n").as_bytes());
                }
                std::thread::yield_now();
            }
        });
        let observer = scope.spawn(|| {
            let mut seen = 0;
            while !done.load(Ordering::SeqCst) {
                let snapshot = h.runtime.snapshot();
                let Some(id) = snapshot.session_id else {
                    continue;
                };
                let own = parsed(&[numbered(id)])[0];
                let records = records(&snapshot);
                assert!(records.len() <= MAX_HELPER_RECORDS);
                assert!(records.iter().all(|record| *record == own), "{id}");
                seen += records.len();
            }
            seen
        });
        let finished = SetOnDrop(&done);
        for id in 1..=sessions {
            let route = CAMERA_ROUTES[id as usize % 2];
            assert_eq!(h.runtime.start_route(route).session_id, Some(id));
            wait_for(&h.runtime, "a record", |s| !records(s).is_empty());
            assert_eq!(h.runtime.stop().phase, Phase::Stopped);
        }
        drop(finished);
        assert!(observer.join().unwrap() > 0);
    });
    assert_eq!(h.launcher.running(), 0);
}

#[test]
fn a_shutdown_does_not_wait_for_a_reader() {
    let h = started(NativeRoute::CameraUpperBody);
    let mut readers = Readers::hook(&h, true);
    write(&h, 0, &[TIMEOUT]);
    readers.wait_parsed(1);
    // The reader is held, and its stream is not at its end.
    assert_eq!(h.runtime.shutdown(), ShutdownOutcome::Released);
    assert_eq!(h.launcher.running(), 0);
    assert_eq!(
        readers.ended.try_recv(),
        Err(std::sync::mpsc::TryRecvError::Empty)
    );
    drop(readers.release.take());
    readers.finish(&h, 1);
    assert_eq!(records(&h.runtime.snapshot()), []);
    assert_eq!(
        readers.ended.recv_timeout(Duration::ZERO),
        Err(RecvTimeoutError::Timeout)
    );
    close_streams(&h);
}
