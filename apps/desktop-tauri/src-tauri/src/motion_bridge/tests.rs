//! The bridge over real loopback sockets at its real endpoint, and the checks
//! of who may use it in the application. Its use by the native runtime is
//! tested in `native_runtime/supervisor/tests/obs_output.rs`.
//!
//! Everything timing-dependent (partial writes, capacity races, deadlines) is
//! covered with fake streams in `connections`. Waiting here is always for an
//! observed condition with a generous limit, never for a fixed time.

use super::bridge::{BridgePhase, ENDPOINT};
use super::connections::{ConnectionUsage, HANDSHAKE_TIMEOUT, MAX_OPEN_CLIENTS, REJECT_LINGER};
use super::handshake::Rejection;
use super::publication::PublishError;
use super::*;
use crate::native_runtime::MotionFrameVersion::{self, V1, V2};
use crate::native_runtime::{parse_native_line, NativeMotionFrame, NativeRuntime};
use std::io::{self, BufRead, ErrorKind, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

const LIMIT: Duration = Duration::from_secs(10);

/// Tests that use the one fixed port run one at a time.
pub fn port_lock() -> MutexGuard<'static, ()> {
    static PORT: Mutex<()> = Mutex::new(());
    PORT.lock().unwrap_or_else(PoisonError::into_inner)
}

pub fn v1_line(timestamp_ms: f64) -> String {
    format!(
        r#"{{"schemaVersion":1,"timestampMs":{timestamp_ms:?},"source":"native","tracking":{{"status":"tracking","confidence":0.875}},"face":{{"position":{{"x":0.1,"y":-0.2,"z":0.3}},"rotation":{{"pitch":1.5,"yaw":-2.25,"roll":0.0}}}},"eyes":{{"leftOpen":0.9,"rightOpen":0.8,"gaze":{{"x":0.05,"y":-0.05}}}},"mouth":{{"open":0.25,"smile":0.5}}}}"#
    )
}

pub fn v2_line(timestamp_ms: f64) -> String {
    let body = r#","upperBody":{"state":"partial","observationId":7,"ageMs":33,"parts":{"shoulderLine":{"x":0.6,"y":0.0,"z":0.8}}}}"#;
    let face = v1_line(timestamp_ms).replacen(":1,", ":2,", 1);
    format!("{}{body}", face.strip_suffix('}').unwrap())
}

pub fn frame(version: MotionFrameVersion, timestamp_ms: f64) -> NativeMotionFrame {
    let line = match version {
        V1 => v1_line(timestamp_ms),
        V2 => v2_line(timestamp_ms),
    };
    parse_native_line(&line, version).unwrap()
}

/// Whether anything accepts connections at the endpoint. Windows retries a
/// refused connection for longer than this waits; that is a "no" as well.
pub fn is_listening() -> bool {
    TcpStream::connect_timeout(&ENDPOINT.into(), Duration::from_millis(300)).is_ok()
}

fn wait_until(what: &str, mut condition: impl FnMut() -> bool) {
    let deadline = Instant::now() + LIMIT;
    while !condition() {
        assert!(Instant::now() < deadline, "timed out: {what}");
        std::thread::sleep(Duration::from_millis(1));
    }
}

pub struct Client(TcpStream);

impl Client {
    fn connect() -> Self {
        let stream = TcpStream::connect(ENDPOINT).unwrap();
        stream.set_read_timeout(Some(LIMIT)).unwrap();
        stream.set_nodelay(true).unwrap();
        Self(stream)
    }

    fn send(&mut self, bytes: &[u8]) {
        self.0.write_all(bytes).unwrap();
    }

    fn receive(&mut self, count: usize) -> Vec<u8> {
        let mut bytes = vec![0; count];
        self.0.read_exact(&mut bytes).unwrap();
        bytes
    }

