//! Development-only discovery of the repository-owned Native Core build.
//!
//! Mirrors the Electron conventions (`apps/desktop/src/main/nativePipeline.ts`:
//! `isLvkRepoRoot`, `findRepoRoot`, `getTrackerExecutableCandidates`): the
//! LVK monorepo root is the nearest ancestor whose `package.json` is named
//! `local-virtual-kit` and that owns `native/tracker-core`; the executable is
//! the first existing file among the CMake build locations below it. The walk
//! starts at the running LVK Studio executable. Nothing here reads input from
//! the renderer or the environment, and there is no fallback guess: no match
//! means "not found".

use std::path::{Path, PathBuf};

pub const EXECUTABLE_NAME: &str = if cfg!(windows) {
    "lvk-tracker-core.exe"
} else {
    "lvk-tracker-core"
};

/// CMake output folders below `native/tracker-core/build`, in Electron's
/// order: single-config generators first, then multi-config ones.
const CONFIG_DIRS: [&str; 5] = ["", "Debug", "Release", "RelWithDebInfo", "MinSizeRel"];

const MAX_ROOT_SEARCH_DEPTH: usize = 8;

/// A resolved development build of Native Core.
#[derive(Clone, PartialEq, Eq)]
pub struct ResolvedTracker {
    pub executable: PathBuf,
    pub repo_root: PathBuf,
}

/// Both fields are private local paths, so the `Debug` output has neither.
impl std::fmt::Debug for ResolvedTracker {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ResolvedTracker").finish_non_exhaustive()
    }
}

pub fn is_lvk_repo_root(path: &Path) -> bool {
    if !path.join("native").join("tracker-core").is_dir() {
        return false;
    }
    let Ok(text) = std::fs::read_to_string(path.join("package.json")) else {
        return false;
    };
    serde_json::from_str::<serde_json::Value>(&text)
        .ok()
        .and_then(|value| {
            value
                .get("name")?
                .as_str()
                .map(|n| n == "local-virtual-kit")
        })
        .unwrap_or(false)
}

/// The nearest LVK monorepo root at or above `start`, within a bounded walk.
pub fn find_repo_root(start: &Path) -> Option<PathBuf> {
    start
        .ancestors()
        .take(MAX_ROOT_SEARCH_DEPTH)
        .find(|candidate| is_lvk_repo_root(candidate))
        .map(Path::to_path_buf)
}

pub fn candidate_paths(repo_root: &Path) -> Vec<PathBuf> {
    let build = repo_root.join("native").join("tracker-core").join("build");
    CONFIG_DIRS
        .iter()
        .map(|dir| {
            if dir.is_empty() {
                build.join(EXECUTABLE_NAME)
            } else {
                build.join(dir).join(EXECUTABLE_NAME)
            }
        })
        .collect()
}

pub fn resolve_from(start: &Path) -> Option<ResolvedTracker> {
    let repo_root = find_repo_root(start)?;
    let executable = candidate_paths(&repo_root)
        .into_iter()
        .find(|path| path.is_file())?;
    Some(ResolvedTracker {
        executable,
        repo_root,
    })
}

/// Resolves Native Core relative to the running LVK Studio executable.
pub fn resolve_for_current_exe() -> Option<ResolvedTracker> {
    let exe = std::env::current_exe().ok()?;
    resolve_from(exe.parent()?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn fake_repo(name: &str) -> PathBuf {
        let root =
            std::env::temp_dir().join(format!("lvk-native-exe-test-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("native/tracker-core/build")).unwrap();
        fs::write(root.join("package.json"), r#"{"name":"local-virtual-kit"}"#).unwrap();
        let app = root.join("apps/desktop-tauri");
        fs::create_dir_all(app.join("src-tauri/target/release")).unwrap();
        fs::write(app.join("package.json"), r#"{"name":"@lvk/desktop-tauri"}"#).unwrap();
        root
    }

    fn studio_dir(root: &Path) -> PathBuf {
        root.join("apps/desktop-tauri/src-tauri/target/release")
    }

    fn put_executable(root: &Path, config: &str) -> PathBuf {
        let dir = root.join("native/tracker-core/build").join(config);
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(EXECUTABLE_NAME);
        fs::write(&path, b"").unwrap();
        path
    }

    #[test]
    fn walks_up_from_the_studio_build_to_the_monorepo_root() {
        let root = fake_repo("walk");
        let release = put_executable(&root, "Release");
        let resolved = resolve_from(&studio_dir(&root)).unwrap();
        assert_eq!(resolved.repo_root, root);
        assert_eq!(resolved.executable, release);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn candidates_follow_the_electron_order() {
        let root = fake_repo("order");
        let names: Vec<_> = candidate_paths(&root)
            .iter()
            .map(|p| p.strip_prefix(&root).unwrap().to_path_buf())
            .collect();
        let build = Path::new("native/tracker-core/build");
        assert_eq!(
            names,
            [
                build.join(EXECUTABLE_NAME),
                build.join("Debug").join(EXECUTABLE_NAME),
                build.join("Release").join(EXECUTABLE_NAME),
                build.join("RelWithDebInfo").join(EXECUTABLE_NAME),
                build.join("MinSizeRel").join(EXECUTABLE_NAME),
            ]
        );
        put_executable(&root, "Release");
        let debug = put_executable(&root, "Debug");
        assert_eq!(resolve_from(&root).unwrap().executable, debug);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn missing_builds_and_directories_are_not_found() {
        let root = fake_repo("missing");
        assert_eq!(resolve_from(&studio_dir(&root)), None);
        // A directory at a candidate path is not an executable.
        fs::create_dir_all(
            root.join("native/tracker-core/build/Release")
                .join(EXECUTABLE_NAME),
        )
        .unwrap();
        assert_eq!(resolve_from(&studio_dir(&root)), None);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn only_the_real_monorepo_root_qualifies() {
        let root = fake_repo("markers");
        put_executable(&root, "");
        // A nested workspace package is never mistaken for the root.
        assert!(!is_lvk_repo_root(&root.join("apps/desktop-tauri")));
        assert!(is_lvk_repo_root(&root));

        fs::write(root.join("package.json"), r#"{"name":"other"}"#).unwrap();
        assert_eq!(resolve_from(&studio_dir(&root)), None);
        fs::write(root.join("package.json"), "not json").unwrap();
        assert_eq!(resolve_from(&studio_dir(&root)), None);

        fs::write(root.join("package.json"), r#"{"name":"local-virtual-kit"}"#).unwrap();
        fs::remove_dir_all(root.join("native")).unwrap();
        assert_eq!(resolve_from(&studio_dir(&root)), None);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn the_walk_is_bounded() {
        let root = fake_repo("depth");
        put_executable(&root, "");
        let deep = root.join("a/b/c/d/e/f/g/h");
        fs::create_dir_all(&deep).unwrap();
        assert_eq!(resolve_from(&deep), None);
        assert!(resolve_from(&root.join("a/b/c/d/e/f/g")).is_some());
        let _ = fs::remove_dir_all(&root);
    }
}
