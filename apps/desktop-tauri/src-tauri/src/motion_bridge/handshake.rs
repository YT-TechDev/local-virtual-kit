//! The opening handshake: one bounded request, the Host and Origin policy,
//! and fixed responses (`docs/MOTION_PROTOCOL.md` §10.12).
//!
//! The Host and Origin policy is that of the standalone bridge
//! (`tools/motion-ws-bridge.mjs`), and both are checked with the same vectors
//! (`tools/motion-ws-origin-policy-cases.mjs`). Neither checks the HTTP
//! version, `Sec-WebSocket-Version`, or the form of `Sec-WebSocket-Key`.

use base64::{engine::general_purpose::STANDARD, Engine};
use sha1::{Digest, Sha1};

/// Maximum bytes of the first data chunk, which must be the whole request.
pub const MAX_HANDSHAKE_BYTES: usize = 4096;

const PATH: &str = "/motion";
const WS_GUID: &str = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

// Exact strings: no case folding, URL normalization, or partial match.
const ALLOWED_HOSTS: [&str; 2] = ["127.0.0.1:45731", "localhost:45731"];
const ALLOWED_ORIGINS: [&str; 2] = ["http://localhost:5173", "http://127.0.0.1:5173"];

/// Why a handshake is refused. Each has one constant response, so nothing of
/// a request can be reflected.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Rejection {
    BadRequest,
    Forbidden,
    NotFound,
    UpgradeRequired,
    ServiceUnavailable,
}

macro_rules! rejection_response {
    ($status:literal, $length:literal, $body:literal) => {
        concat!(
            "HTTP/1.1 ",
            $status,
            "\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ",
            $length,
            "\r\n\r\n",
            $body
        )
        .as_bytes()
    };
}

impl Rejection {
    pub const fn response(self) -> &'static [u8] {
        match self {
            Self::BadRequest => rejection_response!("400 Bad Request", 12, "Bad Request\n"),
            Self::Forbidden => rejection_response!("403 Forbidden", 10, "Forbidden\n"),
            Self::NotFound => rejection_response!("404 Not Found", 10, "Not Found\n"),
            Self::UpgradeRequired => {
                rejection_response!("426 Upgrade Required", 17, "Upgrade Required\n")
            }
            Self::ServiceUnavailable => {
                rejection_response!("503 Service Unavailable", 20, "Service Unavailable\n")
            }
        }
    }
}

/// A request that passed every check of [`evaluate`].
#[derive(Debug, PartialEq, Eq)]
pub struct Upgrade {
    key: String,
}

impl Upgrade {
    /// The `101` response. Its length does not depend on the request.
    pub fn response(&self) -> Vec<u8> {
        let mut hash = Sha1::new();
        hash.update(self.key.as_bytes());
        hash.update(WS_GUID.as_bytes());
        let accept = STANDARD.encode(hash.finalize());
        format!(
            "HTTP/1.1 101 Switching Protocols\r\n\
             Upgrade: websocket\r\n\
             Connection: Upgrade\r\n\
             Sec-WebSocket-Accept: {accept}\r\n\
             \r\n"
        )
        .into_bytes()
    }
}

/// Decides on the first data chunk of a connection. The first matching rule
/// wins; the caller adds the last one, `503` for a missing Open slot.
///
/// 1. Over 4096 bytes, no header terminator, or a malformed header line: 400.
/// 2. A second `Host` or `Origin` line: 400.
/// 3. Another method or path: 404.
/// 4. Not a WebSocket upgrade: 426.
/// 5. `Host` missing, empty, or not allowlisted: 400.
/// 6. `Origin` present and not allowlisted: 403. Without one, the client is
///    not a browser page and is allowed.
pub fn evaluate(chunk: &[u8]) -> Result<Upgrade, Rejection> {
    if chunk.len() > MAX_HANDSHAKE_BYTES {
        return Err(Rejection::BadRequest);
    }
    let text = String::from_utf8_lossy(chunk);
    let request = Request::parse(&text).ok_or(Rejection::BadRequest)?;
    if request.duplicate_policy_header {
        return Err(Rejection::BadRequest);
    }
    if request.method != "GET" || request.path != Some(PATH) {
        return Err(Rejection::NotFound);
    }
    let names = |value: Option<&str>, token: &str| {
        value.is_some_and(|value| value.to_lowercase().contains(token))
    };
    let key = trim_like_js(request.key.unwrap_or_default());
    if !names(request.upgrade, "websocket")
        || !names(request.connection, "upgrade")
        || key.is_empty()
    {
        return Err(Rejection::UpgradeRequired);
    }
    if !request
        .host
        .is_some_and(|host| ALLOWED_HOSTS.contains(&host))
    {
        return Err(Rejection::BadRequest);
    }
    if request
        .origin
        .is_some_and(|origin| !ALLOWED_ORIGINS.contains(&origin))
    {
        return Err(Rejection::Forbidden);
    }
    Ok(Upgrade {
        key: key.to_owned(),
    })
}