    /// The next message: final, text, unmasked.
    pub fn message(&mut self) -> String {
        let header = self.receive(2);
        assert_eq!(header[0], 0x81);
        let length = match header[1] {
            126 => usize::from(u16::from_be_bytes(self.receive(2).try_into().unwrap())),
            short => {
                assert!(short < 126, "unmasked and at most 16 bits long");
                usize::from(short)
            }
        };
        String::from_utf8(self.receive(length)).unwrap()
    }

    /// Everything until the bridge closes the connection.
    fn rest(&mut self) -> Vec<u8> {
        let mut bytes = Vec::new();
        match self.0.read_to_end(&mut bytes) {
            Ok(_) => bytes,
            Err(error) => {
                let closed = matches!(
                    error.kind(),
                    ErrorKind::ConnectionReset | ErrorKind::ConnectionAborted
                );
                assert!(closed, "the connection is still open: {error}");
                bytes
            }
        }
    }

    pub fn is_closed(&mut self) -> bool {
        self.rest().is_empty()
    }

    /// Waits for the end of the connection, whatever was sent before it.
    pub fn closed_after_any_messages(&mut self) {
        self.rest();
    }
}

const REQUEST: &str = "GET /motion HTTP/1.1\r\nHost: 127.0.0.1:45731\r\n\
    Upgrade: websocket\r\nConnection: Upgrade\r\n\
    Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n";

fn assert_upgraded(response: Vec<u8>) {
    let response = String::from_utf8(response).unwrap();
    assert!(response.starts_with("HTTP/1.1 101 "), "{response}");
    assert!(response.ends_with("\r\nSec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n\r\n"));
}

pub fn upgraded_client() -> Client {
    let mut client = Client::connect();
    client.send(REQUEST.as_bytes());
    assert_upgraded(client.receive(129));
    client
}

fn time_left(deadline: Instant) -> io::Result<Duration> {
    match deadline.saturating_duration_since(Instant::now()) {
        Duration::ZERO => Err(ErrorKind::TimedOut.into()),
        left => Ok(left),
    }
}

/// A non-blocking stream whose calls wait until the deadline and no longer.
/// Whatever ends later has timed out, also if it succeeded.
struct Until(TcpStream, Instant);

impl Until {
    fn wait<T>(&self, mut call: impl FnMut(&TcpStream) -> io::Result<T>) -> io::Result<T> {
        loop {
            let result = call(&self.0);
            time_left(self.1)?;
            match result {
                Err(error) if error.kind() == ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(1));
                }
                result => return result,
            }
        }
    }
}

impl Read for Until {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        self.wait(|mut stream| stream.read(buffer))
    }
}

impl Write for Until {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.wait(|mut stream| stream.write(bytes))
    }

    fn flush(&mut self) -> io::Result<()> {
        self.0.flush()
    }
}

/// One attempt. Returns what fails before the first byte of the response. From
/// there on the response has to be complete, as for `upgraded_client`.
fn try_upgrade(deadline: Instant) -> io::Result<()> {
    let stream = TcpStream::connect_timeout(&ENDPOINT.into(), time_left(deadline)?)?;
    time_left(deadline)?;
    stream.set_nonblocking(true)?;
    let mut stream = Until(stream, deadline);
    stream.write_all(REQUEST.as_bytes())?;
    let mut response = vec![0; 129];
    let (first, rest) = response.split_at_mut(1);
    stream.read_exact(first)?;
    stream.read_exact(rest).expect("a complete response");
    assert_upgraded(response);
    Ok(())
}

/// Attempts upgrades until one succeeds, all by the same deadline. Only a
/// connection that was closed without an answer, as beyond the capacity, is
/// followed by another attempt.
fn upgrade_by(deadline: Instant) {
    while let Err(error) = try_upgrade(deadline) {
        let closed = matches!(
            error.kind(),
            ErrorKind::ConnectionReset
                | ErrorKind::ConnectionAborted
                | ErrorKind::BrokenPipe
                | ErrorKind::UnexpectedEof
        );
        assert!(closed, "no upgrade: {error:?}");
        std::thread::sleep(Duration::from_millis(1));
    }
}

