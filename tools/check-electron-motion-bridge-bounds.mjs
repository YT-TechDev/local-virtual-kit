#!/usr/bin/env node
// Electron in-process MotionFrame bridge bounds checker (Phase E / P3a).
//
// Exercises the candidate `apps/desktop/src/main/motionBridgeServer.ts` as it
// is built by electron-vite's own main-process build (the same presets and
// dependency externalization as `pnpm --filter @lvk/desktop build`). The
// build output goes to a temporary directory outside the repository, so the
// checks also prove that the built bridge needs no repository source path at
// runtime. The built artifact is instantiated fresh for every test:
//
//   - deterministic: `node:net` and the timer functions are replaced by
//     in-memory fakes, so time and each socket's 'close' delivery are
//     controlled by the test (delayed closes across server generations);
//   - real-socket: real `node:net` on IPv4 loopback; the fixed endpoint
//     (127.0.0.1:45731) is asserted and the port is remapped to a free one.
//
// Synthetic MotionFrames only. No Electron GUI, native tracker, camera, or
// network beyond loopback. Run under `ELECTRON_RUN_AS_NODE=1 electron` to
// qualify Electron's embedded Node.js.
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
import { builtinModules, createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import v8 from "node:v8";
import vm from "node:vm";
// Test-side reference only: expected canonical projections are computed with
// the shared parser's source module. The bridge itself is exercised as built.
import { parsePublicMotionFrameText } from "../packages/motion-protocol/src/motion-frame-validation.js";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const desktopDir = join(repoRoot, "apps", "desktop");
const bridgeSourcePath = join(
  desktopDir,
  "src",
  "main",
  "motionBridgeServer.ts",
);
const mainEntryPath = join(desktopDir, "src", "main", "index.ts");

const ENDPOINT_HOST = "127.0.0.1";
const ENDPOINT_PORT = 45731;
const PATH = "/motion";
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
const MAX_PUBLIC_FRAME_BYTES = 2048;
const MAX_PROJECTED_PAYLOAD_BYTES = 1229;
const MAX_ENCODED_FRAME_BYTES = 1233;
// "HTTP/1.1 101 ..." response with a 28-character Sec-WebSocket-Accept.
const SWITCHING_PROTOCOLS_BYTES = 129;
const SECRET_MARKER = "lvkPrivateMarker3c9e";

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
  const actualText = JSON.stringify(actual);
  const expectedText = JSON.stringify(expected);

  if (actualText !== expectedText) {
    throw new Error(`${message}: expected ${expectedText}, got ${actualText}`);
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

const notRun = (kind, group, name, reason) => {
  results.push({ kind, group, name, status: "not-run", error: reason });
};

// ---- synthetic fixtures ----------------------------------------------------

const v1Frame = (timestampMs, source = "native") => ({
  schemaVersion: 1,
  timestampMs,
  source,
  tracking: { status: "tracking", confidence: 1 },
  face: {
    position: { x: 0, y: 0, z: 0 },
    rotation: { pitch: 0, yaw: 0, roll: 0 },
  },
  eyes: { leftOpen: 1, rightOpen: 1, gaze: { x: 0, y: 0 } },
  mouth: { open: 0, smile: 0 },
});

// v1 is lenient: unknown properties are accepted and must be projected away
// at every nesting level.
const v1WithPrivateFields = (timestampMs) => {
  const frame = v1Frame(timestampMs);
  frame.helperRequestId = SECRET_MARKER;
  frame.tracking.debugReason = SECRET_MARKER;
  frame.face.position.rawLandmarks = [SECRET_MARKER];
  frame.face.rotation.matrix = { m00: SECRET_MARKER };
  frame.eyes.gaze.pixels = SECRET_MARKER;
  frame.mouth.blendshapes = { jawOpen: SECRET_MARKER };
  return frame;
};

const unit = (x, y, z) => {
  const norm = Math.hypot(x, y, z);
  return { x: x / norm, y: y / norm, z: z / norm };
};

const observedUpperBody = (observationId) => ({
  state: "observed",
  observationId,
  ageMs: 12,
  parts: {
    shoulderLine: unit(0.97, 0.05, 0.1),
    leftUpperArm: unit(0.2, -0.95, 0.1),
    leftForearm: unit(0.3, -0.9, 0.2),
    rightUpperArm: unit(-0.2, -0.95, 0.1),
    rightForearm: unit(-0.3, -0.9, 0.2),
  },
});

const v2Frame = (
  timestampMs,
  upperBody = { state: "unobserved" },
  source = "native",
) => ({
  ...v1Frame(timestampMs, source),
  schemaVersion: 2,
  upperBody,
});

// Long numbers, so each encoded frame is close to 1 KiB.
const largeV2Frame = (timestampMs) => {
  const frame = v2Frame(timestampMs, observedUpperBody(timestampMs));
  frame.tracking.confidence = 0.12345678901234568;
  frame.face.position = {
    x: -0.12345678901234568,
    y: 0.23456789012345678,
    z: -0.34567890123456789,
  };
  frame.face.rotation = {
    pitch: -1.2345678901234568,
    yaw: 2.3456789012345678,
    roll: -3.4567890123456789,
  };
  frame.eyes = {
    leftOpen: 0.98765432109876543,
    rightOpen: 0.87654321098765432,
    gaze: { x: -0.11111111111111112, y: 0.22222222222222224 },
  };
  frame.mouth = { open: 0.33333333333333331, smile: -0.44444444444444442 };
  return frame;
};

const toText = (input) =>
  typeof input === "string" ? input : JSON.stringify(input);

const canonicalText = (input) => {
  const result = parsePublicMotionFrameText(toText(input));
  assert(result.ok, "fixture must be a valid public MotionFrame");
  return JSON.stringify(result.frame);
};

const encodedLength = (input) => {
  const payloadBytes = Buffer.byteLength(canonicalText(input));
  return payloadBytes + (payloadBytes < 126 ? 2 : 4);
};

// Pads with 1-byte "x" or 2-byte "é" so that bytes and UTF-16 length differ.
const padToBytes = (bytes, multibyte) => {
  if (!multibyte) {
    return "x".repeat(bytes);
  }

  return (bytes % 2 === 1 ? "x" : "") + "é".repeat(Math.floor(bytes / 2));
};

// A valid v1 text (without LF) of exactly `totalBytes` UTF-8 bytes.
const paddedV1Text = (timestampMs, totalBytes, multibyte = false) => {
  const base = JSON.stringify({ ...v1Frame(timestampMs), pad: "" });
  const text = JSON.stringify({
    ...v1Frame(timestampMs),
    pad: padToBytes(totalBytes - Buffer.byteLength(base), multibyte),
  });
  assertEqual(Buffer.byteLength(text), totalBytes, "padded fixture size");
  return text;
};

const upgradeRequest = ({
  key = crypto.randomBytes(16).toString("base64"),
  path = PATH,
  extra = "",
} = {}) =>
  `GET ${path} HTTP/1.1\r\n` +
  `Host: ${ENDPOINT_HOST}:${ENDPOINT_PORT}\r\n` +
  "Upgrade: websocket\r\n" +
  "Connection: Upgrade\r\n" +
  `Sec-WebSocket-Key: ${key}\r\n` +
  "Sec-WebSocket-Version: 13\r\n" +
  extra +
  "\r\n";

const upgradeRequestOfSize = (totalBytes) => {
  const base = upgradeRequest({ extra: "X-Pad: \r\n" });
  const text = upgradeRequest({
    extra: `X-Pad: ${"p".repeat(totalBytes - Buffer.byteLength(base))}\r\n`,
  });
  assertEqual(Buffer.byteLength(text), totalBytes, "padded handshake size");
  return text;
};

const notFoundRequest = () =>
  `GET /elsewhere HTTP/1.1\r\nHost: ${ENDPOINT_HOST}:${ENDPOINT_PORT}\r\n\r\n`;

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

const EXPECTED_RESPONSES = {
  400: buildRejectionResponse("400 Bad Request", "Bad Request\n"),
  404: buildRejectionResponse("404 Not Found", "Not Found\n"),
  426: buildRejectionResponse("426 Upgrade Required", "Upgrade Required\n"),
  503: buildRejectionResponse(
    "503 Service Unavailable",
    "Service Unavailable\n",
  ),
};

const createWebSocketAccept = (key) =>
  crypto.createHash("sha1").update(`${key}${WS_GUID}`).digest("base64");

// Server-to-client frames must be unmasked, unfragmented text frames.
const decodeTextFrame = (buffer) => {
  if (buffer.length < 2) {
    return null;
  }

  const fin = (buffer[0] & 0x80) === 0x80;
  const opcode = buffer[0] & 0x0f;
  const masked = (buffer[1] & 0x80) === 0x80;
  let payloadLength = buffer[1] & 0x7f;
  let offset = 2;

  assert(fin, "fragmented server frame");
  assertEqual(opcode, 0x1, "server frame opcode");
  assert(!masked, "masked server frame");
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
    frameBytes: offset + payloadLength,
    remaining: buffer.subarray(offset + payloadLength),
  };
};

// ---- build the candidate with electron-vite --------------------------------

const tmpRoot = mkdtempSync(join(os.tmpdir(), "lvk-electron-bridge-bounds-"));
let bridgeBundlePath = null;
let bridgeBundleCode = null;
let mainBundleCode = null;
let compiledBridge = null;

// Runs electron-vite's `build()` with a main-only config file, from the
// desktop package directory (electron-vite reads package.json from cwd for
// its main preset and dependency externalization).
const buildWithElectronVite = (targets) => {
  const electronViteEntry = createRequire(
    join(desktopDir, "package.json"),
  ).resolve("electron-vite");
  const configFiles = targets.map(({ name, entry }) => {
    const configFile = join(tmpRoot, `${name}.electron-vite.config.mjs`);
    const config = {
      main: {
        build: {
          lib: { entry },
          outDir: join(tmpRoot, name),
          emptyOutDir: true,
        },
      },
    };
    writeFileSync(configFile, `export default ${JSON.stringify(config)};\n`);
    return configFile;
  });
  const script =
    'import { pathToFileURL } from "node:url";' +
    "const [entry, ...configFiles] = process.argv.slice(1);" +
    "const { build } = await import(pathToFileURL(entry).href);" +
    "for (const configFile of configFiles) {" +
    '  await build({ configFile, logLevel: "warn", ignoreConfigWarning: true });' +
    "}";
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", script, electronViteEntry, ...configFiles],
    { cwd: desktopDir, encoding: "utf8", timeout: 120000 },
  );

  if (result.status !== 0) {
    throw new Error(
      `electron-vite build failed (status ${result.status}; is @lvk/motion-protocol built?): ` +
        `${(result.stderr || result.error?.message || "").slice(-1500)}`,
    );
  }

  return targets.map(({ name }) => {
    const outDir = join(tmpRoot, name);
    const files = readdirSync(outDir).filter((file) => /\.c?js$/.test(file));
    assertEqual(files.length, 1, `${name} build emits one entry file`);
    return join(outDir, files[0]);
  });
};