#[derive(Default)]
struct Request<'a> {
    method: &'a str,
    path: Option<&'a str>,
    /// A present but empty value stays distinct from an absent header.
    host: Option<&'a str>,
    origin: Option<&'a str>,
    duplicate_policy_header: bool,
    // Of a repeated other header, the last line counts.
    upgrade: Option<&'a str>,
    connection: Option<&'a str>,
    key: Option<&'a str>,
}

impl<'a> Request<'a> {
    /// `None` if the request cannot be read unambiguously. A malformed line
    /// is never skipped, so no policy header can hide behind one. Bytes after
    /// the header terminator are ignored.
    fn parse(text: &'a str) -> Option<Self> {
        let head = &text[..text.find("\r\n\r\n")?];
        let mut lines = head.split("\r\n");
        let bare_line_end = |line: &str| line.contains(['\r', '\n']);
        let request_line = lines.next().filter(|line| !bare_line_end(line))?;
        let mut parts = request_line.split(' ');
        let mut request = Self {
            method: parts.next().unwrap_or_default(),
            path: parts.next(),
            ..Self::default()
        };
        for line in lines {
            if bare_line_end(line) {
                return None;
            }
            let (name, value) = line.split_once(':')?;
            if !is_token(name) {
                return None;
            }
            match name.to_ascii_lowercase().as_str() {
                "host" => {
                    request.duplicate_policy_header |= !store_once(&mut request.host, value);
                }
                "origin" => {
                    request.duplicate_policy_header |= !store_once(&mut request.origin, value);
                }
                "upgrade" => request.upgrade = Some(value),
                "connection" => request.connection = Some(value),
                "sec-websocket-key" => request.key = Some(value),
                _ => {}
            }
        }
        Some(request)
    }
}

/// Stores the value of a policy header without its HTTP optional whitespace
/// (only SP and HTAB), or returns `false` if an earlier line has set it.
fn store_once<'a>(field: &mut Option<&'a str>, value: &'a str) -> bool {
    let first = field.is_none();
    field.get_or_insert(value.trim_matches([' ', '\t']));
    first
}

/// An RFC 9110 field name: no whitespace before the colon, no folded line, no
/// empty or non-ASCII name.
fn is_token(name: &str) -> bool {
    !name.is_empty()
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&byte))
}

