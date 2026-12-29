//! Hands the address of a destination to the system, which opens it in the
//! default browser. There is no shell and no command line: the address, a
//! constant, is the only thing passed on.

use super::PreviewDestination;

/// The system did not take the request. Why is not kept.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LaunchRefused;

/// `ShellExecuteExW` with the `open` verb, the documented way to open a URL
/// in the default browser.
#[cfg(windows)]
pub fn launch(destination: PreviewDestination) -> Result<(), LaunchRefused> {
    use std::mem::size_of;
    use std::ptr::null;
    use windows_sys::Win32::System::Com::{
        CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE,
    };
    use windows_sys::Win32::UI::Shell::{
        ShellExecuteExW, SEE_MASK_FLAG_NO_UI, SEE_MASK_NOASYNC, SHELLEXECUTEINFOW,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    let url: Vec<u16> = destination.url().encode_utf16().chain([0]).collect();
    let mut request = SHELLEXECUTEINFOW {
        cbSize: size_of::<SHELLEXECUTEINFOW>() as u32,
        // NOASYNC: this thread has no message loop, so the request must be
        // complete on return. NO_UI: a failure is reported by the page, not
        // by a message box of the system.
        fMask: SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI,
        lpVerb: windows_sys::w!("open"),
        lpFile: url.as_ptr(),
        nShow: SW_SHOWNORMAL,
        ..Default::default()
    };
    // The shell may need COM to reach the browser. If this thread already has
    // it in another mode, the call fails, changes nothing, and must not be
    // undone.
    // SAFETY: no reserved pointer; undone below, on this thread, if it worked.
    let com = unsafe {
        CoInitializeEx(
            null(),
            (COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) as u32,
        )
    };
    // SAFETY: `request` has its size set, every field not named above is null
    // or zero, and both strings are NUL-terminated and outlive the call.
    let taken = unsafe { ShellExecuteExW(&mut request) } != 0;
    if com >= 0 {
        // SAFETY: pairs the successful initialization above.
        unsafe { CoUninitialize() };
    }
    if taken {
        Ok(())
    } else {
        Err(LaunchRefused)
    }
}

/// The desktop's own opener, by its fixed path. Linux is a development
/// platform of this app.
#[cfg(target_os = "linux")]
pub fn launch(destination: PreviewDestination) -> Result<(), LaunchRefused> {
    use std::os::unix::process::CommandExt;
    use std::process::{Command, Stdio};

    let opener = Command::new("/usr/bin/xdg-open")
        .arg(destination.url())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        // A Ctrl+C that ends `tauri dev` must not end the browser.
        .process_group(0)
        .spawn()
        .map_err(|_| LaunchRefused)?;
    taken_by(opener, std::time::Duration::from_secs(2))
}

/// The opener normally ends at once with its verdict. If it still runs after
/// `limit`, it has become the browser and ends together with it.
#[cfg(target_os = "linux")]
fn taken_by(
    mut opener: std::process::Child,
    limit: std::time::Duration,
) -> Result<(), LaunchRefused> {
    use std::thread;
    use std::time::{Duration, Instant};

    let started = Instant::now();
    while started.elapsed() < limit {
        match opener.try_wait() {
            Ok(Some(status)) if status.success() => return Ok(()),
            Ok(Some(_)) | Err(_) => return Err(LaunchRefused),
            Ok(None) => thread::sleep(Duration::from_millis(20)),
        }
    }
    // Only so that its exit is collected; it is never ended from here.
    thread::spawn(move || opener.wait());
    Ok(())
}

/// LVK Studio is not offered for other systems.
#[cfg(not(any(windows, target_os = "linux")))]
pub fn launch(_destination: PreviewDestination) -> Result<(), LaunchRefused> {
    Err(LaunchRefused)
}

/// With harmless programs instead of an opener; no browser is started.
#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;
    use std::process::Command;
    use std::time::{Duration, Instant};

    #[test]
    fn the_verdict_of_the_opener_counts() {
        let verdict = |program: &str| {
            taken_by(
                Command::new(program).spawn().unwrap(),
                Duration::from_secs(30),
            )
        };
        assert_eq!(verdict("true"), Ok(()));
        assert_eq!(verdict("false"), Err(LaunchRefused));
    }

    #[test]
    fn an_opener_that_became_the_browser_is_not_waited_for() {
        let started = Instant::now();
        let running = Command::new("sleep").arg("15").spawn().unwrap();
        assert_eq!(taken_by(running, Duration::from_millis(50)), Ok(()));
        assert!(started.elapsed() < Duration::from_secs(10));
    }
}
