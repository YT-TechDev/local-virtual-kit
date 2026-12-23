//! Process launch boundary of the native runtime.
//!
//! [`Launcher`] starts one tracker process from a fixed [`LaunchPlan`] and
//! hands back its output streams and a [`TrackerProcess`] handle. There is
//! exactly one launcher per platform ([`os_launcher`]):
//!
//! - Windows: a Rust-owned Job Object with kill-on-close semantics that
//!   contains the tracker before it executes (`windows_job.rs`). If
//!   containment cannot be established the launch is refused; there is no
//!   uncontained fallback.
//! - Other platforms (development and tests only): a direct child process
//!   (`child.rs`), reported as such.
//!
//! The upper-body route is not launched in one step. [`Launcher::prepare`]
//! creates its tracker suspended, and the supervisor resumes it through the
//! returned [`ResumeGate`] only after the session owns and observes it
//! (`windows_admission.rs`). Only Windows can do this.
//!
//! The plan is built here for one of the closed native routes, from the
//! resolved executable, constant arguments and (camera routes) the checked
//! local files of `camera.rs`; the renderer never supplies a path, argument
//! or environment value.

use super::camera::{
    resolve_camera_files, resolve_upper_body_files, CameraFiles, EnvReader, UpperBodyFiles,
};
use super::executable::ResolvedTracker;
use super::mediapipe_package::PackageCheck;
use super::route::NativeRoute;
use super::supervisor::RuntimeErrorCode;
use serde::Serialize;
use std::ffi::OsString;
use std::io::Read;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

/// The existing fixed native dummy route: synthetic camera source, no face
/// detector, the default face pipeline, continuous real-time output. It never
/// opens a camera and never launches a tracking helper.
pub const NATIVE_DUMMY_ARGS: [&str; 8] = [
    "--camera-source",
    "dummy",
    "--face-detector",
    "noop",
    "--tracking-backend",
    "face-pipeline",
    "--continuous",
    "--realtime",
];

/// The camera route's constant arguments: the default webcam through OpenCV
/// and Native Core's existing MediaPipe Face Landmarker helper backend, with
/// the capture defaults of the Electron route (640x480, nominal 60 FPS).
/// The three local files are appended by [`LaunchPlan::native_camera`].
pub const NATIVE_CAMERA_ARGS: [&str; 16] = [
    "--camera-source",
    "opencv",
    "--camera-index",
    "0",
    "--camera-width",
    "640",
    "--camera-height",
    "480",
    "--camera-fps",
    "60",
    "--face-detector",
    "noop",
    "--tracking-backend",
    "mediapipe-face-landmarker",
    "--continuous",
    "--realtime",
];

/// Selects Native Core's experimental multi-region pipeline
/// (`docs/TRACKING_SPEC.md` §20.12). It selects a route and grants nothing:
/// Native Core still decides on its own whether it may run.
pub const NATIVE_UPPER_BODY_ARG: &str = "--dev-multi-region";

#[derive(Clone, PartialEq, Eq)]
pub struct LaunchPlan {
    pub executable: PathBuf,
    pub args: Vec<OsString>,
    pub cwd: PathBuf,
}

/// The plan holds private local paths, so its `Debug` output has none.
impl std::fmt::Debug for LaunchPlan {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LaunchPlan").finish_non_exhaustive()
    }
}

impl LaunchPlan {
    /// The plan of a route, or the fixed code of what is missing. Nothing is
    /// started and no other route is ever substituted.
    pub fn for_route(
        route: NativeRoute,
        tracker: &ResolvedTracker,
        env: EnvReader<'_>,
        has_verified_mediapipe: PackageCheck<'_>,
    ) -> Result<Self, RuntimeErrorCode> {
        match route {
            NativeRoute::Dummy => Ok(Self::native_dummy(tracker)),
            NativeRoute::Camera => {
                resolve_camera_files(&tracker.repo_root, env, has_verified_mediapipe)
                    .map(|files| Self::native_camera(tracker, &files))
            }
            NativeRoute::CameraUpperBody => {
                resolve_upper_body_files(tracker, env, has_verified_mediapipe)
                    .map(|files| Self::native_camera_upper_body(tracker, &files))
            }
        }
    }

    pub fn native_dummy(tracker: &ResolvedTracker) -> Self {
        Self {
            executable: tracker.executable.clone(),
            args: NATIVE_DUMMY_ARGS.iter().map(OsString::from).collect(),
            cwd: tracker.repo_root.clone(),
        }
    }

    fn native_camera(tracker: &ResolvedTracker, files: &CameraFiles) -> Self {
        let mut args: Vec<_> = NATIVE_CAMERA_ARGS.iter().map(OsString::from).collect();
        for (option, path) in [
            ("--mediapipe-python", &files.python),
            ("--mediapipe-helper-script", &files.helper_script),
            ("--mediapipe-model-asset", &files.model),
        ] {
            args.push(option.into());
            args.push(path.into());
        }
        Self {
            executable: tracker.executable.clone(),
            args,
            cwd: tracker.repo_root.clone(),
        }
    }