fn assert_frame(message: &str, expected: &NativeMotionFrame) {
    assert_eq!(
        parse_native_line(message, expected.version()),
        Ok(*expected)
    );
}

#[test]
fn only_a_start_opens_the_port_and_only_on_ipv4_loopback() {
    let _port = port_lock();
    let bridge = MotionBridge::new();
    assert_eq!(bridge.status().phase, BridgePhase::Inactive);
    assert!(!is_listening());
    let session = bridge.start().unwrap();
    assert!(is_listening());
    // A wildcard listener would accept this loopback address as well.
    let other = "127.0.0.2:45731".parse().unwrap();
    assert!(TcpStream::connect_timeout(&other, Duration::from_millis(300)).is_err());
    let ipv6 = "[::1]:45731".parse().unwrap();
    assert!(TcpStream::connect_timeout(&ipv6, Duration::from_millis(300)).is_err());
    assert_eq!(bridge.end(&session), CleanupOutcome::Released);
    assert!(!is_listening());
}

#[test]
fn an_occupied_port_fails_and_leaves_its_owner_alone() {
    let _port = port_lock();
    let owner = TcpListener::bind(ENDPOINT).unwrap();
    let bridge = MotionBridge::new();
    assert_eq!(bridge.start().map(|_| ()), Err(StartError::PortInUse));
    assert_eq!(bridge.status().phase, BridgePhase::Inactive);
    let client = TcpStream::connect(ENDPOINT).unwrap();
    let (_, address) = owner.accept().unwrap();
    assert_eq!(address, client.local_addr().unwrap());
    drop((owner, client));

    let session = bridge.start().unwrap();
    let mut client = upgraded_client();
    let second = MotionBridge::new();
    assert_eq!(second.start().map(|_| ()), Err(StartError::PortInUse));
    drop(second);
    session.publish(&frame(V1, 1.0)).unwrap();
    assert_frame(&client.message(), &frame(V1, 1.0));
}

#[test]
fn a_new_v1_client_gets_the_latest_frame_and_a_new_v2_client_waits() {
    let _port = port_lock();
    let bridge = MotionBridge::new();
    for version in [V1, V2] {
        let session = bridge.start().unwrap();
        let mut early = upgraded_client();
        for timestamp in [1.0, 2.0] {
            session.publish(&frame(version, timestamp)).unwrap();
            assert_frame(&early.message(), &frame(version, timestamp));
        }
        let mut late = upgraded_client();
        if version == V1 {
            assert_frame(&late.message(), &frame(V1, 2.0));
        }
        // For v2 this is the first message, so nothing was replayed.
        session.publish(&frame(version, 3.0)).unwrap();
        assert_frame(&late.message(), &frame(version, 3.0));
        assert_frame(&early.message(), &frame(version, 3.0));
        assert_eq!(bridge.status().frames_published, 3);
        assert_eq!(bridge.end(&session), CleanupOutcome::Released);
    }
}

#[test]
fn a_refused_frame_reaches_nobody_and_changes_nothing() {
    let _port = port_lock();
    let bridge = MotionBridge::new();
    let session = bridge.start().unwrap();
    let mut client = upgraded_client();
    session.publish(&frame(V1, 10.0)).unwrap();
    for (refused, error) in [
        (frame(V1, 10.0), PublishError::TimestampNotIncreasing),
        (frame(V1, 9.0), PublishError::TimestampNotIncreasing),
        (frame(V2, 11.0), PublishError::VersionMismatch),
    ] {
        assert_eq!(session.publish(&refused), Err(error));
    }
    assert_eq!(bridge.status().frames_published, 1);
    assert_frame(&upgraded_client().message(), &frame(V1, 10.0));
    session.publish(&frame(V1, 10.5)).unwrap();
    assert_frame(&client.message(), &frame(V1, 10.0));
    assert_frame(&client.message(), &frame(V1, 10.5));
}

