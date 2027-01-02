#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";
// Import the source JS validator so this development bridge can run directly with
// `node tools/motion-ws-bridge.mjs` before @lvk/motion-protocol/dist exists.
import {
  PUBLIC_MOTION_FRAME_MAX_BYTES,
  parsePublicMotionFrameText,
} from "../packages/motion-protocol/src/motion-frame-validation.js";

const HOST = "127.0.0.1";
const PORT = 45731;
const PATH = "/motion";
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

// Fixed transport bounds (Phase D-R1 TB-1..TB-7, Phase D-R2 CR-1..CR-9).
// These are constants, not configuration.
export const MAX_LINE_BYTES = PUBLIC_MOTION_FRAME_MAX_BYTES; // 2048, trailing CR counted
export const MAX_PROJECTED_PAYLOAD_BYTES = 1229;
export const MAX_ENCODED_FRAME_BYTES = MAX_PROJECTED_PAYLOAD_BYTES + 4; // 1233
export const MAX_CONNECTION_RECORDS = 24;
export const MAX_OPEN_CLIENTS = 8;
export const MAX_PENDING_HANDSHAKES = 8;
export const MAX_HANDSHAKE_BYTES = 4096;
export const HANDSHAKE_TIMEOUT_MS = 2000;
export const MAX_CLIENT_PENDING_BYTES = 8192;
export const MAX_REJECTION_RESPONSE_BYTES = 160;
export const REJECT_LINGER_MS = 1000;

// Handshake Host/Origin policy (Phase D-R1 OP-1..OP-6, OD-D7). Exact string
// allowlists: no case folding, URL normalization, or partial matching. The
// policy is evaluated before any upgrade and applies to v1 and v2 alike.
// It constrains browser-originated subscriptions only; it is not
// authentication (local processes can omit or forge Origin).
export const ALLOWED_HOSTS = Object.freeze([
  "127.0.0.1:45731",
  "localhost:45731",
]);
export const ALLOWED_ORIGINS = Object.freeze([
  "http://localhost:5173",
  "http://127.0.0.1:5173",
]);
const POLICY_HEADER_NAMES = Object.freeze(["host", "origin"]);
// RFC 9110 field-name token. Rejects whitespace before the colon, empty
// names, obsolete line folding (leading SP/HTAB), and non-ASCII names.
const HTTP_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

const LF = 0x0a;
const CR = 0x0d;

export const ConnectionState = Object.freeze({
  Handshaking: "Handshaking",
  Rejecting: "Rejecting",
  Open: "Open",
  Closing: "Closing",
});

const buildRejectionResponse = (status, body) =>
  Buffer.from(
    `HTTP/1.1 ${status}\r\n` +
      "Connection: close\r\n" +
      "Content-Type: text/plain; charset=utf-8\r\n" +
      `Content-Length: ${Buffer.byteLength(body)}\r\n` +
      "\r\n" +
      body,
    "latin1",
  );

// Preformatted, fixed, non-sensitive responses. Request values are never reflected.
export const REJECTION_RESPONSES = Object.freeze({
  badRequest: buildRejectionResponse("400 Bad Request", "Bad Request\n"),
  forbidden: buildRejectionResponse("403 Forbidden", "Forbidden\n"),
  notFound: buildRejectionResponse("404 Not Found", "Not Found\n"),
  upgradeRequired: buildRejectionResponse(
    "426 Upgrade Required",
    "Upgrade Required\n",
  ),
  serviceUnavailable: buildRejectionResponse(
    "503 Service Unavailable",
    "Service Unavailable\n",
  ),
});

const COUNTER_NAMES = /** @type {const} */ ([
  "linesAccepted",
  "linesIgnoredBlank",
  "lineOverflows",
  "linesInvalidUtf8",
  "linesPartialAtEof",
  "framesRejectedTooLarge",
  "framesRejectedInvalidJson",
  "framesRejectedUnsupportedVersion",
  "framesRejectedInvalidFrame",
  "framesRejectedNonNativeSource",
  "framesRejectedVersionMismatch",
  "framesRejectedTimestampOrder",
  "framesRejectedProjectionBound",
  "connectionOverflowDestroys",
  "handshakeTimeouts",
  "handshakeRejections",
  "duplicatePolicyHeaderRejections",
  "hostPolicyRejections",
  "originPolicyRejections",
  "capacityRejections",
  "rejectLingerExpirations",
  "clientInputDisconnects",
  "clientOverflowDisconnects",
  "clientWriteErrors",
  "socketErrors",
  "closeWithRetainedOutput",
]);

