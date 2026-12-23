//! The OBS output of native sessions: the supervisor with its real bridge at
//! the real loopback endpoint. Trackers are the fakes of the parent module,
//! so every route runs here; the `real_native_core_*` test and the fixture at
//! the end use the repository's Native Core.
//!
//! Orderings are forced with gates and `TestPoint`s. Waiting is always for an
//! observed condition with a generous limit.

use super::*;
use crate::lifecycle::{
    end_native, CleanupAction, CloseCoordinator, CloseRequestDecision, CloseResponse,
};
use crate::motion_bridge::tests::{is_listening, port_lock, upgraded_client, Client};
use crate::motion_bridge::StartError;
use crate::native_runtime::obs_output::ObsOutputPhase;
use std::net::{Ipv4Addr, SocketAddrV4, TcpListener, TcpStream};

const ENDPOINT: SocketAddrV4 = SocketAddrV4::new(Ipv4Addr::LOCALHOST, 45731);

fn hook(h: &Harness, hook: impl Fn(TestPoint) -> bool + Send + Sync + 'static) {
    let set = h.runtime.shared.test_hook.set(Box::new(hook));
    assert!(set.is_ok(), "one hook per runtime");
}

/// Holds the thread that reaches `point` until the sender is used. The
/// receiver tells that it is held there.
fn hold_at(h: &Harness, point: TestPoint) -> (Receiver<()>, Sender<()>) {
    let (reached, held) = channel();
    let (release, gate) = channel();
    let gate = Mutex::new(gate);
    hook(h, move |at| {
        if at == point {
            let _ = reached.send(());
            let _ = lock(&gate).recv();
        }
        true
    });
    (held, release)
}

/// The rules that every snapshot has to keep, however it was timed. The
/// frontend refuses a snapshot that breaks one of them.
fn assert_coherent(s: &NativeRuntimeSnapshot) {
    let output = s.obs_output;
    let quiet = (
        output.clients,
        output.frames_published,
        output.accept_failing,
    ) == (0, 0, false);
    let active = matches!(s.phase, Phase::Starting | Phase::Running);
    let coherent = match output.phase {
        ObsOutputPhase::Disabled => output.generation.is_none() && quiet,
        ObsOutputPhase::Starting => {
            output.generation.is_none() && quiet && s.phase == Phase::Starting
        }
        ObsOutputPhase::Listening => output.generation.is_some() && active,
        ObsOutputPhase::Stopping => output.generation.is_some() && quiet && s.operation_pending,
        ObsOutputPhase::Failed => quiet,
        ObsOutputPhase::CleanupUnresolved => {
            output.generation.is_some() && quiet && s.cleanup_pending
        }
    };
    assert!(coherent, "{s:?}");
    assert!(output.phase == ObsOutputPhase::Disabled || s.session_id.is_some());
}

/// Neither a process nor an output of the runtime is left, and it can start.
fn assert_released(h: &Harness, snapshot: &NativeRuntimeSnapshot) {
    assert_coherent(snapshot);
    assert!(!snapshot.cleanup_pending, "{snapshot:?}");
    assert_eq!(snapshot.obs_output.phase, ObsOutputPhase::Disabled);
    assert!(!is_listening());
    assert_eq!(h.launcher.running(), 0);
}

fn assert_listening(snapshot: &NativeRuntimeSnapshot, generation: u64) {
    assert_coherent(snapshot);
    assert_eq!(snapshot.obs_output.phase, ObsOutputPhase::Listening);
    assert_eq!(snapshot.obs_output.generation, Some(generation));
}

/// A started session with the output, and one connected client.
fn session(route: NativeRoute) -> (Harness, Client) {
    let h = harness();
    let started = h.runtime.start_with_output(route);
    assert_eq!((started.phase, started.error), (Phase::Starting, None));
    assert_listening(&started, 1);
    (h, upgraded_client())
}

/// A valid line of the route's version.
fn line_of(route: NativeRoute, timestamp_ms: u64) -> String {
    match route.motion_frame_version() {
        MotionFrameVersion::V1 => frame(timestamp_ms),
        MotionFrameVersion::V2 => v2_frame(timestamp_ms, &partial_body(timestamp_ms, 0)),
    }
}

fn timestamp_of(message: &str) -> f64 {
    let value: serde_json::Value = serde_json::from_str(message).unwrap();
    value["timestampMs"].as_f64().unwrap()
}

/// Ends the bridge's worker thread for `confirm_end` only while the sender is
/// held; everything else of the bridge is real.
fn hold_worker(h: &Harness) -> Sender<()> {
    h.runtime.shared.bridge.hold_worker()
}

/// What was there when the output of a start ended again before the start was
/// admitted.
struct EarlyEnd {
    /// Connected while the output was open.
    client: Client,
    /// Keeps the end of the worker unconfirmed until it is used.
    worker: Option<Sender<()>>,
}

/// Ends the first output that `h` opens as a failed worker does: after
/// `MotionBridge::start` has returned it, and before the start is admitted.
fn end_first_output_early(h: &Harness, hold_worker: bool) -> Receiver<EarlyEnd> {
    let (sender, ended) = channel();
    let sender = Mutex::new(Some(sender));
    let shared = Arc::downgrade(&h.runtime.shared);
    hook(h, move |point| {
        if point == TestPoint::OutputOpened {
            if let Some(sender) = lock(&sender).take() {
                let shared = shared.upgrade().unwrap();
                let client = upgraded_client();
                let worker = hold_worker.then(|| shared.bridge.hold_worker());
                shared.bridge.fail_worker();
                sender.send(EarlyEnd { client, worker }).unwrap();
            }
        }
        true
    });
    ended
}

/// No tracker was launched, prepared, signaled, or resumed.
fn assert_nothing_launched(h: &Harness) {
    // `launches` counts preparations too.
    assert_eq!((h.launcher.launches(), h.launcher.prepared()), (0, 0));
    assert_eq!((h.launcher.resumed(), h.launcher.running()), (0, 0));
}

/// The start was refused because its output had ended. `unconfirmed`: the end
/// of the output's worker is not confirmed, and its session is retained.
fn assert_output_refused(h: &Harness, snapshot: &NativeRuntimeSnapshot, unconfirmed: bool) {
    assert_coherent(snapshot);
    assert_eq!(snapshot.phase, Phase::Error);
    assert_eq!(snapshot.error, Some(RuntimeErrorCode::ObsOutputFailed));
    assert_eq!(snapshot.cleanup_pending, unconfirmed);
    let (phase, generation) = if unconfirmed {
        (ObsOutputPhase::CleanupUnresolved, Some(1))
    } else {
        (ObsOutputPhase::Failed, None)
    };
    assert_eq!(snapshot.obs_output.phase, phase);
    assert_eq!(snapshot.obs_output.generation, generation);
    assert_eq!(retained_generation(h), generation);
    assert!(!snapshot.operation_pending && !is_listening());
    assert_nothing_launched(h);
}

