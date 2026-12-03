#!/usr/bin/env node
// P2-O standalone bridge Host/Origin policy checks (Phase D-R1 OP-1..OP-6).
//
// Every check drives the actual bridge implementation exported by
// `tools/motion-ws-bridge.mjs`; there is no separate policy model here.
// "deterministic" checks use in-memory sockets, "real-socket" checks use
// real loopback TCP connections against an in-process listener on an
// ephemeral port, and "real-process" checks run the bridge as a child process
// on the production endpoint. Synthetic inputs only.
//
// Runs standalone (`node tools/check-motion-ws-origin-policy.mjs`) and from
// `tools/check-motion-ws-bridge.mjs` (the `pnpm test:motion-ws-bridge` path).
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import net from "node:net";
import { parsePublicMotionFrameText } from "../packages/motion-protocol/src/motion-frame-validation.js";
import {
  ALLOWED_HOSTS,
  ALLOWED_ORIGINS,
  MAX_CLIENT_PENDING_BYTES,
  MAX_CONNECTION_RECORDS,
  MAX_HANDSHAKE_BYTES,
  MAX_LINE_BYTES,
  MAX_OPEN_CLIENTS,
  MAX_PENDING_HANDSHAKES,
  MAX_REJECTION_RESPONSE_BYTES,
  REJECT_LINGER_MS,
  REJECTION_RESPONSES,
  createMotionBridge,
} from "./motion-ws-bridge.mjs";

const HOST = "127.0.0.1";
const PORT = 45731;
const PATH = "/motion";
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const SECRET_MARKER = "lvkPolicyMarker5c1e";

const results = [];

const assert = (condition, message) => {
  if (!condition) {
    throw new Error(message);
  }
};

const assertEqual = (actual, expected, message) => {
  if (actual !== expected) {
    throw new Error(
      `${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  }
};

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const waitUntil = async (predicate, timeoutMs, label) => {
  const deadline = Date.now() + timeoutMs;

  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${label}`);
    }

    await delay(5);
  }
};

const runTest = async (kind, group, name, fn, timeoutMs = 20000) => {
  let timer = null;

  try {
    await Promise.race([
      fn(),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`timed out after ${timeoutMs}ms`)),
          timeoutMs,
        );
      }),
    ]);
    results.push({ kind, group, name, status: "pass" });
  } catch (error) {
    results.push({ kind, group, name, status: "fail", error: error.message });
  } finally {
    clearTimeout(timer);
  }
};

// ---- synthetic fixtures ---------------------------------------------------

const v1Frame = (timestampMs) => ({
  schemaVersion: 1,
  timestampMs,
  source: "native",
  tracking: { status: "tracking", confidence: 1 },
  face: {
    position: { x: 0, y: 0, z: 0 },
    rotation: { pitch: 0, yaw: 0, roll: 0 },
  },
  eyes: { leftOpen: 1, rightOpen: 1, gaze: { x: 0, y: 0 } },
  mouth: { open: 0, smile: 0 },
});

const v2Frame = (timestampMs) => ({
  ...v1Frame(timestampMs),
  schemaVersion: 2,
  upperBody: { state: "unobserved" },
});

const frameLine = (frame) => `${JSON.stringify(frame)}\n`;

const canonicalText = (frame) => {
  const result = parsePublicMotionFrameText(JSON.stringify(frame));
  assert(result.ok, "fixture must be a valid public MotionFrame");
  return JSON.stringify(result.frame);
};

// ---- request construction ---------------------------------------------------

const ALLOWED_HOST_LINE = `Host: ${ALLOWED_HOSTS[0]}`;
const UPGRADE_LINES = (key) => [
  "Upgrade: websocket",
  "Connection: Upgrade",
  `Sec-WebSocket-Key: ${key}`,
  "Sec-WebSocket-Version: 13",
];

/**
 * Builds a raw handshake. `policyLines` are emitted verbatim (in order)
 * before the standard upgrade lines; nothing is normalized.
 */
const buildRequest = (
  policyLines,
  {
    path = PATH,
    upgrade = true,
    key = crypto.randomBytes(16).toString("base64"),
  } = {},
) =>
  `GET ${path} HTTP/1.1\r\n` +
  [...policyLines, ...(upgrade ? UPGRADE_LINES(key) : [])]
    .map((line) => `${line}\r\n`)
    .join("") +
  "\r\n";

const hostLine = (value) => `Host: ${value}`;
const originLine = (value) => `Origin: ${value}`;

// ---- decoding -----------------------------------------------------------------

const decodeTextFrame = (buffer) => {
  if (buffer.length < 2) {
    return null;
  }

  let payloadLength = buffer[1] & 0x7f;
  let offset = 2;

  assert((buffer[0] & 0x0f) === 0x1, "text frame opcode");
  assert((buffer[1] & 0x80) === 0, "server frames are unmasked");

  if (payloadLength === 126) {
    if (buffer.length < 4) {
      return null;
    }

    payloadLength = buffer.readUInt16BE(2);
    offset = 4;
  }

  assert(payloadLength !== 127, "no 64-bit frame lengths expected");

  if (buffer.length < offset + payloadLength) {
    return null;
  }

  return {
    text: buffer.subarray(offset, offset + payloadLength).toString("utf8"),
    remaining: buffer.subarray(offset + payloadLength),
  };
};

const createWebSocketAccept = (key) =>
  crypto.createHash("sha1").update(`${key}${WS_GUID}`).digest("base64");

const REJECTION_BY_STATUS = new Map(
  Object.values(REJECTION_RESPONSES).map((response) => [
    response.toString("latin1").split(" ")[1],
    response,
  ]),
);

// ---- in-memory socket -----------------------------------------------------------

// Same ordering contract as the P2 suite: after destroy(), queued output and
// write callbacks are released only when the test emits 'close'.
class FakeSocket extends EventEmitter {
  constructor() {
    super();
    this.writableLength = 0;
    this.destroyed = false;
    this.destroyCalls = 0;
    this.pendingWrites = [];
    this.writtenFrames = [];
    this.writtenText = [];
    this.endPayload = null;
    this.closeEmitted = false;
  }

  write(data, callback) {
    const bytes =
      typeof data === "string" ? Buffer.byteLength(data) : data.length;

    if (this.destroyed) {
      if (callback) {
        process.nextTick(callback, new Error("write after destroy"));
      }

      return false;
    }

    if (typeof data === "string") {
      this.writtenText.push(data);
    } else {
      this.writtenFrames.push(data);
    }

    this.writableLength += bytes;
    this.pendingWrites.push({ bytes, callback });
    return true;
  }

  end(data) {
    this.endPayload = data ?? null;

    if (data) {
      this.writableLength += data.length;
      this.pendingWrites.push({ bytes: data.length, callback: undefined });
    }
  }

  destroy() {
    this.destroyCalls += 1;
    this.destroyed = true;
    return this;
  }

  completeClose() {
    for (const pending of this.pendingWrites.splice(0)) {
      this.writableLength -= pending.bytes;
      pending.callback?.(new Error("ERR_STREAM_DESTROYED"));
    }

    this.closeEmitted = true;
    this.emit("close", false);
  }