const createCounters = () =>
  Object.fromEntries(COUNTER_NAMES.map((name) => [name, 0]));

/** Saturating increment: counters stay bounded numbers. */
const increment = (counters, name) => {
  if (counters[name] < Number.MAX_SAFE_INTEGER) {
    counters[name] += 1;
  }
};

const createWebSocketAccept = (key) => {
  return crypto.createHash("sha1").update(`${key}${WS_GUID}`).digest("base64");
};

/** OP-1: trims only HTTP optional whitespace (ASCII SP and HTAB). */
const trimOptionalWhitespace = (value) => {
  let start = 0;
  let end = value.length;

  while (start < end && (value[start] === " " || value[start] === "\t")) {
    start += 1;
  }

  while (end > start && (value[end - 1] === " " || value[end - 1] === "\t")) {
    end -= 1;
  }

  return value.slice(start, end);
};

/**
 * Returns `null` for a request that cannot be parsed unambiguously (→ 400):
 * no header terminator, a bare CR or LF, or a header line that is not
 * `token ":" value`. Malformed lines are never skipped, so a policy-bearing
 * header cannot hide behind one (OP-1). Duplicate Host/Origin lines are
 * detected before insertion and reported, never overwritten.
 */
const parseHttpRequest = (data) => {
  const request = data.toString("utf8");
  const headerEnd = request.indexOf("\r\n\r\n");

  if (headerEnd === -1) {
    return null;
  }

  const lines = request.slice(0, headerEnd).split("\r\n");

  if (lines.some((line) => line.includes("\r") || line.includes("\n"))) {
    return null;
  }

  const [method, path] = lines[0].split(" ");
  const headers = new Map();
  let duplicatePolicyHeader = false;

  for (const line of lines.slice(1)) {
    const separatorIndex = line.indexOf(":");

    if (separatorIndex === -1) {
      return null;
    }

    const name = line.slice(0, separatorIndex);

    if (!HTTP_TOKEN.test(name)) {
      return null;
    }

    const key = name.toLowerCase();
    const value = line.slice(separatorIndex + 1);

    if (POLICY_HEADER_NAMES.includes(key)) {
      if (headers.has(key)) {
        duplicatePolicyHeader = true;
      } else {
        headers.set(key, trimOptionalWhitespace(value));
      }

      continue;
    }

    headers.set(key, value.trim());
  }

  return { method, path, headers, duplicatePolicyHeader };
};

/**
 * Encodes one unmasked, unfragmented server-to-client WebSocket text frame
 * into a single exactly-sized allocation (no pooled slice, no concat).
 * Callers guarantee `payloadBytes <= MAX_PROJECTED_PAYLOAD_BYTES`.
 */
const encodeTextFrame = (text, payloadBytes) => {
  const headerBytes = payloadBytes < 126 ? 2 : 4;
  const frame = Buffer.allocUnsafeSlow(headerBytes + payloadBytes);
  frame[0] = 0x81;

  if (headerBytes === 2) {
    frame[1] = payloadBytes;
  } else {
    frame[1] = 126;
    frame.writeUInt16BE(payloadBytes, 2);
  }

  frame.write(text, headerBytes, "utf8");
  return frame;
};

/**
 * Byte-level LF framer (TB-1). Retained carry never exceeds MAX_LINE_BYTES and
 * is a fixed-size owned allocation, so no input chunk is ever retained.
 * `onLine(buffer)` receives a view that is valid only during the call.
 *
 * @param {{ onLine: (line: Buffer) => void, onDrop: (reason: "overflow" | "partial_at_eof") => void }} handlers
 */