    /// The camera route's arguments followed by those of the multi-region
    /// pipeline. The admission locator is not part of a plan: the launcher
    /// adds it for one launch.
    fn native_camera_upper_body(tracker: &ResolvedTracker, files: &UpperBodyFiles) -> Self {
        let mut plan = Self::native_camera(tracker, &files.face);
        plan.args.extend([
            NATIVE_UPPER_BODY_ARG.into(),
            "--dev-pose-helper-script".into(),
            files.pose_helper_script.clone().into(),
            "--dev-pose-model-asset".into(),
            files.pose_model.clone().into(),
        ]);
        plan
    }
}

/// How the launched process is contained, as reported to the frontend.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Containment {
    /// Windows Job Object, kill on close, established before execution.
    #[cfg_attr(not(windows), allow(dead_code))]
    WindowsJobObject,
    /// Direct child process (non-Windows development builds).
    #[cfg_attr(windows, allow(dead_code))]
    ChildProcess,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ExitInfo {
    /// The exit code, or `None` when a signal ended the process.
    pub code: Option<i64>,
}

/// Owner handle of one launched tracker. Dropping the last reference
/// releases OS resources; on Windows, closing the Job handle also kills
/// anything still inside it (the kernel backstop, never a confirmation).
pub trait TrackerProcess: Send + Sync {
    /// Requests termination of the tracker and everything it owns. Never
    /// blocks and never counts as confirmation.
    fn terminate(&self);
    /// Waits up to `timeout` for the tracker's own exit.
    fn wait_exit(&self, timeout: Duration) -> Option<ExitInfo>;
    /// True only when it is confirmed that nothing of this launch is still
    /// running: the tracker exited and (Windows) its Job holds no process.
    fn confirm_released(&self) -> bool;
}

pub struct LaunchedTracker {
    pub process: Arc<dyn TrackerProcess>,
    pub stdout: Box<dyn Read + Send>,
    pub stderr: Box<dyn Read + Send>,
}

/// A tracker that exists, contained and verified, but has not run yet.
pub struct PreparedTracker {
    pub tracker: LaunchedTracker,
    pub gate: Box<dyn ResumeGate>,
}

/// The one chance to run a prepared tracker, in two steps: [`Self::verify`],
/// and only if it passes [`Self::admit`]. Dropping the gate instead leaves
/// the tracker suspended until its owner ends it.
///
/// Both refusals already request the end of the tracker, which the caller
/// must still confirm. The fixed stage is for diagnosis in tests and never
/// crosses IPC.
pub trait ResumeGate: Send {
    /// Verifies everything again and changes nothing if it passes. The caller
    /// has made the tracker its live session before; `observers_active` tells
    /// whether that session's three observers are all still running.
    fn verify(&self, observers_active: &dyn Fn() -> bool) -> Result<(), &'static str>;

    /// The final admission: signals the private admission capability and
    /// resumes the tracker exactly once.
    ///
    /// The supervisor calls this with its state locked, to order it against a
    /// shutdown. It must therefore never wait and never call back.
    fn admit(self: Box<Self>) -> Result<(), &'static str>;
}

pub enum LaunchError {
    /// Containment could not be established. Nothing ran. `retained` is what
    /// may still exist of the launch, its end not yet confirmed.
    #[cfg_attr(not(windows), allow(dead_code))]
    Containment {
        stage: &'static str,
        retained: Option<Arc<dyn TrackerProcess>>,
    },
    /// The operating system refused to create the process.
    Spawn(std::io::ErrorKind),
}

impl std::fmt::Debug for LaunchError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Containment { stage, retained } => f
                .debug_struct("Containment")
                .field("stage", stage)
                .field("retained", &retained.is_some())
                .finish(),
            Self::Spawn(kind) => f.debug_tuple("Spawn").field(kind).finish(),
        }
    }
}

pub trait Launcher: Send + Sync {
    fn containment(&self) -> Containment;
    fn launch(&self, plan: &LaunchPlan) -> Result<LaunchedTracker, LaunchError>;
    /// Creates the tracker of an admitted route without running it. A
    /// launcher that cannot do that refuses; it never launches instead.
    fn prepare(&self, plan: &LaunchPlan) -> Result<PreparedTracker, LaunchError>;
}

#[cfg(windows)]
pub fn os_launcher() -> Arc<dyn Launcher> {
    Arc::new(super::windows_job::JobObjectLauncher)
}