  sendRequest(request) {
    this.emit(
      "data",
      Buffer.isBuffer(request) ? request : Buffer.from(request, "utf8"),
    );
  }

  /** "101", the rejection status code, or "none". */
  outcome() {
    if (this.writtenText[0]?.startsWith("HTTP/1.1 101 ")) {
      return "101";
    }

    if (this.endPayload !== null) {
      return this.endPayload.toString("latin1").split(" ")[1];
    }

    return "none";
  }

  frameTexts() {
    return this.writtenFrames.map((frame) => decodeTextFrame(frame).text);
  }
}

const createFakeEnv = () => {
  const logs = [];
  const bridge = createMotionBridge({ log: (message) => logs.push(message) });
  const sockets = [];

  const env = {
    bridge,
    logs,
    connect: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      bridge.handleConnection(socket);
      return socket;
    },
    request: (request) => {
      const socket = env.connect();
      socket.sendRequest(request);
      return socket;
    },
    push: (text) => bridge.pushInput(Buffer.from(text)),
    snapshot: () => bridge.snapshot(),
    dispose: () => {
      bridge.shutdown();

      for (const socket of sockets) {
        if (!socket.closeEmitted) {
          socket.completeClose();
        }
      }

      const finalState = bridge.snapshot();
      assertEqual(finalState.records, 0, "records after dispose");
      assertEqual(finalState.timers, 0, "timers after dispose");
      assertEqual(finalState.handshakingCharges, 0, "handshake charges");
      assertEqual(finalState.openCharges, 0, "open charges");
      assert(
        !logs.some((message) => message.includes(SECRET_MARKER)),
        "logs must not contain request content",
      );
    },
  };

  return env;
};

const deterministic = (group, name, fn) =>
  runTest("deterministic", group, name, async () => {
    const env = createFakeEnv();

    try {
      await fn(env);
    } finally {
      env.dispose();
    }
  });

/**
 * Asserts the complete rejection contract for one fake socket: the exact
 * fixed response bytes, no 101, no frame, Rejecting state, no Open charge.
 */
const assertRejectedFake = (env, socket, status, label, openCharges = 0) => {
  assertEqual(socket.outcome(), status, `${label}: status`);
  assertEqual(socket.writtenText.length, 0, `${label}: no 101 written`);
  assertEqual(socket.writtenFrames.length, 0, `${label}: no frame written`);
  assert(
    socket.endPayload.equals(REJECTION_BY_STATUS.get(status)),
    `${label}: response is the fixed ${status} constant`,
  );
  assertEqual(
    env.snapshot().openCharges,
    openCharges,
    `${label}: no Open charge for the rejected client`,
  );
};

// ---- real loopback helpers -----------------------------------------------------

/** Sends `request` (string or Buffer) and collects the server's reply. */
const connectRaw = (port, request) =>
  new Promise((resolve) => {
    const key = /Sec-WebSocket-Key: ([^\r]*)\r\n/.exec(
      Buffer.isBuffer(request) ? request.toString("latin1") : request,
    )?.[1];
    const socket = net.connect({ port, host: HOST });
    const client = {
      socket,
      status: null,
      head: null,
      raw: Buffer.alloc(0),
      buffer: Buffer.alloc(0),
      frames: [],
      closed: false,
    };
    let resolved = false;
    const finish = () => {
      if (!resolved) {
        resolved = true;
        resolve(client);
      }
    };

    client.closedPromise = new Promise((closeResolve) => {
      socket.once("close", () => {
        client.closed = true;
        closeResolve();
        finish();
      });
    });
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      if (client.status !== "101") {
        client.raw = Buffer.concat([client.raw, chunk]);
      }

      client.buffer = Buffer.concat([client.buffer, chunk]);

      if (client.status === null) {
        const headerEnd = client.buffer.indexOf("\r\n\r\n");

        if (headerEnd === -1) {
          return;
        }

        client.head = client.buffer.subarray(0, headerEnd).toString("latin1");
        client.status = client.head.split(" ")[1];

        if (client.status === "101") {
          const accept = client.head
            .split("\r\n")
            .find((line) =>
              line.toLowerCase().startsWith("sec-websocket-accept:"),
            );
          assertEqual(
            accept?.slice(accept.indexOf(":") + 1).trim(),
            createWebSocketAccept(key),
            "Sec-WebSocket-Accept",
          );
          client.buffer = client.buffer.subarray(headerEnd + 4);
          finish();
        }
      }

      if (client.status === "101") {
        for (;;) {
          const decoded = decodeTextFrame(client.buffer);

          if (decoded === null) {
            break;
          }

          client.frames.push(decoded.text);
          client.buffer = decoded.remaining;
        }
      }
    });
    socket.once("connect", () => socket.write(request));
  });

const startInProcessBridge = async () => {
  const logs = [];
  const bridge = createMotionBridge({ log: (message) => logs.push(message) });
  const clients = [];
  const server = net.createServer(bridge.handleConnection);

  await new Promise((resolve) => server.listen(0, HOST, resolve));
  const { port } = server.address();

  return {
    bridge,
    logs,
    port,
    connect: async (request) => {
      const client = await connectRaw(port, request);
      clients.push(client);
      return client;
    },
    push: (text) => bridge.pushInput(Buffer.from(text)),
    snapshot: () => bridge.snapshot(),
    dispose: async () => {
      server.close();

      if (!bridge.snapshot().shuttingDown) {
        await new Promise((resolve) => bridge.shutdown(resolve));
      }

      await waitUntil(
        () => bridge.snapshot().records === 0,
        3000,
        "records to drain",
      );

      for (const client of clients) {
        client.socket.destroy();
      }

      await Promise.all(clients.map((client) => client.closedPromise));
      assert(
        !logs.some((message) => message.includes(SECRET_MARKER)),
        "logs must not contain request content",
      );
    },
  };
};

const realSocket = (group, name, fn, timeoutMs) =>
  runTest(
    "real-socket",
    group,
    name,
    async () => {
      const env = await startInProcessBridge();

      try {
        await fn(env);
      } finally {
        await env.dispose();
      }
    },
    timeoutMs,
  );

