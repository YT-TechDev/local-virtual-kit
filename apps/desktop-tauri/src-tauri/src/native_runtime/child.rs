//! Non-Windows launcher (development and tests only): a direct child
//! process, started without a shell, with stdin closed and stdout/stderr
//! piped. It is reported as [`Containment::ChildProcess`]; Windows Job
//! Object containment is never claimed for it.

use super::process::TrackerProcess;
use super::process::{
    Containment, ExitInfo, LaunchError, LaunchPlan, LaunchedTracker, Launcher, PreparedTracker,
};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const EXIT_POLL_INTERVAL: Duration = Duration::from_millis(10);

pub struct ChildLauncher;

impl Launcher for ChildLauncher {
    fn containment(&self) -> Containment {
        Containment::ChildProcess
    }

    fn launch(&self, plan: &LaunchPlan) -> Result<LaunchedTracker, LaunchError> {
        let mut child = Command::new(&plan.executable)
            .args(&plan.args)
            .current_dir(&plan.cwd)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|error| LaunchError::Spawn(error.kind()))?;
        let (Some(stdout), Some(stderr)) = (child.stdout.take(), child.stderr.take()) else {
            let _ = child.kill();
            let _ = child.wait();
            return Err(LaunchError::Spawn(std::io::ErrorKind::BrokenPipe));
        };
        Ok(LaunchedTracker {
            process: Arc::new(ChildTracker {
                child: Mutex::new((child, None)),
            }),
            stdout: Box::new(stdout),
            stderr: Box::new(stderr),
        })
    }

    /// There is no contained admission outside Windows, so an admitted route
    /// is refused before anything is created.
    fn prepare(&self, _plan: &LaunchPlan) -> Result<PreparedTracker, LaunchError> {
        Err(LaunchError::Containment {
            stage: "admission-unsupported",
            retained: None,
        })
    }
}

struct ChildTracker {
    /// The child and its exit once reaped.
    child: Mutex<(Child, Option<ExitInfo>)>,
}

impl ChildTracker {
    fn poll(&self) -> Option<ExitInfo> {
        let mut guard = self.child.lock().unwrap_or_else(|p| p.into_inner());
        let (child, exit) = &mut *guard;
        if exit.is_none() {
            if let Ok(Some(status)) = child.try_wait() {
                *exit = Some(ExitInfo {
                    code: status.code().map(i64::from),
                });
            }
        }
        *exit
    }
}

impl TrackerProcess for ChildTracker {
    fn terminate(&self) {
        let mut guard = self.child.lock().unwrap_or_else(|p| p.into_inner());
        let (child, exit) = &mut *guard;
        if exit.is_none() {
            // SIGKILL; an already exited (unreaped) child makes this a no-op.
            let _ = child.kill();
        }
    }

    fn wait_exit(&self, timeout: Duration) -> Option<ExitInfo> {
        let deadline = Instant::now() + timeout;
        loop {
            if let Some(exit) = self.poll() {
                return Some(exit);
            }
            let now = Instant::now();
            if now >= deadline {
                return None;
            }
            std::thread::sleep(EXIT_POLL_INTERVAL.min(deadline - now));
        }
    }

    fn confirm_released(&self) -> bool {
        // Reaped: the exact child is gone and its pid is released.
        self.poll().is_some()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsString;
    use std::io::Read;

    fn shell(script: &str) -> LaunchPlan {
        LaunchPlan {
            executable: "/bin/sh".into(),
            args: vec![OsString::from("-c"), OsString::from(script)],
            cwd: std::env::temp_dir(),
        }
    }

    #[test]
    fn launches_without_a_shell_wrapper_and_reports_the_exit_code() {
        let mut launched = ChildLauncher
            .launch(&shell("printf 'a\\nb\\n'; exit 3"))
            .unwrap();
        let mut out = String::new();
        launched.stdout.read_to_string(&mut out).unwrap();
        assert_eq!(out, "a\nb\n");
        let exit = launched.process.wait_exit(Duration::from_secs(10)).unwrap();
        assert_eq!(exit.code, Some(3));
        assert!(launched.process.confirm_released());
    }

    #[test]
    fn terminate_ends_a_running_child_and_confirms_its_release() {
        let launched = ChildLauncher.launch(&shell("exec sleep 30")).unwrap();
        assert_eq!(launched.process.wait_exit(Duration::from_millis(50)), None);
        assert!(!launched.process.confirm_released());
        launched.process.terminate();
        let exit = launched.process.wait_exit(Duration::from_secs(10)).unwrap();
        assert_eq!(exit.code, None, "ended by a signal");
        assert!(launched.process.confirm_released());
        launched.process.terminate(); // idempotent
    }

    #[test]
    fn an_admitted_route_is_refused_before_anything_is_created() {
        let marker = std::env::temp_dir().join(format!("lvk-admitted-{}", std::process::id()));
        let refused = ChildLauncher.prepare(&shell(&format!("touch '{}'", marker.display())));
        assert!(matches!(
            refused,
            Err(LaunchError::Containment { retained: None, .. })
        ));
        assert!(!marker.exists());
    }

    #[test]
    fn a_missing_executable_is_a_spawn_error() {
        let plan = LaunchPlan {
            executable: std::env::temp_dir().join("lvk-definitely-missing-tracker"),
            args: Vec::new(),
            cwd: std::env::temp_dir(),
        };
        assert!(matches!(
            ChildLauncher.launch(&plan),
            Err(LaunchError::Spawn(std::io::ErrorKind::NotFound))
        ));
    }
}