const staticRequires = (code) =>
  [...code.matchAll(/\brequire\(\s*(["'`])([^"'`]+)\1\s*\)/g)].map(
    (match) => match[2],
  );

const BUNDLE_PARAMETERS = [
  "exports",
  "require",
  "module",
  "__filename",
  "__dirname",
  "setTimeout",
  "clearTimeout",
];

// Fresh module state per call. Only `node:net` and the timers can be
// substituted; every other request goes to the real loader.
const instantiateBridge = ({ net: netOverride = null, timers = null } = {}) => {
  const requireFromBundle = createRequire(bridgeBundlePath);
  const requests = [];
  const module = { exports: {} };
  const bundleRequire = (id) => {
    requests.push(id);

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

  return { api: module.exports, requests };
};

// ---- deterministic platform fakes -------------------------------------------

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

// Mirrors the runtime ordering qualified below: after destroy(), queued output
// and pending write callbacks are released by the time 'close' is emitted and
// never after it. The test decides when 'close' arrives (`completeClose`).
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
    this.closeEmitted = false;
    this.writesAfterDestroy = 0;
  }

  write(data, callback) {
    const bytes =
      typeof data === "string" ? Buffer.byteLength(data) : data.length;

    if (this.destroyed) {
      this.writesAfterDestroy += 1;

      if (callback) {
        process.nextTick(
          callback,
          Object.assign(new Error("write after destroy"), {
            code: "ERR_STREAM_DESTROYED",
          }),
        );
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
    if (this.destroyed) {
      this.writesAfterDestroy += 1;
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

  flush() {
    for (const pending of this.pendingWrites.splice(0)) {
      this.writableLength -= pending.bytes;
      pending.callback?.(null);
    }
  }

  failWrites(code = "EPIPE") {
    const error = Object.assign(new Error(`fake ${code}`), { code });

    for (const pending of this.pendingWrites.splice(0)) {
      this.writableLength -= pending.bytes;
      pending.callback?.(error);
    }

    this.emit("error", error);
  }

  completeClose() {
    const error = Object.assign(new Error("fake ECANCELED"), {
      code: "ECANCELED",
    });

    for (const pending of this.pendingWrites.splice(0)) {
      this.writableLength -= pending.bytes;
      pending.callback?.(error);
    }

    this.closeEmitted = true;
    this.emit("close", false);
  }

  send(text) {
    this.emit("data", Buffer.from(text));
  }

  hasRecord() {
    return this.listenerCount("close") > 0;
  }

  get status() {
    const head = this.texts[0] ?? this.endPayload?.toString("latin1");
    return head === undefined ? null : head.split(" ")[1];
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
    this.listening = false;
  }

  listen(...args) {
    this.listenCalls.push(args);
    return this;
  }

  close(callback) {
    this.closeCalls += 1;
    this.listening = false;

    if (typeof callback === "function") {
      process.nextTick(callback);
    }

    return this;
  }

  completeListen() {
    this.listening = true;
    this.emit("listening");
  }

  fail(code) {
    this.emit("error", Object.assign(new Error(`fake ${code}`), { code }));
  }

  accept() {
    const socket = new FakeSocket();
    this.env.sockets.push(socket);
    this.emit("connection", socket);
    return socket;
  }
}

const createFakeEnv = () => {
  const timers = new FakeTimers();
  const env = { timers, servers: [], sockets: [] };
  const fakeNet = {
    createServer: (optionsOrListener, maybeListener) => {
      const listener =
        typeof optionsOrListener === "function"
          ? optionsOrListener
          : maybeListener;
      const server = new FakeServer(env);

      if (typeof listener === "function") {
        server.on("connection", listener);
      }

      env.servers.push(server);
      return server;
    },
  };
  const { api, requests } = instantiateBridge({ net: fakeNet, timers });

  Object.assign(env, {
    api,
    requests,
    server: () => env.servers.at(-1),
    start: (onError) => api.startMotionBridgeServer(onError),
    startListening: (onError) => {
      const before = env.servers.length;
      api.startMotionBridgeServer(onError);

      if (env.servers.length > before) {
        env.server().completeListen();
      }

      return env.server();
    },
    stop: () => api.stopMotionBridgeServer(),
    publish: (input) => api.publishMotionFrameLine(toText(input)),
    connect: (server = env.server()) => server.accept(),
    open: (server = env.server(), request = upgradeRequest()) => {
      const socket = server.accept();
      socket.send(request);
      return socket;
    },
    reject404: (server = env.server()) => {
      const socket = server.accept();
      socket.send(notFoundRequest());
      return socket;
    },
    // A record exists from acceptance until its socket's 'close'.
    liveRecords: () =>
      env.sockets.filter((socket) => socket.hasRecord() && !socket.closeEmitted)
        .length,
    // D-N03: a record that reached Open keeps its charge until 'close'.
    liveOpenCharges: () =>
      env.sockets.filter(
        (socket) => socket.status === "101" && !socket.closeEmitted,
      ).length,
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

const deterministic = (group, name, fn, timeoutMs) =>
  runTest(
    "deterministic",
    group,
    name,
    async () => {
      const env = createFakeEnv();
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

// ---- real loopback platform -------------------------------------------------

const getFreePort = () =>
  new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.on("error", reject);
    probe.listen(0, ENDPOINT_HOST, () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

const connectClient = (
  port,
  { allowHalfOpen = false, request, read = true } = {},
) =>
  new Promise((resolve) => {
    const key = crypto.randomBytes(16).toString("base64");
    const socket = net.connect({ port, host: ENDPOINT_HOST, allowHalfOpen });
    const client = {
      socket,
      status: null,
      raw: Buffer.alloc(0),
      buffer: Buffer.alloc(0),
      frames: [],
      closed: false,
      localPort: null,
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
        client.buffer = client.buffer.subarray(headerEnd + 4);

        if (client.status === "101") {
          const accept = head
            .split("\r\n")
            .find((line) =>
              line.toLowerCase().startsWith("sec-websocket-accept:"),
            );
          client.acceptValid =
            accept?.slice(accept.indexOf(":") + 1).trim() ===
            createWebSocketAccept(key);

          if (!read) {
            socket.pause();
          }
        }

        finish();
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
    socket.once("connect", () => {
      client.localPort = socket.localPort;

      if (request !== null) {
        socket.write(request ?? upgradeRequest({ key }));
      } else {
        finish();
      }
    });
  });

const createRealEnv = async () => {
  const port = await getFreePort();
  const env = {
    port,
    servers: [],
    closedServers: new Set(),
    serverSockets: [],
    listenRequests: [],
    clients: [],
  };
  const proxyNet = {
    createServer: (...args) => {
      const server = net.createServer(...args);
      env.servers.push(server);
      server.once("close", () => env.closedServers.add(server));
      const realListen = server.listen.bind(server);
      server.listen = (requestedPort, requestedHost, ...rest) => {
        env.listenRequests.push({ port: requestedPort, host: requestedHost });
        // Registered after the bridge's own listener, so it observes the
        // state right after the bridge handled the connection.
        server.on("connection", (socket) => {
          const entry = {
            socket,
            server,
            remotePort: socket.remotePort,
            destroyedAtAcceptance: socket.destroyed,
            closed: false,
            writableLengthAtClose: null,
          };
          socket.once("close", () => {
            entry.closed = true;
            entry.writableLengthAtClose = socket.writableLength;
          });
          env.serverSockets.push(entry);
        });
        return realListen(port, requestedHost, ...rest);
      };
      return server;
    },
  };
  const { api, requests } = instantiateBridge({ net: proxyNet });

  Object.assign(env, {
    api,
    requests,
    server: () => env.servers.at(-1),
    start: (onError) => api.startMotionBridgeServer(onError),
    stop: () => api.stopMotionBridgeServer(),
    publish: (input) => api.publishMotionFrameLine(toText(input)),
    waitListening: (server = env.server()) =>
      waitUntil(() => server.listening, 3000, "listener"),
    connect: async (options) => {
      const client = await connectClient(port, options);
      env.clients.push(client);
      return client;
    },
    entryFor: (client) =>
      env.serverSockets.find((entry) => entry.remotePort === client.localPort),
    liveRecords: () =>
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
    },
  });

  return env;
};

const realSocket = (group, name, fn, timeoutMs) =>
  runTest(
    "real-socket",
    group,
    name,
    async () => {
      const env = await createRealEnv();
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
    },
    timeoutMs,
  );

const getGc = () => {
  if (typeof globalThis.gc === "function") {
    return globalThis.gc;
  }

  try {
    v8.setFlagsFromString("--expose-gc");
    return vm.runInNewContext("gc");
  } catch {
    return null;
  }
};

// ---- E: build and runtime import -------------------------------------------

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
  "electron-vite main-process build of the bridge and the main entry, emitted outside the repository",
  async () => {
    const started = Date.now();
    const [bridgePath, mainPath] = buildWithElectronVite([
      { name: "bridge", entry: bridgeSourcePath },
      { name: "main", entry: mainEntryPath },
    ]);
    bridgeBundlePath = bridgePath;
    bridgeBundleCode = readFileSync(bridgePath, "utf8");
    mainBundleCode = readFileSync(mainPath, "utf8");
    assert(
      !bridgePath.startsWith(repoRoot),
      "bundle must be outside the repository",
    );
    compiledBridge = vm.compileFunction(bridgeBundleCode, BUNDLE_PARAMETERS, {
      filename: bridgePath,
    });
    buildReady = true;
    info(
      "build",
      "E",
      `electron-vite build (bridge + main entry) took ${Date.now() - started} ms`,
    );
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
  "built bridge bundles the shared parser and requires only node:crypto and node:net",
  async () => {
    const required = [...new Set(staticRequires(bridgeBundleCode))].sort();
    assertDeepEqual(required, ["node:crypto", "node:net"], "static requires");
    const executableCode = bridgeBundleCode
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    assert(
      !/\bimport\s*\(/.test(executableCode),
      "no dynamic import in the built bridge",
    );

    for (const forbidden of [
      "@lvk/motion-protocol",
      "packages/motion-protocol",
      "motion-frame-validation",
      repoRoot.replaceAll("\\", "/"),
      repoRoot,
    ]) {
      assert(
        !bridgeBundleCode.includes(forbidden),
        `built bridge must not reference ${forbidden}`,
      );
    }

    assert(
      /const parsePublicMotionFrameText = /.test(bridgeBundleCode),
      "parsePublicMotionFrameText is inlined",
    );
    assert(
      /const isMotionFrameV2 = /.test(bridgeBundleCode),
      "strict v2 validator is inlined",
    );
    const { requests } = instantiateBridge();
    assertDeepEqual(
      [...new Set(requests)].sort(),
      ["node:crypto", "node:net"],
      "runtime module requests",
    );
  },
);

await runTest(
  "build",
  "E",
  "built main-process entry inlines the parser; runtime requires are electron, Node built-ins, and desktop dependencies only",
  async () => {
    const desktopPackage = JSON.parse(
      readFileSync(join(desktopDir, "package.json"), "utf8"),
    );
    const allowed = new Set([
      "electron",
      ...Object.keys(desktopPackage.dependencies ?? {}),
    ]);
    const builtins = new Set(
      builtinModules.flatMap((name) => [name, `node:${name}`]),
    );

    for (const id of new Set(staticRequires(mainBundleCode))) {
      assert(
        builtins.has(id) || allowed.has(id),
        `unexpected runtime require in main bundle: ${id}`,
      );
    }

    for (const forbidden of [
      "@lvk/motion-protocol",
      "packages/motion-protocol",
      "motion-frame-validation",
    ]) {
      assert(
        !mainBundleCode.includes(forbidden),
        `main bundle must not reference ${forbidden}`,
      );
    }

    assert(
      /const parsePublicMotionFrameText = /.test(mainBundleCode),
      "parser inlined into the main bundle",
    );
  },
);

await runTest(
  "build",
  "E",
  "desktop declares @lvk/motion-protocol as a bundled workspace devDependency (OD-D8)",
  async () => {
    const desktopPackage = JSON.parse(
      readFileSync(join(desktopDir, "package.json"), "utf8"),
    );
    assertEqual(
      desktopPackage.devDependencies?.["@lvk/motion-protocol"],
      "workspace:*",
      "workspace devDependency",
    );
    assert(
      desktopPackage.dependencies?.["@lvk/motion-protocol"] === undefined,
      "not a runtime dependency (electron-vite would externalize it)",
    );
    const lockfile = readFileSync(join(repoRoot, "pnpm-lock.yaml"), "utf8");
    const importer = lockfile.slice(
      lockfile.indexOf("\n  apps/desktop:\n"),
      lockfile.indexOf("\n  apps/web-preview:\n"),
    );
    assert(
      /'@lvk\/motion-protocol':\n\s+specifier: workspace:\*\n\s+version: link:\.\.\/\.\.\/packages\/motion-protocol/.test(
        importer,
      ),
      "lockfile importer links the workspace package",
    );
  },
);

await runTest(
  "build",
  "E",
  "exported bridge API keeps its three synchronous functions and signatures",
  async () => {
    const { api } = instantiateBridge();
    assertDeepEqual(
      Object.keys(api).sort(),
      [
        "publishMotionFrameLine",
        "startMotionBridgeServer",
        "stopMotionBridgeServer",
      ],
      "exports",
    );
    assertEqual(api.startMotionBridgeServer.length, 1, "start arity");
    assertEqual(api.stopMotionBridgeServer.length, 0, "stop arity");
    assertEqual(api.publishMotionFrameLine.length, 1, "publish arity");
    const source = readFileSync(bridgeSourcePath, "utf8");

    for (const signature of [
      /export function startMotionBridgeServer\(onError\?: \(error: Error\) => void\): void \{/,
      /export function stopMotionBridgeServer\(\): void \{/,
      /export function publishMotionFrameLine\(line: string\): boolean \{/,
    ]) {
      assert(signature.test(source), `signature ${signature}`);
    }

    assert(
      /from '@lvk\/motion-protocol'/.test(source),
      "imports the workspace package",
    );
    assert(
      !/from '\.\.?\/[^']*motion-protocol/.test(source),
      "no relative source import of the protocol package",
    );
  },
);

// ---- R: runtime socket ownership qualification -------------------------------

await runTest(
  "runtime",
  "R",
  "destroy() keeps queued output and write callbacks pending; all are released by 'close' and none run after it",
  async () => {
    let serverSocket = null;
    const server = net.createServer((socket) => {
      serverSocket = socket;
    });
    await new Promise((resolve) => server.listen(0, ENDPOINT_HOST, resolve));
    const client = net.connect(server.address().port, ENDPOINT_HOST);
    client.on("error", () => {});
    client.pause();
    await new Promise((resolve) => client.once("connect", resolve));
    await waitUntil(() => serverSocket !== null, 2000, "server socket");
    const socket = serverSocket;
    socket.on("error", () => {});
    const chunk = Buffer.alloc(64 * 1024, 0x61);
    let writes = 0;
    let callbacks = 0;
    let callbacksAfterClose = 0;
    let closed = false;

    while (writes < 400 && socket.writableLength < 512 * 1024) {
      writes += 1;
      socket.write(chunk, () => {
        callbacks += 1;

        if (closed) {
          callbacksAfterClose += 1;
        }
      });
      await new Promise((resolve) => setImmediate(resolve));
    }

    const connectionsBefore = server._connections;
    const pendingBefore = socket.writableLength;
    let pendingAtClose = null;
    let callbacksAtClose = null;
    const closedPromise = new Promise((resolve) =>
      socket.once("close", () => {
        closed = true;
        pendingAtClose = socket.writableLength;
        callbacksAtClose = callbacks;
        resolve();
      }),
    );
    socket.destroy();
    const pendingAfterDestroy = socket.writableLength;
    const callbacksAfterDestroy = callbacks;
    const connectionsAfterDestroy = server._connections;
    await closedPromise;
    await delay(50);
    client.destroy();
    await new Promise((resolve) => server.close(resolve));

    assert(pendingBefore > 0, "the application queue was filled");
    assertEqual(pendingAtClose, 0, "writableLength at 'close'");
    assertEqual(callbacksAtClose, writes, "all write callbacks before 'close'");
    assertEqual(callbacksAfterClose, 0, "write callbacks after 'close'");
    info(
      "runtime",
      "R",
      `destroy(): pending ${pendingBefore} B -> ${pendingAfterDestroy} B synchronously after destroy; ` +
        `callbacks ${callbacksAfterDestroy}/${writes} at destroy, ${callbacksAtClose}/${writes} at 'close'; ` +
        `server connection count ${connectionsBefore} -> ${connectionsAfterDestroy} at destroy (not relied on)`,
    );
  },
);

await runTest(
  "runtime",
  "R",
  "listener facts: close() during a pending listen, and rebinding while an old accepted socket lives",
  async () => {
    const pending = net.createServer();
    let listened = false;
    pending.on("listening", () => {
      listened = true;
    });
    pending.on("error", () => {});
    pending.listen(0, ENDPOINT_HOST);
    pending.close();
    await delay(100);
    const cancelled = !listened && !pending.listening;

    if (pending.listening) {
      pending.close();
    }

    let accepted = null;
    const first = net.createServer((socket) => {
      accepted = socket;
      socket.on("error", () => {});
    });
    await new Promise((resolve) => first.listen(0, ENDPOINT_HOST, resolve));
    const { port } = first.address();
    const client = net.connect(port, ENDPOINT_HOST);
    client.on("error", () => {});
    await new Promise((resolve) => client.once("connect", resolve));
    await waitUntil(() => accepted !== null, 2000, "accepted socket");
    first.close();
    const second = net.createServer();
    const rebind = await new Promise((resolve) => {
      second.once("error", (error) => resolve(error.code));
      second.listen(port, ENDPOINT_HOST, () => resolve("listening"));
    });
    accepted.destroy();
    client.destroy();

    if (second.listening) {
      await new Promise((resolve) => second.close(resolve));
    }

    info(
      "runtime",
      "R",
      `server.close() during pending listen: ${cancelled ? "bind cancelled" : "bind completed (bridge closes it on 'listening')"}; ` +
        `rebind with a live old accepted socket: ${rebind}`,
    );
  },
);

// ---- A: parser and compatibility -------------------------------------------

await deterministic(
  "A",
  "native v1 is accepted with zero clients and relayed only as its recursive canonical projection",
  async (env) => {
    env.startListening();
    const frame = v1WithPrivateFields(100);
    assertEqual(env.publish(frame), true, "publish with zero clients");
    const client = env.open();
    assertEqual(client.status, "101", "upgrade");
    assertDeepEqual(client.frameTexts(), [canonicalText(frame)], "replay");
    assertDeepEqual(
      JSON.parse(client.frameTexts()[0]),
      v1Frame(100),
      "only allowlisted v1 properties",
    );
    assert(
      !client.frameTexts()[0].includes(SECRET_MARKER),
      "private fields are not relayed",
    );
  },
);

await deterministic(
  "A",
  "native v2 is accepted in its own session and relayed live as its canonical projection",
  async (env) => {
    env.startListening();
    const client = env.open();
    const frame = v2Frame(200, observedUpperBody(7));
    assertEqual(env.publish(frame), true, "publish v2");
    assertDeepEqual(client.frameTexts(), [canonicalText(frame)], "live v2");
  },
);

await deterministic(
  "A",
  "timestamp-bearing JSON that is not a MotionFrame is rejected and changes no state",
  async (env) => {
    env.startListening();
    const client = env.open();

    for (const text of [
      '{"timestampMs":1000}',
      '{"timestampMs":1000,"source":"native"}',
      '{"schemaVersion":1,"timestampMs":1000,"source":"native"}',
      JSON.stringify({ ...v1Frame(1000), tracking: undefined }),
      JSON.stringify({ ...v1Frame(1000), face: null }),
    ]) {
      assertEqual(env.publish(text), false, `rejects ${text.slice(0, 40)}`);
    }

    assertEqual(client.frames.length, 0, "no output");
    // No version lock and no timestamp high-water mark were established.
    assertEqual(env.publish(v2Frame(1)), true, "a v2 frame at 1 is accepted");
  },
);

await deterministic(
  "A",
  "malformed, unsupported, oversized, and dummy-source input is rejected",
  async (env) => {
    env.startListening();
    const client = env.open();
    const rejected = [
      "",
      "   ",
      "{",
      "null",
      "[]",
      '"text"',
      "42",
      JSON.stringify({ ...v1Frame(10), schemaVersion: 3 }),
      JSON.stringify({ ...v1Frame(10), schemaVersion: "1" }),
      JSON.stringify({ ...v1Frame(10), schemaVersion: 0 }),
      JSON.stringify(v1Frame(10, "dummy")),
      JSON.stringify(v2Frame(10, { state: "unobserved" }, "dummy")),
      JSON.stringify(v1Frame(10)).replace(
        '"timestampMs":10',
        '"timestampMs":1e400',
      ),
      paddedV1Text(10, MAX_PUBLIC_FRAME_BYTES + 1),
    ];

    for (const text of rejected) {
      assertEqual(env.publish(text), false, `rejects ${text.slice(0, 40)}`);
    }

    assertEqual(client.frames.length, 0, "no output");
    assertEqual(env.publish(v1Frame(1)), true, "state unchanged");
  },
);

await deterministic(
  "A",
  "the 2048-byte bound counts UTF-8 bytes, not UTF-16 length",
  async (env) => {
    env.startListening();
    const client = env.open();
    const exact = paddedV1Text(1, MAX_PUBLIC_FRAME_BYTES);
    assertEqual(env.publish(exact), true, "2048 B accepted");
    const multibyteOver = paddedV1Text(2, MAX_PUBLIC_FRAME_BYTES + 1, true);
    assert(
      multibyteOver.length <= MAX_PUBLIC_FRAME_BYTES,
      "fixture is short in UTF-16 units",
    );
    assertEqual(env.publish(multibyteOver), false, "2049 B multibyte rejected");
    const multibyteExact = paddedV1Text(3, MAX_PUBLIC_FRAME_BYTES, true);
    assertEqual(env.publish(multibyteExact), true, "2048 B multibyte accepted");
    assertDeepEqual(
      client.frameTexts(),
      [canonicalText(v1Frame(1)), canonicalText(v1Frame(3))],
      "padding is projected away",
    );
  },
);

await deterministic(
  "A",
  "v2 is validated strictly and invalid v2 establishes nothing",
  async (env) => {
    env.startListening();
    const client = env.open();
    const valid = JSON.stringify(v2Frame(10));
    const fourParts = observedUpperBody(3);
    delete fourParts.parts.rightForearm;
    const forearmOnly = {
      state: "partial",
      observationId: 4,
      ageMs: 1,
      parts: { leftForearm: unit(0.3, -0.9, 0.2) },
    };
    const rejected = [
      JSON.stringify({ ...v2Frame(10), extra: 1 }),
      valid.replace("{", '{"__proto__":{"x":1},'),
      JSON.stringify(v2Frame(10, { state: "unobserved", extra: 1 })),
      JSON.stringify(v2Frame(10, fourParts)),
      JSON.stringify(
        v2Frame(10, {
          ...observedUpperBody(5),
          parts: {
            ...observedUpperBody(5).parts,
            leftUpperArm: { x: 0.5, y: 0.5, z: 0.5 },
          },
        }),
      ),
      JSON.stringify(
        v2Frame(10, {
          ...observedUpperBody(6),
          parts: {
            ...observedUpperBody(6).parts,
            shoulderLine: unit(-0.97, 0.05, 0.1),
          },
        }),
      ),
      JSON.stringify(v2Frame(10, forearmOnly)),
      JSON.stringify(v2Frame(10, { ...observedUpperBody(7), ageMs: 401 })),
      JSON.stringify({
        ...v2Frame(10),
        face: { ...v2Frame(10).face, position: { x: 0, y: 0, z: 0, w: 1 } },
      }),
    ];

    for (const text of rejected) {
      assertEqual(env.publish(text), false, `rejects ${text.slice(0, 60)}`);
    }

    assertEqual(client.frames.length, 0, "no output");
    assertEqual(env.publish(v1Frame(1)), true, "no lock from invalid v2");
  },
);

await deterministic(
  "A",
  "the first accepted frame fixes the version; the other version is rejected (v1 first, then v2 first)",
  async (env) => {
    env.startListening();
    const client = env.open();
    assertEqual(env.publish(v1Frame(10)), true, "v1 locks");
    assertEqual(env.publish(v2Frame(20)), false, "v2 after v1 lock");
    assertEqual(env.publish(v1Frame(15)), true, "v1 continues at 15");
    assertDeepEqual(
      client.frameTexts().map((text) => JSON.parse(text).timestampMs),
      [10, 15],
      "v1 session output",
    );
    env.stop();
    env.startListening();
    assertEqual(env.publish(v2Frame(10)), true, "v2 locks a new session");
    assertEqual(env.publish(v1Frame(20)), false, "v1 after v2 lock");
    assertEqual(env.publish(v2Frame(15)), true, "v2 continues at 15");
  },
);

await deterministic(
  "A",
  "non-increasing timestamps are rejected and rejected input never poisons ordering",
  async (env) => {
    env.startListening();
    const client = env.open();
    assertEqual(env.publish(v1Frame(100)), true, "100");
    assertEqual(env.publish(v1Frame(100)), false, "equal timestamp");
    assertEqual(env.publish(v1Frame(99)), false, "lower timestamp");
    assertEqual(env.publish(v1Frame(500, "dummy")), false, "dummy at 500");
    assertEqual(env.publish(v2Frame(600)), false, "v2 at 600");
    assertEqual(env.publish('{"timestampMs":700}'), false, "non-frame 700");
    assertEqual(
      env.publish(paddedV1Text(800, MAX_PUBLIC_FRAME_BYTES + 1)),
      false,
      "oversized at 800",
    );
    assertEqual(env.publish(v1Frame(101)), true, "101 still accepted");
    assertDeepEqual(
      client.frameTexts().map((text) => JSON.parse(text).timestampMs),
      [100, 101],
      "accepted output",
    );
  },
);

await deterministic(
  "A",
  "publication is rejected without an active session and accepted with zero clients",
  async (env) => {
    assertEqual(env.publish(v1Frame(1)), false, "never started");
    env.start();
    assertEqual(
      env.publish(v1Frame(1)),
      true,
      "accepted while listen() is pending",
    );
    env.server().completeListen();
    assertEqual(env.publish(v1Frame(2)), true, "zero clients");
    env.stop();
    assertEqual(env.publish(v1Frame(3)), false, "after stop");
    env.stop();
    assertEqual(env.publish(v1Frame(4)), false, "after repeated stop");
  },
);

// ---- B: replay and producer sessions ---------------------------------------

await deterministic(
  "B",
  "v1 replay sends only the latest canonical projected frame, sharing the encoded buffer",
  async (env) => {
    env.startListening();
    env.publish(v1WithPrivateFields(10));
    env.publish(v1WithPrivateFields(20));
    const first = env.open();
    assertDeepEqual(
      first.frameTexts(),
      [canonicalText(v1Frame(20))],
      "replay is the latest canonical frame only",
    );
    env.publish(v1Frame(30));
    const second = env.open();
    assertDeepEqual(second.frameTexts(), [canonicalText(v1Frame(30))], "new");
    assert(
      second.frames[0] === first.frames[1],
      "replay reuses the encoded frame",
    );
  },
);

await deterministic(
  "B",
  "v2 is never cached or replayed on connect or reconnect",
  async (env) => {
    env.startListening();
    env.publish(v2Frame(10));
    const first = env.open();
    assertEqual(first.frames.length, 0, "no v2 replay on connect");
    env.publish(v2Frame(11));
    assertEqual(first.frames.length, 1, "live v2");
    first.send("x");
    first.completeClose();
    const reconnect = env.open();
    assertEqual(reconnect.frames.length, 0, "no v2 replay on reconnect");
    env.publish(v2Frame(12));
    assertDeepEqual(
      reconnect.frameTexts(),
      [canonicalText(v2Frame(12))],
      "live only",
    );
  },
);

await deterministic(
  "B",
  "a repeated start while active keeps the session, its server, and its error handler",
  async (env) => {
    const firstErrors = [];
    const secondErrors = [];
    const server = env.startListening((error) => firstErrors.push(error.code));
    assertEqual(env.publish(v1Frame(100)), true, "100");
    env.start((error) => secondErrors.push(error.code));
    assertEqual(env.servers.length, 1, "no second server");
    assertEqual(server.listenCalls.length, 1, "no second listen");
    assertEqual(server.closeCalls, 0, "server kept");
    assertEqual(env.publish(v1Frame(50)), false, "high-water mark kept");
    assertEqual(env.publish(v2Frame(200)), false, "version lock kept");
    const client = env.open(server);
    assertDeepEqual(
      client.frameTexts(),
      [canonicalText(v1Frame(100))],
      "cache",
    );
    server.fail("ECONNRESET");
    assertDeepEqual(firstErrors, ["ECONNRESET"], "original handler");
    assertDeepEqual(secondErrors, [], "second handler unused");
  },
);

await deterministic(
  "B",
  "stop resets version, timestamp, and cache; restart opens a new timestamp domain and may change version",
  async (env) => {
    env.startListening();
    assertEqual(env.publish(v1Frame(1000)), true, "session 1");
    env.stop();
    env.startListening();
    assertEqual(env.publish(v1Frame(10)), true, "new timestamp domain");
    env.stop();
    env.startListening();
    assertEqual(env.publish(v2Frame(5)), true, "different version");
    assertEqual(env.publish(v1Frame(6)), false, "locked to v2");
  },
);

await deterministic(
  "B",
  "no old-session cache or frame reaches a new-session client",
  async (env) => {
    env.startListening();
    const old = env.open();
    env.publish(v1Frame(1000));
    assertEqual(old.frames.length, 1, "old session output");
    env.stop();
    const server = env.startListening();
    const fresh = env.open(server);
    assertEqual(fresh.status, "101", "upgrade in new session");
    assertEqual(fresh.frames.length, 0, "no replay of the old cache");
    env.publish(v1Frame(1));
    assertDeepEqual(fresh.frameTexts(), [canonicalText(v1Frame(1))], "new");
    assertEqual(old.frames.length, 1, "retired record gets nothing");
    assertEqual(old.writesAfterDestroy, 0, "no write to a destroyed socket");
  },
);

// ---- C: resource bounds -----------------------------------------------------

await deterministic(
  "C",
  "eight Open clients; a ninth valid upgrade gets the fixed 503 and lingers 1000 ms",
  async (env) => {
    env.startListening();
    const clients = Array.from({ length: MAX_OPEN_CLIENTS }, () => env.open());
    assert(
      clients.every((client) => client.status === "101"),
      "eight upgrades",
    );
    const ninth = env.open();
    assertEqual(ninth.status, "503", "ninth");
    assert(ninth.endPayload.equals(EXPECTED_RESPONSES[503]), "fixed 503");
    assertEqual(ninth.texts.length, 0, "no 101 for the ninth");
    env.publish(v1Frame(1));
    assert(
      clients.every((client) => client.frames.length === 1),
      "Open clients receive",
    );
    assertEqual(ninth.frames.length, 0, "the rejected client receives nothing");
    env.timers.advance(REJECT_LINGER_MS - 1);
    assertEqual(ninth.destroyCalls, 0, "still lingering");
    env.timers.advance(1);
    assertEqual(ninth.destroyCalls, 1, "destroyed after the linger");
    assert(ninth.hasRecord() && !ninth.closeEmitted, "held until 'close'");
  },
);

await deterministic(
  "C",
  "eight pending handshakes; the next socket is destroyed at acceptance with no record, write, or timer",
  async (env) => {
    env.startListening();
    const pending = Array.from({ length: MAX_PENDING_HANDSHAKES }, () =>
      env.connect(),
    );
    assert(
      pending.every((socket) => socket.hasRecord()),
      "eight handshaking records",
    );
    assertEqual(env.timers.count, MAX_PENDING_HANDSHAKES, "one timer each");
    const extra = env.connect();
    assertEqual(extra.destroyCalls, 1, "destroyed at acceptance");
    assert(!extra.hasRecord(), "no record");
    assertEqual(extra.listenerCount("error"), 1, "one no-op error listener");
    assertEqual(extra.listenerCount("data"), 0, "no data listener");
    assertEqual(extra.texts.length + extra.frames.length, 0, "no write");
    assertEqual(extra.endPayload, null, "no response");
    assertEqual(env.timers.count, MAX_PENDING_HANDSHAKES, "no new timer");
    extra.emit("error", new Error("late overflow error"));
    // A handshake slot is released on leaving Handshaking, before any close.
    pending[0].send(upgradeRequest());
    assertEqual(pending[0].status, "101", "upgrade frees a handshake slot");
    assert(env.connect().hasRecord(), "next socket gets a record");
  },
);

await deterministic(
  "C",
  "24 records in total; destroy is not release; capacity returns only on 'close'",
  async (env) => {
    env.startListening();
    const open = Array.from({ length: MAX_OPEN_CLIENTS }, () => env.open());
    const rejecting = Array.from({ length: 16 }, () => env.reject404());
    assert(
      rejecting.every((socket) => socket.status === "404"),
      "sixteen Rejecting",
    );
    assertEqual(env.liveRecords(), MAX_CONNECTION_RECORDS, "24 records");
    const extra = env.connect();
    assert(!extra.hasRecord(), "25th destroyed at acceptance");
    assertEqual(extra.destroyCalls, 1, "25th destroyed");
    env.timers.advance(REJECT_LINGER_MS);
    assert(
      rejecting.every((socket) => socket.destroyCalls === 1),
      "lingering records destroyed",
    );
    assert(!env.connect().hasRecord(), "destroyed records still count");
    rejecting[0].completeClose();
    assert(env.connect().hasRecord(), "one record after one 'close'");
    assert(!env.connect().hasRecord(), "full again");
    assertEqual(env.liveRecords(), MAX_CONNECTION_RECORDS, "never above 24");
    assertEqual(open.length, MAX_OPEN_CLIENTS, "open clients kept");
  },
);

await deterministic(
  "C",
  "handshake timeout destroys at 2000 ms; total capacity is held until 'close'",
  async (env) => {
    env.startListening();
    const socket = env.connect();
    env.timers.advance(HANDSHAKE_TIMEOUT_MS - 1);
    assertEqual(socket.destroyCalls, 0, "not yet");
    env.timers.advance(1);
    assertEqual(socket.destroyCalls, 1, "timed out");
    assert(socket.hasRecord() && !socket.closeEmitted, "record held");
    const next = Array.from({ length: MAX_PENDING_HANDSHAKES }, () =>
      env.connect(),
    );
    assert(
      next.every((candidate) => candidate.hasRecord()),
      "handshake slot released on timeout",
    );
    socket.send(upgradeRequest());
    assertEqual(
      socket.status,
      null,
      "late request on a Closing record ignored",
    );
    assertEqual(env.liveRecords(), 9, "timed-out record still counted");
    socket.completeClose();
    assertEqual(env.liveRecords(), 8, "released on 'close'");
  },
);

await deterministic(
  "C",
  "the first chunk must hold the whole request: 4096 B upgrades, 4097 B and fragments get 400",
  async (env) => {
    env.startListening();
    const exact = env.open(env.server(), upgradeRequestOfSize(4096));
    assertEqual(exact.status, "101", "4096 B");
    const over = env.open(env.server(), upgradeRequestOfSize(4097));
    assertEqual(over.status, "400", "4097 B");
    assert(over.endPayload.equals(EXPECTED_RESPONSES[400]), "fixed 400");
    const fragment = env.connect();
    fragment.send(
      `GET ${PATH} HTTP/1.1\r\nHost: ${ENDPOINT_HOST}:${ENDPOINT_PORT}\r\n`,
    );
    assertEqual(fragment.status, "400", "fragmented request");
    fragment.send("Upgrade: websocket\r\n\r\n");
    assertEqual(fragment.texts.length, 0, "the rest of a fragment is ignored");
  },
);

await deterministic(
  "C",
  "rejection responses are fixed constants of at most 160 B; rejected input is discarded",
  async (env) => {
    env.startListening();
    const notFound = env.connect();
    notFound.send(
      `GET /${SECRET_MARKER} HTTP/1.1\r\nHost: ${ENDPOINT_HOST}:${ENDPOINT_PORT}\r\n\r\n`,
    );
    const upgradeRequired = env.connect();
    upgradeRequired.send(
      `GET ${PATH} HTTP/1.1\r\nHost: ${ENDPOINT_HOST}:${ENDPOINT_PORT}\r\nX-Note: ${SECRET_MARKER}\r\n\r\n`,
    );
    const badRequest = env.connect();
    badRequest.send(`GET ${PATH} ${SECRET_MARKER}`);

    for (const [socket, status] of [
      [notFound, 404],
      [upgradeRequired, 426],
      [badRequest, 400],
    ]) {
      assert(
        socket.endPayload.equals(EXPECTED_RESPONSES[status]),
        `fixed ${status}`,
      );
      assert(
        !socket.endPayload.toString("latin1").includes(SECRET_MARKER),
        `${status} reflects no request value`,
      );
    }

    for (const response of Object.values(EXPECTED_RESPONSES)) {
      assert(
        response.length <= MAX_REJECTION_RESPONSE_BYTES,
        `response ${response.length} B`,
      );
    }

    notFound.send(upgradeRequest());
    assertEqual(notFound.texts.length, 0, "no upgrade after rejection");
    notFound.completeClose();
    assertEqual(env.timers.count, 2, "peer close clears the linger timer");
    env.timers.advance(REJECT_LINGER_MS);
    assertEqual(upgradeRequired.destroyCalls, 1, "linger expiry");
    assertEqual(badRequest.destroyCalls, 1, "linger expiry");
  },
);

await deterministic(
  "C",
  "pre-write accounting: writableLength + frame = 8192 is written, one byte more disconnects without enqueuing",
  async (env) => {
    env.startListening();
    const client = env.open();
    client.flush();
    const frameBytes = encodedLength(v1Frame(1));
    assert(frameBytes <= MAX_ENCODED_FRAME_BYTES, "encoded frame bound");
    client.writableLength = MAX_CLIENT_PENDING_BYTES - frameBytes;
    env.publish(v1Frame(1));
    assertEqual(client.frames.length, 1, "exactly at the budget is written");
    assertEqual(client.writableLength, MAX_CLIENT_PENDING_BYTES, "queue full");
    assertEqual(client.destroyCalls, 0, "not disconnected");
    env.publish(v1Frame(2));
    assertEqual(client.frames.length, 1, "over budget is not enqueued");
    assertEqual(client.destroyCalls, 1, "disconnected");
    env.publish(v1Frame(3));
    assertEqual(client.frames.length, 1, "no retry queue");
  },
);

await deterministic(
  "C",
  "pending handshake-response bytes count before the replay write",
  async (env) => {
    env.startListening();
    env.publish(v1Frame(1));
    const frameBytes = encodedLength(v1Frame(1));
    const tight = env.connect();
    tight.writableLength = MAX_CLIENT_PENDING_BYTES - frameBytes - 10;
    tight.send(upgradeRequest());
    assertEqual(tight.status, "101", "upgraded");
    assertEqual(
      Buffer.byteLength(tight.texts[0]),
      SWITCHING_PROTOCOLS_BYTES,
      "101 size",
    );
    assertEqual(tight.frames.length, 0, "replay refused: 101 bytes counted");
    assertEqual(tight.destroyCalls, 1, "disconnected");
    const fits = env.connect();
    fits.writableLength =
      MAX_CLIENT_PENDING_BYTES - frameBytes - SWITCHING_PROTOCOLS_BYTES;
    fits.send(upgradeRequest());
    assertEqual(fits.frames.length, 1, "replay fits exactly");
    assertEqual(fits.destroyCalls, 0, "kept");
  },
);

await deterministic(
  "C",
  "a slow client is disconnected at the budget; a healthy client keeps receiving; no retry queue",
  async (env) => {
    env.startListening();
    const slow = env.open();
    const healthy = env.open();
    slow.flush();
    healthy.flush();
    let timestamp = 0;

    while (slow.destroyCalls === 0 && timestamp < 100) {
      timestamp += 1;
      assertEqual(env.publish(largeV2Frame(timestamp)), true, "producer");
      healthy.flush();
      assert(
        slow.writableLength <= MAX_CLIENT_PENDING_BYTES,
        "slow queue bound",
      );
    }

    assertEqual(slow.destroyCalls, 1, "slow client disconnected");
    const slowFrames = slow.frames.length;

    for (let index = 0; index < 5; index += 1) {
      timestamp += 1;
      assertEqual(env.publish(largeV2Frame(timestamp)), true, "producer");
      healthy.flush();
    }

    assertEqual(healthy.frames.length, timestamp, "healthy got every frame");
    assertEqual(slow.frames.length, slowFrames, "nothing more for slow");
    assertEqual(env.liveOpenCharges(), 2, "slow keeps its charge (D-N03)");
    const more = Array.from({ length: MAX_OPEN_CLIENTS - 2 }, () => env.open());
    assert(
      more.every((client) => client.status === "101"),
      "six more fit",
    );
    assertEqual(env.open().status, "503", "Closing slow record still counts");
  },
);

await deterministic(
  "C",
  "a Closing record keeps its Open charge until 'close' (client input and write error)",
  async (env) => {
    env.startListening();
    const clients = Array.from({ length: MAX_OPEN_CLIENTS }, () => env.open());
    clients[0].send("x");
    assertEqual(clients[0].destroyCalls, 1, "client input closes (TB-6)");
    assertEqual(env.open().status, "503", "charge kept while Closing");
    clients[0].completeClose();
    assertEqual(env.open().status, "101", "charge released on 'close'");
    env.publish(v1Frame(1));
    clients[1].failWrites("EPIPE");
    assertEqual(clients[1].destroyCalls, 1, "write error closes");
    assertEqual(env.open().status, "503", "charge kept after write error");
    clients[1].completeClose();
    assertEqual(env.open().status, "101", "released on 'close'");
  },
);

await deterministic(
  "C",
  "each record is released exactly once despite repeated 'close' and 'error' events",
  async (env) => {
    env.startListening();
    const open = Array.from({ length: MAX_OPEN_CLIENTS }, () => env.open());
    const rejecting = Array.from({ length: 16 }, () => env.reject404());
    const victim = rejecting[0];
    victim.emit("error", new Error("first"));
    victim.emit("error", new Error("second"));
    assertEqual(victim.destroyCalls, 1, "destroy requested once");
    victim.completeClose();
    victim.emit("close", false);
    assert(env.connect().hasRecord(), "one slot from one release");
    assert(!env.connect().hasRecord(), "a repeated 'close' releases nothing");
    // Open charge: release once, not twice.
    rejecting[1].completeClose();
    rejecting[2].completeClose();
    open[0].send("x");
    open[0].completeClose();
    open[0].emit("close", false);
    assertEqual(env.open().status, "101", "one Open slot");
    assertEqual(env.open().status, "503", "no second Open slot");
  },
);

await deterministic(
  "C",
  "one encoded buffer per accepted frame is shared by every client; frames stay within 1233 B",
  async (env) => {
    env.startListening();
    const clients = Array.from({ length: 3 }, () => env.open());
    assertEqual(env.publish(largeV2Frame(1)), true, "large v2");
    const [frame] = clients[0].frames;
    assert(
      clients.every((client) => client.frames[0] === frame),
      "one Buffer shared by reference",
    );
    assert(frame.length <= MAX_ENCODED_FRAME_BYTES, `frame ${frame.length} B`);
    const decoded = decodeTextFrame(frame);
    assertEqual(decoded.frameBytes, frame.length, "exactly one frame");
    assert(
      Buffer.byteLength(decoded.text) <= MAX_PROJECTED_PAYLOAD_BYTES,
      "payload bound",
    );
    assertEqual(decoded.text, canonicalText(largeV2Frame(1)), "canonical");
  },
);

// ---- D: cross-generation ownership -----------------------------------------

await deterministic(
  "D",
  "start → stop → start with delayed closes: old Open charges block new upgrades until each old 'close'",
  async (env) => {
    const first = env.startListening();
    const old = Array.from({ length: MAX_OPEN_CLIENTS }, () => env.open(first));
    env.stop();
    assert(
      old.every((socket) => socket.destroyCalls === 1),
      "old records destroyed",
    );
    assertEqual(first.closeCalls, 1, "old listener closed");
    const second = env.startListening();
    assert(second !== first, "new server generation");
    assertEqual(env.open(second).status, "503", "no Open charge available");

    while (env.reject404(second).hasRecord()) {
      // Fill the shared table with new-generation Rejecting records.
    }

    assertEqual(env.liveRecords(), MAX_CONNECTION_RECORDS, "old + new = 24");
    old[0].completeClose();
    assertEqual(env.open(second).status, "101", "one old close, one upgrade");
    assertEqual(env.liveRecords(), MAX_CONNECTION_RECORDS, "still 24");
    assertEqual(env.open(second).status, null, "no record available");
  },
);

await deterministic(
  "D",
  "old-generation handshake slots free at stop while their records keep total capacity",
  async (env) => {
    const first = env.startListening();
    const old = Array.from({ length: MAX_PENDING_HANDSHAKES }, () =>
      env.connect(first),
    );
    env.stop();
    assertEqual(env.timers.count, 0, "old timers cancelled");
    const second = env.startListening();
    const fresh = Array.from({ length: MAX_PENDING_HANDSHAKES }, () =>
      env.connect(second),
    );
    assert(
      fresh.every((socket) => socket.hasRecord()),
      "handshake slots available",
    );
    assertEqual(env.liveRecords(), 16, "old records still counted");
    for (const socket of old) {
      socket.completeClose();
    }
    assertEqual(env.liveRecords(), 8, "released on close");
  },
);

// Phase D-R2 qualification test #55: connection churn while earlier sockets
// are closing. Every socket that holds a record gets an injected close latency
// (0 to 120 cycles, deterministic PRNG). The test-side capacity model counts a
// record from acceptance until its 'close', and predicts every admission and
// upgrade from it, so any reuse before 'close' or any missing recovery after
// 'close' fails the run. Bookkeeping is bounded: only sockets that still hold
// a record and the last four retired servers are kept.
const CHURN_CYCLES = 10_000;
const CHURN_MAX_CLOSE_LATENCY = 120;
const CHURN_RETIRED_SERVERS_KEPT = 4;

await deterministic(
  "D",
  `rapid start/stop churn with delayed closes (test #55, ${CHURN_CYCLES} cycles) never exceeds 24 records, 8 Open, or 8 Handshaking charges; capacity returns only on 'close'`,
  async (env) => {
    let seed = 0x5eed0055;
    const random = () => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      seed >>>= 0;
      return seed / 0x100000000;
    };
    const randomInt = (count) => Math.floor(random() * count);

    const v1Text = canonicalText(v1Frame(1000));
    const v2Text = canonicalText(v2Frame(1000));
    const startedAt = performance.now();
    const stats = {
      cycles: 0,
      maxRecords: 0,
      maxOpen: 0,
      maxHandshaking: 0,
      admitted: 0,
      refusedAtRecordLimit: 0,
      refusedAtHandshakeLimit: 0,
      admittedAfterRefusal: 0,
      upgraded: 0,
      refused503: 0,
      delayedCloses: 0,
      immediateCloses: 0,
      peerClosesInSession: 0,
      maxCloseLatency: 0,
      maxTrackedSockets: 0,
      lateServerEvents: 0,
      lateSocketEvents: 0,
      checkedFrames: 0,
      retiredServers: 0,
    };
    let handlerCalls = 0;
    let refusedSinceAdmission = false;
    let cycle = 0;
    const closeBuckets = new Map();
    const retired = [];

    // A record exists from acceptance until 'close'. The Open charge is held
    // from the 101 until 'close' (D-N03). A Handshaking charge is held only
    // while the record is undecided and not destroyed.
    const capacity = () => {
      let records = 0;
      let open = 0;
      let handshaking = 0;

      for (const socket of env.sockets) {
        if (!socket.hasRecord() || socket.closeEmitted) {
          continue;
        }

        records += 1;

        if (socket.status === "101") {
          open += 1;
        } else if (!socket.destroyed && socket.status === null) {
          handshaking += 1;
        }
      }

      stats.maxRecords = Math.max(stats.maxRecords, records);
      stats.maxOpen = Math.max(stats.maxOpen, open);
      stats.maxHandshaking = Math.max(stats.maxHandshaking, handshaking);
      assert(
        records <= MAX_CONNECTION_RECORDS,
        `cycle ${cycle}: ${records} records`,
      );
      assert(open <= MAX_OPEN_CLIENTS, `cycle ${cycle}: ${open} Open charges`);
      assert(
        handshaking <= MAX_PENDING_HANDSHAKES,
        `cycle ${cycle}: ${handshaking} Handshaking charges`,
      );
      return { records, open, handshaking };
    };

    const attempt = (server, kind) => {
      const before = capacity();
      const admit =
        before.records < MAX_CONNECTION_RECORDS &&
        before.handshaking < MAX_PENDING_HANDSHAKES;
      const socket = server.accept();
      socket.churnGeneration = cycle;
      assertEqual(
        socket.hasRecord(),
        admit,
        `cycle ${cycle}: admission at ${before.records} records, ${before.handshaking} handshakes`,
      );

      if (!admit) {
        assert(
          socket.destroyed &&
            socket.texts.length === 0 &&
            socket.endPayload === null,
          `cycle ${cycle}: refused socket destroyed with no write`,
        );

        if (before.records >= MAX_CONNECTION_RECORDS) {
          stats.refusedAtRecordLimit += 1;
        } else {
          stats.refusedAtHandshakeLimit += 1;
        }

        refusedSinceAdmission = true;
        return null;
      }

      stats.admitted += 1;

      if (refusedSinceAdmission) {
        stats.admittedAfterRefusal += 1;
        refusedSinceAdmission = false;
      }

      if (kind === "open") {
        const expected = before.open < MAX_OPEN_CLIENTS ? "101" : "503";
        socket.send(upgradeRequest());
        assertEqual(socket.status, expected, `cycle ${cycle}: upgrade result`);
        stats[expected === "101" ? "upgraded" : "refused503"] += 1;
      } else if (kind === "reject") {
        socket.send(notFoundRequest());
        assertEqual(socket.status, "404", `cycle ${cycle}: 404`);
      }

      capacity();
      return socket;
    };

    // An old-generation socket never receives anything after its stop.
    // Late input and errors change nothing; only 'close' releases, once.
    const closeRetired = (socket, late) => {
      assert(socket.destroyed, "retired socket destroyed before its close");
      assertEqual(
        socket.frames.length,
        socket.framesAtRetire,
        `cycle ${cycle}: no frame reached generation ${socket.churnGeneration} after its stop`,
      );
      assertEqual(socket.writesAfterDestroy, 0, "no write after destroy");
      const before = capacity();

      if (late) {
        socket.send("late input");
        socket.emit(
          "error",
          Object.assign(new Error("late"), { code: "ECONNRESET" }),
        );
        stats.lateSocketEvents += 1;
        assertEqual(
          JSON.stringify(capacity()),
          JSON.stringify(before),
          `cycle ${cycle}: late socket events release nothing`,
        );
      }

      socket.completeClose();
      const after = capacity();
      assertEqual(after.records, before.records - 1, "released once on close");
      assertEqual(
        after.open,
        before.open - (socket.status === "101" ? 1 : 0),
        "Open charge released on close",
      );
    };

    for (cycle = 0; cycle < CHURN_CYCLES; cycle += 1) {
      const server = env.startListening(() => {
        handlerCalls += 1;
      });

      // Late events on recently retired servers.
      if (retired.length > 0 && random() < 0.25) {
        const old = retired[randomInt(retired.length)];
        const event = randomInt(3);
        stats.lateServerEvents += 1;

        if (event === 0) {
          old.fail("EADDRINUSE");
        } else if (event === 1) {
          const closeCalls = old.closeCalls;
          old.completeListen();
          assertEqual(
            old.closeCalls,
            closeCalls + 1,
            "late 'listening' closed again",
          );
        } else {
          const before = capacity();
          const late = old.accept();
          assert(
            !late.hasRecord() && late.destroyed && late.texts.length === 0,
            `cycle ${cycle}: late connection on a retired server gets no record`,
          );
          assertEqual(
            JSON.stringify(capacity()),
            JSON.stringify(before),
            "late connection takes no capacity",
          );
        }
      }

      // Closes due this cycle, interleaved with new connection attempts.
      const actions = (closeBuckets.get(cycle) ?? []).map((socket) => ({
        close: socket,
      }));
      closeBuckets.delete(cycle);
      const burst = cycle % 13 === 0;
      const plan = {
        open: randomInt(4),
        handshake: burst ? 10 : randomInt(3),
        reject: randomInt(3),
      };

      for (const [kind, count] of Object.entries(plan)) {
        for (let index = 0; index < count; index += 1) {
          actions.push({ kind });
        }
      }

      for (let index = actions.length - 1; index > 0; index -= 1) {
        const other = randomInt(index + 1);
        [actions[index], actions[other]] = [actions[other], actions[index]];
      }

      const current = [];

      for (const action of actions) {
        if (action.close !== undefined) {
          closeRetired(action.close, random() < 0.3);
          stats.delayedCloses += 1;
        } else {
          const socket = attempt(server, action.kind);

          if (socket !== null) {
            current.push(socket);
          }
        }
      }

      // Timers move records to Closing but never release capacity.
      if (random() < 0.2) {
        const before = capacity();
        env.timers.advance(
          random() < 0.5 ? REJECT_LINGER_MS : HANDSHAKE_TIMEOUT_MS,
        );
        assertEqual(
          capacity().records,
          before.records,
          `cycle ${cycle}: timers release no capacity`,
        );
      }

      // In-session peer behavior: TB-6 input on an Open client keeps its Open
      // charge (D-N03); a peer close releases capacity at once.
      const openNow = current.filter(
        (socket) => socket.status === "101" && !socket.destroyed,
      );

      if (openNow.length > 0 && random() < 0.1) {
        const before = capacity();
        openNow[randomInt(openNow.length)].send("client data");
        assertEqual(
          JSON.stringify(capacity()),
          JSON.stringify(before),
          "TB-6 close keeps the Open charge until 'close'",
        );
      }

      const stillLive = current.filter((socket) => !socket.closeEmitted);

      if (stillLive.length > 0 && random() < 0.1) {
        const socket = stillLive[randomInt(stillLive.length)];
        const before = capacity();
        socket.completeClose();
        assertEqual(capacity().records, before.records - 1, "peer close");
        stats.peerClosesInSession += 1;
      }

      // A fresh session: same timestamp every cycle, alternating versions.
      const version = cycle % 4 === 3 ? 2 : 1;
      const text = version === 1 ? v1Text : v2Text;
      assertEqual(
        env.publish(version === 1 ? v1Frame(1000) : v2Frame(1000)),
        true,
        `cycle ${cycle}: new timestamp domain and version`,
      );

      for (const socket of current) {
        const expectedFrames =
          socket.status === "101" && !socket.destroyed && !socket.closeEmitted
            ? 1
            : 0;
        assertEqual(
          socket.frames.length,
          expectedFrames,
          `cycle ${cycle}: current-generation delivery`,
        );

        if (expectedFrames === 1) {
          assertEqual(decodeTextFrame(socket.frames[0]).text, text, "frame");
          stats.checkedFrames += 1;
        }
      }

      // A late joiner gets the v1 replay only.
      if (random() < 0.3) {
        const joiner = attempt(server, "open");

        if (joiner !== null) {
          current.push(joiner);

          if (joiner.status === "101") {
            assertEqual(
              joiner.frames.length,
              version === 1 ? 1 : 0,
              `cycle ${cycle}: v1 replay only`,
            );
          }
        }
      }

      env.stop();
      assertEqual(env.publish(v1Frame(cycle + 2)), false, "stopped");
      assertEqual(env.timers.count, 0, `cycle ${cycle}: no timer after stop`);
      assert(server.closeCalls >= 1, "retired listener closed");
      stats.retiredServers += 1;

      for (const socket of env.sockets) {
        if (socket.hasRecord() && !socket.closeEmitted) {
          assert(
            socket.destroyed,
            `cycle ${cycle}: stop destroyed every record`,
          );
        }
      }

      for (const socket of current) {
        if (socket.closeEmitted) {
          continue;
        }

        socket.framesAtRetire = socket.frames.length;
        const roll = random();
        const latency =
          roll < 0.6
            ? 0
            : roll < 0.97
              ? 1 + randomInt(8)
              : 9 + randomInt(CHURN_MAX_CLOSE_LATENCY - 8);
        stats.maxCloseLatency = Math.max(stats.maxCloseLatency, latency);

        if (latency === 0) {
          closeRetired(socket, false);
          stats.immediateCloses += 1;
        } else {
          const due = cycle + latency;
          const bucket = closeBuckets.get(due) ?? [];
          bucket.push(socket);
          closeBuckets.set(due, bucket);
        }
      }

      // Bounded test-side bookkeeping.
      retired.push(server);

      if (retired.length > CHURN_RETIRED_SERVERS_KEPT) {
        retired.shift();
      }

      env.servers.length = 0;
      env.sockets = env.sockets.filter(
        (socket) => socket.hasRecord() && !socket.closeEmitted,
      );
      stats.maxTrackedSockets = Math.max(
        stats.maxTrackedSockets,
        env.sockets.length,
      );
      stats.cycles += 1;

      if (cycle % 1000 === 999) {
        await delay(0);
      }
    }

    // Every remaining delayed close arrives; capacity drains completely.
    for (const due of [...closeBuckets.keys()].sort((a, b) => a - b)) {
      for (const socket of closeBuckets.get(due)) {
        closeRetired(socket, random() < 0.3);
        stats.delayedCloses += 1;
      }
    }

    closeBuckets.clear();
    const drained = capacity();
    assertEqual(
      JSON.stringify(drained),
      JSON.stringify({ records: 0, open: 0, handshaking: 0 }),
      "complete release after every close",
    );
    assertEqual(stats.cycles, CHURN_CYCLES, "cycles executed");
    assertEqual(stats.retiredServers, CHURN_CYCLES, "retired listeners closed");
    assertEqual(handlerCalls, 0, "no retired-server error reached a handler");
    assert(
      stats.maxRecords <= MAX_CONNECTION_RECORDS,
      `records peaked ${stats.maxRecords}`,
    );
    assert(
      stats.maxOpen <= MAX_OPEN_CLIENTS,
      `Open charges peaked ${stats.maxOpen}`,
    );
    assert(
      stats.maxHandshaking <= MAX_PENDING_HANDSHAKES,
      `Handshaking charges peaked ${stats.maxHandshaking}`,
    );
    // Each limit was actually reached, refused at, and recovered from.
    assertEqual(stats.maxRecords, MAX_CONNECTION_RECORDS, "record limit hit");
    assertEqual(stats.maxOpen, MAX_OPEN_CLIENTS, "Open limit hit");
    assertEqual(
      stats.maxHandshaking,
      MAX_PENDING_HANDSHAKES,
      "Handshaking limit hit",
    );
    assert(
      stats.refusedAtRecordLimit > 0 &&
        stats.refusedAtHandshakeLimit > 0 &&
        stats.refused503 > 0 &&
        stats.admittedAfterRefusal > 0,
      "refusals at every limit, then recovery",
    );
    assert(stats.maxCloseLatency > 100, "long close latencies injected");

    env.closeAll();
    assertEqual(env.timers.count, 0, "no timers after churn");
    const server = env.startListening();
    const clients = Array.from({ length: MAX_OPEN_CLIENTS }, () =>
      env.open(server),
    );
    assert(
      clients.every((client) => client.status === "101"),
      "full Open capacity returns",
    );
    assertEqual(env.open(server).status, "503", "and stays bounded");
    // Full total capacity returns too: 8 Open + one 503 + 15 Rejecting = 24.
    const rejecting = Array.from({ length: 15 }, () => env.reject404(server));
    assert(
      rejecting.every((socket) => socket.status === "404"),
      "rejecting records admitted",
    );
    assertEqual(env.liveRecords(), MAX_CONNECTION_RECORDS, "24 records");
    assert(!env.connect(server).hasRecord(), "25th refused");
    rejecting[0].completeClose();
    assert(env.connect(server).hasRecord(), "admitted after one 'close'");

    info(
      "deterministic",
      "D",
      `test #55 churn: ${stats.cycles} cycles in ${Math.round(performance.now() - startedAt)} ms; ` +
        `max records ${stats.maxRecords}/24, Open ${stats.maxOpen}/8, Handshaking ${stats.maxHandshaking}/8; ` +
        `admitted ${stats.admitted}, refused at record limit ${stats.refusedAtRecordLimit}, ` +
        `at handshake limit ${stats.refusedAtHandshakeLimit}, 503 ${stats.refused503}, ` +
        `admitted after refusal ${stats.admittedAfterRefusal}; delayed closes ${stats.delayedCloses} ` +
        `(max latency ${stats.maxCloseLatency} cycles), immediate ${stats.immediateCloses}, ` +
        `peer closes ${stats.peerClosesInSession}; late server events ${stats.lateServerEvents}, ` +
        `late socket events ${stats.lateSocketEvents}; frames checked ${stats.checkedFrames}; ` +
        `max tracked sockets ${stats.maxTrackedSockets}`,
    );
  },
  180000,
);

await deterministic(
  "D",
  "late old-generation socket events (data, error, write error, timeout, close) never touch the new session",
  async (env) => {
    const errors = [];
    const first = env.startListening((error) => errors.push(error.code));
    const old = env.open(first);
    const oldHandshake = env.connect(first);
    env.publish(v1Frame(1000));
    env.stop();
    const second = env.startListening((error) => errors.push(error.code));
    assertEqual(env.publish(v1Frame(10)), true, "new session at 10");
    const fresh = env.open(second);
    old.send(upgradeRequest());
    old.emit("error", new Error("late"));
    old.failWrites("ECONNRESET");
    oldHandshake.send(upgradeRequest());
    assertEqual(oldHandshake.status, null, "late old handshake not upgraded");
    env.timers.advance(HANDSHAKE_TIMEOUT_MS * 2);
    assertEqual(fresh.destroyCalls, 0, "new client unaffected");
    old.completeClose();
    old.emit("close", false);
    oldHandshake.completeClose();
    assertEqual(env.publish(v1Frame(5)), false, "new high-water mark kept");
    assertEqual(env.publish(v1Frame(11)), true, "new session continues");
    assertDeepEqual(
      fresh.frameTexts().map((text) => JSON.parse(text).timestampMs),
      [10, 11],
      "new client output",
    );
    assertEqual(old.frames.length, 1, "old client got only its own frame");
    assertDeepEqual(
      env.open(second).frameTexts(),
      [canonicalText(v1Frame(11))],
      "replay is the new session's frame",
    );
    assertDeepEqual(errors, [], "no error handler invoked");
  },
);

await deterministic(
  "D",
  "a retired server's late error never reaches any handler; the current server's error does, once",
  async (env) => {
    const calls = [];
    // Mirrors nativePipeline's handler: on a bridge error it terminates the
    // tracker and stops the bridge.
    const pipelineHandler = (tag) => (error) => {
      calls.push(`${tag}:${error.code}`);
      env.stop();
    };
    const first = env.startListening(pipelineHandler("gen1"));
    env.stop();
    const second = env.startListening(pipelineHandler("gen2"));
    first.fail("EADDRINUSE");
    first.fail("ECONNRESET");
    assertDeepEqual(calls, [], "retired errors absorbed");
    assertEqual(env.publish(v1Frame(1)), true, "current session intact");
    second.fail("EADDRINUSE");
    assertDeepEqual(calls, ["gen2:EADDRINUSE"], "current bind error observed");
    assertEqual(env.publish(v1Frame(2)), false, "handler stopped the bridge");
    second.fail("ECONNRESET");
    assertDeepEqual(calls, ["gen2:EADDRINUSE"], "no call after retirement");
  },
);

await deterministic(
  "D",
  "a retired server's 'close', late 'listening', or late connection never replaces the active server",
  async (env) => {
    const first = env.startListening();
    const old = env.open(first);
    env.stop();
    const second = env.startListening();
    first.emit("close");
    first.completeListen();
    assertEqual(
      first.closeCalls,
      2,
      "late listening on a retired server closed",
    );
    const ghost = first.accept();
    assertEqual(ghost.destroyCalls, 1, "retired connection destroyed");
    assert(!ghost.hasRecord(), "no record for a retired generation");
    assertEqual(env.publish(v1Frame(1)), true, "active session intact");
    const client = env.open(second);
    assertDeepEqual(client.frameTexts(), [canonicalText(v1Frame(1))], "new");
    env.stop();
    assertEqual(second.closeCalls, 1, "stop still closes the active server");
    old.completeClose();
  },
);

await deterministic(
  "D",
  "stop during a pending listen, then an immediate restart: the retired listener never serves",
  async (env) => {
    env.start();
    const first = env.server();
    env.stop();
    assertEqual(first.closeCalls, 1, "pending listener closed at stop");
    env.start();
    const second = env.server();
    assert(second !== first, "new generation");
    first.completeListen();
    assertEqual(first.closeCalls, 2, "late bind closed again");
    const ghost = first.accept();
    assert(!ghost.hasRecord(), "retired listener serves no one");
    second.completeListen();
    assertEqual(env.open(second).status, "101", "new generation serves");
  },
);

await deterministic(
  "D",
  "the current listener's bind error is reported once through the existing callback",
  async (env) => {
    const errors = [];
    env.start((error) => errors.push(error.code));
    env.server().fail("EADDRINUSE");
    assertDeepEqual(errors, ["EADDRINUSE"], "bind error observable");
  },
);

await deterministic(
  "D",
  "stop destroys Handshaking, Rejecting, Open, and Closing records without peer cooperation",
  async (env) => {
    const first = env.startListening();
    const handshaking = env.connect(first);
    const rejecting = env.reject404(first);
    const open = env.open(first);
    const closing = env.open(first);
    closing.send("x");
    assertEqual(env.timers.count, 2, "handshake and linger timers");
    env.stop();
    for (const [socket, label] of [
      [handshaking, "Handshaking"],
      [rejecting, "Rejecting"],
      [open, "Open"],
      [closing, "Closing"],
    ]) {
      assertEqual(socket.destroyCalls, 1, `${label} destroyed once`);
      assert(!socket.closeEmitted && socket.hasRecord(), `${label} held`);
    }
    assertEqual(env.timers.count, 0, "timers cancelled");
    const second = env.startListening();
    const fresh = Array.from({ length: MAX_OPEN_CLIENTS - 2 }, () =>
      env.open(second),
    );
    assert(
      fresh.every((client) => client.status === "101"),
      "six Open slots while two old Open charges are held",
    );
    assertEqual(env.open(second).status, "503", "seventh refused");
    open.completeClose();
    assertEqual(env.open(second).status, "101", "released by 'close'");
    for (const socket of [handshaking, rejecting, closing]) {
      socket.completeClose();
    }
    // Six + one Open, plus the one 503 record, all of the new generation.
    assertEqual(env.liveRecords(), 8, "new records only");
  },
);

await runTest(
  "deterministic",
  "D",
  "retired servers and sessions are not retained after churn",
  async () => {
    const gc = getGc();
    assert(gc !== null, "a GC hook is required for this check");
    const env = createFakeEnv();
    const references = [];
    // Synchronous helper: no loop value survives in a suspended async frame.
    const churn = () => {
      for (let cycle = 0; cycle < 100; cycle += 1) {
        const server = env.startListening();
        references.push(new WeakRef(server));
        const client = env.open(server);
        const pending = env.connect(server);
        env.publish(v1Frame(cycle + 1));
        env.stop();
        client.completeClose();
        pending.completeClose();
      }

      env.servers.length = 0;
      env.sockets.length = 0;
    };

    churn();
    await delay(0);
    gc();
    await delay(0);
    gc();
    const alive = references.filter((ref) => ref.deref() !== undefined).length;
    assertEqual(alive, 0, "retired servers still reachable");
    env.dispose();
  },
);

// ---- real loopback sockets ---------------------------------------------------

await realSocket(
  "F",
  "endpoint 127.0.0.1:45731/motion, v1 projection, and replay over loopback",
  async (env) => {
    env.start();
    await env.waitListening();
    assertDeepEqual(
      env.listenRequests,
      [{ port: ENDPOINT_PORT, host: ENDPOINT_HOST }],
      "requested endpoint",
    );
    const first = await env.connect();
    assertEqual(first.status, "101", "upgrade");
    assert(first.acceptValid, "Sec-WebSocket-Accept");
    assertEqual(env.publish(v1WithPrivateFields(10)), true, "publish");
    await waitUntil(() => first.frames.length === 1, 2000, "live frame");
    assertEqual(first.frames[0], canonicalText(v1Frame(10)), "projection");
    const second = await env.connect();
    await waitUntil(() => second.frames.length === 1, 2000, "replay");
    assertEqual(second.frames[0], canonicalText(v1Frame(10)), "replay");
  },
);

await realSocket(
  "F",
  "v2 live delivery with no replay over loopback",
  async (env) => {
    env.start();
    await env.waitListening();
    env.publish(v2Frame(1, observedUpperBody(1)));
    const client = await env.connect();
    env.publish(v2Frame(2, observedUpperBody(2)));
    await waitUntil(() => client.frames.length === 1, 2000, "live v2");
    assertEqual(
      client.frames[0],
      canonicalText(v2Frame(2, observedUpperBody(2))),
      "live only",
    );
    const reconnect = await env.connect();
    await delay(50);
    assertEqual(reconnect.frames.length, 0, "no v2 replay");
  },
);

await realSocket(
  "F",
  "eight Open; the ninth gets the fixed 503 and a non-cooperative peer is disconnected after the linger",
  async (env) => {
    env.start();
    await env.waitListening();
    const clients = [];

    for (let index = 0; index < MAX_OPEN_CLIENTS; index += 1) {
      clients.push(await env.connect());
    }

    assert(
      clients.every((client) => client.status === "101"),
      "eight upgrades",
    );
    const started = Date.now();
    const ninth = await env.connect({ allowHalfOpen: true });
    assertEqual(ninth.status, "503", "ninth");
    await waitUntil(
      () => ninth.raw.length >= EXPECTED_RESPONSES[503].length,
      2000,
      "full 503",
    );
    assert(ninth.raw.equals(EXPECTED_RESPONSES[503]), "fixed 503 bytes");
    // The half-open peer never closes; release is observed server-side.
    await waitUntil(
      () => env.entryFor(ninth)?.closed === true,
      REJECT_LINGER_MS + 2000,
      "server-side release",
    );
    const elapsed = Date.now() - started;
    assert(elapsed >= REJECT_LINGER_MS - 100, `closed after ${elapsed} ms`);
  },
);

await realSocket(
  "F",
  "a silent connection is destroyed by the 2000 ms handshake timeout",
  async (env) => {
    env.start();
    await env.waitListening();
    const started = Date.now();
    const silent = await env.connect({ request: null, allowHalfOpen: true });
    await waitUntil(
      () => env.entryFor(silent)?.closed === true,
      HANDSHAKE_TIMEOUT_MS + 2000,
      "server-side timeout release",
    );
    const elapsed = Date.now() - started;
    assert(elapsed >= HANDSHAKE_TIMEOUT_MS - 100, `closed after ${elapsed} ms`);
  },
);

await realSocket(
  "F",
  "a non-reading client is disconnected at the 8192 B budget; a healthy client keeps receiving",
  async (env) => {
    env.start();
    await env.waitListening();
    const healthy = await env.connect();
    const slow = await env.connect({ read: false });
    const slowEntry = env.entryFor(slow);
    assert(slowEntry !== undefined, "slow server socket");
    let timestamp = 0;
    let maxPending = 0;
    const deadline = Date.now() + 25000;

    await new Promise((resolve, reject) => {
      const pump = () => {
        for (let index = 0; index < 4; index += 1) {
          timestamp += 1;

          if (!env.publish(largeV2Frame(timestamp))) {
            reject(new Error("producer rejected a valid frame"));
            return;
          }

          for (const entry of env.serverSockets) {
            if (!entry.socket.destroyed) {
              maxPending = Math.max(maxPending, entry.socket.writableLength);
            }
          }

          if (slowEntry.socket.destroyed) {
            resolve();
            return;
          }
        }

        if (Date.now() > deadline) {
          reject(new Error(`slow client never reached the budget`));
          return;
        }

        setImmediate(pump);
      };

      pump();
    });

    assert(maxPending <= MAX_CLIENT_PENDING_BYTES, `queue ${maxPending} B`);
    await waitUntil(() => slowEntry.closed, 3000, "slow record closed");
    assertEqual(slowEntry.writableLengthAtClose, 0, "no output at 'close'");
    await waitUntil(
      () => healthy.frames.length === timestamp,
      10000,
      "healthy caught up",
    );
    timestamp += 1;
    env.publish(largeV2Frame(timestamp));
    await waitUntil(
      () => healthy.frames.length === timestamp,
      2000,
      "healthy continues",
    );
    assert(!healthy.closed, "healthy still connected");
    info(
      "real-socket",
      "F",
      `slow client disconnected after ${timestamp - 1} frames; max server queue ${maxPending} B`,
    );
  },
  40000,
);

await realSocket(
  "F",
  "stop with non-cooperative peers in every state; restart rebinds while old sockets close; old 'close'/'error' leave the new server active",
  async (env) => {
    const errors = [];
    env.start((error) => errors.push(`gen1:${error.message}`));
    await env.waitListening();
    const first = env.server();
    const open = await env.connect({ allowHalfOpen: true, read: false });
    const handshaking = await env.connect({
      allowHalfOpen: true,
      request: null,
    });
    const rejecting = await env.connect({
      allowHalfOpen: true,
      request: notFoundRequest(),
    });
    assertEqual(rejecting.status, "404", "Rejecting peer");
    await waitUntil(() => env.liveRecords() === 3, 2000, "three records");
    env.publish(v1Frame(1000));
    env.stop();
    env.start((error) => errors.push(`gen2:${error.message}`));
    const second = env.server();
    assert(second !== first, "new generation");
    await env.waitListening(second);
    await waitUntil(
      () =>
        env.serverSockets
          .filter((entry) => entry.server === first)
          .every((entry) => entry.closed),
      3000,
      "old server-side sockets closed without peer cooperation",
    );
    // The half-open peers (open, handshaking, rejecting) never close their
    // side; the release above did not depend on them.
    await waitUntil(
      () => env.closedServers.has(first),
      3000,
      "old server 'close'",
    );
    first.emit("error", new Error("late retired error"));
    assertDeepEqual(errors, [], "no handler invoked");
    assert(second.listening, "new listener active");
    assertEqual(env.publish(v1Frame(7)), true, "new timestamp domain");
    const fresh = await env.connect();
    await waitUntil(() => fresh.frames.length === 1, 2000, "replay");
    assertEqual(JSON.parse(fresh.frames[0]).timestampMs, 7, "new session");
  },
);

await realSocket(
  "F",
  "start → stop → start before the first bind completes: only the new generation listens",
  async (env) => {
    env.start();
    env.stop();
    env.start();
    const [first, second] = env.servers;
    await env.waitListening(second);
    await delay(50);
    assert(!first.listening, "retired listener is not listening");
    const client = await env.connect();
    assertEqual(client.status, "101", "served by the new generation");
    env.publish(v1Frame(1));
    await waitUntil(() => client.frames.length === 1, 2000, "frame");
  },
);

await realSocket(
  "F",
  "a current-session bind failure reaches the callback once; the bridge restarts after stop",
  async (env) => {
    const blocker = net.createServer();
    await new Promise((resolve) =>
      blocker.listen(env.port, ENDPOINT_HOST, resolve),
    );
    const errors = [];
    env.start((error) => {
      errors.push(error.code);
      env.stop();
    });
    await waitUntil(() => errors.length === 1, 3000, "bind error");
    assertDeepEqual(errors, ["EADDRINUSE"], "reported once");
    assertEqual(env.publish(v1Frame(1)), false, "stopped by the handler");
    await new Promise((resolve) => blocker.close(resolve));
    env.start();
    await env.waitListening();
    const client = await env.connect();
    assertEqual(client.status, "101", "restarted");
    await delay(20);
    assertDeepEqual(errors, ["EADDRINUSE"], "no further callback");
  },
);

// ---- report ------------------------------------------------------------------

rmSync(tmpRoot, { recursive: true, force: true });

const summary = {};

for (const result of results) {
  if (result.status === "info") {
    continue;
  }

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
  } else if (result.status === "info") {
    console.log(`INFO [${result.kind}] ${result.group}: ${result.name}`);
  }
}

for (const [kind, counts] of Object.entries(summary)) {
  console.log(
    `Electron MotionFrame bridge P3a ${kind}: ${counts.pass} passed, ${counts.fail} failed, ${counts["not-run"]} not run.`,
  );
}

if (results.some((result) => result.status === "fail")) {
  process.exit(1);
}

console.log("Electron MotionFrame bridge bounded lifecycle checks passed.");
