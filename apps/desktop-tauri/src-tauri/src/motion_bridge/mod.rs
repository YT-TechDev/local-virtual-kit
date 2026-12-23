//! Localhost MotionFrame WebSocket bridge (transport foundation).
//!
//! Sends the validated MotionFrames of one producer session to browser
//! sources on this machine, at exactly `ws://127.0.0.1:45731/motion`. It is
//! the Rust counterpart of the Electron in-process bridge and keeps the
//! transport contract of `docs/MOTION_PROTOCOL.md` §10.11 to §10.13.
//!
//! **Inactive in the application.** Nothing in LVK Studio creates a
//! [`MotionBridge`] yet, and creating one opens nothing: only
//! [`MotionBridge::start`] binds the port. Connecting it to the native
//! runtime, OBS controls, and application shutdown is a later unit.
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
mod tests;

// The interface for the native runtime, unused until that is connected.
#[allow(unused_imports)]
pub use self::{
    bridge::{
        BridgePhase, BridgeStatus, CleanupOutcome, MotionBridge, ProducerSession, StartError,
        ENDPOINT,
    },
    connections::ConnectionUsage,
    publication::PublishError,
};
