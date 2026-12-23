//! Windows process-tree tests of the camera routes, without a camera, Python
//! or MediaPipe.
//!
//! The production launcher starts a synthetic tracker under the real Job
//! Object. It is this test binary, run again for [`synthetic_tree_node`]
//! with a role, and grows the tree of the real route:
//!
//! ```text
//! tracker (Native Core)
//! `- launcher (python.exe of a virtual environment)
//!    `- worker (the base interpreter running the helper), in the
//!       |       launcher's own nested Job
//!       `- leaf (a process the helper started)
//! ```
//!
//! Like a virtual environment's `python.exe`, the launcher puts the worker
//! into a nested Job that lets further children break away silently. They
//! leave that Job only; the tests prove that they stay in the outer one and
//! end with it. Every node also ends itself after [`NODE_LIFETIME`].
//!
//! The upper-body route starts the same tree through its admission
//! (`windows_admission_tests.rs`).

use super::camera::test_files::Fixture;
use super::capture::RouteLaunch;
use super::executable::ResolvedTracker;
use super::process::{
    Containment, LaunchError, LaunchPlan, LaunchedTracker, Launcher, PreparedTracker,
    TrackerProcess,
};
use super::route::{NativeRoute, RouteSupport};
use super::supervisor::{
    NativeRuntime, NativeRuntimeSnapshot, Phase, RuntimeErrorCode, ShutdownOutcome, Timeouts,
};
use super::windows_admission::{observe_owner, prepare_contained, verify_outer_job, Prepared};
use super::windows_job::{is_alive, is_in_job, raw, spawn_contained};
use std::ffi::{c_void, OsStr, OsString};
use std::io::{BufRead, BufReader, Read, Write};
use std::mem::{size_of, size_of_val, zeroed};
use std::os::windows::io::{AsHandle, FromRawHandle, OwnedHandle, RawHandle};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::ptr::null;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use windows_sys::Win32::Foundation::{HANDLE, WAIT_OBJECT_0};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectBasicProcessIdList,
    JobObjectExtendedLimitInformation, QueryInformationJobObject, SetInformationJobObject,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK,
};
use windows_sys::Win32::System::Threading::{
    GetCurrentProcess, OpenProcess, QueryFullProcessImageNameW, TerminateProcess,
    WaitForSingleObject, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
};

const NODE_TEST: &str = "native_runtime::windows_tree_tests::synthetic_tree_node";
pub(super) const ROLE: &str = "lvk-tree-role=";
const READY: &str = "lvk-tree-ready";
pub(super) const ARGS: &str = "lvk-tree-args=";
pub(super) const OWNER: &str = "lvk-tree-owner=";
/// Tracker, launcher, worker and leaf.
pub(super) const TREE_SIZE: usize = 4;
/// Backstop of the nodes themselves, far beyond every wait below.
pub(super) const NODE_LIFETIME: Duration = Duration::from_secs(120);
pub(super) const WAIT: Duration = Duration::from_secs(30);

// ---- the synthetic processes ----------------------------------------------

/// Arguments that run this test binary as one node. Everything after `--` is
/// a test name filter for the harness, which matches nothing with `--exact`.
fn node_args(role: &str) -> Vec<OsString> {
    [
        NODE_TEST,
        "--exact",
        "--ignored",
        "--nocapture",
        "--test-threads=1",
        "--",
        &format!("{ROLE}{role}"),
    ]
    .iter()
    .map(OsString::from)
    .collect()
}

pub(super) fn say(line: &str) {
    // On a line of its own: the test harness has printed the test's name.
    let mut stdout = std::io::stdout().lock();
    let _ = stdout.write_all(format!("\n{line}\n").as_bytes());
    let _ = stdout.flush();
}

pub(super) fn spawn_node(role: &str) -> Child {
    Command::new(std::env::current_exe().unwrap())
        .args(node_args(role))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap()
}

/// Blocks until the node reports that its part of the tree is complete.
fn await_ready(node: &mut Child) {
    let stdout = BufReader::new(node.stdout.take().unwrap());
    let ready = stdout.lines().any(|line| line.unwrap() == READY);
    assert!(ready, "the node ended before it was ready");
}