/// The generation of the producer session whose end is retained.
fn retained_generation(h: &Harness) -> Option<u64> {
    let state = lock(&h.runtime.shared.state);
    state.output.unresolved().map(ProducerSession::generation)
}

// ---- activation ------------------------------------------------------------

#[test]
fn only_a_start_that_asks_for_the_output_opens_it() {
    let _port = port_lock();
    for route in ROUTES {
        let h = harness();
        assert_released(&h, &h.runtime.snapshot());
        assert_released(&h, &h.runtime.stop());

        let plain = h.runtime.start_route(route);
        assert_eq!(plain.obs_output.phase, ObsOutputPhase::Disabled);
        let running = send(&h, 0, &[line_of(route, 1)]);
        assert_eq!(running.phase, Phase::Running);
        assert_eq!(running.obs_output.phase, ObsOutputPhase::Disabled);
        assert!(!is_listening());
        assert_released(&h, &h.runtime.stop());

        assert_listening(&h.runtime.start_with_output(route), 1);
        assert!(is_listening());
        assert_released(&h, &h.runtime.stop());

        // The choice was for that session only.
        let next = h.runtime.start_route(route);
        assert_eq!(next.obs_output.phase, ObsOutputPhase::Disabled);
        assert!(!is_listening());
        assert_released(&h, &h.runtime.stop());
    }
}

/// The output is there before the tracker is, so a frame cannot be too early.
#[test]
fn the_output_opens_before_anything_is_launched() {
    let _port = port_lock();
    for route in ROUTES {
        let h = Arc::new(harness());
        let launcher = h.launcher.clone();
        let (seen, order) = channel();
        let seen = Mutex::new(seen);
        hook(&h, move |point| {
            if point == TestPoint::OutputOpened {
                lock(&seen)
                    .send((launcher.launches(), is_listening()))
                    .unwrap();
            }
            true
        });
        let (release, gate) = channel();
        h.launcher.then(Step::GatedSpawn(gate));
        let start = {
            let h = h.clone();
            std::thread::spawn(move || h.runtime.start_with_output(route))
        };
        assert_eq!(order.recv().unwrap(), (0, true));
        wait_until("launch in progress", || h.launcher.launches() == 1);
        let launching = h.runtime.snapshot();
        assert_eq!(launching.phase, Phase::Starting);
        assert_listening(&launching, 1);
        release.send(()).unwrap();
        assert_listening(&start.join().unwrap(), 1);
        assert_released(&h, &h.runtime.stop());
    }
}

#[test]
fn a_duplicate_start_changes_neither_the_session_nor_its_output() {
    let _port = port_lock();
    let (h, mut client) = session(NativeRoute::Dummy);
    // Whatever the later starts ask for, the admitted choice stays.
    for snapshot in [
        h.runtime.start(),
        h.runtime.start_with_output(NativeRoute::Dummy),
        h.runtime.start_with_output(NativeRoute::Camera),
    ] {
        assert_eq!(snapshot.session_id, Some(1));
        assert_eq!(snapshot.route, Some(NativeRoute::Dummy));
        assert_listening(&snapshot, 1);
    }
    send(&h, 0, &[frame(1)]);
    assert_eq!(timestamp_of(&client.message()), 1.0);
    h.runtime.stop();

    h.runtime.start();
    let snapshot = h.runtime.start_with_output(NativeRoute::Dummy);
    assert_eq!(snapshot.session_id, Some(2));
    assert_eq!(snapshot.obs_output.phase, ObsOutputPhase::Disabled);
    assert!(!is_listening());
    assert_eq!(h.launcher.launches(), 2);
    assert_released(&h, &h.runtime.stop());
}

#[test]
fn a_start_without_a_valid_plan_opens_nothing() {
    let _port = port_lock();
    let unsupported = RouteSupport {
        camera: false,
        upper_body_opt_in: false,
    };
    for (h, route, error) in [
        (
            harness_with(unsupported, Box::new(|_| Ok(test_plan()))),
            NativeRoute::Camera,
            RuntimeErrorCode::CameraUnsupported,
        ),
        (
            harness_with(
                EVERY_ROUTE,
                Box::new(|_| {
                    assert!(!is_listening(), "the plan comes first");
                    Err(RuntimeErrorCode::ModelInvalid)
                }),
            ),
            NativeRoute::CameraUpperBody,
            RuntimeErrorCode::ModelInvalid,
        ),
    ] {
        hook(&h, |point| panic!("nothing is opened: {point:?}"));
        let refused = h.runtime.start_with_output(route);
        assert_eq!(refused.error, Some(error));
        assert_released(&h, &refused);
        assert_eq!(h.launcher.launches(), 0);
    }
}

// ---- publication -----------------------------------------------------------

#[test]
fn clients_get_each_accepted_frame_once_and_nothing_else() {
    let _port = port_lock();
    for route in ROUTES {
        let version = route.motion_frame_version();
        let (h, mut client) = session(route);
        let other_version = match version {
            MotionFrameVersion::V1 => v2_frame(15, &partial_body(1, 0)),
            MotionFrameVersion::V2 => frame(15),
        };
        let mut lines = vec![
            line_of(route, 10),
            line_of(route, 10),
            line_of(route, 9),
            "not json".into(),
            other_version,
            line_of(route, 20).replace("native", "dummy"),
            line_of(route, 20),
        ];
        let rejected = 5;
        lines.extend((21..=200).map(|timestamp| line_of(route, timestamp)));
        let snapshot = send(&h, 0, &lines);
        let accepted: Vec<_> = [10, 20].into_iter().chain(21..=200).collect();
        assert_eq!(snapshot.frames_accepted, accepted.len() as u64);
        assert_eq!(snapshot.frames_rejected, rejected);
        for timestamp in accepted {
            // What was accepted, field by field, in the canonical form.
            assert_eq!(
                parse_native_line(&client.message(), version),
                parse_native_line(&line_of(route, timestamp), version)
            );
        }
        let published = wait_for(&h.runtime, "publication", |s| {
            s.obs_output.frames_published == s.frames_accepted
        });
        assert_eq!(published.obs_output.clients, 1);
        assert_released(&h, &h.runtime.stop());
        assert!(client.is_closed(), "nothing followed the last frame");
    }
}

