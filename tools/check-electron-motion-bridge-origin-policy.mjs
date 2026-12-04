#!/usr/bin/env node
// Electron in-process MotionFrame bridge Host/Origin policy checker
// (Phase E / P3-O; Phase D-R1 OP-1..OP-6, owner decision OD-D7).
//
// Exercises the candidate `apps/desktop/src/main/motionBridgeServer.ts` as it
// is built by electron-vite's main-process build, emitted to a temporary
// directory outside the repository. A fresh module instance is used for
// every test:
//
//   - deterministic: `node:net` and the timer functions are replaced by
//     in-memory fakes, so time and each socket's 'close' are controlled;
//   - real-socket: real `node:net` on IPv4 loopback; the fixed endpoint
//     (127.0.0.1:45731) is asserted and the port is remapped to a free one;
//   - parity: the same request vectors (`motion-ws-origin-policy-cases.mjs`)
//     run against the actual standalone bridge (`tools/motion-ws-bridge.mjs`)
//     and the built Electron bridge, and both are compared with the adopted
//     contract written in that module, not with each other's output.
//
// Synthetic requests and MotionFrames only. No Electron GUI, native tracker,
// camera, browser, OBS, or network beyond loopback. Run under
// `ELECTRON_RUN_AS_NODE=1 electron` to qualify Electron's embedded Node.js.
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
// Test-side reference only: expected canonical projections.
import { parsePublicMotionFrameText } from "../packages/motion-protocol/src/motion-frame-validation.js";
// The actual standalone bridge implementation, for cross-bridge parity.
import { createMotionBridge } from "./motion-ws-bridge.mjs";
import {
  ALLOWED_COMBINATIONS,
  ALLOWED_HOST_LINE,
  DUPLICATE_CASES,
  EXPECTED_REJECTION_RESPONSES,
  MALFORMED_CASES,
  POLICY_HOSTS,
  POLICY_ORIGINS,
  REJECTED_HOST_VALUES,
  REJECTED_ORIGIN_VALUES,
  SECRET_MARKER,
  buildPolicyVectors,
  buildRequest,
  hostLine,
  originLine,
} from "./motion-ws-origin-policy-cases.mjs";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const desktopDir = join(repoRoot, "apps", "desktop");
const bridgeSourcePath = join(
  desktopDir,
  "src",
  "main",
  "motionBridgeServer.ts",
);

const ENDPOINT_HOST = "127.0.0.1";
const ENDPOINT_PORT = 45731;
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

// Adopted bounds (Phase D-R1 TB-3..TB-8, Phase D-R2 CR-1..CR-9).
const MAX_CONNECTION_RECORDS = 24;
const MAX_OPEN_CLIENTS = 8;
const MAX_PENDING_HANDSHAKES = 8;
const MAX_HANDSHAKE_BYTES = 4096;
const HANDSHAKE_TIMEOUT_MS = 2000;
const MAX_CLIENT_PENDING_BYTES = 8192;
const MAX_REJECTION_RESPONSE_BYTES = 160;
const REJECT_LINGER_MS = 1000;
const MAX_PRODUCER_CARRY_BYTES = 2048;
const RETAINED_PAYLOAD_BUDGET = 106240;
const FORBIDDEN_RESPONSE_BYTES = 116;

const FOREIGN_ORIGIN_LINE = "Origin: http://attacker.example";
const ALLOWED_ORIGIN_LINE = `Origin: ${POLICY_ORIGINS[0]}`;

// ---- harness ---------------------------------------------------------------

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

const assertDeepEqual = (actual, expected, message) => {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);

  if (a !== e) {
    throw new Error(`${message}: expected ${e}, got ${a}`);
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

const info = (kind, group, name) => {
  results.push({ kind, group, name, status: "info" });
};

// ---- synthetic fixtures ----------------------------------------------------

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

const canonicalText = (frame) => {
  const result = parsePublicMotionFrameText(JSON.stringify(frame));
  assert(result.ok, "fixture must be a valid public MotionFrame");
  return JSON.stringify(result.frame);
};

const allowedRequest = () =>
  buildRequest([ALLOWED_HOST_LINE, ALLOWED_ORIGIN_LINE]);

const keyOf = (request) =>
  /Sec-WebSocket-Key: ([^\r]*)\r\n/.exec(
    Buffer.isBuffer(request) ? request.toString("latin1") : request,
  )?.[1] ?? null;

const createWebSocketAccept = (key) =>
  crypto.createHash("sha1").update(`${key}${WS_GUID}`).digest("base64");

// Server-to-client frames must be unmasked, unfragmented text frames.
const decodeTextFrame = (buffer) => {
  if (buffer.length < 2) {
    return null;
  }

  let payloadLength = buffer[1] & 0x7f;
  let offset = 2;

  assert((buffer[0] & 0x80) === 0x80, "fragmented server frame");
  assertEqual(buffer[0] & 0x0f, 0x1, "server frame opcode");
  assert((buffer[1] & 0x80) === 0, "masked server frame");
  assert(payloadLength !== 127, "64-bit server frame length");

  if (payloadLength === 126) {
    if (buffer.length < 4) {
      return null;
    }

    payloadLength = buffer.readUInt16BE(2);
    offset = 4;
  }

  if (buffer.length < offset + payloadLength) {
    return null;
  }

  return {
    text: buffer.subarray(offset, offset + payloadLength).toString("utf8"),
    remaining: buffer.subarray(offset + payloadLength),
  };
};

// ---- build the candidate with electron-vite --------------------------------

const tmpRoot = mkdtempSync(join(os.tmpdir(), "lvk-electron-bridge-origin-"));
let bridgeBundlePath = null;
let bridgeSource = null;
let compiledBridge = null;

// Same main-only electron-vite build as the P3a checker, run from the desktop
// package directory (its package.json drives externalization).
const buildBridgeWithElectronVite = () => {
  const electronViteEntry = createRequire(
    join(desktopDir, "package.json"),
  ).resolve("electron-vite");
  const outDir = join(tmpRoot, "bridge");
  const configFile = join(tmpRoot, "bridge.electron-vite.config.mjs");
  const config = {
    main: {
      build: { lib: { entry: bridgeSourcePath }, outDir, emptyOutDir: true },
    },
  };
  writeFileSync(configFile, `export default ${JSON.stringify(config)};\n`);
  const script =
    'import { pathToFileURL } from "node:url";' +
    "const [entry, configFile] = process.argv.slice(1);" +
    "const { build } = await import(pathToFileURL(entry).href);" +
    'await build({ configFile, logLevel: "warn", ignoreConfigWarning: true });';
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", script, electronViteEntry, configFile],
    { cwd: desktopDir, encoding: "utf8", timeout: 120000 },
  );

  if (result.status !== 0) {
    throw new Error(
      `electron-vite build failed (status ${result.status}; is @lvk/motion-protocol built?): ` +
        `${(result.stderr || result.error?.message || "").slice(-1500)}`,
    );
  }

  const files = readdirSync(outDir).filter((file) => /\.c?js$/.test(file));
  assertEqual(files.length, 1, "bridge build emits one entry file");
  return join(outDir, files[0]);
};

const BUNDLE_PARAMETERS = [
  "exports",
  "require",
  "module",
  "__filename",
  "__dirname",
  "setTimeout",
  "clearTimeout",
];

