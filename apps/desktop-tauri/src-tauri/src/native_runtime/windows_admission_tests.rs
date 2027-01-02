//! Tests of the contained tracker admission with real Windows objects, but
//! without a camera, Python or MediaPipe.
//!
//! The admitted tracker is this test binary ([`run_admitted_node`]) or, in
//! the ignored `real_native_core_*` tests, Native Core's own admission
//! fixture. That fixture replaces only the qualification input with test
//! evidence, so a positive admission here says nothing about whether this
//! Windows installation may run the upper-body route.

use super::camera::test_files::Fixture;
use super::capture::RouteLaunch;
use super::executable::{resolve_from, ResolvedTracker};
use super::process::{
    Containment, LaunchError, LaunchPlan, LaunchedTracker, Launcher, PreparedTracker, ResumeGate,
    TrackerProcess,
};
use super::route::NativeRoute;
use super::supervisor::{NativeRuntime, Phase, RuntimeErrorCode, ShutdownOutcome, Timeouts};
use super::upper_body::EffectiveUpperBody;
use super::windows_admission::{
    creation_failed, is_signaled, locator_for, nested_profile, observe_owner, prepare_contained,
    verify_outer_job, AdmissionGate, AdmittedTracker, OwnerProfile, Prepared,
    ADMISSION_LOCATOR_PREFIX,
};
use super::windows_job::{
    confirm_within, create_job, is_alive, owned, raw, JobObjectLauncher, JobTracker,
};
use super::windows_tree_tests::{
    assert_all_ended, await_first_frame, create_host_job, frame, job_process_ids, limit_lifetime,
    printed_args, run_tracker, say, spawn_node, start_tree, tree_plan, tree_runtime,
    tree_witnesses, wait_for, witnesses_of, ARGS, EVERY_ROUTE, HARD_TO_QUOTE, OWNER, ROLE,
    TREE_SIZE, WAIT,
};
use std::ffi::{c_void, OsStr, OsString};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::mem::{size_of_val, zeroed};
use std::ops::Deref;
use std::os::windows::io::{AsHandle, AsRawHandle, OwnedHandle};
use std::path::{Path, PathBuf};
use std::process::{Child, Command};
use std::ptr::{null, null_mut};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use windows_sys::Win32::Foundation::{
    DuplicateHandle, SetHandleInformation, HANDLE, HANDLE_FLAG_INHERIT,
};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, JobObjectBasicUIRestrictions, JobObjectExtendedLimitInformation,
    SetInformationJobObject, JOBOBJECT_BASIC_UI_RESTRICTIONS, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_BREAKAWAY_OK, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK, JOB_OBJECT_UILIMIT_EXITWINDOWS,
};
use windows_sys::Win32::System::Pipes::PeekNamedPipe;
use windows_sys::Win32::System::Threading::{
    CreateEventW, GetCurrentProcess, ResumeThread, SetEvent, SuspendThread, TerminateProcess,
    SYNCHRONIZATION_SYNCHRONIZE,
};

/// Native Core's fixed line for a refused multi-region start.
const STARTUP_ABORT: &str = "[multi-region] containment unavailable; startup aborted";

// ---- the admitted synthetic tracker -----------------------------------------

/// Called by the C runtime before `main`, in every process of this test
/// binary. An admitted tracker receives the locator as its first argument,
/// which the test harness would refuse as an unknown option.
#[used]
#[link_section = ".CRT$XCU"]
static ADMITTED_NODE: extern "C" fn() = run_admitted_node;

extern "C" fn run_admitted_node() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let Some(capability) = args
        .first()
        .and_then(|first| first.strip_prefix(ADMISSION_LOCATOR_PREFIX))
    else {
        return;
    };
    limit_lifetime();
    let Some(role) = args.get(1).and_then(|arg| arg.strip_prefix(ROLE)) else {
        std::process::exit(98);
    };
    // As Native Core: the capability must already be signaled.
    let value = usize::from_str_radix(capability.strip_prefix("0x").unwrap(), 16).unwrap();
    let capability = owned(value as HANDLE);
    if is_signaled(&capability) != Some(true) {
        say("not admitted");
        std::process::exit(1);
    }
    // SAFETY: valid handle; it must not grant this right.
    if unsafe { SetEvent(raw(&capability)) } != 0 {
        std::process::exit(97);
    }
    drop(capability);
    match role {
        "tracker" => run_tracker(upper_body_frame),
        "print-args" => say(&format!("{ARGS}{}", serde_json::to_string(&args).unwrap())),
        // Tries to use a handle value that it should not have inherited.
        "signal" => {
            let value: usize = args[2].parse().unwrap();
            // SAFETY: at worst an invalid or unrelated handle of this node.
            unsafe { SetEvent(value as HANDLE) };
            say("tried");
        }
        _ => std::process::exit(96),
    }
    std::process::exit(0);
}

/// A new observation in every frame.
fn upper_body_frame(timestamp_ms: u64) -> String {
    let mut value: serde_json::Value = serde_json::from_str(&frame(timestamp_ms)).unwrap();
    value["schemaVersion"] = 2.into();
    value["upperBody"] = serde_json::json!({
        "state": "partial",
        "observationId": timestamp_ms,
        "ageMs": 0,
        "parts": { "leftUpperArm": { "x": 0, "y": -1, "z": 0 } }
    });
    value.to_string()
}

fn node_plan(role: &str, args: impl IntoIterator<Item = OsString>) -> LaunchPlan {
    let mut plan = tree_plan(NativeRoute::CameraUpperBody);
    plan.args = vec![format!("{ROLE}{role}").into()];
    plan.args.extend(args);
    plan
}

