//! The closed set of Native Core routes this build can start.
//!
//! The renderer may name a route and nothing else. What a route launches,
//! and whether it is available, is decided in Rust.

use super::frame::MotionFrameVersion;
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
}

/// The camera route needs Job Object containment for the helper's process
/// tree and is developed for Windows only.
pub const CAMERA_ROUTE_SUPPORTED: bool = cfg!(windows);

impl NativeRoute {
    /// `starting` for this long without an accepted frame raises a warning.
    ///
    /// The camera route first loads MediaPipe (Native Core allows its helper
    /// 10 s to become ready) and then opens the camera, so an earlier warning
    /// would report an ordinary cold start as a problem.
    pub const fn no_frame_warning_after(self) -> Duration {
        match self {
            Self::Dummy => Duration::from_secs(5),
            Self::Camera => Duration::from_secs(15),
        }
    }

    /// The MotionFrame schema version that a session of this route must emit
    /// from its first to its last frame. Both routes are Face-only v1: no
    /// route that can be started produces v2 or upper-body data.
    pub const fn motion_frame_version(self) -> MotionFrameVersion {
        match self {
            Self::Dummy | Self::Camera => MotionFrameVersion::V1,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn every_startable_route_is_v1() {
        for route in [NativeRoute::Dummy, NativeRoute::Camera] {
            assert_eq!(route.motion_frame_version(), MotionFrameVersion::V1);
        }
    }

    #[test]
    fn only_the_two_route_names_are_accepted() {
        let parse = |value| serde_json::from_value::<NativeRoute>(value).ok();
        assert_eq!(parse(json!("dummy")), Some(NativeRoute::Dummy));
        assert_eq!(parse(json!("camera")), Some(NativeRoute::Camera));
        for refused in [
            json!(null),
            json!(""),
            json!("Camera"),
            json!("opencv"),
            json!("simulation"),
            json!("upperBody"),
            json!("cameraV2"),
            json!("camera --frames 1"),
            json!(1),
            json!(["camera"]),
            json!({ "camera": { "index": 1 } }),
            json!({ "route": "camera", "args": ["--frames"] }),
        ] {
            assert_eq!(parse(refused.clone()), None, "{refused}");
        }
        assert_eq!(
            serde_json::to_value(NativeRoute::Camera).unwrap(),
            json!("camera")
        );
    }
}
