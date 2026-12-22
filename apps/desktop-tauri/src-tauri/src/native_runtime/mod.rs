//! Native Core integration: the development-only native dummy pipeline.
//!
//! Native Core (`lvk-tracker-core`, from the repository's own CMake build)
//! runs the fixed dummy route under Rust process supervision. Its stdout is
//! framed with bounded rules, each line is validated as a canonical
//! MotionFrame v1 with `source: "native"` and projected field by field, and
//! only the latest projected frame and bounded status cross the IPC boundary
//! through three narrowly scoped commands. No camera is opened, no tracking
//! helper is launched, and no network endpoint is created.

#[cfg(not(windows))]
mod child;
pub mod commands;
mod executable;
mod frame;
mod framer;
mod process;
mod supervisor;
#[cfg(windows)]
mod windows_job;

pub use supervisor::{NativeRuntime, ShutdownOutcome};
