//! Windows launcher of the upper-body route: contained tracker admission.
//!
//! Native Core runs its multi-region pipeline only for an owner that proves
//! contained ownership. This is the owner's side of that contract
//! (`docs/TRACKING_SPEC.md` §20.9 and §20.10), the same as in the Electron
//! adapter and without depending on it:
//!
//! 1. P1: the owner's own Job situation must be readable and supported. It is
//!    observed again right before the creation (P2) and before the resume.
//! 2. The private outer Job of `windows_job.rs`, and an unnamed admission
//!    event: manual reset, unsignaled, the owner's handle non-inheritable.
//!    The tracker gets one inheritable duplicate with `SYNCHRONIZE` only.
//! 3. P3: suspended creation inside the Job. The inherited handles are the
//!    three stdio ends and that duplicate, whose value is the tracker's first
//!    argument.
//! 4. P4: exact ownership ([`verify_ownership`]).
//! 5. The supervisor commits the session and starts its observers.
//! 6. P5 ([`AdmissionGate`]): observers, P1 and P4 again; then, unless a
//!    shutdown has begun, the event is signaled and confirmed, and the
//!    tracker is resumed exactly once.
//!
//! Every refusal is final for the launch: the exact tracker and the Job are
//! terminated and stay owned until their end is confirmed. There is no retry,
//! no uncontained start, no later Job assignment and no breakaway request,
//! and no Job of the host is ever changed. Native Core's own gate still
//! decides after all of this and cannot be influenced from here.

use super::process::{
    ExitInfo, LaunchError, LaunchPlan, LaunchedTracker, PreparedTracker, ResumeGate, TrackerProcess,
};
use super::windows_job::{
    confirm_within, create_job, is_alive, is_empty, owned, raw, refused, CreationText, JobTracker,
    SuspendedCreation, SuspendedTracker, REFUSED_CLEANUP_WAIT, TERMINATED_EXIT_CODE,
};
use std::ffi::{c_void, OsStr, OsString};
use std::fs::File;
use std::io;
use std::mem::{size_of, zeroed};
use std::os::windows::io::OwnedHandle;
use std::ptr::{null, null_mut};
use std::sync::Arc;
use std::time::{Duration, Instant};
use windows_sys::Win32::Foundation::{
    DuplicateHandle, GetHandleInformation, HANDLE, HANDLE_FLAG_INHERIT, WAIT_OBJECT_0, WAIT_TIMEOUT,
};
use windows_sys::Win32::System::JobObjects::{
    IsProcessInJob, JobObjectBasicProcessIdList, JobObjectBasicUIRestrictions,
    JobObjectExtendedLimitInformation, QueryInformationJobObject, TerminateJobObject,
    JOBOBJECTINFOCLASS, JOBOBJECT_BASIC_UI_RESTRICTIONS, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows_sys::Win32::System::Threading::{
    CreateEventW, GetCurrentProcess, ResumeThread, SetEvent, TerminateProcess, WaitForSingleObject,
    SYNCHRONIZATION_SYNCHRONIZE,
};

/// The private argument that names the capability to Native Core
/// (`native/tracker-core/src/contained_tracker_admission.h`).
pub(super) const ADMISSION_LOCATOR_PREFIX: &str = "--lvk-contained-admission=";

/// A fixed refusal code. It never leaves the native runtime.
type Stage = &'static str;

const POLL: Duration = Duration::from_millis(10);

// ---- P1: the owner ----------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum OwnerProfile {
    JobFree,
    /// LVK Studio itself runs in a Job of its host, for example a terminal.
    Nested,
}

/// Reads one plain-data information class completely, or not at all. A null
/// `job` is the immediate Job of this process.
///
/// # Safety
/// `T` must be the plain-data structure of `class`, valid when all-zero.
unsafe fn query_job<T>(job: HANDLE, class: JOBOBJECTINFOCLASS) -> Option<T> {
    let size = size_of::<T>() as u32;
    let mut returned = 0u32;
    let mut value: T = zeroed();
    let ok = QueryInformationJobObject(
        job,
        class,
        &mut value as *mut T as *mut c_void,
        size,
        &mut returned,
    );
    (ok != 0 && returned == size).then_some(value)
}

fn limit_flags(job: HANDLE) -> Option<u32> {
    // SAFETY: the structure of this class.
    let limits: Option<JOBOBJECT_EXTENDED_LIMIT_INFORMATION> =
        unsafe { query_job(job, JobObjectExtendedLimitInformation) };
    limits.map(|limits| limits.BasicLimitInformation.LimitFlags)
}