fn prepare(plan: &LaunchPlan) -> Prepared {
    prepare_contained(plan).unwrap_or_else(|error| panic!("{error:?}"))
}

fn assert_released(tracker: &AdmittedTracker) {
    assert!(tracker.wait_exit(WAIT).is_some());
    assert!(confirm_within(tracker, WAIT));
}

/// Another handle of the same object that only allows waiting.
fn wait_only(handle: &OwnedHandle) -> OwnedHandle {
    let mut weak: HANDLE = null_mut();
    // SAFETY: valid handles and out pointer.
    let ok = unsafe {
        let this = GetCurrentProcess();
        DuplicateHandle(
            this,
            raw(handle),
            this,
            &mut weak,
            SYNCHRONIZATION_SYNCHRONIZE,
            0,
            0,
        )
    };
    assert_ne!(ok, 0);
    owned(weak)
}

fn set_inheritable(handle: &OwnedHandle) {
    // SAFETY: valid handle.
    let ok = unsafe { SetHandleInformation(raw(handle), HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) };
    assert_ne!(ok, 0);
}

fn new_event() -> OwnedHandle {
    // SAFETY: default security, manual reset, unsignaled, unnamed.
    owned(unsafe { CreateEventW(null(), 1, 0, null()) })
}

fn set_job_limits(job: &OwnedHandle, flags: u32) {
    // SAFETY: plain-data structure; pointer and size describe it.
    let ok = unsafe {
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = zeroed();
        limits.BasicLimitInformation.LimitFlags = flags;
        SetInformationJobObject(
            raw(job),
            JobObjectExtendedLimitInformation,
            &limits as *const _ as *const c_void,
            size_of_val(&limits) as u32,
        )
    };
    assert_ne!(ok, 0);
}

fn restrict_ui(job: &OwnedHandle) {
    let restrictions = JOBOBJECT_BASIC_UI_RESTRICTIONS {
        UIRestrictionsClass: JOB_OBJECT_UILIMIT_EXITWINDOWS,
    };
    // SAFETY: pointer and size describe `restrictions`.
    let ok = unsafe {
        SetInformationJobObject(
            raw(job),
            JobObjectBasicUIRestrictions,
            &restrictions as *const _ as *const c_void,
            size_of_val(&restrictions) as u32,
        )
    };
    assert_ne!(ok, 0);
}

/// Puts another live process into a Job. Returns its exact handle, and its
/// pipes: once nobody can read its output any more, it ends by itself.
fn add_stranger(job: &OwnedHandle) -> (OwnedHandle, Child) {
    let stranger = spawn_node("leaf");
    let process = stranger.as_handle().try_clone_to_owned().unwrap();
    // SAFETY: valid handles.
    assert_ne!(
        unsafe { AssignProcessToJobObject(raw(job), raw(&process)) },
        0
    );
    (process, stranger)
}

// ---- preparation and resume -------------------------------------------------

/// The final barrier: both steps of the gate, in the supervisor's order.
fn pass(gate: AdmissionGate, observed: bool) -> Result<(), &'static str> {
    gate.verify(&|| observed)?;
    Box::new(gate).admit()
}

#[test]
fn a_prepared_tracker_runs_only_when_resumed_and_with_exact_arguments() {
    let fixture = Fixture::new("admitted arguments");
    let mut arguments = LaunchPlan::for_route(
        RouteLaunch::with_defaults(NativeRoute::CameraUpperBody),
        &fixture.tracker(),
        &fixture.upper_body_env(),
        &Fixture::verified,
    )
    .unwrap()
    .args;
    arguments.extend(HARD_TO_QUOTE.map(OsString::from));
    let plan = node_plan("print-args", arguments);

    let Prepared {
        tracker,
        mut stdout,
        gate,
        ..
    } = prepare(&plan);
    // Created and contained, but neither admitted nor running.
    let signal = gate.event.try_clone().unwrap();
    assert_eq!(is_signaled(&signal), Some(false));
    assert_eq!(job_process_ids(&tracker.contained.job), [tracker.pid]);
    assert_eq!(tracker.wait_exit(Duration::from_millis(300)), None);
    let mut available = u32::MAX;
    // SAFETY: valid pipe handle and out pointer; nothing is read.
    let peeked = unsafe {
        PeekNamedPipe(
            stdout.as_raw_handle() as HANDLE,
            null_mut(),
            0,
            null_mut(),
            &mut available,
            null_mut(),
        )
    };
    assert_ne!(peeked, 0);
    assert_eq!(available, 0, "output of a tracker that must not run yet");

    assert_eq!(pass(gate, true), Ok(()));
    assert_eq!(is_signaled(&signal), Some(true));
    let mut output = String::new();
    stdout.read_to_string(&mut output).unwrap();
    assert_eq!(tracker.wait_exit(WAIT).unwrap().code, Some(0));
    assert_released(&tracker);

    // The locator comes first, in the only form Native Core accepts, and
    // everything after it is the plan.
    let received = printed_args(&output);
    let locator = received[0].to_str().unwrap();
    let digits = locator
        .strip_prefix(ADMISSION_LOCATOR_PREFIX)
        .and_then(|value| value.strip_prefix("0x"))
        .unwrap();
    assert!((1..=8).contains(&digits.len()) && !digits.starts_with('0'));
    assert!(digits
        .bytes()
        .all(|digit| matches!(digit, b'0'..=b'9' | b'a'..=b'f')));
    assert_eq!(u32::from_str_radix(digits, 16).unwrap() % 4, 0);
    assert_eq!(received[1..], plan.args);
}