#[test]
fn only_a_late_v1_client_gets_the_latest_frame_of_its_own_session() {
    let _port = port_lock();
    for route in ROUTES {
        let h = harness();
        for index in 0..2 {
            h.runtime.start_with_output(route);
            // In the second session: nothing of the first one is replayed.
            let mut early = upgraded_client();
            let base = 1000 - 500 * index as u64;
            send(&h, index, &[line_of(route, base)]);
            assert_eq!(timestamp_of(&early.message()), base as f64);

            let mut late = upgraded_client();
            if route.motion_frame_version() == MotionFrameVersion::V1 {
                assert_eq!(timestamp_of(&late.message()), base as f64);
            }
            send(&h, index, &[line_of(route, base + 1)]);
            for client in [&mut early, &mut late] {
                assert_eq!(timestamp_of(&client.message()), base as f64 + 1.0);
            }
            assert_released(&h, &h.runtime.stop());
            assert!(early.is_closed() && late.is_closed());
        }
    }
}

/// One client never reads and is dropped at the bridge's bound, then all of
/// them leave. Neither holds up the session or the preview.
#[test]
fn slow_and_leaving_clients_do_not_affect_the_session() {
    let _port = port_lock();
    let route = NativeRoute::CameraUpperBody;
    let (h, stalled) = session(route);
    let mut reading = upgraded_client();
    let mut timestamp = 0;
    while h.runtime.snapshot().obs_output.clients == 2 {
        timestamp += 1;
        assert!(timestamp < 200_000, "the stalled client was never closed");
        h.launcher.process(0).line(&line_of(route, timestamp));
        assert_eq!(timestamp_of(&reading.message()), timestamp as f64);
    }
    let snapshot = h.runtime.snapshot();
    assert_eq!(snapshot.frames_accepted, timestamp);
    assert_eq!(snapshot.frame.unwrap().timestamp_ms, timestamp as f64);

    drop((stalled, reading));
    wait_for(&h.runtime, "no client", |s| s.obs_output.clients == 0);
    let alone = send(&h, 0, &[line_of(route, timestamp + 1)]);
    assert_eq!(alone.phase, Phase::Running);
    assert_eq!(alone.frame.unwrap().timestamp_ms, timestamp as f64 + 1.0);
    assert_released(&h, &h.runtime.stop());
}

/// What the webview's parser (`src/runtime/nativeRuntime.ts`) reads.
#[test]
fn the_wire_format_of_the_output_is_stable() {
    let _port = port_lock();
    let (h, mut client) = session(NativeRoute::Dummy);
    send(&h, 0, &[frame(1)]);
    client.message();
    let snapshot = serde_json::to_value(h.runtime.snapshot()).unwrap();
    assert_eq!(
        snapshot["obsOutput"],
        serde_json::json!({
            "phase": "listening",
            "generation": 1,
            "clients": 1,
            "framesPublished": 1,
            "acceptFailing": false
        })
    );
    h.runtime.stop();
    for (phase, wire) in [
        (ObsOutputPhase::Disabled, "disabled"),
        (ObsOutputPhase::Starting, "starting"),
        (ObsOutputPhase::Listening, "listening"),
        (ObsOutputPhase::Stopping, "stopping"),
        (ObsOutputPhase::Failed, "failed"),
        (ObsOutputPhase::CleanupUnresolved, "cleanupUnresolved"),
    ] {
        assert_eq!(serde_json::to_value(phase).unwrap(), wire);
    }
}

// ---- start failures --------------------------------------------------------

#[test]
fn an_occupied_port_refuses_the_start_without_launching() {
    let _port = port_lock();
    let owner = TcpListener::bind(ENDPOINT).unwrap();
    for route in ROUTES {
        let h = harness();
        let refused = h.runtime.start_with_output(route);
        assert_coherent(&refused);
        assert_eq!(refused.phase, Phase::Error);
        assert_eq!(refused.error, Some(RuntimeErrorCode::ObsPortInUse));
        assert_eq!(refused.obs_output.phase, ObsOutputPhase::Failed);
        assert_eq!(refused.route, Some(route));
        assert!(!refused.cleanup_pending && !refused.operation_pending);
        assert_eq!(h.launcher.launches(), 0);

        // The other program is left alone, and tracking works without OBS.
        let client = TcpStream::connect(ENDPOINT).unwrap();
        assert_eq!(owner.accept().unwrap().1, client.local_addr().unwrap());
        let plain = h.runtime.start_route(route);
        assert_eq!((plain.phase, plain.error), (Phase::Starting, None));
        assert_eq!(plain.obs_output.phase, ObsOutputPhase::Disabled);
        assert_eq!(send(&h, 0, &[line_of(route, 1)]).phase, Phase::Running);
        assert_eq!(h.runtime.stop().phase, Phase::Stopped);
    }
    drop(owner);
    let h = harness();
    assert_listening(&h.runtime.start_with_output(NativeRoute::Dummy), 1);
    assert_released(&h, &h.runtime.stop());
}

#[test]
fn every_refusal_of_the_bridge_has_a_fixed_code() {
    for (error, code) in [
        (StartError::PortInUse, RuntimeErrorCode::ObsPortInUse),
        (
            StartError::ListenFailed(ErrorKind::PermissionDenied),
            RuntimeErrorCode::ObsOutputFailed,
        ),
        (
            StartError::WorkerUnavailable,
            RuntimeErrorCode::ObsOutputFailed,
        ),
        (
            StartError::CleanupUnresolved,
            RuntimeErrorCode::ObsCleanupUnresolved,
        ),
        (
            StartError::SessionActive,
            RuntimeErrorCode::ObsCleanupUnresolved,
        ),
    ] {
        assert_eq!(refusal(error), code);
    }
}

/// The bridge was opened, but does not listen any more when the start is
/// admitted: nothing is launched without the output that was asked for.
#[test]
fn an_output_that_ends_before_the_admission_refuses_the_start() {
    let _port = port_lock();
    for route in ROUTES {
        let h = harness();
        let ended = end_first_output_early(&h, false);
        let refused = h.runtime.start_with_output(route);
        assert_output_refused(&h, &refused, false);
        assert_eq!((refused.session_id, refused.route), (Some(1), Some(route)));
        assert_eq!(refused.frames_accepted, 0);
        assert!(ended.recv().unwrap().client.is_closed());

        // Nothing is tried again on its own. An explicit start begins anew.
        assert_output_refused(&h, &h.runtime.snapshot(), false);
        assert_listening(&h.runtime.start_with_output(route), 2);
        assert_eq!(h.launcher.launches(), 1);
        assert_eq!(send(&h, 0, &[line_of(route, 1)]).phase, Phase::Running);
        assert_released(&h, &h.runtime.stop());
    }
}

