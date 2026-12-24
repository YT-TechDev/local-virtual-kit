//! The requested camera capture of a session, from the start request to the
//! arguments of its tracker. The plan source is the production one over a
//! synthetic repository; the launcher is the fake of the parent module.

use super::*;
use crate::motion_bridge::tests::{is_listening, port_lock};
use crate::native_runtime::obs_output::ObsOutputPhase;
use serde_json::{json, Value};

const CAMERA_ROUTES: [NativeRoute; 2] = [NativeRoute::Camera, NativeRoute::CameraUpperBody];

/// What the command does with a request of the renderer.
fn start(h: &Harness, route: NativeRoute, camera: Option<Value>) -> NativeRuntimeSnapshot {
    let pending = h.runtime.register_operation();
    let capture = camera.and_then(CameraCapture::parse);
    h.runtime
        .start_registered(&pending, route, capture, route != NativeRoute::Dummy)
}

fn files(name: &str) -> (Fixture, Harness) {
    let fixture = Fixture::new(name);
    let h = camera_harness(&fixture, fixture.upper_body_env(), Fixture::verified);
    (fixture, h)
}

/// The `--camera-*` options of the latest tracker.
fn camera_args(h: &Harness) -> String {
    let plans = lock(&h.launcher.plans);
    let args: Vec<_> = plans.last().expect("launched").args.iter().collect();
    args.chunks(2)
        .filter(|pair| pair[0].to_string_lossy().starts_with("--camera-"))
        .map(|pair| format!("{} {}", pair[0].display(), pair[1].display()))
        .collect::<Vec<_>>()
        .join(" ")
}

fn requested(snapshot: &NativeRuntimeSnapshot) -> Value {
    serde_json::to_value(snapshot).unwrap()["requestedCapture"].take()
}

#[test]
fn the_requested_capture_reaches_the_tracker_of_either_camera_route() {
    let _port = port_lock();
    for route in CAMERA_ROUTES {
        let (_files, h) = files("capture reaches");
        let first = json!({ "index": 2, "width": 1280, "height": 720, "fps": 29.97 });
        let started = start(&h, route, Some(first.clone()));
        assert_eq!((started.phase, started.error), (Phase::Starting, None));
        assert_eq!(requested(&started), first);
        let first_args = "--camera-source opencv --camera-index 2 --camera-width 1280 \
                          --camera-height 720 --camera-fps 29.97";
        assert_eq!(camera_args(&h), first_args);

        // Another request reaches neither the live session nor its report.
        let second = json!({ "index": 0, "width": 640, "height": 480, "fps": 30.5 });
        for _ in 0..2 {
            let refused = start(&h, route, Some(second.clone()));
            assert_eq!(refused.session_id, Some(1));
            assert_eq!(requested(&refused), first);
        }
        assert_eq!(h.launcher.launches(), 1);
        // Nor does an invalid one end it.
        let refused = start(&h, route, None);
        assert_eq!((refused.phase, refused.error), (Phase::Starting, None));
        assert_eq!(requested(&refused), first);

        // Only the next session has it.
        assert_eq!(requested(&h.runtime.stop()), first);
        let restarted = start(&h, route, Some(second.clone()));
        assert_eq!(restarted.session_id, Some(2));
        assert_eq!(requested(&restarted), second);
        assert_eq!(
            camera_args(&h),
            "--camera-source opencv --camera-index 0 --camera-width 640 \
             --camera-height 480 --camera-fps 30.5"
        );
        h.runtime.stop();

        // The dummy session has neither a request nor camera options.
        let dummy = start(&h, NativeRoute::Dummy, Some(second));
        assert_eq!(requested(&dummy), Value::Null);
        assert_eq!(camera_args(&h), "--camera-source dummy");
        h.runtime.stop();
    }
}