#[test]
fn only_the_allowlisted_handles_are_inherited() {
    let foreign = new_event();
    set_inheritable(&foreign);
    let value = OsString::from((raw(&foreign) as usize).to_string());
    let prepared = prepare(&node_plan("signal", [value]));
    let mut stdout = prepared.stdout;
    assert_eq!(pass(prepared.gate, true), Ok(()));
    let mut output = String::new();
    stdout.read_to_string(&mut output).unwrap();
    assert!(output.contains("tried"), "{output}");
    assert_eq!(is_signaled(&foreign), Some(false));
    assert_released(&prepared.tracker);
}

#[test]
fn a_tracker_resumed_without_the_signal_is_not_admitted() {
    let prepared = prepare(&node_plan("print-args", []));
    // SAFETY: valid thread handle. Bypasses the gate on purpose.
    assert_eq!(unsafe { ResumeThread(raw(&prepared.gate.thread)) }, 1);
    let mut output = String::new();
    { prepared.stdout }.read_to_string(&mut output).unwrap();
    assert!(output.contains("not admitted"), "{output}");
    assert_eq!(prepared.tracker.wait_exit(WAIT).unwrap().code, Some(1));
    assert_released(&prepared.tracker);
}

#[test]
fn every_failure_of_the_final_barrier_ends_a_tracker_that_never_ran() {
    /// Whether the event may have been signaled before the refusal.
    const AFTER_SIGNAL: bool = true;
    const BEFORE_SIGNAL: bool = false;
    type Interfere = fn(&mut Prepared);
    let cases: [(&str, bool, Interfere); 10] = [
        ("observer-failed", BEFORE_SIGNAL, |_| {}),
        ("owner-profile-unverified", BEFORE_SIGNAL, |prepared| {
            prepared.gate.profile = match prepared.gate.profile {
                OwnerProfile::JobFree => OwnerProfile::Nested,
                OwnerProfile::Nested => OwnerProfile::JobFree,
            };
        }),
        ("job-handle-inheritable", BEFORE_SIGNAL, |prepared| {
            set_inheritable(&prepared.tracker.contained.job);
        }),
        ("job-limits-failed", BEFORE_SIGNAL, |prepared| {
            set_job_limits(
                &prepared.tracker.contained.job,
                JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK,
            );
        }),
        ("tracker-not-live", BEFORE_SIGNAL, |prepared| {
            // SAFETY: valid handle of the exact tracker.
            unsafe { TerminateProcess(raw(&prepared.tracker.contained.process), 5) };
            assert!(prepared.tracker.wait_exit(WAIT).is_some());
        }),
        ("not-member", BEFORE_SIGNAL, |prepared| {
            // The gate looks at another private Job than the tracker's.
            prepared.gate.tracker = Arc::new(AdmittedTracker {
                contained: JobTracker {
                    job: create_job().unwrap_or_else(|error| panic!("{error:?}")),
                    process: prepared.tracker.contained.process.try_clone().unwrap(),
                },
                pid: prepared.tracker.pid,
            });
        }),
        ("membership-inexact", BEFORE_SIGNAL, |prepared| {
            drop(add_stranger(&prepared.tracker.contained.job));
        }),
        ("admission-signal-failed", BEFORE_SIGNAL, |prepared| {
            prepared.gate.event = wait_only(&prepared.gate.event);
        }),
        ("resume-count", AFTER_SIGNAL, |prepared| {
            // SAFETY: valid thread handle; a real second suspension.
            assert_eq!(unsafe { SuspendThread(raw(&prepared.gate.thread)) }, 1);
        }),
        ("resume-failed", AFTER_SIGNAL, |prepared| {
            prepared.gate.thread = wait_only(&prepared.gate.thread);
        }),
    ];
    for (stage, signaled, interfere) in cases {
        let mut prepared = prepare(&node_plan("print-args", []));
        let event = prepared.gate.event.try_clone().unwrap();
        interfere(&mut prepared);
        let Prepared {
            tracker,
            mut stdout,
            mut stderr,
            gate,
        } = prepared;
        let observed = stage != "observer-failed";
        assert_eq!(pass(gate, observed), Err(stage));
        assert_eq!(is_signaled(&event), Some(signaled), "{stage}");
        // The gate has already asked for the end of everything in the Job.
        assert_released(&tracker);
        let mut output = Vec::new();
        stdout.read_to_end(&mut output).unwrap();
        stderr.read_to_end(&mut output).unwrap();
        assert!(output.is_empty(), "{stage}: the tracker ran");
    }
}

#[test]
fn an_unusable_capability_is_never_named() {
    let child_end = |inheritable| {
        let handle = wait_only(&new_event());
        if inheritable {
            set_inheritable(&handle);
        }
        handle
    };
    let locator = locator_for(&new_event(), &child_end(true)).unwrap();
    assert!(locator
        .to_str()
        .unwrap()
        .starts_with(ADMISSION_LOCATOR_PREFIX));

    let signaled = new_event();
    // SAFETY: valid event handle.
    assert_ne!(unsafe { SetEvent(raw(&signaled)) }, 0);
    assert_eq!(locator_for(&signaled, &child_end(true)), None);
    let inheritable = new_event();
    set_inheritable(&inheritable);
    assert_eq!(locator_for(&inheritable, &child_end(true)), None);
    assert_eq!(locator_for(&new_event(), &child_end(false)), None);
}

#[test]
fn a_plan_cannot_bring_its_own_locator() {
    let locator = OsString::from(format!("{ADMISSION_LOCATOR_PREFIX}0x4"));
    for args in [
        vec![locator.clone()],
        vec!["--realtime".into(), locator.clone()],
    ] {
        assert!(matches!(
            prepare_contained(&node_plan("print-args", args)),
            Err(LaunchError::Containment {
                stage: "invalid-plan",
                retained: None
            })
        ));
    }
}