/// The other side of the admission: the session was started with an open
/// output, so it goes on without it. The upper-body tracker is not even
/// prepared yet; its later resume is a matter of the shutdown fence only.
#[test]
fn an_output_that_ends_right_after_the_admission_does_not_end_the_session() {
    let _port = port_lock();
    for route in ROUTES {
        let h = Arc::new(harness());
        let (release, gate) = channel();
        h.launcher.then(Step::GatedSpawn(gate));
        let start = {
            let h = h.clone();
            std::thread::spawn(move || h.runtime.start_with_output(route))
        };
        wait_until("launch in progress", || h.launcher.launches() == 1);
        let mut client = upgraded_client();
        h.runtime.shared.bridge.fail_worker();
        assert!(client.is_closed());
        release.send(()).unwrap();

        let assert_failed = |snapshot: &NativeRuntimeSnapshot| {
            assert_coherent(snapshot);
            assert_eq!(snapshot.error, None);
            assert_eq!(snapshot.obs_output.phase, ObsOutputPhase::Failed);
            assert_eq!(snapshot.obs_output.generation, Some(1));
            assert!(!snapshot.cleanup_pending && !is_listening());
            assert_eq!((h.launcher.launches(), h.launcher.running()), (1, 1));
        };
        let started = start.join().unwrap();
        assert_eq!(started.phase, Phase::Starting);
        assert_failed(&started);
        let running = send(&h, 0, &[line_of(route, 1), line_of(route, 2)]);
        assert_eq!(
            (running.phase, running.frames_accepted),
            (Phase::Running, 2)
        );
        assert_failed(&running);

        let stopped = h.runtime.stop();
        assert_eq!((stopped.phase, stopped.error), (Phase::Stopped, None));
        assert_released(&h, &stopped);
        assert_listening(&h.runtime.start_with_output(route), 2);
        assert_released(&h, &h.runtime.stop());
    }
}

#[test]
fn a_failed_launch_or_admission_closes_the_output() {
    let _port = port_lock();
    use NativeRoute::{Camera, CameraUpperBody, Dummy};
    use RuntimeErrorCode::{ContainmentFailed, SpawnFailed};
    let contained = || Step::ContainmentFailure { retain: false };
    for (route, step, error) in [
        (Dummy, Step::SpawnFailure, SpawnFailed),
        (Dummy, contained(), ContainmentFailed),
        (Camera, Step::SpawnFailure, SpawnFailed),
        (CameraUpperBody, Step::SpawnFailure, SpawnFailed),
        (CameraUpperBody, contained(), ContainmentFailed),
        (
            CameraUpperBody,
            Step::VerificationRefusal,
            ContainmentFailed,
        ),
        (CameraUpperBody, Step::AdmissionRefusal, ContainmentFailed),
        (CameraUpperBody, Step::ExitBeforeResume, ContainmentFailed),
        (
            CameraUpperBody,
            Step::OutputEndsBeforeResume,
            ContainmentFailed,
        ),
    ] {
        let h = harness();
        h.launcher.then(step);
        let failed = h.runtime.start_with_output(route);
        assert_eq!((failed.phase, failed.error), (Phase::Error, Some(error)));
        assert_released(&h, &failed);
        assert_eq!(h.launcher.resumed(), 0);
        // The failure leaves nothing behind that a new start would meet.
        assert_listening(&h.runtime.start_with_output(route), 2);
        assert_released(&h, &h.runtime.stop());
    }
}

/// Containment that failed and kept its process: the output is released, the
/// process is not, and that is what counts.
#[test]
fn a_released_output_does_not_hide_a_retained_process() {
    let _port = port_lock();
    let h = harness();
    h.launcher.then(Step::ContainmentFailure { retain: true });
    let failed = h.runtime.start_with_output(NativeRoute::Dummy);
    assert_eq!(failed.error, Some(RuntimeErrorCode::ContainmentFailed));
    assert_eq!(failed.obs_output.phase, ObsOutputPhase::Disabled);
    assert!(failed.cleanup_pending && !is_listening());
    let refused = h.runtime.start_with_output(NativeRoute::Dummy);
    let unresolved = RuntimeErrorCode::PreviousSessionUnresolved;
    assert_eq!(refused.error, Some(unresolved));
    assert!(!is_listening());
    h.launcher.process(0).exit(Some(0));
    assert_released(&h, &h.runtime.stop());
}

#[test]
fn a_session_without_all_its_observers_ends_with_its_output() {
    let _port = port_lock();
    for route in [NativeRoute::Dummy, NativeRoute::CameraUpperBody] {
        for refused in ["lvk-native-stdout", "lvk-native-stderr", "lvk-native-exit"] {
            let h = harness();
            hook(&h, move |point| point != TestPoint::ObserverStart(refused));
            let failed = h.runtime.start_with_output(route);
            assert_eq!(failed.error, Some(RuntimeErrorCode::SpawnFailed));
            assert_released(&h, &failed);
            assert_eq!((h.launcher.launches(), h.launcher.resumed()), (1, 0));
        }
    }
}

// ---- stop, exit, and failure of the output ---------------------------------

/// The clients are gone while the end of the process is still awaited.
#[test]
fn a_stop_closes_the_output_before_it_waits_for_the_process() {
    let _port = port_lock();
    let launcher = Arc::new(FakeLauncher::default());
    lock(&launcher.behavior).ignore_terminate = true;
    let runtime = NativeRuntime::new(
        launcher.clone(),
        EVERY_ROUTE,
        Box::new(|_| Ok(test_plan())),
        Arc::new(Instant::now),
        Timeouts {
            stop_exit: Duration::from_secs(60),
            release_confirm: Duration::from_secs(60),
        },
    );
    runtime.start_with_output(NativeRoute::Dummy);
    let mut client = upgraded_client();
    let stop = {
        let runtime = runtime.clone();
        std::thread::spawn(move || runtime.stop())
    };
    assert!(client.is_closed());
    assert!(!is_listening());
    let stopping = wait_for(&runtime, "a released output", |s| {
        s.obs_output.phase == ObsOutputPhase::Disabled
    });
    assert_eq!(stopping.phase, Phase::Stopping);
    assert!(stopping.operation_pending);
    assert_eq!(launcher.running(), 1);
    launcher.process(0).exit(Some(0));
    let stopped = stop.join().unwrap();
    assert_eq!((stopped.phase, stopped.error), (Phase::Stopped, None));
}

