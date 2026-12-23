//! The OBS output of a native session: what the supervisor keeps of the
//! bridge's producer session, and what the renderer may learn about it.
//!
//! The supervisor owns the one [`MotionBridge`]. At most one [`OutputState`]
//! exists, next to at most one native session, and it always belongs to the
//! session that is starting, live, or not confirmed as ended. It keeps its
//! producer session until the bridge confirms the end, so an end that is not
//! confirmed is never forgotten.

use super::supervisor::{RuntimeErrorCode, MAX_SAFE_INTEGER};
use crate::motion_bridge::{MotionBridge, ProducerSession, StartError};
use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ObsOutputPhase {
    /// Not requested for this session, or ended with a confirmed release.
    /// Nothing listens.
    Disabled,
    /// The listener of an admitted start is being opened.
    Starting,
    /// The listener is open and accepted frames are sent to its clients.
    Listening,
    /// The session has ended and its listener with it; the release is being
    /// confirmed.
    Stopping,
    /// Nothing listens although the output was requested: the listener could
    /// not be opened, or ended before anything was launched, and the start was
    /// refused (see the runtime's error), or it ended on its own while the
    /// session goes on.
    Failed,
    /// The listener and all connections are closed, but the end of the
    /// bridge's worker is not confirmed. No session can start.
    CleanupUnresolved,
}

/// Bounded status of the output, always that of the session in the snapshot.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ObsOutputSnapshot {
    pub phase: ObsOutputPhase,
    /// The bridge generation of the session, once there was one.
    pub generation: Option<u64>,
    /// Connected clients.
    pub clients: u64,
    /// Accepted frames handed to the bridge, with or without a client.
    pub frames_published: u64,
    /// The system refuses new connections at the moment. It is retried.
    pub accept_failing: bool,
}

pub enum OutputState {
    Disabled,
    Starting,
    /// Of the session that is starting or live.
    Open(ProducerSession),
    /// Retired together with its session.
    Ending(ProducerSession),
    /// The latest attempt to confirm the end failed.
    Unresolved(ProducerSession),
    /// The start was refused, because the listener could not be opened or
    /// ended before anything was launched. Nothing is left of the attempt.
    Refused,
}

impl OutputState {
    /// The producer session whose release is not confirmed, if any.
    fn session(&self) -> Option<&ProducerSession> {
        match self {
            Self::Open(session) | Self::Ending(session) | Self::Unresolved(session) => {
                Some(session)
            }
            Self::Disabled | Self::Starting | Self::Refused => None,
        }
    }

    /// The one whose release could not be confirmed when it was last tried.
    pub fn unresolved(&self) -> Option<&ProducerSession> {
        match self {
            Self::Unresolved(session) => Some(session),
            _ => None,
        }
    }

    pub fn is_unresolved(&self) -> bool {
        self.unresolved().is_some()
    }

    /// Takes an open output out of service together with its session.
    pub fn retire(&mut self) -> Option<ProducerSession> {
        let Self::Open(session) = self else {
            return None;
        };
        let session = session.clone();
        *self = Self::Ending(session.clone());
        Some(session)
    }

    /// Records the end of `session`. A later session's output is not touched.
    pub fn ended(&mut self, session: &ProducerSession, released: bool) {
        if self.session().map(ProducerSession::generation) == Some(session.generation()) {
            *self = if released {
                Self::Disabled
            } else {
                Self::Unresolved(session.clone())
            };
        }
    }

    /// Reads the bridge's status, which never waits for a client or worker.
    /// The caller holds the supervisor's state lock, so the status belongs to
    /// this state: an open output is retired there before its bridge session
    /// is ended. An open output that the bridge does not serve has failed.
    pub fn snapshot(&self, bridge: &MotionBridge) -> ObsOutputSnapshot {
        let generation = self.session().map(ProducerSession::generation);
        let without_listener = |phase| ObsOutputSnapshot {
            phase,
            generation,
            clients: 0,
            frames_published: 0,
            accept_failing: false,
        };
        match self {
            Self::Disabled => without_listener(ObsOutputPhase::Disabled),
            Self::Starting => without_listener(ObsOutputPhase::Starting),
            Self::Ending(_) => without_listener(ObsOutputPhase::Stopping),
            Self::Unresolved(_) => without_listener(ObsOutputPhase::CleanupUnresolved),
            Self::Refused => without_listener(ObsOutputPhase::Failed),
            Self::Open(_) => {
                let status = bridge.status();
                if status.generation != generation {
                    return without_listener(ObsOutputPhase::Failed);
                }
                ObsOutputSnapshot {
                    phase: ObsOutputPhase::Listening,
                    generation,
                    clients: status.connections.open as u64,
                    frames_published: status.frames_published.min(MAX_SAFE_INTEGER),
                    accept_failing: status.accept_failing,
                }
            }
        }
    }
}

/// The fixed code of a start that was refused because of its output.
pub fn refusal(error: StartError) -> RuntimeErrorCode {
    match error {
        StartError::PortInUse => RuntimeErrorCode::ObsPortInUse,
        StartError::ListenFailed(_) | StartError::WorkerUnavailable => {
            RuntimeErrorCode::ObsOutputFailed
        }
        // Not expected: the supervisor starts an output only after it has
        // confirmed the end of the earlier one.
        StartError::SessionActive | StartError::CleanupUnresolved => {
            RuntimeErrorCode::ObsCleanupUnresolved
        }
    }
}
