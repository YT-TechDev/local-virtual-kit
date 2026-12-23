//! The bounded client connections of one producer session.
//!
//! Every accepted socket is one record: `Handshaking`, then `Open` or
//! `Rejecting`. A record owns its socket and its unsent output, and leaves
//! the table only by being dropped, which closes the socket and frees the
//! output at once. Capacity is therefore never free while its resources are
//! still held; there is no separate counter that could disagree.
//!
//! No call here waits: streams must be non-blocking, and whatever a socket
//! does not take now is retried by the next [`Connections::service`].

use super::handshake::{self, Rejection, MAX_HANDSHAKE_BYTES};
use std::io::{self, ErrorKind, Read, Write};
use std::net::{Shutdown, TcpStream};
use std::time::{Duration, Instant};

pub const MAX_CONNECTION_RECORDS: usize = 24;
pub const MAX_OPEN_CLIENTS: usize = 8;
pub const MAX_PENDING_HANDSHAKES: usize = 8;
pub const MAX_CLIENT_PENDING_BYTES: usize = 8192;
pub const HANDSHAKE_TIMEOUT: Duration = Duration::from_millis(2000);
pub const REJECT_LINGER: Duration = Duration::from_millis(1000);

/// Reads per record and pass that discard the input of a refused client.
const DISCARD_READS_PER_PASS: usize = 4;

/// Where client input is read to; one is shared by all records. The extra
/// byte tells a request that is too large from one of the maximum size.
pub type InputBuffer = [u8; MAX_HANDSHAKE_BYTES + 1];

/// A non-blocking byte stream that closes when dropped.
pub trait Stream: Read + Write {
    /// Ends the output after what was written.
    fn finish_output(&mut self) -> io::Result<()>;
}

impl Stream for TcpStream {
    fn finish_output(&mut self) -> io::Result<()> {
        self.shutdown(Shutdown::Write)
    }
}

/// The connection is to be dropped: it ended, failed, or broke a rule.
struct Closed;

type Step<T = ()> = Result<T, Closed>;

/// Bytes read, or `None` if there are none now. The end of the input is
/// [`Closed`]: a client that stops reading and writing separately is not
/// supported.
fn read_now(stream: &mut impl Read, buffer: &mut [u8]) -> Step<Option<usize>> {
    loop {
        return match stream.read(buffer) {
            Ok(0) => Err(Closed),
            Ok(count) => Ok(Some(count)),
            Err(error) if error.kind() == ErrorKind::WouldBlock => Ok(None),
            Err(error) if error.kind() == ErrorKind::Interrupted => continue,
            Err(_) => Err(Closed),
        };
    }
}

/// Writes until the stream takes no more; returns the number of bytes taken.
fn write_now(stream: &mut impl Write, bytes: &[u8]) -> Step<usize> {
    let mut written = 0;
    while written < bytes.len() {
        match stream.write(&bytes[written..]) {
            Ok(0) => return Err(Closed),
            Ok(count) => written += count,
            Err(error) if error.kind() == ErrorKind::WouldBlock => break,
            Err(error) if error.kind() == ErrorKind::Interrupted => {}
            Err(_) => return Err(Closed),
        }
    }
    Ok(written)
}

/// Unsent output of one Open client: its `101` response and messages, never
/// more than [`MAX_CLIENT_PENDING_BYTES`], in one allocation of that size
/// that is made only when a socket first falls behind.
#[derive(Default)]
struct Output {
    buffer: Vec<u8>,
    sent: usize,
}

impl Output {
    fn pending(&self) -> usize {
        self.buffer.len() - self.sent
    }

    fn flush(&mut self, stream: &mut impl Write) -> Step {
        self.sent += write_now(stream, &self.buffer[self.sent..])?;
        if self.pending() == 0 {
            self.buffer.clear();
            self.sent = 0;
        }
        Ok(())
    }

    /// Sends `bytes` after everything pending. A client that would have to
    /// buffer more than the bound is too slow and is closed.
    fn send(&mut self, stream: &mut impl Write, bytes: &[u8]) -> Step {
        self.flush(stream)?;
        if self.pending() + bytes.len() > MAX_CLIENT_PENDING_BYTES {
            return Err(Closed);
        }
        let taken = match self.pending() {
            0 => write_now(stream, bytes)?,
            _ => 0,
        };
        self.keep(&bytes[taken..]);
        Ok(())
    }