/// Every node ends itself, whatever happens to its test.
pub(super) fn limit_lifetime() {
    std::thread::spawn(|| {
        std::thread::sleep(NODE_LIFETIME);
        std::process::exit(99);
    });
}

/// The tracker: starts the rest of the tree, then emits frames. The helper is
/// ready before the first MotionFrame, as in Native Core, so an accepted frame
/// means that the tree is complete.
pub(super) fn run_tracker(frame: fn(u64) -> String) {
    let mut launcher = spawn_node("launcher");
    await_ready(&mut launcher);
    for timestamp_ms in 1..=u64::MAX {
        say(&frame(timestamp_ms));
        std::thread::sleep(Duration::from_millis(20));
    }
}

/// A Job as created by the launcher of a Python virtual environment.
fn create_venv_job() -> OwnedHandle {
    create_host_job(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK)
}

/// A Job that LVK does not own, with the given limits.
pub(super) fn create_host_job(limit_flags: u32) -> OwnedHandle {
    // SAFETY: default security, unnamed; the handle is owned at once, and
    // pointer and size describe `limits`, a plain-data structure.
    unsafe {
        let job = CreateJobObjectW(null(), null());
        assert!(!job.is_null());
        let job = OwnedHandle::from_raw_handle(job as RawHandle);
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = zeroed();
        limits.BasicLimitInformation.LimitFlags = limit_flags;
        let set = SetInformationJobObject(
            raw(&job),
            JobObjectExtendedLimitInformation,
            &limits as *const _ as *const c_void,
            size_of_val(&limits) as u32,
        );
        assert_ne!(set, 0);
        job
    }
}

/// Not a test of its own: the body of every synthetic process. Without a
/// role argument it does nothing.
#[test]
#[ignore = "re-executed by the process-tree tests"]
fn synthetic_tree_node() {
    let mut args = std::env::args();
    let Some(role) = args.find_map(|arg| arg.strip_prefix(ROLE).map(str::to_owned)) else {
        return;
    };
    limit_lifetime();
    match role.as_str() {
        "tracker" => run_tracker(frame),
        "launcher" => {
            let job = create_venv_job();
            let mut worker = spawn_node("worker");
            let process = worker.as_handle().try_clone_to_owned().unwrap();
            // SAFETY: valid handles.
            let assigned = unsafe { AssignProcessToJobObject(raw(&job), raw(&process)) };
            assert_ne!(assigned, 0);
            // Only now may the worker start the leaf.
            worker.stdin.take().unwrap().write_all(b"go\n").unwrap();
            await_ready(&mut worker);
            // The leaf broke away from this Job: only the worker is in it.
            assert_eq!(job_process_ids(&job), [worker.id()]);
            say(READY);
            let _ = worker.wait();
        }
        "worker" => {
            let mut go = String::new();
            std::io::stdin().read_line(&mut go).unwrap();
            assert_eq!(go, "go\n");
            let mut leaf = spawn_node("leaf");
            await_ready(&mut leaf);
            say(READY);
            let _ = leaf.wait();
        }
        "leaf" => {
            say(READY);
            std::thread::sleep(NODE_LIFETIME * 2);
        }
        "print-args" => {
            let rest: Vec<String> = args.collect();
            say(&format!("{ARGS}{}", serde_json::to_string(&rest).unwrap()));
        }
        // An owner in a Job of its host: what does it observe about itself?
        "owner" => {
            let mut go = String::new();
            std::io::stdin().read_line(&mut go).unwrap();
            say(&format!("{OWNER}{:?}", observe_owner()));
        }
        // An owner that is itself in the Job it calls its own.
        "owner-in-outer" => {
            let job = create_host_job(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE);
            assert_eq!(verify_outer_job(&job), Ok(()));
            // SAFETY: valid handles.
            assert_ne!(
                unsafe { AssignProcessToJobObject(raw(&job), GetCurrentProcess()) },
                0
            );
            say(&format!("{OWNER}{:?}", verify_outer_job(&job)));
        }
        other => panic!("unknown role {other}"),
    }
}

