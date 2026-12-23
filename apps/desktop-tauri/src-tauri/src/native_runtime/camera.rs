//! Local configuration of the two camera routes.
//!
//! Both routes need three local files that Native Core hands to its existing
//! MediaPipe helper launch: a Python interpreter and a model asset, named by
//! the two approved environment variables, and the repository-owned helper
//! script. The upper-body route adds a Pose model (a third variable), the
//! repository-owned Pose helper script, and the checksum library that Native
//! Core's build puts next to the tracker for both of its helpers. All of them
//! are read and checked here by the same rules, before anything is started,
//! and never come from the renderer.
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

use super::executable::ResolvedTracker;
use super::mediapipe_package::{PackageCheck, REDIRECTING_ENV};
use super::supervisor::RuntimeErrorCode;
use std::ffi::OsString;
use std::path::{Path, PathBuf};

/// The approved private variables (shared with the Electron route).
pub const PYTHON_ENV: &str = "LVK_MEDIAPIPE_SMOKE_PYTHON";
pub const MODEL_ENV: &str = "LVK_MEDIAPIPE_MODEL_ASSET_PATH";

pub const POSE_MODEL_ENV: &str = "LVK_MEDIAPIPE_POSE_MODEL_ASSET_PATH";

/// The explicit local opt-in of the upper-body route (shared with the
/// Electron route): exactly `1`, nothing else.
pub const UPPER_BODY_OPT_IN_ENV: &str = "LVK_DEV_UPPER_BODY_TRACKING";

/// Repository-owned helper scripts; their location is not configurable.
pub const HELPER_SCRIPT: [&str; 5] = [
    "native",
    "tracker-core",
    "helpers",
    "mediapipe_face_landmarker",
    "face_landmarker_helper_session.py",
];
pub const POSE_HELPER_SCRIPT: [&str; 5] = [
    "native",
    "tracker-core",
    "helpers",
    "mediapipe_face_landmarker",
    "pose_landmarker_helper_session.py",
];

/// Native Core hands its helpers this library from its own directory.
pub const CHECKSUM_LIBRARY: &str = "lvk-fnv1a32.dll";

/// Native Core's bound for each helper route path.
const MAX_PATH_BYTES: usize = 4096;

/// Checked local files of the camera route. Deliberately not `Debug`.
pub struct CameraFiles {
    pub python: PathBuf,
    pub helper_script: PathBuf,
    pub model: PathBuf,
}

/// Checked local files of the upper-body route. Deliberately not `Debug`.
pub struct UpperBodyFiles {
    pub face: CameraFiles,
    pub pose_helper_script: PathBuf,
    pub pose_model: PathBuf,
}

/// Reads an environment variable; injected so tests never change the real
/// process environment.
pub type EnvReader<'a> = &'a dyn Fn(&str) -> Option<OsString>;

/// Whether this process was started with the upper-body opt-in. It makes the
/// route selectable; it starts nothing and relaxes no check.
pub fn upper_body_opt_in(env: EnvReader<'_>) -> bool {
    env(UPPER_BODY_OPT_IN_ENV).is_some_and(|value| value == "1")
}

/// The files of the camera route plus the Pose files, from the tracker that
/// will be started.
pub fn resolve_upper_body_files(
    tracker: &ResolvedTracker,
    env: EnvReader<'_>,
    has_verified_mediapipe: PackageCheck<'_>,
) -> Result<UpperBodyFiles, RuntimeErrorCode> {
    let face = resolve_camera_files(&tracker.repo_root, env, has_verified_mediapipe)?;
    let pose_model = configured(env(POSE_MODEL_ENV))
        .ok_or(RuntimeErrorCode::PoseModelNotConfigured)?
        .ok_or(RuntimeErrorCode::PoseModelInvalid)?;
    let pose_helper_script = repository_file(&tracker.repo_root, &POSE_HELPER_SCRIPT)
        .ok_or(RuntimeErrorCode::PoseHelperUnavailable)?;
    tracker
        .executable
        .with_file_name(CHECKSUM_LIBRARY)
        .to_str()
        .and_then(local_file)
        .ok_or(RuntimeErrorCode::ChecksumLibraryUnavailable)?;
    Ok(UpperBodyFiles {
        face,
        pose_helper_script,
        pose_model,
    })
}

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
    let helper_script =
        repository_file(repo_root, &HELPER_SCRIPT).ok_or(RuntimeErrorCode::HelperUnavailable)?;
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