    fn keep(&mut self, rest: &[u8]) {
        if rest.is_empty() {
            return;
        }
        if self.buffer.capacity() == 0 {
            self.buffer.reserve_exact(MAX_CLIENT_PENDING_BYTES);
        }
        if self.buffer.len() + rest.len() > MAX_CLIENT_PENDING_BYTES {
            self.buffer.drain(..self.sent);
            self.sent = 0;
        }
        self.buffer.extend_from_slice(rest);
    }
}

enum State {
    Handshaking {
        deadline: Instant,
    },
    /// The rest of a constant response is sent, then the output is ended and
    /// input is discarded until the peer closes or the linger is over.
    Rejecting {
        rest: &'static [u8],
        deadline: Instant,
    },
    Open {
        output: Output,
    },
}

struct Connection<S> {
    stream: S,
    state: State,
}

impl<S: Stream> Connection<S> {
    fn is_open(&self) -> bool {
        matches!(self.state, State::Open { .. })
    }

    /// Does what is possible now. `may_open` is whether an Open slot is free.
    ///
    /// A deadline comes before anything the socket has to offer: from then
    /// on, the client is neither read nor answered, however late this runs.
    fn service(
        &mut self,
        now: Instant,
        input: &mut InputBuffer,
        replay: Option<&[u8]>,
        may_open: bool,
    ) -> Step {
        match &mut self.state {
            State::Handshaking { deadline } | State::Rejecting { deadline, .. }
                if now >= *deadline =>
            {
                Err(Closed)
            }
            State::Handshaking { .. } => match read_now(&mut self.stream, input)? {
                Some(count) => self.answer(&input[..count], now, replay, may_open),
                None => Ok(()),
            },
            State::Rejecting { rest, .. } => {
                if !rest.is_empty() {
                    *rest = &rest[write_now(&mut self.stream, rest)?..];
                    if rest.is_empty() {
                        self.stream.finish_output().map_err(|_| Closed)?;
                    }
                }
                for _ in 0..DISCARD_READS_PER_PASS {
                    if read_now(&mut self.stream, input)?.is_none() {
                        break;
                    }
                }
                Ok(())
            }
            // The transport is read-only: any client data closes the client.
            State::Open { output } => match read_now(&mut self.stream, input)? {
                Some(_) => Err(Closed),
                None => output.flush(&mut self.stream),
            },
        }
    }

    /// Answers the request in the first data chunk.
    fn answer(
        &mut self,
        chunk: &[u8],
        now: Instant,
        replay: Option<&[u8]>,
        may_open: bool,
    ) -> Step {
        let rejection = match handshake::evaluate(chunk) {
            Ok(upgrade) if may_open => {
                let mut output = Output::default();
                output.send(&mut self.stream, &upgrade.response())?;
                if let Some(message) = replay {
                    output.send(&mut self.stream, message)?;
                }
                self.state = State::Open { output };
                return Ok(());
            }
            Ok(_) => Rejection::ServiceUnavailable,
            Err(rejection) => rejection,
        };
        self.state = State::Rejecting {
            rest: rejection.response(),
            deadline: now + REJECT_LINGER,
        };
        Ok(())
    }
}

/// What the connection records hold now.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ConnectionUsage {
    pub handshaking: usize,
    pub rejecting: usize,
    pub open: usize,
    /// Unsent output of all Open clients together.
    pub pending_bytes: usize,
}

pub struct Connections<S> {
    records: Vec<Connection<S>>,
}

impl<S: Stream> Connections<S> {
    pub fn new() -> Self {
        Self {
            records: Vec::with_capacity(MAX_CONNECTION_RECORDS),
        }
    }

    pub fn usage(&self) -> ConnectionUsage {
        let mut usage = ConnectionUsage::default();
        for record in &self.records {
            match &record.state {
                State::Handshaking { .. } => usage.handshaking += 1,
                State::Rejecting { .. } => usage.rejecting += 1,
                State::Open { output } => {
                    usage.open += 1;
                    usage.pending_bytes += output.pending();
                }
            }
        }
        usage
    }

