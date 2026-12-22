//! The one MediaPipe build that the camera route accepts.
//!
//! LVK is local-only, but some published MediaPipe versions contain an
//! uploader for usage statistics. The version number alone does not show
//! which program code a Python environment would load, so a camera start
//! requires a virtual environment whose `mediapipe` package has exactly the
//! native files of the verified wheel: same set, sizes and SHA-256 digests.
//! None of them links a networking library; the Python packages around them
//! are pinned in `mediapipe/requirements-windows-py311.txt`.
//!
//! This is a safeguard against an unsupported or changed installation, not
//! a sandbox: it does not observe or block network traffic, does not check
//! the other packages, and does not defend against someone who deliberately
//! modifies the environment.

use std::path::Path;

/// A native library of the package, relative to `site-packages`.
struct NativeFile {
    path: &'static str,
    bytes: u64,
    sha256: &'static str,
}

struct VerifiedPackage {
    /// Start of the version of the Python that the pinned wheels are for.
    python: &'static str,
    /// Metadata directory; its name carries the version.
    dist_info: &'static str,
    native_files: &'static [NativeFile],
}

/// `mediapipe-0.10.33-py3-none-win_amd64.whl` from PyPI. The wheel itself
/// fits several Python versions, the other pinned packages only 3.11. To
/// change the version, repeat the evaluation described in the README of this
/// app and update the requirements file together with this constant.
const VERIFIED_MEDIAPIPE: VerifiedPackage = VerifiedPackage {
    python: "3.11.",
    dist_info: "mediapipe-0.10.33.dist-info",
    native_files: &[NativeFile {
        path: "mediapipe/tasks/c/libmediapipe.dll",
        bytes: 27_816_960,
        sha256: "e70b0e69dcdb60d7dc173b1f4d21eb46702ccdfdb8bad2c1faadbc67a8de7a8d",
    }],
};

/// Variables that make Python import from places other than its environment.
pub const REDIRECTING_ENV: [&str; 2] = ["PYTHONPATH", "PYTHONHOME"];

/// Decides from the path of a Python program whether its environment has
/// the verified MediaPipe. Injected so tests need no real installation.
pub type PackageCheck<'a> = &'a dyn Fn(&Path) -> bool;

/// Whether `python` belongs to an isolated Windows virtual environment that
/// contains the verified MediaPipe and no other one. Reads files only;
/// nothing is run. Anything missing or unreadable means "no".
pub fn has_verified_mediapipe(python: &Path) -> bool {
    contains_package(python, &VERIFIED_MEDIAPIPE, &sha256).unwrap_or(false)
}

type Digest<'a> = &'a dyn Fn(&[u8]) -> Option<[u8; 32]>;

fn contains_package(python: &Path, package: &VerifiedPackage, digest: Digest<'_>) -> Option<bool> {
    let scripts = python.parent()?;
    if !scripts.file_name()?.eq_ignore_ascii_case("Scripts") {
        return None;
    }
    let environment = scripts.parent()?;
    let config = std::fs::read_to_string(environment.join("pyvenv.cfg")).ok()?;
    if !excludes_system_packages(&config) || !is_for_python(&config, package.python) {
        return None;
    }

    let site_packages = environment.join("Lib").join("site-packages");
    let mut dist_info = false;
    for entry in std::fs::read_dir(&site_packages).ok()? {
        let name = entry.ok()?.file_name();
        let name = name.to_string_lossy().to_ascii_lowercase();
        if name == package.dist_info {
            dist_info = true;
        } else if name.starts_with("mediapipe") && name != "mediapipe" {
            return None; // Another version, or something that shadows it.
        }
    }
    if !dist_info {
        return None;
    }

    let mut found = Vec::new();
    collect_native_files(&site_packages.join("mediapipe"), "mediapipe", &mut found)?;
    if found.len() != package.native_files.len() {
        return None;
    }
    for file in package.native_files {
        if !found.iter().any(|path| path == file.path) {
            return None;
        }
        let path = site_packages.join(file.path);
        if std::fs::metadata(&path).ok()?.len() != file.bytes {
            return None;
        }
        let actual = digest(&std::fs::read(&path).ok()?)?;
        let actual: String = actual.iter().map(|byte| format!("{byte:02x}")).collect();
        if actual != file.sha256 {
            return None;
        }
    }
    Some(true)
}

