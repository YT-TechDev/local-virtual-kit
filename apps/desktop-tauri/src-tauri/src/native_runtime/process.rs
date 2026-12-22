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
//! The plan is built here from the resolved executable and a constant
//! argument list; the renderer never supplies a path, argument or
//! environment value.

use super::executable::ResolvedTracker;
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

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LaunchPlan {
    pub executable: PathBuf,
    pub args: Vec<OsString>,
    pub cwd: PathBuf,
}

impl LaunchPlan {
    pub fn native_dummy(tracker: &ResolvedTracker) -> Self {
        Self {
            executable: tracker.executable.clone(),
            args: NATIVE_DUMMY_ARGS.iter().map(OsString::from).collect(),
            cwd: tracker.repo_root.clone(),
        }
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

pub enum LaunchError {
    /// Containment could not be established. Nothing ran. `retained` is a
    /// created but never resumed process whose end is not yet confirmed.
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
        ] {
            assert!(!args.iter().any(|a| a.contains(forbidden)), "{forbidden}");
        }
    }
}