// Fresh module state per call. Only `node:net` and the timers are replaced.
const instantiateBridge = ({ net: netOverride = null, timers = null } = {}) => {
  const requireFromBundle = createRequire(bridgeBundlePath);
  const module = { exports: {} };
  const bundleRequire = (id) => {
    if (netOverride !== null && (id === "node:net" || id === "net")) {
      return netOverride;
    }

    return requireFromBundle(id);
  };

  compiledBridge(
    module.exports,
    bundleRequire,
    module,
    bridgeBundlePath,
    dirname(bridgeBundlePath),
    timers?.setTimeout ?? setTimeout,
    timers?.clearTimeout ?? clearTimeout,
  );

  return module.exports;
};

// ---- deterministic platform fakes ------------------------------------------

class FakeTimers {
  constructor() {
    this.now = 0;
    this.nextId = 1;
    this.pending = new Map();
    this.setTimeout = (callback, ms) => {
      const handle = { id: this.nextId, callback, due: this.now + ms };
      this.nextId += 1;
      this.pending.set(handle.id, handle);
      return handle;
    };
    this.clearTimeout = (handle) => {
      if (handle !== null && typeof handle === "object") {
        this.pending.delete(handle.id);
      }
    };
  }

  get count() {
    return this.pending.size;
  }

  advance(ms) {
    const target = this.now + ms;

    for (;;) {
      let next = null;

      for (const handle of this.pending.values()) {
        if (
          handle.due <= target &&
          (next === null ||
            handle.due < next.due ||
            (handle.due === next.due && handle.id < next.id))
        ) {
          next = handle;
        }
      }

      if (next === null) {
        break;
      }

      this.pending.delete(next.id);
      this.now = next.due;
      next.callback();
    }

    this.now = target;
  }
}

// Shared by both bridges (they use the same socket surface). After
// destroy(), queued output and write callbacks are released only when the
// test emits 'close' (the runtime ordering qualified by the P3a checker).
class FakeSocket extends EventEmitter {
  constructor() {
    super();
    this.writableLength = 0;
    this.destroyed = false;
    this.destroyCalls = 0;
    this.pendingWrites = [];
    this.frames = [];
    this.texts = [];
    this.endPayload = null;
    this.endCalls = 0;
    this.closeEmitted = false;
    this.request = null;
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
      this.texts.push(data);
    } else {
      this.frames.push(data);
    }

    this.writableLength += bytes;
    this.pendingWrites.push({ bytes, callback });
    return true;
  }

  end(data) {
    this.endCalls += 1;

    if (this.destroyed) {
      return this;
    }

    if (data !== undefined) {
      this.endPayload = Buffer.from(data);
      this.writableLength += this.endPayload.length;
      this.pendingWrites.push({
        bytes: this.endPayload.length,
        callback: undefined,
      });
    }

    return this;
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

  send(request) {
    this.request = Buffer.isBuffer(request)
      ? request
      : Buffer.from(request, "utf8");
    this.emit("data", this.request);
  }

  hasRecord() {
    return this.listenerCount("close") > 0;
  }

  /** "101", the rejection status, "destroyed" at acceptance, or "none". */
  outcome() {
    if (this.texts[0]?.startsWith("HTTP/1.1 101 ")) {
      return "101";
    }

    if (this.endPayload !== null) {
      return this.endPayload.toString("latin1").split(" ")[1];
    }

    return this.destroyed && !this.hasRecord() ? "destroyed" : "none";
  }

  acceptValid() {
    const accept = this.texts[0]
      ?.split("\r\n")
      .find((line) => line.toLowerCase().startsWith("sec-websocket-accept:"));
    return (
      accept !== undefined &&
      accept.slice(accept.indexOf(":") + 1).trim() ===
        createWebSocketAccept(keyOf(this.request))
    );
  }

  frameTexts() {
    return this.frames.map((frame) => decodeTextFrame(frame).text);
  }
}

class FakeServer extends EventEmitter {
  constructor(env) {
    super();
    this.env = env;
    this.listenCalls = [];
    this.closeCalls = 0;
  }

  listen(...args) {
    this.listenCalls.push(args);
    return this;
  }

  close(callback) {
    this.closeCalls += 1;

    if (typeof callback === "function") {
      process.nextTick(callback);
    }

    return this;
  }

  accept() {
    const socket = new FakeSocket();
    this.env.sockets.push(socket);
    this.emit("connection", socket);
    return socket;
  }
}

const createElectronFakeEnv = () => {
  const timers = new FakeTimers();
  const env = { timers, servers: [], sockets: [] };
  const fakeNet = {
    createServer: () => {
      const server = new FakeServer(env);
      env.servers.push(server);
      return server;
    },
  };
  const api = instantiateBridge({ net: fakeNet, timers });

  Object.assign(env, {
    api,
    server: () => env.servers.at(-1),
    start: () => {
      const before = env.servers.length;
      api.startMotionBridgeServer();

      if (env.servers.length > before) {
        env.server().emit("listening");
      }

      return env.server();
    },
    stop: () => api.stopMotionBridgeServer(),
    publish: (frame) => api.publishMotionFrameLine(JSON.stringify(frame)),
    connect: (server = env.server()) => server.accept(),
    request: (request, server = env.server()) => {
      const socket = server.accept();
      socket.send(request);
      return socket;
    },
    liveRecords: () =>
      env.sockets.filter((socket) => socket.hasRecord() && !socket.closeEmitted)
        .length,
    closeAll: () => {
      for (const socket of env.sockets) {
        if (socket.hasRecord() && !socket.closeEmitted) {
          socket.completeClose();
        }
      }
    },
    dispose: () => {
      api.stopMotionBridgeServer();
      env.closeAll();
      assertEqual(env.liveRecords(), 0, "records after dispose");
      assertEqual(timers.count, 0, "timers after stop and close");
    },
  });

  return env;
};

const createStandaloneFakeEnv = () => {
  const logs = [];
  const bridge = createMotionBridge({ log: (message) => logs.push(message) });
  const sockets = [];
  const env = {
    bridge,
    sockets,
    publish: (frame) =>
      bridge.pushInput(Buffer.from(`${JSON.stringify(frame)}\n`)),
    request: (request) => {
      const socket = new FakeSocket();
      sockets.push(socket);
      bridge.handleConnection(socket);
      socket.send(request);
      return socket;
    },
    dispose: () => {
      bridge.shutdown();

      for (const socket of sockets) {
        if (!socket.closeEmitted) {
          socket.completeClose();
        }
      }

      const state = bridge.snapshot();
      assertEqual(state.records, 0, "standalone records after dispose");
      assertEqual(state.timers, 0, "standalone timers after dispose");
      assert(
        !logs.some((message) => message.includes(SECRET_MARKER)),
        "standalone logs contain no request content",
      );
    },
  };

  return env;
};

const deterministic = (group, name, fn, timeoutMs) =>
  runTest(
    "deterministic",
    group,
    name,
    async () => {
      const env = createElectronFakeEnv();
      let failure = null;

      try {
        await fn(env);
      } catch (error) {
        failure = error;
      }

      try {
        env.dispose();
      } catch (error) {
        failure ??= error;
      }

      if (failure !== null) {
        throw failure;
      }
    },
    timeoutMs,
  );

/**
 * The complete rejection contract for one fake socket: the exact fixed
 * response bytes, no 101, no frame, and a record held in Rejecting
 * (response queued, not yet destroyed).
 */