/// Python's own rule for `pyvenv.cfg`: without this line, or with any value
/// but `false`, packages outside the environment can be imported too.
fn excludes_system_packages(config: &str) -> bool {
    let mut values = config_values(config, "include-system-site-packages");
    values
        .next()
        .is_some_and(|value| value.eq_ignore_ascii_case("false"))
        && values.next().is_none()
}

/// The Python version that the environment was created for. `venv` calls it
/// `version`, other tools `version_info`; every one present has to match.
fn is_for_python(config: &str, version: &str) -> bool {
    let mut values = config_values(config, "version")
        .chain(config_values(config, "version_info"))
        .peekable();
    values.peek().is_some() && values.all(|value| value.starts_with(version))
}

fn config_values<'a>(config: &'a str, name: &'a str) -> impl Iterator<Item = &'a str> {
    config.lines().filter_map(move |line| {
        let (key, value) = line.split_once('=')?;
        key.trim().eq_ignore_ascii_case(name).then(|| value.trim())
    })
}

/// Every program library below `directory`, with `/` separators. A link
/// anywhere is refused: its target could lie outside the environment.
fn collect_native_files(directory: &Path, prefix: &str, found: &mut Vec<String>) -> Option<()> {
    for entry in std::fs::read_dir(directory).ok()? {
        let entry = entry.ok()?;
        let kind = entry.file_type().ok()?;
        let name = entry.file_name();
        let path = format!("{prefix}/{}", name.to_str()?);
        if kind.is_symlink() {
            return None;
        }
        if kind.is_dir() {
            collect_native_files(&entry.path(), &path, found)?;
        } else if Path::new(&name).extension().is_some_and(|extension| {
            ["dll", "pyd", "exe"]
                .iter()
                .any(|native| extension.eq_ignore_ascii_case(native))
        }) {
            found.push(path);
        }
    }
    Some(())
}

/// SHA-256 from the operating system (CNG), so no crate is needed.
#[cfg(windows)]
fn sha256(data: &[u8]) -> Option<[u8; 32]> {
    use windows_sys::Win32::Security::Cryptography::{BCryptHash, BCRYPT_SHA256_ALG_HANDLE};
    let length = u32::try_from(data.len()).ok()?;
    let mut digest = [0u8; 32];
    // SAFETY: a documented pseudo-handle, no secret, and two buffers whose
    // pointers and lengths match.
    let status = unsafe {
        BCryptHash(
            BCRYPT_SHA256_ALG_HANDLE,
            std::ptr::null(),
            0,
            data.as_ptr(),
            length,
            digest.as_mut_ptr(),
            digest.len() as u32,
        )
    };
    (status == 0).then_some(digest)
}

