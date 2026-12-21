//! Bounded LF framing of the tracker's MotionFrame stdout stream.
//!
//! The semantics match the Electron producer framer
//! (`apps/desktop/src/main/trackerStdoutFramer.ts`) and the standalone bridge
//! (`docs/MOTION_PROTOCOL.md` §10.11):
//!
//! - LF is the only delimiter. A line holds at most [`MAX_LINE_BYTES`] bytes
//!   before its LF, and a trailing CR counts toward that bound. One trailing
//!   CR is stripped only after the bound check.
//! - The retained carry is one owned, fixed-size allocation. An input chunk
//!   is never retained.
//! - An oversized line is counted once, dropped, and skipped up to the next
//!   LF.
//! - Only a complete line is decoded, with strict UTF-8 validation: a
//!   multibyte sequence split across chunks decodes correctly, and invalid
//!   UTF-8 is counted and dropped, never replaced. A BOM is not stripped, so
//!   a BOM-prefixed frame fails JSON parsing downstream.
//! - Empty and whitespace-only lines are ignored (JavaScript `trim()` rules).
//! - At EOF an incomplete line is counted and dropped, never parsed. A line
//!   already being discarded as oversized is not counted again.
//!
//! The counters are private, saturating integers; raw line content is never
//! stored beyond the carry.

pub const MAX_LINE_BYTES: usize = 2048;

const LF: u8 = b'\n';
const CR: u8 = b'\r';

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct FramerCounters {
    pub overflow_lines: u64,
    pub invalid_utf8_lines: u64,
    pub partial_lines_at_eof: u64,
}

pub struct LineFramer {
    carry: Box<[u8; MAX_LINE_BYTES]>,
    carry_len: usize,
    discarding: bool,
    ended: bool,
    counters: FramerCounters,
}

impl Default for LineFramer {
    fn default() -> Self {
        Self::new()
    }
}

/// Whitespace as JavaScript's `String.prototype.trim` defines it.
fn is_js_whitespace(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
}

/// Decodes one complete line (without its LF and trailing CR) and hands it
/// to `on_line` unless it is invalid UTF-8 or blank.
fn deliver(bytes: &[u8], counters: &mut FramerCounters, on_line: &mut impl FnMut(&str)) {
    match std::str::from_utf8(bytes) {
        Ok(text) => {
            if !text.chars().all(is_js_whitespace) {
                on_line(text);
            }
        }
        Err(_) => counters.invalid_utf8_lines = counters.invalid_utf8_lines.saturating_add(1),
    }
}

impl LineFramer {
    pub fn new() -> Self {
        Self {
            carry: Box::new([0; MAX_LINE_BYTES]),
            carry_len: 0,
            discarding: false,
            ended: false,
            counters: FramerCounters::default(),
        }
    }

    /// Frames one chunk; every complete, valid, nonblank line is handed to
    /// `on_line` exactly once and synchronously. Ignored after [`Self::end`].
    pub fn push(&mut self, chunk: &[u8], mut on_line: impl FnMut(&str)) {
        if self.ended {
            return;
        }
        let mut position = 0;
        while position < chunk.len() {
            let lf = chunk[position..]
                .iter()
                .position(|&byte| byte == LF)
                .map(|offset| position + offset);
            let segment_end = lf.unwrap_or(chunk.len());

            if self.discarding {
                match lf {
                    None => return,
                    Some(index) => {
                        self.discarding = false;
                        position = index + 1;
                        continue;
                    }
                }
            }

            let segment_len = segment_end - position;
            if self.carry_len + segment_len > MAX_LINE_BYTES {
                // One overflow per oversized line; drop the carry and
                // resynchronize after the next LF.
                self.counters.overflow_lines = self.counters.overflow_lines.saturating_add(1);
                self.carry_len = 0;
                match lf {
                    None => {
                        self.discarding = true;
                        return;
                    }
                    Some(index) => {
                        position = index + 1;
                        continue;
                    }
                }
            }

            let Some(index) = lf else {
                self.carry[self.carry_len..self.carry_len + segment_len]
                    .copy_from_slice(&chunk[position..segment_end]);
                self.carry_len += segment_len;
                return;
            };

            let line: &[u8] = if self.carry_len == 0 {
                &chunk[position..segment_end]
            } else {
                let total = self.carry_len + segment_len;
                self.carry[self.carry_len..total].copy_from_slice(&chunk[position..segment_end]);
                self.carry_len = 0;
                &self.carry[..total]
            };
            position = index + 1;

            // The bound check above already counted a trailing CR.
            let line = line.strip_suffix(&[CR]).unwrap_or(line);
            deliver(line, &mut self.counters, &mut on_line);
        }
    }

    /// EOF: drops and counts an incomplete line. Idempotent.
    pub fn end(&mut self) {
        if self.ended {
            return;
        }
        self.ended = true;
        if self.carry_len > 0 {
            self.counters.partial_lines_at_eof =
                self.counters.partial_lines_at_eof.saturating_add(1);
        }
        self.carry_len = 0;
        self.discarding = false;
    }