fn repository_file(repo_root: &Path, parts: &[&str]) -> Option<PathBuf> {
    parts
        .iter()
        .fold(repo_root.to_path_buf(), |path, part| path.join(part))
        .to_str()
        .and_then(local_file)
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
    use crate::native_runtime::executable::EXECUTABLE_NAME;
    use std::fs;

    pub struct Fixture {
        pub root: PathBuf,
        pub python: PathBuf,
        pub model: PathBuf,
        pub pose_model: PathBuf,
    }

    impl Fixture {
        /// A fake repository and local files below a directory whose name
        /// contains spaces.
        pub fn new(name: &str) -> Self {
            let base = std::env::temp_dir()
                .join(format!("lvk camera route {} {name}", std::process::id()));
            let _ = fs::remove_dir_all(&base);
            let root = base.join("repo root");
            for script in [HELPER_SCRIPT, POSE_HELPER_SCRIPT] {
                let script = in_repository(&root, &script);
                fs::create_dir_all(script.parent().unwrap()).unwrap();
                fs::write(&script, b"").unwrap();
            }
            let build = in_repository(&root, &["native", "tracker-core", "build"]);
            fs::create_dir_all(&build).unwrap();
            fs::write(build.join(CHECKSUM_LIBRARY), b"").unwrap();
            let local = base.join("private files");
            fs::create_dir_all(&local).unwrap();
            let python = local.join("python.exe");
            let model = local.join("face landmarker.task");
            let pose_model = local.join("pose landmarker.task");
            for file in [&python, &model, &pose_model] {
                fs::write(file, b"").unwrap();
            }
            Self {
                root,
                python,
                model,
                pose_model,
            }
        }

        pub fn helper_script(&self) -> PathBuf {
            in_repository(&self.root, &HELPER_SCRIPT)
        }

        pub fn pose_helper_script(&self) -> PathBuf {
            in_repository(&self.root, &POSE_HELPER_SCRIPT)
        }

        /// The tracker of the fake repository. The file itself is missing:
        /// resolving a route never needs it.
        pub fn tracker(&self) -> ResolvedTracker {
            let build = ["native", "tracker-core", "build", EXECUTABLE_NAME];
            ResolvedTracker {
                executable: in_repository(&self.root, &build),
                repo_root: self.root.clone(),
            }
        }

        pub fn checksum_library(&self) -> PathBuf {
            self.tracker().executable.with_file_name(CHECKSUM_LIBRARY)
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

        /// The three variables of the upper-body route.
        pub fn upper_body_env(&self) -> impl Fn(&str) -> Option<OsString> + Send + Sync + 'static {
            let (camera, pose_model) = (self.env(), self.pose_model.clone());
            move |name| match name {
                POSE_MODEL_ENV => Some(pose_model.clone().into_os_string()),
                name => camera(name),
            }
        }

        /// A package check for tests of everything else: the synthetic
        /// Python has no environment that could be checked.
        pub fn verified(_python: &Path) -> bool {
            true
        }
    }

    fn in_repository(root: &Path, parts: &[&str]) -> PathBuf {
        parts
            .iter()
            .fold(root.to_path_buf(), |path, part| path.join(part))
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

    /// Values that no variable may name a file with.
    fn unusable_values(fixture: &Fixture) -> Vec<OsString> {
        let directory = fixture.python.parent().unwrap().to_path_buf();
        let quoted = directory.join("a\" --frames \"1.exe");
        // Creatable on Unix only; refused by its form everywhere.
        let _ = fs::write(&quoted, b"");
        let mut newline = OsString::from(&fixture.python);
        newline.push("\n--frames");
        vec![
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
        ]
    }

    #[test]
    fn unusable_values_are_refused() {
        let fixture = Fixture::new("invalid");
        let python = Some(OsString::from(&fixture.python));
        for value in unusable_values(&fixture) {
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

    // ---- upper body --------------------------------------------------------

    fn upper_body_refusal(
        fixture: &Fixture,
        env: EnvReader<'_>,
        check: PackageCheck<'_>,
    ) -> RuntimeErrorCode {
        match resolve_upper_body_files(&fixture.tracker(), env, check) {
            Ok(_) => panic!("configuration was accepted"),
            Err(code) => code,
        }
    }

    #[test]
    fn the_opt_in_is_exactly_one() {
        let opted_in = |value: Option<&str>| {
            upper_body_opt_in(&|name| {
                assert_eq!(name, "LVK_DEV_UPPER_BODY_TRACKING");
                value.map(OsString::from)
            })
        };
        assert!(opted_in(Some("1")));
        for refused in ["", "0", "2", "11", " 1", "1 ", "true", "TRUE", "yes", "on"] {
            assert!(!opted_in(Some(refused)), "{refused:?}");
        }
        assert!(!opted_in(None));
    }

    #[test]
    fn upper_body_files_extend_the_camera_files() {
        let fixture = Fixture::new("pose accepted");
        let files = resolve_upper_body_files(
            &fixture.tracker(),
            &fixture.upper_body_env(),
            &Fixture::verified,
        )
        .unwrap_or_else(|code| panic!("{code:?}"));
        assert_eq!(files.face.python, fixture.python);
        assert_eq!(files.face.model, fixture.model);
        assert_eq!(files.face.helper_script, fixture.helper_script());
        assert_eq!(files.pose_model, fixture.pose_model);
        assert_eq!(files.pose_helper_script, fixture.pose_helper_script());
    }

    #[test]
    fn the_pose_model_follows_the_same_rules_as_the_face_model() {
        let fixture = Fixture::new("pose model");
        let refusal = |pose_model: Option<OsString>| {
            let camera = fixture.env();
            let env = move |name: &str| match name {
                POSE_MODEL_ENV => pose_model.clone(),
                name => camera(name),
            };
            upper_body_refusal(&fixture, &env, &Fixture::verified)
        };
        for blank in [None, Some(OsString::new()), Some(OsString::from(" \t "))] {
            assert_eq!(refusal(blank), RuntimeErrorCode::PoseModelNotConfigured);
        }
        for value in unusable_values(&fixture) {
            assert_eq!(
                refusal(Some(value.clone())),
                RuntimeErrorCode::PoseModelInvalid,
                "{value:?}"
            );
        }
    }

    #[test]
    fn repository_owned_pose_files_must_exist() {
        for (name, code) in [
            ("pose helper", RuntimeErrorCode::PoseHelperUnavailable),
            ("checksum", RuntimeErrorCode::ChecksumLibraryUnavailable),
        ] {
            let fixture = Fixture::new(name);
            let file = match code {
                RuntimeErrorCode::PoseHelperUnavailable => fixture.pose_helper_script(),
                _ => fixture.checksum_library(),
            };
            let refusal =
                || upper_body_refusal(&fixture, &fixture.upper_body_env(), &Fixture::verified);
            fs::remove_file(&file).unwrap();
            assert_eq!(refusal(), code);
            // A directory of that name is not the file.
            fs::create_dir(&file).unwrap();
            assert_eq!(refusal(), code);
        }
    }

    #[test]
    fn upper_body_keeps_every_camera_prerequisite() {
        let fixture = Fixture::new("pose camera rules");
        let configured = fixture.upper_body_env();
        let without = |missing: &'static str| {
            let configured = fixture.upper_body_env();
            move |name: &str| (name != missing).then(|| configured(name)).flatten()
        };
        assert_eq!(
            upper_body_refusal(&fixture, &without(PYTHON_ENV), &Fixture::verified),
            RuntimeErrorCode::PythonNotConfigured
        );
        assert_eq!(
            upper_body_refusal(&fixture, &without(MODEL_ENV), &Fixture::verified),
            RuntimeErrorCode::ModelNotConfigured
        );
        assert_eq!(
            upper_body_refusal(&fixture, &configured, &|_| false),
            RuntimeErrorCode::MediapipeUnverified
        );
        for redirecting in REDIRECTING_ENV {
            let env = |name: &str| {
                if name == redirecting {
                    Some(OsString::from("elsewhere"))
                } else {
                    configured(name)
                }
            };
            assert_eq!(
                upper_body_refusal(&fixture, &env, &Fixture::verified),
                RuntimeErrorCode::MediapipeUnverified,
                "{redirecting}"
            );
        }
        fs::remove_file(fixture.helper_script()).unwrap();
        assert_eq!(
            upper_body_refusal(&fixture, &configured, &Fixture::verified),
            RuntimeErrorCode::HelperUnavailable
        );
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