const assertRejectedFake = (socket, status, label) => {
  assertEqual(socket.outcome(), status, `${label}: status`);
  assertEqual(socket.texts.length, 0, `${label}: no 101`);
  assertEqual(socket.frames.length, 0, `${label}: no frame`);
  assert(
    socket.endPayload.equals(EXPECTED_REJECTION_RESPONSES[status]),
    `${label}: exactly the fixed ${status} response bytes`,
  );
  assert(socket.hasRecord(), `${label}: record retained`);
  assertEqual(socket.destroyCalls, 0, `${label}: lingering, not destroyed`);
  assert(
    socket.writableLength <= MAX_REJECTION_RESPONSE_BYTES,
    `${label}: pending output ${socket.writableLength} B`,
  );
};

/** Counts how many more policy-rejected records can still be created. */
const probeRecordCapacity = (env) => {
  const probes = [];

  for (let index = 0; index <= MAX_CONNECTION_RECORDS; index += 1) {
    const socket = env.request(buildRequest(["Host: attacker.example"]));

    if (socket.outcome() === "destroyed") {
      break;
    }

    probes.push(socket);
  }

  for (const socket of probes) {
    socket.completeClose();
  }

  return probes.length;
};

// ---- real loopback platform ------------------------------------------------

const getFreePort = () =>
  new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.on("error", reject);
    probe.listen(0, ENDPOINT_HOST, () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

/** Sends `request` and collects the reply. Never throws from a handler. */
const connectRaw = (port, request, { allowHalfOpen = false } = {}) =>
  new Promise((resolve) => {
    const key = keyOf(request);
    const socket = net.connect({ port, host: ENDPOINT_HOST, allowHalfOpen });
    const client = {
      socket,
      status: null,
      acceptValid: false,
      raw: Buffer.alloc(0),
      buffer: Buffer.alloc(0),
      frames: [],
      frameError: null,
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

        const head = client.buffer.subarray(0, headerEnd).toString("latin1");
        client.status = head.split(" ")[1];

        if (client.status === "101") {
          const accept = head
            .split("\r\n")
            .find((line) =>
              line.toLowerCase().startsWith("sec-websocket-accept:"),
            );
          client.acceptValid =
            accept?.slice(accept.indexOf(":") + 1).trim() ===
            createWebSocketAccept(key);
          client.buffer = client.buffer.subarray(headerEnd + 4);
        }

        // Resolve once the status is known, so a half-open peer that never
        // sees 'close' can still be observed. Rejection callers wait for the
        // close (or the server side) before comparing the raw bytes.
        finish();
      }

      if (client.status === "101") {
        try {
          for (;;) {
            const decoded = decodeTextFrame(client.buffer);

            if (decoded === null) {
              break;
            }

            client.frames.push(decoded.text);
            client.buffer = decoded.remaining;
          }
        } catch (error) {
          client.frameError = error.message;
        }
      }
    });
    socket.once("connect", () => socket.write(request));
  });

// Real `node:net`, with listen() remapped from the fixed endpoint to a free
// loopback port. Server-side sockets are observed for cleanup.
const createElectronRealEnv = async () => {
  const port = await getFreePort();
  const env = {
    port,
    servers: [],
    listenRequests: [],
    serverSockets: [],
    clients: [],
  };
  const proxyNet = {
    createServer: (...args) => {
      const server = net.createServer(...args);
      env.servers.push(server);
      const realListen = server.listen.bind(server);
      server.listen = (requestedPort, requestedHost, ...rest) => {
        env.listenRequests.push({ port: requestedPort, host: requestedHost });
        server.on("connection", (socket) => {
          const entry = {
            socket,
            destroyedAtAcceptance: socket.destroyed,
            closed: false,
          };
          socket.once("close", () => {
            entry.closed = true;
          });
          env.serverSockets.push(entry);
        });
        return realListen(port, requestedHost, ...rest);
      };
      return server;
    },
  };
  const api = instantiateBridge({ net: proxyNet });

  Object.assign(env, {
    api,
    start: async () => {
      api.startMotionBridgeServer();
      await waitUntil(() => env.servers.at(-1).listening, 3000, "listener");
    },
    stop: () => api.stopMotionBridgeServer(),
    publish: (frame) => api.publishMotionFrameLine(JSON.stringify(frame)),
    connect: async (request, options) => {
      const client = await connectRaw(port, request, options);
      env.clients.push(client);
      return client;
    },
    liveServerSockets: () =>
      env.serverSockets.filter(
        (entry) => !entry.destroyedAtAcceptance && !entry.closed,
      ).length,
    dispose: async () => {
      api.stopMotionBridgeServer();

      for (const client of env.clients) {
        client.socket.destroy();
      }

      await waitUntil(
        () => env.serverSockets.every((entry) => entry.closed),
        5000,
        "server-side sockets closed",
      );
      await waitUntil(
        () => env.servers.every((server) => !server.listening),
        5000,
        "listeners closed",
      );
      await Promise.all(env.clients.map((client) => client.closedPromise));
    },
  });

  return env;
};

const createStandaloneRealEnv = async () => {
  const logs = [];
  const bridge = createMotionBridge({ log: (message) => logs.push(message) });
  const server = net.createServer(bridge.handleConnection);
  await new Promise((resolve) => server.listen(0, ENDPOINT_HOST, resolve));
  const { port } = server.address();
  const clients = [];

  return {
    bridge,
    publish: (frame) =>
      bridge.pushInput(Buffer.from(`${JSON.stringify(frame)}\n`)),
    connect: async (request) => {
      const client = await connectRaw(port, request);
      clients.push(client);
      return client;
    },
    liveRecords: () => bridge.snapshot().records,
    dispose: async () => {
      server.close();
      await new Promise((resolve) => bridge.shutdown(resolve));

      for (const client of clients) {
        client.socket.destroy();
      }

      await Promise.all(clients.map((client) => client.closedPromise));
      assert(
        !logs.some((message) => message.includes(SECRET_MARKER)),
        "standalone logs contain no request content",
      );
    },
  };
};

const withRealEnv = async (create, fn) => {
  const env = await create();
  let failure = null;

  try {
    await fn(env);
  } catch (error) {
    failure = error;
  }

  try {
    await env.dispose();
  } catch (error) {
    failure ??= error;
  }

  if (failure !== null) {
    throw failure;
  }
};

const realSocket = (group, name, fn, timeoutMs = 30000) =>
  runTest(
    "real-socket",
    group,
    name,
    () => withRealEnv(createElectronRealEnv, fn),
    timeoutMs,
  );

// `connectRaw` resolves on a 101 or on close, so an upgraded client fails at
// once instead of waiting for a close that never comes.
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
    client.raw.equals(EXPECTED_REJECTION_RESPONSES[status]),
    `${label}: exactly the fixed ${status} response bytes`,
  );
  assertEqual(client.frames.length, 0, `${label}: no frame`);
};

// ===========================================================================
// E. Build and source contract
// ===========================================================================

const runtime = {
  node: process.versions.node,
  electron: process.versions.electron ?? null,
  execPath: basename(process.execPath),
  runAsNode: process.env.ELECTRON_RUN_AS_NODE === "1",
};

info(
  "runtime",
  "R",
  `runtime: Node.js ${runtime.node}` +
    (runtime.electron === null
      ? ` (system Node.js, ${runtime.execPath})`
      : ` embedded in Electron ${runtime.electron} (${runtime.execPath}, ELECTRON_RUN_AS_NODE=${runtime.runAsNode ? 1 : 0})`),
);

let buildReady = false;