#[test]
fn an_unexpected_exit_ends_the_output_of_its_session() {
    let _port = port_lock();
    for (frames, error) in [
        (0, RuntimeErrorCode::StartupExit),
        (3, RuntimeErrorCode::UnexpectedExit),
    ] {
        let (h, mut client) = session(NativeRoute::Camera);
        let lines: Vec<_> = (1..=frames).map(frame).collect();
        send(&h, 0, &lines);
        for timestamp in 1..=frames {
            assert_eq!(timestamp_of(&client.message()), timestamp as f64);
        }
        h.launcher.process(0).exit(Some(7));
        let ended = wait_for(&h.runtime, "the end of the cleanup", |s| {
            assert_coherent(s);
            s.phase == Phase::Error && !s.operation_pending
        });
        assert_eq!((ended.error, ended.exit_code), (Some(error), Some(7)));
        assert_released(&h, &ended);
        assert!(client.is_closed());

        // Nothing restarts on its own; an explicit start begins anew, and
        // what is left of the ended session does not touch it.
        assert_listening(&h.runtime.start_with_output(NativeRoute::Camera), 2);
        let mut client = upgraded_client();
        send(&h, 1, &[frame(1)]);
        assert_eq!(timestamp_of(&client.message()), 1.0);
        assert_released(&h, &h.runtime.stop());
    }
}

#[test]
fn an_output_that_ends_on_its_own_is_reported_and_not_restarted() {
    let _port = port_lock();
    let (h, mut client) = session(NativeRoute::CameraUpperBody);
    let line = |timestamp| line_of(NativeRoute::CameraUpperBody, timestamp);
    send(&h, 0, &[line(1)]);
    client.message();
    h.runtime.shared.bridge.fail_worker();
    assert!(client.is_closed());

    // Tracking goes on without it.
    let running = send(&h, 0, &[line(2), line(3)]);
    assert_coherent(&running);
    assert_eq!((running.phase, running.error), (Phase::Running, None));
    assert_eq!(running.frames_accepted, 3);
    assert_eq!(running.frame.unwrap().timestamp_ms, 3.0);
    assert_eq!(running.obs_output.phase, ObsOutputPhase::Failed);
    assert_eq!(running.obs_output.generation, Some(1));
    let again = h.runtime.start_with_output(NativeRoute::CameraUpperBody);
    assert_eq!(again.obs_output.phase, ObsOutputPhase::Failed);
    assert!(!is_listening());

    let stopped = h.runtime.stop();
    assert_eq!((stopped.phase, stopped.error), (Phase::Stopped, None));
    assert_released(&h, &stopped);
    assert_listening(&h.runtime.start_with_output(NativeRoute::Dummy), 2);
    assert_released(&h, &h.runtime.stop());
}

// ---- generations -----------------------------------------------------------

/// The reader of the first session is held between accepting and publishing a
/// frame until the second session listens.
#[test]
fn a_delayed_frame_never_reaches_a_later_session() {
    let _port = port_lock();
    let h = harness();
    let (held, release) = hold_at(&h, TestPoint::FrameAccepted { session: 1 });
    h.runtime.start_with_output(NativeRoute::Dummy);
    let mut first = upgraded_client();
    h.launcher.process(0).line(&frame(1000));
    held.recv().unwrap();
    // The stop does not depend on the reader.
    assert_released(&h, &h.runtime.stop());
    assert!(first.is_closed());

    assert_listening(&h.runtime.start_with_output(NativeRoute::Dummy), 2);
    let mut second = upgraded_client();
    release.send(()).unwrap();
    // The runtime and the second session's reader hold the state; the first
    // reader has published, in vain, and ended.
    wait_until("the end of the first reader", || {
        Arc::strong_count(&h.runtime.shared) == 2
    });
    assert_eq!(h.runtime.snapshot().obs_output.frames_published, 0);
    send(&h, 1, &[frame(1)]);
    assert_eq!(timestamp_of(&second.message()), 1.0);
    assert_released(&h, &h.runtime.stop());
    assert!(second.is_closed());
}

#[test]
fn a_late_end_of_an_earlier_session_does_not_touch_a_later_one() {
    let _port = port_lock();
    let (h, _client) = session(NativeRoute::Dummy);
    let shared = &h.runtime.shared;
    let old = match &lock(&shared.state).output {
        OutputState::Open(session) => session.clone(),
        _ => panic!("the output is open"),
    };
    assert_released(&h, &h.runtime.stop());

    h.runtime.start_with_output(NativeRoute::Dummy);
    let mut client = upgraded_client();
    shared.end_output(&old);
    let accepted = parse_native_line(&frame(1000), MotionFrameVersion::V1).unwrap();
    assert!(old.publish(&accepted).is_err());
    assert_listening(&h.runtime.snapshot(), 2);
    send(&h, 1, &[frame(1)]);
    assert_eq!(timestamp_of(&client.message()), 1.0);
    // Nor does it settle an unconfirmed end of the later one.
    let worker = hold_worker(&h);
    let session = {
        let mut state = lock(&shared.state);
        let session = state.output.retire().unwrap();
        state.output.ended(&session, false);
        state.output.ended(&old, true);
        assert!(state.output.is_unresolved());
        session
    };
    worker.send(()).unwrap();
    shared.end_output(&session);
    assert!(!lock(&shared.state).cleanup_pending());
    assert_released(&h, &h.runtime.stop());
}

// ---- interleavings with shutdown -------------------------------------------

#[test]
fn concurrent_operations_keep_one_coherent_session() {
    let _port = port_lock();
    let h = Arc::new(harness());
    let done = Arc::new(AtomicBool::new(false));
    let reader = {
        let (h, done) = (h.clone(), done.clone());
        std::thread::spawn(move || {
            while !done.load(Ordering::SeqCst) {
                assert_coherent(&h.runtime.snapshot());
            }
        })
    };
    let workers: Vec<_> = (0..12)
        .map(|worker| {
            let h = h.clone();
            std::thread::spawn(move || {
                for round in 0..8 {
                    match (worker + round) % 4 {
                        0 => h.runtime.start(),
                        1 | 2 => h.runtime.start_with_output(ROUTES[round % 3]),
                        _ => h.runtime.stop(),
                    };
                    assert!(h.launcher.running() <= 1, "overlapping sessions");
                }
                if worker == 11 {
                    assert_eq!(h.runtime.shutdown(), ShutdownOutcome::Released);
                }
            })
        })
        .collect();
    for worker in workers {
        worker.join().unwrap();
    }
    done.store(true, Ordering::SeqCst);
    reader.join().unwrap();
    // The shutdown is final, whatever came after it.
    assert_released(&h, &h.runtime.start_with_output(NativeRoute::Dummy));
}

/// Shutdown first: nothing opens, not even briefly.
#[test]
fn a_shutdown_before_the_admission_opens_nothing() {
    let _port = port_lock();
    let h = harness();
    hook(&h, |point| panic!("nothing is opened: {point:?}"));
    assert_eq!(h.runtime.shutdown(), ShutdownOutcome::Released);
    let refused = h.runtime.start_with_output(NativeRoute::Dummy);
    assert!(refused.shutting_down);
    assert_eq!(refused.phase, Phase::Idle);
    assert_released(&h, &refused);
    assert_eq!(h.launcher.launches(), 0);
}