#[test]
fn refusals_are_sent_completely_and_the_connection_ends() {
    let _port = port_lock();
    let bridge = MotionBridge::new();
    let session = bridge.start().unwrap();
    session.publish(&frame(V1, 1.0)).unwrap();
    let foreign = |from: &str, to: &str| REQUEST.replacen(from, to, 1);
    for (request, rejection) in [
        (foreign("127.0.0.1", "0.0.0.0"), Rejection::BadRequest),
        (
            foreign("Upgrade:", "Origin: null\r\nUpgrade:"),
            Rejection::Forbidden,
        ),
        (foreign("/motion", "/"), Rejection::NotFound),
        (foreign("websocket", "h2c"), Rejection::UpgradeRequired),
        ("x".repeat(20_000), Rejection::BadRequest),
    ] {
        let mut client = Client::connect();
        client.send(request.as_bytes());
        assert_eq!(client.rest(), rejection.response(), "{rejection:?}");
    }
    let _open: Vec<_> = (0..MAX_OPEN_CLIENTS).map(|_| upgraded_client()).collect();
    let mut extra = Client::connect();
    extra.send(REQUEST.as_bytes());
    assert_eq!(extra.rest(), Rejection::ServiceUnavailable.response());
    assert_eq!(bridge.status().connections.open, MAX_OPEN_CLIENTS);
}

/// The two deadlines in real time, for peers that do nothing at all.
#[test]
fn silent_peers_are_closed_by_the_deadlines() {
    let _port = port_lock();
    let bridge = MotionBridge::new();
    bridge.start().unwrap();
    let began = Instant::now();
    let mut silent = Client::connect();
    let mut refused = Client::connect();
    refused.send(b"\r\n\r\n");
    let response = Rejection::NotFound.response();
    assert_eq!(refused.receive(response.len()), response);
    let connections = || bridge.status().connections;
    wait_until("the end of the linger", || connections().rejecting == 0);
    assert!(began.elapsed() >= REJECT_LINGER);
    assert_eq!(connections().handshaking, 1);
    assert!(silent.is_closed());
    assert!(began.elapsed() >= HANDSHAKE_TIMEOUT);
    assert_eq!(connections(), ConnectionUsage::default());
}

#[test]
fn client_data_after_the_upgrade_closes_only_that_client() {
    let _port = port_lock();
    let bridge = MotionBridge::new();
    let session = bridge.start().unwrap();
    let (mut talking, mut quiet) = (upgraded_client(), upgraded_client());
    talking.send(b"\x81\x85\0\0\0\0hello");
    assert!(talking.is_closed());
    session.publish(&frame(V2, 1.0)).unwrap();
    assert_frame(&quiet.message(), &frame(V2, 1.0));
    assert_eq!(bridge.status().connections.open, 1);
}

/// Publishes in lockstep with one reading client until the other one, which
/// never reads, has filled the system's buffers and its own bound.
#[test]
fn a_client_that_never_reads_is_dropped_while_another_one_misses_nothing() {
    let _port = port_lock();
    let bridge = MotionBridge::new();
    let session = bridge.start().unwrap();
    let stalled = upgraded_client();
    let mut reading = upgraded_client();
    let mut timestamp = 0.0;
    while bridge.status().connections.open == 2 {
        timestamp += 1.0;
        assert!(timestamp < 200_000.0, "the stalled client was never closed");
        session.publish(&frame(V2, timestamp)).unwrap();
        assert_frame(&reading.message(), &frame(V2, timestamp));
    }
    session.publish(&frame(V2, timestamp + 1.0)).unwrap();
    assert_frame(&reading.message(), &frame(V2, timestamp + 1.0));
    drop(stalled);
}

