//! Native Core integration: development-only native routes.
//!
//! Native Core (`lvk-tracker-core`, from the repository's own CMake build)
//! runs one of three closed routes under Rust process supervision, each only
//! after an explicit start:
//!
//! - dummy: synthetic camera, no helper;
//! - camera (experimental, Windows only): the local webcam through OpenCV
//!   and Native Core's existing MediaPipe Face Landmarker helper, face only;
//! - upper body (experimental, Windows only, explicit local opt-in): the same
//!   webcam through Native Core's multi-region pipeline with its existing
//!   Face and Pose helpers. Native Core runs it only for an owner that proves
//!   contained ownership (`windows_admission.rs`).
//!
//! Its stdout is framed with bounded rules, each line is validated as a
//! canonical MotionFrame with `source: "native"` and projected field by
//! field, and only the latest projected frame and bounded status cross the
//! IPC boundary through three narrowly scoped commands. Camera frames, raw
//! helper output, local paths and anything about the admission never do, and
//! no network endpoint is created.
//!
//! A route fixes the MotionFrame version of its sessions: v2 for the upper
//! body, whose observations `upper_body.rs` decides on, and v1 for the others.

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
mod windows_admission;
#[cfg(all(test, windows))]
mod windows_admission_tests;
#[cfg(windows)]
mod windows_job;
#[cfg(all(test, windows))]
mod windows_tree_tests;

#[cfg(test)]
pub use frame::parse_native_line;
pub use frame::{MotionFrameVersion, NativeMotionFrame};
pub use supervisor::{NativeRuntime, ShutdownOutcome};