/// Shutdown begins while an admitted start opens its output: nothing is
/// launched any more, and the output is closed again.
#[test]
fn a_shutdown_while_the_output_opens_prevents_the_launch() {
    let _port = port_lock();
    for route in ROUTES {
        let h = Arc::new(harness());
        let (held, release) = hold_at(&h, TestPoint::OutputOpened);
        let start = {
            let h = h.clone();
            std::thread::spawn(move || h.runtime.start_with_output(route))
        };
        held.recv().unwrap();
        let opening = h.runtime.snapshot();
        assert_coherent(&opening);
        assert_eq!(opening.obs_output.phase, ObsOutputPhase::Starting);
        let shutdown = {
            let h = h.clone();
            std::thread::spawn(move || h.runtime.shutdown())
        };
        wait_for(&h.runtime, "fence", |s| s.shutting_down);
        release.send(()).unwrap();
        let ended = start.join().unwrap();
        assert_eq!((ended.phase, ended.error), (Phase::Stopped, None));
        assert_eq!(shutdown.join().unwrap(), ShutdownOutcome::Released);
        assert_eq!(h.launcher.launches(), 0);
        assert_released(&h, &h.runtime.snapshot());
    }
}

/// Shutdown begins and the output ends, in either order, before the start is
/// admitted. The fence decides: the start is stopped, not failed.
#[test]
fn a_shutdown_and_an_early_end_of_the_output_admit_nothing() {
    let _port = port_lock();
    for (hold, routes) in [(false, &ROUTES[..]), (true, &ROUTES[2..])] {
        for (route, fence_first) in routes
            .iter()
            .flat_map(|route| [(*route, true), (*route, false)])
        {
            let h = Arc::new(harness());
            let (held, release) = hold_at(&h, TestPoint::OutputOpened);
            let start = {
                let h = h.clone();
                std::thread::spawn(move || h.runtime.start_with_output(route))
            };
            held.recv().unwrap();
            let mut client = upgraded_client();
            let bridge = &h.runtime.shared.bridge;
            let worker = hold.then(|| bridge.hold_worker());
            if !fence_first {
                bridge.fail_worker();
            }
            let shutdown = {
                let h = h.clone();
                std::thread::spawn(move || h.runtime.shutdown())
            };
            wait_for(&h.runtime, "fence", |s| s.shutting_down);
            if fence_first {
                bridge.fail_worker();
            }
            release.send(()).unwrap();
            let ended = start.join().unwrap();
            let outcome = shutdown.join().unwrap();
            assert!(client.is_closed());
            assert_nothing_launched(&h);

            if let Some(worker) = worker {
                // Neither the refused start nor the shutdown loses the owner.
                assert_eq!(ended.error, Some(RuntimeErrorCode::ObsCleanupUnresolved));
                assert_eq!(outcome, ShutdownOutcome::Unconfirmed);
                assert_eq!(retained_generation(&h), Some(1));
                worker.send(()).unwrap();
                assert_eq!(h.runtime.shutdown(), ShutdownOutcome::Released);
            } else {
                assert_eq!((ended.phase, ended.error), (Phase::Stopped, None));
                assert_eq!(outcome, ShutdownOutcome::Released);
            }
            // The fence stays, whatever a later start asks for.
            for late in [h.runtime.start(), h.runtime.start_with_output(route)] {
                assert!(late.shutting_down);
                assert_released(&h, &late);
            }
            assert_nothing_launched(&h);
        }
    }
}

/// Shutdown begins while the output of a refused start is still being ended.
#[test]
fn a_shutdown_during_the_cleanup_of_a_refused_start_waits_for_it() {
    let _port = port_lock();
    let h = Arc::new(harness());
    let ended = end_first_output_early(&h, true);
    let start = {
        let h = h.clone();
        std::thread::spawn(move || h.runtime.start_with_output(NativeRoute::Dummy))
    };
    let worker = ended.recv().unwrap().worker.unwrap();
    let ending = wait_for(&h.runtime, "the refusal", |s| s.phase == Phase::Error);
    assert_coherent(&ending);
    assert_eq!(ending.error, Some(RuntimeErrorCode::ObsOutputFailed));
    let shutdown = {
        let h = h.clone();
        std::thread::spawn(move || h.runtime.shutdown())
    };
    wait_for(&h.runtime, "fence", |s| s.shutting_down);
    worker.send(()).unwrap();
    let refused = start.join().unwrap();
    assert_eq!(refused.error, Some(RuntimeErrorCode::ObsOutputFailed));
    assert_eq!(shutdown.join().unwrap(), ShutdownOutcome::Released);
    let late = h.runtime.start();
    assert!(late.shutting_down && !late.cleanup_pending && !is_listening());
    assert_nothing_launched(&h);
}

/// Shutdown begins after the launch: the admitted start completes, and the
/// shutdown then ends both parts of it.
#[test]
fn a_shutdown_after_the_admission_ends_both_parts() {
    let _port = port_lock();
    for route in [NativeRoute::Dummy, NativeRoute::Camera] {
        let h = Arc::new(harness());
        let (release, gate) = channel();
        h.launcher.then(Step::GatedSpawn(gate));
        let start = {
            let h = h.clone();
            std::thread::spawn(move || h.runtime.start_with_output(route))
        };
        wait_until("launch in progress", || h.launcher.launches() == 1);
        let mut client = upgraded_client();
        let shutdown = {
            let h = h.clone();
            std::thread::spawn(move || h.runtime.shutdown())
        };
        wait_for(&h.runtime, "fence", |s| s.shutting_down);
        release.send(()).unwrap();
        assert_listening(&start.join().unwrap(), 1);
        assert_eq!(shutdown.join().unwrap(), ShutdownOutcome::Released);
        assert!(client.is_closed());
        assert_released(&h, &h.runtime.snapshot());
    }
}

/// The tracker of the upper-body route is still suspended when shutdown
/// begins: it never runs.
#[test]
fn a_shutdown_before_the_resume_ends_the_prepared_tracker_and_the_output() {
    let _port = port_lock();
    let h = Arc::new(harness());
    let (release, gate) = channel();
    h.launcher.then(Step::GatedVerification(gate));
    let start = {
        let h = h.clone();
        std::thread::spawn(move || h.runtime.start_with_output(NativeRoute::CameraUpperBody))
    };
    wait_until("prepared tracker", || h.launcher.prepared() == 1);
    let mut client = upgraded_client();
    let shutdown = {
        let h = h.clone();
        std::thread::spawn(move || h.runtime.shutdown())
    };
    wait_for(&h.runtime, "fence", |s| s.shutting_down);
    release.send(()).unwrap();
    assert_eq!(start.join().unwrap().phase, Phase::Stopped);
    assert_eq!(shutdown.join().unwrap(), ShutdownOutcome::Released);
    assert_eq!(h.launcher.resumed(), 0);
    assert!(client.is_closed());
    assert_released(&h, &h.runtime.snapshot());
}

