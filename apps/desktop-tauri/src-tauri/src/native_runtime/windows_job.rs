//! Windows launcher: the tracker runs inside a Rust-owned Job Object.
//!
//! Admission follows the ownership rules of the Electron adapter
//! (`apps/desktop/native/windows-job-owner`), reduced to the two Face-only
//! routes, without depending on Electron or its Node-API addon:
//!
//! 1. One unnamed Job with a non-inheritable handle; its limits are set and
//!    read back as exactly `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`.
//! 2. The tracker is created with `CreateProcessW` (no shell, no PATH
//!    search), `CREATE_SUSPENDED | CREATE_NO_WINDOW`, the creation-time
//!    `JOB_LIST {job}`, and a `HANDLE_LIST` of exactly its three stdio pipe
//!    ends. The environment is inherited unchanged.
//! 3. Before it runs: the tracker must be alive and `IsProcessInJob(tracker,
//!    job)` must hold. Only then is its main thread resumed once, and the
//!    previous suspend count must be one.
//!
//! Any refusal after creation terminates the exact tracker (which never ran)
//! and the Job; there is never a retry with weaker containment, no breakaway
//! and no pid-based termination. Stop terminates the Job. A launch is
//! released only when the exact tracker handle has exited and a successful
//! accounting query reports zero active processes in the Job. Closing the Job
//! handle (owner exit, or dropping an unreleased session) is the kernel's
//! kill-on-close backstop, never a confirmation.
//!
//! The upper-body route shares the Job, the pipes and the suspended creation
//! below, but step 3 is replaced: `windows_admission.rs` verifies more and
//! resumes the tracker only after its session owns and observes it.
//!
//! The camera route needs no other mechanism. Native Core starts its Python
//! helper as an ordinary child: without a Job of its own and without asking
//! for breakaway, which this Job does not permit. The helper and everything
//! it starts are therefore members of this Job before they run, also when
//! Python's virtual environment launcher adds a nested Job that lets its
//! children break away (from that Job only). `windows_tree_tests.rs` proves
//! this with synthetic processes.