pub(super) fn frame(timestamp_ms: u64) -> String {
    serde_json::json!({
        "schemaVersion": 1,
        "timestampMs": timestamp_ms,
        "source": "native",
        "tracking": { "status": "tracking", "confidence": 1 },
        "face": {
            "position": { "x": 0, "y": 0, "z": 0 },
            "rotation": { "pitch": 0, "yaw": 0.1, "roll": 0 }
        },
        "eyes": { "leftOpen": 1, "rightOpen": 1, "gaze": { "x": 0, "y": 0 } },
        "mouth": { "open": 0.5, "smile": 0 }
    })
    .to_string()
}

// ---- observation -----------------------------------------------------------

pub(super) fn job_process_ids(job: &OwnedHandle) -> Vec<u32> {
    // JOBOBJECT_BASIC_PROCESS_ID_LIST: two u32 counts, then pointer-sized
    // process ids.
    const _: () = assert!(size_of::<usize>() == 8);
    let mut list = [0usize; 65];
    // SAFETY: pointer and size describe `list`.
    let ok = unsafe {
        QueryInformationJobObject(
            raw(job),
            JobObjectBasicProcessIdList,
            list.as_mut_ptr() as *mut c_void,
            size_of_val(&list) as u32,
            std::ptr::null_mut(),
        )
    };
    assert_ne!(ok, 0, "{}", std::io::Error::last_os_error());
    let listed = list[0] >> 32; // NumberOfProcessIdsInList
    list[1..=listed].iter().map(|id| *id as u32).collect()
}

fn image_of(process: &OwnedHandle) -> PathBuf {
    let mut buffer = [0u16; 1024];
    let mut length = buffer.len() as u32;
    // SAFETY: valid handle; `length` is the capacity of `buffer`.
    let ok =
        unsafe { QueryFullProcessImageNameW(raw(process), 0, buffer.as_mut_ptr(), &mut length) };
    assert_ne!(ok, 0);
    String::from_utf16(&buffer[..length as usize])
        .unwrap()
        .into()
}

/// Exact handles of the synthetic processes in the Job, checked to be
/// members of it.
pub(super) fn tree_witnesses(job: &OwnedHandle) -> Vec<OwnedHandle> {
    let own_image = std::env::current_exe().unwrap();
    witnesses_of(job, &[own_image.file_name().unwrap()])
}

/// Exact handles of the processes in the Job that run one of these programs.
/// (Windows may add a console host, which is not counted.)
pub(super) fn witnesses_of(job: &OwnedHandle, programs: &[&OsStr]) -> Vec<OwnedHandle> {
    let witnesses: Vec<_> = job_process_ids(job)
        .into_iter()
        .filter_map(|id| {
            let access = PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE;
            // SAFETY: no pointers; a returned handle is owned at once.
            let process: HANDLE = unsafe { OpenProcess(access, 0, id) };
            assert!(!process.is_null(), "process {id}");
            let process = unsafe { OwnedHandle::from_raw_handle(process as RawHandle) };
            let image = image_of(&process);
            programs
                .contains(&image.file_name().unwrap())
                .then_some(process)
        })
        .collect();
    for process in &witnesses {
        assert!(is_in_job(process, job));
        assert!(is_alive(process));
    }
    witnesses
}

pub(super) fn assert_all_ended(witnesses: &[OwnedHandle]) {
    for (index, process) in witnesses.iter().enumerate() {
        // SAFETY: valid process handle.
        let waited = unsafe { WaitForSingleObject(raw(process), 10_000) };
        assert_eq!(waited, WAIT_OBJECT_0, "process {index} is still running");
    }
}

/// The production launcher; also keeps duplicates of each launch's Job and
/// tracker handles to observe them.
#[derive(Default)]
pub(super) struct WitnessLauncher {
    pub(super) launched: Mutex<Vec<(OwnedHandle, OwnedHandle)>>,
    /// Changes something real between the preparation and the resume of the
    /// next admitted launch.
    pub(super) interfere: Mutex<Option<fn(&mut Prepared)>>,
}