#[cfg(not(windows))]
pub fn os_launcher() -> Arc<dyn Launcher> {
    Arc::new(super::child::ChildLauncher)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native_runtime::camera::test_files::Fixture;
    use crate::native_runtime::camera::POSE_MODEL_ENV;

    #[test]
    fn the_camera_plans_have_exactly_the_approved_arguments() {
        let fixture = Fixture::new("plan");
        let tracker = fixture.tracker();
        let plan = LaunchPlan::for_route(
            NativeRoute::Camera,
            &tracker,
            &fixture.env(),
            &Fixture::verified,
        )
        .unwrap();
        assert_eq!(plan.executable, tracker.executable);
        assert_eq!(plan.cwd, tracker.repo_root);
        let mut expected: Vec<OsString> = [
            "--camera-source opencv --camera-index 0",
            "--camera-width 640 --camera-height 480 --camera-fps 60",
            "--face-detector noop --tracking-backend mediapipe-face-landmarker",
            "--continuous --realtime",
        ]
        .iter()
        .flat_map(|part| part.split(' '))
        .map(OsString::from)
        .collect();
        expected.extend([
            OsString::from("--mediapipe-python"),
            fixture.python.clone().into(),
            OsString::from("--mediapipe-helper-script"),
            fixture.helper_script().into(),
            OsString::from("--mediapipe-model-asset"),
            fixture.model.clone().into(),
        ]);
        // Paths with spaces stay single arguments.
        assert_eq!(plan.args, expected);

        // The upper-body route is the same camera route plus five arguments.
        let plan = LaunchPlan::for_route(
            NativeRoute::CameraUpperBody,
            &tracker,
            &fixture.upper_body_env(),
            &Fixture::verified,
        )
        .unwrap();
        assert_eq!(plan.executable, tracker.executable);
        assert_eq!(plan.cwd, tracker.repo_root);
        expected.extend([
            OsString::from("--dev-multi-region"),
            OsString::from("--dev-pose-helper-script"),
            fixture.pose_helper_script().into(),
            OsString::from("--dev-pose-model-asset"),
            fixture.pose_model.clone().into(),
        ]);
        assert_eq!(plan.args, expected);
        // The capability is never part of a plan.
        let admission = |arg: &OsString| arg.to_string_lossy().contains("admission");
        assert!(!plan.args.iter().any(admission));
    }

    #[test]
    fn a_camera_plan_is_refused_rather_than_replaced() {
        let fixture = Fixture::new("refused plan");
        let tracker = fixture.tracker();
        assert_eq!(
            LaunchPlan::for_route(NativeRoute::Camera, &tracker, &|_| None, &Fixture::verified),
            Err(RuntimeErrorCode::PythonNotConfigured)
        );
        // A missing Pose model does not turn into a Face-only camera start,
        // and the camera route never reads the Pose configuration.
        let without_pose = |name: &str| match name {
            POSE_MODEL_ENV => None,
            name => fixture.env()(name),
        };
        assert_eq!(
            LaunchPlan::for_route(
                NativeRoute::CameraUpperBody,
                &tracker,
                &without_pose,
                &Fixture::verified
            ),
            Err(RuntimeErrorCode::PoseModelNotConfigured)
        );
        // Neither camera route accepts an unverified MediaPipe.
        for route in [NativeRoute::Camera, NativeRoute::CameraUpperBody] {
            assert_eq!(
                LaunchPlan::for_route(route, &tracker, &fixture.upper_body_env(), &|_| false),
                Err(RuntimeErrorCode::MediapipeUnverified),
                "{route:?}"
            );
        }
        // The dummy route never reads the camera configuration.
        let dummy = LaunchPlan::for_route(
            NativeRoute::Dummy,
            &tracker,
            &|name| panic!("dummy route read {name}"),
            &|_| panic!("dummy route checked MediaPipe"),
        );
        assert_eq!(dummy, Ok(LaunchPlan::native_dummy(&tracker)));
    }

    #[test]
    fn debug_output_contains_no_path_or_argument() {
        let fixture = Fixture::new("debug");
        let tracker = fixture.tracker();
        let plan = LaunchPlan::for_route(
            NativeRoute::Camera,
            &tracker,
            &fixture.env(),
            &Fixture::verified,
        );
        assert_eq!(format!("{plan:?}"), "Ok(LaunchPlan { .. })");
        assert_eq!(format!("{tracker:?}"), "ResolvedTracker { .. }");
    }

    #[test]
    fn the_dummy_plan_is_fixed_and_camera_free() {
        let tracker = ResolvedTracker {
            executable: PathBuf::from("root/native/tracker-core/build/lvk-tracker-core"),
            repo_root: PathBuf::from("root"),
        };
        let plan = LaunchPlan::native_dummy(&tracker);
        assert_eq!(plan.executable, tracker.executable);
        assert_eq!(plan.cwd, tracker.repo_root);
        let args: Vec<_> = plan.args.iter().map(|a| a.to_str().unwrap()).collect();
        assert_eq!(
            args.join(" "),
            "--camera-source dummy --face-detector noop --tracking-backend face-pipeline --continuous --realtime"
        );
        for forbidden in [
            "opencv",
            "--camera-index",
            "mediapipe",
            "helper",
            "--face-cascade",
            "multi-region",
            "pose",
        ] {
            assert!(!args.iter().any(|a| a.contains(forbidden)), "{forbidden}");
        }
    }
}