#[test]
fn a_failed_creation_is_released_only_when_its_job_is_empty() {
    let mut plan = node_plan("print-args", []);
    plan.executable = std::env::temp_dir().join("lvk-definitely-missing-tracker.exe");
    assert!(matches!(
        prepare_contained(&plan),
        Err(LaunchError::Spawn(io::ErrorKind::NotFound))
    ));

    // A Job that is not empty although no process was returned: it is ended
    // and retained, and its end is the end of the process in it.
    let job = create_job().unwrap_or_else(|error| panic!("{error:?}"));
    let (stranger, _pipes) = add_stranger(&job);
    let Err(LaunchError::Containment {
        retained: Some(outer),
        ..
    }) = Err::<(), _>(creation_failed(job, io::ErrorKind::Other))
    else {
        panic!("not retained");
    };
    assert!(outer.wait_exit(WAIT).is_some());
    assert!(outer.confirm_released());
    assert_all_ended(&[stranger]);
}

// ---- the owner --------------------------------------------------------------

/// What an owner node observed, after `place` has put it somewhere.
fn observed_by(role: &str, place: impl FnOnce(&OwnedHandle)) -> String {
    let mut owner = spawn_node(role);
    place(&owner.as_handle().try_clone_to_owned().unwrap());
    let _ = owner.stdin.take().unwrap().write_all(b"go\n");
    let mut output = String::new();
    let mut stdout = owner.stdout.take().unwrap();
    stdout.read_to_string(&mut output).unwrap();
    let _ = owner.wait();
    let observed = output.lines().find_map(|line| line.strip_prefix(OWNER));
    observed.unwrap_or_else(|| panic!("{output}")).to_owned()
}

#[test]
fn the_owner_is_observed_in_the_job_of_its_host() {
    // Permissions of the host to break away do not matter.
    for limits in [
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        JOB_OBJECT_LIMIT_BREAKAWAY_OK,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK,
    ] {
        let job = create_host_job(limits);
        let observed = observed_by("owner", |owner| {
            // SAFETY: valid handles.
            assert_ne!(
                unsafe { AssignProcessToJobObject(raw(&job), raw(owner)) },
                0
            );
        });
        assert_eq!(observed, "Ok(Nested)");
    }
    // This process: whichever it is, it can be observed and stays the same.
    assert_eq!(observe_owner(), observe_owner());
    assert!(observe_owner().is_ok());
}

/// Windows does not nest a Job with UI restrictions, so such a host cannot be
/// built everywhere this test runs. The decision is tested on its input.
#[test]
fn an_unreadable_or_restricted_host_is_refused() {
    let any = JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK;
    assert_eq!(nested_profile(Some(0), Some(0)), Ok(OwnerProfile::Nested));
    assert_eq!(nested_profile(Some(any), Some(0)), Ok(OwnerProfile::Nested));
    for (limits, ui, stage) in [
        (
            Some(0),
            Some(JOB_OBJECT_UILIMIT_EXITWINDOWS),
            "host-policy-unsupported",
        ),
        (None, Some(0), "owner-profile-unverified"),
        (Some(0), None, "owner-profile-unverified"),
        (None, None, "owner-profile-unverified"),
    ] {
        assert_eq!(nested_profile(limits, ui), Err(stage));
    }
}

#[test]
fn only_an_exact_private_outer_job_is_accepted() {
    let job = || create_job().unwrap_or_else(|error| panic!("{error:?}"));
    assert_eq!(verify_outer_job(&job()), Ok(()));

    let inheritable = job();
    set_inheritable(&inheritable);
    assert_eq!(
        verify_outer_job(&inheritable),
        Err("job-handle-inheritable")
    );
    for limits in [
        0,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK,
    ] {
        assert_eq!(
            verify_outer_job(&create_host_job(limits)),
            Err("job-limits-failed")
        );
    }
    let restricted = job();
    restrict_ui(&restricted);
    assert_eq!(verify_outer_job(&restricted), Err("job-limits-failed"));
    assert_eq!(
        observed_by("owner-in-outer", |_| {}),
        r#"Err("owner-in-outer")"#
    );
}

#[test]
fn losing_the_owner_ends_a_suspended_and_a_running_tree() {
    let plan = tree_plan(NativeRoute::CameraUpperBody);
    let suspended = prepare(&plan);
    let witness = suspended.tracker.contained.process.try_clone().unwrap();
    assert!(is_alive(&witness));
    drop(suspended);
    assert_all_ended(&[witness]);

    let Prepared {
        tracker,
        stdout,
        gate,
        stderr: _stderr,
    } = prepare(&plan);
    assert_eq!(pass(gate, true), Ok(()));
    await_first_frame(stdout);
    let tree = tree_witnesses(&tracker.contained.job);
    assert_eq!(tree.len(), TREE_SIZE);
    drop(tracker);
    assert_all_ended(&tree);
}

// ---- through the supervisor -------------------------------------------------

