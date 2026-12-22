//! Local configuration of the camera route.
//!
//! The route needs three local files that Native Core hands to its existing
//! MediaPipe helper launch: a Python interpreter and a model asset, named by
//! the two approved environment variables, and the repository-owned helper
//! script. They are read and checked here, before anything is started, and
//! never come from the renderer.
//!
//! Native Core receives its arguments in the ANSI code page and builds the
//! helper's command line by wrapping each path in quotes without escaping.
//! A path is therefore accepted only if it has a plain local absolute form,
//! contains no quote, and (Windows) survives the ANSI conversion unchanged;
//! best-fit conversion could otherwise turn another character into a quote.
//!
//! Last, the Python environment must contain the verified MediaPipe build
//! (`mediapipe_package.rs`), so that a version that LVK has not checked for
//! network code never starts.
//!
//! Failures are fixed codes: no path, variable value or operating system
//! message leaves this module. Passing these checks is no evidence that
//! Python, MediaPipe, the model or a camera works; Native Core reports that
//! by producing frames or by exiting.

use super::mediapipe_package::{PackageCheck, REDIRECTING_ENV};
use super::supervisor::RuntimeErrorCode;
use std::ffi::OsString;
use std::path::{Path, PathBuf};

/// The approved private variables (shared with the Electron route).
pub const PYTHON_ENV: &str = "LVK_MEDIAPIPE_SMOKE_PYTHON";
pub const MODEL_ENV: &str = "LVK_MEDIAPIPE_MODEL_ASSET_PATH";

/// Repository-owned helper script; its location is not configurable.
pub const HELPER_SCRIPT: [&str; 5] = [
    "native",
    "tracker-core",
    "helpers",
    "mediapipe_face_landmarker",
    "face_landmarker_helper_session.py",
];

/// Native Core's bound for each helper route path.
const MAX_PATH_BYTES: usize = 4096;

/// Checked local files of the camera route. Deliberately not `Debug`.
pub struct CameraFiles {
    pub python: PathBuf,
    pub helper_script: PathBuf,
    pub model: PathBuf,
}

/// Reads an environment variable; injected so tests never change the real
/// process environment.
pub type EnvReader<'a> = &'a dyn Fn(&str) -> Option<OsString>;

pub fn resolve_camera_files(
    repo_root: &Path,
    env: EnvReader<'_>,
    has_verified_mediapipe: PackageCheck<'_>,
) -> Result<CameraFiles, RuntimeErrorCode> {
    let python = configured(env(PYTHON_ENV))
        .ok_or(RuntimeErrorCode::PythonNotConfigured)?
        .filter(|path| is_python_program(path))
        .ok_or(RuntimeErrorCode::PythonInvalid)?;
    let model = configured(env(MODEL_ENV))
        .ok_or(RuntimeErrorCode::ModelNotConfigured)?
        .ok_or(RuntimeErrorCode::ModelInvalid)?;
    let helper_script = HELPER_SCRIPT
        .iter()
        .fold(repo_root.to_path_buf(), |path, part| path.join(part));
    let helper_script = helper_script
        .to_str()
        .and_then(local_file)
        .ok_or(RuntimeErrorCode::HelperUnavailable)?;
    // Python ignores these variables when they are empty.
    let redirected = REDIRECTING_ENV
        .iter()
        .any(|name| env(name).is_some_and(|value| !value.is_empty()));
    if redirected || !has_verified_mediapipe(&python) {
        return Err(RuntimeErrorCode::MediapipeUnverified);
    }
    Ok(CameraFiles {
        python,
        helper_script,
        model,
    })
}

/// `None`: not set (or blank). `Some(None)`: set, but not usable.
fn configured(value: Option<OsString>) -> Option<Option<PathBuf>> {
    let value = value?;
    let Some(text) = value.to_str() else {
        return Some(None);
    };
    // Surrounding whitespace is ignored, as in the Electron route.
    let text = text.trim();
    (!text.is_empty()).then(|| local_file(text))
}