fn ui_restrictions(job: HANDLE) -> Option<u32> {
    // SAFETY: the structure of this class.
    let restrictions: Option<JOBOBJECT_BASIC_UI_RESTRICTIONS> =
        unsafe { query_job(job, JobObjectBasicUIRestrictions) };
    restrictions.map(|restrictions| restrictions.UIRestrictionsClass)
}

/// Whether `process` is in `job` (null: in any Job). `None`: not readable.
fn membership(process: HANDLE, job: HANDLE) -> Option<bool> {
    let mut member = 0;
    // SAFETY: valid handles (or a null Job) and out pointer.
    let ok = unsafe { IsProcessInJob(process, job, &mut member) };
    (ok != 0).then_some(member != 0)
}

fn this_process() -> HANDLE {
    // SAFETY: a constant pseudo handle.
    unsafe { GetCurrentProcess() }
}

/// Observes this process' own Job situation; read-only.
///
/// The limits of a host Job must be readable, but none of them decides, also
/// not one that permits breakaway: containment rests only on LVK's own outer
/// Job. A Job with UI restrictions is not supported.
pub(super) fn observe_owner() -> Result<OwnerProfile, Stage> {
    match membership(this_process(), null_mut()) {
        Some(false) => Ok(OwnerProfile::JobFree),
        Some(true) => nested_profile(limit_flags(null_mut()), ui_restrictions(null_mut())),
        None => Err("owner-profile-unverified"),
    }
}

/// The decision about the immediate Job of the host. `None`: not readable.
pub(super) fn nested_profile(
    limit_flags: Option<u32>,
    ui_restrictions: Option<u32>,
) -> Result<OwnerProfile, Stage> {
    match (limit_flags, ui_restrictions) {
        (Some(_), Some(0)) => Ok(OwnerProfile::Nested),
        (Some(_), Some(_)) => Err("host-policy-unsupported"),
        _ => Err("owner-profile-unverified"),
    }
}

fn recheck_owner(admitted: OwnerProfile) -> Result<(), Stage> {
    if observe_owner()? == admitted {
        Ok(())
    } else {
        Err("owner-profile-unverified")
    }
}

// ---- P4: exact ownership ----------------------------------------------------

/// `None`: not readable.
fn is_inheritable(handle: &OwnedHandle) -> Option<bool> {
    let mut flags = 0u32;
    // SAFETY: valid handle and out pointer.
    let ok = unsafe { GetHandleInformation(raw(handle), &mut flags) };
    (ok != 0).then_some(flags & HANDLE_FLAG_INHERIT != 0)
}

/// The outer Job is private, has exactly its own limits, and does not contain
/// this process.
pub(super) fn verify_outer_job(job: &OwnedHandle) -> Result<(), Stage> {
    if is_inheritable(job) != Some(false) {
        return Err("job-handle-inheritable");
    }
    if limit_flags(raw(job)) != Some(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE)
        || ui_restrictions(raw(job)) != Some(0)
    {
        return Err("job-limits-failed");
    }
    if membership(this_process(), raw(job)) != Some(false) {
        return Err("owner-in-outer");
    }
    Ok(())
}

/// `JOBOBJECT_BASIC_PROCESS_ID_LIST` with room for more ids than expected. A
/// longer list fails the query and never passes.
#[repr(C)]
struct ProcessIdList {
    assigned: u32,
    listed: u32,
    ids: [usize; 8],
}

/// The live tracker is a member of the outer Job, and nothing else is.
fn verify_ownership(tracker: &AdmittedTracker) -> Result<(), Stage> {
    let JobTracker { job, process } = &tracker.contained;
    verify_outer_job(job)?;
    if !is_alive(process) {
        return Err("tracker-not-live");
    }
    match membership(raw(process), raw(job)) {
        Some(true) => {}
        Some(false) => return Err("not-member"),
        None => return Err("membership-query-failed"),
    }
    let mut list = ProcessIdList {
        assigned: 0,
        listed: 0,
        ids: [0; 8],
    };
    // SAFETY: pointer and size describe `list`. The returned length depends
    // on the number of ids, which is checked instead.
    let ok = unsafe {
        QueryInformationJobObject(
            raw(job),
            JobObjectBasicProcessIdList,
            &mut list as *mut _ as *mut c_void,
            size_of::<ProcessIdList>() as u32,
            null_mut(),
        )
    };
    if ok == 0 {
        return Err("membership-query-failed");
    }
    if (list.assigned, list.listed, list.ids[0]) != (1, 1, tracker.pid as usize) {
        return Err("membership-inexact");
    }
    Ok(())
}

// ---- the admission capability -----------------------------------------------

