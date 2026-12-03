import type { Readable } from 'node:stream'

// Phase D-R1 TB-1: byte-level LF framing of the tracker MotionFrame stdout
// stream. It replaces readline on that stream only; tracker stderr keeps its
// readline reader. The semantics match the standalone bridge's framer (P2):
//
// - LF is the only delimiter. A line holds at most 2048 bytes before its LF,
//   and a trailing CR counts toward that bound. One trailing CR is stripped
//   only after the bound check.
// - Retained carry is one owned 2048-byte allocation. An input chunk is never
//   retained through a slice, closure, or queue.
// - An oversized line is counted once, dropped, and skipped up to the next LF.
// - Only a complete line is decoded, with a fatal UTF-8 decoder: a multibyte
//   sequence split across chunks decodes correctly, and invalid UTF-8 is
//   counted and dropped, never replaced. A BOM is not stripped (ignoreBOM, as
//   in P2), so a BOM-prefixed frame fails JSON parsing downstream.
// - Empty and whitespace-only lines are ignored.
// - At EOF an incomplete line is counted and dropped, never parsed. A line
//   already being discarded as oversized is not counted again.
//
// The counters are private, bounded integers. They are not status fields,
// are never logged, and raw line content is never stored.
export const MAX_TRACKER_STDOUT_LINE_BYTES = 2048

const LF = 0x0a
const CR = 0x0d

export interface TrackerStdoutFramerCounters {
  readonly overflowLines: number
  readonly invalidUtf8Lines: number
  readonly partialLinesAtEof: number
}

export interface TrackerStdoutFramer {
  push(chunk: Buffer): void
  // EOF: drops and counts an incomplete line. Idempotent.
  end(): void
  // Clears all framing state and counters. Idempotent. A push interrupted
  // from inside its own line callback stops at once.
  reset(): void
  readonly carryLength: number
  readonly carryCapacity: number
  readonly discarding: boolean
  readonly ended: boolean
  readonly counters: TrackerStdoutFramerCounters
}

function incrementCounter(value: number): number {
  return value < Number.MAX_SAFE_INTEGER ? value + 1 : value
}

export function createTrackerStdoutFramer(onLine: (line: string) => void): TrackerStdoutFramer {
  // Not pooled: the carry owns exactly this allocation and nothing else.
  const carry = Buffer.allocUnsafeSlow(MAX_TRACKER_STDOUT_LINE_BYTES)
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  let carryLength = 0
  let discarding = false
  let ended = false
  let epoch = 0
  let overflowLines = 0
  let invalidUtf8Lines = 0
  let partialLinesAtEof = 0

  // `bytes` is only valid during this call; it is decoded, never kept.
  const deliver = (bytes: Buffer): void => {
    let text: string
    try {
      text = decoder.decode(bytes)
    } catch {
      invalidUtf8Lines = incrementCounter(invalidUtf8Lines)
      return
    }

    if (text.trim() === '') {
      return
    }

    onLine(text)
  }

  const push = (chunk: Buffer): void => {
    if (ended) {
      return
    }

    const pushEpoch = epoch
    let position = 0

    while (position < chunk.length) {
      const lfIndex = chunk.indexOf(LF, position)
      const segmentEnd = lfIndex === -1 ? chunk.length : lfIndex

      if (discarding) {
        if (lfIndex === -1) {
          return
        }

        discarding = false
        position = lfIndex + 1
        continue
      }

      const segmentLength = segmentEnd - position

      if (carryLength + segmentLength > MAX_TRACKER_STDOUT_LINE_BYTES) {
        // One overflow per oversized line; drop the carry and resynchronize
        // after the next LF.
        overflowLines = incrementCounter(overflowLines)
        carryLength = 0

        if (lfIndex === -1) {
          discarding = true
          return
        }

        position = lfIndex + 1
        continue
      }

      if (lfIndex === -1) {
        chunk.copy(carry, carryLength, position, segmentEnd)
        carryLength += segmentLength
        return
      }

      let line: Buffer

      if (carryLength === 0) {
        line = chunk.subarray(position, segmentEnd)
      } else {
        chunk.copy(carry, carryLength, position, segmentEnd)
        line = carry.subarray(0, carryLength + segmentLength)
        carryLength = 0
      }

      position = lfIndex + 1

      // The bound check above already counted a trailing CR; strip it now.
      if (line.length > 0 && line[line.length - 1] === CR) {
        line = line.subarray(0, line.length - 1)
      }

      deliver(line)

      if (epoch !== pushEpoch) {
        return
      }
    }
  }

  const end = (): void => {
    if (ended) {
      return
    }

    ended = true
    epoch += 1

    if (carryLength > 0) {
      partialLinesAtEof = incrementCounter(partialLinesAtEof)
    }

    carryLength = 0
    discarding = false
  }

  const reset = (): void => {
    epoch += 1
    carryLength = 0
    discarding = false
    ended = false
    overflowLines = 0
    invalidUtf8Lines = 0
    partialLinesAtEof = 0
  }

  return {
    push,
    end,
    reset,
    get carryLength() {
      return carryLength
    },
    get carryCapacity() {
      return carry.buffer.byteLength
    },
    get discarding() {
      return discarding
    },
    get ended() {
      return ended
    },
    get counters() {
      return { overflowLines, invalidUtf8Lines, partialLinesAtEof }
    }
  }
}

export interface TrackerStdoutReader {
  // Detaches from the stream and resets all framing state. Idempotent. After
  // it returns, no line of this reader reaches its callback, including the
  // rest of a chunk that was being framed when it was called.
  close(): void
  readonly closed: boolean
  readonly framer: TrackerStdoutFramer
}

function ignoreTrackerStdoutError(): void {
  // Stays attached after close(): a late stream error of a retired tracker
  // never becomes an unhandled 'error' event. Process 'exit' and 'error'
  // drive the pipeline lifecycle.
}

// One reader per tracker run (TB-2): every complete, valid, nonblank line is
// handed to `onLine` exactly once and synchronously. The stream is never
// paused or throttled because of clients, and no line is queued.
export function createTrackerStdoutReader(
  input: Readable,
  onLine: (line: string) => void
): TrackerStdoutReader {
  let closed = false
  const framer = createTrackerStdoutFramer((line) => {
    if (!closed) {
      onLine(line)
    }
  })
  const handleData = (chunk: Buffer): void => {
    if (!closed) {
      framer.push(chunk)
    }
  }
  const handleEnd = (): void => {
    if (!closed) {
      framer.end()
    }
  }

  input.on('error', ignoreTrackerStdoutError)
  input.on('data', handleData)
  input.on('end', handleEnd)

  return {
    close: () => {
      if (closed) {
        return
      }

      closed = true
      input.removeListener('data', handleData)
      input.removeListener('end', handleEnd)
      framer.reset()
      // Keep draining: output of a retired tracker is discarded, never
      // buffered, and cannot block the tracker's writes while it terminates.
      input.resume()
    },
    get closed() {
      return closed
    },
    framer
  }
}