#[test]
fn an_invalid_capture_opens_and_launches_nothing() {
    let _port = port_lock();
    for route in CAMERA_ROUTES {
        let h = harness_with(
            EVERY_ROUTE,
            Box::new(|launch| {
                assert_eq!(launch, RouteLaunch::Dummy, "a plan was made");
                Ok(test_plan())
            }),
        );
        let opened = h.runtime.shared.test_hook.set(Box::new(|point| {
            assert_ne!(point, TestPoint::OutputOpened);
            true
        }));
        assert!(opened.is_ok());
        for camera in [
            None,
            Some(json!(null)),
            Some(json!({ "index": 17, "width": 640, "height": 480, "fps": 60 })),
            Some(json!({ "index": 0, "width": 640.5, "height": 480, "fps": 60 })),
            Some(json!({ "index": 0, "width": 640, "height": 0, "fps": 60 })),
            Some(json!({ "index": 0, "width": 640, "height": 480, "fps": null })),
            Some(json!({ "index": 0, "width": 640, "height": 480 })),
            Some(json!(["--camera-index", "1"])),
        ] {
            // With the OBS output, which would be opened before the launch.
            let refused = start(&h, route, camera.clone());
            assert_eq!(refused.phase, Phase::Error, "{camera:?}");
            assert_eq!(refused.error, Some(RuntimeErrorCode::CameraConfigInvalid));
            assert_eq!(refused.route, Some(route));
            assert_eq!(refused.requested_capture, None);
            assert_eq!(refused.session_id, None);
            assert_eq!(refused.obs_output.phase, ObsOutputPhase::Disabled);
            assert!(!refused.cleanup_pending);
            assert!(!is_listening());
        }
        assert_eq!((h.launcher.launches(), h.launcher.prepared()), (0, 0));

        // No other route took its place, and the next start is unaffected.
        assert_eq!(h.runtime.start().session_id, Some(1));
        assert_eq!(h.runtime.stop().phase, Phase::Stopped);
    }
}

#[test]
fn a_route_that_is_unavailable_says_so_whatever_the_capture_is() {
    let h = harness_with(
        RouteSupport {
            camera: false,
            upper_body_opt_in: true,
        },
        Box::new(|_| panic!("a plan was made")),
    );
    for route in CAMERA_ROUTES {
        let refused = start(&h, route, None);
        assert_eq!(refused.error, Some(RuntimeErrorCode::CameraUnsupported));
    }
}

#[test]
fn an_unconfirmed_end_keeps_the_capture_of_its_session() {
    let _port = port_lock();
    for route in CAMERA_ROUTES {
        let (_files, h) = files("capture unresolved");
        lock(&h.launcher.behavior).ignore_terminate = true;
        let first = json!({ "index": 1, "width": 800, "height": 600, "fps": 24.0 });
        start(&h, route, Some(first.clone()));
        let stopped = h.runtime.stop();
        assert!(stopped.cleanup_pending);
        for camera in [
            Some(json!({ "index": 0, "width": 640, "height": 480, "fps": 60 })),
            None,
        ] {
            let refused = start(&h, route, camera);
            assert_eq!(
                refused.error,
                Some(RuntimeErrorCode::PreviousSessionUnresolved)
            );
            assert_eq!(requested(&refused), first);
        }
        assert_eq!(h.launcher.launches(), 1);
        h.launcher.process(0).exit(Some(0));
        wait_for(&h.runtime, "confirmed end", |s| !s.cleanup_pending);
    }
}

#[test]
fn no_capture_is_launched_after_a_shutdown() {
    let (_files, h) = files("capture shutdown");
    assert_eq!(h.runtime.shutdown(), ShutdownOutcome::Released);
    for route in CAMERA_ROUTES {
        let camera = json!({ "index": 0, "width": 640, "height": 480, "fps": 60 });
        let refused = start(&h, route, Some(camera));
        assert!(refused.shutting_down);
        assert_eq!((refused.route, refused.requested_capture), (None, None));
    }
    assert_eq!((h.launcher.launches(), h.launcher.prepared()), (0, 0));
}