await runTest(
  "build",
  "E",
  "electron-vite main-process build of the bridge, emitted outside the repository",
  async () => {
    const started = Date.now();
    bridgeBundlePath = buildBridgeWithElectronVite();
    assert(
      !bridgeBundlePath.startsWith(repoRoot),
      "bundle must be outside the repository",
    );
    compiledBridge = vm.compileFunction(
      readFileSync(bridgeBundlePath, "utf8"),
      BUNDLE_PARAMETERS,
      { filename: bridgeBundlePath },
    );
    bridgeSource = readFileSync(bridgeSourcePath, "utf8");
    buildReady = true;
    info("build", "E", `electron-vite build took ${Date.now() - started} ms`);
  },
  150000,
);

if (!buildReady) {
  for (const result of results) {
    if (result.status === "fail") {
      console.error(
        `FAIL [${result.kind}] ${result.group}: ${result.name}: ${result.error}`,
      );
    }
  }

  rmSync(tmpRoot, { recursive: true, force: true });
  process.exit(1);
}

await runTest(
  "build",
  "E",
  "public API unchanged; fixed allowlists with no configuration, environment, or logging path",
  async () => {
    const api = instantiateBridge();
    assertDeepEqual(
      Object.keys(api).sort(),
      [
        "publishMotionFrameLine",
        "startMotionBridgeServer",
        "stopMotionBridgeServer",
      ],
      "exports",
    );
    assert(
      bridgeSource.includes(
        "const ALLOWED_HOSTS: readonly string[] = ['127.0.0.1:45731', 'localhost:45731']",
      ),
      "Host allowlist literal",
    );
    assert(
      bridgeSource.includes(
        "const ALLOWED_ORIGINS: readonly string[] = ['http://localhost:5173', 'http://127.0.0.1:5173']",
      ),
      "Origin allowlist literal",
    );

    for (const [pattern, label] of [
      [/process\.env/, "environment access"],
      [/console\./, "console logging"],
      [
        /ALLOWED_(HOSTS|ORIGINS)\.(push|pop|shift|unshift|splice)\(|(let|var) ALLOWED_/,
        "allowlist mutation",
      ],
      [/\.(startsWith|endsWith)\(|new RegExp/, "partial or dynamic matching"],
      [/export (const|let|var|class)/, "new exported value"],
    ]) {
      assert(!pattern.test(bridgeSource), `no ${label} in the bridge source`);
    }
  },
);

// ===========================================================================
// A. Allowed requests (deterministic, built bridge)
// ===========================================================================

const POLICY_VECTORS = buildPolicyVectors();
const ALLOWED_VECTORS = POLICY_VECTORS.filter((v) => v.expected === "101");

await deterministic(
  "A",
  `every allowed Host/Origin combination and syntax variant (${ALLOWED_VECTORS.length}) upgrades with a valid accept and receives canonical v1 replay and live frames`,
  (env) => {
    env.start();
    assert(env.publish(v1Frame(1)), "cached v1 frame accepted");
    let timestampMs = 1;

    for (const vector of ALLOWED_VECTORS) {
      const socket = env.request(vector.request);
      assertEqual(socket.outcome(), "101", vector.name);
      assert(socket.acceptValid(), `${vector.name}: Sec-WebSocket-Accept`);
      timestampMs += 1;
      assert(env.publish(v1Frame(timestampMs)), "live frame");
      const texts = socket.frameTexts();
      assertEqual(texts.length, 2, `${vector.name}: replay + live`);

      for (const text of texts) {
        assert(
          text === canonicalText(JSON.parse(text)),
          `${vector.name}: canonical projection`,
        );
      }

      socket.completeClose();
    }
  },
);

await deterministic(
  "A",
  "allowed clients of a v2-locked session receive canonical live v2 frames and no replay",
  (env) => {
    env.start();
    assert(env.publish(v2Frame(1)), "v2 accepted");
    const clients = ALLOWED_COMBINATIONS.map(({ lines }) =>
      env.request(buildRequest(lines)),
    );
    assert(env.publish(v2Frame(2)), "v2 live accepted");

    for (const client of clients) {
      assertEqual(client.outcome(), "101", "upgrade");
      assertDeepEqual(
        client.frameTexts(),
        [canonicalText(v2Frame(2))],
        "only the live v2 frame",
      );
    }
  },
);

// ===========================================================================
// B/C/D. Rejection tables (deterministic, built bridge)
// ===========================================================================

const rejectionTable = (group, name, vectors) =>
  deterministic(group, `${name} (${vectors.length} requests)`, (env) => {
    env.start();
    assert(env.publish(v1Frame(1)), "cached v1 frame");

    for (const vector of vectors) {
      const socket = env.request(vector.request);
      assertRejectedFake(socket, vector.expected, vector.name);
      socket.completeClose();
    }

    assert(env.publish(v1Frame(2)), "session continues after rejections");
  });

await rejectionTable(
  "B",
  "missing, empty, malformed, foreign, wrong-port, rebinding, lookalike, and non-ASCII Host → 400",
  POLICY_VECTORS.filter((v) => v.group === "host"),
);
await rejectionTable(
  "C",
  "empty, null, foreign, wrong scheme/port, credentials/path/query/fragment, lookalike, and non-ASCII Origin → 403",
  POLICY_VECTORS.filter((v) => v.group === "origin"),
);
await rejectionTable(
  "D",
  "duplicate Host/Origin (both orders, identical values, case-variant names) → 400",
  POLICY_VECTORS.filter((v) => v.group === "duplicate"),
);
await rejectionTable(
  "D",
  "malformed lines (no colon, invalid name, space before colon, obs-fold, bare CR/LF), missing terminator, 4097 B → 400",
  POLICY_VECTORS.filter((v) => v.group === "malformed"),
);

await deterministic(
  "C",
  "missing Origin is allowed but a present empty Origin is 403",
  (env) => {
    env.start();
    const absent = env.request(buildRequest([ALLOWED_HOST_LINE]));
    assertEqual(absent.outcome(), "101", "absent Origin");
    assertRejectedFake(
      env.request(buildRequest([ALLOWED_HOST_LINE, "Origin:"])),
      "403",
      "empty Origin",
    );
    assertRejectedFake(
      env.request(buildRequest([ALLOWED_HOST_LINE, "Origin: \t "])),
      "403",
      "SP/HTAB-only Origin",
    );
    assertRejectedFake(
      env.request(buildRequest([ALLOWED_HOST_LINE, "Origin: null"])),
      "403",
      "literal null",
    );
  },
);

// ===========================================================================
// P. Rejection precedence (deterministic, built bridge)
// ===========================================================================

await rejectionTable(
  "P",
  "overlapping invalid conditions keep the adopted first-match precedence",
  POLICY_VECTORS.filter((v) => v.group === "precedence"),
);

await deterministic(
  "P",
  "at Open capacity: invalid Host 400, invalid Origin 403, duplicate 400, malformed 400, wrong path 404, no upgrade 426; a valid ninth client 503",
  (env) => {
    env.start();
    const open = [];

    for (let index = 0; index < MAX_OPEN_CLIENTS; index += 1) {
      open.push(env.request(allowedRequest()));
      assertEqual(open.at(-1).outcome(), "101", `open client ${index + 1}`);
    }

    for (const [request, status, label] of [
      [buildRequest(["Host: attacker.example"]), "400", "invalid Host"],
      [
        buildRequest([ALLOWED_HOST_LINE, FOREIGN_ORIGIN_LINE]),
        "403",
        "invalid Origin",
      ],
      [
        buildRequest(["Host: attacker.example", FOREIGN_ORIGIN_LINE]),
        "400",
        "both invalid",
      ],
      [buildRequest([]), "400", "missing Host"],
      [
        buildRequest([ALLOWED_HOST_LINE, ALLOWED_HOST_LINE]),
        "400",
        "duplicate Host",
      ],
      [buildRequest([ALLOWED_HOST_LINE, "Origin : x"]), "400", "malformed"],
      [
        buildRequest([ALLOWED_HOST_LINE], { path: "/other" }),
        "404",
        "wrong path",
      ],
      [
        buildRequest([ALLOWED_HOST_LINE], { upgrade: false }),
        "426",
        "no upgrade",
      ],
      [allowedRequest(), "503", "valid ninth"],
      [buildRequest([ALLOWED_HOST_LINE]), "503", "valid ninth, no Origin"],
    ]) {
      const socket = env.request(request);
      assertRejectedFake(socket, status, label);
      socket.completeClose();
    }

    assert(env.publish(v1Frame(1)), "frame");

    for (const client of open) {
      assertDeepEqual(
        client.frameTexts(),
        [canonicalText(v1Frame(1))],
        "Open clients unaffected",
      );
    }
  },
);

// ===========================================================================
// S. Privacy and producer-session isolation (deterministic, built bridge)
// ===========================================================================

const REJECTED_SAMPLES = [
  {
    status: "400",
    request: () => buildRequest(["Host: attacker.example:45731"]),
  },
  { status: "400", request: () => buildRequest([]) },
  {
    status: "400",
    request: () => buildRequest(["Host:", ALLOWED_ORIGIN_LINE]),
  },
  {
    status: "403",
    request: () => buildRequest([ALLOWED_HOST_LINE, FOREIGN_ORIGIN_LINE]),
  },
  {
    status: "403",
    request: () => buildRequest([ALLOWED_HOST_LINE, "Origin:"]),
  },
  {
    status: "403",
    request: () => buildRequest([ALLOWED_HOST_LINE, "Origin: null"]),
  },
  {
    status: "400",
    request: () =>
      buildRequest([
        ALLOWED_HOST_LINE,
        ALLOWED_ORIGIN_LINE,
        FOREIGN_ORIGIN_LINE,
      ]),
  },
  {
    status: "400",
    request: () =>
      buildRequest([ALLOWED_HOST_LINE, "Origin : http://localhost:5173"]),
  },
  {
    status: "400",
    request: () =>
      buildRequest([ALLOWED_HOST_LINE, ALLOWED_ORIGIN_LINE, " folded"]),
  },
];

const sendRejectedSamples = (env) =>
  REJECTED_SAMPLES.map(({ status, request }) => {
    const socket = env.request(request());
    assertRejectedFake(socket, status, `sample ${status}`);
    return socket;
  });

const assertNothingDelivered = (sockets, label) => {
  for (const socket of sockets) {
    assertEqual(socket.texts.length, 0, `${label}: no 101`);
    assertEqual(socket.frames.length, 0, `${label}: no frame`);
  }
};

await deterministic(
  "S",
  "before the first frame: rejections set no version lock or timestamp; later frames reach only the authorized client",
  (env) => {
    env.start();
    const rejected = sendRejectedSamples(env);
    const allowed = env.request(allowedRequest());
    // No version lock was taken: the first frame may be v2.
    assert(env.publish(v2Frame(1)), "first frame v2 accepted");
    // No timestamp high-water mark was taken from a request.
    assert(env.publish(v2Frame(2)), "second v2 frame accepted");
    assertNothingDelivered(rejected, "rejected");
    assertDeepEqual(
      allowed.frameTexts(),
      [canonicalText(v2Frame(1)), canonicalText(v2Frame(2))],
      "authorized client",
    );
  },
);

await deterministic(
  "S",
  "established v1 session with a cached frame: rejected clients get no replay or live frame; lock, timestamp, and cache unchanged",
  (env) => {
    env.start();
    const before = env.request(allowedRequest());
    assert(env.publish(v1Frame(10)), "v1 cached");
    const rejected = sendRejectedSamples(env);
    // Late valid-looking input on a rejected socket never upgrades it.
    rejected[0].send(allowedRequest());
    assertEqual(rejected[0].texts.length, 0, "no late upgrade");
    assertEqual(env.publish(v2Frame(11)), false, "v1 lock unchanged");
    assertEqual(env.publish(v1Frame(10)), false, "timestamp unchanged");
    const late = env.request(allowedRequest());
    assertDeepEqual(
      late.frameTexts(),
      [canonicalText(v1Frame(10))],
      "cache unchanged (replay of the same frame)",
    );
    assert(env.publish(v1Frame(11)), "live v1");
    assertNothingDelivered(rejected, "rejected");
    assertDeepEqual(
      before.frameTexts(),
      [canonicalText(v1Frame(10)), canonicalText(v1Frame(11))],
      "healthy client continues",
    );
  },
);

await deterministic(
  "S",
  "v2-locked session: rejected clients get no live frame; nothing is replayed; lock and timestamp unchanged",
  (env) => {
    env.start();
    const before = env.request(allowedRequest());
    assert(env.publish(v2Frame(20)), "v2 lock");
    const rejected = sendRejectedSamples(env);
    assertEqual(env.publish(v1Frame(21)), false, "v2 lock unchanged");
    assertEqual(env.publish(v2Frame(20)), false, "timestamp unchanged");
    const late = env.request(allowedRequest());
    assertEqual(late.frames.length, 0, "no v2 replay");
    assert(env.publish(v2Frame(21)), "live v2");
    assertNothingDelivered(rejected, "rejected");
    assertDeepEqual(
      before.frameTexts(),
      [canonicalText(v2Frame(20)), canonicalText(v2Frame(21))],
      "healthy client",
    );
    assertDeepEqual(
      late.frameTexts(),
      [canonicalText(v2Frame(21))],
      "late client",
    );
  },
);

await deterministic(
  "S",
  "across stop and restart: old rejected records never upgrade or receive frames; the new session is fresh",
  (env) => {
    env.start();
    assert(env.publish(v1Frame(100)), "session 1 cached v1");
    const oldRejected = sendRejectedSamples(env);
    env.stop();

    for (const socket of oldRejected) {
      assertEqual(socket.destroyCalls, 1, "stop destroys Rejecting records");
    }

    env.start();
    const newRejected = sendRejectedSamples(env);
    const allowed = env.request(allowedRequest());
    assertEqual(allowed.frames.length, 0, "no replay from the old session");
    // New timestamp domain and no version lock.
    assert(env.publish(v2Frame(1)), "session 2 first frame v2");
    oldRejected[0].send(allowedRequest());
    assertNothingDelivered([...oldRejected, ...newRejected], "rejected");
    assertDeepEqual(
      allowed.frameTexts(),
      [canonicalText(v2Frame(1))],
      "allowed",
    );
  },
);

await deterministic(
  "S",
  "rejection responses are fixed constants that reflect no request value",
  (env) => {
    env.start();

    for (const request of [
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
    ]) {
      const socket = env.request(request);
      const text = socket.endPayload.toString("latin1");
      assert(!text.includes(SECRET_MARKER), "no marker in response");
      assert(
        Object.values(EXPECTED_REJECTION_RESPONSES).some((response) =>
          response.equals(socket.endPayload),
        ),
        "response is a fixed constant",
      );
    }
  },
);

// ===========================================================================
// G. Resource accounting with policy rejections (deterministic, built bridge)
// ===========================================================================

await runTest(
  "deterministic",
  "G",
  "fixed responses: 403 is 116 B, every rejection ≤ 160 B, retained payload budget 106240 B",
  async () => {
    const forbidden = EXPECTED_REJECTION_RESPONSES[403];
    assert(
      forbidden.toString("latin1").startsWith("HTTP/1.1 403 Forbidden\r\n"),
      "403 status line",
    );
    assertEqual(forbidden.length, FORBIDDEN_RESPONSE_BYTES, "403 size");

    for (const [status, response] of Object.entries(
      EXPECTED_REJECTION_RESPONSES,
    )) {
      assert(
        response.length <= MAX_REJECTION_RESPONSE_BYTES,
        `${status} is ${response.length} B`,
      );
    }

    assertEqual(
      MAX_OPEN_CLIENTS * MAX_CLIENT_PENDING_BYTES +
        MAX_PENDING_HANDSHAKES * MAX_HANDSHAKE_BYTES +
        MAX_CONNECTION_RECORDS * MAX_REJECTION_RESPONSE_BYTES +
        MAX_PRODUCER_CARRY_BYTES +
        2048,
      RETAINED_PAYLOAD_BUDGET,
      "retained payload budget",
    );
  },
);

await deterministic(
  "G",
  "policy rejection: handshake charge released, no Open charge, one linger timer, destroy at 1000 ms, record held until a delayed 'close'",
  (env) => {
    env.start();
    const forbidden = env.request(
      buildRequest([ALLOWED_HOST_LINE, FOREIGN_ORIGIN_LINE]),
    );
    const badHost = env.request(buildRequest(["Host: attacker.example"]));
    assertEqual(env.timers.count, 2, "one linger timer each");

    // Handshake charges were released: 8 more handshakes can wait at once.
    const waiting = [];

    for (let index = 0; index < MAX_PENDING_HANDSHAKES; index += 1) {
      waiting.push(env.connect());
    }

    assert(
      waiting.every((socket) => socket.hasRecord()),
      "8 handshakes",
    );
    assertEqual(env.connect().outcome(), "destroyed", "ninth handshake");

    for (const socket of waiting) {
      socket.send(allowedRequest());
    }

    assertEqual(env.request(allowedRequest()).outcome(), "503", "Open full");

    env.timers.advance(REJECT_LINGER_MS - 1);
    assertEqual(forbidden.destroyCalls, 0, "not before 1000 ms");
    env.timers.advance(1);
    assertEqual(forbidden.destroyCalls, 1, "linger destroys 403");
    assertEqual(badHost.destroyCalls, 1, "linger destroys 400");
    env.timers.advance(REJECT_LINGER_MS * 5);
    assertEqual(forbidden.destroyCalls, 1, "destroyed exactly once");
    assert(forbidden.hasRecord() && !forbidden.closeEmitted, "still held");
  },
);

await deterministic(
  "G",
  "24 lingering policy rejections exhaust total capacity; the next socket is destroyed at acceptance; one 'close' frees exactly one slot",
  (env) => {
    env.start();
    const rejected = [];

    for (let index = 0; index < MAX_CONNECTION_RECORDS; index += 1) {
      const lines =
        index % 3 === 0
          ? ["Host: attacker.example"]
          : index % 3 === 1
            ? [ALLOWED_HOST_LINE, FOREIGN_ORIGIN_LINE]
            : [ALLOWED_HOST_LINE, ALLOWED_HOST_LINE];
      rejected.push(env.request(buildRequest(lines)));
      assert(rejected.at(-1).hasRecord(), `record ${index + 1}`);
    }

    const overflow = env.connect();
    assertEqual(overflow.outcome(), "destroyed", "overflow destroyed");
    assertEqual(overflow.endPayload, null, "no response for overflow");
    assertEqual(overflow.texts.length, 0, "no write for overflow");

    // Linger expiry and destroy() do not release total capacity.
    env.timers.advance(REJECT_LINGER_MS);
    assertEqual(env.connect().outcome(), "destroyed", "after linger");

    rejected[0].completeClose();
    const replacement = env.request(allowedRequest());
    assertEqual(replacement.outcome(), "101", "one slot freed");
    assertEqual(env.connect().outcome(), "destroyed", "only one slot");
    rejected[0].emit("close", false);
    assertEqual(
      env.connect().outcome(),
      "destroyed",
      "duplicate 'close' frees nothing",
    );
  },
);

const CHURN_CYCLES = 10_000;
const CHURN_MAX_PENDING_CLOSE = 16;

await deterministic(
  "G",
  `${CHURN_CYCLES} repeated policy rejections with delayed closes never exceed or leak capacity`,
  (env) => {
    env.start();
    const healthy = env.request(allowedRequest());
    const pendingClose = [];
    const requests = [
      [() => buildRequest(["Host: attacker.example"]), "400"],
      [() => buildRequest([ALLOWED_HOST_LINE, FOREIGN_ORIGIN_LINE]), "403"],
      [() => buildRequest([ALLOWED_HOST_LINE, ALLOWED_HOST_LINE]), "400"],
      [() => buildRequest([ALLOWED_HOST_LINE, "Origin : x"]), "400"],
      [() => buildRequest([ALLOWED_HOST_LINE, "Origin: null"]), "403"],
    ];

    for (let cycle = 0; cycle < CHURN_CYCLES; cycle += 1) {
      const [request, status] = requests[cycle % requests.length];
      const socket = env.request(request());

      if (socket.outcome() !== status || socket.texts.length !== 0) {
        throw new Error(`cycle ${cycle}: got ${socket.outcome()}`);
      }

      pendingClose.push(socket);

      if (cycle % 7 === 0) {
        env.timers.advance(REJECT_LINGER_MS);
      }

      if (pendingClose.length > CHURN_MAX_PENDING_CLOSE) {
        pendingClose.shift().completeClose();
      }

      if (cycle % 1000 === 999) {
        assert(env.publish(v1Frame(cycle)), `frame ${cycle}`);
        assertEqual(
          env.liveRecords(),
          pendingClose.length + 1,
          `records at cycle ${cycle}`,
        );
      }
    }

    for (const socket of pendingClose.splice(0)) {
      socket.completeClose();
    }

    assertEqual(env.liveRecords(), 1, "only the healthy client remains");
    assertEqual(env.timers.count, 0, "no timers");
    assertEqual(healthy.frames.length, CHURN_CYCLES / 1000, "healthy frames");
    assertEqual(
      probeRecordCapacity(env),
      MAX_CONNECTION_RECORDS - 1,
      "full capacity restored",
    );
  },
  60000,
);

await deterministic(
  "G",
  "stop while records are Rejecting destroys them at once, clears timers, and keeps their capacity until 'close'",
  (env) => {
    env.start();
    const rejected = [];

    for (let index = 0; index < 20; index += 1) {
      rejected.push(
        env.request(buildRequest([ALLOWED_HOST_LINE, FOREIGN_ORIGIN_LINE])),
      );
    }

    env.stop();
    assertEqual(env.timers.count, 0, "linger timers cleared by stop");

    for (const socket of rejected) {
      assertEqual(socket.destroyCalls, 1, "destroyed by stop");
    }

    // Restart while the old rejected records are still Closing.
    env.start();
    assertEqual(
      probeRecordCapacity(env),
      MAX_CONNECTION_RECORDS - 20,
      "remainder",
    );

    // Late events from the retired generation change nothing.
    rejected[1].send(allowedRequest());
    rejected[1].emit("error", new Error("late"));
    env.timers.advance(REJECT_LINGER_MS * 3);
    assertEqual(rejected[1].texts.length, 0, "no upgrade of a retired record");
    assertEqual(rejected[1].destroyCalls, 1, "no second destroy");
    assertEqual(
      probeRecordCapacity(env),
      MAX_CONNECTION_RECORDS - 20,
      "unchanged",
    );

    // Old 'close' events release their records across the generation change.
    for (const socket of rejected.slice(0, 10)) {
      socket.completeClose();
    }

    assertEqual(
      probeRecordCapacity(env),
      MAX_CONNECTION_RECORDS - 10,
      "released",
    );
    const allowed = env.request(allowedRequest());
    assertEqual(allowed.outcome(), "101", "new session upgrades");
    assert(env.publish(v1Frame(1)), "new session frame");
    assertDeepEqual(allowed.frameTexts(), [canonicalText(v1Frame(1))], "frame");
    assertNothingDelivered(rejected, "retired rejected");
  },
);

// ===========================================================================
// X. Cross-bridge parity (actual standalone bridge vs built Electron bridge)
// ===========================================================================

// Observes one request on a fresh bridge with a cached v1 frame, then a live
// frame, then fills Open capacity with allowed probes, then publishes a v2
// frame (must be refused by the v1 lock) and another v1 frame.
const observeDeterministic = (adapter, vector) => {
  const env = adapter.create();

  try {
    env.publish(v1Frame(1));
    const socket = env.request(vector.request);
    const statusRightAfter = socket.outcome();
    env.publish(v1Frame(2));
    const probes = [];

    for (let index = 0; index <= MAX_OPEN_CLIENTS; index += 1) {
      const probe = env.request(allowedRequest());

      if (probe.outcome() !== "101") {
        break;
      }

      probes.push(probe);
    }

    env.publish(v2Frame(3));
    env.publish(v1Frame(3));
    const rejected = statusRightAfter !== "101";

    return {
      outcome: statusRightAfter,
      acceptValid: rejected ? null : socket.acceptValid(),
      response: rejected ? (socket.endPayload?.toString("hex") ?? null) : null,
      frames: socket.frameTexts(),
      destroyedBeforeLinger: socket.destroyCalls > 0,
      pendingOutputWithinBound:
        !rejected || socket.writableLength <= MAX_REJECTION_RESPONSE_BYTES,
      remainingOpenCapacity: probes.length,
      probeFrames: probes[0]?.frameTexts() ?? [],
    };
  } finally {
    env.dispose();
  }
};

const expectedObservation = (vector) => {
  const accepted = vector.expected === "101";
  return {
    outcome: vector.expected,
    acceptValid: accepted ? true : null,
    response: accepted
      ? null
      : EXPECTED_REJECTION_RESPONSES[vector.expected].toString("hex"),
    frames: accepted
      ? [v1Frame(1), v1Frame(2), v1Frame(3)].map(canonicalText)
      : [],
    destroyedBeforeLinger: false,
    pendingOutputWithinBound: true,
    remainingOpenCapacity: accepted ? MAX_OPEN_CLIENTS - 1 : MAX_OPEN_CLIENTS,
    probeFrames: [v1Frame(2), v1Frame(3)].map(canonicalText),
  };
};

const DETERMINISTIC_ADAPTERS = [
  {
    name: "standalone",
    create: () => {
      const env = createStandaloneFakeEnv();
      return env;
    },
  },
  {
    name: "electron",
    create: () => {
      const env = createElectronFakeEnv();
      env.start();
      return env;
    },
  },
];

const parityFailures = { deterministic: [], real: [] };

await runTest(
  "parity",
  "X",
  `in-memory parity: ${POLICY_VECTORS.length} vectors × outcome, exact bytes, frame visibility, Open capacity, session state`,
  async () => {
    for (const vector of POLICY_VECTORS) {
      const expected = JSON.stringify(expectedObservation(vector));

      for (const adapter of DETERMINISTIC_ADAPTERS) {
        const actual = JSON.stringify(observeDeterministic(adapter, vector));

        if (actual !== expected) {
          parityFailures.deterministic.push(
            `${adapter.name}: ${vector.group}: ${vector.name}: ${actual}`,
          );
        }
      }
    }

    assertEqual(
      parityFailures.deterministic.length,
      0,
      `contract mismatches (first: ${parityFailures.deterministic[0] ?? "none"})`,
    );
  },
  120000,
);

await runTest(
  "parity",
  "X",
  "in-memory parity at Open capacity: policy rejections keep 400/403, a valid ninth client gets 503, on both bridges",
  async () => {
    const cases = [
      [buildRequest(["Host: attacker.example"]), "400"],
      [buildRequest([ALLOWED_HOST_LINE, FOREIGN_ORIGIN_LINE]), "403"],
      [buildRequest([ALLOWED_HOST_LINE, "Origin:"]), "403"],
      [buildRequest([ALLOWED_HOST_LINE, ALLOWED_HOST_LINE]), "400"],
      [allowedRequest(), "503"],
    ];

    for (const adapter of DETERMINISTIC_ADAPTERS) {
      const env = adapter.create();

      try {
        for (let index = 0; index < MAX_OPEN_CLIENTS; index += 1) {
          assertEqual(env.request(allowedRequest()).outcome(), "101", "fill");
        }

        for (const [request, status] of cases) {
          const socket = env.request(request);
          assertEqual(socket.outcome(), status, `${adapter.name}`);
          assert(
            socket.endPayload.equals(EXPECTED_REJECTION_RESPONSES[status]),
            `${adapter.name}: fixed ${status}`,
          );
        }
      } finally {
        env.dispose();
      }
    }
  },
);

await runTest(
  "parity",
  "X",
  `real-loopback parity: ${POLICY_VECTORS.length} vectors × exact response bytes, valid accept, no unauthorized replay, cleanup`,
  async () => {
    const observeReal = async (env, vector) => {
      const client = await env.connect(vector.request);

      if (client.status === "101") {
        await waitUntil(() => client.frames.length >= 1, 2000, "replay");
        const observation = {
          outcome: "101",
          acceptValid: client.acceptValid,
          response: null,
          frames: client.frames.slice(),
          frameError: client.frameError,
        };
        client.socket.destroy();
        await client.closedPromise;
        return observation;
      }

      await client.closedPromise;
      return {
        outcome: client.status,
        acceptValid: null,
        response: client.raw.toString("hex"),
        frames: client.frames.slice(),
        frameError: client.frameError,
      };
    };

    const observations = new Map();

    for (const [name, create, start] of [
      ["standalone", createStandaloneRealEnv, async () => {}],
      ["electron", createElectronRealEnv, (env) => env.start()],
    ]) {
      await withRealEnv(create, async (env) => {
        await start(env);
        env.publish(v1Frame(1));

        for (const vector of POLICY_VECTORS) {
          const observation = await observeReal(env, vector);
          observations.set(`${name}\u0000${vector.name}`, observation);
        }

        if (name === "electron") {
          await waitUntil(
            () => env.liveServerSockets() === 0,
            REJECT_LINGER_MS + 2000,
            "electron server-side sockets closed",
          );
        } else {
          await waitUntil(
            () => env.liveRecords() === 0,
            REJECT_LINGER_MS + 2000,
            "standalone records released",
          );
        }
      });
    }

    for (const vector of POLICY_VECTORS) {
      const accepted = vector.expected === "101";
      const expected = JSON.stringify({
        outcome: vector.expected,
        acceptValid: accepted ? true : null,
        response: accepted
          ? null
          : EXPECTED_REJECTION_RESPONSES[vector.expected].toString("hex"),
        frames: accepted ? [canonicalText(v1Frame(1))] : [],
        frameError: null,
      });

      for (const name of ["standalone", "electron"]) {
        const actual = JSON.stringify(
          observations.get(`${name}\u0000${vector.name}`),
        );

        if (actual !== expected) {
          parityFailures.real.push(`${name}: ${vector.name}: ${actual}`);
        }
      }
    }

    assertEqual(
      parityFailures.real.length,
      0,
      `contract mismatches (first: ${parityFailures.real[0] ?? "none"})`,
    );
  },
  120000,
);

// ===========================================================================
// R. Real loopback qualification of the built Electron bridge
// ===========================================================================

await realSocket(
  "R",
  "fixed endpoint 127.0.0.1:45731; allowed Host+Origin and Host without Origin upgrade with a valid accept and receive canonical frames",
  async (env) => {
    await env.start();
    assertDeepEqual(
      env.listenRequests,
      [{ port: ENDPOINT_PORT, host: ENDPOINT_HOST }],
      "listen endpoint",
    );
    env.publish(v1Frame(1));
    const withOrigin = await env.connect(
      buildRequest([hostLine(POLICY_HOSTS[1]), originLine(POLICY_ORIGINS[1])]),
    );
    const withoutOrigin = await env.connect(buildRequest([ALLOWED_HOST_LINE]));

    for (const client of [withOrigin, withoutOrigin]) {
      assertEqual(client.status, "101", "upgrade");
      assert(client.acceptValid, "Sec-WebSocket-Accept");
    }

    env.publish(v1Frame(2));
    const expected = [v1Frame(1), v1Frame(2)].map(canonicalText);
    await waitUntil(
      () => withOrigin.frames.length === 2 && withoutOrigin.frames.length === 2,
      2000,
      "frames",
    );
    assertDeepEqual(withOrigin.frames, expected, "with Origin");
    assertDeepEqual(withoutOrigin.frames, expected, "without Origin");
  },
);

await realSocket(
  "R",
  "invalid Host, invalid Origin, empty Origin, and duplicate policy header get exact fixed bytes, no replay, and no live frame; the healthy client continues",
  async (env) => {
    await env.start();
    const healthy = await env.connect(allowedRequest());
    let timestampMs = 1;
    assert(env.publish(v1Frame(timestampMs)), "first frame");

    for (const [request, status, label] of [
      [
        buildRequest(["Host: attacker.example:45731", ALLOWED_ORIGIN_LINE]),
        "400",
        "invalid Host",
      ],
      [
        buildRequest([ALLOWED_HOST_LINE, FOREIGN_ORIGIN_LINE]),
        "403",
        "invalid Origin",
      ],
      [buildRequest([ALLOWED_HOST_LINE, "Origin:"]), "403", "empty Origin"],
      [
        buildRequest([
          ALLOWED_HOST_LINE,
          ALLOWED_ORIGIN_LINE,
          ALLOWED_ORIGIN_LINE,
        ]),
        "400",
        "duplicate Origin",
      ],
      [
        buildRequest(["Host: localhost:45731", "host: localhost:45731"]),
        "400",
        "duplicate Host",
      ],
    ]) {
      const client = await env.connect(request);
      timestampMs += 1;
      assert(env.publish(v1Frame(timestampMs)), "live frame");
      await assertRejectedReal(client, status, label);
    }

    await waitUntil(() => healthy.frames.length === 6, 2000, "healthy frames");
    assertEqual(healthy.frames.at(-1), canonicalText(v1Frame(6)), "latest");
  },
);

await realSocket(
  "R",
  "rejection cleanup: a half-open peer is destroyed after the 1000 ms linger and its server socket closes; no server socket leaks",
  async (env) => {
    await env.start();
    const started = Date.now();
    const halfOpen = await env.connect(
      buildRequest([ALLOWED_HOST_LINE, FOREIGN_ORIGIN_LINE]),
      { allowHalfOpen: true },
    );
    assertEqual(halfOpen.status, "403", "status");
    await delay(REJECT_LINGER_MS / 2);
    assertEqual(env.liveServerSockets(), 1, "record held during linger");
    // A half-open peer never sees 'close'; observe the server side.
    await waitUntil(
      () => env.liveServerSockets() === 0,
      REJECT_LINGER_MS + 1000,
      "server socket closed",
    );
    assert(
      Date.now() - started >= REJECT_LINGER_MS - 50,
      "closed by the linger, not earlier",
    );
    assert(
      halfOpen.raw.equals(EXPECTED_REJECTION_RESPONSES[403]),
      "exactly the fixed 403 response bytes",
    );
    assertEqual(halfOpen.frames.length, 0, "no frame");
    halfOpen.socket.destroy();
  },
);

await realSocket(
  "R",
  "stop and restart while a rejected peer lingers: old socket destroyed, new session fresh (no replay), policy still enforced",
  async (env) => {
    await env.start();
    env.publish(v1Frame(50));
    const lingering = await env.connect(
      buildRequest(["Host: attacker.example"]),
      { allowHalfOpen: true },
    );
    assertEqual(lingering.status, "400", "status");
    env.stop();
    await waitUntil(
      () => env.liveServerSockets() === 0,
      1000,
      "stop destroys the lingering record",
    );
    lingering.socket.destroy();
    await env.start();
    const rejected = await env.connect(
      buildRequest([ALLOWED_HOST_LINE, "Origin: null"]),
    );
    await assertRejectedReal(rejected, "403", "after restart");
    const allowed = await env.connect(allowedRequest());
    assertEqual(allowed.status, "101", "allowed after restart");
    await delay(50);
    assertEqual(allowed.frames.length, 0, "no replay from the old session");
    assert(env.publish(v2Frame(1)), "new session accepts a first v2 frame");
    await waitUntil(() => allowed.frames.length === 1, 2000, "live v2");
  },
);

// ---- report ----------------------------------------------------------------

rmSync(tmpRoot, { recursive: true, force: true });

const summary = {};

for (const result of results) {
  if (result.status === "info") {
    console.log(`INFO [${result.kind}] ${result.group}: ${result.name}`);
    continue;
  }

  summary[result.kind] ??= { pass: 0, fail: 0 };
  summary[result.kind][result.status] += 1;

  if (result.status === "fail") {
    console.error(
      `FAIL [${result.kind}] ${result.group}: ${result.name}: ${result.error}`,
    );
  }
}

for (const list of Object.values(parityFailures)) {
  for (const line of list.slice(0, 10)) {
    console.error(`  parity mismatch: ${line}`);
  }
}

for (const [kind, counts] of Object.entries(summary)) {
  console.log(
    `Electron MotionFrame bridge P3-O ${kind}: ${counts.pass} passed, ${counts.fail} failed.`,
  );
}

const failed = results.filter((result) => result.status === "fail").length;

if (failed > 0) {
  console.error(
    `Electron MotionFrame bridge Host/Origin policy: ${failed} failed.`,
  );
  process.exit(1);
}

console.log(
  `Electron MotionFrame bridge Host/Origin policy checks passed (${POLICY_VECTORS.length} shared vectors).`,
);