    #[cfg(test)]
    pub fn carry_len(&self) -> usize {
        self.carry_len
    }

    #[cfg(test)]
    pub fn discarding(&self) -> bool {
        self.discarding
    }

    pub fn counters(&self) -> FramerCounters {
        self.counters
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame_chunks(chunks: &[&[u8]]) -> (Vec<String>, LineFramer) {
        let mut framer = LineFramer::new();
        let mut lines = Vec::new();
        for chunk in chunks {
            framer.push(chunk, |line| lines.push(line.to_owned()));
        }
        (lines, framer)
    }

    #[test]
    fn splits_on_lf_and_reassembles_fragments() {
        let (lines, framer) = frame_chunks(&[b"{\"a\":", b"1}\n{\"b\"", b":2}\n{\"c\":3}"]);
        assert_eq!(lines, ["{\"a\":1}", "{\"b\":2}"]);
        assert_eq!(framer.carry_len(), 7);
    }

    #[test]
    fn strips_one_trailing_cr_only() {
        let (lines, _) = frame_chunks(&[b"a\r\nb\r\r\nc\r", b"\n"]);
        assert_eq!(lines, ["a", "b\r", "c"]);
    }

    #[test]
    fn accepts_exactly_the_bound_and_counts_cr_toward_it() {
        let exact = vec![b'x'; MAX_LINE_BYTES];
        let mut input = exact.clone();
        input.push(LF);
        let (lines, framer) = frame_chunks(&[&input]);
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0].len(), MAX_LINE_BYTES);
        assert_eq!(framer.counters().overflow_lines, 0);

        // 2048 bytes plus CR is 2049 bytes before the LF: oversized.
        let mut with_cr = exact.clone();
        with_cr.extend_from_slice(b"\r\nok\n");
        let (lines, framer) = frame_chunks(&[&with_cr]);
        assert_eq!(lines, ["ok"]);
        assert_eq!(framer.counters().overflow_lines, 1);
    }

    #[test]
    fn oversized_line_across_chunks_is_counted_once_and_resynchronizes() {
        let big = vec![b'y'; 1500];
        let (lines, framer) = frame_chunks(&[&big, &big, &big, b"tail\nnext\n"]);
        assert_eq!(lines, ["next"]);
        assert_eq!(framer.counters().overflow_lines, 1);
        assert!(!framer.discarding());
        assert_eq!(framer.carry_len(), 0);
    }

    #[test]
    fn carry_never_exceeds_its_fixed_capacity() {
        let mut framer = LineFramer::new();
        for _ in 0..10_000 {
            framer.push(b"zzzzzzzzzzzzzzzzzzzzzzzzzzzzzz", |_| panic!("no line"));
            assert!(framer.carry_len() <= MAX_LINE_BYTES);
        }
        assert_eq!(framer.counters().overflow_lines, 1);
    }

    #[test]
    fn invalid_utf8_is_dropped_and_split_multibyte_decodes() {
        let snowman = "\u{2603}".as_bytes();
        let (lines, framer) =
            frame_chunks(&[&snowman[..1], &snowman[1..], b"\n\xff\xfe\n", b"ok\n"]);
        assert_eq!(lines, ["\u{2603}", "ok"]);
        assert_eq!(framer.counters().invalid_utf8_lines, 1);
    }

    #[test]
    fn blank_lines_are_ignored_but_a_bom_prefixed_line_is_delivered() {
        let (lines, _) = frame_chunks(&["\n \t\n\u{feff}\n\u{a0}\n\u{feff}{}\n".as_bytes()]);
        assert_eq!(lines, ["\u{feff}{}"]);
    }

    #[test]
    fn eof_drops_and_counts_a_partial_line_once() {
        let (lines, mut framer) = frame_chunks(&[b"complete\npartial"]);
        framer.end();
        framer.end();
        assert_eq!(lines, ["complete"]);
        assert_eq!(framer.counters().partial_lines_at_eof, 1);
        framer.push(b"late\n", |_| panic!("pushed after end"));
    }

    #[test]
    fn eof_while_discarding_is_not_counted_again() {
        let big = vec![b'q'; MAX_LINE_BYTES + 10];
        let (_, mut framer) = frame_chunks(&[&big]);
        assert!(framer.discarding());
        framer.end();
        let counters = framer.counters();
        assert_eq!(counters.overflow_lines, 1);
        assert_eq!(counters.partial_lines_at_eof, 0);
    }

    #[test]
    fn javascript_trim_whitespace_set() {
        assert!(is_js_whitespace('\u{feff}'));
        assert!(is_js_whitespace('\u{2028}'));
        assert!(is_js_whitespace('\u{3000}'));
        assert!(!is_js_whitespace('\u{85}'));
        assert!(!is_js_whitespace('x'));
    }
}