use super::process::{
    Containment, ExitInfo, LaunchError, LaunchPlan, LaunchedTracker, Launcher, PreparedTracker,
    TrackerProcess,
};
use super::windows_admission;
use std::ffi::{c_void, OsStr};
use std::fs::File;
use std::io;
use std::marker::PhantomData;
use std::mem::{size_of, size_of_val, zeroed};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};
use std::ptr::{null, null_mut};
use std::sync::Arc;
use std::time::{Duration, Instant};
use windows_sys::Win32::Foundation::{
    SetHandleInformation, HANDLE, HANDLE_FLAG_INHERIT, WAIT_OBJECT_0, WAIT_TIMEOUT,
};
use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;
use windows_sys::Win32::System::JobObjects::{
    CreateJobObjectW, IsProcessInJob, JobObjectBasicAccountingInformation,
    JobObjectExtendedLimitInformation, QueryInformationJobObject, SetInformationJobObject,
    TerminateJobObject, JOBOBJECT_BASIC_ACCOUNTING_INFORMATION,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows_sys::Win32::System::Pipes::CreatePipe;
use windows_sys::Win32::System::Threading::{
    CreateProcessW, DeleteProcThreadAttributeList, GetExitCodeProcess,
    InitializeProcThreadAttributeList, ResumeThread, TerminateProcess, UpdateProcThreadAttribute,
    WaitForSingleObject, CREATE_NO_WINDOW, CREATE_SUSPENDED, EXTENDED_STARTUPINFO_PRESENT,
    LPPROC_THREAD_ATTRIBUTE_LIST, PROCESS_INFORMATION, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
    PROC_THREAD_ATTRIBUTE_JOB_LIST, STARTF_USESTDHANDLES, STARTUPINFOEXW, STARTUPINFOW,
};

/// Exit code used for every termination this launcher requests.
pub(super) const TERMINATED_EXIT_CODE: u32 = 1;
/// Bound for confirming the end of a refused, never-resumed tracker.
pub(super) const REFUSED_CLEANUP_WAIT: Duration = Duration::from_secs(2);
/// Longest single wait; `INFINITE` (u32::MAX) is never passed.
const MAX_WAIT_MS: u32 = 60_000;

pub struct JobObjectLauncher;

impl Launcher for JobObjectLauncher {
    fn containment(&self) -> Containment {
        Containment::WindowsJobObject
    }

    fn launch(&self, plan: &LaunchPlan) -> Result<LaunchedTracker, LaunchError> {
        launch_contained(plan)
    }

    fn prepare(&self, plan: &LaunchPlan) -> Result<PreparedTracker, LaunchError> {
        windows_admission::prepare_contained(plan).map(Into::into)
    }
}

pub(super) fn owned(handle: HANDLE) -> OwnedHandle {
    // SAFETY: only called with a valid handle that nothing else owns.
    unsafe { OwnedHandle::from_raw_handle(handle as RawHandle) }
}

pub(super) fn raw(handle: &OwnedHandle) -> HANDLE {
    handle.as_raw_handle() as HANDLE
}

fn wide_nul(value: &OsStr) -> Option<Vec<u16>> {
    let mut wide: Vec<u16> = value.encode_wide().collect();
    if wide.contains(&0) {
        return None;
    }
    wide.push(0);
    Some(wide)
}

/// Appends one argument with the MSVC CRT quoting rules (as `std` does).
fn append_quoted_arg(command_line: &mut Vec<u16>, arg: &OsStr) -> Option<()> {
    let wide: Vec<u16> = arg.encode_wide().collect();
    if wide.contains(&0) {
        return None;
    }
    let (quote, backslash, space, tab) = (b'"' as u16, b'\\' as u16, b' ' as u16, b'\t' as u16);
    let needs_quotes = wide.is_empty() || wide.iter().any(|&c| c == space || c == tab);
    if needs_quotes {
        command_line.push(quote);
    }
    let mut backslashes = 0usize;
    for &unit in &wide {
        if unit == backslash {
            backslashes += 1;
        } else {
            if unit == quote {
                // Escape the preceding backslashes and the quote itself.
                command_line.extend(std::iter::repeat_n(backslash, backslashes + 1));
            }
            backslashes = 0;
        }
        command_line.push(unit);
    }
    if needs_quotes {
        command_line.extend(std::iter::repeat_n(backslash, backslashes));
        command_line.push(quote);
    }
    Some(())
}

fn command_line(plan: &LaunchPlan) -> Option<Vec<u16>> {
    let mut line = Vec::new();
    // argv[0] is always quoted; a Windows path cannot contain a quote.
    let executable: Vec<u16> = plan.executable.as_os_str().encode_wide().collect();
    if executable.contains(&0) || executable.contains(&(b'"' as u16)) {
        return None;
    }
    line.push(b'"' as u16);
    line.extend(executable);
    line.push(b'"' as u16);
    for arg in &plan.args {
        line.push(b' ' as u16);
        append_quoted_arg(&mut line, arg)?;
    }
    line.push(0);
    Some(line)
}

/// One anonymous pipe; both ends start non-inheritable.
fn pipe() -> io::Result<(OwnedHandle, OwnedHandle)> {
    let mut read: HANDLE = null_mut();
    let mut write: HANDLE = null_mut();
    let attributes = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: null_mut(),
        bInheritHandle: 0,
    };
    // SAFETY: valid out pointers and attributes.
    if unsafe { CreatePipe(&mut read, &mut write, &attributes, 0) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok((owned(read), owned(write)))
}

fn make_inheritable(handle: &OwnedHandle) -> io::Result<()> {
    // SAFETY: valid handle owned by the caller.
    if unsafe { SetHandleInformation(raw(handle), HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

pub(super) fn refused(stage: &'static str) -> LaunchError {
    LaunchError::Containment {
        stage,
        retained: None,
    }
}

pub(super) fn create_job() -> Result<OwnedHandle, LaunchError> {
    // SAFETY: default security (non-inheritable handle), unnamed.
    let job = unsafe { CreateJobObjectW(null(), null()) };
    if job.is_null() {
        return Err(refused("job-create"));
    }
    let job = owned(job);
    let size = size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32;
    // SAFETY: plain-data structure; all-zero is a valid value.
    let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { zeroed() };
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    // SAFETY: pointer and size describe `limits`.
    let set = unsafe {
        SetInformationJobObject(
            raw(&job),
            JobObjectExtendedLimitInformation,
            &limits as *const _ as *const c_void,
            size,
        )
    };
    if set == 0 {
        return Err(refused("job-limits"));
    }
    // SAFETY: as above.
    let mut readback: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { zeroed() };
    let mut returned = 0u32;
    // SAFETY: pointer and size describe `readback`.
    let queried = unsafe {
        QueryInformationJobObject(
            raw(&job),
            JobObjectExtendedLimitInformation,
            &mut readback as *mut _ as *mut c_void,
            size,
            &mut returned,
        )
    };
    if queried == 0
        || returned != size
        || readback.BasicLimitInformation.LimitFlags != JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    {
        return Err(refused("job-limits-readback"));
    }
    Ok(job)
}

/// Owns an initialized attribute list for exactly two attributes.
struct AttributeList {
    storage: Vec<u64>,
}

impl AttributeList {
    fn new() -> Result<Self, LaunchError> {
        let mut size = 0usize;
        // SAFETY: size query with a null list; failure is expected here.
        unsafe { InitializeProcThreadAttributeList(null_mut(), 2, 0, &mut size) };
        if size == 0 {
            return Err(refused("attribute-list"));
        }
        let mut storage = vec![0u64; size.div_ceil(size_of::<u64>())];
        // SAFETY: storage is at least `size` bytes and 8-byte aligned.
        let ok = unsafe {
            InitializeProcThreadAttributeList(
                storage.as_mut_ptr() as LPPROC_THREAD_ATTRIBUTE_LIST,
                2,
                0,
                &mut size,
            )
        };
        if ok == 0 {
            return Err(refused("attribute-list"));
        }
        Ok(Self { storage })
    }

    fn as_ptr(&mut self) -> LPPROC_THREAD_ATTRIBUTE_LIST {
        self.storage.as_mut_ptr() as LPPROC_THREAD_ATTRIBUTE_LIST
    }

    /// `value` must stay alive and unmoved until `CreateProcessW` returns.
    fn set(&mut self, attribute: u32, value: &[HANDLE]) -> Result<(), LaunchError> {
        // SAFETY: the list is initialized; value points to `value.len()` handles.
        let ok = unsafe {
            UpdateProcThreadAttribute(
                self.as_ptr(),
                0,
                attribute as usize,
                value.as_ptr() as *const c_void,
                size_of_val(value),
                null_mut(),
                null(),
            )
        };
        if ok == 0 {
            return Err(refused("attribute-list"));
        }
        Ok(())
    }
}

impl Drop for AttributeList {
    fn drop(&mut self) {
        // SAFETY: initialized in `new`.
        unsafe { DeleteProcThreadAttributeList(self.as_ptr()) };
    }
}

pub(super) fn is_alive(process: &OwnedHandle) -> bool {
    // SAFETY: valid process handle.
    unsafe { WaitForSingleObject(raw(process), 0) == WAIT_TIMEOUT }
}

pub(super) fn is_in_job(process: &OwnedHandle, job: &OwnedHandle) -> bool {
    let mut member = 0;
    // SAFETY: valid handles and out pointer.
    let ok = unsafe { IsProcessInJob(raw(process), raw(job), &mut member) };
    ok != 0 && member != 0
}

fn launch_contained(plan: &LaunchPlan) -> Result<LaunchedTracker, LaunchError> {
    let (tracker, stdout, stderr) = spawn_contained(plan)?;
    Ok(LaunchedTracker {
        process: Arc::new(tracker),
        stdout: Box::new(stdout),
        stderr: Box::new(stderr),
    })
}

/// What `CreateProcessW` is given for a plan, NUL-terminated.
pub(super) struct CreationText {
    application: Vec<u16>,
    command_line: Vec<u16>,
    cwd: Vec<u16>,
}

impl CreationText {
    pub(super) fn new(plan: &LaunchPlan) -> Result<Self, LaunchError> {
        let text = || {
            Some(Self {
                application: wide_nul(plan.executable.as_os_str())?,
                command_line: command_line(plan)?,
                cwd: wide_nul(plan.cwd.as_os_str())?,
            })
        };
        text().ok_or(LaunchError::Spawn(io::ErrorKind::InvalidInput))
    }
}

/// Everything `CreateProcessW` needs to create a tracker suspended in `job`:
/// its stdio pipes and the attribute list. Nothing exists yet.
pub(super) struct SuspendedCreation<'a> {
    attributes: AttributeList,
    /// The explicit allowlist of inherited handles, which the attribute list
    /// points to: the three child ends below, then the capability if any.
    inherited: Vec<HANDLE>,
    /// Pointed to by the attribute list as well.
    _jobs: Box<[HANDLE; 1]>,
    child_ends: [OwnedHandle; 3],
    /// Never written: the tracker's stdin ends as soon as this is dropped.
    stdin_write: OwnedHandle,
    stdout_read: OwnedHandle,
    stderr_read: OwnedHandle,
    /// The raw values above stay valid only while these are open.
    _borrowed: PhantomData<&'a OwnedHandle>,
}

/// A created tracker that has not run.
pub(super) struct SuspendedTracker {
    pub(super) process: OwnedHandle,
    pub(super) thread: OwnedHandle,
    pub(super) pid: u32,
    pub(super) stdout: File,
    pub(super) stderr: File,
}

impl<'a> SuspendedCreation<'a> {
    pub(super) fn new(
        job: &'a OwnedHandle,
        capability: Option<&'a OwnedHandle>,
    ) -> Result<Self, LaunchError> {
        let spawn_error = |error: io::Error| LaunchError::Spawn(error.kind());
        let (stdin_read, stdin_write) = pipe().map_err(spawn_error)?;
        let (stdout_read, stdout_write) = pipe().map_err(spawn_error)?;
        let (stderr_read, stderr_write) = pipe().map_err(spawn_error)?;
        let child_ends = [stdin_read, stdout_write, stderr_write];
        for child_end in &child_ends {
            make_inheritable(child_end).map_err(spawn_error)?;
        }

        let inherited: Vec<_> = child_ends.iter().chain(capability).map(raw).collect();
        let jobs = Box::new([raw(job)]);
        let mut attributes = AttributeList::new()?;
        attributes.set(PROC_THREAD_ATTRIBUTE_HANDLE_LIST, &inherited)?;
        attributes.set(PROC_THREAD_ATTRIBUTE_JOB_LIST, &*jobs)?;
        Ok(Self {
            attributes,
            inherited,
            _jobs: jobs,
            child_ends,
            stdin_write,
            stdout_read,
            stderr_read,
            _borrowed: PhantomData,
        })
    }

    /// An error means that no process was returned.
    pub(super) fn create(mut self, mut text: CreationText) -> io::Result<SuspendedTracker> {
        // SAFETY: plain-data structures; all-zero is a valid value.
        let mut startup: STARTUPINFOEXW = unsafe { zeroed() };
        startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
        startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        startup.StartupInfo.hStdInput = self.inherited[0];
        startup.StartupInfo.hStdOutput = self.inherited[1];
        startup.StartupInfo.hStdError = self.inherited[2];
        startup.lpAttributeList = self.attributes.as_ptr();
        // SAFETY: as above.
        let mut info: PROCESS_INFORMATION = unsafe { zeroed() };

        // SAFETY: every pointer is valid for the duration of the call; `self`
        // owns the attribute list and the arrays that it points to, and
        // borrows the handles in them.
        let created = unsafe {
            CreateProcessW(
                text.application.as_ptr(),
                text.command_line.as_mut_ptr(),
                null(),
                null(),
                1,
                CREATE_SUSPENDED | CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT,
                null(),
                text.cwd.as_ptr(),
                &startup.StartupInfo as *const STARTUPINFOW,
                &mut info,
            )
        };
        if created == 0 {
            return Err(io::Error::last_os_error());
        }
        let process = owned(info.hProcess);
        let thread = owned(info.hThread);
        // The child owns its ends now; the parent keeps only its own.
        drop((self.child_ends, self.stdin_write));
        Ok(SuspendedTracker {
            process,
            thread,
            pid: info.dwProcessId,
            stdout: File::from(self.stdout_read),
            stderr: File::from(self.stderr_read),
        })
    }
}

/// Creates, verifies and resumes the contained tracker. Returns the owner
/// and the parent's stdout and stderr read ends.
pub(super) fn spawn_contained(plan: &LaunchPlan) -> Result<(JobTracker, File, File), LaunchError> {
    let text = CreationText::new(plan)?;
    let job = create_job()?;
    let SuspendedTracker {
        process,
        thread,
        stdout,
        stderr,
        ..
    } = SuspendedCreation::new(&job, None)?
        .create(text)
        // No process exists, so nothing uncontained can be running.
        .map_err(|error| LaunchError::Spawn(error.kind()))?;

    let tracker = JobTracker { job, process };

    // Ownership is proven before the tracker executes.
    let stage = if !is_alive(&tracker.process) {
        Some("tracker-not-alive")
    } else if !is_in_job(&tracker.process, &tracker.job) {
        Some("job-membership")
    } else {
        // SAFETY: valid thread handle of the suspended tracker.
        match unsafe { ResumeThread(raw(&thread)) } {
            1 => None,
            u32::MAX => Some("resume-failed"),
            _ => Some("resume-count"),
        }
    };
    drop(thread);
    if let Some(stage) = stage {
        tracker.terminate();
        let confirmed = tracker.wait_exit(REFUSED_CLEANUP_WAIT).is_some()
            && confirm_within(&tracker, REFUSED_CLEANUP_WAIT);
        return Err(LaunchError::Containment {
            stage,
            retained: (!confirmed).then(|| Arc::new(tracker) as Arc<dyn TrackerProcess>),
        });
    }

    Ok((tracker, stdout, stderr))
}

pub(super) fn confirm_within(process: &dyn TrackerProcess, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        if process.confirm_released() {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// The Job and the exact tracker process handle of one launch.
pub(super) struct JobTracker {
    pub(super) job: OwnedHandle,
    pub(super) process: OwnedHandle,
}

impl TrackerProcess for JobTracker {
    fn terminate(&self) {
        // SAFETY: valid handles. Terminating the Job ends every member; the
        // exact handle is the fallback if the Job request fails.
        unsafe {
            if TerminateJobObject(raw(&self.job), TERMINATED_EXIT_CODE) == 0 {
                TerminateProcess(raw(&self.process), TERMINATED_EXIT_CODE);
            }
        }
    }

    fn wait_exit(&self, timeout: Duration) -> Option<ExitInfo> {
        let ms = u32::try_from(timeout.as_millis())
            .unwrap_or(MAX_WAIT_MS)
            .min(MAX_WAIT_MS);
        // SAFETY: valid process handle.
        if unsafe { WaitForSingleObject(raw(&self.process), ms) } != WAIT_OBJECT_0 {
            return None;
        }
        let mut code = 0u32;
        // SAFETY: valid handle and out pointer.
        let ok = unsafe { GetExitCodeProcess(raw(&self.process), &mut code) };
        Some(ExitInfo {
            code: (ok != 0).then_some(i64::from(code)),
        })
    }

    fn confirm_released(&self) -> bool {
        !is_alive(&self.process) && is_empty(&self.job)
    }
}

/// True only when a successful accounting query reports no active process.
pub(super) fn is_empty(job: &OwnedHandle) -> bool {
    // SAFETY: plain-data structure; all-zero is a valid value.
    let mut accounting: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = unsafe { zeroed() };
    let size = size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32;
    let mut returned = 0u32;
    // SAFETY: pointer and size describe `accounting`.
    let ok = unsafe {
        QueryInformationJobObject(
            raw(job),
            JobObjectBasicAccountingInformation,
            &mut accounting as *mut _ as *mut c_void,
            size,
            &mut returned,
        )
    };
    ok != 0 && returned == size && accounting.ActiveProcesses == 0
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsString;
    use std::io::Read;
    use std::path::PathBuf;

    fn cmd(args: &[&str]) -> LaunchPlan {
        let system_root = std::env::var_os("SystemRoot").expect("SystemRoot");
        LaunchPlan {
            executable: PathBuf::from(system_root).join("System32").join("cmd.exe"),
            args: args.iter().map(OsString::from).collect(),
            cwd: std::env::temp_dir(),
        }
    }

    fn launch(args: &[&str]) -> LaunchedTracker {
        match launch_contained(&cmd(args)) {
            Ok(launched) => launched,
            Err(error) => panic!("launch refused: {error:?}"),
        }
    }

    const BUSY_LOOP: [&str; 9] = ["/d", "/c", "for", "/L", "%i", "in", "(0,0,1)", "do", "@rem"];

    #[test]
    fn quotes_arguments_like_the_crt() {
        let quoted = |arg: &str| {
            let mut line = Vec::new();
            append_quoted_arg(&mut line, OsStr::new(arg)).unwrap();
            String::from_utf16(&line).unwrap()
        };
        assert_eq!(quoted("--realtime"), "--realtime");
        assert_eq!(quoted(""), "\"\"");
        assert_eq!(quoted("a b"), "\"a b\"");
        assert_eq!(quoted("a\"b"), "a\\\"b");
        assert_eq!(quoted("dir\\ x\\"), "\"dir\\ x\\\\\"");
        assert!(append_quoted_arg(&mut Vec::new(), OsStr::new("a\0b")).is_none());
    }

    #[test]
    fn output_and_exit_code_of_a_contained_process() {
        let mut launched = launch(&["/d", "/c", "echo", "lvk"]);
        let mut out = String::new();
        launched.stdout.read_to_string(&mut out).unwrap();
        assert_eq!(out, "lvk\r\n");
        let exit = launched.process.wait_exit(Duration::from_secs(10)).unwrap();
        assert_eq!(exit.code, Some(0));
        assert!(confirm_within(&*launched.process, Duration::from_secs(5)));

        let launched = launch(&["/d", "/c", "exit", "7"]);
        let exit = launched.process.wait_exit(Duration::from_secs(10)).unwrap();
        assert_eq!(exit.code, Some(7));
    }

    #[test]
    fn the_tracker_runs_inside_the_job_and_terminate_is_confirmed() {
        let tracker = match launch_contained(&cmd(&BUSY_LOOP)) {
            Ok(launched) => launched,
            Err(error) => panic!("launch refused: {error:?}"),
        };
        let process = tracker.process;
        assert_eq!(process.wait_exit(Duration::from_millis(200)), None);
        assert!(!process.confirm_released());
        process.terminate();
        let exit = process.wait_exit(Duration::from_secs(10)).unwrap();
        assert_eq!(exit.code, Some(i64::from(TERMINATED_EXIT_CODE)));
        assert!(confirm_within(&*process, Duration::from_secs(5)));
    }

    #[test]
    fn closing_the_job_kills_the_tracker() {
        let (tracker, _stdout, _stderr) =
            spawn_contained(&cmd(&BUSY_LOOP)).unwrap_or_else(|e| panic!("{e:?}"));
        assert!(is_in_job(&tracker.process, &tracker.job));
        // Keep a duplicate of the exact process handle, drop the owner
        // (closing the Job without terminating it), and observe the exit.
        let witness = tracker.process.try_clone().unwrap();
        assert!(is_alive(&witness));
        drop(tracker);
        // SAFETY: valid duplicated process handle.
        let waited = unsafe { WaitForSingleObject(raw(&witness), 10_000) };
        assert_eq!(waited, WAIT_OBJECT_0, "kill on job close");
    }

    #[test]
    fn a_missing_executable_is_a_spawn_error_and_nothing_runs() {
        let plan = LaunchPlan {
            executable: std::env::temp_dir().join("lvk-definitely-missing-tracker.exe"),
            args: Vec::new(),
            cwd: std::env::temp_dir(),
        };
        assert!(matches!(
            launch_contained(&plan),
            Err(LaunchError::Spawn(io::ErrorKind::NotFound))
        ));
    }
}