#[test]
fn an_end_closes_every_connection_without_the_peers() {
    let _port = port_lock();
    let bridge = MotionBridge::new();
    let session = bridge.start().unwrap();
    let mut open = upgraded_client();
    let mut slow = upgraded_client();
    let mut handshaking = Client::connect();
    let mut refused = Client::connect();
    refused.send(b"\r\n\r\n");
    refused.receive(Rejection::NotFound.response().len());
    // `slow` has unsent output at the end.
    let mut timestamp = 0.0;
    while bridge.status().connections.pending_bytes == 0 {
        timestamp += 1.0;
        session.publish(&frame(V1, timestamp)).unwrap();
        open.message();
    }
    wait_until("all four records", || {
        let usage = bridge.status().connections;
        (usage.handshaking, usage.rejecting, usage.open) == (1, 1, 2)
    });

    let began = Instant::now();
    assert_eq!(bridge.end(&session), CleanupOutcome::Released);
    assert!(began.elapsed() < Duration::from_secs(1));
    assert_eq!(bridge.status().connections, ConnectionUsage::default());
    assert!(open.is_closed() && handshaking.is_closed() && refused.is_closed());
    // What the system had already taken may still arrive, then the end.
    slow.rest();
    assert!(!is_listening());

    // Repeated ends change nothing.
    assert_eq!(bridge.end(&session), CleanupOutcome::Released);
    assert_eq!(bridge.shutdown(), CleanupOutcome::Released);
    assert_eq!(bridge.status().phase, BridgePhase::Inactive);
}

#[test]
fn a_restart_begins_without_anything_of_the_earlier_session() {
    let _port = port_lock();
    let bridge = MotionBridge::new();
    let first = bridge.start().unwrap();
    assert_eq!(bridge.start().map(|_| ()), Err(StartError::SessionActive));
    first.publish(&frame(V1, 1000.0)).unwrap();
    let mut old_client = upgraded_client();
    assert_frame(&old_client.message(), &frame(V1, 1000.0));
    assert_eq!(bridge.end(&first), CleanupOutcome::Released);

    // The other version and an earlier timestamp are fine in a new session.
    let second = bridge.start().unwrap();
    assert!(second.generation() > first.generation());
    let mut client = upgraded_client();
    let old = first.clone();
    for session in [&first, &old] {
        assert_eq!(
            session.publish(&frame(V2, 2000.0)),
            Err(PublishError::SessionRetired)
        );
    }
    // Neither a late end of the first session nor its frame has an effect.
    assert_eq!(bridge.end(&first), CleanupOutcome::Released);
    second.publish(&frame(V2, 1.0)).unwrap();
    assert_frame(&client.message(), &frame(V2, 1.0));
    assert!(old_client.is_closed());
    assert_eq!(bridge.status().generation, Some(second.generation()));
}

/// Cycles with peers that never close: every generation has the whole
/// capacity, and the ended ones hold none.
#[test]
fn restarts_neither_multiply_nor_lose_capacity() {
    let _port = port_lock();
    let bridge = MotionBridge::new();
    let mut uncooperative = Vec::new();
    for cycle in 1..=25 {
        let session = bridge.start().unwrap();
        assert_eq!(session.generation(), cycle);
        assert_eq!(bridge.status().connections, ConnectionUsage::default());
        uncooperative.extend((0..MAX_OPEN_CLIENTS).map(|_| upgraded_client()));
        assert_eq!(bridge.status().connections.open, MAX_OPEN_CLIENTS);
        uncooperative.push(Client::connect());
        session.publish(&frame(V1, 1.0)).unwrap();
        assert_eq!(bridge.end(&session), CleanupOutcome::Released);
        assert_eq!(bridge.status().connections, ConnectionUsage::default());
    }
}