#[test]
fn an_admitted_session_delivers_upper_body_observations() {
    let (runtime, launcher) = tree_runtime();
    let tree = start_tree(&runtime, &launcher, NativeRoute::CameraUpperBody, 1);
    let usable = wait_for(&runtime, "an observation", |s| {
        s.effective_upper_body
            .is_some_and(|EffectiveUpperBody { remaining_ms, .. }| remaining_ms.is_some())
    });
    assert_eq!(usable.frames_rejected, 0);
    let value = serde_json::to_value(&usable).unwrap();
    assert_eq!(value["frame"]["schemaVersion"], 2);
    assert_eq!(value["effectiveUpperBody"]["region"]["state"], "partial");
    // Nothing about the admission crosses the IPC boundary.
    let text = value.to_string();
    for private in ["admission", "0x", "pid", "handle", "stage"] {
        assert!(!text.contains(private), "{private} in {text}");
    }
    assert_eq!(runtime.shutdown(), ShutdownOutcome::Released);
    assert_all_ended(&tree);
}

#[test]
fn a_tracker_lost_before_the_resume_is_refused_and_a_restart_works() {
    let (runtime, launcher) = tree_runtime();
    *launcher.interfere.lock().unwrap() = Some(|prepared| {
        // SAFETY: valid handle of the exact tracker.
        unsafe { TerminateProcess(raw(&prepared.tracker.contained.process), 5) };
        assert!(prepared.tracker.wait_exit(WAIT).is_some());
    });
    let refused = runtime.start_route(NativeRoute::CameraUpperBody);
    assert_eq!(refused.phase, Phase::Error);
    assert_eq!(refused.error, Some(RuntimeErrorCode::ContainmentFailed));
    assert!(!refused.cleanup_pending);

    let tree = start_tree(&runtime, &launcher, NativeRoute::CameraUpperBody, 2);
    assert_eq!(runtime.stop().phase, Phase::Stopped);
    assert_all_ended(&tree);
}

/// Where a [`HeldGate`] waits.
#[derive(Clone, Copy, PartialEq)]
enum Hold {
    /// Everything is verified; the final admission has not begun.
    BeforeAdmission,
    /// The final admission has begun; nothing is signaled yet.
    InAdmission,
}

/// The production gate, waiting at one point until it is told to go on.
struct HeldGate {
    gate: AdmissionGate,
    hold: Hold,
    reached: Sender<()>,
    go_on: Receiver<()>,
}

impl HeldGate {
    fn wait_at(&self, point: Hold) {
        if self.hold == point {
            self.reached.send(()).unwrap();
            self.go_on.recv_timeout(WAIT).unwrap();
        }
    }
}

impl ResumeGate for HeldGate {
    fn verify(&self, observers_active: &dyn Fn() -> bool) -> Result<(), &'static str> {
        let verified = self.gate.verify(observers_active);
        assert_eq!(verified, Ok(()));
        self.wait_at(Hold::BeforeAdmission);
        verified
    }

    fn admit(self: Box<Self>) -> Result<(), &'static str> {
        self.wait_at(Hold::InAdmission);
        Box::new(self.gate).admit()
    }
}

/// The production launcher for one launch with a [`HeldGate`]; keeps the
/// tracker and the owner's end of its capability to observe them.
struct HeldLauncher {
    hold: Hold,
    ends: Mutex<Option<(Sender<()>, Receiver<()>)>>,
    launched: Mutex<Option<(Arc<AdmittedTracker>, OwnedHandle)>>,
}

impl Launcher for HeldLauncher {
    fn containment(&self) -> Containment {
        Containment::WindowsJobObject
    }

    fn launch(&self, _plan: &LaunchPlan) -> Result<LaunchedTracker, LaunchError> {
        panic!("the upper-body route is never launched directly");
    }

    fn prepare(&self, plan: &LaunchPlan) -> Result<PreparedTracker, LaunchError> {
        let (reached, go_on) = self.ends.lock().unwrap().take().expect("one launch");
        let prepared = prepare_contained(plan)?;
        *self.launched.lock().unwrap() = Some((
            prepared.tracker.clone(),
            prepared.gate.event.try_clone().unwrap(),
        ));
        Ok(PreparedTracker {
            tracker: LaunchedTracker {
                process: prepared.tracker,
                stdout: Box::new(prepared.stdout),
                stderr: Box::new(prepared.stderr),
            },
            gate: Box::new(HeldGate {
                gate: prepared.gate,
                hold: self.hold,
                reached,
                go_on,
            }),
        })
    }
}

/// The supervisor orders a shutdown against the final admission of a real
/// suspended tracker: it is signaled and resumed before the fence, or never.
#[test]
fn a_shutdown_is_ordered_before_or_after_the_final_admission() {
    for hold in [Hold::BeforeAdmission, Hold::InAdmission] {
        let (reached, held) = channel();
        let (go_on, released) = channel();
        let launcher = Arc::new(HeldLauncher {
            hold,
            ends: Mutex::new(Some((reached, released))),
            launched: Mutex::default(),
        });
        let runtime = NativeRuntime::new(
            launcher.clone(),
            EVERY_ROUTE,
            Box::new(|launch| Ok(tree_plan(launch.route()))),
            Arc::new(Instant::now),
            Timeouts::default(),
        );
        let start = {
            let runtime = runtime.clone();
            std::thread::spawn(move || runtime.start_route(NativeRoute::CameraUpperBody))
        };
        held.recv_timeout(WAIT).unwrap();
        let (tracker, event) = launcher.launched.lock().unwrap().take().unwrap();
        assert_eq!(is_signaled(&event), Some(false));
        assert!(is_alive(&tracker.contained.process));

        let shutdown = {
            let runtime = runtime.clone();
            std::thread::spawn(move || runtime.shutdown())
        };
        if hold == Hold::BeforeAdmission {
            wait_for(&runtime, "fence", |s| s.shutting_down);
        }
        go_on.send(()).unwrap();
        let started = start.join().unwrap();
        assert_eq!(shutdown.join().unwrap(), ShutdownOutcome::Released);

        let (admitted, phase) = match hold {
            Hold::BeforeAdmission => (false, Phase::Stopped),
            Hold::InAdmission => (true, Phase::Starting),
        };
        // The signal comes before the resume, so without it neither happened.
        assert_eq!(is_signaled(&event), Some(admitted));
        assert_eq!((started.phase, started.error), (phase, None));
        assert_eq!(runtime.shutdown(), ShutdownOutcome::Released);
        let ended = runtime.snapshot();
        assert_eq!(ended.phase, Phase::Stopped);
        assert!(!ended.cleanup_pending);
        // `tracker` still holds the Job open: the end is not its closing.
        assert_released(&tracker);
    }
}