// ---- unconfirmed ends ------------------------------------------------------

#[test]
fn an_unconfirmed_end_of_the_output_blocks_every_start_until_a_stop_confirms_it() {
    let _port = port_lock();
    let (h, mut client) = session(NativeRoute::Dummy);
    let worker = hold_worker(&h);
    let assert_unresolved = |snapshot: &NativeRuntimeSnapshot| {
        assert_coherent(snapshot);
        assert_eq!(snapshot.phase, Phase::Error);
        let error = RuntimeErrorCode::ObsCleanupUnresolved;
        assert_eq!(snapshot.error, Some(error));
        assert!(snapshot.cleanup_pending);
        let phase = ObsOutputPhase::CleanupUnresolved;
        assert_eq!(snapshot.obs_output.phase, phase);
        assert_eq!(snapshot.obs_output.generation, Some(1));
        assert_eq!((snapshot.session_id, h.launcher.launches()), (Some(1), 1));
        assert_eq!(h.launcher.running(), 0);
        assert!(!is_listening());
    };
    assert_unresolved(&h.runtime.stop());
    // What it served is closed all the same.
    assert!(client.is_closed());
    // Also a start without the output, and also repeated stops.
    assert_unresolved(&h.runtime.start());
    assert_unresolved(&h.runtime.start_with_output(NativeRoute::Camera));
    assert_unresolved(&h.runtime.stop());

    worker.send(()).unwrap();
    // The end alone settles nothing: somebody has to confirm it.
    assert!(h.runtime.snapshot().cleanup_pending);
    let stopped = h.runtime.stop();
    assert_eq!((stopped.phase, stopped.error), (Phase::Stopped, None));
    assert_released(&h, &stopped);
    assert_released(&h, &h.runtime.stop());
    assert_listening(&h.runtime.start_with_output(NativeRoute::Dummy), 2);
    assert_released(&h, &h.runtime.stop());
}

/// Each part stays retained until its own end is confirmed, in either order.
#[test]
fn both_unconfirmed_ends_have_to_be_confirmed() {
    let _port = port_lock();
    for output_first in [true, false] {
        let h = harness();
        lock(&h.launcher.behavior).ignore_terminate = true;
        h.runtime.start_with_output(NativeRoute::Dummy);
        let worker = hold_worker(&h);
        let stopped = h.runtime.stop();
        assert_coherent(&stopped);
        let process_error = RuntimeErrorCode::TerminationUnconfirmed;
        assert_eq!(stopped.error, Some(process_error));
        let unresolved = ObsOutputPhase::CleanupUnresolved;
        assert_eq!(stopped.obs_output.phase, unresolved);
        assert!(stopped.cleanup_pending);

        if output_first {
            worker.send(()).unwrap();
            let retried = h.runtime.stop();
            // The released output does not hide the process.
            assert_eq!(retried.obs_output.phase, ObsOutputPhase::Disabled);
            assert_eq!(retried.error, Some(process_error));
            assert!(retried.cleanup_pending);
            h.launcher.process(0).exit(Some(0));
        } else {
            h.launcher.process(0).exit(Some(0));
            // The exit watcher confirms the process; the output remains.
            let late = wait_for(&h.runtime, "the confirmed process", |s| {
                s.error != Some(process_error)
            });
            let output_error = RuntimeErrorCode::ObsCleanupUnresolved;
            assert_eq!(late.error, Some(output_error));
            assert_eq!(late.obs_output.phase, unresolved);
            assert!(late.cleanup_pending);
            worker.send(()).unwrap();
        }
        let resolved = h.runtime.stop();
        assert_eq!((resolved.phase, resolved.error), (Phase::Stopped, None));
        assert_released(&h, &resolved);
    }
}

/// The failure of a start and an unexpected exit retain the output as well.
#[test]
fn failures_retain_an_output_whose_end_is_unconfirmed() {
    let _port = port_lock();
    // The launch fails after the output was opened.
    let h = harness();
    let (sender, workers) = channel();
    let sender = Mutex::new(sender);
    let shared = Arc::downgrade(&h.runtime.shared);
    hook(&h, move |point| {
        if point == TestPoint::OutputOpened {
            let worker = shared.upgrade().unwrap().bridge.hold_worker();
            lock(&sender).send(worker).unwrap();
        }
        true
    });
    h.launcher.then(Step::SpawnFailure);
    let failed = h.runtime.start_with_output(NativeRoute::Dummy);
    assert_coherent(&failed);
    assert_eq!(failed.error, Some(RuntimeErrorCode::SpawnFailed));
    let unresolved = ObsOutputPhase::CleanupUnresolved;
    assert_eq!(failed.obs_output.phase, unresolved);
    assert!(failed.cleanup_pending && !is_listening());
    workers.recv().unwrap().send(()).unwrap();
    assert_released(&h, &h.runtime.stop());

    // The tracker exits. Until the outcome is known the cleanup is pending,
    // so nobody takes the failure for the final state.
    let (h, _client) = session(NativeRoute::Dummy);
    let worker = hold_worker(&h);
    h.launcher.process(0).exit(Some(1));
    let ended = wait_for(&h.runtime, "the end of the cleanup", |s| {
        assert_coherent(s);
        s.phase == Phase::Error && !s.operation_pending
    });
    assert_eq!(ended.error, Some(RuntimeErrorCode::StartupExit));
    assert_eq!(ended.obs_output.phase, unresolved);
    assert!(ended.cleanup_pending);
    worker.send(()).unwrap();
    assert_released(&h, &h.runtime.stop());
}

/// A start whose output ended before the admission, and whose worker's end is
/// not confirmed: nothing starts, with or without the output.
fn assert_refused_output_blocks(h: &Harness, snapshot: &NativeRuntimeSnapshot) {
    assert_coherent(snapshot);
    let error = RuntimeErrorCode::ObsCleanupUnresolved;
    assert_eq!(snapshot.phase, Phase::Error);
    assert_eq!(snapshot.error, Some(error));
    let phase = ObsOutputPhase::CleanupUnresolved;
    assert_eq!(snapshot.obs_output.phase, phase);
    assert!(snapshot.cleanup_pending && !is_listening());
    assert_eq!(retained_generation(h), Some(1));
    assert_nothing_launched(h);
}