export const createLineFramer = ({ onLine, onDrop }) => {
  const carry = Buffer.allocUnsafeSlow(MAX_LINE_BYTES);
  let carryLength = 0;
  let discarding = false;
  let ended = false;

  const push = (chunk) => {
    if (ended) {
      return;
    }

    let position = 0;

    while (position < chunk.length) {
      const lfIndex = chunk.indexOf(LF, position);
      const segmentEnd = lfIndex === -1 ? chunk.length : lfIndex;

      if (discarding) {
        if (lfIndex === -1) {
          return;
        }

        discarding = false;
        position = lfIndex + 1;
        continue;
      }

      const segmentLength = segmentEnd - position;

      if (carryLength + segmentLength > MAX_LINE_BYTES) {
        // One overflow per oversized line; drop the carry and resynchronize
        // after the next LF.
        onDrop("overflow");
        carryLength = 0;

        if (lfIndex === -1) {
          discarding = true;
          return;
        }

        position = lfIndex + 1;
        continue;
      }

      if (lfIndex === -1) {
        chunk.copy(carry, carryLength, position, segmentEnd);
        carryLength += segmentLength;
        return;
      }

      let line;

      if (carryLength === 0) {
        line = chunk.subarray(position, segmentEnd);
      } else {
        chunk.copy(carry, carryLength, position, segmentEnd);
        line = carry.subarray(0, carryLength + segmentLength);
        carryLength = 0;
      }

      position = lfIndex + 1;

      // The size check above already counted a trailing CR; strip it now.
      if (line.length > 0 && line[line.length - 1] === CR) {
        line = line.subarray(0, line.length - 1);
      }

      onLine(line);
    }
  };

  const end = () => {
    if (ended) {
      return;
    }

    ended = true;

    if (carryLength > 0) {
      onDrop("partial_at_eof");
    }

    carryLength = 0;
    discarding = false;
  };

  return {
    push,
    end,
    get carryLength() {
      return carryLength;
    },
    get discarding() {
      return discarding;
    },
  };
};

/**
 * One standalone bridge = one producer session. Owns the producer-session
 * state (version lock, timestamp high-water mark, v1 cache), the input framer,
 * and the connection-record table (CR-1). Network listening is wired by
 * `main()`; this factory never opens a listener itself.
 *
 * @param {{ log?: (message: string) => void }} [options]
 */