/// The path if it names an existing local file that Native Core can be given
/// unchanged. The configured path itself is returned, not its resolved
/// target: a virtual environment is identified by the path of its Python.
fn local_file(text: &str) -> Option<PathBuf> {
    if text.len() > MAX_PATH_BYTES
        || text.chars().any(|c| c.is_control() || c == '"')
        || !is_local_absolute(text)
        || !survives_ansi_conversion(text)
    {
        return None;
    }
    let path = PathBuf::from(text);
    if !path.is_file() {
        return None;
    }
    // Follows links and mapped drives: the file itself must be local too.
    let resolved = std::fs::canonicalize(&path).ok()?;
    resolved
        .to_str()
        .is_some_and(is_resolved_local)
        .then_some(path)
}

/// Windows would run a `.bat` or `.cmd` "interpreter" through a command
/// shell, so only a program image is accepted there.
fn is_python_program(path: &Path) -> bool {
    !cfg!(windows)
        || path
            .extension()
            .is_some_and(|extension| extension.eq_ignore_ascii_case("exe"))
}

fn is_local_absolute(text: &str) -> bool {
    if cfg!(windows) {
        is_windows_drive_path(text)
    } else {
        is_unix_absolute_path(text)
    }
}

fn is_resolved_local(text: &str) -> bool {
    if cfg!(windows) {
        is_windows_resolved_drive_path(text)
    } else {
        is_unix_absolute_path(text)
    }
}

/// `X:\...` or `X:/...`: excludes UNC, device and namespace prefixes, and
/// root-relative and drive-relative forms. Characters that cannot occur in a
/// Windows file name are refused, a second colon (an alternate data stream)
/// included.
fn is_windows_drive_path(text: &str) -> bool {
    let bytes = text.as_bytes();
    bytes.len() > 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'\\' | b'/')
        && !text[3..].contains(['"', '<', '>', '|', '?', '*', ':'])
}