/// Sessions end while their producer still publishes. Each session's frames
/// carry its number; no client ever gets one of another session.
#[test]
fn concurrent_publication_never_crosses_sessions() {
    let _port = port_lock();
    let bridge = MotionBridge::new();
    std::thread::scope(|scope| {
        for number in 1..=30u32 {
            let session = bridge.start().unwrap();
            let own = f64::from(number);
            scope.spawn(move || {
                let mut frame = frame(V1, 0.0);
                frame.tracking.confidence = own;
                while session.publish(&frame).is_ok() {
                    frame.timestamp_ms += 1.0;
                    std::thread::yield_now();
                }
                // Once refused, always refused.
                frame.timestamp_ms += 1.0;
                assert_eq!(session.publish(&frame), Err(PublishError::SessionRetired));
            });
            let mut client = upgraded_client();
            for _ in 0..5 {
                let message = parse_native_line(&client.message(), V1).unwrap();
                assert_eq!(message.tracking.confidence, own);
            }
            assert_eq!(bridge.shutdown(), CleanupOutcome::Released);
        }
    });
}

#[test]
fn a_connection_flood_leaves_the_bridge_usable() {
    let _port = port_lock();
    let bridge = MotionBridge::new();
    let session = bridge.start().unwrap();
    let mut client = upgraded_client();
    for round in 0..10 {
        let flood: Vec<_> = (0..60).map(|_| Client::connect()).collect();
        session.publish(&frame(V2, f64::from(round))).unwrap();
        assert_frame(&client.message(), &frame(V2, f64::from(round)));
        let usage = bridge.status().connections;
        assert!(usage.handshaking <= 8 && usage.open == 1);
        drop(flood);
    }
    wait_until("the end of the flood", || {
        bridge.status().connections.handshaking == 0
    });
    // Closed connections may still be in the system's backlog. A client that
    // is queued behind them can be refused like one of the flood.
    upgrade_by(Instant::now() + LIMIT);
}

#[test]
fn dropping_the_bridge_ends_its_session() {
    let _port = port_lock();
    let bridge = MotionBridge::new();
    let session = bridge.start().unwrap();
    let mut client = upgraded_client();
    drop(bridge);
    assert!(client.is_closed());
    assert!(!is_listening());
    assert_eq!(
        session.publish(&frame(V1, 1.0)),
        Err(PublishError::SessionRetired)
    );
}

fn source_files(directory: &std::path::Path, files: &mut Vec<(String, String)>) {
    for entry in std::fs::read_dir(directory).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            source_files(&path, files);
        } else {
            let text = std::fs::read_to_string(&path).unwrap();
            files.push((
                path.to_string_lossy().replace('\\', "/"),
                text.replace("\r\n", "\n"),
            ));
        }
    }
}

/// Production code without comments. Test modules are the last item of a file.
fn production_code(text: &str) -> String {
    let code = text.split("#[cfg(test)]\nmod tests {").next().unwrap();
    code.lines()
        .filter(|line| !line.trim_start().starts_with("//"))
        .map(|line| format!("{line}\n"))
        .collect()
}

/// The production code of LVK Studio creates one bridge, in the native
/// runtime, which starts it in one place; the application creates one native
/// runtime. Nothing else listens, and nothing at all connects to anywhere.
#[test]
fn the_native_runtime_is_the_only_owner_and_user_of_the_bridge() {
    let source = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut files = Vec::new();
    source_files(&source, &mut files);
    files.sort();
    let files: Vec<_> = files
        .iter()
        .map(|(path, text)| (path.rsplit_once("/src/").unwrap().1, production_code(text)))
        .filter(|(path, _)| !path.contains("/tests") && !path.ends_with("_tests.rs"))
        .collect();
    assert!(files.len() > 20);
    let uses = |pattern: &str| -> Vec<(&str, usize)> {
        files
            .iter()
            .map(|(path, code)| (*path, code.matches(pattern).count()))
            .filter(|(_, count)| *count > 0)
            .collect()
    };
    let supervisor = "native_runtime/supervisor.rs";
    assert_eq!(uses("MotionBridge::new()"), [(supervisor, 1)]);
    assert_eq!(uses("MotionBridge::default()"), []);
    assert_eq!(uses("bridge.start("), [(supervisor, 1)]);
    assert_eq!(uses("bridge.end("), [(supervisor, 1)]);
    assert_eq!(
        uses(".publish("),
        [("motion_bridge/bridge.rs", 1), (supervisor, 1)]
    );
    assert_eq!(uses("NativeRuntime::production()"), [("lib.rs", 1)]);
    assert_eq!(uses("TcpListener::bind("), [("motion_bridge/bridge.rs", 1)]);
    for forbidden in [
        "TcpStream::connect",
        "UdpSocket",
        "UnixStream",
        "UnixListener",
    ] {
        assert_eq!(uses(forbidden), [], "{forbidden}");
    }
    for (path, code) in &files {
        let in_bridge = path.starts_with("motion_bridge/");
        assert!(in_bridge || !code.contains("std::net"), "{path}");
        for output in ["println!", "eprint", "dbg!"] {
            assert!(!in_bridge || !code.contains(output), "{path}: {output}");
        }
    }
}

