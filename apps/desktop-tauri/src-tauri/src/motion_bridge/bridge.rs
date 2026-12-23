//! The listener, its worker thread, and the producer-session lifecycle.
//!
//! One [`MotionBridge::start`] is one producer session and one *generation*:
//! listener, connection records, and publication state together. They live in
//! one [`Generation`] value behind one lock, and at most one exists. Ending a
//! session drops that value, which closes the listener and every connection
//! before the lock is released, so generations never share or add up
//! resources, and nothing of an earlier one can be reached by a later one.
//!
//! One worker thread per generation accepts, reads, and retries unsent
//! output every [`POLL_INTERVAL`]. The standard library cannot wait for
//! several sockets at once; a short interval needs no dependency, `unsafe`
//! code, or thread per client. Publishing does not wait for the worker: the
//! caller writes to the clients itself. The lock is held only for
//! non-blocking calls, so neither side can be held up by a peer.
//!
//! The worker's end is the one thing that is confirmed separately. Until it
//! is, no other session starts.

use super::connections::{ConnectionUsage, Connections, InputBuffer};
use super::handshake::MAX_HANDSHAKE_BYTES;
use super::publication::{Publication, PublishError};
use crate::native_runtime::NativeMotionFrame;
use std::io::ErrorKind;
use std::net::{Ipv4Addr, SocketAddrV4, TcpListener, TcpStream};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

/// The only address the bridge ever listens on: IPv4 loopback.
pub const ENDPOINT: SocketAddrV4 = SocketAddrV4::new(Ipv4Addr::LOCALHOST, 45731);

/// How often the worker looks for connections, requests, and closed clients.
const POLL_INTERVAL: Duration = Duration::from_millis(5);
/// Connections taken from the system's backlog in one pass.
const ACCEPTS_PER_PASS: usize = 32;
/// How long the end of a session waits for its worker.
const WORKER_END_TIMEOUT: Duration = Duration::from_secs(1);
const WORKER_END_POLL: Duration = Duration::from_millis(1);

/// Why no session was started. Nothing is left open.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StartError {
    /// The active session has to be ended first.
    SessionActive,
    /// The worker of an earlier session has not ended yet.
    CleanupUnresolved,
    /// Another socket already uses the port. It is left alone, and no other
    /// port is tried.
    PortInUse,
    /// The system refused the listener for another reason.
    ListenFailed(ErrorKind),
    /// The system refused the worker thread.
    WorkerUnavailable,
}