/// `String.prototype.trim`, which the reference applies to the key.
fn trim_like_js(value: &str) -> &str {
    value.trim_matches(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The key and accept value of RFC 6455 §1.3.
    const KEY: &str = "dGhlIHNhbXBsZSBub25jZQ==";
    const ACCEPT: &str = "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=";

    fn request(lines: &[&str]) -> String {
        request_to("GET /motion HTTP/1.1", lines)
    }

    fn request_to(request_line: &str, lines: &[&str]) -> String {
        let mut text = format!("{request_line}\r\n");
        for line in lines {
            text.push_str(line);
            text.push_str("\r\n");
        }
        text + &format!(
            "Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {KEY}\r\n\r\n"
        )
    }

    fn outcome(text: &str) -> Result<(), Rejection> {
        evaluate(text.as_bytes()).map(|_| ())
    }

    const HOST: &str = "Host: 127.0.0.1:45731";
    const BAD: Result<(), Rejection> = Err(Rejection::BadRequest);
    const FORBIDDEN: Result<(), Rejection> = Err(Rejection::Forbidden);

    #[test]
    fn the_accept_value_is_the_one_of_the_standard() {
        let upgrade = evaluate(request(&[HOST]).as_bytes()).unwrap();
        let response = String::from_utf8(upgrade.response()).unwrap();
        assert_eq!(
            response,
            format!(
                "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n\
                 Connection: Upgrade\r\nSec-WebSocket-Accept: {ACCEPT}\r\n\r\n"
            )
        );
        assert_eq!(response.len(), 129);
    }

    #[test]
    fn rejections_are_fixed_and_bounded() {
        for (rejection, status, body) in [
            (Rejection::BadRequest, "400 Bad Request", "Bad Request\n"),
            (Rejection::Forbidden, "403 Forbidden", "Forbidden\n"),
            (Rejection::NotFound, "404 Not Found", "Not Found\n"),
            (
                Rejection::UpgradeRequired,
                "426 Upgrade Required",
                "Upgrade Required\n",
            ),
            (
                Rejection::ServiceUnavailable,
                "503 Service Unavailable",
                "Service Unavailable\n",
            ),
        ] {
            let expected = format!(
                "HTTP/1.1 {status}\r\nConnection: close\r\n\
                 Content-Type: text/plain; charset=utf-8\r\n\
                 Content-Length: {}\r\n\r\n{body}",
                body.len()
            );
            assert_eq!(rejection.response(), expected.as_bytes());
            assert!(rejection.response().len() <= 160);
        }
    }

    // The complete policy vectors run against the bridge over real sockets in
    // `tools/check-tauri-motion-bridge.mjs`. These cover each rule once.
    #[test]
    fn the_allowlists_are_exact() {
        for host in ["Host: 127.0.0.1:45731", "hOST:\t localhost:45731 \t"] {
            assert_eq!(outcome(&request(&[host])), Ok(()));
            for origin in [
                "Origin: http://localhost:5173",
                "ORIGIN:http://127.0.0.1:5173",
            ] {
                assert_eq!(outcome(&request(&[host, origin])), Ok(()));
                assert_eq!(outcome(&request(&[origin, host])), Ok(()));
            }
            for origin in [
                "",
                "null",
                "http://localhost:5173/",
                "HTTP://LOCALHOST:5173",
            ] {
                let origin = format!("Origin: {origin}");
                assert_eq!(outcome(&request(&[host, &origin])), FORBIDDEN);
            }
        }
        for host in ["", "localhost", "LOCALHOST:45731", "0.0.0.0:45731"] {
            assert_eq!(outcome(&request(&[&format!("Host: {host}")])), BAD);
        }
        assert_eq!(outcome(&request(&[])), BAD);
        // Only SP and HTAB are optional whitespace.
        assert_eq!(outcome(&request(&["Host: 127.0.0.1:45731\u{a0}"])), BAD);
        assert_eq!(outcome(&request(&["Host: 127.0.0.1:45731\u{b}"])), BAD);
    }

    #[test]
    fn duplicate_and_malformed_policy_headers_are_refused() {
        let origin = "Origin: http://localhost:5173";
        for lines in [
            &[HOST, HOST][..],
            &[HOST, "HOST:"],
            &[HOST, origin, origin],
            &[HOST, "Origin:", origin],
            &["Host : 127.0.0.1:45731"],
            &[HOST, "Origin\t: http://localhost:5173"],
            &[HOST, "no colon"],
            &[HOST, ": empty name"],
            &[HOST, origin, " folded"],
            &[HOST, "X: a\nOrigin: http://attacker.example"],
            &[HOST, "Origin: http://localhost:5173\rX: y"],
            &[HOST, "Or\u{130}gin: http://attacker.example"],
        ] {
            assert_eq!(outcome(&request(lines)), BAD, "{lines:?}");
        }
    }

    #[test]
    fn the_first_matching_rule_wins() {
        let foreign = ["Host: attacker.example", "Origin: http://attacker.example"];
        let elsewhere = "GET /other HTTP/1.1";
        assert_eq!(outcome(&request_to(elsewhere, &[HOST, HOST])), BAD);
        for line in [
            elsewhere,
            "POST /motion HTTP/1.1",
            "get /motion HTTP/1.1",
            "GET /motion?x=1 HTTP/1.1",
            "GET",
            "",
        ] {
            let text = request_to(line, &foreign);
            assert_eq!(outcome(&text), Err(Rejection::NotFound), "{line:?}");
        }
        let plain = "GET /motion HTTP/1.1\r\nHost: attacker.example\r\n\r\n";
        assert_eq!(outcome(plain), Err(Rejection::UpgradeRequired));
        assert_eq!(outcome(&request(&foreign)), BAD);
        assert_eq!(outcome(&request(&[HOST, foreign[1]])), FORBIDDEN);
    }

    #[test]
    fn an_upgrade_needs_its_three_headers() {
        let required = Err(Rejection::UpgradeRequired);
        let with = |upgrade: &str, connection: &str, key: &str| {
            outcome(&format!(
                "GET /motion HTTP/1.1\r\n{HOST}\r\n{upgrade}{connection}{key}\r\n"
            ))
        };
        let (upgrade, connection, key) = (
            "Upgrade: WebSocket\r\n",
            "Connection: keep-alive, Upgrade\r\n",
            "Sec-WebSocket-Key: a\r\n",
        );
        assert_eq!(with(upgrade, connection, key), Ok(()));
        assert_eq!(with("", connection, key), required);
        assert_eq!(with(upgrade, "", key), required);
        assert_eq!(with(upgrade, connection, ""), required);
        assert_eq!(with("Upgrade: h2c\r\n", connection, key), required);
        assert_eq!(with(upgrade, "Connection: close\r\n", key), required);
        // Whitespace only, as the reference trims it.
        let blank = "Sec-WebSocket-Key: \u{a0}\u{feff}\u{3000}\r\n";
        assert_eq!(with(upgrade, connection, blank), required);
    }

    #[test]
    fn the_request_is_one_bounded_chunk() {
        let padded = |total: usize| {
            let empty = request(&[HOST, "X-Pad: "]).len();
            request(&[HOST, &format!("X-Pad: {}", "p".repeat(total - empty))])
        };
        assert_eq!(padded(MAX_HANDSHAKE_BYTES).len(), MAX_HANDSHAKE_BYTES);
        assert_eq!(outcome(&padded(MAX_HANDSHAKE_BYTES)), Ok(()));
        assert_eq!(outcome(&padded(MAX_HANDSHAKE_BYTES + 1)), BAD);
        let text = request(&[HOST]);
        assert_eq!(outcome(&text[..text.len() - 2]), BAD);
        assert_eq!(outcome(""), BAD);
        assert_eq!(outcome("\r\n\r\n"), Err(Rejection::NotFound));
    }
}