/// The camera route exists on Windows only; elsewhere nothing is verified.
#[cfg(not(windows))]
fn sha256(_data: &[u8]) -> Option<[u8; 32]> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;

    const REQUIREMENTS: &str = include_str!("../../../mediapipe/requirements-windows-py311.txt");

    /// The test digest is the content itself, padded: `A` is 0x41.
    fn test_digest(data: &[u8]) -> Option<[u8; 32]> {
        let mut digest = [0u8; 32];
        digest.get_mut(..data.len())?.copy_from_slice(data);
        Some(digest)
    }

    const PACKAGE: VerifiedPackage = VerifiedPackage {
        python: "3.11.",
        dist_info: "mediapipe-1.2.3.dist-info",
        native_files: &[
            NativeFile {
                path: "mediapipe/python/bindings.pyd",
                bytes: 2,
                sha256: "4141000000000000000000000000000000000000000000000000000000000000",
            },
            NativeFile {
                path: "mediapipe/python/library.dll",
                bytes: 1,
                sha256: "4200000000000000000000000000000000000000000000000000000000000000",
            },
        ],
    };

    /// A synthetic virtual environment with the synthetic package.
    struct Environment(PathBuf);

    impl Environment {
        fn new(name: &str) -> Self {
            let root = std::env::temp_dir().join(format!("lvk venv {} {name}", std::process::id()));
            let _ = fs::remove_dir_all(&root);
            let environment = Self(root);
            environment.write(
                "pyvenv.cfg",
                "home = C:\\Python\ninclude-system-site-packages = false\nversion = 3.11.4\n",
            );
            environment.write("Scripts/python.exe", "");
            environment.write("Lib/site-packages/numpy/core.pyd", "other package");
            environment.write("Lib/site-packages/mediapipe-1.2.3.dist-info/METADATA", "");
            environment.write("Lib/site-packages/mediapipe/__init__.py", "");
            environment.write("Lib/site-packages/mediapipe/python/bindings.pyd", "AA");
            environment.write("Lib/site-packages/mediapipe/python/library.dll", "B");
            environment
        }

        fn write(&self, path: &str, content: &str) {
            let path = self.0.join(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, content).unwrap();
        }

        fn remove(&self, path: &str) {
            let path = self.0.join(path);
            if path.is_dir() {
                fs::remove_dir_all(path).unwrap();
            } else {
                fs::remove_file(path).unwrap();
            }
        }

        fn accepted(&self) -> bool {
            let python = self.0.join("Scripts").join("python.exe");
            contains_package(&python, &PACKAGE, &test_digest) == Some(true)
        }
    }

    impl Drop for Environment {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn exactly_the_verified_package_is_accepted() {
        let environment = Environment::new("verified");
        assert!(environment.accepted());
        // Bytecode that Python writes later is not a native file.
        environment.write(
            "Lib/site-packages/mediapipe/__pycache__/__init__.cpython-311.pyc",
            "",
        );
        assert!(environment.accepted());
    }

    #[test]
    fn any_other_package_state_is_refused() {
        type Change = fn(&Environment);
        const SITE: &str = "Lib/site-packages";
        let changes: [(&str, Change); 12] = [
            ("changed library of the same size", |e| {
                e.write("Lib/site-packages/mediapipe/python/library.dll", "C")
            }),
            ("changed size", |e| {
                e.write("Lib/site-packages/mediapipe/python/bindings.pyd", "AAA")
            }),
            ("missing library", |e| {
                e.remove("Lib/site-packages/mediapipe/python/library.dll")
            }),
            // Left over from another version.
            ("additional library", |e| {
                e.write("Lib/site-packages/mediapipe/tasks/other.dll", "D")
            }),
            ("additional library, other case", |e| {
                e.write("Lib/site-packages/mediapipe/EXTRA.PYD", "D")
            }),
            ("other version", |e| {
                e.remove("Lib/site-packages/mediapipe-1.2.3.dist-info");
                e.write("Lib/site-packages/mediapipe-1.2.4.dist-info/METADATA", "");
            }),
            ("second version", |e| {
                e.write("Lib/site-packages/mediapipe-1.2.4.dist-info/METADATA", "")
            }),
            ("no metadata", |e| {
                e.remove("Lib/site-packages/mediapipe-1.2.3.dist-info")
            }),
            ("not installed", |e| e.remove("Lib/site-packages/mediapipe")),
            ("no packages", |e| e.remove(SITE)),
            ("not a virtual environment", |e| e.remove("pyvenv.cfg")),
            ("other Python version", |e| {
                e.write(
                    "pyvenv.cfg",
                    "include-system-site-packages = false\nversion = 3.12.4\n",
                )
            }),
        ];
        for (index, (what, change)) in changes.into_iter().enumerate() {
            let environment = Environment::new(&format!("changed {index}"));
            change(&environment);
            assert!(!environment.accepted(), "{what}");
        }
    }

    #[test]
    fn the_environment_must_exclude_system_packages() {
        for accepted in [
            "include-system-site-packages = false",
            "home = x\r\nInclude-System-Site-Packages=False\r\nversion = 3\r\n",
        ] {
            assert!(excludes_system_packages(accepted), "{accepted}");
        }
        for refused in [
            "",
            "home = C:\\Python",
            "include-system-site-packages = true",
            "include-system-site-packages =",
            "include-system-site-packages = false\ninclude-system-site-packages = true",
        ] {
            assert!(!excludes_system_packages(refused), "{refused}");
        }
        let environment = Environment::new("system packages");
        environment.write(
            "pyvenv.cfg",
            "include-system-site-packages = true\nversion = 3.11.4\n",
        );
        assert!(!environment.accepted());
    }

    #[test]
    fn the_environment_must_be_for_the_pinned_python_version() {
        for accepted in [
            "version = 3.11.4",
            "Version=3.11.9\r\n",
            "version_info = 3.11.4.final.0\nversion = 3.11.4",
        ] {
            assert!(is_for_python(accepted, "3.11."), "{accepted}");
        }
        for refused in [
            "",
            "home = C:\\Python311",
            "version =",
            "version = 3.1",
            "version = 3.12.0",
            "version = 3.110.0",
            "version = 3.11.4\nversion_info = 3.12.0",
        ] {
            assert!(!is_for_python(refused, "3.11."), "{refused}");
        }
    }

    #[test]
    fn a_program_outside_an_environment_is_refused() {
        let environment = Environment::new("elsewhere");
        for python in ["python.exe", "bin/python.exe", "Scripts/tools/python.exe"] {
            environment.write(python, "");
            let python = environment.0.join(python);
            assert_ne!(
                contains_package(&python, &PACKAGE, &test_digest),
                Some(true)
            );
        }
        assert!(!has_verified_mediapipe(Path::new("python.exe")));
        assert!(!has_verified_mediapipe(Path::new("/")));
    }

    #[cfg(unix)]
    #[test]
    fn a_linked_package_directory_is_refused() {
        let environment = Environment::new("linked");
        let library = environment.0.join("Lib/site-packages/mediapipe/python");
        let moved = environment.0.join("elsewhere");
        fs::rename(&library, &moved).unwrap();
        std::os::unix::fs::symlink(&moved, &library).unwrap();
        assert!(!environment.accepted());
    }

    /// The synthetic files do not have the digests of the real package.
    #[test]
    fn a_synthetic_environment_is_not_the_verified_mediapipe() {
        let environment = Environment::new("synthetic");
        environment.remove("Lib/site-packages/mediapipe-1.2.3.dist-info");
        environment.remove("Lib/site-packages/mediapipe/python/bindings.pyd");
        environment.remove("Lib/site-packages/mediapipe/python/library.dll");
        environment.write("Lib/site-packages/mediapipe-0.10.33.dist-info/METADATA", "");
        for file in VERIFIED_MEDIAPIPE.native_files {
            environment.write(&format!("Lib/site-packages/{}", file.path), "");
            let path = environment.0.join("Lib/site-packages").join(file.path);
            // Same name and size, other content.
            fs::File::options()
                .write(true)
                .open(path)
                .unwrap()
                .set_len(file.bytes)
                .unwrap();
        }
        let python = environment.0.join("Scripts").join("python.exe");
        assert!(!has_verified_mediapipe(&python));
    }

    #[test]
    fn the_requirements_file_pins_the_verified_version() {
        let version = VERIFIED_MEDIAPIPE
            .dist_info
            .strip_prefix("mediapipe-")
            .and_then(|rest| rest.strip_suffix(".dist-info"))
            .unwrap();
        let pins: Vec<&str> = REQUIREMENTS
            .lines()
            .filter(|line| !line.starts_with(['#', ' ']) && !line.is_empty())
            .collect();
        assert!(pins.contains(&format!("mediapipe=={version} \\").as_str()));
        // Every package has an exact version and at least one digest.
        for pin in &pins {
            assert!(pin.contains("==") && pin.ends_with(" \\"), "{pin}");
        }
        assert_eq!(REQUIREMENTS.matches("--hash=sha256:").count(), pins.len());
    }

    #[cfg(windows)]
    #[test]
    fn the_system_digest_is_sha256() {
        let digest = sha256(b"abc").unwrap();
        let hex: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
        assert_eq!(
            hex,
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert!(sha256(b"").is_some());
    }
}