// ---- the real Native Core ---------------------------------------------------
//
// `cargo test -- --ignored real_native_core` after building the targets
// `lvk-tracker-core`, `lvk-contained-admission-smoke` and
// `lvk-synthetic-helper` of `native/tracker-core`.

const ADMISSION_FIXTURE: &str = "lvk-contained-admission-smoke.exe";
const HELPER_FIXTURE: &str = "lvk-synthetic-helper.exe";

fn native_core() -> ResolvedTracker {
    resolve_from(Path::new(env!("CARGO_MANIFEST_DIR"))).expect("build native/tracker-core first")
}

/// The production gate of Native Core with test qualification evidence, and a
/// real helper in Native Core's own inner Job.
fn fixture_plan(stop_file: &Path) -> LaunchPlan {
    fixture_plan_with("both", stop_file)
}

fn fixture_plan_with(qualification: &str, stop_file: &Path) -> LaunchPlan {
    let tracker = native_core();
    let sibling = |name| {
        let path = tracker.executable.with_file_name(name);
        assert!(path.is_file(), "build the target of {name} first");
        path
    };
    LaunchPlan {
        executable: sibling(ADMISSION_FIXTURE),
        args: vec![
            "--tracker-role".into(),
            "--qualification".into(),
            qualification.into(),
            "--helper".into(),
            sibling(HELPER_FIXTURE).into(),
            "--stop-file".into(),
            stop_file.into(),
        ],
        cwd: tracker.repo_root,
    }
}

/// The file whose existence asks the fixture to stop. It is removed again,
/// whatever the outcome of the test.
struct StopFile(PathBuf);

impl StopFile {
    fn write(&self) {
        std::fs::write(&self.0, "").unwrap();
    }
}

impl Deref for StopFile {
    type Target = Path;

    fn deref(&self) -> &Path {
        &self.0
    }
}

impl Drop for StopFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

fn stop_file(name: &str) -> StopFile {
    let path = std::env::temp_dir().join(format!("lvk-admission-{}-{name}", std::process::id()));
    let _ = std::fs::remove_file(&path);
    StopFile(path)
}

/// One output stream of a fixture. A thread reads it, so that no wait for it
/// is longer than [`WAIT`].
struct Lines(Receiver<io::Result<String>>);

impl Lines {
    fn of(stream: impl Read + Send + 'static) -> Self {
        let (sender, lines) = channel();
        std::thread::spawn(move || {
            for line in BufReader::new(stream).lines() {
                if sender.send(line).is_err() {
                    break;
                }
            }
        });
        Self(lines)
    }

    /// The next lines up to the first that `is_last`, or up to the end of the
    /// stream.
    fn until(&self, is_last: impl Fn(&str) -> bool) -> Vec<String> {
        let deadline = Instant::now() + WAIT;
        let mut lines: Vec<String> = Vec::new();
        while !lines.last().is_some_and(|line| is_last(line)) {
            let left = deadline.saturating_duration_since(Instant::now());
            match self.0.recv_timeout(left) {
                Ok(line) => lines.push(line.unwrap()),
                Err(RecvTimeoutError::Disconnected) => break,
                Err(RecvTimeoutError::Timeout) => panic!("no further output after {lines:?}"),
            }
        }
        lines
    }

    fn rest(&self) -> Vec<String> {
        self.until(|_| false)
    }
}

#[link(name = "ntdll", kind = "raw-dylib")]
extern "system" {
    fn NtQueryObject(
        handle: HANDLE,
        class: i32,
        information: *mut c_void,
        size: u32,
        returned: *mut u32,
    ) -> i32;
}

/// The number of handles to the object in all processes.
fn handles_to_object(handle: &OwnedHandle) -> u32 {
    // `PUBLIC_OBJECT_BASIC_INFORMATION`, whose third member is `HandleCount`.
    let mut basic = [0u32; 14];
    // SAFETY: valid handle; pointer and size describe `basic`.
    let status = unsafe {
        NtQueryObject(
            raw(handle),
            0,
            basic.as_mut_ptr() as *mut c_void,
            size_of_val(&basic) as u32,
            null_mut(),
        )
    };
    assert!(status >= 0, "{status:#x}");
    basic[2]
}

const ADMITTED: &str = "[admission] gate verdict=admitted decision=contained";

/// A fixture that passed the gate of its launcher. If a test fails, dropping
/// the tracker closes its Job, which ends the whole tree.
struct FixtureSession {
    tracker: Arc<AdmittedTracker>,
    capability: OwnedHandle,
    stdout: Lines,
    stderr: Lines,
    /// What Native Core's gate decided.
    verdict: String,
}

impl FixtureSession {
    fn start(plan: &LaunchPlan) -> Self {
        let Prepared {
            tracker,
            stdout,
            stderr,
            gate,
        } = prepare(plan);
        let capability = gate.event.try_clone().unwrap();
        // Of the gate, of this test, and the one that the tracker inherited.
        assert!(handles_to_object(&capability) >= 3);
        assert_eq!(pass(gate, true), Ok(()));
        let (stdout, stderr) = (Lines::of(stdout), Lines::of(stderr));
        let verdict = stdout.until(|_| true).concat();
        Self {
            tracker,
            capability,
            stdout,
            stderr,
            verdict,
        }
    }