impl Launcher for WitnessLauncher {
    fn containment(&self) -> Containment {
        Containment::WindowsJobObject
    }

    fn launch(&self, plan: &LaunchPlan) -> Result<LaunchedTracker, LaunchError> {
        let (tracker, stdout, stderr) = spawn_contained(plan)?;
        self.launched.lock().unwrap().push((
            tracker.job.try_clone().unwrap(),
            tracker.process.try_clone().unwrap(),
        ));
        Ok(LaunchedTracker {
            process: Arc::new(tracker),
            stdout: Box::new(stdout),
            stderr: Box::new(stderr),
        })
    }

    fn prepare(&self, plan: &LaunchPlan) -> Result<PreparedTracker, LaunchError> {
        let mut prepared = prepare_contained(plan)?;
        let contained = &prepared.tracker.contained;
        self.launched.lock().unwrap().push((
            contained.job.try_clone().unwrap(),
            contained.process.try_clone().unwrap(),
        ));
        if let Some(interfere) = self.interfere.lock().unwrap().take() {
            interfere(&mut prepared);
        }
        Ok(prepared.into())
    }
}

pub(super) fn tree_plan(route: NativeRoute) -> LaunchPlan {
    LaunchPlan {
        executable: std::env::current_exe().unwrap(),
        args: match route {
            // `run_admitted_node` runs this one.
            NativeRoute::CameraUpperBody => vec![format!("{ROLE}tracker").into()],
            _ => node_args("tracker"),
        },
        cwd: std::env::temp_dir(),
    }
}

pub(super) const EVERY_ROUTE: RouteSupport = RouteSupport {
    camera: true,
    upper_body_opt_in: true,
};

pub(super) fn tree_runtime() -> (NativeRuntime, Arc<WitnessLauncher>) {
    let launcher = Arc::new(WitnessLauncher::default());
    let runtime = NativeRuntime::new(
        launcher.clone(),
        EVERY_ROUTE,
        Box::new(|launch| Ok(tree_plan(launch.route()))),
        Arc::new(Instant::now),
        Timeouts::default(),
    );
    (runtime, launcher)
}