export const createMotionBridge = ({ log = () => {} } = {}) => {
  const counters = createCounters();
  const records = new Set();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let handshakingCount = 0;
  // Open sub-capacity charges. A record keeps its charge from Open through
  // Closing until its 'close' event, because its queued output is only
  // released by then (D-N03).
  let openChargeCount = 0;
  let versionLock = null;
  let latestTimestampMs = -Infinity;
  let cachedV1Frame = null;
  let shuttingDown = false;
  let shutdownCallback = null;
  let shutdownComplete = false;

  // ---- connection records -------------------------------------------------

  const clearRecordTimer = (record) => {
    if (record.timer !== null) {
      clearTimeout(record.timer);
      record.timer = null;
    }
  };

  const releaseHandshakeCharge = (record) => {
    if (record.holdsHandshake) {
      record.holdsHandshake = false;
      handshakingCount -= 1;
    }
  };

  const releaseOpenCharge = (record) => {
    if (record.holdsOpen) {
      record.holdsOpen = false;
      openChargeCount -= 1;
    }
  };

  // CR-6: request termination, then wait for 'close'. Idempotent (CR-9).
  const closeRecord = (record) => {
    if (record.state === ConnectionState.Closing || record.released) {
      return;
    }

    clearRecordTimer(record);
    releaseHandshakeCharge(record);
    record.state = ConnectionState.Closing;
    record.socket.destroy();
  };

  const completeShutdownIfReleased = () => {
    if (
      shuttingDown &&
      !shutdownComplete &&
      records.size === 0 &&
      shutdownCallback !== null
    ) {
      shutdownComplete = true;
      const callback = shutdownCallback;
      shutdownCallback = null;
      callback();
    }
  };

  // The only place total record capacity is released (CR-2).
  const releaseRecord = (record) => {
    if (record.released) {
      return;
    }

    if (record.socket.writableLength > 0) {
      increment(counters, "closeWithRetainedOutput");
    }

    const wasOpenClient = record.wasOpen;
    record.released = true;
    clearRecordTimer(record);
    releaseHandshakeCharge(record);
    releaseOpenCharge(record);
    record.state = ConnectionState.Closing;
    records.delete(record);

    if (wasOpenClient) {
      log(`client disconnected (${openChargeCount})`);
    }

    completeShutdownIfReleased();
  };

  // TB-3: account for queued output before every MotionFrame write.
  const sendFrame = (record, encodedFrame) => {
    if (record.state !== ConnectionState.Open) {
      return;
    }

    if (
      record.socket.writableLength + encodedFrame.length >
      MAX_CLIENT_PENDING_BYTES
    ) {
      increment(counters, "clientOverflowDisconnects");
      closeRecord(record);
      return;
    }

    record.socket.write(encodedFrame, record.onWriteDone);
  };

  const reject = (record, response) => {
    releaseHandshakeCharge(record);
    record.state = ConnectionState.Rejecting;
    record.socket.end(response);
    record.timer = setTimeout(record.onRejectLinger, REJECT_LINGER_MS);
  };

  const acceptOpen = (record, websocketKey) => {
    releaseHandshakeCharge(record);
    record.state = ConnectionState.Open;
    record.holdsOpen = true;
    record.wasOpen = true;
    openChargeCount += 1;
    record.socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${createWebSocketAccept(websocketKey)}\r\n` +
        "\r\n",
    );
    log(`client connected (${openChargeCount})`);

    // TB-7: only a cached projected v1 frame is ever replayed.
    if (cachedV1Frame !== null) {
      sendFrame(record, cachedV1Frame);
    }
  };

  // TB-5 / CR-4: the first data chunk must carry the complete request.
  // Rejection precedence (first match wins; every path rejects before any
  // upgrade, Open charge, replay, or frame):
  //   1. > 4096 B, unparseable, or malformed header line   → 400
  //   2. duplicate Host or Origin line (OP-1)              → 400
  //   3. method or path                                     → 404
  //   4. not a WebSocket upgrade                            → 426
  //   5. Host missing, empty, or not allowlisted (OP-2)     → 400
  //   6. Origin present and not allowlisted (OP-3)          → 403
  //   7. Open-client capacity                               → 503
  // Origin absent is allowed (OP-4). The version lock is never consulted (OP-6).
  const processHandshake = (record, data) => {
    clearRecordTimer(record);

    if (data.length > MAX_HANDSHAKE_BYTES) {
      increment(counters, "handshakeRejections");
      reject(record, REJECTION_RESPONSES.badRequest);
      return;
    }

    const request = parseHttpRequest(data);

    if (request === null) {
      increment(counters, "handshakeRejections");
      reject(record, REJECTION_RESPONSES.badRequest);
      return;
    }

    if (request.duplicatePolicyHeader) {
      increment(counters, "handshakeRejections");
      increment(counters, "duplicatePolicyHeaderRejections");
      reject(record, REJECTION_RESPONSES.badRequest);
      return;
    }

    const upgradeHeader = request.headers.get("upgrade")?.toLowerCase();
    const connectionHeader =
      request.headers.get("connection")?.toLowerCase() ?? "";
    const websocketKey = request.headers.get("sec-websocket-key");

    if (request.method !== "GET" || request.path !== PATH) {
      increment(counters, "handshakeRejections");
      reject(record, REJECTION_RESPONSES.notFound);
      return;
    }

    if (
      upgradeHeader !== "websocket" ||
      !connectionHeader.includes("upgrade") ||
      !websocketKey
    ) {
      increment(counters, "handshakeRejections");
      reject(record, REJECTION_RESPONSES.upgradeRequired);
      return;
    }

    if (!ALLOWED_HOSTS.includes(request.headers.get("host"))) {
      increment(counters, "handshakeRejections");
      increment(counters, "hostPolicyRejections");
      reject(record, REJECTION_RESPONSES.badRequest);
      return;
    }

    if (
      request.headers.has("origin") &&
      !ALLOWED_ORIGINS.includes(request.headers.get("origin"))
    ) {
      increment(counters, "handshakeRejections");
      increment(counters, "originPolicyRejections");
      reject(record, REJECTION_RESPONSES.forbidden);
      return;
    }

    if (openChargeCount >= MAX_OPEN_CLIENTS) {
      increment(counters, "capacityRejections");
      reject(record, REJECTION_RESPONSES.serviceUnavailable);
      return;
    }

    acceptOpen(record, websocketKey);
  };

  const handleConnection = (socket) => {
    // CR-3: no record, write, or timer for overflow sockets.
    if (
      shuttingDown ||
      records.size >= MAX_CONNECTION_RECORDS ||
      handshakingCount >= MAX_PENDING_HANDSHAKES
    ) {
      socket.on("error", () => {});
      socket.destroy();
      increment(counters, "connectionOverflowDestroys");
      return;
    }

    const record = {
      socket,
      state: ConnectionState.Handshaking,
      timer: null,
      holdsHandshake: true,
      holdsOpen: false,
      wasOpen: false,
      released: false,
    };

    record.onWriteDone = (error) => {
      if (
        error &&
        !record.released &&
        record.state !== ConnectionState.Closing
      ) {
        increment(counters, "clientWriteErrors");
        closeRecord(record);
      }
    };
    record.onHandshakeTimeout = () => {
      record.timer = null;

      if (record.state === ConnectionState.Handshaking) {
        increment(counters, "handshakeTimeouts");
        closeRecord(record);
      }
    };
    record.onRejectLinger = () => {
      record.timer = null;

      if (record.state === ConnectionState.Rejecting) {
        increment(counters, "rejectLingerExpirations");
        closeRecord(record);
      }
    };

    // CR-1: record and listeners exist before any asynchronous processing.
    records.add(record);
    handshakingCount += 1;

    socket.on("error", () => {
      if (!record.released && record.state !== ConnectionState.Closing) {
        increment(counters, "socketErrors");
      }

      closeRecord(record);
    });
    socket.on("close", () => releaseRecord(record));
    socket.on("data", (chunk) => {
      switch (record.state) {
        case ConnectionState.Handshaking:
          processHandshake(record, chunk);
          return;
        case ConnectionState.Open:
          // TB-6: any client data after the upgrade closes the client.
          increment(counters, "clientInputDisconnects");
          closeRecord(record);
          return;
        default:
          // Rejecting: input is not processed and is not retained.
          // Closing: late data is ignored (CR-9).
          return;
      }
    });

    record.timer = setTimeout(record.onHandshakeTimeout, HANDSHAKE_TIMEOUT_MS);
  };

  // ---- producer session ---------------------------------------------------

  const REJECTION_COUNTERS = {
    too_large: "framesRejectedTooLarge",
    invalid_json: "framesRejectedInvalidJson",
    unsupported_version: "framesRejectedUnsupportedVersion",
    invalid_frame: "framesRejectedInvalidFrame",
    not_string: "framesRejectedInvalidFrame",
  };

  const acceptLine = (lineBytes) => {
    let text;

    try {
      text = decoder.decode(lineBytes);
    } catch {
      increment(counters, "linesInvalidUtf8");
      return;
    }

    if (text.trim() === "") {
      increment(counters, "linesIgnoredBlank");
      return;
    }

    const result = parsePublicMotionFrameText(text);

    if (!result.ok) {
      increment(
        counters,
        REJECTION_COUNTERS[result.reason] ?? "framesRejectedInvalidFrame",
      );
      return;
    }

    const { frame, version } = result;

    if (frame.source !== "native") {
      increment(counters, "framesRejectedNonNativeSource");
      return;
    }

    if (versionLock !== null && version !== versionLock) {
      increment(counters, "framesRejectedVersionMismatch");
      return;
    }

    if (!(frame.timestampMs > latestTimestampMs)) {
      increment(counters, "framesRejectedTimestampOrder");
      return;
    }

    // Serialize only the canonical projection.
    const projectedText = JSON.stringify(frame);
    const payloadBytes = Buffer.byteLength(projectedText);

    if (payloadBytes > MAX_PROJECTED_PAYLOAD_BYTES) {
      increment(counters, "framesRejectedProjectionBound");
      return;
    }

    const encodedFrame = encodeTextFrame(projectedText, payloadBytes);

    versionLock = version;
    latestTimestampMs = frame.timestampMs;
    // TB-7: v1 keeps latest-frame replay; v2 is never cached.
    cachedV1Frame = version === 1 ? encodedFrame : null;
    increment(counters, "linesAccepted");

    // CR-7: one encoded Buffer shared by reference across all writes.
    for (const record of records) {
      sendFrame(record, encodedFrame);
    }
  };

  const framer = createLineFramer({
    onLine: acceptLine,
    onDrop: (reason) =>
      increment(
        counters,
        reason === "overflow" ? "lineOverflows" : "linesPartialAtEof",
      ),
  });

  const pushInput = (chunk) => {
    if (!shuttingDown) {
      framer.push(chunk);
    }
  };

  const endInput = () => {
    framer.end();
  };

  // CR-8: destroy every owned connection; complete only when records = 0.
  const shutdown = (onComplete) => {
    if (shuttingDown) {
      return;
    }

    shuttingDown = true;
    shutdownCallback = onComplete ?? (() => {});
    framer.end();

    for (const record of [...records]) {
      clearRecordTimer(record);
      closeRecord(record);
    }

    if (records.size === 0) {
      process.nextTick(completeShutdownIfReleased);
    }
  };

  const snapshot = () => {
    const states = {
      Handshaking: 0,
      Rejecting: 0,
      Open: 0,
      Closing: 0,
    };
    let timers = 0;

    for (const record of records) {
      states[record.state] += 1;

      if (record.timer !== null) {
        timers += 1;
      }
    }

    return {
      records: records.size,
      handshakingCharges: handshakingCount,
      openCharges: openChargeCount,
      states,
      timers,
      carryBytes: framer.carryLength,
      discardingInput: framer.discarding,
      versionLock,
      latestTimestampMs,
      cachedFrameBytes: cachedV1Frame === null ? 0 : cachedV1Frame.length,
      shuttingDown,
      shutdownComplete,
      counters: { ...counters },
    };
  };

  return {
    handleConnection,
    pushInput,
    endInput,
    shutdown,
    snapshot,
  };
};

const isMainModule = () => {
  if (process.argv[1] === undefined) {
    return false;
  }

  try {
    const entry = fs.realpathSync(path.resolve(process.argv[1]));
    return import.meta.url === pathToFileURL(entry).href;
  } catch {
    return false;
  }
};

const main = () => {
  const log = (message) => console.error(`[motion-ws-bridge] ${message}`);
  const bridge = createMotionBridge({ log });
  // Without Nagle's algorithm, a frame is sent at once instead of waiting for the
  // client's (delayed) acknowledgment of the previous one.
  const server = net.createServer({ noDelay: true }, bridge.handleConnection);

  server.on("error", (error) => {
    console.error(`[motion-ws-bridge] server error: ${error.message}`);
    process.exitCode = 1;
  });

  server.listen(PORT, HOST, () => {
    console.error(
      `[motion-ws-bridge] development server listening on ws://${HOST}:${PORT}${PATH}`,
    );
  });

  process.stdin.on("data", bridge.pushInput);
  process.stdin.on("end", () => {
    bridge.endInput();
    const { versionLock, counters } = bridge.snapshot();
    const replay =
      versionLock === 2
        ? "no frame is replayed in a v2 session"
        : "keeping server alive with the latest valid frame";
    console.error(
      `[motion-ws-bridge] stdin ended; ${replay} (accepted ${counters.linesAccepted})`,
    );
  });

  let shutdownRequested = false;
  process.on("SIGINT", () => {
    if (shutdownRequested) {
      return;
    }

    shutdownRequested = true;
    console.error("[motion-ws-bridge] shutting down");
    server.close();
    process.stdin.pause();
    bridge.shutdown(() => process.exit(0));
  });
};

if (isMainModule()) {
  main();
}
