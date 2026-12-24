//! What a start requests from the camera.
//!
//! The renderer supplies four numbers with each start of a camera route, and
//! nothing else about the camera. They are validated here, whatever the
//! settings file or the renderer accepted before, and then fixed for the
//! session: a later change of the preferences cannot reach it. They are
//! requests: the camera may deliver another size or rate.

use super::route::NativeRoute;
use crate::settings::CameraSettings;
use serde::Serialize;
use serde_json::Value;

/// A validated capture request. It can only be made by [`Self::parse`].
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct CameraCapture(CameraSettings);

impl CameraCapture {
    /// `None` if `value` is anything but the four numbers within the bounds of
    /// the camera settings. Nothing is corrected or filled in.
    pub fn parse(value: Value) -> Option<Self> {
        CameraSettings::from_value(value).ok().map(Self)
    }

    /// Native Core's options for this request, each with its value.
    pub fn args(self) -> [(&'static str, String); 4] {
        let CameraSettings {
            index,
            width,
            height,
            fps,
        } = self.0;
        [
            ("--camera-index", index.to_string()),
            ("--camera-width", width.to_string()),
            ("--camera-height", height.to_string()),
            // The shortest decimal of the exact value, without an exponent.
            ("--camera-fps", fps.to_string()),
        ]
    }
}

/// A route together with everything its start may configure.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum RouteLaunch {
    Dummy,
    Camera(CameraCapture),
    CameraUpperBody(CameraCapture),
}

impl RouteLaunch {
    /// `None` if a camera route has no valid capture request. No default takes
    /// its place. The dummy route has no camera and ignores one.
    pub fn new(route: NativeRoute, capture: Option<CameraCapture>) -> Option<Self> {
        match route {
            NativeRoute::Dummy => Some(Self::Dummy),
            NativeRoute::Camera => capture.map(Self::Camera),
            NativeRoute::CameraUpperBody => capture.map(Self::CameraUpperBody),
        }
    }

    pub fn capture(self) -> Option<CameraCapture> {
        match self {
            Self::Dummy => None,
            Self::Camera(capture) | Self::CameraUpperBody(capture) => Some(capture),
        }
    }
}

#[cfg(test)]
pub mod test_captures {
    use super::*;

    impl CameraCapture {
        /// The default camera settings.
        pub fn defaults() -> Self {
            Self(CameraSettings::default())
        }
    }

    impl RouteLaunch {
        /// The route with the default camera settings.
        pub fn with_defaults(route: NativeRoute) -> Self {
            Self::new(route, Some(CameraCapture::defaults())).unwrap()
        }

        pub fn route(self) -> NativeRoute {
            match self {
                Self::Dummy => NativeRoute::Dummy,
                Self::Camera(_) => NativeRoute::Camera,
                Self::CameraUpperBody(_) => NativeRoute::CameraUpperBody,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn args(value: Value) -> Option<String> {
        CameraCapture::parse(value).map(|capture| {
            capture
                .args()
                .map(|(option, value)| format!("{option} {value}"))
                .join(" ")
        })
    }

    #[test]
    fn valid_requests_become_exactly_four_options() {
        for (index, width, height, fps, expected) in [
            (0, 640, 480, json!(60), "0 640 480 60"),
            (0, 640, 480, json!(60.0), "0 640 480 60"),
            (0, 1, 1, json!(1), "0 1 1 1"),
            (16, 7680, 4320, json!(240), "16 7680 4320 240"),
            (2, 1280, 720, json!(29.97), "2 1280 720 29.97"),
            (
                1,
                1920,
                1080,
                json!(59.940_059_940_059_94),
                "1 1920 1080 59.94005994005994",
            ),
        ] {
            let [i, w, h, f] = expected.split(' ').collect::<Vec<_>>()[..] else {
                unreachable!()
            };
            assert_eq!(
                args(json!({ "index": index, "width": width, "height": height, "fps": fps }))
                    .unwrap(),
                format!(
                    "--camera-index {i} --camera-width {w} --camera-height {h} --camera-fps {f}"
                )
            );
        }
    }

    #[test]
    fn anything_else_is_refused() {
        let valid = json!({ "index": 0, "width": 640, "height": 480, "fps": 60 });
        assert!(args(valid.clone()).is_some());
        for (field, values) in [
            (
                "index",
                vec![json!(-1), json!(17), json!(256), json!(0.5), json!("0")],
            ),
            (
                "width",
                vec![json!(0), json!(-1), json!(7681), json!(65_537), json!(1.5)],
            ),
            (
                "height",
                vec![json!(0), json!(-1), json!(4321), json!(65_537), json!(1.5)],
            ),
            // JSON has no NaN or infinity: the renderer's become null.
            (
                "fps",
                vec![
                    json!(0),
                    json!(0.99),
                    json!(240.01),
                    json!(1e300),
                    json!("60"),
                    json!("60 --frames 1"),
                    json!(null),
                ],
            ),
        ] {
            let mut missing = valid.clone();
            missing.as_object_mut().unwrap().remove(field);
            assert_eq!(args(missing), None, "missing {field}");
            for value in values {
                let mut invalid = valid.clone();
                invalid[field] = value;
                assert_eq!(args(invalid.clone()), None, "{invalid}");
            }
        }
        let mut extra = valid;
        extra["backend"] = json!("opencv");
        for refused in [
            extra,
            json!(null),
            json!({}),
            json!([0, 640, 480, 60]),
            json!("0 640 480 60"),
            json!(["--camera-index", "1"]),
        ] {
            assert_eq!(args(refused.clone()), None, "{refused}");
        }
    }

    #[test]
    fn a_camera_route_needs_a_request_and_the_dummy_route_never_has_one() {
        let capture = CameraCapture::defaults();
        for route in [NativeRoute::Camera, NativeRoute::CameraUpperBody] {
            assert_eq!(RouteLaunch::new(route, None), None);
            let launch = RouteLaunch::new(route, Some(capture)).unwrap();
            assert_eq!(launch.route(), route);
            assert_eq!(launch.capture(), Some(capture));
        }
        for ignored in [None, Some(capture)] {
            let launch = RouteLaunch::new(NativeRoute::Dummy, ignored);
            assert_eq!(launch, Some(RouteLaunch::Dummy));
            assert_eq!(launch.unwrap().capture(), None);
        }
    }
}
