//! Native Core integration: development-only native routes.
//!
//! Native Core (`lvk-tracker-core`, from the repository's own CMake build)
//! runs one of two closed routes under Rust process supervision, each only
//! after an explicit start:
//!
//! - dummy: synthetic camera, no helper;
//! - camera (experimental, Windows only): the local webcam through OpenCV
//!   and Native Core's existing MediaPipe Face Landmarker helper, face only.
//!
//! Its stdout is framed with bounded rules, each line is validated as a
//! canonical MotionFrame v1 with `source: "native"` and projected field by
//! field, and only the latest projected frame and bounded status cross the
//! IPC boundary through three narrowly scoped commands. Camera frames, raw
//! helper output and local paths never do, and no network endpoint is
//! created.
//!
//! The consumer also accepts MotionFrame v2 and decides which upper-body
//! observation may be shown (`upper_body.rs`), but no route emits v2: only
//! the tests of this module inject such a producer.

mod camera;
#[cfg(not(windows))]
mod child;
pub mod commands;
mod executable;
mod frame;
mod framer;
mod mediapipe_package;
mod process;
mod route;
mod supervisor;
mod upper_body;
#[cfg(windows)]
mod windows_job;
#[cfg(all(test, windows))]
mod windows_tree_tests;

pub use supervisor::{NativeRuntime, ShutdownOutcome};