    /// Waits until the admitted tracker is ready, which it reports only after
    /// its helper runs. Returns exact handles of its tree.
    fn await_ready(&self) -> Vec<OwnedHandle> {
        assert_eq!(self.verdict, ADMITTED);
        let mut lines = self.stdout.until(|line| line == "[admission] ready");
        // Process ids for Native Core's own checker.
        lines.retain(|line| !line.starts_with("[admission-internal]"));
        assert_eq!(
            lines,
            [
                "[admission] helper started=yes verified=yes inner-active=1",
                // The capability was closed before anything could inherit it.
                // The probe's parent compares objects, not only handle values.
                "[admission] probe started=yes capability=absent",
                "[admission] console window=none processes=3",
                "[admission] ready",
            ]
        );
        // Whatever the probe reports: only this test still has a handle. A
        // process that another test started meanwhile may have inherited one
        // and ends soon.
        let deadline = Instant::now() + WAIT;
        while handles_to_object(&self.capability) != 1 {
            assert!(Instant::now() < deadline, "the capability is still open");
            std::thread::sleep(Duration::from_millis(10));
        }
        // The tracker, its helper in the nested inner Job, and the probe.
        let programs = [ADMISSION_FIXTURE, HELPER_FIXTURE].map(OsStr::new);
        let tree = witnesses_of(&self.tracker.contained.job, &programs);
        assert_eq!(tree.len(), 3);
        tree
    }

    /// The end of a tracker that was asked to stop. Nothing is terminated
    /// here: it has to report a confirmed release of its helper, exit with 0
    /// and leave no process behind, all by itself.
    fn assert_ends_gracefully(&self, tree: &[OwnedHandle]) {
        let code = self.tracker.wait_exit(WAIT).map(|exit| exit.code);
        assert_eq!(code, Some(Some(0)), "exit of a graceful stop");
        assert_released(&self.tracker);
        assert_all_ended(tree);
        assert_eq!(
            self.stdout.rest(),
            ["[admission] done stopped=yes disposition=confirmed-release"]
        );
        assert!(self.stderr.rest().is_empty());
    }
}

/// One launch through the gate, until its whole tree has ended.
fn admitted_launch(plan: &LaunchPlan) {
    let session = FixtureSession::start(plan);
    let tree = session.await_ready();
    session.tracker.terminate();
    assert_released(&session.tracker);
    assert_all_ended(&tree);
}

#[test]
#[ignore = "requires a local Native Core build"]
fn real_native_core_gate_admits_only_a_signaled_capability() {
    let never_written = stop_file("gate");
    let plan = fixture_plan(&never_written);

    // Every launch has to pass. The unrelated events move the handle value of
    // the capability, also over those that a probe's own events have.
    let mut unrelated = Vec::new();
    for _ in 0..32 {
        admitted_launch(&plan);
        unrelated.push(new_event());
    }

    // The same launch without the signal: Native Core refuses.
    let prepared = prepare(&plan);
    // SAFETY: valid thread handle. Bypasses the gate on purpose.
    assert_eq!(unsafe { ResumeThread(raw(&prepared.gate.thread)) }, 1);
    let (mut output, mut errors) = (String::new(), String::new());
    { prepared.stdout }.read_to_string(&mut output).unwrap();
    { prepared.stderr }.read_to_string(&mut errors).unwrap();
    assert_eq!(
        output.trim_end(),
        "[admission] gate verdict=unsignaled decision=none"
    );
    assert_eq!(errors.trim_end(), STARTUP_ABORT);
    assert_eq!(prepared.tracker.wait_exit(WAIT).unwrap().code, Some(1));
    assert_released(&prepared.tracker);
}

/// A complete admitted session, from the gate to an exit by itself. The
/// qualification is test evidence, so this runs on every Windows host and
/// says nothing about the eligibility of this one.
#[test]
#[ignore = "requires a local Native Core build"]
fn real_native_core_admitted_session_ends_gracefully() {
    let stop_file = stop_file("graceful");
    let session = FixtureSession::start(&fixture_plan(&stop_file));
    let tree = session.await_ready();
    stop_file.write();
    session.assert_ends_gracefully(&tree);
}

/// Negative control: an admission alone is not a successful session.
#[test]
#[ignore = "requires a local Native Core build"]
#[should_panic(expected = "helper started=no")]
fn real_native_core_session_without_its_helper_is_rejected() {
    let never_written = stop_file("no-helper");
    let mut plan = fixture_plan(&never_written);
    let helper = plan.args.iter().position(|arg| arg == "--helper").unwrap() + 1;
    plan.args[helper] = never_written.as_os_str().into();
    FixtureSession::start(&plan).await_ready();
}

/// Negative control: being ended after the start is not a graceful end.
#[test]
#[ignore = "requires a local Native Core build"]
#[should_panic(expected = "exit of a graceful stop")]
fn real_native_core_session_that_was_terminated_is_rejected() {
    let never_written = stop_file("terminated");
    let session = FixtureSession::start(&fixture_plan(&never_written));
    let tree = session.await_ready();
    session.tracker.terminate();
    session.assert_ends_gracefully(&tree);
}

