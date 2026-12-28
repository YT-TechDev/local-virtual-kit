//! The closed set of Native Core routes this build can start.
//!
//! The renderer may name a route and nothing else. What a route launches,
//! and whether it is available, is decided in Rust.

use super::frame::MotionFrameVersion;
use super::helper_diagnostics::HelperAttribution;
use serde::{Deserialize, Serialize};
use std::time::Duration;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum NativeRoute {
    /// Native Core's synthetic dummy camera. No camera, no helper.
    Dummy,
    /// Experimental: the local webcam (OpenCV) tracked by Native Core's
    /// existing MediaPipe Face Landmarker helper. Face only.
    Camera,
    /// Experimental, explicit local opt-in: the same webcam tracked by Native
    /// Core's multi-region pipeline with a Face and a Pose helper.
    CameraUpperBody,
}

/// How the tracker of a route is started.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StartProtocol {
    /// The launcher creates, verifies and resumes the tracker in one step.
    Direct,
    /// Contained tracker admission (`docs/TRACKING_SPEC.md` §20.9, §20.10):
    /// the tracker stays suspended until its session owns it and observes it,
    /// and Native Core then checks a private admission capability.
    Admitted,
}

/// What this build and process may start at all. It says nothing about a
/// camera, Python, MediaPipe or a model.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RouteSupport {
    /// The camera routes ([`CAMERA_ROUTE_SUPPORTED`]).
    pub camera: bool,
    /// The upper-body opt-in; it counts only together with `camera`.
    pub upper_body_opt_in: bool,
}

impl RouteSupport {
    pub const fn upper_body(self) -> bool {
        self.camera && self.upper_body_opt_in
    }
}

/// The camera routes need Job Object containment for the helpers' process
/// tree and are developed for Windows only.
pub const CAMERA_ROUTE_SUPPORTED: bool = cfg!(windows);

impl NativeRoute {
    /// `starting` for this long without an accepted frame raises a warning.
    ///
    /// A camera route first loads MediaPipe (Native Core allows its Face
    /// helper 10 s to become ready) and then opens the camera, so an earlier
    /// warning would report an ordinary cold start as a problem. The Pose
    /// helper becomes ready on its own and delays no frame.
    pub const fn no_frame_warning_after(self) -> Duration {
        match self {
            Self::Dummy => Duration::from_secs(5),
            Self::Camera | Self::CameraUpperBody => Duration::from_secs(15),
        }
    }

    /// The MotionFrame schema version that a session of this route must emit
    /// from its first to its last frame. Only the upper-body route is v2; the
    /// other two are Face-only v1.
    pub const fn motion_frame_version(self) -> MotionFrameVersion {
        match self {
            Self::Dummy | Self::Camera => MotionFrameVersion::V1,
            Self::CameraUpperBody => MotionFrameVersion::V2,
        }
    }

    pub const fn start_protocol(self) -> StartProtocol {
        match self {
            Self::Dummy | Self::Camera => StartProtocol::Direct,
            Self::CameraUpperBody => StartProtocol::Admitted,
        }
    }

    /// Which helper a `[helper-session]` record of this route is about. `None`
    /// for the route without a helper, which has no records.
    ///
    /// A record names no helper. It can be attributed only where the tracker
    /// runs a single one.
    pub const fn helper_attribution(self) -> Option<HelperAttribution> {
        match self {
            Self::Dummy => None,
            Self::Camera => Some(HelperAttribution::Face),
            Self::CameraUpperBody => Some(HelperAttribution::Unknown),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_the_upper_body_route_is_v2_and_admitted() {
        for route in [NativeRoute::Dummy, NativeRoute::Camera] {
            assert_eq!(route.motion_frame_version(), MotionFrameVersion::V1);
            assert_eq!(route.start_protocol(), StartProtocol::Direct);
        }
        let route = NativeRoute::CameraUpperBody;
        assert_eq!(route.motion_frame_version(), MotionFrameVersion::V2);
        assert_eq!(route.start_protocol(), StartProtocol::Admitted);
    }

    #[test]
    fn upper_body_needs_camera_support_and_the_opt_in() {
        for (camera, upper_body_opt_in, expected) in [
            (true, true, true),
            (true, false, false),
            (false, true, false),
            (false, false, false),
        ] {
            let support = RouteSupport {
                camera,
                upper_body_opt_in,
            };
            assert_eq!(support.upper_body(), expected, "{support:?}");
        }
    }

    #[test]
    fn only_the_three_route_names_are_accepted() {
        let parse = |value| serde_json::from_value::<NativeRoute>(value).ok();
        for (name, route) in [
            ("dummy", NativeRoute::Dummy),
            ("camera", NativeRoute::Camera),
            ("cameraUpperBody", NativeRoute::CameraUpperBody),
        ] {
            assert_eq!(parse(json!(name)), Some(route));
            assert_eq!(serde_json::to_value(route).unwrap(), json!(name));
        }
        for refused in [
            json!(null),
            json!(""),
            json!("Camera"),
            json!("opencv"),
            json!("simulation"),
            json!("upperBody"),
            json!("cameraV2"),
            json!("CameraUpperBody"),
            json!("cameraUpperBody "),
            json!("cameraUpperBody --frames 1"),
            json!("nativeCameraUpperBody"),
            json!("camera --frames 1"),
            json!(1),
            json!(["camera"]),
            json!({ "camera": { "index": 1 } }),
            json!({ "route": "camera", "args": ["--frames"] }),
        ] {
            assert_eq!(parse(refused.clone()), None, "{refused}");
        }
    }
}