/// The state that LVK Studio creates at startup opens no port, and ending it
/// does not either.
#[test]
fn application_startup_state_opens_no_port() {
    let _port = port_lock();
    let runtime = NativeRuntime::production();
    let _snapshot = runtime.snapshot();
    assert!(!is_listening());
    runtime.stop();
    assert!(!is_listening());
    assert_eq!(
        runtime.shutdown(),
        crate::native_runtime::ShutdownOutcome::Released
    );
}

/// Tracking with the real Native Core opens no port without the OBS output.
#[test]
#[ignore = "needs a native/tracker-core build"]
fn real_native_core_tracking_opens_no_port() {
    let _port = port_lock();
    let runtime = NativeRuntime::repository_dummy();
    runtime.start();
    wait_until("frames of the real Native Core", || {
        let snapshot = runtime.snapshot();
        assert!(snapshot.error.is_none(), "{snapshot:?}");
        snapshot.frames_accepted > 10
    });
    assert!(!is_listening());
    assert_eq!(
        runtime.shutdown(),
        crate::native_runtime::ShutdownOutcome::Released
    );
}

/// Not a test of its own: a bridge controlled over stdin and stdout, for
/// `tools/check-tauri-motion-bridge.mjs`. Every answer is one line that
/// starts with `@@`; the test harness may print before it.
#[test]
#[ignore = "started by tools/check-tauri-motion-bridge.mjs"]
fn compatibility_fixture() {
    let _port = port_lock();
    let bridge = MotionBridge::new();
    let mut session = None;
    println!("\n@@ready");
    for line in std::io::stdin().lock().lines() {
        let line = line.unwrap();
        let (command, argument) = line.split_once(' ').unwrap_or((&line, ""));
        let answer = match command {
            "start" => match bridge.start() {
                Ok(started) => {
                    let generation = started.generation();
                    session = Some(started);
                    format!("started {generation}")
                }
                Err(error) => format!("refused {error:?}"),
            },
            "v1" | "v2" => {
                let version = if command == "v1" { V1 } else { V2 };
                match (parse_native_line(argument, version), &session) {
                    (Err(reason), _) => format!("invalid {reason:?}"),
                    (Ok(_), None) => "refused NoSession".into(),
                    (Ok(frame), Some(session)) => match session.publish(&frame) {
                        Ok(()) => "published".into(),
                        Err(error) => format!("refused {error:?}"),
                    },
                }
            }
            "stop" => format!("stopped {:?}", bridge.shutdown()),
            "status" => {
                let status = bridge.status();
                let usage = status.connections;
                format!(
                    "status {:?} handshaking={} rejecting={} open={} published={}",
                    status.phase,
                    usage.handshaking,
                    usage.rejecting,
                    usage.open,
                    status.frames_published
                )
            }
            _ => "unknown".into(),
        };
        println!("@@{answer}");
    }
}