/// The canonical form of a file on a local volume, `\\?\X:\...`. A file on a
/// network share, also behind a mapped drive or a link, is `\\?\UNC\...`.
fn is_windows_resolved_drive_path(text: &str) -> bool {
    text.strip_prefix(r"\\?\")
        .is_some_and(is_windows_drive_path)
}

/// Exactly one leading slash, as Native Core requires.
fn is_unix_absolute_path(text: &str) -> bool {
    text.starts_with('/') && !text.starts_with("//")
}

#[cfg(not(windows))]
fn survives_ansi_conversion(_text: &str) -> bool {
    true
}

/// True when the text is representable in the active ANSI code page without
/// best-fit or default characters.
#[cfg(windows)]
fn survives_ansi_conversion(text: &str) -> bool {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::Globalization::{
        GetACP, WideCharToMultiByte, CP_ACP, CP_UTF8, WC_NO_BEST_FIT_CHARS,
    };
    // SAFETY: no arguments.
    if unsafe { GetACP() } == CP_UTF8 {
        return true; // A Rust string is always valid Unicode.
    }
    let wide: Vec<u16> = text.encode_utf16().collect();
    let Ok(length) = i32::try_from(wide.len()) else {
        return false;
    };
    let mut used_default = 0;
    // SAFETY: `wide` holds `length` units; a null output buffer of size zero
    // requests the converted size only.
    let size = unsafe {
        WideCharToMultiByte(
            CP_ACP,
            WC_NO_BEST_FIT_CHARS,
            wide.as_ptr(),
            length,
            null_mut(),
            0,
            null(),
            &mut used_default,
        )
    };
    size > 0 && used_default == 0
}

/// Synthetic camera-route files for tests: nothing in them can run.
#[cfg(test)]
pub mod test_files {
    use super::*;
    use std::fs;

    pub struct Fixture {
        pub root: PathBuf,
        pub python: PathBuf,
        pub model: PathBuf,
    }

    impl Fixture {
        /// A fake repository and local files below a directory whose name
        /// contains spaces.
        pub fn new(name: &str) -> Self {
            let base = std::env::temp_dir()
                .join(format!("lvk camera route {} {name}", std::process::id()));
            let _ = fs::remove_dir_all(&base);
            let root = base.join("repo root");
            let script = HELPER_SCRIPT
                .iter()
                .fold(root.clone(), |path, part| path.join(part));
            fs::create_dir_all(script.parent().unwrap()).unwrap();
            fs::write(&script, b"").unwrap();
            let local = base.join("private files");
            fs::create_dir_all(&local).unwrap();
            let python = local.join("python.exe");
            let model = local.join("face landmarker.task");
            fs::write(&python, b"").unwrap();
            fs::write(&model, b"").unwrap();
            Self {
                root,
                python,
                model,
            }
        }

        pub fn helper_script(&self) -> PathBuf {
            HELPER_SCRIPT
                .iter()
                .fold(self.root.clone(), |path, part| path.join(part))
        }

        /// The two variables pointing at the fixture files.
        pub fn env(&self) -> impl Fn(&str) -> Option<OsString> + Send + Sync + 'static {
            let (python, model) = (self.python.clone(), self.model.clone());
            move |name| match name {
                PYTHON_ENV => Some(python.clone().into_os_string()),
                MODEL_ENV => Some(model.clone().into_os_string()),
                name if REDIRECTING_ENV.contains(&name) => None,
                other => panic!("unexpected variable {other}"),
            }
        }

        /// A package check for tests of everything else: the synthetic
        /// Python has no environment that could be checked.
        pub fn verified(_python: &Path) -> bool {
            true
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            if let Some(base) = self.root.parent() {
                let _ = fs::remove_dir_all(base);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::test_files::Fixture;
    use super::*;
    use std::fs;

    fn resolve_with(
        fixture: &Fixture,
        python: Option<OsString>,
        model: Option<OsString>,
    ) -> Result<CameraFiles, RuntimeErrorCode> {
        let env = |name: &str| match name {
            PYTHON_ENV => python.clone(),
            MODEL_ENV => model.clone(),
            name if REDIRECTING_ENV.contains(&name) => None,
            other => panic!("unexpected variable {other}"),
        };
        resolve_camera_files(&fixture.root, &env, &Fixture::verified)
    }

    fn refusal(result: Result<CameraFiles, RuntimeErrorCode>) -> RuntimeErrorCode {
        match result {
            Ok(_) => panic!("configuration was accepted"),
            Err(code) => code,
        }
    }

    #[test]
    fn configured_files_are_used_unchanged() {
        let fixture = Fixture::new("accepted");
        let files = resolve_camera_files(&fixture.root, &fixture.env(), &Fixture::verified)
            .unwrap_or_else(|code| panic!("{code:?}"));
        assert_eq!(files.python, fixture.python);
        assert_eq!(files.model, fixture.model);
        assert_eq!(files.helper_script, fixture.helper_script());

        // Surrounding whitespace is not part of the path.
        let mut padded = OsString::from("  ");
        padded.push(&fixture.python);
        padded.push(" ");
        let files = resolve_with(&fixture, Some(padded), Some(fixture.model.clone().into()))
            .unwrap_or_else(|code| panic!("{code:?}"));
        assert_eq!(files.python, fixture.python);
    }

    #[test]
    fn missing_variables_are_not_configured() {
        let fixture = Fixture::new("unset");
        let python = Some(OsString::from(&fixture.python));
        for blank in [None, Some(OsString::new()), Some(OsString::from(" \t "))] {
            assert_eq!(
                refusal(resolve_with(&fixture, blank.clone(), None)),
                RuntimeErrorCode::PythonNotConfigured
            );
            assert_eq!(
                refusal(resolve_with(&fixture, python.clone(), blank)),
                RuntimeErrorCode::ModelNotConfigured
            );
        }
    }

    #[test]
    fn unusable_values_are_refused() {
        let fixture = Fixture::new("invalid");
        let python = Some(OsString::from(&fixture.python));
        let directory = fixture.python.parent().unwrap().to_path_buf();
        let quoted = directory.join("a\" --frames \"1.exe");
        // Creatable on Unix only; refused by its form everywhere.
        let _ = fs::write(&quoted, b"");
        let mut newline = OsString::from(&fixture.python);
        newline.push("\n--frames");
        let values: Vec<OsString> = vec![
            directory.join("missing.exe").into(),
            directory.clone().into(),
            quoted.into(),
            newline,
            "python.exe".into(),
            "./python.exe".into(),
            "--print-runtime-capabilities".into(),
            "https://example.invalid/python.exe".into(),
            r"\\server\share\python.exe".into(),
            "//server/share/python.exe".into(),
            r"\\?\UNC\server\share\python.exe".into(),
            r"\\.\pipe\python.exe".into(),
            format!("{}/{}", directory.display(), "x".repeat(MAX_PATH_BYTES)).into(),
        ];
        for value in values {
            assert_eq!(
                refusal(resolve_with(&fixture, Some(value.clone()), None)),
                RuntimeErrorCode::PythonInvalid,
                "{value:?}"
            );
            assert_eq!(
                refusal(resolve_with(&fixture, python.clone(), Some(value.clone()))),
                RuntimeErrorCode::ModelInvalid,
                "{value:?}"
            );
        }
    }

    #[test]
    fn the_helper_script_must_exist_in_the_repository() {
        let fixture = Fixture::new("helper");
        fs::remove_file(fixture.helper_script()).unwrap();
        assert_eq!(
            refusal(resolve_camera_files(
                &fixture.root,
                &fixture.env(),
                &Fixture::verified
            )),
            RuntimeErrorCode::HelperUnavailable
        );
        // A directory of that name is not a script.
        fs::create_dir(fixture.helper_script()).unwrap();
        assert_eq!(
            refusal(resolve_camera_files(
                &fixture.root,
                &fixture.env(),
                &Fixture::verified
            )),
            RuntimeErrorCode::HelperUnavailable
        );
    }

    #[test]
    fn an_unverified_mediapipe_is_refused() {
        let fixture = Fixture::new("unverified");
        let check = |python: &Path| {
            assert_eq!(python, fixture.python);
            false
        };
        assert_eq!(
            refusal(resolve_camera_files(&fixture.root, &fixture.env(), &check)),
            RuntimeErrorCode::MediapipeUnverified
        );
    }

    #[test]
    fn variables_that_redirect_python_imports_are_refused() {
        let fixture = Fixture::new("redirected");
        for redirecting in REDIRECTING_ENV {
            let resolve = |value: &str| {
                let configured = fixture.env();
                let env = |name: &str| {
                    if name == redirecting {
                        Some(OsString::from(value))
                    } else {
                        configured(name)
                    }
                };
                resolve_camera_files(&fixture.root, &env, &Fixture::verified)
            };
            assert_eq!(
                refusal(resolve("elsewhere")),
                RuntimeErrorCode::MediapipeUnverified,
                "{redirecting}"
            );
            assert!(resolve("").is_ok(), "{redirecting}");
        }
    }

    #[test]
    fn windows_path_forms() {
        for accepted in [
            r"C:\Users\A B\venv\Scripts\python.exe",
            "d:/models/face_landmarker.task",
            r"C:\モデル\face.task",
        ] {
            assert!(is_windows_drive_path(accepted), "{accepted}");
        }
        for refused in [
            "",
            r"C:\",
            "C:",
            r"C:python.exe",
            r"\python.exe",
            "/usr/bin/python3",
            r"\\server\share\python.exe",
            r"//server/share/python.exe",
            r"\\?\C:\python.exe",
            r"\\.\C:\python.exe",
            r"\??\C:\python.exe",
            r"C:\model.task:stream",
            "C:\\a\" --frames \"1",
            r"C:\mod*l.task",
            "é:\\python.exe",
        ] {
            assert!(!is_windows_drive_path(refused), "{refused}");
        }
        assert!(is_windows_resolved_drive_path(r"\\?\C:\venv\python.exe"));
        // A mapped network drive or a link to a share resolves to UNC.
        for refused in [
            r"\\?\UNC\server\share\python.exe",
            r"\\server\share\python.exe",
            r"\\?\Volume{0}\python.exe",
            r"C:\venv\python.exe",
        ] {
            assert!(!is_windows_resolved_drive_path(refused), "{refused}");
        }
    }

    #[cfg(windows)]
    #[test]
    fn a_windows_interpreter_must_be_a_program_image() {
        let fixture = Fixture::new("batch");
        for name in ["python.bat", "python.cmd", "python"] {
            let script = fixture.python.with_file_name(name);
            fs::write(&script, b"").unwrap();
            assert_eq!(
                refusal(resolve_with(&fixture, Some(script.into()), None)),
                RuntimeErrorCode::PythonInvalid,
                "{name}"
            );
        }
    }

    #[cfg(windows)]
    #[test]
    fn paths_that_the_ansi_conversion_would_change_are_refused() {
        use windows_sys::Win32::Globalization::{GetACP, CP_UTF8};
        assert!(survives_ansi_conversion(r"C:\Program Files\python.exe"));
        // SAFETY: no arguments.
        if unsafe { GetACP() } != CP_UTF8 {
            // No ANSI code page contains both of these characters.
            assert!(!survives_ansi_conversion(
                "C:\\\u{0E01}\u{05D0}\\python.exe"
            ));
        }
    }
}
