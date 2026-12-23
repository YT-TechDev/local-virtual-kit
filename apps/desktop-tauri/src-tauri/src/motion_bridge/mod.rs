//! Localhost MotionFrame WebSocket bridge: the transport of the OBS output.
//!
//! Sends the validated MotionFrames of one producer session to browser
//! sources on this machine, at exactly `ws://127.0.0.1:45731/motion`. It is
//! the Rust counterpart of the Electron in-process bridge and keeps the
//! transport contract of `docs/MOTION_PROTOCOL.md` §10.11 to §10.13.
//!
//! The native runtime owns the application's only [`MotionBridge`]. Creating
//! it opens nothing: only [`MotionBridge::start`] binds the port, and the
//! runtime calls it only for a start that the user made with the OBS output.
//!
//! - `handshake`: the request parser, the Host and Origin policy, and the
//!   fixed responses. Pure.
//! - `publication`: what one producer session may publish (one version,
//!   increasing timestamps, bounded canonical payload) and what a new client
//!   is sent first. Pure.
//! - `connections`: the bounded connection records of one generation, over
//!   any non-blocking stream.
//! - `bridge`: the listener, its worker thread, and the session lifecycle.
//!
//! The bridge takes only [`NativeMotionFrame`], which nothing but the native
//! runtime's parser can create, so tracker output never reaches it. It reads
//! no client data after the handshake, opens no outbound connection, and logs
//! nothing. The Host and Origin policy restricts browser pages; it does not
//! authenticate anyone. Every local process that can open a loopback socket
//! can omit or forge `Origin` and is trusted with MotionFrame content.
//!
//! [`NativeMotionFrame`]: crate::native_runtime::NativeMotionFrame

mod bridge;
mod connections;
mod handshake;
mod publication;
#[cfg(test)]
pub mod tests;

pub use bridge::{CleanupOutcome, MotionBridge, ProducerSession, StartError};