    /// Takes a newly accepted stream. Beyond the capacity it is closed at
    /// once, without a record or a response.
    pub fn admit(&mut self, stream: S, now: Instant) {
        if self.records.len() < MAX_CONNECTION_RECORDS
            && self.usage().handshaking < MAX_PENDING_HANDSHAKES
        {
            self.records.push(Connection {
                stream,
                state: State::Handshaking {
                    deadline: now + HANDSHAKE_TIMEOUT,
                },
            });
        }
    }

    /// One pass over all records: applies the deadlines, reads, retries
    /// unsent output. A client that is upgraded first gets `replay`, if any.
    pub fn service(&mut self, now: Instant, input: &mut InputBuffer, replay: Option<&[u8]>) {
        let mut open = self.usage().open;
        self.records.retain_mut(|record| {
            open -= usize::from(record.is_open());
            let kept = record
                .service(now, input, replay, open < MAX_OPEN_CLIENTS)
                .is_ok();
            open += usize::from(kept && record.is_open());
            kept
        });
    }

    /// Sends one message to every Open client. A client that fails or is too
    /// slow is closed; it never delays another one.
    pub fn broadcast(&mut self, message: &[u8]) {
        self.records.retain_mut(|record| match &mut record.state {
            State::Open { output } => output.send(&mut record.stream, message).is_ok(),
            _ => true,
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::collections::VecDeque;
    use std::rc::Rc;

    /// The far end of a [`FakeStream`], controlled by the test.
    struct Peer {
        /// What the next reads return; without an entry they would block.
        input: VecDeque<io::Result<Vec<u8>>>,
        output: Vec<u8>,
        /// Bytes the socket still takes before a write would block.
        room: usize,
        write_error: Option<ErrorKind>,
        finished: bool,
        closed: bool,
    }

    type Handle = Rc<RefCell<Peer>>;

    struct FakeStream(Handle);

    impl Read for FakeStream {
        fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
            let mut peer = self.0.borrow_mut();
            let Some(next) = peer.input.pop_front() else {
                return Err(ErrorKind::WouldBlock.into());
            };
            let mut data = next?;
            let count = data.len().min(buffer.len());
            buffer[..count].copy_from_slice(&data[..count]);
            if count < data.len() {
                peer.input.push_front(Ok(data.split_off(count)));
            }
            Ok(count)
        }
    }

    impl Write for FakeStream {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            let mut peer = self.0.borrow_mut();
            assert!(!peer.finished, "no write after the end of the output");
            if let Some(kind) = peer.write_error {
                return Err(kind.into());
            }
            let count = bytes.len().min(peer.room);
            if count == 0 {
                return Err(ErrorKind::WouldBlock.into());
            }
            peer.room -= count;
            peer.output.extend_from_slice(&bytes[..count]);
            Ok(count)
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    impl Stream for FakeStream {
        fn finish_output(&mut self) -> io::Result<()> {
            self.0.borrow_mut().finished = true;
            Ok(())
        }
    }

    impl Drop for FakeStream {
        fn drop(&mut self) {
            self.0.borrow_mut().closed = true;
        }
    }

    const UPGRADE: &[u8] = b"GET /motion HTTP/1.1\r\nHost: 127.0.0.1:45731\r\n\
        Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: a\r\n\r\n";
    const RESPONSE_BYTES: usize = 129;

    struct Harness {
        connections: Connections<FakeStream>,
        now: Instant,
        input: InputBuffer,
        replay: Option<Vec<u8>>,
    }

    impl Harness {
        fn new() -> Self {
            Self {
                connections: Connections::new(),
                now: Instant::now(),
                input: [0; MAX_HANDSHAKE_BYTES + 1],
                replay: None,
            }
        }

        fn connect(&mut self) -> Handle {
            self.connect_with_room(usize::MAX)
        }

        fn connect_with_room(&mut self, room: usize) -> Handle {
            let peer = Rc::new(RefCell::new(Peer {
                input: VecDeque::new(),
                output: Vec::new(),
                room,
                write_error: None,
                finished: false,
                closed: false,
            }));
            self.connections.admit(FakeStream(peer.clone()), self.now);
            peer
        }

        fn service(&mut self) {
            self.connections
                .service(self.now, &mut self.input, self.replay.as_deref());
            let usage = self.connections.usage();
            let records = usage.handshaking + usage.rejecting + usage.open;
            assert!(records <= MAX_CONNECTION_RECORDS);
            assert!(usage.open <= MAX_OPEN_CLIENTS);
            assert!(usage.handshaking <= MAX_PENDING_HANDSHAKES);
        }

        fn advance(&mut self, time: Duration) {
            self.now += time;
            self.service();
        }

        fn request(&mut self, bytes: &[u8]) -> Handle {
            let peer = self.connect();
            send(&peer, bytes);
            self.service();
            // A refusal is answered by the next pass.
            self.service();
            peer
        }

        fn usage(&self) -> (usize, usize, usize) {
            let usage = self.connections.usage();
            (usage.handshaking, usage.rejecting, usage.open)
        }
    }

    fn send(peer: &Handle, bytes: &[u8]) {
        peer.borrow_mut().input.push_back(Ok(bytes.to_vec()));
    }

    fn end_input(peer: &Handle) {
        peer.borrow_mut().input.push_back(Ok(Vec::new()));
    }

    fn is_closed(peer: &Handle) -> bool {
        peer.borrow().closed
    }

    /// Everything the client got after its `101` response.
    fn messages(peer: &Handle) -> Vec<u8> {
        let peer = peer.borrow();
        assert!(peer.output.starts_with(b"HTTP/1.1 101 "));
        peer.output[RESPONSE_BYTES..].to_vec()
    }

    const MS: Duration = Duration::from_millis(1);
    const NS: Duration = Duration::from_nanos(1);

    #[test]
    fn an_upgraded_client_gets_the_replay_and_then_live_messages() {
        let mut h = Harness::new();
        let before = h.request(UPGRADE);
        assert_eq!(messages(&before), b"");
        h.connections.broadcast(b"one ");
        h.replay = Some(b"one ".to_vec());
        let after = h.request(UPGRADE);
        h.connections.broadcast(b"two ");
        assert_eq!(messages(&before), b"one two ");
        assert_eq!(messages(&after), b"one two ");
        assert_eq!(h.usage(), (0, 0, 2));
    }

    #[test]
    fn only_open_clients_get_messages() {
        let mut h = Harness::new();
        h.replay = Some(b"replay".to_vec());
        let waiting = h.connect();
        let refused = h.request(b"GET / HTTP/1.1\r\n\r\n");
        h.connections.broadcast(b"live");
        h.service();
        assert_eq!(waiting.borrow().output, b"");
        assert_eq!(refused.borrow().output, Rejection::NotFound.response());
    }

    #[test]
    fn the_first_chunk_has_to_be_the_whole_request() {
        let mut h = Harness::new();
        let peer = h.connect();
        let (first, rest) = UPGRADE.split_at(40);
        send(&peer, first);
        h.service();
        send(&peer, rest);
        h.service();
        assert_eq!(peer.borrow().output, Rejection::BadRequest.response());

        let oversized = [UPGRADE, &[b'x'; MAX_HANDSHAKE_BYTES]].concat();
        let peer = h.request(&oversized);
        assert_eq!(peer.borrow().output, Rejection::BadRequest.response());
    }

    #[test]
    fn a_silent_handshake_is_closed_after_the_timeout() {
        let mut h = Harness::new();
        let peer = h.connect();
        h.advance(HANDSHAKE_TIMEOUT - MS);
        assert!(!is_closed(&peer));
        h.advance(MS);
        assert!(is_closed(&peer));
        assert_eq!(peer.borrow().output, b"");
        assert_eq!(h.usage(), (0, 0, 0));
    }

    /// A client whose valid request is readable all the time, but is looked
    /// at only after `wait`. There is a frame to replay.
    fn request_seen_after(wait: Duration) -> (Harness, Handle) {
        let mut h = Harness::new();
        h.replay = Some(b"replay".to_vec());
        let peer = h.connect();
        send(&peer, UPGRADE);
        h.advance(wait);
        (h, peer)
    }

    /// The client was closed without an answer; its request was not read.
    fn assert_expired(peer: &Handle) {
        assert!(is_closed(peer));
        assert_eq!(peer.borrow().output, b"");
        assert_eq!(peer.borrow().input.len(), 1);
    }

    #[test]
    fn a_request_just_before_the_handshake_deadline_is_accepted() {
        let (h, peer) = request_seen_after(HANDSHAKE_TIMEOUT - NS);
        assert_eq!(messages(&peer), b"replay");
        assert_eq!(h.usage(), (0, 0, 1));
    }

    #[test]
    fn a_readable_request_at_the_handshake_deadline_is_too_late() {
        let (mut h, peer) = request_seen_after(HANDSHAKE_TIMEOUT);
        h.connections.broadcast(b"live");
        assert_expired(&peer);
        assert_eq!(h.usage(), (0, 0, 0));
    }

    #[test]
    fn a_readable_request_after_the_handshake_deadline_is_too_late() {
        for late in [NS, HANDSHAKE_TIMEOUT] {
            let (mut h, peer) = request_seen_after(HANDSHAKE_TIMEOUT + late);
            h.connections.broadcast(b"live");
            assert_expired(&peer);
            assert_eq!(h.usage(), (0, 0, 0));
        }
    }

    #[test]
    fn expired_handshakes_free_their_capacity_and_take_no_open_slot() {
        let mut h = Harness::new();
        let connect_all = |h: &mut Harness| -> Vec<Handle> {
            let peers: Vec<_> = (0..MAX_PENDING_HANDSHAKES).map(|_| h.connect()).collect();
            peers.iter().for_each(|peer| send(peer, UPGRADE));
            peers
        };
        let expired = connect_all(&mut h);
        assert!(is_closed(&h.connect()));
        h.advance(HANDSHAKE_TIMEOUT);
        expired.iter().for_each(assert_expired);
        assert_eq!(h.usage(), (0, 0, 0));

        let next = connect_all(&mut h);
        h.service();
        assert!(!next.iter().any(is_closed));
        assert_eq!(h.usage(), (0, 0, MAX_OPEN_CLIENTS));
    }

    #[test]
    fn pending_handshakes_are_bounded() {
        let mut h = Harness::new();
        let waiting: Vec<_> = (0..MAX_PENDING_HANDSHAKES).map(|_| h.connect()).collect();
        let extra = h.connect();
        assert!(is_closed(&extra));
        assert_eq!(extra.borrow().output, b"");
        assert!(!waiting.iter().any(is_closed));
        // A finished handshake frees its slot, an ended one too.
        send(&waiting[0], UPGRADE);
        end_input(&waiting[1]);
        h.service();
        assert_eq!(h.usage(), (MAX_PENDING_HANDSHAKES - 2, 0, 1));
        assert!(is_closed(&waiting[1]));
        assert!(!is_closed(&h.connect()));
        assert!(!is_closed(&h.connect()));
        assert!(is_closed(&h.connect()));
    }

    #[test]
    fn open_clients_are_bounded() {
        let mut h = Harness::new();
        h.replay = Some(b"replay".to_vec());
        let open: Vec<_> = (0..MAX_OPEN_CLIENTS).map(|_| h.request(UPGRADE)).collect();
        let extra = h.request(UPGRADE);
        let refusal = Rejection::ServiceUnavailable.response();
        assert_eq!(extra.borrow().output, refusal);
        assert_eq!(h.usage(), (0, 1, MAX_OPEN_CLIENTS));
        // Capacity is the last rule: a refused request keeps its own answer.
        let foreign = h.request(b"GET / HTTP/1.1\r\n\r\n");
        assert_eq!(foreign.borrow().output, Rejection::NotFound.response());

        // Two requests in one pass compete for the one slot that is freed.
        end_input(&open[0]);
        let (first, second) = (h.connect(), h.connect());
        send(&first, UPGRADE);
        send(&second, UPGRADE);
        h.service();
        h.service();
        assert!(is_closed(&open[0]));
        assert_eq!(messages(&first), b"replay");
        assert_eq!(second.borrow().output, refusal);
    }

    #[test]
    fn lingering_refusals_count_toward_the_total() {
        let mut h = Harness::new();
        let refused: Vec<_> = (0..MAX_CONNECTION_RECORDS)
            .map(|_| h.request(b"\r\n\r\n"))
            .collect();
        assert_eq!(h.usage(), (0, MAX_CONNECTION_RECORDS, 0));
        assert!(is_closed(&h.connect()));
        end_input(&refused[3]);
        h.service();
        assert!(is_closed(&refused[3]));
        assert!(!is_closed(&h.connect()));
        assert!(is_closed(&h.connect()));
    }

    #[test]
    fn a_refusal_is_sent_completely_then_lingers_bounded() {
        let mut h = Harness::new();
        let peer = h.connect_with_room(50);
        send(&peer, b"\r\n\r\n");
        h.service();
        h.service();
        assert_eq!(peer.borrow().output.len(), 50);
        assert!(!peer.borrow().finished);
        // Input is discarded and never answered, a valid request included.
        send(&peer, UPGRADE);
        peer.borrow_mut().room = usize::MAX;
        h.service();
        assert_eq!(peer.borrow().output, Rejection::NotFound.response());
        assert!(peer.borrow().finished);
        assert!(peer.borrow().input.is_empty());
        h.advance(REJECT_LINGER - MS);
        assert!(!is_closed(&peer));
        h.advance(MS);
        assert!(is_closed(&peer));
    }

    #[test]
    fn a_refused_client_is_neither_answered_nor_read_after_the_linger() {
        let mut h = Harness::new();
        let peer = h.connect_with_room(50);
        send(&peer, b"\r\n\r\n");
        h.service();
        h.service();
        // The socket could take the rest only now.
        peer.borrow_mut().room = usize::MAX;
        send(&peer, UPGRADE);
        h.advance(REJECT_LINGER);
        assert!(is_closed(&peer));
        assert_eq!(peer.borrow().output.len(), 50);
        assert!(!peer.borrow().finished);
        assert_eq!(peer.borrow().input.len(), 1);
        assert_eq!(h.usage(), (0, 0, 0));
    }

    #[test]
    fn a_flooding_or_blocked_refused_client_still_ends_with_the_linger() {
        let mut h = Harness::new();
        let blocked = h.connect_with_room(0);
        send(&blocked, b"\r\n\r\n");
        let flooding = h.request(b"\r\n\r\n");
        for _ in 0..1000 {
            send(&flooding, &[0; 4096]);
        }
        h.service();
        assert!(flooding.borrow().input.len() >= 1000 - DISCARD_READS_PER_PASS);
        h.advance(REJECT_LINGER);
        assert!(is_closed(&blocked) && is_closed(&flooding));
    }

    #[test]
    fn client_data_the_end_of_input_and_errors_close_only_that_client() {
        let mut h = Harness::new();
        let healthy = h.request(UPGRADE);
        let (data, ended, reset, broken) = (
            h.request(UPGRADE),
            h.request(UPGRADE),
            h.request(UPGRADE),
            h.request(UPGRADE),
        );
        send(&data, b"\x81\x80\0\0\0\0");
        end_input(&ended);
        let error = ErrorKind::ConnectionReset;
        reset.borrow_mut().input.push_back(Err(error.into()));
        h.service();
        assert!(is_closed(&data) && is_closed(&ended) && is_closed(&reset));
        broken.borrow_mut().write_error = Some(ErrorKind::BrokenPipe);
        h.connections.broadcast(b"live");
        assert!(is_closed(&broken));
        assert_eq!(messages(&healthy), b"live");
        assert_eq!(h.usage(), (0, 0, 1));
    }

    #[test]
    fn interrupted_calls_are_repeated() {
        let mut h = Harness::new();
        let peer = h.connect();
        let interrupted = Err(ErrorKind::Interrupted.into());
        peer.borrow_mut().input.push_back(interrupted);
        send(&peer, UPGRADE);
        h.service();
        assert_eq!(h.usage(), (0, 0, 1));
    }

    #[test]
    fn partial_writes_keep_the_byte_stream_intact() {
        let mut h = Harness::new();
        let peer = h.connect_with_room(100);
        send(&peer, UPGRADE);
        h.replay = Some(b"<replay>".to_vec());
        h.service();
        assert_eq!(
            h.connections.usage().pending_bytes,
            RESPONSE_BYTES - 100 + 8
        );
        let mut expected = b"<replay>".to_vec();
        for index in 0..2000 {
            let message = format!("<message {index} {}>", "x".repeat(index % 300));
            // The socket takes less, more, or none of it. On average it
            // keeps up, so the client stays within its bound.
            peer.borrow_mut().room = [0, 700, 13, 401][index % 4];
            h.connections.broadcast(message.as_bytes());
            expected.extend_from_slice(message.as_bytes());
            assert!(h.connections.usage().pending_bytes <= MAX_CLIENT_PENDING_BYTES);
        }
        peer.borrow_mut().room = usize::MAX;
        h.service();
        assert_eq!(h.connections.usage().pending_bytes, 0);
        assert!(messages(&peer) == expected);
    }

    #[test]
    fn a_slow_client_is_closed_at_the_exact_bound_without_delaying_others() {
        let mut h = Harness::new();
        let slow = h.connect_with_room(0);
        send(&slow, UPGRADE);
        h.service();
        // The unsent 101 response counts.
        assert_eq!(h.connections.usage().pending_bytes, RESPONSE_BYTES);
        let fast = h.request(UPGRADE);
        let filler = vec![b'x'; MAX_CLIENT_PENDING_BYTES - RESPONSE_BYTES - 1233];
        h.connections.broadcast(&filler);
        h.connections.broadcast(&[b'y'; 1233]);
        assert_eq!(
            h.connections.usage().pending_bytes,
            MAX_CLIENT_PENDING_BYTES
        );
        let State::Open { output } = &h.connections.records[0].state else {
            panic!("the slow client is still open");
        };
        assert_eq!(output.buffer.capacity(), MAX_CLIENT_PENDING_BYTES);
        assert!(!is_closed(&slow));

        h.connections.broadcast(b"z");
        assert!(is_closed(&slow));
        assert_eq!(slow.borrow().output, b"");
        assert_eq!(h.usage(), (0, 0, 1));
        assert_eq!(h.connections.usage().pending_bytes, 0);
        assert_eq!(messages(&fast).len(), filler.len() + 1233 + 1);
    }

    #[test]
    fn output_allocations_never_exceed_the_bound() {
        let mut h = Harness::new();
        let peer = h.connect_with_room(0);
        send(&peer, UPGRADE);
        h.service();
        for index in 0..5000 {
            // Leaves the queue partly sent, so it has to be compacted.
            peer.borrow_mut().room = 1000 + index % 7;
            h.connections.broadcast(&[b'x'; 1003]);
            let State::Open { output } = &h.connections.records[0].state else {
                panic!("the client keeps up");
            };
            assert_eq!(output.buffer.capacity(), MAX_CLIENT_PENDING_BYTES);
        }
        assert!(!is_closed(&peer));
    }

    /// Repeated attempts of every kind leave nothing behind: a stream is
    /// alive exactly as long as its record.
    #[test]
    fn repeated_attempts_accumulate_nothing() {
        let mut h = Harness::new();
        let mut peers: Vec<Handle> = Vec::new();
        for index in 0..10_000 {
            let peer = h.connect_with_room([usize::MAX, 0][index % 2]);
            match index % 5 {
                0 => send(&peer, UPGRADE),
                1 | 2 => send(&peer, b"\r\n\r\n"),
                3 => end_input(&peer),
                _ => {}
            }
            peers.push(peer);
            if index % 3 == 0 {
                h.connections.broadcast(&[b'x'; 1233]);
                h.advance(7 * MS);
            }
            peers.retain(|peer| !is_closed(peer));
            let (handshaking, rejecting, open) = h.usage();
            assert_eq!(peers.len(), handshaking + rejecting + open);
        }
        h.connections = Connections::new();
        assert!(peers.iter().all(is_closed));
    }
}