/// Result of ending a session.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CleanupOutcome {
    /// Listener, connections, and worker are gone.
    Released,
    /// Listener and connections are closed, but the worker thread has not
    /// ended in time. No session can start until a later call confirms it.
    ///
    /// Also the answer to a session of another bridge: nothing was done, so
    /// nothing is confirmed.
    Unresolved,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BridgePhase {
    Inactive,
    Listening,
    CleanupUnresolved,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BridgeStatus {
    pub phase: BridgePhase,
    /// The active session's generation.
    pub generation: Option<u64>,
    pub connections: ConnectionUsage,
    /// Frames published in the active session, with or without a client.
    pub frames_published: u64,
    /// The system refused the latest attempt to accept a connection. It is
    /// retried.
    pub accept_failing: bool,
}

struct Generation {
    id: u64,
    listener: TcpListener,
    connections: Connections<TcpStream>,
    publication: Publication,
    frames_published: u64,
    accept_failing: bool,
}

impl Generation {
    fn publish(&mut self, frame: &NativeMotionFrame) -> Result<(), PublishError> {
        let message = self.publication.accept(frame)?;
        self.connections.broadcast(&message);
        self.frames_published = self.frames_published.saturating_add(1);
        Ok(())
    }

    /// One pass of the worker. Existing clients come first, so a slot that
    /// one of them frees is available to a new connection.
    fn service(&mut self, now: Instant, input: &mut InputBuffer) {
        self.connections
            .service(now, input, self.publication.replay());
        for _ in 0..ACCEPTS_PER_PASS {
            match self.listener.accept() {
                Ok((stream, _)) => {
                    self.accept_failing = false;
                    let ready = stream
                        .set_nonblocking(true)
                        .and_then(|()| stream.set_nodelay(true));
                    if ready.is_ok() {
                        self.connections.admit(stream, now);
                    }
                }
                Err(error) => match error.kind() {
                    // The peer gave up before it was accepted.
                    ErrorKind::ConnectionAborted
                    | ErrorKind::ConnectionReset
                    | ErrorKind::Interrupted => {}
                    kind => {
                        self.accept_failing = kind != ErrorKind::WouldBlock;
                        break;
                    }
                },
            }
        }
    }
}

#[derive(Default)]
struct State {
    last_generation: u64,
    active: Option<Generation>,
    cleanup_unresolved: bool,
}

impl State {
    fn generation(&mut self, id: u64) -> Option<&mut Generation> {
        self.active.as_mut().filter(|active| active.id == id)
    }

    /// Closes everything of generation `id`, unless it has already ended.
    fn end(&mut self, id: u64) {
        if self.generation(id).is_some() {
            self.active = None;
        }
    }
}

#[derive(Default)]
struct Shared {
    state: Mutex<State>,
    /// Wakes the worker when its generation has ended.
    ended: Condvar,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    // A poisoned lock only means that a holder panicked. If that was the
    // worker, `WorkerEnd` closes the generation.
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Held by a worker while it runs. Whatever ends the worker also ends its
/// generation, so there is never a listener that nobody serves.
struct WorkerEnd {
    shared: Arc<Shared>,
    generation: u64,
}

impl Drop for WorkerEnd {
    fn drop(&mut self) {
        lock(&self.shared.state).end(self.generation);
    }
}

fn run_worker(worker: WorkerEnd) {
    let mut input: InputBuffer = [0; MAX_HANDSHAKE_BYTES + 1];
    let mut state = lock(&worker.shared.state);
    while let Some(generation) = state.generation(worker.generation) {
        generation.service(Instant::now(), &mut input);
        state = worker
            .shared
            .ended
            .wait_timeout(state, POLL_INTERVAL)
            .unwrap_or_else(PoisonError::into_inner)
            .0;
    }
}

/// Publishes for exactly one producer session. Clones publish for the same
/// session; none of them can reach a later one.
#[derive(Clone)]
pub struct ProducerSession {
    shared: Arc<Shared>,
    generation: u64,
}

impl ProducerSession {
    pub fn generation(&self) -> u64 {
        self.generation
    }

    /// Sends one accepted frame to every client of this session. Never waits
    /// for a client.
    pub fn publish(&self, frame: &NativeMotionFrame) -> Result<(), PublishError> {
        lock(&self.shared.state)
            .generation(self.generation)
            .ok_or(PublishError::SessionRetired)?
            .publish(frame)
    }
}

/// The owner of the transport. Creating one opens nothing; dropping it ends
/// its session.
#[derive(Default)]
pub struct MotionBridge {
    shared: Arc<Shared>,
    /// The latest worker until its end is confirmed. Its lock also keeps
    /// starts and ends in order.
    worker: Mutex<Option<JoinHandle<()>>>,
}

impl MotionBridge {
    pub fn new() -> Self {
        Self::default()
    }

    /// Opens the listener for a new producer session. There is no retry, and
    /// a session never starts another one.
    pub fn start(&self) -> Result<ProducerSession, StartError> {
        let mut worker = lock(&self.worker);
        if lock(&self.shared.state).active.is_some() {
            return Err(StartError::SessionActive);
        }
        if self.confirm_end(&mut worker) == CleanupOutcome::Unresolved {
            return Err(StartError::CleanupUnresolved);
        }
        let listener = TcpListener::bind(ENDPOINT)
            .and_then(|listener| listener.set_nonblocking(true).map(|()| listener))
            .map_err(|error| match error.kind() {
                ErrorKind::AddrInUse => StartError::PortInUse,
                kind => StartError::ListenFailed(kind),
            })?;
        let generation = {
            let mut state = lock(&self.shared.state);
            state.last_generation += 1;
            let id = state.last_generation;
            state.active = Some(Generation {
                id,
                listener,
                connections: Connections::new(),
                publication: Publication::default(),
                frames_published: 0,
                accept_failing: false,
            });
            id
        };
        // If the thread cannot be created, this is dropped and closes the
        // generation again.
        let end = WorkerEnd {
            shared: self.shared.clone(),
            generation,
        };
        let handle = thread::Builder::new()
            .name("lvk-motion-bridge".into())
            .spawn(move || run_worker(end))
            .map_err(|_| StartError::WorkerUnavailable)?;
        *worker = Some(handle);
        Ok(ProducerSession {
            shared: self.shared.clone(),
            generation,
        })
    }

    /// Ends `session`: no further publication, and its listener and all its
    /// connections are closed without waiting for a peer. A later session is
    /// never affected. Can be repeated, also to confirm an unresolved end.
    ///
    /// Only sessions of this bridge can be ended here. Generation numbers
    /// repeat between bridges, so the shared state identifies the owner.
    pub fn end(&self, session: &ProducerSession) -> CleanupOutcome {
        if !Arc::ptr_eq(&self.shared, &session.shared) {
            return CleanupOutcome::Unresolved;
        }
        let mut worker = lock(&self.worker);
        {
            let mut state = lock(&self.shared.state);
            state.end(session.generation);
            if state.active.is_some() {
                // A later session is active, so this one's end was confirmed.
                return CleanupOutcome::Released;
            }
        }
        self.confirm_end(&mut worker)
    }

    /// Ends whatever session is active. Can be repeated.
    pub fn shutdown(&self) -> CleanupOutcome {
        let mut worker = lock(&self.worker);
        lock(&self.shared.state).active = None;
        self.confirm_end(&mut worker)
    }

    pub fn status(&self) -> BridgeStatus {
        let state = lock(&self.shared.state);
        let active = state.active.as_ref();
        BridgeStatus {
            phase: match active {
                Some(_) => BridgePhase::Listening,
                None if state.cleanup_unresolved => BridgePhase::CleanupUnresolved,
                None => BridgePhase::Inactive,
            },
            generation: active.map(|active| active.id),
            connections: active
                .map(|active| active.connections.usage())
                .unwrap_or_default(),
            frames_published: active.map_or(0, |active| active.frames_published),
            accept_failing: active.is_some_and(|active| active.accept_failing),
        }
    }

    /// Waits, bounded, until the worker of the ended generation is gone.
    fn confirm_end(&self, worker: &mut Option<JoinHandle<()>>) -> CleanupOutcome {
        self.shared.ended.notify_all();
        let deadline = Instant::now() + WORKER_END_TIMEOUT;
        while worker.as_ref().is_some_and(|handle| !handle.is_finished()) {
            if Instant::now() >= deadline {
                lock(&self.shared.state).cleanup_unresolved = true;
                return CleanupOutcome::Unresolved;
            }
            thread::sleep(WORKER_END_POLL);
        }
        if let Some(handle) = worker.take() {
            // Returns at once. A panic was already handled by `WorkerEnd`.
            let _ = handle.join();
        }
        lock(&self.shared.state).cleanup_unresolved = false;
        CleanupOutcome::Released
    }
}

impl Drop for MotionBridge {
    fn drop(&mut self) {
        self.shutdown();
    }
}

/// Failures of the active session's worker, for tests of the bridge's owner.
#[cfg(test)]
impl MotionBridge {
    /// Puts a thread that is stuck in the place of the worker, until the
    /// returned sender is used or dropped.
    pub fn hold_worker(&self) -> std::sync::mpsc::Sender<()> {
        let (release, held) = std::sync::mpsc::channel();
        let mut worker = lock(&self.worker);
        let real = worker.take().expect("a session is active");
        *worker = Some(thread::spawn(move || {
            let _ = held.recv();
            let _ = real.join();
        }));
        release
    }

    /// Ends the generation as a worker that panics or returns does.
    pub fn fail_worker(&self) {
        let generation = self.status().generation.expect("a session is active");
        drop(WorkerEnd {
            shared: self.shared.clone(),
            generation,
        });
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::{frame, is_listening, port_lock, upgraded_client};
    use super::*;
    use crate::native_runtime::MotionFrameVersion::V1;
    use std::sync::mpsc;

    #[test]
    fn the_listener_is_bound_to_the_exact_loopback_endpoint() {
        let _port = port_lock();
        let bridge = MotionBridge::new();
        bridge.start().unwrap();
        let state = lock(&bridge.shared.state);
        let bound = state.active.as_ref().unwrap().listener.local_addr();
        assert_eq!(bound.unwrap().to_string(), "127.0.0.1:45731");
    }

    /// A worker that does not end is retained, reported, and blocks every
    /// start; the transport itself is closed all the same.
    #[test]
    fn an_unconfirmed_end_is_reported_and_blocks_the_next_start() {
        let _port = port_lock();
        let bridge = MotionBridge::new();
        let session = bridge.start().unwrap();
        let mut client = upgraded_client();

        // Stand in for the worker with a thread that is stuck.
        let (release, stuck) = mpsc::channel::<()>();
        let blocked = thread::spawn(move || {
            let _ = stuck.recv();
        });
        let worker = lock(&bridge.worker).replace(blocked).unwrap();

        let began = Instant::now();
        assert_eq!(bridge.end(&session), CleanupOutcome::Unresolved);
        assert!(began.elapsed() < WORKER_END_TIMEOUT + Duration::from_secs(1));
        assert_eq!(bridge.status().phase, BridgePhase::CleanupUnresolved);
        assert_eq!(bridge.status().connections, ConnectionUsage::default());
        assert!(client.is_closed());
        assert!(!is_listening());
        assert_eq!(
            session.publish(&frame(V1, 1.0)),
            Err(PublishError::SessionRetired)
        );
        assert_eq!(
            bridge.start().map(|_| ()),
            Err(StartError::CleanupUnresolved)
        );
        assert!(!is_listening());

        worker.join().unwrap();
        release.send(()).unwrap();
        // A session of another bridge cannot confirm this one's end.
        let foreign = ProducerSession {
            shared: Arc::default(),
            generation: session.generation,
        };
        assert_eq!(bridge.end(&foreign), CleanupOutcome::Unresolved);
        assert_eq!(bridge.status().phase, BridgePhase::CleanupUnresolved);
        assert_eq!(bridge.end(&session), CleanupOutcome::Released);
        assert_eq!(bridge.status().phase, BridgePhase::Inactive);
        assert!(lock(&bridge.worker).is_none());
        assert_eq!(bridge.start().unwrap().generation(), 2);
    }

    /// Whatever ends a worker closes its own generation and no other one.
    #[test]
    fn a_worker_that_ends_closes_only_its_own_generation() {
        let _port = port_lock();
        let bridge = MotionBridge::new();
        let end_of = |generation| WorkerEnd {
            shared: bridge.shared.clone(),
            generation,
        };
        let first = bridge.start().unwrap();
        let mut client = upgraded_client();
        drop(end_of(first.generation()));
        assert!(client.is_closed());
        assert_eq!(bridge.status().phase, BridgePhase::Inactive);
        assert_eq!(
            first.publish(&frame(V1, 1.0)),
            Err(PublishError::SessionRetired)
        );

        let second = bridge.start().unwrap();
        let mut client = upgraded_client();
        drop(end_of(first.generation()));
        assert_eq!(bridge.end(&first), CleanupOutcome::Released);
        assert_eq!(bridge.status().generation, Some(2));
        second.publish(&frame(V1, 1.0)).unwrap();
        assert!(client.message().contains(r#""timestampMs":1.0"#));
    }

    /// Every bridge counts its generations from 1, so the number alone does
    /// not identify a session.
    #[test]
    fn a_session_of_another_bridge_with_the_same_generation_has_no_effect() {
        let _port = port_lock();
        let (first, second) = (MotionBridge::new(), MotionBridge::new());
        let foreign = first.start().unwrap();
        assert_eq!(first.end(&foreign), CleanupOutcome::Released);
        let own = second.start().unwrap();
        assert_eq!(own.generation(), foreign.generation());
        let mut client = upgraded_client();
        own.publish(&frame(V1, 1.0)).unwrap();
        assert!(client.message().contains(r#""timestampMs":1.0"#));

        let before = second.status();
        let outcomes = [second.end(&foreign), second.end(&foreign)];
        assert_eq!(second.status(), before);
        assert_eq!(outcomes, [CleanupOutcome::Unresolved; 2]);
        assert_eq!(
            foreign.publish(&frame(V1, 2.0)),
            Err(PublishError::SessionRetired)
        );

        // The session goes on, for its client and for a new one.
        let mut late = upgraded_client();
        assert!(late.message().contains(r#""timestampMs":1.0"#));
        own.publish(&frame(V1, 2.0)).unwrap();
        for client in [&mut client, &mut late] {
            assert!(client.message().contains(r#""timestampMs":2.0"#));
        }

        // Its own handle ends it, also repeatedly, and then nothing later.
        for _ in 0..2 {
            assert_eq!(second.end(&own), CleanupOutcome::Released);
        }
        assert!(client.is_closed() && late.is_closed());
        assert!(!is_listening());
        let next = second.start().unwrap();
        assert_eq!(second.end(&own), CleanupOutcome::Released);
        assert_eq!(second.status().generation, Some(next.generation()));
    }

    /// The handle's own bridge is not affected either, and its live session
    /// is not reported as released.
    #[test]
    fn a_live_session_is_not_ended_through_another_bridge() {
        let _port = port_lock();
        let (first, second) = (MotionBridge::new(), MotionBridge::new());
        let session = first.start().unwrap();
        assert_eq!(second.end(&session), CleanupOutcome::Unresolved);
        assert_eq!(second.status().phase, BridgePhase::Inactive);
        assert_eq!(first.status().phase, BridgePhase::Listening);
        session.publish(&frame(V1, 1.0)).unwrap();
        assert_eq!(first.end(&session), CleanupOutcome::Released);
        // The other bridge can still start.
        assert_eq!(second.start().unwrap().generation(), 1);
    }

    /// A panic poisons the lock; the bridge still ends and starts.
    #[test]
    fn a_panicked_holder_does_not_disable_the_bridge() {
        let _port = port_lock();
        let bridge = MotionBridge::new();
        let session = bridge.start().unwrap();
        let shared = bridge.shared.clone();
        let panicked = thread::spawn(move || {
            let _state = lock(&shared.state);
            panic!("expected by this test");
        });
        assert!(panicked.join().is_err());
        session.publish(&frame(V1, 1.0)).unwrap();
        assert_eq!(bridge.shutdown(), CleanupOutcome::Released);
        assert!(!is_listening());
        assert!(bridge.start().is_ok());
    }
}