struct Admission {
    event: OwnedHandle,
    /// The tracker's handle; the owner's copy is closed after the creation.
    child_end: OwnedHandle,
    locator: OsString,
}

pub(super) fn is_signaled(event: &OwnedHandle) -> Option<bool> {
    // SAFETY: valid handle.
    match unsafe { WaitForSingleObject(raw(event), 0) } {
        WAIT_OBJECT_0 => Some(true),
        WAIT_TIMEOUT => Some(false),
        _ => None,
    }
}

fn create_admission() -> Option<Admission> {
    // SAFETY: default security (non-inheritable handle), manual reset,
    // unsignaled, unnamed.
    let event = unsafe { CreateEventW(null(), 1, 0, null()) };
    if event.is_null() {
        return None;
    }
    let event = owned(event);
    let mut child_end: HANDLE = null_mut();
    // SAFETY: valid handles of this process and out pointer; the new handle
    // is inheritable and grants exactly the named access.
    let duplicated = unsafe {
        DuplicateHandle(
            this_process(),
            raw(&event),
            this_process(),
            &mut child_end,
            SYNCHRONIZATION_SYNCHRONIZE,
            1,
            0,
        )
    };
    if duplicated == 0 {
        return None;
    }
    let child_end = owned(child_end);
    let locator = locator_for(&event, &child_end)?;
    Some(Admission {
        event,
        child_end,
        locator,
    })
}

/// Checks a new capability and names it for the tracker. Native Core accepts
/// only a handle value of at most 32 bits.
pub(super) fn locator_for(event: &OwnedHandle, child_end: &OwnedHandle) -> Option<OsString> {
    let private = is_inheritable(event) == Some(false) && is_signaled(event) == Some(false);
    let inherited = is_inheritable(child_end) == Some(true);
    let value = u32::try_from(raw(child_end) as usize).ok()?;
    (private && inherited).then(|| format!("{ADMISSION_LOCATOR_PREFIX}{value:#x}").into())
}

/// Native Core counts every argument with the prefix, wherever it stands.
fn is_locator(argument: &OsStr) -> bool {
    argument
        .as_encoded_bytes()
        .starts_with(ADMISSION_LOCATOR_PREFIX.as_bytes())
}

fn signal(event: &OwnedHandle) -> Result<(), Stage> {
    // SAFETY: valid event handle.
    if unsafe { SetEvent(raw(event)) } == 0 || is_signaled(event) != Some(true) {
        return Err("admission-signal-failed");
    }
    Ok(())
}

// ---- prepare ----------------------------------------------------------------

pub(super) struct Prepared {
    pub(super) tracker: Arc<AdmittedTracker>,
    pub(super) stdout: File,
    pub(super) stderr: File,
    pub(super) gate: AdmissionGate,
}

impl From<Prepared> for PreparedTracker {
    fn from(prepared: Prepared) -> Self {
        Self {
            tracker: LaunchedTracker {
                process: prepared.tracker,
                stdout: Box::new(prepared.stdout),
                stderr: Box::new(prepared.stderr),
            },
            gate: Box::new(prepared.gate),
        }
    }
}

/// Creates and verifies the suspended tracker of a plan (P1 to P4).
pub(super) fn prepare_contained(plan: &LaunchPlan) -> Result<Prepared, LaunchError> {
    if plan.args.iter().any(|argument| is_locator(argument)) {
        return Err(refused("invalid-plan"));
    }
    let profile = observe_owner().map_err(refused)?;
    let job = create_job()?;
    verify_outer_job(&job).map_err(refused)?;
    let Admission {
        event,
        child_end,
        locator,
    } = create_admission().ok_or_else(|| refused("admission-setup-failed"))?;

    let mut plan = plan.clone();
    plan.args.insert(0, locator);
    let text = CreationText::new(&plan)?;
    let creation = SuspendedCreation::new(&job, Some(&child_end))?;
    recheck_owner(profile).map_err(refused)?;
    let created = creation.create(text);
    // The tracker has its own handle now, or nobody has one.
    drop(child_end);
    let SuspendedTracker {
        process,
        thread,
        pid,
        stdout,
        stderr,
    } = match created {
        Ok(created) => created,
        Err(error) => return Err(creation_failed(job, error.kind())),
    };

    let tracker = Arc::new(AdmittedTracker {
        contained: JobTracker { job, process },
        pid,
    });
    if let Err(stage) = verify_ownership(&tracker) {
        return Err(refuse_created(tracker, stage));
    }
    Ok(Prepared {
        gate: AdmissionGate {
            tracker: tracker.clone(),
            thread,
            event,
            profile,
        },
        tracker,
        stdout,
        stderr,
    })
}