/** Asserts a real rejection: exact fixed bytes, no 101, server-closed. */
// `connectRaw` resolves on a 101 or on close, so an upgraded client fails
// here at once instead of waiting for a close that would never come.
const assertRejectedReal = async (client, status, label) => {
  assertEqual(client.status, status, `${label}: status`);
  let timer = null;

  try {
    await Promise.race([
      client.closedPromise,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label}: rejected socket was not closed`)),
          REJECT_LINGER_MS + 1000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }

  assert(
    client.raw.equals(REJECTION_BY_STATUS.get(status)),
    `${label}: exactly the fixed ${status} response bytes`,
  );
  assertEqual(client.frames.length, 0, `${label}: no frame`);
};

// ===========================================================================
// Case tables (synthetic)
// ===========================================================================

const ALLOWED_COMBINATIONS = ALLOWED_HOSTS.flatMap((host) => [
  ...ALLOWED_ORIGINS.map((origin) => ({
    name: `Host ${host} + Origin ${origin}`,
    lines: [hostLine(host), originLine(origin)],
  })),
  { name: `Host ${host} + Origin absent`, lines: [hostLine(host)] },
]);

const ALLOWED_SYNTAX_VARIANTS = [
  {
    name: "upper-case header names",
    lines: ["HOST: localhost:45731", "ORIGIN: http://localhost:5173"],
  },
  {
    name: "mixed-case header names",
    lines: ["hOsT: 127.0.0.1:45731", "oRiGiN: http://127.0.0.1:5173"],
  },
  {
    name: "Origin before Host",
    lines: ["Origin: http://localhost:5173", "Host: 127.0.0.1:45731"],
  },
  {
    name: "no optional whitespace",
    lines: ["Host:127.0.0.1:45731", "Origin:http://localhost:5173"],
  },
  {
    name: "leading and trailing SP",
    lines: ["Host:   localhost:45731   ", "Origin:   http://localhost:5173  "],
  },
  {
    name: "leading and trailing HTAB",
    lines: ["Host:\t127.0.0.1:45731\t", "Origin:\t\thttp://127.0.0.1:5173\t"],
  },
  {
    name: "mixed SP/HTAB optional whitespace",
    lines: [
      "Host: \t localhost:45731 \t",
      "Origin:\t http://localhost:5173 \t",
    ],
  },
];

// Values for the Host header that must be rejected with 400.
const REJECTED_HOST_VALUES = [
  ["empty", ""],
  ["whitespace only", "  \t "],
  ["external host", "example.com"],
  ["external host with port", "example.com:45731"],
  ["DNS-rebinding name", "rebind.attacker.example:45731"],
  ["DNS-rebinding loopback alias", "127.0.0.1.nip.io:45731"],
  ["wrong port 127.0.0.1", "127.0.0.1:45732"],
  ["wrong port localhost", "localhost:80"],
  ["Vite port", "localhost:5173"],
  ["missing port 127.0.0.1", "127.0.0.1"],
  ["missing port localhost", "localhost"],
  ["empty port", "127.0.0.1:"],
  ["port prefix lookalike", "127.0.0.1:457311"],
  ["port truncation lookalike", "127.0.0.1:4573"],
  ["leading-zero port", "localhost:045731"],
  ["prefix lookalike", "x127.0.0.1:45731"],
  ["suffix lookalike", "localhost:45731.attacker.example"],
  ["subdomain of localhost", "evil.localhost:45731"],
  ["trailing dot", "localhost.:45731"],
  ["trailing slash", "localhost:45731/"],
  ["userinfo", "user@127.0.0.1:45731"],
  ["short loopback form", "127.1:45731"],
  ["hex loopback form", "0x7f.0.0.1:45731"],
  ["other loopback address", "127.0.0.2:45731"],
  ["upper-case value", "LOCALHOST:45731"],
  ["capitalized value", "Localhost:45731"],
  ["IPv6 loopback", "[::1]:45731"],
  ["IPv6 mapped loopback", "[::ffff:127.0.0.1]:45731"],
  ["comma-separated allowed values", "127.0.0.1:45731, localhost:45731"],
  ["comma-separated with external", "127.0.0.1:45731,example.com"],
  ["interior space", "127.0.0.1 :45731"],
  ["NBSP suffix", "127.0.0.1:45731 "],
  ["NBSP prefix", " localhost:45731"],
  ["ideographic space suffix", "localhost:45731　"],
  ["BOM prefix", "﻿127.0.0.1:45731"],
  ["line separator suffix", "127.0.0.1:45731 "],
  ["NUL suffix", "127.0.0.1:45731\u0000"],
  ["VT suffix", "127.0.0.1:45731\u000b"],
  ["FF prefix", "\u000clocalhost:45731"],
  ["DEL suffix", "localhost:45731\u007f"],
  ["marker value", `${SECRET_MARKER}.example:45731`],
];

// Values for a present Origin header that must be rejected with 403.
const REJECTED_ORIGIN_VALUES = [
  ["empty", ""],
  ["whitespace only", " \t "],
  ["literal null", "null"],
  ["external origin", "http://attacker.example"],
  ["external https origin", "https://attacker.example"],
  ["https localhost", "https://localhost:5173"],
  ["https 127.0.0.1", "https://127.0.0.1:5173"],
  ["vite preview port localhost", "http://localhost:4173"],
  ["vite preview port 127.0.0.1", "http://127.0.0.1:4173"],
  ["wrong port", "http://localhost:5174"],
  ["bridge port", "http://127.0.0.1:45731"],
  ["no port", "http://localhost"],
  ["no port 127.0.0.1", "http://127.0.0.1"],
  ["port prefix lookalike", "http://localhost:51730"],
  ["port truncation lookalike", "http://localhost:517"],
  ["leading-zero port", "http://localhost:05173"],
  ["trailing slash", "http://localhost:5173/"],
  ["path", "http://localhost:5173/motion"],
  ["query", "http://localhost:5173?mode=obs"],
  ["path and query", "http://localhost:5173/?mode=obs&source=native"],
  ["fragment", "http://localhost:5173#x"],
  ["subdomain", "http://sub.localhost:5173"],
  ["deceptive suffix", "http://localhost.attacker.example:5173"],
  ["deceptive port suffix", "http://localhost:5173.attacker.example"],
  ["trailing dot", "http://localhost.:5173"],
  ["embedded allowed origin", "http://attacker.example/http://localhost:5173"],
  ["userinfo", "http://user@localhost:5173"],
  ["userinfo with password", "http://user:pw@127.0.0.1:5173"],
  [
    "comma-separated with external",
    "http://localhost:5173, http://attacker.example",
  ],
  [
    "comma-separated allowed values",
    "http://localhost:5173,http://127.0.0.1:5173",
  ],
  [
    "space-separated allowed values",
    "http://localhost:5173 http://127.0.0.1:5173",
  ],
  ["upper-case value", "HTTP://LOCALHOST:5173"],
  ["upper-case host", "http://LOCALHOST:5173"],
  ["upper-case scheme", "Http://localhost:5173"],
  ["IPv6 loopback", "http://[::1]:5173"],
  ["other loopback address", "http://127.0.0.2:5173"],
  ["websocket scheme", "ws://localhost:5173"],
  ["file origin", "file://"],
  ["extension origin", "chrome-extension://abcdefghijklmnop"],
  ["scheme-relative", "//localhost:5173"],
  ["no scheme", "localhost:5173"],
  ["NBSP suffix", "http://localhost:5173 "],
  ["NBSP prefix", " http://localhost:5173"],
  ["ideographic space suffix", "http://127.0.0.1:5173　"],
  ["BOM prefix", "﻿http://localhost:5173"],
  ["line separator suffix", "http://localhost:5173 "],
  ["paragraph separator suffix", "http://localhost:5173 "],
  ["NUL suffix", "http://localhost:5173\u0000"],
  ["VT prefix", "\u000bhttp://localhost:5173"],
  ["FF suffix", "http://localhost:5173\u000c"],
  ["DEL suffix", "http://localhost:5173\u007f"],
  ["marker value", `http://${SECRET_MARKER}.example`],
];

// Duplicate and ambiguous policy headers: always 400, never authorized.
const DUPLICATE_CASES = [
  {
    name: "duplicate identical Host",
    lines: [ALLOWED_HOST_LINE, ALLOWED_HOST_LINE],
  },
  {
    name: "duplicate conflicting Host (allowed first)",
    lines: [ALLOWED_HOST_LINE, "Host: attacker.example:45731"],
  },
  {
    name: "duplicate conflicting Host (allowed last)",
    lines: ["Host: attacker.example:45731", ALLOWED_HOST_LINE],
  },
  {
    name: "duplicate Host with mixed-case names",
    lines: ["Host: 127.0.0.1:45731", "hOST: localhost:45731"],
  },
  {
    name: "duplicate Host with an allowed Origin",
    lines: [
      "Host: attacker.example",
      "Host: localhost:45731",
      "Origin: http://localhost:5173",
    ],
  },
  {
    name: "duplicate Host where the second is empty",
    lines: [ALLOWED_HOST_LINE, "Host:"],
  },
  {
    name: "duplicate identical Origin",
    lines: [
      ALLOWED_HOST_LINE,
      "Origin: http://localhost:5173",
      "Origin: http://localhost:5173",
    ],
  },
  {
    name: "duplicate conflicting Origin (allowed last)",
    lines: [
      ALLOWED_HOST_LINE,
      "Origin: http://attacker.example",
      "Origin: http://localhost:5173",
    ],
  },
  {
    name: "duplicate conflicting Origin (allowed first)",
    lines: [
      ALLOWED_HOST_LINE,
      "Origin: http://localhost:5173",
      "Origin: http://attacker.example",
    ],
  },
  {
    name: "duplicate Origin where the second is empty",
    lines: [ALLOWED_HOST_LINE, "Origin: http://localhost:5173", "Origin:"],
  },
  {
    name: "duplicate Origin with mixed-case names",
    lines: [
      ALLOWED_HOST_LINE,
      "Origin: http://localhost:5173",
      "ORIGIN: http://127.0.0.1:5173",
    ],
  },
  {
    name: "duplicate Origin with an allowed Host",
    lines: [
      "Host: localhost:45731",
      "origin: http://127.0.0.1:5173",
      "Origin: http://127.0.0.1:5173",
    ],
  },
  {
    name: "duplicate Origin without Host",
    lines: ["Origin: http://localhost:5173", "Origin: http://localhost:5173"],
  },
  {
    name: "duplicate Host and duplicate Origin",
    lines: [
      ALLOWED_HOST_LINE,
      ALLOWED_HOST_LINE,
      "Origin: http://localhost:5173",
      "Origin: http://localhost:5173",
    ],
  },
];

// Malformed header syntax: rejected as unparseable (400); never skipped.
const MALFORMED_CASES = [
  {
    name: "SP before colon on Host",
    lines: ["Host : 127.0.0.1:45731"],
  },
  {
    name: "HTAB before colon on Origin (disallowed value)",
    lines: [ALLOWED_HOST_LINE, "Origin\t: http://attacker.example"],
  },
  {
    name: "SP before colon on Origin (allowed value)",
    lines: [ALLOWED_HOST_LINE, "Origin : http://localhost:5173"],
  },
  {
    name: "leading SP on Host name",
    lines: [" Host: 127.0.0.1:45731"],
  },
  {
    name: "Origin line without colon",
    lines: [ALLOWED_HOST_LINE, "Origin http://attacker.example"],
  },
  {
    name: "unrelated line without colon",
    lines: [ALLOWED_HOST_LINE, "garbage-line"],
  },
  {
    name: "obs-fold continuation after allowed Origin (SP)",
    lines: [
      ALLOWED_HOST_LINE,
      "Origin: http://localhost:5173",
      " .attacker.example",
    ],
  },
  {
    name: "obs-fold continuation after allowed Origin (HTAB)",
    lines: [
      ALLOWED_HOST_LINE,
      "Origin: http://localhost:5173",
      "\t, http://attacker.example",
    ],
  },
  {
    name: "obs-fold continuation after allowed Host",
    lines: ["Host: 127.0.0.1:45731", " attacker.example"],
  },
  {
    name: "obs-fold line carrying a second Origin",
    lines: [ALLOWED_HOST_LINE, "X-Note: a", " Origin: http://attacker.example"],
  },
  {
    name: "bare LF smuggling an Origin line",
    lines: [ALLOWED_HOST_LINE, "X-Note: a\nOrigin: http://attacker.example"],
  },
  {
    name: "bare LF smuggling a Host line",
    lines: ["X-Note: a\nHost: attacker.example", ALLOWED_HOST_LINE],
  },
  {
    name: "bare CR inside Origin value",
    lines: [ALLOWED_HOST_LINE, "Origin: http://localhost:5173\rX: y"],
  },
  {
    name: "empty header name",
    lines: [ALLOWED_HOST_LINE, ": http://attacker.example"],
  },
  {
    name: "non-ASCII lookalike Origin name",
    lines: [ALLOWED_HOST_LINE, "Orİgin: http://attacker.example"],
  },
  {
    name: "NUL in header name",
    lines: [ALLOWED_HOST_LINE, "Origin\u0000: http://attacker.example"],
  },
  {
    name: "separator character in header name",
    lines: [ALLOWED_HOST_LINE, "Origin/x: http://attacker.example"],
  },
];

// ===========================================================================
// A. Allowed connections (deterministic)
// ===========================================================================

for (const { name, lines } of [
  ...ALLOWED_COMBINATIONS,
  ...ALLOWED_SYNTAX_VARIANTS,
]) {
  await deterministic("A", `allowed: ${name}`, (env) => {
    const socket = env.request(buildRequest(lines));
    assertEqual(socket.outcome(), "101", "upgrade");
    assertEqual(env.snapshot().openCharges, 1, "Open charge");
    env.push(frameLine(v1Frame(1000)));
    assertEqual(socket.frameTexts().length, 1, "frames");
    assertEqual(socket.frameTexts()[0], canonicalText(v1Frame(1000)), "frame");
  });
}

await deterministic("A", "allowed clients receive v2 frames", (env) => {
  const clients = ALLOWED_COMBINATIONS.map(({ lines }) =>
    env.request(buildRequest(lines)),
  );
  env.push(frameLine(v2Frame(1)));
  env.push(frameLine(v2Frame(2)));

  for (const client of clients) {
    assertEqual(client.outcome(), "101", "upgrade");
    assertEqual(client.frameTexts().length, 2, "v2 frames");
    assertEqual(client.frameTexts()[1], canonicalText(v2Frame(2)), "frame");
  }
});

await deterministic(
  "A",
  "allowed client joining an established v1 session receives the cached frame",
  (env) => {
    env.push(frameLine(v1Frame(5)));
    const client = env.request(
      buildRequest(["Host: localhost:45731", "Origin: http://localhost:5173"]),
    );
    assertEqual(client.frameTexts().length, 1, "cached replay");
    assertEqual(client.frameTexts()[0], canonicalText(v1Frame(5)), "frame");
  },
);

// ===========================================================================
// B. Host rejection → 400 (deterministic)
// ===========================================================================

await deterministic("B", "missing Host → 400 (Origin absent)", (env) => {
  assertRejectedFake(env, env.request(buildRequest([])), "400", "no Host");
});

await deterministic("B", "missing Host → 400 (allowed Origin)", (env) => {
  assertRejectedFake(
    env,
    env.request(buildRequest(["Origin: http://localhost:5173"])),
    "400",
    "no Host",
  );
});

for (const [label, value] of REJECTED_HOST_VALUES) {
  await deterministic("B", `Host ${label} → 400`, (env) => {
    for (const originLines of [
      [],
      ...ALLOWED_ORIGINS.map((origin) => [originLine(origin)]),
      ["Origin: http://attacker.example"],
    ]) {
      assertRejectedFake(
        env,
        env.request(buildRequest([hostLine(value), ...originLines])),
        "400",
        `${label} with ${originLines[0] ?? "no Origin"}`,
      );
    }

    assertEqual(
      env.snapshot().counters.hostPolicyRejections,
      ALLOWED_ORIGINS.length + 2,
      "host policy counter",
    );
  });
}

// ===========================================================================
// C. Origin rejection → 403 (deterministic)
// ===========================================================================

for (const [label, value] of REJECTED_ORIGIN_VALUES) {
  await deterministic("C", `Origin ${label} → 403`, (env) => {
    for (const host of ALLOWED_HOSTS) {
      assertRejectedFake(
        env,
        env.request(buildRequest([hostLine(host), originLine(value)])),
        "403",
        `${label} with Host ${host}`,
      );
    }

    assertEqual(
      env.snapshot().counters.originPolicyRejections,
      ALLOWED_HOSTS.length,
      "origin policy counter",
    );
  });
}

await deterministic(
  "C",
  "invalid UTF-8 byte appended to an allowed Origin → 403",
  (env) => {
    const request = buildRequest([ALLOWED_HOST_LINE, "Origin: @@"]);
    const bytes = Buffer.from(request, "latin1");
    const index = bytes.indexOf("@@");
    const raw = Buffer.concat([
      bytes.subarray(0, index),
      Buffer.from("http://localhost:5173", "latin1"),
      Buffer.from([0xa0]),
      bytes.subarray(index + 2),
    ]);
    assertRejectedFake(env, env.request(raw), "403", "raw 0xA0");
  },
);

// ===========================================================================
// D. Duplicate and ambiguous headers → 400 (deterministic)
// ===========================================================================

for (const { name, lines } of DUPLICATE_CASES) {
  await deterministic("D", `${name} → 400`, (env) => {
    assertRejectedFake(env, env.request(buildRequest(lines)), "400", name);
    assertEqual(
      env.snapshot().counters.duplicatePolicyHeaderRejections,
      1,
      "duplicate counter",
    );
  });
}

for (const { name, lines } of MALFORMED_CASES) {
  await deterministic("D", `malformed: ${name} → 400`, (env) => {
    assertRejectedFake(env, env.request(buildRequest(lines)), "400", name);
  });
}

await deterministic(
  "D",
  "duplicate policy header precedes path and upgrade checks",
  (env) => {
    const lines = [ALLOWED_HOST_LINE, ALLOWED_HOST_LINE];
    assertRejectedFake(
      env,
      env.request(buildRequest(lines, { path: "/other" })),
      "400",
      "duplicate + wrong path",
    );
    assertRejectedFake(
      env,
      env.request(buildRequest(lines, { upgrade: false })),
      "400",
      "duplicate + no upgrade",
    );
  },
);

// ===========================================================================
// E. Rejection precedence (deterministic)
// ===========================================================================

await deterministic(
  "E",
  "path and upgrade failures keep 404 and 426 regardless of Host/Origin",
  (env) => {
    const bad = ["Host: attacker.example", "Origin: http://attacker.example"];
    assertRejectedFake(
      env,
      env.request(buildRequest(bad, { path: "/other" })),
      "404",
      "wrong path",
    );
    assertRejectedFake(
      env,
      env.request(buildRequest(bad, { upgrade: false })),
      "426",
      "no upgrade",
    );
    assertRejectedFake(
      env,
      env.request(buildRequest([], { path: "/other" })),
      "404",
      "wrong path, no Host",
    );
  },
);

await deterministic(
  "E",
  "invalid Host takes precedence over invalid Origin",
  (env) => {
    assertRejectedFake(
      env,
      env.request(
        buildRequest([
          "Host: attacker.example",
          "Origin: http://attacker.example",
        ]),
      ),
      "400",
      "both invalid",
    );
    assertEqual(env.snapshot().counters.originPolicyRejections, 0, "origin");
  },
);

await deterministic(
  "E",
  "policy rejection precedes the Open-client capacity check",
  (env) => {
    const allowed = buildRequest([
      ALLOWED_HOST_LINE,
      "Origin: http://localhost:5173",
    ]);

    for (let index = 0; index < MAX_OPEN_CLIENTS; index += 1) {
      assertEqual(env.request(allowed).outcome(), "101", "fill Open");
    }

    const forbidden = env.request(
      buildRequest([ALLOWED_HOST_LINE, "Origin: http://attacker.example"]),
    );
    assertEqual(forbidden.outcome(), "403", "403 at capacity");
    const badHost = env.request(buildRequest(["Host: attacker.example"]));
    assertEqual(badHost.outcome(), "400", "400 at capacity");
    const ninth = env.request(allowed);
    assertEqual(ninth.outcome(), "503", "allowed ninth → 503");
    assertEqual(env.snapshot().openCharges, MAX_OPEN_CLIENTS, "Open charges");
  },
);

await deterministic(
  "E",
  "oversized handshake with an allowed Origin is still 400",
  (env) => {
    const base = buildRequest([
      ALLOWED_HOST_LINE,
      "Origin: http://localhost:5173",
      "X-Pad: ",
    ]);
    const request = buildRequest([
      ALLOWED_HOST_LINE,
      "Origin: http://localhost:5173",
      `X-Pad: ${"p".repeat(MAX_HANDSHAKE_BYTES - base.length + 1)}`,
    ]);
    assertEqual(Buffer.byteLength(request), MAX_HANDSHAKE_BYTES + 1, "size");
    assertRejectedFake(env, env.request(request), "400", "4097 B");
  },
);

// ===========================================================================
// F. Privacy and producer-session isolation (deterministic)
// ===========================================================================

const REJECTED_SAMPLES = [
  { status: "400", lines: ["Host: attacker.example:45731"] },
  { status: "400", lines: [] },
  {
    status: "403",
    lines: [ALLOWED_HOST_LINE, "Origin: http://attacker.example"],
  },
  { status: "403", lines: [ALLOWED_HOST_LINE, "Origin:"] },
  { status: "403", lines: [ALLOWED_HOST_LINE, "Origin: null"] },
  {
    status: "400",
    lines: [
      ALLOWED_HOST_LINE,
      "Origin: http://localhost:5173",
      "Origin: http://attacker.example",
    ],
  },
  {
    status: "400",
    lines: [ALLOWED_HOST_LINE, "Origin : http://localhost:5173"],
  },
];

const sessionState = (env) => {
  const { versionLock, latestTimestampMs, cachedFrameBytes } = env.snapshot();
  return JSON.stringify({ versionLock, latestTimestampMs, cachedFrameBytes });
};

await deterministic(
  "F",
  "policy applies before the first producer frame; session state untouched",
  (env) => {
    const before = sessionState(env);
    const rejected = REJECTED_SAMPLES.map(({ lines }) =>
      env.request(buildRequest(lines)),
    );
    assertEqual(sessionState(env), before, "session state");
    assertEqual(env.snapshot().versionLock, null, "no version lock");
    env.push(frameLine(v1Frame(1)));
    env.push(frameLine(v1Frame(2)));

    REJECTED_SAMPLES.forEach(({ status }, index) =>
      assertRejectedFake(env, rejected[index], status, `sample ${index}`),
    );
  },
);

for (const [version, makeFrame] of [
  [1, v1Frame],
  [2, v2Frame],
]) {
  await deterministic(
    "F",
    `established v${version} session: rejected clients get no replay or live frame; allowed clients continue`,
    (env) => {
      const allowed = env.request(
        buildRequest([ALLOWED_HOST_LINE, "Origin: http://127.0.0.1:5173"]),
      );
      env.push(frameLine(makeFrame(10)));
      const before = sessionState(env);
      const rejected = REJECTED_SAMPLES.map(({ lines }) =>
        env.request(buildRequest(lines)),
      );
      assertEqual(sessionState(env), before, "session state unchanged");
      env.push(frameLine(makeFrame(11)));
      env.push(frameLine(makeFrame(12)));

      REJECTED_SAMPLES.forEach(({ status }, index) =>
        assertRejectedFake(env, rejected[index], status, `sample ${index}`, 1),
      );
      assertEqual(allowed.frameTexts().length, 3, "allowed client frames");
      assertEqual(
        allowed.frameTexts()[2],
        canonicalText(makeFrame(12)),
        "latest frame",
      );
      assertEqual(env.snapshot().versionLock, version, "version lock");
    },
  );
}

await deterministic(
  "F",
  "rejection responses reflect no request values and logs record none",
  (env) => {
    const requests = [
      buildRequest([`Host: ${SECRET_MARKER}:45731`]),
      buildRequest([ALLOWED_HOST_LINE, `Origin: http://${SECRET_MARKER}`]),
      buildRequest([
        ALLOWED_HOST_LINE,
        `Origin: ${SECRET_MARKER}`,
        `Origin: ${SECRET_MARKER}`,
      ]),
      buildRequest([`${SECRET_MARKER} : x`, ALLOWED_HOST_LINE]),
      buildRequest([ALLOWED_HOST_LINE, `Origin: http://${SECRET_MARKER}`], {
        key: `${SECRET_MARKER}AAAAAAAA==`,
      }),
    ];

    for (const request of requests) {
      const socket = env.request(request);
      assert(socket.endPayload !== null, "rejected");
      const text = socket.endPayload.toString("latin1");
      assert(!text.includes(SECRET_MARKER), "no marker in response");
      assert(!text.includes("attacker"), "no request value in response");
      assert(
        [...REJECTION_BY_STATUS.values()].some((response) =>
          response.equals(socket.endPayload),
        ),
        "response is a preformatted constant",
      );
    }
  },
);

// ===========================================================================
// G. Resource ownership with policy rejections (deterministic)
// ===========================================================================

await runTest(
  "deterministic",
  "G",
  "403 response is fixed, ≤ 160 B, and the retained-payload budget is unchanged",
  async () => {
    const forbidden = REJECTION_RESPONSES.forbidden;
    assert(
      forbidden.toString("latin1").startsWith("HTTP/1.1 403 Forbidden\r\n"),
      "403 status line",
    );
    assertEqual(forbidden.length, 116, "403 size");

    for (const [name, response] of Object.entries(REJECTION_RESPONSES)) {
      assert(
        response.length <= MAX_REJECTION_RESPONSE_BYTES,
        `${name} is ${response.length} B`,
      );
    }

    const budget =
      MAX_OPEN_CLIENTS * MAX_CLIENT_PENDING_BYTES +
      MAX_PENDING_HANDSHAKES * MAX_HANDSHAKE_BYTES +
      MAX_CONNECTION_RECORDS * MAX_REJECTION_RESPONSE_BYTES +
      MAX_LINE_BYTES +
      2048;
    assertEqual(budget, 106240, "retained payload budget");
  },
);

await deterministic(
  "G",
  "policy-rejected records stay owned until 'close' and allocate no Open charge",
  async (env) => {
    const forbidden = env.request(
      buildRequest([ALLOWED_HOST_LINE, "Origin: http://attacker.example"]),
    );
    const badHost = env.request(buildRequest(["Host: attacker.example"]));
    let snapshot = env.snapshot();
    assertEqual(snapshot.states.Rejecting, 2, "Rejecting");
    assertEqual(snapshot.openCharges, 0, "no Open charge");
    assertEqual(snapshot.handshakingCharges, 0, "handshake charges released");
    assertEqual(snapshot.timers, 2, "one linger timer each");
    assert(
      !env.logs.some((message) => message.includes("client connected")),
      "no connect log",
    );

    // Late input during Rejecting is discarded (no upgrade, no retention).
    forbidden.sendRequest(buildRequest([ALLOWED_HOST_LINE]));
    assertEqual(forbidden.writtenText.length, 0, "no late upgrade");

    await delay(REJECT_LINGER_MS + 150);
    snapshot = env.snapshot();
    assertEqual(forbidden.destroyCalls, 1, "linger destroys");
    assertEqual(badHost.destroyCalls, 1, "linger destroys");
    assertEqual(snapshot.states.Closing, 2, "Closing after linger");
    assertEqual(snapshot.records, 2, "records retained until 'close'");
    assertEqual(snapshot.counters.rejectLingerExpirations, 2, "lingers");

    forbidden.completeClose();
    badHost.completeClose();
    assertEqual(env.snapshot().records, 0, "released on 'close'");
  },
);

await deterministic(
  "G",
  "policy-rejected churn cannot bypass the 24-record cap",
  (env) => {
    const allowed = [];

    for (let index = 0; index < MAX_OPEN_CLIENTS; index += 1) {
      allowed.push(
        env.request(
          buildRequest([ALLOWED_HOST_LINE, "Origin: http://localhost:5173"]),
        ),
      );
    }

    const rejected = [];

    for (
      let index = 0;
      index < MAX_CONNECTION_RECORDS - MAX_OPEN_CLIENTS;
      index += 1
    ) {
      const lines =
        index % 2 === 0
          ? [ALLOWED_HOST_LINE, "Origin: http://attacker.example"]
          : ["Host: attacker.example"];
      rejected.push(env.request(buildRequest(lines)));
    }

    assertEqual(env.snapshot().records, MAX_CONNECTION_RECORDS, "records");
    const overflow = env.connect();
    assertEqual(overflow.destroyCalls, 1, "overflow destroyed at acceptance");
    assertEqual(overflow.listenerCount("close"), 0, "no record for overflow");
    assertEqual(overflow.endPayload, null, "no response for overflow");
    assertEqual(
      env.snapshot().counters.connectionOverflowDestroys,
      1,
      "overflow counter",
    );

    // Releasing one rejected record frees exactly one slot.
    rejected[0].completeClose();
    const replacement = env.request(
      buildRequest([ALLOWED_HOST_LINE, "Origin: http://127.0.0.1:5173"]),
    );
    assertEqual(replacement.outcome(), "503", "allowed but Open is full");

    env.push(frameLine(v1Frame(1)));

    for (const client of allowed) {
      assertEqual(client.frameTexts().length, 1, "healthy client frame");
    }
  },
);

await deterministic(
  "G",
  "shutdown destroys policy-rejected records and completes only after 'close'",
  async (env) => {
    const sockets = [
      env.request(buildRequest([ALLOWED_HOST_LINE, "Origin: null"])),
      env.request(buildRequest(["Host: localhost"])),
      env.request(buildRequest([ALLOWED_HOST_LINE, ALLOWED_HOST_LINE])),
      env.request(buildRequest([ALLOWED_HOST_LINE])),
    ];
    let completed = false;
    env.bridge.shutdown(() => {
      completed = true;
    });

    for (const socket of sockets) {
      assertEqual(socket.destroyCalls, 1, "destroyed by shutdown");
    }

    assertEqual(env.snapshot().timers, 0, "timers cleared");
    await delay(10);
    assert(!completed, "not complete before 'close'");

    for (const socket of sockets) {
      socket.completeClose();
    }

    await delay(0);
    assert(completed, "complete after every 'close'");
  },
);

// ===========================================================================
// H. Real loopback TCP (in-process listener)
// ===========================================================================

await realSocket(
  "H",
  "real socket: every allowed Host/Origin combination and syntax variant upgrades and receives frames",
  async (env) => {
    const clients = [];

    for (const { lines } of [
      ...ALLOWED_COMBINATIONS,
      ...ALLOWED_SYNTAX_VARIANTS,
    ]) {
      const client = await env.connect(buildRequest(lines));
      assertEqual(client.status, "101", lines.join(" | "));
      clients.push(client);

      // Keep within the Open cap: close earlier clients once 8 are open.
      if (clients.length === MAX_OPEN_CLIENTS) {
        env.push(frameLine(v1Frame(clients.length)));
        await waitUntil(
          () => clients.every((c) => c.frames.length >= 1),
          2000,
          "frames",
        );

        for (const done of clients.splice(0)) {
          done.socket.destroy();
          await done.closedPromise;
        }

        await waitUntil(
          () => env.snapshot().records === 0,
          2000,
          "records drained",
        );
      }
    }

    const expected = canonicalText(v1Frame(100));
    env.push(frameLine(v1Frame(100)));
    await waitUntil(
      () => clients.every((client) => client.frames.at(-1) === expected),
      2000,
      "canonical frame on every remaining client",
    );
  },
);

const realRejectionTable = (group, name, cases) =>
  realSocket(
    group,
    `real socket: ${name}`,
    async (env) => {
      env.push(frameLine(v1Frame(1)));

      for (const { label, request, status } of cases) {
        const client = await env.connect(request);
        await assertRejectedReal(client, status, label);
      }

      // Rejected clients are closed by the peer or by linger; nothing leaks.
      await waitUntil(
        () => env.snapshot().records === 0,
        REJECT_LINGER_MS + 1000,
        "rejected records released",
      );
      assertEqual(env.snapshot().openCharges, 0, "no Open charge");
      assertEqual(env.snapshot().latestTimestampMs, 1, "session unchanged");
    },
    60000,
  );

await realRejectionTable("H", "Host rejection table → 400", [
  { label: "missing", request: buildRequest([]), status: "400" },
  ...REJECTED_HOST_VALUES.flatMap(([label, value]) => [
    {
      label: `${label} (no Origin)`,
      request: buildRequest([hostLine(value)]),
      status: "400",
    },
    {
      label: `${label} (allowed Origin)`,
      request: buildRequest([hostLine(value), "Origin: http://localhost:5173"]),
      status: "400",
    },
  ]),
]);

await realRejectionTable(
  "H",
  "Origin rejection table → 403",
  REJECTED_ORIGIN_VALUES.flatMap(([label, value]) =>
    ALLOWED_HOSTS.map((host) => ({
      label: `${label} (Host ${host})`,
      request: buildRequest([hostLine(host), originLine(value)]),
      status: "403",
    })),
  ),
);

await realRejectionTable(
  "H",
  "duplicate and malformed header table → 400",
  [...DUPLICATE_CASES, ...MALFORMED_CASES].map(({ name, lines }) => ({
    label: name,
    request: buildRequest(lines),
    status: "400",
  })),
);

for (const version of [1, 2]) {
  await realSocket(
    "H",
    `real socket: established v${version} session — rejected peers get no 101, replay, or live frame; allowed peer continues`,
    async (env) => {
      const makeFrame = version === 1 ? v1Frame : v2Frame;
      const allowed = await env.connect(
        buildRequest([
          "Host: localhost:45731",
          "Origin: http://localhost:5173",
        ]),
      );
      env.push(frameLine(makeFrame(1)));
      await waitUntil(() => allowed.frames.length === 1, 2000, "first frame");
      const before = sessionState(env);
      const rejected = [];

      for (const { status, lines } of REJECTED_SAMPLES) {
        rejected.push({
          status,
          client: await env.connect(buildRequest(lines)),
        });
      }

      env.push(frameLine(makeFrame(2)));
      env.push(frameLine(makeFrame(3)));
      await waitUntil(() => allowed.frames.length === 3, 2000, "live frames");

      for (const [index, { status, client }] of rejected.entries()) {
        await assertRejectedReal(client, status, `sample ${index}`);
      }

      assertEqual(allowed.frames[2], canonicalText(makeFrame(3)), "frame");
      assert(!allowed.closed, "allowed peer stays open");
      const after = JSON.parse(sessionState(env));
      const prior = JSON.parse(before);
      assertEqual(after.versionLock, prior.versionLock, "version lock");
      assertEqual(after.latestTimestampMs, 3, "only producer frames advance");
    },
  );
}

for (let iteration = 1; iteration <= 3; iteration += 1) {
  await realSocket(
    "H",
    `real socket: rejected-connection churn leaves a healthy client unaffected (iteration ${iteration})`,
    async (env) => {
      const healthy = await env.connect(
        buildRequest([ALLOWED_HOST_LINE, "Origin: http://127.0.0.1:5173"]),
      );
      assertEqual(healthy.status, "101", "healthy upgrade");
      let maxRecords = 0;
      let maxOpen = 0;
      const sample = () => {
        const snapshot = env.snapshot();
        maxRecords = Math.max(maxRecords, snapshot.records);
        maxOpen = Math.max(maxOpen, snapshot.openCharges);
      };
      const sampler = setInterval(sample, 1);
      const churnRequests = REJECTED_SAMPLES.map(({ lines }) =>
        buildRequest(lines),
      );
      let timestamp = 0;

      try {
        for (let round = 0; round < 25; round += 1) {
          const batch = await Promise.all(
            churnRequests.map((request) => env.connect(request)),
          );
          sample();
          timestamp += 1;
          env.push(frameLine(v1Frame(timestamp)));
          await Promise.all(
            batch.map((client, index) =>
              assertRejectedReal(
                client,
                REJECTED_SAMPLES[index].status,
                `churn round ${round} sample ${index}`,
              ),
            ),
          );
        }
      } finally {
        clearInterval(sampler);
      }

      await waitUntil(
        () => healthy.frames.length === timestamp,
        2000,
        "healthy frames",
      );
      assert(!healthy.closed, "healthy client stays open");
      assertEqual(
        healthy.frames.at(-1),
        canonicalText(v1Frame(timestamp)),
        "latest frame",
      );
      assert(maxRecords <= MAX_CONNECTION_RECORDS, `max records ${maxRecords}`);
      assertEqual(maxOpen, 1, "only the healthy client holds an Open charge");
    },
    60000,
  );
}

await realSocket(
  "H",
  "real socket: shutdown with policy-rejected and allowed peers",
  async (env) => {
    const allowed = await env.connect(
      buildRequest([ALLOWED_HOST_LINE, "Origin: http://localhost:5173"]),
    );
    // Non-cooperative peers: they never read or close on their own.
    const lingering = [];

    for (const lines of [
      [ALLOWED_HOST_LINE, "Origin: http://attacker.example"],
      ["Host: attacker.example"],
    ]) {
      const socket = net.connect({
        port: env.port,
        host: HOST,
        allowHalfOpen: true,
      });
      socket.on("error", () => {});
      await new Promise((resolve) => socket.once("connect", resolve));
      socket.write(buildRequest(lines));
      lingering.push(socket);
    }

    await waitUntil(
      () => env.snapshot().states.Rejecting === 2,
      2000,
      "Rejecting records",
    );
    await new Promise((resolve) => env.bridge.shutdown(resolve));
    const state = env.snapshot();
    assertEqual(state.records, 0, "records after shutdown");
    assertEqual(state.timers, 0, "timers after shutdown");
    assertEqual(state.openCharges + state.handshakingCharges, 0, "charges");
    await allowed.closedPromise;

    for (const socket of lingering) {
      socket.destroy();
    }
  },
  10000,
);

// ===========================================================================
// I. Real bridge process on the production endpoint
// ===========================================================================

const startBridgeProcess = async () => {
  const child = spawn(process.execPath, ["tools/motion-ws-bridge.mjs"], {
    stdio: ["pipe", "ignore", "pipe"],
  });
  const state = { stderr: "", exit: null };
  const exited = new Promise((resolve) => {
    child.once("exit", (code, signal) => {
      state.exit = { code, signal };
      resolve(state.exit);
    });
  });

  child.on("error", () => {});
  child.stdin.on("error", () => {});
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    state.stderr += chunk;
  });

  const stop = async () => {
    if (state.exit !== null) {
      return;
    }

    child.stdin.destroy();
    child.kill("SIGINT");
    const timer = setTimeout(() => {
      if (state.exit === null) {
        child.kill("SIGKILL");
      }
    }, 1000);
    await exited;
    clearTimeout(timer);
  };

  await waitUntil(
    () =>
      state.stderr.includes("listening") ||
      state.stderr.includes("server error") ||
      state.exit !== null,
    5000,
    "bridge process start",
  ).catch(async (error) => {
    await stop();
    throw error;
  });

  if (!state.stderr.includes("listening")) {
    await stop();
    throw new Error(
      `bridge process did not start; port ${PORT} may be in use by another process (it is not taken over)`,
    );
  }

  return { child, state, stop };
};