#[test]
fn a_refused_start_retains_its_output_until_a_stop_confirms_the_end() {
    let _port = port_lock();
    let route = NativeRoute::CameraUpperBody;
    let h = harness();
    let ended = end_first_output_early(&h, true);
    let refused = h.runtime.start_with_output(route);
    assert_output_refused(&h, &refused, true);
    let EarlyEnd { mut client, worker } = ended.recv().unwrap();
    assert!(client.is_closed());
    let plain = h.runtime.start_route(NativeRoute::Dummy);
    assert_refused_output_blocks(&h, &plain);
    let with_output = h.runtime.start_with_output(NativeRoute::Camera);
    assert_refused_output_blocks(&h, &with_output);
    assert_refused_output_blocks(&h, &h.runtime.stop());

    worker.unwrap().send(()).unwrap();
    let stopped = h.runtime.stop();
    assert_eq!((stopped.phase, stopped.error), (Phase::Stopped, None));
    assert_released(&h, &stopped);
    assert_nothing_launched(&h);
    assert_listening(&h.runtime.start_with_output(route), 2);
    assert_eq!((h.launcher.launches(), h.launcher.resumed()), (1, 1));
    assert_released(&h, &h.runtime.stop());
}

#[test]
fn a_refused_start_with_an_unconfirmed_output_keeps_the_window_open() {
    let _port = port_lock();
    let h = harness();
    let ended = end_first_output_early(&h, true);
    let refused = h.runtime.start_with_output(NativeRoute::Dummy);
    assert_output_refused(&h, &refused, true);
    let mut close = CloseCoordinator::default();
    let requested = close.on_close_requested(Instant::now());
    assert_eq!(requested, CloseRequestDecision::PreventAndNotify);
    let mut try_close = || {
        close.on_response(CloseResponse::Close).unwrap();
        let outcome = tauri::async_runtime::block_on(end_native(&h.runtime));
        close.on_cleanup_finished(outcome, Instant::now())
    };
    assert_eq!(try_close(), CleanupAction::KeepOpen);
    assert_refused_output_blocks(&h, &h.runtime.snapshot());
    let worker = ended.recv().unwrap().worker.unwrap();
    worker.send(()).unwrap();
    assert_eq!(try_close(), CleanupAction::DestroyWindow);
    // The shutdown is final, also once the cleanup is confirmed.
    let late = h.runtime.start();
    assert!(late.shutting_down);
    assert_released(&h, &late);
    assert_nothing_launched(&h);
}

/// A close of the application, as `app_close_response` runs it.
#[test]
fn the_window_closes_only_after_both_ends_are_confirmed() {
    let _port = port_lock();
    let h = harness();
    lock(&h.launcher.behavior).ignore_terminate = true;
    h.runtime.start_with_output(NativeRoute::Dummy);
    let worker = hold_worker(&h);
    let mut close = CloseCoordinator::default();
    let requested = close.on_close_requested(Instant::now());
    assert_eq!(requested, CloseRequestDecision::PreventAndNotify);
    let mut try_close = || {
        close.on_response(CloseResponse::Close).unwrap();
        let outcome = tauri::async_runtime::block_on(end_native(&h.runtime));
        close.on_cleanup_finished(outcome, Instant::now())
    };
    assert_eq!(try_close(), CleanupAction::KeepOpen);
    // The process has ended, the output has not.
    h.launcher.process(0).exit(Some(0));
    assert_eq!(try_close(), CleanupAction::KeepOpen);
    let refused = h.runtime.start();
    assert!(refused.shutting_down && refused.cleanup_pending);
    worker.send(()).unwrap();
    assert_eq!(try_close(), CleanupAction::DestroyWindow);
    assert_eq!(h.runtime.shutdown(), ShutdownOutcome::Released);
    assert_released(&h, &h.runtime.snapshot());
}

/// Dropping the last handle ends the output of a session as well.
#[test]
fn a_dropped_runtime_leaves_no_listener() {
    let _port = port_lock();
    let (h, mut client) = session(NativeRoute::Dummy);
    h.launcher.process(0).exit(Some(0));
    drop(h);
    assert!(client.is_closed());
    wait_until("a closed listener", || !is_listening());
}

// ---- the real Native Core --------------------------------------------------

/// The whole producer path with the repository's Native Core: its frames
/// reach a client, a stop ends both, and a restart begins anew.
#[test]
#[ignore = "requires a local Native Core build"]
fn real_native_core_obs_output() {
    let _port = port_lock();
    let runtime = NativeRuntime::repository_dummy();
    assert!(!is_listening());
    for number in 1..=2 {
        let started = runtime.start_with_output(NativeRoute::Dummy);
        assert_eq!((started.session_id, started.error), (Some(number), None));
        assert_listening(&started, number);
        let mut client = upgraded_client();
        let mut last = f64::NEG_INFINITY;
        for _ in 0..30 {
            let frame = parse_native_line(&client.message(), MotionFrameVersion::V1).unwrap();
            assert!(frame.timestamp_ms > last);
            last = frame.timestamp_ms;
        }
        let running = runtime.snapshot();
        assert_coherent(&running);
        assert_eq!(running.phase, Phase::Running);
        assert_eq!(running.obs_output.clients, 1);
        assert!(running.obs_output.frames_published >= 30);
        assert_eq!(running.frames_rejected, 0);
        let stopped = runtime.stop();
        assert_eq!((stopped.phase, stopped.error), (Phase::Stopped, None));
        assert_eq!(stopped.obs_output.phase, ObsOutputPhase::Disabled);
        assert!(!stopped.cleanup_pending && !is_listening());
        client.closed_after_any_messages();
    }
    runtime.start_with_output(NativeRoute::Dummy);
    let mut client = upgraded_client();
    client.message();
    assert_eq!(runtime.shutdown(), ShutdownOutcome::Released);
    client.closed_after_any_messages();
    assert!(!is_listening());
}

/// Not a test of its own: the runtime with the repository's Native Core,
/// controlled over stdin and stdout for `tools/check-tauri-motion-bridge.mjs`.
/// Every answer is the snapshot that LVK Studio's webview would get, on one
/// line that starts with `@@`.
#[test]
#[ignore = "started by tools/check-tauri-motion-bridge.mjs"]
fn native_runtime_fixture() {
    let _port = port_lock();
    let runtime = NativeRuntime::repository_dummy();
    println!("\n@@ready");
    for line in io::stdin().lines() {
        let snapshot = match line.unwrap().as_str() {
            "start" => runtime.start(),
            "start obs" => runtime.start_with_output(NativeRoute::Dummy),
            "stop" => runtime.stop(),
            "snapshot" => runtime.snapshot(),
            "shutdown" => {
                assert_eq!(runtime.shutdown(), ShutdownOutcome::Released);
                runtime.snapshot()
            }
            command => panic!("unknown command {command}"),
        };
        println!("@@{}", serde_json::to_string(&snapshot).unwrap());
    }
}