/// Ends a tracker that was created but may not be admitted.
fn refuse_created(tracker: Arc<AdmittedTracker>, stage: Stage) -> LaunchError {
    tracker.terminate();
    let confirmed = tracker.wait_exit(REFUSED_CLEANUP_WAIT).is_some()
        && confirm_within(&*tracker, REFUSED_CLEANUP_WAIT);
    LaunchError::Containment {
        stage,
        retained: (!confirmed).then_some(tracker as Arc<dyn TrackerProcess>),
    }
}

/// The creation returned no process. That alone does not prove that the Job
/// is empty: unless it is, the Job is ended and retained.
pub(super) fn creation_failed(job: OwnedHandle, error: io::ErrorKind) -> LaunchError {
    if is_empty(&job) {
        return LaunchError::Spawn(error);
    }
    let outer = OuterJob(job);
    outer.terminate();
    LaunchError::Containment {
        stage: "create-process-unconfirmed",
        retained: Some(Arc::new(outer)),
    }
}

// ---- P5: the final barrier --------------------------------------------------

/// Holds the suspended main thread and the owner's end of the capability.
pub(super) struct AdmissionGate {
    pub(super) tracker: Arc<AdmittedTracker>,
    pub(super) thread: OwnedHandle,
    pub(super) event: OwnedHandle,
    pub(super) profile: OwnerProfile,
}

impl AdmissionGate {
    fn recheck(&self, observers_active: &dyn Fn() -> bool) -> Result<(), Stage> {
        if !observers_active() {
            return Err("observer-failed");
        }
        recheck_owner(self.profile)?;
        verify_ownership(&self.tracker)
    }

    fn signal_and_resume(&self) -> Result<(), Stage> {
        signal(&self.event)?;
        // SAFETY: valid thread handle of the suspended tracker.
        match unsafe { ResumeThread(raw(&self.thread)) } {
            1 => Ok(()),
            // Not suspended before, or unknown: it may have run.
            0 | u32::MAX => Err("resume-failed"),
            // Still suspended.
            _ => Err("resume-count"),
        }
    }

    /// Whether or not the tracker ran, nothing of a refused launch may go on.
    /// This only requests the end; the session still has to confirm it.
    fn end_if_refused(&self, passed: Result<(), Stage>) -> Result<(), Stage> {
        if passed.is_err() {
            self.tracker.terminate();
        }
        passed
    }
}

impl ResumeGate for AdmissionGate {
    fn verify(&self, observers_active: &dyn Fn() -> bool) -> Result<(), Stage> {
        self.end_if_refused(self.recheck(observers_active))
    }

    /// Never waits: a set event is read back without a timeout, and a resume
    /// and a termination request return at once.
    fn admit(self: Box<Self>) -> Result<(), Stage> {
        self.end_if_refused(self.signal_and_resume())
    }
}

// ---- owners -----------------------------------------------------------------

/// The outer Job and the exact tracker of one admitted launch.
pub(super) struct AdmittedTracker {
    pub(super) contained: JobTracker,
    pub(super) pid: u32,
}

impl TrackerProcess for AdmittedTracker {
    /// Unlike the direct launcher this always ends the exact tracker too: a
    /// refusal may be about its membership in the Job.
    fn terminate(&self) {
        // SAFETY: valid handles; both calls are requests only.
        unsafe {
            TerminateProcess(raw(&self.contained.process), TERMINATED_EXIT_CODE);
            TerminateJobObject(raw(&self.contained.job), TERMINATED_EXIT_CODE);
        }
    }

    fn wait_exit(&self, timeout: Duration) -> Option<ExitInfo> {
        self.contained.wait_exit(timeout)
    }

    fn confirm_released(&self) -> bool {
        self.contained.confirm_released()
    }
}

/// The outer Job of a failed creation. There is no tracker to wait for, so
/// its end is the Job being empty; it has no exit code and is never reported
/// as a tracker's exit.
struct OuterJob(OwnedHandle);

impl TrackerProcess for OuterJob {
    fn terminate(&self) {
        // SAFETY: valid Job handle.
        unsafe { TerminateJobObject(raw(&self.0), TERMINATED_EXIT_CODE) };
    }

    fn wait_exit(&self, timeout: Duration) -> Option<ExitInfo> {
        let deadline = Instant::now() + timeout;
        while !self.confirm_released() {
            let left = deadline.checked_duration_since(Instant::now())?;
            std::thread::sleep(POLL.min(left));
        }
        Some(ExitInfo { code: None })
    }

    fn confirm_released(&self) -> bool {
        is_empty(&self.0)
    }
}