/// Negative control: an exit with 0 is no release while the Job still holds a
/// process.
#[test]
#[ignore = "requires a local Native Core build"]
fn real_native_core_session_that_leaves_a_process_is_not_released() {
    let stop_file = stop_file("left-behind");
    let session = FixtureSession::start(&fixture_plan(&stop_file));
    session.await_ready();
    let (stranger, _pipes) = add_stranger(&session.tracker.contained.job);
    stop_file.write();
    assert_eq!(session.tracker.wait_exit(WAIT).unwrap().code, Some(0));
    assert!(!session.tracker.confirm_released());
    assert!(is_alive(&stranger));
    session.tracker.terminate();
    assert_released(&session.tracker);
    assert_all_ended(&[stranger]);
}

/// Native Core decides on the platform and its prerequisite first, and then
/// never looks at a capability, not even at a valid one.
#[test]
#[ignore = "requires a local Native Core build"]
fn real_native_core_gate_decides_eligibility_before_the_capability() {
    let stop_file = stop_file("eligibility");
    for qualification in ["unqualified", "prerequisite-unmet", "host-prerequisite"] {
        let session = FixtureSession::start(&fixture_plan_with(qualification, &stop_file));
        // The real prerequisite. A host that meets it, which the Windows
        // Server of CI does not, has to complete the session.
        if qualification == "host-prerequisite" && session.verdict == ADMITTED {
            let tree = session.await_ready();
            stop_file.write();
            session.assert_ends_gracefully(&tree);
            continue;
        }
        assert_eq!(
            session.verdict, "[admission] gate verdict=not-examined decision=none",
            "{qualification}"
        );
        let code = session.tracker.wait_exit(WAIT).unwrap().code;
        assert_eq!(code, Some(1), "{qualification}");
        assert_released(&session.tracker);
        let output = session.stdout.rest();
        assert!(output.is_empty(), "{qualification}: {output:?}");
        assert_eq!(session.stderr.rest(), [STARTUP_ABORT], "{qualification}");
    }
}

/// The supervisor with the same fixture. It emits no MotionFrame, so its
/// session never leaves `starting`, but stop, restart and shutdown must end
/// its whole tree.
#[test]
#[ignore = "requires a local Native Core build"]
fn real_native_core_admission_is_cleaned_up_by_the_supervisor() {
    let (never_written, launcher) = (
        stop_file("supervisor"),
        Arc::new(super::windows_tree_tests::WitnessLauncher::default()),
    );
    let plan = fixture_plan(&never_written);
    let runtime = NativeRuntime::new(
        launcher.clone(),
        EVERY_ROUTE,
        Box::new(move |_| Ok(plan.clone())),
        Arc::new(Instant::now),
        Timeouts::default(),
    );
    for session in 1..=2 {
        let started = runtime.start_route(NativeRoute::CameraUpperBody);
        assert_eq!(started.session_id, Some(session), "{started:?}");
        assert_eq!(started.phase, Phase::Starting);
        let programs = [ADMISSION_FIXTURE, HELPER_FIXTURE].map(OsStr::new);
        let deadline = Instant::now() + WAIT;
        let tree = loop {
            let tree = {
                let launched = launcher.launched.lock().unwrap();
                witnesses_of(&launched.last().unwrap().0, &programs)
            };
            if tree.len() == 3 {
                break tree;
            }
            assert!(Instant::now() < deadline, "{:?}", runtime.snapshot());
            std::thread::sleep(Duration::from_millis(20));
        };
        if session == 1 {
            let stopped = runtime.stop();
            assert_eq!(stopped.phase, Phase::Stopped);
            assert!(!stopped.cleanup_pending);
        } else {
            assert_eq!(runtime.shutdown(), ShutdownOutcome::Released);
        }
        assert_all_ended(&tree);
    }
}

/// The production Native Core. Without a valid admission it always refuses
/// the route's arguments, and with empty files in place of Python and the
/// models a start fails explicitly wherever it runs. Uses no camera.
#[test]
#[ignore = "requires a local Native Core build"]
fn real_native_core_production_refuses_the_upper_body_route() {
    let fixture = Fixture::new("real upper body");
    let tracker = native_core();
    let env = fixture.upper_body_env();
    let plan = LaunchPlan::for_route(
        RouteLaunch::with_defaults(NativeRoute::CameraUpperBody),
        &tracker,
        &env,
        &Fixture::verified,
    )
    .unwrap();

    let locator = format!("{ADMISSION_LOCATOR_PREFIX}0x4");
    for first in [None, Some(&locator)] {
        let direct = Command::new(&plan.executable)
            .args(first)
            .args(&plan.args)
            .current_dir(&plan.cwd)
            .output()
            .unwrap();
        assert_eq!(direct.status.code(), Some(1));
        assert!(direct.stdout.is_empty());
        let errors = String::from_utf8(direct.stderr).unwrap();
        assert_eq!(errors.trim_end(), STARTUP_ABORT);
    }

    let runtime = NativeRuntime::new(
        Arc::new(JobObjectLauncher),
        EVERY_ROUTE,
        Box::new(move |_| Ok(plan.clone())),
        Arc::new(Instant::now),
        Timeouts::default(),
    );
    let started = runtime.start_route(NativeRoute::CameraUpperBody);
    assert_eq!(started.session_id, Some(1), "{started:?}");
    let failed = wait_for(&runtime, "startup exit", |s| s.phase == Phase::Error);
    assert_eq!(failed.error, Some(RuntimeErrorCode::StartupExit));
    assert_eq!(failed.exit_code, Some(1));
    assert_eq!(failed.route, Some(NativeRoute::CameraUpperBody));
    assert_eq!(failed.frames_accepted, 0);
    assert!(!failed.cleanup_pending);
    assert_eq!(runtime.shutdown(), ShutdownOutcome::Released);
}