await runTest(
  "real-process",
  "I",
  "real process: production endpoint enforces Host/Origin for v1 and v2 sessions",
  async () => {
    for (const [version, makeFrame] of [
      [1, v1Frame],
      [2, v2Frame],
    ]) {
      const bridge = await startBridgeProcess();
      const clients = [];

      try {
        const browserLike = await connectRaw(
          PORT,
          buildRequest([
            "Host: 127.0.0.1:45731",
            "Origin: http://localhost:5173",
          ]),
        );
        const nodeLike = await connectRaw(
          PORT,
          buildRequest([ALLOWED_HOST_LINE]),
        );
        clients.push(browserLike, nodeLike);
        assertEqual(browserLike.status, "101", "allowed Origin upgrade");
        assertEqual(nodeLike.status, "101", "absent Origin upgrade");
        bridge.child.stdin.write(frameLine(makeFrame(1)));
        await waitUntil(
          () => browserLike.frames.length === 1 && nodeLike.frames.length === 1,
          3000,
          "first frame",
        );

        const rejectedCases = [
          ["403", [ALLOWED_HOST_LINE, "Origin: http://attacker.example"]],
          ["403", [ALLOWED_HOST_LINE, "Origin: null"]],
          [
            "400",
            [
              "Host: rebind.attacker.example:45731",
              "Origin: http://localhost:5173",
            ],
          ],
          [
            "400",
            [
              ALLOWED_HOST_LINE,
              "Origin: http://localhost:5173",
              "Origin: http://localhost:5173",
            ],
          ],
        ];

        for (const [status, lines] of rejectedCases) {
          const client = await connectRaw(PORT, buildRequest(lines));
          clients.push(client);
          bridge.child.stdin.write(frameLine(makeFrame(clients.length)));
          await assertRejectedReal(client, status, lines.join(" | "));
        }

        await waitUntil(
          () => browserLike.frames.length === 1 + rejectedCases.length,
          3000,
          "allowed clients keep receiving",
        );
        assertEqual(nodeLike.frames.length, 1 + rejectedCases.length, "frames");
        assert(
          !bridge.state.stderr.includes("attacker"),
          "stderr records no request values",
        );
      } finally {
        for (const client of clients) {
          client.socket.destroy();
        }

        await bridge.stop();
      }
    }
  },
  30000,
);

// ---- report ------------------------------------------------------------------

const summary = {};

for (const result of results) {
  summary[result.kind] ??= { pass: 0, fail: 0, "not-run": 0 };
  summary[result.kind][result.status] += 1;
}

for (const result of results) {
  if (result.status === "fail") {
    console.error(
      `FAIL [${result.kind}] ${result.group}: ${result.name}: ${result.error}`,
    );
  } else if (result.status === "not-run") {
    console.log(
      `NOT RUN [${result.kind}] ${result.group}: ${result.name}: ${result.error}`,
    );
  }
}

for (const [kind, counts] of Object.entries(summary)) {
  console.log(
    `MotionFrame bridge P2-O ${kind}: ${counts.pass} passed, ${counts.fail} failed, ${counts["not-run"]} not run.`,
  );
}

if (results.some((result) => result.status === "fail")) {
  process.exit(1);
}

console.log("MotionFrame WebSocket bridge Host/Origin policy checks passed.");