pub(super) fn wait_for(
    runtime: &NativeRuntime,
    what: &str,
    condition: impl Fn(&NativeRuntimeSnapshot) -> bool,
) -> NativeRuntimeSnapshot {
    let deadline = Instant::now() + WAIT;
    loop {
        let snapshot = runtime.snapshot();
        if condition(&snapshot) {
            return snapshot;
        }
        assert!(
            Instant::now() < deadline,
            "waiting for {what}: {snapshot:?}"
        );
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// Starts a session and returns handles of its complete tree.
pub(super) fn start_tree(
    runtime: &NativeRuntime,
    launcher: &WitnessLauncher,
    route: NativeRoute,
    session: u64,
) -> Vec<OwnedHandle> {
    let started = runtime.start_route(route);
    assert_eq!(started.session_id, Some(session), "{started:?}");
    assert_eq!(started.containment, Containment::WindowsJobObject);
    let running = wait_for(runtime, "frames", |s| s.frames_accepted >= 1);
    assert_eq!(running.phase, Phase::Running);
    assert_eq!(running.route, Some(route));
    let launched = launcher.launched.lock().unwrap();
    assert_eq!(launched.len() as u64, session);
    let witnesses = tree_witnesses(&launched.last().unwrap().0);
    assert_eq!(witnesses.len(), TREE_SIZE);
    witnesses
}

// ---- tests -----------------------------------------------------------------

const CAMERA_ROUTES: [NativeRoute; 2] = [NativeRoute::Camera, NativeRoute::CameraUpperBody];

#[test]
fn stop_restart_and_shutdown_end_every_descendant() {
    for route in CAMERA_ROUTES {
        let (runtime, launcher) = tree_runtime();

        let first = start_tree(&runtime, &launcher, route, 1);
        let stopped = runtime.stop();
        assert_eq!(stopped.phase, Phase::Stopped);
        assert!(!stopped.cleanup_pending);
        assert_all_ended(&first);

        let second = start_tree(&runtime, &launcher, route, 2);
        assert_eq!(runtime.shutdown(), ShutdownOutcome::Released);
        assert_all_ended(&second);

        // Nothing is admitted after shutdown.
        assert!(runtime.start_route(route).shutting_down);
        assert_eq!(launcher.launched.lock().unwrap().len(), 2);
    }
}

#[test]
fn a_tracker_that_dies_alone_leaves_no_descendant() {
    for route in CAMERA_ROUTES {
        let (runtime, launcher) = tree_runtime();
        let tree = start_tree(&runtime, &launcher, route, 1);
        {
            let launched = launcher.launched.lock().unwrap();
            // SAFETY: valid handle; ends the tracker only, not its Job.
            assert_ne!(unsafe { TerminateProcess(raw(&launched[0].1), 9) }, 0);
        }
        let ended = wait_for(&runtime, "exit", |s| s.phase == Phase::Error);
        assert_eq!(ended.error, Some(RuntimeErrorCode::UnexpectedExit));
        assert_eq!(ended.exit_code, Some(9));
        assert_eq!(ended.route, Some(route));
        assert_eq!(ended.frame, None);
        assert_eq!(ended.effective_upper_body, None);
        assert_all_ended(&tree);

        // The cleanup is confirmed, so a restart is possible.
        let again = start_tree(&runtime, &launcher, route, 2);
        assert_eq!(runtime.stop().phase, Phase::Stopped);
        assert_all_ended(&again);
    }
}

#[test]
fn losing_the_owner_ends_every_descendant() {
    // What the kernel does when LVK Studio is terminated: its only Job
    // handle closes without a stop.
    let (tracker, stdout, _stderr) = spawn_contained(&tree_plan(NativeRoute::Camera))
        .unwrap_or_else(|error| panic!("{error:?}"));
    await_first_frame(stdout);
    let tree = tree_witnesses(&tracker.job);
    assert_eq!(tree.len(), TREE_SIZE);
    assert!(!tracker.confirm_released());
    drop(tracker);
    assert_all_ended(&tree);
}

pub(super) fn await_first_frame(stdout: impl Read) {
    let framed = BufReader::new(stdout)
        .lines()
        .any(|line| line.unwrap().starts_with('{'));
    assert!(framed, "the tree did not start");
}

#[test]
fn camera_arguments_arrive_unchanged() {
    // Paths with spaces, exactly as the camera route builds them, plus the
    // forms that are hard to quote.
    let fixture = Fixture::new("arguments");
    let tracker = ResolvedTracker {
        executable: std::env::current_exe().unwrap(),
        repo_root: fixture.root.clone(),
    };
    let mut expected = LaunchPlan::for_route(
        RouteLaunch::with_defaults(NativeRoute::Camera),
        &tracker,
        &fixture.env(),
        &Fixture::verified,
    )
    .unwrap()
    .args;
    assert!(expected.contains(&fixture.python.clone().into_os_string()));
    expected.extend(HARD_TO_QUOTE.map(OsString::from));

    let mut plan = tree_plan(NativeRoute::Camera);
    plan.args = node_args("print-args");
    plan.args.extend(expected.iter().cloned());
    let (tracker, mut stdout, _stderr) =
        spawn_contained(&plan).unwrap_or_else(|error| panic!("{error:?}"));
    let mut output = String::new();
    stdout.read_to_string(&mut output).unwrap();
    assert!(tracker.wait_exit(WAIT).is_some());

    assert_eq!(printed_args(&output), expected);
}

pub(super) const HARD_TO_QUOTE: [&str; 5] = [
    "",
    r"C:\ends in backslash\",
    r#"a "quoted" b"#,
    r#"\\" c"#,
    "&|<>^%PATH%",
];

/// What a `print-args` node received.
pub(super) fn printed_args(output: &str) -> Vec<OsString> {
    let received = output
        .lines()
        .find_map(|line| line.strip_prefix(ARGS))
        .unwrap_or_else(|| panic!("no arguments in {output}"));
    serde_json::from_str::<Vec<String>>(received)
        .unwrap()
        .into_iter()
        .map(OsString::from)
        .collect()
}
