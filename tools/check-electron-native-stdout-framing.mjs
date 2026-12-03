#!/usr/bin/env node
// Electron tracker stdout framing and pipeline ownership checker (Phase E / P3b).
//
// Exercises the candidate `apps/desktop/src/main/trackerStdoutFramer.ts` and
// `apps/desktop/src/main/nativePipeline.ts` as built by electron-vite's own
// main-process build, emitted to a temporary directory outside the repository:
//
//   - framer: the stdout framer module on its own;
//   - split: the pipeline with the bridge module left external, so the real
//     built bridge can be wrapped by a call-recording spy (publication
//     attempts, starts, stops) without changing either implementation;
//   - production: the pipeline with the bridge and the shared parser inlined,
//     exactly as `out/main/index.js` bundles them.
//
// Each test instantiates fresh module state. `node:child_process`, `node:net`,
// and the timer functions are replaced by in-memory fakes, so tracker events,
// socket behavior, and time are controlled by the test. The real-process group
// spawns a local Node.js fixture over real pipes instead of the tracker.
//
// Synthetic MotionFrames only. No Electron GUI, native tracker, camera, OBS,
// packaged app, or network listener is used. Run under
// `ELECTRON_RUN_AS_NODE=1 electron` to qualify Electron's embedded Node.js.
import { spawn as realSpawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs, {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { builtinModules, createRequire } from "node:module";
import os from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import v8 from "node:v8";
import vm from "node:vm";
// Test-side references only: the standalone bridge's P2 framer (behavioral
// reference for TB-1) and the shared parser's source module (expected
// canonical projections). The candidate code is exercised as built.
import { createLineFramer as createP2LineFramer } from "./motion-ws-bridge.mjs";
import { parsePublicMotionFrameText } from "../packages/motion-protocol/src/motion-frame-validation.js";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const desktopDir = join(repoRoot, "apps", "desktop");
const mainSourceDir = join(desktopDir, "src", "main");
const framerSourcePath = join(mainSourceDir, "trackerStdoutFramer.ts");
const pipelineSourcePath = join(mainSourceDir, "nativePipeline.ts");
const bridgeSourcePath = join(mainSourceDir, "motionBridgeServer.ts");

// Adopted bounds (Phase D-R1 TB-1..TB-3) and existing pipeline timings.
const MAX_LINE_BYTES = 2048;
const MAX_CLIENT_PENDING_BYTES = 8192;
const FORCE_KILL_TIMEOUT_MS = 1500;
const NO_FRAME_STARTUP_TIMEOUT_MS = 8000;
const STOPPED_MESSAGE = "Native MotionFrame pipeline stopped.";
const UNCONFIRMED_EXIT_MESSAGE =
  "Native MotionFrame pipeline stopped, but the native tracker has not confirmed its exit yet. A new start waits for that exit.";
const UNRESOLVED_START_ERROR =
  "The previous native tracker has not confirmed its exit yet. Stop the pipeline if it is still active, wait for the tracker to exit, then start again.";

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
    throw new Error(
      `${message}: expected ${expectedText.slice(0, 400)}, got ${actualText.slice(0, 400)}`,
    );
  }
};

const settle = () => new Promise((resolve) => setImmediate(resolve));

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

const v2Frame = (timestampMs) => ({
  ...v1Frame(timestampMs),
  schemaVersion: 2,
  upperBody: { state: "unobserved" },
});

// Long decimals, so each encoded frame is several hundred bytes.
const longV1Frame = (timestampMs) => {
  const value = 0.12345678901234568;
  const frame = v1Frame(timestampMs);
  frame.tracking.confidence = value;
  frame.face.position = { x: value, y: value, z: value };
  frame.face.rotation = { pitch: value, yaw: value, roll: value };
  frame.eyes = {
    leftOpen: value,
    rightOpen: value,
    gaze: { x: value, y: value },
  };
  frame.mouth = { open: value, smile: value };
  return frame;
};

const json = (frame) => JSON.stringify(frame);
const line = (frame) => `${json(frame)}\n`;
const projectionOf = (frame) => {
  const result = parsePublicMotionFrameText(json(frame));
  assert(result.ok, "fixture parses");
  return JSON.stringify(result.frame);
};

const UPGRADE_REQUEST =
  "GET /motion HTTP/1.1\r\n" +
  "Host: 127.0.0.1:45731\r\n" +
  "Upgrade: websocket\r\n" +
  "Connection: Upgrade\r\n" +
  "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
  "Sec-WebSocket-Version: 13\r\n" +
  "\r\n";

const decodeTextFrame = (frame) => {
  const length = frame[1] & 0x7f;
  const offset = length === 126 ? 4 : 2;
  const payloadLength = length === 126 ? frame.readUInt16BE(2) : length;
  return frame.subarray(offset, offset + payloadLength).toString("utf8");
};

const mulberry32 = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const chunkBuffer = (buffer, sizes) => {
  const chunks = [];
  let offset = 0;
  let index = 0;

  while (offset < buffer.length) {
    const size = Math.max(1, sizes[index % sizes.length]);
    chunks.push(buffer.subarray(offset, offset + size));
    offset += size;
    index += 1;
  }

  return chunks;
};

// ---- build the candidate with electron-vite --------------------------------

const tmpRoot = mkdtempSync(join(os.tmpdir(), "lvk-electron-stdout-framing-"));
const bundles = {};

// Cleanup never masks the report, and a failure is a failed check
// (P3b-R1-F02). Only the error code is reported, not a path.
const removeTmpRoot = () => {
  try {
    rmSync(tmpRoot, {
      recursive: true,
      force: true,
      maxRetries: 20,
      retryDelay: 100,
    });
    results.push({
      kind: "cleanup",
      group: "E",
      name: "temporary build directory removed",
      status: "pass",
    });
  } catch (error) {
    results.push({
      kind: "cleanup",
      group: "E",
      name: "temporary build directory removed",
      status: "fail",
      error: `not removed (${error.code ?? "error"})`,
    });
  }
};

// The pipeline's relative bridge import stays external in the split build.
const BRIDGE_EXTERNAL_PATTERN = String.raw`/(^|[\\/])motionBridgeServer(\.ts)?$/`;
const BRIDGE_REQUEST_PATTERN = /(^|[\\/])motionBridgeServer$/;

// Runs electron-vite's `build()` with main-only config files, from the
// desktop package directory (electron-vite reads package.json from cwd for
// its main preset and dependency externalization).
const buildWithElectronVite = (targets) => {
  const electronViteEntry = createRequire(
    join(desktopDir, "package.json"),
  ).resolve("electron-vite");
  const configFiles = targets.map(({ name, entry, externalBridge }) => {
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
    const extra = externalBridge
      ? `config.main.build.rollupOptions = { external: [${BRIDGE_EXTERNAL_PATTERN}] };\n`
      : "";
    writeFileSync(
      configFile,
      `const config = ${JSON.stringify(config)};\n${extra}export default config;\n`,
    );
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
    { cwd: desktopDir, encoding: "utf8", timeout: 180000 },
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

const loadBundle = (path) => {
  const code = readFileSync(path, "utf8");
  return {
    path,
    code,
    compiled: vm.compileFunction(code, BUNDLE_PARAMETERS, { filename: path }),
  };
};

// Fresh module state per call. Only the listed modules, the bridge module
// (split build), and the timers are substituted; every other request goes to
// the real loader.
const instantiate = (
  bundle,
  { overrides = {}, bridge = null, timers = null } = {},
) => {
  const realRequire = createRequire(bundle.path);
  const module = { exports: {} };
  const requests = [];
  const bundleRequire = (id) => {
    requests.push(id);

    if (bridge !== null && BRIDGE_REQUEST_PATTERN.test(id)) {
      return bridge;
    }

    if (Object.hasOwn(overrides, id)) {
      return overrides[id];
    }

    return realRequire(id);
  };

  bundle.compiled(
    module.exports,
    bundleRequire,
    module,
    bundle.path,
    dirname(bundle.path),
    timers?.setTimeout ?? setTimeout,
    timers?.clearTimeout ?? clearTimeout,
  );

  return { exports: module.exports, requests };
};

// ---- deterministic platform fakes -------------------------------------------

class FakeTimers {
  constructor({ leaky = false } = {}) {
    this.now = 0;
    this.nextId = 1;
    this.pending = new Map();
    // A leaky clock ignores clearTimeout, so a stale callback still runs:
    // used only to prove that callbacks are guarded beyond being cleared.
    this.leaky = leaky;
    this.setTimeout = (callback, ms) => {
      const handle = {
        id: this.nextId,
        callback,
        due: this.now + ms,
        ms,
        unref() {
          return this;
        },
        ref() {
          return this;
        },
      };
      this.nextId += 1;
      this.pending.set(handle.id, handle);
      return handle;
    };
    this.clearTimeout = (handle) => {
      if (!this.leaky && handle !== null && typeof handle === "object") {
        this.pending.delete(handle.id);
      }
    };
  }

  get count() {
    return this.pending.size;
  }

  countWithDelay(ms) {
    return [...this.pending.values()].filter((handle) => handle.ms === ms)
      .length;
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

// A readable stand-in for a child pipe: events are delivered synchronously
// when the test writes, and every flow-control call is recorded.
class FakeStream extends EventEmitter {
  constructor() {
    super();
    this.pauseCalls = 0;
    this.resumeCalls = 0;
    this.paused = false;
  }

  pause() {
    this.pauseCalls += 1;
    this.paused = true;
    return this;
  }

  resume() {
    this.resumeCalls += 1;
    this.paused = false;
    return this;
  }

  isPaused() {
    return this.paused;
  }

  setEncoding() {
    throw new Error("the tracker stdout stream must stay a Buffer stream");
  }

  write(data) {
    this.emit("data", Buffer.isBuffer(data) ? data : Buffer.from(data));
  }

  end() {
    this.emit("end");
  }
}

let nextPid = 41000;

class FakeChild extends EventEmitter {
  constructor() {
    super();
    this.pid = nextPid;
    nextPid += 1;
    this.exitCode = null;
    this.signalCode = null;
    this.killed = false;
    this.signals = [];
    // When true, a delivered signal ends the process on the next tick. When
    // false, the process ignores every signal until the test ends it.
    this.respondToSignals = true;
    this.stdin = new FakeStream();
    this.stdout = new FakeStream();
    this.stderr = new FakeStream();
  }

  get resolved() {
    return this.exitCode !== null || this.signalCode !== null;
  }

  kill(signal = "SIGTERM") {
    this.signals.push(signal);

    if (this.resolved) {
      return false;
    }

    this.killed = true;

    if (this.respondToSignals) {
      process.nextTick(() => this.exit(null, signal));
    }

    return true;
  }

  exit(code, signal = null) {
    if (this.resolved) {
      return;
    }

    if (signal !== null) {
      this.signalCode = signal;
    } else {
      this.exitCode = code;
    }

    this.emit("exit", signal !== null ? null : code, signal);
    this.emit("close", signal !== null ? null : code, signal);
  }

  // Node.js asynchronous spawn failure: an exit code is set, 'error' is
  // emitted, and 'exit' never is.
  failSpawn(code = "ENOENT") {
    this.exitCode = -4058;
    this.emit(
      "error",
      Object.assign(new Error(`spawn synthetic-tracker ${code}`), {
        code,
        errno: -4058,
        syscall: "spawn synthetic-tracker",
      }),
    );
    this.emit("close", -4058, null);
  }

  emitError(code = "EPERM") {
    this.emit(
      "error",
      Object.assign(new Error(`kill ${code}`), { code, syscall: "kill" }),
    );
  }
}

class FakeSocket extends EventEmitter {
  constructor() {
    super();
    this.writableLength = 0;
    this.maxWritableLength = 0;
    this.destroyed = false;
    this.pendingWrites = [];
    this.frames = [];
    this.texts = [];
    this.autoFlush = true;
  }

  write(data, callback) {
    if (this.destroyed) {
      return false;
    }

    const bytes =
      typeof data === "string" ? Buffer.byteLength(data) : data.length;

    if (typeof data === "string") {
      this.texts.push(data);
    } else {
      this.frames.push(Buffer.from(data));
    }

    this.writableLength += bytes;
    this.maxWritableLength = Math.max(
      this.maxWritableLength,
      this.writableLength,
    );
    this.pendingWrites.push({ bytes, callback });

    if (this.autoFlush) {
      this.flush();
    }

    return true;
  }

  end(data) {
    if (!this.destroyed && data !== undefined) {
      this.texts.push(Buffer.from(data).toString("latin1"));
    }

    return this;
  }

  destroy() {
    this.destroyed = true;
    return this;
  }

  flush() {
    for (const pending of this.pendingWrites.splice(0)) {
      this.writableLength -= pending.bytes;
      pending.callback?.(null);
    }
  }

  upgrade() {
    this.emit("data", Buffer.from(UPGRADE_REQUEST));
    return this.texts[0]?.split(" ")[1] ?? null;
  }

  frameTexts() {
    return this.frames.map(decodeTextFrame);
  }
}

class FakeServer extends EventEmitter {
  constructor(net) {
    super();
    this.net = net;
    this.listenCalls = [];
    this.closeCalls = 0;
    this.listening = false;
  }

  listen(...args) {
    this.listenCalls.push(args);
    return this;
  }

  close() {
    this.closeCalls += 1;
    this.listening = false;
    return this;
  }

  completeListen() {
    this.listening = true;
    this.emit("listening");
  }

  fail(code) {
    this.emit("error", Object.assign(new Error(`synthetic ${code}`), { code }));
  }

  accept() {
    const socket = new FakeSocket();
    this.net.sockets.push(socket);
    this.emit("connection", socket);
    return socket;
  }

  client() {
    const socket = this.accept();
    assertEqual(socket.upgrade(), "101", "client upgraded");
    return socket;
  }
}

const createFakeNet = () => {
  const net = { servers: [], sockets: [], createServerThrows: 0 };
  net.module = {
    createServer: (optionsOrListener, maybeListener) => {
      if (net.createServerThrows > 0) {
        net.createServerThrows -= 1;
        throw new Error("Synthetic synchronous bridge startup failure");
      }

      const listener =
        typeof optionsOrListener === "function"
          ? optionsOrListener
          : maybeListener;
      const server = new FakeServer(net);

      if (typeof listener === "function") {
        server.on("connection", listener);
      }

      net.servers.push(server);
      return server;
    },
  };
  return net;
};

// Resolves the repository-build tracker candidate without a native build; the
// packaged-runtime candidate and every other path use the real file system.
const TRACKER_CANDIDATE_PATTERN =
  /[\\/]native[\\/]tracker-core[\\/]build[\\/]lvk-tracker-core(\.exe)?$/;
const fakeFs = {
  ...fs,
  existsSync: (path) =>
    TRACKER_CANDIDATE_PATTERN.test(String(path)) || fs.existsSync(path),
};

// One pipeline under test with all of its collaborators.
const createPipelineEnv = ({
  production = false,
  leakyTimers = false,
  realTimers = false,
  spawnImpl = null,
} = {}) => {
  const timers = realTimers ? null : new FakeTimers({ leaky: leakyTimers });
  const net = createFakeNet();
  const env = {
    timers,
    net,
    children: [],
    spawnCalls: [],
    spawnThrows: 0,
    publishCalls: [],
    publishResults: [],
    bridgeStarts: [],
    bridgeStops: 0,
  };
  const childProcessModule = {
    spawn: (file, args, options) => {
      env.spawnCalls.push({ file, args, options });

      if (env.spawnThrows > 0) {
        env.spawnThrows -= 1;
        throw Object.assign(new Error("Synthetic synchronous spawn failure"), {
          code: "EPERM",
        });
      }

      const child = spawnImpl
        ? spawnImpl(file, args, options)
        : new FakeChild();
      env.children.push(child);
      return child;
    },
  };
  let pipeline;

  if (production) {
    pipeline = instantiate(bundles.pipelineProduction, {
      overrides: {
        "node:child_process": childProcessModule,
        "node:fs": fakeFs,
        "node:net": net.module,
      },
      timers,
    });
  } else {
    const bridge = instantiate(bundles.bridge, {
      overrides: { "node:net": net.module },
      timers,
    }).exports;
    env.bridgeApi = bridge;
    const spy = {
      startMotionBridgeServer: (onError) => {
        env.bridgeStarts.push(onError);
        return bridge.startMotionBridgeServer(onError);
      },
      stopMotionBridgeServer: () => {
        env.bridgeStops += 1;
        return bridge.stopMotionBridgeServer();
      },
      publishMotionFrameLine: (text) => {
        env.publishCalls.push(text);
        const accepted = bridge.publishMotionFrameLine(text);
        env.publishResults.push(accepted);
        return accepted;
      },
    };
    pipeline = instantiate(bundles.pipelineSplit, {
      overrides: {
        "node:child_process": childProcessModule,
        "node:fs": fakeFs,
      },
      bridge: spy,
      timers,
    });
  }

  env.requests = pipeline.requests;
  env.manager = new pipeline.exports.NativePipelineManager();
  env.child = () => env.children.at(-1);
  env.server = () => net.servers.at(-1);
  env.status = () => env.manager.getStatus();
  env.start = (options) => env.manager.start(options);
  env.stop = () => env.manager.stop();
  env.reader = () => env.manager.trackerStdoutReader;
  return env;
};

// Everything a stale callback could disturb, captured by identity.
const ownershipOf = (env) => {
  const manager = env.manager;
  return {
    tracker: manager.trackerProcess,
    stdoutReader: manager.trackerStdoutReader,
    stderrReader: manager.trackerStderrReader,
    timer: manager.noFrameStartupTimer,
    run: manager.currentRunGeneration,
    bridgeSession: manager.bridgeSessionGeneration,
    pendingStop: manager.pendingStop,
    unresolved: [...manager.unresolvedTrackerProcesses].length,
    status: JSON.stringify(manager.getStatus()),
    pendingTimers: env.timers
      ? [...env.timers.pending.keys()].join(",")
      : "real",
    bridgeStarts: env.bridgeStarts.length,
    bridgeStops: env.bridgeStops,
    serverCloses: env.net.servers.map((server) => server.closeCalls).join(","),
    publishCalls: env.publishCalls.length,
    spawnCalls: env.spawnCalls.length,
    carry: manager.trackerStdoutReader?.framer.carryLength ?? null,
    framerCounters: JSON.stringify(
      manager.trackerStdoutReader?.framer.counters ?? null,
    ),
  };
};

const assertOwnershipUnchanged = (before, after, label) => {
  for (const key of Object.keys(before)) {
    assert(
      before[key] === after[key],
      `${label}: ${key} changed (${String(before[key]).slice(0, 120)} -> ${String(after[key]).slice(0, 120)})`,
    );
  }
};

const assertRunRetired = (env, child, label) => {
  const manager = env.manager;
  assertEqual(manager.trackerStdoutReader, null, `${label}: stdout reader`);
  assertEqual(manager.trackerStderrReader, null, `${label}: stderr reader`);
  assertEqual(manager.noFrameStartupTimer, null, `${label}: startup timer`);
  assertEqual(manager.currentRunGeneration, null, `${label}: run`);

  if (child) {
    assertEqual(
      child.stdout.listenerCount("data"),
      0,
      `${label}: stdout data listener detached`,
    );
    assertEqual(
      child.stdout.listenerCount("end"),
      0,
      `${label}: stdout end listener detached`,
    );
  }
};

// ---- build ---------------------------------------------------------------------

let buildReady = false;

await runTest(
  "build",
  "E",
  "electron-vite main-process builds (framer, bridge, split pipeline, production pipeline), emitted outside the repository",
  async () => {
    const started = Date.now();
    const [framerPath, bridgePath, splitPath, productionPath] =
      buildWithElectronVite([
        { name: "framer", entry: framerSourcePath },
        { name: "bridge", entry: bridgeSourcePath },
        {
          name: "pipeline-split",
          entry: pipelineSourcePath,
          externalBridge: true,
        },
        { name: "pipeline-production", entry: pipelineSourcePath },
      ]);

    for (const path of [framerPath, bridgePath, splitPath, productionPath]) {
      assert(
        !path.startsWith(repoRoot),
        "bundle must be outside the repository",
      );
    }

    bundles.framer = loadBundle(framerPath);
    bundles.bridge = loadBundle(bridgePath);
    bundles.pipelineSplit = loadBundle(splitPath);
    bundles.pipelineProduction = loadBundle(productionPath);
    buildReady = true;
    info(
      "build",
      "E",
      `electron-vite builds took ${Date.now() - started} ms (Node.js ${process.versions.node}` +
        `${process.versions.electron ? `, Electron ${process.versions.electron}` : ""})`,
    );
  },
  240000,
);

if (!buildReady) {
  removeTmpRoot();

  for (const result of results) {
    if (result.status === "fail") {
      console.error(
        `FAIL [${result.kind}] ${result.group}: ${result.name}: ${result.error}`,
      );
    }
  }

  process.exit(1);
}

await runTest(
  "build",
  "E",
  "bundles require only Node.js built-ins (and, in the split build, the external bridge); readline is not used for stdout",
  async () => {
    const builtins = new Set(
      builtinModules.flatMap((name) => [name, `node:${name}`]),
    );
    const framerRequires = staticRequires(bundles.framer.code);
    const splitRequires = staticRequires(bundles.pipelineSplit.code);
    const productionRequires = staticRequires(bundles.pipelineProduction.code);

    assertDeepEqual(framerRequires, [], "framer requires nothing at runtime");
    assert(
      splitRequires.every(
        (id) => builtins.has(id) || BRIDGE_REQUEST_PATTERN.test(id),
      ),
      `split pipeline requires: ${splitRequires.join(", ")}`,
    );
    assertEqual(
      splitRequires.filter((id) => BRIDGE_REQUEST_PATTERN.test(id)).length,
      1,
      "split pipeline keeps the bridge external",
    );
    assertDeepEqual(
      [...new Set(productionRequires)].sort(),
      [
        "node:child_process",
        "node:crypto",
        "node:fs",
        "node:net",
        "node:path",
        "node:process",
        "node:readline",
      ],
      "production pipeline requires",
    );
    assert(
      !/createInterface\(\{\s*input:\s*this\.trackerProcess\.stdout/u.test(
        bundles.pipelineProduction.code,
      ),
      "tracker stdout is not read with readline",
    );
    assert(
      /createInterface\(\{\s*input:\s*this\.trackerProcess\.stderr/u.test(
        bundles.pipelineProduction.code,
      ),
      "tracker stderr keeps its readline reader",
    );
  },
);

// ---- A. TB-1 framing (built framer module) ----------------------------------

const framerModule = () => instantiate(bundles.framer).exports;

const createCollectingFramer = () => {
  const lines = [];
  const framer = framerModule().createTrackerStdoutFramer((text) =>
    lines.push(text),
  );
  let maxCarry = 0;
  const push = (chunk) => {
    framer.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    maxCarry = Math.max(maxCarry, framer.carryLength);
  };
  return {
    framer,
    lines,
    push,
    get maxCarry() {
      return maxCarry;
    },
  };
};

const framing = (group, name, fn) =>
  runTest("framing", group, name, async () => {
    const env = createCollectingFramer();
    await fn(env);
    assert(
      env.maxCarry <= MAX_LINE_BYTES,
      `retained carry ${env.maxCarry} exceeded ${MAX_LINE_BYTES}`,
    );
  });

await runTest(
  "framing",
  "A",
  "exported bound is 2048 bytes and the carry is one owned 2048-byte allocation",
  async () => {
    const module = framerModule();
    assertEqual(module.MAX_TRACKER_STDOUT_LINE_BYTES, 2048, "exported bound");
    const framer = module.createTrackerStdoutFramer(() => {});
    assertEqual(framer.carryCapacity, MAX_LINE_BYTES, "carry capacity");
    assertEqual(framer.carryLength, 0, "initial carry");
    assertDeepEqual(
      framer.counters,
      { overflowLines: 0, invalidUtf8Lines: 0, partialLinesAtEof: 0 },
      "initial counters",
    );
  },
);

await framing("A", "byte-by-byte input", (env) => {
  const first = json(v1Frame(1));
  const second = json(v2Frame(2));
  const bytes = Buffer.from(`${first}\r\n${second}\n`);

  for (let index = 0; index < bytes.length; index += 1) {
    env.push(bytes.subarray(index, index + 1));
  }

  assertDeepEqual(env.lines, [first, second], "lines");
  assertDeepEqual(
    env.framer.counters,
    { overflowLines: 0, invalidUtf8Lines: 0, partialLinesAtEof: 0 },
    "counters",
  );
});

await framing("A", "multiple lines within one chunk", (env) => {
  const frames = [1, 2, 3, 4].map((ts) => json(v1Frame(ts)));
  env.push(`${frames.join("\n")}\n`);
  assertDeepEqual(env.lines, frames, "lines");
  assertEqual(env.framer.carryLength, 0, "no carry");
});

await framing("A", "fragmented LF and CRLF", (env) => {
  env.push("alpha");
  env.push("\r");
  env.push("\nbeta\r");
  env.push("\n");
  env.push("gamma");
  env.push("\n");
  env.push("delta\r\r\n");
  assertDeepEqual(env.lines, ["alpha", "beta", "gamma", "delta\r"], "lines");
});

await framing(
  "A",
  "split UTF-8 multibyte sequences at every byte position",
  (env) => {
    const text = "aé€\u{1F600}z";
    const bytes = Buffer.from(`${text}\n`);

    for (let split = 1; split < bytes.length; split += 1) {
      env.push(bytes.subarray(0, split));
      env.push(bytes.subarray(split));
    }

    assertEqual(env.lines.length, bytes.length - 1, "one line per split");
    assert(
      env.lines.every((decoded) => decoded === text),
      "every split decodes exactly",
    );
    assertEqual(env.framer.counters.invalidUtf8Lines, 0, "no invalid lines");
  },
);

await framing("A", "exact 2048-byte line content is delivered", (env) => {
  env.push(`${"a".repeat(2048)}\n`);
  env.push(`${"é".repeat(1024)}\n`);
  assertEqual(env.lines.length, 2, "both delivered");
  assertEqual(Buffer.byteLength(env.lines[0]), 2048, "ascii bytes");
  assertEqual(Buffer.byteLength(env.lines[1]), 2048, "multibyte bytes");
  assertEqual(env.framer.counters.overflowLines, 0, "no overflow");
});

await framing(
  "A",
  "2049-byte line overflows once and the next line is delivered",
  (env) => {
    env.push(`${"a".repeat(2049)}\n`);
    env.push("next\n");
    assertDeepEqual(env.lines, ["next"], "only the next line");
    assertEqual(env.framer.counters.overflowLines, 1, "one overflow");
  },
);

await framing(
  "A",
  "2048 bytes plus CR before LF overflows (the CR counts)",
  (env) => {
    env.push(`${"a".repeat(2048)}\r\n`);
    env.push(`${"a".repeat(1000)}`);
    env.push(`${"a".repeat(1048)}\r`);
    env.push("\nnext\n");
    assertDeepEqual(env.lines, ["next"], "only the next line");
    assertEqual(env.framer.counters.overflowLines, 2, "two overflows");
  },
);

await framing(
  "A",
  "2047-byte content plus CRLF is delivered without the CR",
  (env) => {
    env.push(`${"a".repeat(2047)}\r\n`);
    env.push(`${"b".repeat(2000)}`);
    env.push(`${"b".repeat(47)}\r`);
    env.push("\n");
    assertEqual(env.lines.length, 2, "both delivered");
    assertEqual(env.lines[0], "a".repeat(2047), "first without CR");
    assertEqual(env.lines[1], "b".repeat(2047), "fragmented without CR");
    assertEqual(env.framer.counters.overflowLines, 0, "no overflow");
  },
);

await framing(
  "A",
  "one MiB of unterminated input keeps the carry bounded and resynchronizes",
  (env) => {
    const megabyte = Buffer.alloc(1024 * 1024, 0x78);

    for (const chunk of chunkBuffer(megabyte, [1, 7, 4096, 65536, 2049, 333])) {
      env.push(chunk);
      assert(env.framer.carryLength <= MAX_LINE_BYTES, "carry bounded");
    }

    assertEqual(env.framer.discarding, true, "discarding until LF");
    assertEqual(env.framer.carryLength, 0, "carry released while discarding");
    env.push(`\n${json(v1Frame(7))}\n`);
    assertDeepEqual(env.lines, [json(v1Frame(7))], "resynchronized");
    assertEqual(env.framer.counters.overflowLines, 1, "counted exactly once");
  },
);

await framing("A", "repeated overflow and resynchronization", (env) => {
  const valid = [1, 2, 3, 4, 5].map((ts) => json(v1Frame(ts)));
  let input = "";

  for (const text of valid) {
    input += `${"y".repeat(3000)}\n${text}\n`;
  }

  for (const chunk of chunkBuffer(Buffer.from(input), [5000, 17, 2048, 1])) {
    env.push(chunk);
  }

  assertDeepEqual(env.lines, valid, "every valid line");
  assertEqual(env.framer.counters.overflowLines, 5, "five overflows");
});

await framing(
  "A",
  "a valid line immediately following an oversized line in the same chunk",
  (env) => {
    const valid = json(v1Frame(9));
    env.push(
      `${"z".repeat(5000)}\n${valid}\n${"z".repeat(2049)}\r\n${valid}\n`,
    );
    assertDeepEqual(env.lines, [valid, valid], "valid lines");
    assertEqual(env.framer.counters.overflowLines, 2, "two overflows");
  },
);

await framing(
  "A",
  "invalid and truncated UTF-8 is dropped and counted, never replaced",
  (env) => {
    const invalid = [
      [0x80],
      [0xc0, 0xaf],
      [0xed, 0xa0, 0x80],
      [0xff],
      [0x7b, 0xe2, 0x82],
      [0xf0, 0x9f, 0x98],
    ];

    for (const bytes of invalid) {
      env.push(Buffer.from([...bytes, 0x0a]));
      env.push("ok\n");
    }

    assertEqual(env.lines.length, invalid.length, "only valid lines");
    assert(
      env.lines.every((text) => text === "ok"),
      "valid lines intact",
    );
    assert(
      env.lines.every((text) => !text.includes("�")),
      "no replacement character",
    );
    assertEqual(
      env.framer.counters.invalidUtf8Lines,
      invalid.length,
      "counted",
    );
  },
);

await framing(
  "A",
  "BOM handling matches P2: not stripped; a BOM-only line is blank",
  (env) => {
    const valid = json(v1Frame(3));
    env.push("﻿\n");
    env.push(`﻿${valid}\n`);
    env.push(`${valid}﻿\n`);
    assertDeepEqual(
      env.lines,
      [`﻿${valid}`, `${valid}﻿`],
      "BOM kept in delivered text",
    );
    assertEqual(env.framer.counters.invalidUtf8Lines, 0, "not invalid");
  },
);

await framing("A", "empty and whitespace-only lines are ignored", (env) => {
  env.push("\n   \n\t\r\n\r\n \n");
  env.push("next\n");
  assertDeepEqual(env.lines, ["next"], "only the nonblank line");
});

await framing(
  "A",
  "EOF with incomplete content is counted and never delivered",
  (env) => {
    env.push(json(v1Frame(1)).slice(0, 40));
    env.framer.end();
    assertDeepEqual(env.lines, [], "nothing delivered");
    assertEqual(env.framer.counters.partialLinesAtEof, 1, "partial counted");
    assertEqual(env.framer.carryLength, 0, "carry released");
  },
);

await framing(
  "A",
  "a complete final line before EOF is delivered and not counted as partial",
  (env) => {
    env.push(`${json(v1Frame(1))}\n`);
    env.framer.end();
    assertEqual(env.lines.length, 1, "delivered");
    assertEqual(env.framer.counters.partialLinesAtEof, 0, "not partial");
  },
);

await framing(
  "A",
  "EOF while discarding an oversized line counts only the overflow (P2)",
  (env) => {
    env.push("q".repeat(5000));
    env.framer.end();
    assertDeepEqual(env.lines, [], "nothing delivered");
    assertDeepEqual(
      env.framer.counters,
      { overflowLines: 1, invalidUtf8Lines: 0, partialLinesAtEof: 0 },
      "one overflow, no partial",
    );
    assertEqual(env.framer.discarding, false, "discard state reset");
  },
);

await framing(
  "A",
  "repeated EOF, input after EOF, and reset are idempotent",
  (env) => {
    env.push("partial");
    env.framer.end();
    env.framer.end();
    env.framer.end();
    assertEqual(env.framer.counters.partialLinesAtEof, 1, "counted once");
    env.push(`${json(v1Frame(1))}\n`);
    assertDeepEqual(env.lines, [], "input after EOF ignored");
    assertEqual(env.framer.ended, true, "ended");
    env.framer.reset();
    env.framer.reset();
    assertEqual(env.framer.ended, false, "reset re-arms");
    assertDeepEqual(
      env.framer.counters,
      { overflowLines: 0, invalidUtf8Lines: 0, partialLinesAtEof: 0 },
      "counters reset",
    );
    env.push("q".repeat(3000));
    env.framer.reset();
    assertEqual(env.framer.discarding, false, "discarding reset");
    env.push("fresh\n");
    assertDeepEqual(env.lines, ["fresh"], "fresh framing after reset");
  },
);

await runTest(
  "framing",
  "A",
  "retained carry never exceeds 2048 bytes and no input chunk is retained",
  async () => {
    const env = createCollectingFramer();
    const random = mulberry32(0x5eed);

    for (let step = 0; step < 4000; step += 1) {
      const size = Math.floor(random() * 3000);
      const chunk = Buffer.alloc(size, 0x61);

      if (size > 0 && random() < 0.2) {
        chunk[Math.floor(random() * size)] = 0x0a;
      }

      env.push(chunk);
    }

    assert(env.maxCarry <= MAX_LINE_BYTES, `max carry ${env.maxCarry}`);
    assert(env.maxCarry > MAX_LINE_BYTES - 100, "carry bound was exercised");
    assertEqual(env.framer.carryCapacity, MAX_LINE_BYTES, "fixed capacity");

    let collectGarbage = null;

    try {
      v8.setFlagsFromString("--expose-gc");
      collectGarbage = vm.runInNewContext("gc");
    } catch {
      collectGarbage = null;
    }

    if (typeof collectGarbage !== "function") {
      notRun(
        "framing",
        "A",
        "input chunk retention (GC observation)",
        "gc() unavailable in this runtime",
      );
      return;
    }

    const references = [];
    const framer = createCollectingFramer();
    (() => {
      for (let index = 0; index < 8; index += 1) {
        const chunk = Buffer.alloc(1024 * 1024, 0x62);

        if (index % 3 === 1) {
          chunk[1024 * 1024 - 10] = 0x0a;
        }

        references.push(new WeakRef(chunk.buffer));
        framer.push(chunk);
      }
    })();

    for (let attempt = 0; attempt < 5; attempt += 1) {
      await settle();
      collectGarbage();
    }

    const retained = references.filter((reference) => reference.deref()).length;
    assertEqual(retained, 0, "input chunk buffers still reachable");
    assert(framer.framer.carryLength <= MAX_LINE_BYTES, "carry bounded");
  },
);

await runTest(
  "framing",
  "A",
  "differential: identical lines and drop counts to the P2 framer over 300 seeded random streams",
  async () => {
    const random = mulberry32(0x1f2e3d);
    const pick = (items) => items[Math.floor(random() * items.length)];
    const lengths = [0, 1, 2046, 2047, 2048, 2049, 4096, 70000];
    const terminators = ["\n", "\r\n", "\r\r\n", "\n\n", ""];
    const generators = [
      () => Buffer.from(json(v1Frame(Math.floor(random() * 1e6)))),
      () => Buffer.alloc(pick(lengths), 0x61),
      () => Buffer.from("é€\u{1F600}".repeat(Math.floor(random() * 300))),
      () => Buffer.from([0xff]),
      () => Buffer.from([0xe2, 0x82]),
      () => Buffer.from("﻿"),
      () => Buffer.from("  \t "),
      () => Buffer.from([0xf0, 0x9f, 0x98, 0x80, 0x0d]),
    ];

    for (let round = 0; round < 300; round += 1) {
      const parts = [];
      const pieceCount = 1 + Math.floor(random() * 12);

      for (let piece = 0; piece < pieceCount; piece += 1) {
        parts.push(pick(generators)());
        parts.push(Buffer.from(pick(terminators)));
      }

      const input = Buffer.concat(parts);
      const sizes = Array.from({ length: 6 }, () =>
        pick([1, 2, 3, 7, 64, 1000, 2048, 2049, 4096, 65536]),
      );
      const chunks = chunkBuffer(input, sizes);

      const candidate = createCollectingFramer();
      const referenceLines = [];
      const referenceCounters = { overflow: 0, partial: 0, invalid: 0 };
      const decoder = new TextDecoder("utf-8", {
        fatal: true,
        ignoreBOM: true,
      });
      const reference = createP2LineFramer({
        onLine: (bytes) => {
          let text;

          try {
            text = decoder.decode(bytes);
          } catch {
            referenceCounters.invalid += 1;
            return;
          }

          if (text.trim() !== "") {
            referenceLines.push(text);
          }
        },
        onDrop: (reason) => {
          referenceCounters[reason === "overflow" ? "overflow" : "partial"] +=
            1;
        },
      });

      for (const chunk of chunks) {
        candidate.push(chunk);
        reference.push(chunk);
      }

      candidate.framer.end();
      reference.end();
      assertDeepEqual(candidate.lines, referenceLines, `round ${round} lines`);
      assertDeepEqual(
        candidate.framer.counters,
        {
          overflowLines: referenceCounters.overflow,
          invalidUtf8Lines: referenceCounters.invalid,
          partialLinesAtEof: referenceCounters.partial,
        },
        `round ${round} counters`,
      );
      assert(candidate.maxCarry <= MAX_LINE_BYTES, `round ${round} carry`);
    }
  },
);

await runTest(
  "framing",
  "A",
  "reader: close() inside a line callback stops the rest of the chunk, detaches, resets, and keeps draining",
  async () => {
    const stream = new FakeStream();
    const delivered = [];
    let reader = null;
    reader = framerModule().createTrackerStdoutReader(stream, (text) => {
      delivered.push(text);
      reader.close();
    });
    assertEqual(stream.listenerCount("data"), 1, "data listener");
    assertEqual(stream.listenerCount("end"), 1, "end listener");
    assertEqual(stream.listenerCount("error"), 1, "error listener");
    stream.write("one\ntwo\nthree\npartial");
    assertDeepEqual(delivered, ["one"], "only the first line");
    assertEqual(reader.closed, true, "closed");
    assertEqual(stream.listenerCount("data"), 0, "data listener removed");
    assertEqual(stream.listenerCount("end"), 0, "end listener removed");
    assertEqual(stream.listenerCount("error"), 1, "error absorber kept");
    assertEqual(reader.framer.carryLength, 0, "carry reset");
    assert(stream.resumeCalls >= 1, "stream left flowing");
    assertEqual(stream.pauseCalls, 0, "never paused");
    reader.close();
    stream.write("four\n");
    stream.end();
    stream.emit("error", new Error("late stream error"));
    assertDeepEqual(delivered, ["one"], "nothing after close");
  },
);

await runTest(
  "framing",
  "A",
  "reader: stream EOF drops an incomplete line; the stream is never paused",
  async () => {
    const stream = new FakeStream();
    const delivered = [];
    const reader = framerModule().createTrackerStdoutReader(stream, (text) =>
      delivered.push(text),
    );
    stream.write(`${json(v1Frame(1))}\n${json(v1Frame(2)).slice(0, 30)}`);
    stream.end();
    stream.end();
    assertEqual(delivered.length, 1, "complete line only");
    assertEqual(reader.framer.counters.partialLinesAtEof, 1, "partial counted");
    assertEqual(stream.pauseCalls, 0, "never paused");
  },
);

// ---- B. TB-1/TB-2 publication and producer isolation (split pipeline) --------

const pipelineTest = (kind, group, name, fn, options = {}) =>
  runTest(kind, group, name, async () => {
    const env = createPipelineEnv(options);
    await fn(env);
  });

const publication = (group, name, fn, options) =>
  pipelineTest("publication", group, name, fn, options);

await publication(
  "B",
  "exactly one publication attempt per eligible complete line, in order",
  async (env) => {
    env.start();
    const child = env.child();
    const nonMotion = JSON.stringify({ timestampMs: 5 });
    const input = Buffer.concat([
      Buffer.from(line(v1Frame(1))),
      Buffer.from("not json\r\n"),
      Buffer.from(`${"x".repeat(3000)}\n`),
      Buffer.from("   \n\r\n"),
      Buffer.from([0xff, 0x7b, 0x0a]),
      Buffer.from(`${json(v1Frame(2))}\r\n`),
      Buffer.from(`${nonMotion}\n`),
      Buffer.from(line(v1Frame(3))),
      Buffer.from(json(v1Frame(4)).slice(0, 25)),
    ]);

    for (const chunk of chunkBuffer(input, [7, 1, 300, 2049])) {
      child.stdout.write(chunk);
    }

    child.stdout.end();
    assertDeepEqual(
      env.publishCalls,
      [
        json(v1Frame(1)),
        "not json",
        json(v1Frame(2)),
        nonMotion,
        json(v1Frame(3)),
      ],
      "publication attempts",
    );
    assertDeepEqual(
      env.publishResults,
      [true, false, true, false, true],
      "bridge results",
    );
    assertDeepEqual(
      env.reader().framer.counters,
      { overflowLines: 1, invalidUtf8Lines: 1, partialLinesAtEof: 1 },
      "drops counted",
    );
  },
);

await publication(
  "B",
  "publication is synchronous: no queue, deferral, or timer on the stdout path",
  async (env) => {
    env.start();
    const child = env.child();
    const timersBefore = env.timers.count;

    for (let ts = 1; ts <= 50; ts += 1) {
      child.stdout.write(line(v1Frame(ts)));
      assertEqual(env.publishCalls.length, ts, "published within the write");
    }

    assertEqual(
      env.timers.count,
      timersBefore - 1,
      "only the startup timer cleared",
    );
    assertEqual(env.manager.noFrameStartupTimer, null, "startup timer cleared");
  },
);

await publication(
  "B",
  "invalid, oversized, blank, partial, and stale-generation input is never published",
  async (env) => {
    env.start();
    const first = env.child();
    first.stdout.write(Buffer.from([0xc3, 0x0a]));
    first.stdout.write(`${"o".repeat(2049)}\n \t \n`);
    const staleData = first.stdout.listeners("data")[0];
    const staleEnd = first.stdout.listeners("end")[0];
    first.stdout.write(json(v1Frame(9)).slice(0, 50));
    assertEqual(env.publishCalls.length, 0, "nothing published yet");
    first.exit(1);
    assertRunRetired(env, first, "after exit");
    env.start();
    const second = env.child();
    first.stdout.write(`${"\n"}${line(v1Frame(100))}`);
    first.stdout.end();
    staleData(Buffer.from(line(v1Frame(101))));
    staleEnd();
    assertEqual(env.publishCalls.length, 0, "stale generation never published");
    second.stdout.write(line(v1Frame(1)));
    assertDeepEqual(env.publishCalls, [json(v1Frame(1))], "current generation");
    assertDeepEqual(env.publishResults, [true], "accepted in a new domain");
  },
);

await publication(
  "B",
  "a rejected MotionFrame never clears the no-frame startup warning",
  async (env) => {
    env.start();
    const child = env.child();
    child.stdout.write(line(v1Frame(1, "dummy")));
    assert(env.manager.noFrameStartupTimer !== null, "timer still armed");
    env.timers.advance(NO_FRAME_STARTUP_TIMEOUT_MS);
    assertEqual(env.status().startupWarning, "no_frame_timeout", "warned");
    child.stdout.write(line(v1Frame(2, "dummy")));
    child.stdout.write("{not json}\n");
    child.stdout.write(`﻿${json(v1Frame(3))}\n`);
    child.stdout.write(`${JSON.stringify({ timestampMs: 4 })}\n`);
    child.stdout.write(line({ ...v1Frame(5), schemaVersion: 3 }));
    assertEqual(
      env.publishCalls.length,
      6,
      "each rejected line attempted once",
    );
    assert(
      env.publishResults.every((accepted) => !accepted),
      "all rejected",
    );
    assertEqual(
      env.status().startupWarning,
      "no_frame_timeout",
      "still warned",
    );
    child.stdout.write(line(v1Frame(6)));
    assertEqual(
      env.status().startupWarning,
      "none",
      "cleared by a valid frame",
    );
  },
);

await publication(
  "B",
  "an accepted MotionFrame clears the warning and its timer even without clients",
  async (env) => {
    env.start();
    const child = env.child();
    assertEqual(env.net.sockets.length, 0, "no clients");
    child.stdout.write(line(v2Frame(1)));
    assertDeepEqual(env.publishResults, [true], "accepted");
    assertEqual(env.manager.noFrameStartupTimer, null, "timer cleared");
    env.timers.advance(NO_FRAME_STARTUP_TIMEOUT_MS * 2);
    assertEqual(env.status().startupWarning, "none", "never warned");

    await env.stop();
    env.start();
    env.timers.advance(NO_FRAME_STARTUP_TIMEOUT_MS);
    assertEqual(env.status().startupWarning, "no_frame_timeout", "warned");
    env.child().stdout.write(line(v1Frame(1)));
    assertEqual(env.status().startupWarning, "none", "cleared after warning");
  },
);

await publication(
  "B",
  "a slow client never pauses stdout; healthy clients receive every accepted frame",
  async (env) => {
    env.start();
    const child = env.child();
    const healthy = env.server().client();
    const slow = env.server().accept();
    slow.autoFlush = false;
    assertEqual(slow.upgrade(), "101", "slow client upgraded");
    const frames = [];

    for (let ts = 1; ts <= 60; ts += 1) {
      frames.push(longV1Frame(ts));
      child.stdout.write(line(longV1Frame(ts)));
    }

    assertEqual(env.publishCalls.length, 60, "every line attempted");
    assert(env.publishResults.every(Boolean), "every frame accepted");
    assertDeepEqual(
      healthy.frameTexts(),
      frames.map(projectionOf),
      "healthy client received every frame",
    );
    assert(slow.destroyed, "slow client disconnected");
    assert(
      slow.maxWritableLength <= MAX_CLIENT_PENDING_BYTES,
      `slow client queue ${slow.maxWritableLength} within budget`,
    );
    assertEqual(child.stdout.pauseCalls, 0, "stdout never paused");
    assertEqual(child.stdout.isPaused(), false, "stdout flowing");
    assertEqual(child.stdout.listenerCount("data"), 1, "reader attached");
    assertEqual(env.reader().closed, false, "reader open");
  },
);

// ---- C. P3b-F01/F02 ownership and lifecycle (split pipeline) -------------------

const ownership = (group, name, fn, options) =>
  pipelineTest("ownership", group, name, fn, options);

await ownership(
  "C",
  "start, stop, and restart own fresh resources",
  async (env) => {
    const started = env.start();
    assertEqual(started.nativeTrackerStatus, "running", "tracker running");
    assertEqual(started.motionBridgeStatus, "running", "bridge running");
    const first = env.child();
    const firstServer = env.server();
    assertEqual(env.manager.trackerProcess, first, "owns the first tracker");
    first.stdout.write(line(v1Frame(100)));
    const stopped = await env.stop();
    assertEqual(stopped.nativeTrackerStatus, "exited", "tracker exited");
    assertEqual(stopped.motionBridgeStatus, "exited", "bridge exited");
    assertEqual(stopped.lastMessage, STOPPED_MESSAGE, "stopped message");
    assertDeepEqual(first.signals, ["SIGTERM"], "SIGTERM only");
    assertEqual(firstServer.closeCalls, 1, "listener closed");
    assertEqual(env.bridgeStops, 1, "bridge stopped once");
    assertRunRetired(env, first, "after stop");
    assertEqual(env.manager.trackerProcess, null, "tracker released");
    assertEqual(
      env.manager.unresolvedTrackerProcesses.size,
      0,
      "none unresolved",
    );

    env.start();
    const second = env.child();
    assert(second !== first, "new tracker");
    assertEqual(env.net.servers.length, 2, "new listener");
    assertEqual(env.manager.trackerProcess, second, "owns the second tracker");
    assertEqual(second.stdout.listenerCount("data"), 1, "new reader attached");
    second.stdout.write(line(v1Frame(1)));
    assertDeepEqual(env.publishResults, [true, true], "new timestamp domain");
  },
);

await ownership(
  "C",
  "an old tracker 'error' after restart changes nothing",
  async (env) => {
    env.start();
    const first = env.child();
    first.exit(1);
    env.start();
    const second = env.child();
    second.stdout.write(line(v1Frame(1)));
    const before = ownershipOf(env);
    first.emitError("EPERM");
    first.emitError("ESRCH");
    assertOwnershipUnchanged(before, ownershipOf(env), "stale error");
    assertEqual(env.status().nativeTrackerStatus, "running", "still running");
    assertEqual(env.server().closeCalls, 0, "current listener untouched");
    assertEqual(second.signals.length, 0, "current tracker not signalled");
  },
);

await ownership(
  "C",
  "an old tracker 'exit' after restart changes nothing",
  async (env) => {
    env.start();
    const first = env.child();
    first.failSpawn("ENOENT");
    env.start();
    assertEqual(
      env.spawnCalls.length,
      2,
      "restart allowed after a resolved failure",
    );
    const before = ownershipOf(env);
    first.emit("exit", 1, null);
    first.emit("close", 1, null);
    assertOwnershipUnchanged(before, ownershipOf(env), "stale exit");
  },
);

await ownership(
  "C",
  "old stdout, stderr, and EOF callbacks after restart change nothing",
  async (env) => {
    env.start();
    const first = env.child();
    const oldStderrReader = env.manager.trackerStderrReader;
    const oldData = first.stdout.listeners("data")[0];
    const oldEnd = first.stdout.listeners("end")[0];
    first.exit(0);
    env.start();
    const second = env.child();
    second.stdout.write(json(v1Frame(1)).slice(0, 20));
    const before = ownershipOf(env);
    first.stdout.write(line(v1Frame(500)));
    first.stdout.end();
    first.stderr.write(
      "[helper-session] recovery succeeded\nstale stderr text\n",
    );
    first.stderr.end();
    oldData(Buffer.from(line(v1Frame(501))));
    oldEnd();
    oldStderrReader.emit("line", "[helper-session] recovery succeeded");
    oldStderrReader.emit("line", "stale stderr text");
    assertOwnershipUnchanged(
      before,
      ownershipOf(env),
      "stale stream callbacks",
    );
    assertDeepEqual(
      env.status().helperSessionDiagnostics,
      [],
      "no stale evidence",
    );
    assertEqual(
      first.stdout.listenerCount("data"),
      0,
      "old data listener gone",
    );
    assertEqual(first.stdout.listenerCount("end"), 0, "old end listener gone");
    assertEqual(env.reader().framer.carryLength, 20, "current carry intact");
  },
);

await ownership(
  "C",
  "an old startup timer cannot fire into a restarted pipeline",
  async (env) => {
    env.start();
    env.timers.advance(5000);
    await env.stop();
    env.timers.advance(1000);
    env.start();
    env.timers.advance(2000);
    assertEqual(
      env.status().startupWarning,
      "none",
      "old deadline passed silently",
    );
    env.timers.advance(NO_FRAME_STARTUP_TIMEOUT_MS - 2000);
    assertEqual(
      env.status().startupWarning,
      "no_frame_timeout",
      "new deadline",
    );
  },
);

await ownership(
  "C",
  "a stale startup-timer callback that still runs is ignored and keeps the current handle",
  async (env) => {
    env.start();
    const first = env.child();
    first.exit(1);
    env.timers.advance(1000);
    env.start();
    const currentTimer = env.manager.noFrameStartupTimer;
    assert(currentTimer !== null, "current timer armed");
    const before = ownershipOf(env);
    env.timers.advance(NO_FRAME_STARTUP_TIMEOUT_MS - 1000);
    const after = ownershipOf(env);
    assertEqual(env.status().startupWarning, "none", "stale timer ignored");
    assertEqual(env.manager.noFrameStartupTimer, currentTimer, "handle kept");
    assertEqual(after.status, before.status, "status unchanged");
    env.timers.advance(1000);
    assertEqual(
      env.status().startupWarning,
      "no_frame_timeout",
      "current timer fires",
    );
  },
  { leakyTimers: true },
);

await ownership(
  "C",
  "an old bridge-error callback after restart changes nothing",
  async (env) => {
    env.start();
    const first = env.child();
    const firstServer = env.server();
    const oldOnError = env.bridgeStarts[0];
    first.exit(1);
    env.start();
    env.child().stdout.write(line(v1Frame(1)));
    const before = ownershipOf(env);
    firstServer.fail("EADDRINUSE");
    oldOnError(new Error("late retired listener error"));
    assertOwnershipUnchanged(before, ownershipOf(env), "stale bridge error");
    assertEqual(env.status().motionBridgeStatus, "running", "bridge running");
  },
);

await ownership(
  "C",
  "delayed cleanup completion: stop owns the run until the tracker exits",
  async (env) => {
    env.start();
    const tracker = env.child();
    tracker.respondToSignals = false;
    const pending = env.stop();
    assertEqual(
      env.status().nativeTrackerStatus,
      "stopping",
      "tracker stopping",
    );
    assertEqual(env.status().motionBridgeStatus, "stopping", "bridge stopping");
    assertDeepEqual(tracker.signals, ["SIGTERM"], "SIGTERM requested");
    assertRunRetired(
      env,
      tracker,
      "stdout detached before the signal completes",
    );
    assertEqual(env.bridgeStops, 0, "bridge kept until the tracker is handled");
    const refused = env.start();
    assertEqual(env.spawnCalls.length, 1, "no restart while stopping");
    assertEqual(refused.nativeTrackerStatus, "stopping", "status unchanged");
    tracker.stdout.write(line(v1Frame(1)));
    tracker.stderr.write("late stderr\n");
    assertEqual(env.publishCalls.length, 0, "nothing published while stopping");
    env.timers.advance(1000);
    tracker.exit(null, "SIGTERM");
    const stopped = await pending;
    assertEqual(stopped.nativeTrackerStatus, "exited", "exited");
    assertEqual(stopped.lastMessage, STOPPED_MESSAGE, "stopped");
    assertEqual(env.bridgeStops, 1, "bridge stopped once");
    assertEqual(env.manager.trackerProcess, null, "released");
    assertEqual(env.manager.pendingStop, null, "no pending stop");
    assertEqual(env.manager.unresolvedTrackerProcesses.size, 0, "resolved");
    env.start();
    assertEqual(env.spawnCalls.length, 2, "restart allowed");
  },
);

await ownership(
  "C",
  "repeated stop requests join one cleanup owner",
  async (env) => {
    env.start();
    const tracker = env.child();
    tracker.respondToSignals = false;
    // P3b-R1: count the owning stop bodies, not only their side effects
    // (tracker termination now also joins per tracker).
    const ownStop = env.manager.stopOwnedPipeline;
    let owningStops = 0;
    env.manager.stopOwnedPipeline = function countedStop() {
      owningStops += 1;
      return ownStop.call(this);
    };
    const first = env.stop();
    const second = env.stop();
    const third = env.stop();
    assertEqual(owningStops, 1, "one owning stop for repeated requests");
    assertDeepEqual(tracker.signals, ["SIGTERM"], "one SIGTERM");
    assertEqual(
      env.timers.countWithDelay(FORCE_KILL_TIMEOUT_MS),
      1,
      "one force-kill timer",
    );
    tracker.exit(null, "SIGTERM");
    const statuses = await Promise.all([first, second, third]);
    assertDeepEqual(statuses[1], statuses[0], "same result");
    assertDeepEqual(statuses[2], statuses[0], "same result");
    assertEqual(env.bridgeStops, 1, "bridge stopped once");
    assertEqual(env.server().closeCalls, 1, "listener closed once");
    const again = await env.stop();
    assertDeepEqual(again, statuses[0], "a later stop is a no-op");
    assertEqual(env.bridgeStops, 1, "still once");
  },
);

await ownership(
  "C",
  "concurrent stops across the force-kill timeout cannot clear or stop a later run",
  async (env) => {
    env.start();
    const first = env.child();
    first.respondToSignals = false;
    const firstStop = env.stop();
    env.timers.advance(1000);
    const secondStop = env.stop();
    env.timers.advance(500);
    assertDeepEqual(first.signals, ["SIGTERM", "SIGKILL"], "one escalation");
    const [firstStatus, secondStatus] = await Promise.all([
      firstStop,
      secondStop,
    ]);
    assertDeepEqual(secondStatus, firstStatus, "joined");
    assertEqual(
      firstStatus.lastMessage,
      UNCONFIRMED_EXIT_MESSAGE,
      "unconfirmed",
    );
    const refused = env.start();
    assertEqual(env.spawnCalls.length, 1, "no restart while unresolved");
    assertEqual(refused.lastError, UNRESOLVED_START_ERROR, "refusal reported");
    env.timers.advance(5000);
    assertDeepEqual(first.signals, ["SIGTERM", "SIGKILL"], "no late signals");
    first.exit(null, "SIGKILL");
    env.start();
    const second = env.child();
    const secondServer = env.server();
    second.stdout.write(line(v1Frame(1)));
    env.timers.advance(10000);
    await settle();
    await settle();
    assertEqual(
      env.manager.trackerProcess,
      second,
      "later tracker still owned",
    );
    assertEqual(secondServer.closeCalls, 0, "later listener untouched");
    assertEqual(env.bridgeStops, 1, "no late bridge stop");
    assertEqual(
      env.status().nativeTrackerStatus,
      "running",
      "later run running",
    );
    assertEqual(
      second.stdout.listenerCount("data"),
      1,
      "later reader attached",
    );
    assertEqual(second.signals.length, 0, "later tracker not signalled");
  },
);

await ownership(
  "C",
  "stop during startup (before listening and before any tracker event)",
  async (env) => {
    env.start();
    const tracker = env.child();
    const server = env.server();
    const stopped = await env.stop();
    assertEqual(stopped.nativeTrackerStatus, "exited", "exited");
    assertEqual(server.closeCalls, 1, "listener closed");
    server.completeListen();
    assertEqual(server.closeCalls, 2, "late listening closed again (P3a)");
    assertDeepEqual(
      env.status(),
      stopped,
      "status unchanged by late listening",
    );
    assertRunRetired(env, tracker, "after stop");
    env.start();
    assertEqual(env.spawnCalls.length, 2, "restart allowed");
  },
);

await ownership(
  "C",
  "stop before an asynchronous spawn failure is delivered",
  async (env) => {
    env.start();
    const tracker = env.child();
    tracker.respondToSignals = false;
    const pending = env.stop();
    tracker.failSpawn("ENOENT");
    assertEqual(
      env.status().nativeTrackerStatus,
      "stopping",
      "stale failure ignored",
    );
    env.timers.advance(FORCE_KILL_TIMEOUT_MS);
    const stopped = await pending;
    assertEqual(stopped.nativeTrackerStatus, "exited", "exited");
    assertEqual(
      stopped.lastMessage,
      STOPPED_MESSAGE,
      "resolved failure confirmed",
    );
    assertEqual(env.manager.unresolvedTrackerProcesses.size, 0, "not retained");
    env.start();
    assertEqual(env.spawnCalls.length, 2, "restart allowed");
  },
);

await ownership(
  "C",
  "P3b-F02: a synchronous spawn throw after bridge startup retires the bridge session",
  async (env) => {
    env.start();
    const first = env.child();
    first.stdout.write(line(v1Frame(1000)));
    await env.stop();

    env.spawnThrows = 1;
    const failed = env.start();
    const failedServer = env.server();
    assertEqual(env.net.servers.length, 2, "bridge session started first");
    assertEqual(failed.nativeTrackerStatus, "error", "tracker error");
    assertEqual(failed.motionBridgeStatus, "error", "bridge error");
    assertEqual(failed.startupWarning, "none", "no warning");
    assertEqual(
      failed.lastError,
      "Synthetic synchronous spawn failure",
      "diagnostic kept",
    );
    assertEqual(failedServer.closeCalls, 1, "listener closed at once");
    assertEqual(env.bridgeStops, 2, "bridge session stopped");
    assertEqual(
      env.bridgeApi.publishMotionFrameLine(json(v1Frame(2000))),
      false,
      "no session",
    );
    assertRunRetired(env, null, "after failure");
    assertEqual(env.manager.bridgeSessionGeneration, null, "no owned session");
    assertEqual(env.manager.trackerProcess, null, "no tracker");
    await settle();
    assertEqual(env.manager.pendingStop, null, "no cleanup left");
    const afterStop = await env.stop();
    assertDeepEqual(afterStop, env.status(), "stop is a no-op");
    assertEqual(afterStop.nativeTrackerStatus, "error", "failure status kept");
    assertEqual(env.bridgeStops, 2, "cleanup idempotent");

    env.start();
    const fresh = env.child();
    assertEqual(
      env.net.servers.length,
      3,
      "fresh session gets a fresh listener",
    );
    const client = env.server().client();
    assertEqual(client.frames.length, 0, "no replay from an earlier session");
    fresh.stdout.write(line(v2Frame(1)));
    assertDeepEqual(
      env.publishResults.slice(-1),
      [true],
      "fresh version and timestamp state",
    );
    assertDeepEqual(
      client.frameTexts(),
      [projectionOf(v2Frame(1))],
      "delivered",
    );
    assertEqual(env.reader().framer.carryLength, 0, "clean framing");
    env.server().fail("EADDRINUSE");
    assertEqual(
      env.status().motionBridgeStatus,
      "error",
      "fresh session owns its errors",
    );
  },
);

await ownership(
  "C",
  "asynchronous spawn failure retires the run and permits a fresh start",
  async (env) => {
    env.start();
    const tracker = env.child();
    const server = env.server();
    tracker.failSpawn("ENOENT");
    const failed = env.status();
    assertEqual(failed.nativeTrackerStatus, "error", "tracker error");
    assertEqual(failed.motionBridgeStatus, "exited", "bridge stopped");
    assert(failed.lastError.includes("ENOENT"), "ENOENT diagnostic");
    assertEqual(server.closeCalls, 1, "listener closed");
    assertRunRetired(env, tracker, "after async failure");
    tracker.emitError("EPERM");
    tracker.stdout.write(line(v1Frame(1)));
    assertDeepEqual(env.status(), failed, "late events ignored");
    env.start();
    const fresh = env.child();
    assertEqual(env.net.servers.length, 2, "fresh listener");
    fresh.stdout.write(line(v1Frame(1)));
    assertDeepEqual(env.publishResults, [true], "fresh session");
  },
);

await ownership(
  "C",
  "bridge bind failure retires the producer session and stops the tracker",
  async (env) => {
    env.start();
    const tracker = env.child();
    const server = env.server();
    tracker.respondToSignals = false;
    server.fail("EADDRINUSE");
    const failed = env.status();
    assertEqual(failed.motionBridgeStatus, "error", "bridge error");
    assertEqual(
      failed.lastError,
      "Motion bridge server error: synthetic EADDRINUSE",
      "diagnostic",
    );
    assertEqual(server.closeCalls, 1, "listener closed");
    assertEqual(env.reader(), null, "stdout reader detached");
    assertEqual(tracker.stdout.listenerCount("data"), 0, "no stdout listener");
    assertDeepEqual(tracker.signals, ["SIGTERM"], "tracker terminated");
    tracker.stdout.write(line(v1Frame(1)));
    assertEqual(env.publishCalls.length, 0, "nothing published");
    env.start();
    assertEqual(env.spawnCalls.length, 1, "no restart while the tracker lives");
    tracker.exit(null, "SIGTERM");
    assertEqual(env.manager.trackerProcess, null, "released on exit");
    assertEqual(env.status().motionBridgeStatus, "exited", "bridge exited");
    env.timers.advance(FORCE_KILL_TIMEOUT_MS);
    env.start();
    assertEqual(env.spawnCalls.length, 2, "fresh start");
    assertEqual(env.net.servers.length, 2, "fresh listener");
    env.child().stdout.write(line(v1Frame(1)));
    assertDeepEqual(env.publishResults, [true], "fresh session accepts");
  },
);

// P3b-R1-F01: one termination sequence per tracker. The bridge failure
// starts it; stops of the same tracker join it.
const BRIDGE_BIND_ERROR = "Motion bridge server error: synthetic EADDRINUSE";

await ownership(
  "C",
  "P3b-R1-F01: repeated stops after a bridge bind failure join its termination; a delayed exit confirms it",
  async (env) => {
    env.start();
    const tracker = env.child();
    tracker.respondToSignals = false;
    env.server().fail("EADDRINUSE");
    assertDeepEqual(tracker.signals, ["SIGTERM"], "bridge failure terminates");
    assertEqual(
      env.timers.countWithDelay(FORCE_KILL_TIMEOUT_MS),
      1,
      "one force-kill timer",
    );
    assertEqual(
      tracker.listenerCount("exit"),
      2,
      "pipeline exit listener plus one termination listener",
    );
    env.timers.advance(500);
    const first = env.stop();
    const second = env.stop();
    assertDeepEqual(tracker.signals, ["SIGTERM"], "stops join; no new SIGTERM");
    assertEqual(
      env.timers.countWithDelay(FORCE_KILL_TIMEOUT_MS),
      1,
      "still one force-kill timer",
    );
    assertEqual(tracker.listenerCount("exit"), 2, "no extra exit listener");
    env.timers.advance(500);
    tracker.exit(null, "SIGTERM");
    const [firstStatus, secondStatus] = await Promise.all([first, second]);
    assertDeepEqual(secondStatus, firstStatus, "one stop result");
    assertEqual(firstStatus.nativeTrackerStatus, "exited", "tracker exited");
    assertEqual(firstStatus.lastMessage, STOPPED_MESSAGE, "exit confirmed");
    assertEqual(
      firstStatus.lastError,
      BRIDGE_BIND_ERROR,
      "bridge diagnostic kept",
    );
    assertEqual(
      env.timers.countWithDelay(FORCE_KILL_TIMEOUT_MS),
      0,
      "termination timer released",
    );
    assertEqual(tracker.listenerCount("exit"), 0, "exit listeners released");
    env.timers.advance(FORCE_KILL_TIMEOUT_MS * 4);
    assertDeepEqual(tracker.signals, ["SIGTERM"], "never escalated after exit");
    assertEqual(env.manager.unresolvedTrackerProcesses.size, 0, "resolved");

    env.start();
    assertEqual(env.spawnCalls.length, 2, "restart permitted");
    const next = env.child();
    next.stdout.write(line(v1Frame(1)));
    assertDeepEqual(env.publishResults, [true], "fresh session accepts");
    await env.stop();
    assertDeepEqual(
      next.signals,
      ["SIGTERM"],
      "the next tracker's own sequence",
    );
    assertDeepEqual(tracker.signals, ["SIGTERM"], "old tracker untouched");
  },
);

await ownership(
  "C",
  "P3b-R1-F01: stops across the force-kill timeout after a bridge failure escalate once; a late exit releases ownership",
  async (env) => {
    env.start();
    const tracker = env.child();
    tracker.respondToSignals = false;
    env.server().fail("EADDRINUSE");
    env.timers.advance(1000);
    const first = env.stop();
    env.timers.advance(499);
    const second = env.stop();
    assertDeepEqual(tracker.signals, ["SIGTERM"], "joined before the timeout");
    env.timers.advance(1);
    assertDeepEqual(tracker.signals, ["SIGTERM", "SIGKILL"], "one escalation");
    assertEqual(
      env.timers.countWithDelay(FORCE_KILL_TIMEOUT_MS),
      0,
      "no second force-kill timer",
    );
    const [firstStatus, secondStatus] = await Promise.all([first, second]);
    assertDeepEqual(secondStatus, firstStatus, "one stop result");
    assertEqual(
      firstStatus.lastMessage,
      UNCONFIRMED_EXIT_MESSAGE,
      "unconfirmed",
    );
    assertEqual(
      firstStatus.lastError,
      BRIDGE_BIND_ERROR,
      "bridge diagnostic kept",
    );
    assert(
      env.manager.unresolvedTrackerProcesses.has(tracker),
      "unresolved tracker stays owned",
    );
    assertEqual(
      tracker.listenerCount("exit"),
      1,
      "only the pipeline exit listener remains",
    );
    const again = await env.stop();
    assertDeepEqual(again, firstStatus, "a later stop is a no-op");
    const refused = env.start();
    assertEqual(env.spawnCalls.length, 1, "restart refused while unresolved");
    assertEqual(refused.lastError, UNRESOLVED_START_ERROR, "refusal reported");
    env.timers.advance(FORCE_KILL_TIMEOUT_MS * 4);
    assertDeepEqual(tracker.signals, ["SIGTERM", "SIGKILL"], "no late signals");

    tracker.exit(null, "SIGKILL");
    assertEqual(tracker.listenerCount("exit"), 0, "exit listeners released");
    assertEqual(env.manager.unresolvedTrackerProcesses.size, 0, "released");
    env.start();
    assertEqual(env.spawnCalls.length, 2, "restart permitted after the exit");
    const next = env.child();
    next.stdout.write(line(v1Frame(1)));
    const before = ownershipOf(env);
    tracker.emitError("EPERM");
    tracker.emit("exit", null, "SIGKILL");
    assertOwnershipUnchanged(before, ownershipOf(env), "old tracker events");
    assertEqual(next.signals.length, 0, "current tracker not signalled");
  },
);

await ownership(
  "C",
  "P3b-R1-F01: a stop after the bridge-failure termination already escalated reuses it and signals nothing",
  async (env) => {
    env.start();
    const tracker = env.child();
    tracker.respondToSignals = false;
    env.server().fail("EADDRINUSE");
    env.timers.advance(FORCE_KILL_TIMEOUT_MS);
    assertDeepEqual(tracker.signals, ["SIGTERM", "SIGKILL"], "escalated");
    assertEqual(env.manager.trackerProcess, tracker, "still the run's tracker");
    // Time passes before the stop: every continuation of the escalated
    // sequence has run.
    await settle();
    const pending = env.stop();
    assertDeepEqual(tracker.signals, ["SIGTERM", "SIGKILL"], "no new sequence");
    assertEqual(
      env.timers.countWithDelay(FORCE_KILL_TIMEOUT_MS),
      0,
      "no new force-kill timer",
    );
    assertEqual(tracker.listenerCount("exit"), 1, "no new exit listener");
    const stopped = await pending;
    assertEqual(
      stopped.lastMessage,
      UNCONFIRMED_EXIT_MESSAGE,
      "exit not claimed",
    );
    assert(
      env.manager.unresolvedTrackerProcesses.has(tracker),
      "unresolved tracker stays owned",
    );
    tracker.exit(null, "SIGKILL");
    env.start();
    assertEqual(env.spawnCalls.length, 2, "restart permitted after the exit");
  },
);

await ownership(
  "C",
  "a synchronous bridge startup throw spawns nothing and leaves nothing owned",
  async (env) => {
    env.net.createServerThrows = 1;
    const failed = env.start();
    assertEqual(env.spawnCalls.length, 0, "no tracker spawned");
    assertEqual(failed.nativeTrackerStatus, "error", "tracker error");
    assertEqual(failed.motionBridgeStatus, "error", "bridge error");
    assertEqual(
      failed.lastError,
      "Synthetic synchronous bridge startup failure",
      "diagnostic",
    );
    assertRunRetired(env, null, "after failure");
    assertEqual(env.manager.bridgeSessionGeneration, null, "no owned session");
    await settle();
    env.start();
    assertEqual(env.spawnCalls.length, 1, "fresh start");
    env.child().stdout.write(line(v1Frame(1)));
    assertDeepEqual(env.publishResults, [true], "fresh session accepts");
  },
);

await ownership(
  "C",
  "termination timeout keeps an unresolved tracker owned and refuses restart until its exit",
  async (env) => {
    env.start();
    const tracker = env.child();
    const server = env.server();
    tracker.respondToSignals = false;
    const pending = env.stop();
    env.timers.advance(FORCE_KILL_TIMEOUT_MS);
    assertDeepEqual(tracker.signals, ["SIGTERM", "SIGKILL"], "escalated");
    const stopped = await pending;
    assertEqual(stopped.nativeTrackerStatus, "exited", "status contract kept");
    assertEqual(stopped.motionBridgeStatus, "exited", "bridge exited");
    assertEqual(
      stopped.lastMessage,
      UNCONFIRMED_EXIT_MESSAGE,
      "exit not claimed",
    );
    assertEqual(server.closeCalls, 1, "listener closed");
    assertEqual(env.manager.trackerProcess, null, "no current tracker");
    assert(
      env.manager.unresolvedTrackerProcesses.has(tracker),
      "tracker still owned",
    );
    const refused = env.start();
    assertEqual(env.spawnCalls.length, 1, "restart refused");
    assertEqual(env.net.servers.length, 1, "no new listener");
    assertEqual(refused.lastError, UNRESOLVED_START_ERROR, "refusal reported");
    assertEqual(
      refused.nativeTrackerStatus,
      "exited",
      "status otherwise unchanged",
    );
    const again = await env.stop();
    assertDeepEqual(again, refused, "stop is a no-op");
    assertDeepEqual(
      tracker.signals,
      ["SIGTERM", "SIGKILL"],
      "no extra signals",
    );
    tracker.exit(null, "SIGKILL");
    assertEqual(
      env.manager.unresolvedTrackerProcesses.size,
      0,
      "released on exit",
    );
    env.start();
    assertEqual(env.spawnCalls.length, 2, "restart allowed after exit");
  },
);

await ownership(
  "C",
  "late events of an unresolved tracker, before and after its exit, change nothing",
  async (env) => {
    env.start();
    const tracker = env.child();
    tracker.respondToSignals = false;
    const pending = env.stop();
    env.timers.advance(FORCE_KILL_TIMEOUT_MS);
    await pending;
    const before = ownershipOf(env);
    tracker.stdout.write(line(v1Frame(1)));
    tracker.stderr.write("[helper-session] recovery succeeded\n");
    tracker.emitError("EPERM");
    assertOwnershipUnchanged(before, ownershipOf(env), "before exit");
    tracker.exit(null, "SIGKILL");
    tracker.emitError("EPERM");
    tracker.stdout.write(line(v1Frame(2)));
    assertEqual(env.publishCalls.length, 0, "nothing published");
    assertEqual(
      env.status().lastMessage,
      UNCONFIRMED_EXIT_MESSAGE,
      "status untouched",
    );
    assertDeepEqual(
      env.status().helperSessionDiagnostics,
      [],
      "no diagnostics",
    );
  },
);

await ownership(
  "C",
  "quit cleanup kills, retires, and absorbs late events",
  async (env) => {
    env.start();
    const tracker = env.child();
    const server = env.server();
    const client = server.client();
    tracker.respondToSignals = false;
    tracker.stdout.write(line(v1Frame(1)));
    env.manager.cleanupOnQuit();
    assertDeepEqual(tracker.signals, ["SIGKILL"], "killed");
    assertEqual(server.closeCalls, 1, "listener closed");
    assert(client.destroyed, "client destroyed");
    assertRunRetired(env, tracker, "after quit");
    assertEqual(env.manager.trackerProcess, null, "no current tracker");
    assert(
      env.manager.unresolvedTrackerProcesses.has(tracker),
      "owned until exit",
    );
    const before = ownershipOf(env);
    tracker.stdout.write(line(v1Frame(2)));
    tracker.stderr.write("late\n");
    tracker.exit(null, "SIGKILL");
    tracker.emitError("EPERM");
    env.timers.advance(NO_FRAME_STARTUP_TIMEOUT_MS * 2);
    const after = ownershipOf(env);
    assertEqual(after.status, before.status, "status unchanged");
    assertEqual(after.publishCalls, before.publishCalls, "nothing published");
    assertEqual(env.manager.unresolvedTrackerProcesses.size, 0, "released");
    env.manager.cleanupOnQuit();
    assertEqual(env.bridgeStops, 1, "quit cleanup idempotent");
  },
);

await ownership(
  "C",
  "quit during a pending stop does not create a competing cleanup",
  async (env) => {
    env.start();
    const tracker = env.child();
    tracker.respondToSignals = false;
    const pending = env.stop();
    env.manager.cleanupOnQuit();
    assertDeepEqual(tracker.signals, ["SIGTERM", "SIGKILL"], "killed on quit");
    assertEqual(env.bridgeStops, 1, "bridge stopped by quit");
    tracker.exit(null, "SIGKILL");
    await pending;
    assertEqual(env.bridgeStops, 1, "the stop does not stop it again");
    assertEqual(env.manager.trackerProcess, null, "released");
    assertEqual(env.manager.unresolvedTrackerProcesses.size, 0, "resolved");
  },
);

await ownership(
  "C",
  "a current-tracker 'error' with a live process never abandons it",
  async (env) => {
    env.start();
    const tracker = env.child();
    tracker.emitError("EPERM");
    const failed = env.status();
    assertEqual(failed.nativeTrackerStatus, "error", "tracker error");
    assertEqual(failed.motionBridgeStatus, "exited", "bridge stopped");
    assertEqual(env.server().closeCalls, 1, "listener closed");
    assertRunRetired(env, tracker, "after error");
    assertEqual(env.manager.trackerProcess, tracker, "still owned");
    tracker.emitError("EPERM");
    const refused = env.start();
    assertEqual(env.spawnCalls.length, 1, "no second tracker");
    assertEqual(refused.lastError, UNRESOLVED_START_ERROR, "refusal reported");
    const stopped = await env.stop();
    assertDeepEqual(tracker.signals, ["SIGTERM"], "terminated by stop");
    assertEqual(stopped.lastMessage, STOPPED_MESSAGE, "exit confirmed");
    env.start();
    assertEqual(env.spawnCalls.length, 2, "restart after confirmed exit");
    assertEqual(env.manager.trackerProcess, env.child(), "new tracker owned");
  },
);

await ownership(
  "C",
  "tracker 'error' listeners stay attached for every tracker",
  async (env) => {
    env.start();
    const first = env.child();
    first.emitError("EPERM");
    first.emitError("EPERM");
    await env.stop();
    env.start();
    const second = env.child();
    first.emitError("EPERM");
    second.emitError("EPERM");
    second.emitError("EPERM");
    assert(first.listenerCount("error") >= 1, "first keeps a listener");
    assert(second.listenerCount("error") >= 1, "second keeps a listener");
    assert(second.stdout.listenerCount("error") >= 1, "stdout error absorbed");
  },
);

await ownership(
  "C",
  "unexpected exit retires the run; the helper diagnostics of the run are kept",
  async (env) => {
    env.start();
    const tracker = env.child();
    tracker.stderr.write(
      "[helper-session] session failed (category=child-exit)\n",
    );
    tracker.exit(3);
    const status = env.status();
    assertEqual(status.nativeTrackerStatus, "error", "tracker error");
    assertEqual(status.motionBridgeStatus, "exited", "bridge exited");
    assertDeepEqual(
      status.helperSessionDiagnostics,
      ["[helper-session] session failed (category=child-exit)"],
      "diagnostics kept",
    );
    assertRunRetired(env, tracker, "after exit");
    assertEqual(env.server().closeCalls, 1, "listener closed");
    env.start();
    assertDeepEqual(
      env.status().helperSessionDiagnostics,
      [],
      "reset on start",
    );
  },
);

// ---- D. production-configuration build (bridge and parser inlined) -----------

const production = (group, name, fn) =>
  pipelineTest("production-build", group, name, fn, { production: true });

await production(
  "D",
  "end to end: fragmented, oversized, invalid, BOM, and dummy input; clients get only canonical projections",
  async (env) => {
    env.start();
    const child = env.child();
    assertEqual(env.net.servers.length, 1, "listener created");
    assertDeepEqual(
      env.server().listenCalls[0],
      [45731, "127.0.0.1"],
      "fixed loopback endpoint",
    );
    const client = env.server().client();
    const valid1 = { ...v1Frame(1), extra: "lvkPrivateMarker" };
    const input = Buffer.concat([
      Buffer.from(`${json(valid1)}\r\n`),
      Buffer.from(`${"x".repeat(4096)}\n`),
      Buffer.from([0xed, 0xa0, 0x80, 0x0a]),
      Buffer.from(`﻿${json(v1Frame(2))}\n`),
      Buffer.from(line(v1Frame(3, "dummy"))),
      Buffer.from(line(v1Frame(4))),
      Buffer.from(json(v1Frame(5))),
    ]);

    for (const chunk of chunkBuffer(input, [3, 1, 2048, 5])) {
      child.stdout.write(chunk);
    }

    child.stdout.end();
    assertDeepEqual(
      client.frameTexts(),
      [projectionOf(v1Frame(1)), projectionOf(v1Frame(4))],
      "only accepted canonical projections",
    );
    assert(
      client.frameTexts().every((text) => !text.includes("lvkPrivateMarker")),
      "unknown properties projected away",
    );
    assertEqual(
      env.status().startupWarning,
      "none",
      "accepted frame cleared warning",
    );
  },
);

await production(
  "D",
  "end to end: stale stdout after restart never reaches the new session's clients",
  async (env) => {
    env.start();
    const first = env.child();
    first.exit(1);
    env.start();
    const second = env.child();
    const client = env.server().client();
    first.stdout.write(line(v1Frame(999)));
    assertEqual(client.frames.length, 0, "stale line not delivered");
    second.stdout.write(line(v1Frame(1)));
    assertDeepEqual(
      client.frameTexts(),
      [projectionOf(v1Frame(1))],
      "current line",
    );
  },
);

await production(
  "D",
  "end to end: P3b-F02 cleanup closes the listener and the next start serves clients",
  async (env) => {
    env.spawnThrows = 1;
    env.start();
    assertEqual(env.server().closeCalls, 1, "listener closed");
    env.start();
    assertEqual(env.net.servers.length, 2, "fresh listener");
    const client = env.server().client();
    env.child().stdout.write(line(v2Frame(1)));
    assertDeepEqual(client.frameTexts(), [projectionOf(v2Frame(1))], "served");
  },
);

// ---- E. real child processes over real pipes (split pipeline, real timers) ----

// The synthetic tracker (P3b-R1-F03). Writes are ordered and asynchronous
// (fs.write on the thread pool), so a stalled pipe never blocks the event
// loop. A per-write watchdog, a bounded EAGAIN retry with a delay (never a
// busy loop), a bounded lifetime, and the parent's input pipe closing each
// end the fixture. process.exit() can wait for a write blocked in the thread
// pool, so the fixture reports the reason on stderr and ends itself with
// SIGKILL.
const fixturePath = join(tmpRoot, "fixture-tracker.cjs");
writeFileSync(
  fixturePath,
  `"use strict";
const fs = require("node:fs");
const WRITE_TIMEOUT_MS = Number(process.env.LVK_P3B_FIXTURE_WRITE_TIMEOUT_MS) || 10000;
const LIFETIME_MS = Number(process.env.LVK_P3B_FIXTURE_LIFETIME_MS) || 60000;
const EAGAIN_RETRY_LIMIT = 100;
const EAGAIN_RETRY_DELAY_MS = 10;
const terminate = (reason) => {
  try {
    fs.writeSync(2, "lvk-p3b-fixture: " + reason + "\\n");
  } catch {}
  process.kill(process.pid, "SIGKILL");
};
setTimeout(() => terminate("fixture lifetime elapsed"), LIFETIME_MS);
process.stdin.on("end", () => terminate("parent input closed"));
process.stdin.on("error", () => terminate("parent input closed"));
process.stdin.resume();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const writeOnce = (buffer, offset, length) =>
  new Promise((resolve, reject) => {
    fs.write(1, buffer, offset, length, (error, written) =>
      error ? reject(error) : resolve(written),
    );
  });
const writeAll = async (data) => {
  const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const watchdog = setTimeout(() => terminate("fixture write timed out"), WRITE_TIMEOUT_MS);
  try {
    let offset = 0;
    let retries = 0;
    while (offset < buffer.length) {
      try {
        offset += await writeOnce(buffer, offset, Math.min(65536, buffer.length - offset));
      } catch (error) {
        if (error.code !== "EAGAIN" || retries >= EAGAIN_RETRY_LIMIT) throw error;
        retries += 1;
        await sleep(EAGAIN_RETRY_DELAY_MS);
      }
    }
  } finally {
    clearTimeout(watchdog);
  }
};
const frame = (timestampMs) =>
  JSON.stringify(${JSON.stringify(v1Frame(0))}).replace('"timestampMs":0', '"timestampMs":' + timestampMs);
const main = async () => {
  const mode = process.env.LVK_P3B_FIXTURE_MODE;
  if (mode === "framing") {
    await writeAll(frame(1) + "\\n");
    for (let index = 0; index < 16; index += 1) await writeAll(Buffer.alloc(65536, 0x78));
    await writeAll("\\n");
    await writeAll(Buffer.from([0xff, 0xfe, 0x0a]));
    await writeAll("   \\r\\n");
    const second = Buffer.from(frame(2) + "\\r\\n");
    await writeAll(second.subarray(0, 10));
    await writeAll(second.subarray(10));
    await writeAll(frame(3) + "\\n");
    await writeAll('{"partial":');
  } else if (mode === "single") {
    await writeAll(frame(Number(process.env.LVK_P3B_FIXTURE_TS)) + "\\n");
  }
};
main().catch((error) => terminate("fixture write failed (" + (error.code || "error") + ")"));
`,
);

const FIXTURE_ENV_KEYS = [
  "LVK_P3B_FIXTURE_MODE",
  "LVK_P3B_FIXTURE_TS",
  "LVK_P3B_FIXTURE_WRITE_TIMEOUT_MS",
  "LVK_P3B_FIXTURE_LIFETIME_MS",
];

const fixtureEnv = (mode, extraEnv = {}) => {
  const env = { ...process.env };

  for (const key of FIXTURE_ENV_KEYS) {
    delete env[key];
  }

  return { ...env, LVK_P3B_FIXTURE_MODE: mode, ...extraEnv };
};

const realProcessEnv = (mode, extraEnv = {}) =>
  createPipelineEnv({
    realTimers: true,
    spawnImpl: (_file, _args, options) =>
      realSpawn(process.execPath, [fixturePath], {
        ...options,
        cwd: os.tmpdir(),
        env: fixtureEnv(mode, extraEnv),
      }),
  });

// ---- E. fail-closed real-process harness (P3b-R1-F02) ------------------------
//
// Real-process tests run strictly one at a time. A test's work is awaited, or
// cancelled and then awaited, before its cleanup starts. Cleanup acts only on
// children the test registered, and must confirm that each one ended (an exit
// or a confirmed spawn failure) before the next test starts. If work does not
// stop after its timeout or an exit cannot be confirmed, the test fails and
// every later real-process test is reported as not run.

const childEnded = (child) =>
  child.exitCode !== null || child.signalCode !== null;

// Promise must never reject.
const settleWithin = (promise, ms) =>
  new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ settled: false }), ms);
    promise.then((value) => {
      clearTimeout(timer);
      resolve({ settled: true, value });
    });
  });

// SIGKILL to this owned child only, then a bounded wait for its exit.
const confirmChildEnded = async (child, timeoutMs) => {
  if (!childEnded(child)) {
    await new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        child.removeListener("exit", done);
        child.removeListener("close", done);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      child.once("exit", done);
      child.once("close", done);

      try {
        child.kill("SIGKILL");
      } catch {
        // The outcome is checked below.
      }
    });
  }

  if (!childEnded(child)) {
    return false;
  }

  // Release the parent's pipe handles of an ended child.
  for (const stream of [child.stdin, child.stdout, child.stderr]) {
    stream?.destroy?.();
  }

  return true;
};

// `owned` entries are pipeline environments ({ manager, children }) or bare
// fixture entries ({ children }). Returns the problems found.
const releaseRealOwnership = async (owned, exitTimeoutMs) => {
  const problems = [];

  for (const entry of owned) {
    if (entry.manager) {
      try {
        entry.manager.cleanupOnQuit();
      } catch (error) {
        problems.push(`quit cleanup threw (${error.message})`);
      }
    }

    for (const child of entry.children) {
      if (!(await confirmChildEnded(child, exitTimeoutMs))) {
        problems.push(
          `owned fixture exit not confirmed within ${exitTimeoutMs} ms`,
        );
      }
    }
  }

  return problems;
};

const createRealProcessHarness = ({
  record,
  testTimeoutMs = 30000,
  graceMs = 5000,
  exitTimeoutMs = 5000,
  onCleanup = null,
}) => {
  const harness = { halted: null };

  harness.run = async (group, name, fn) => {
    if (harness.halted !== null) {
      record({
        kind: "real-process",
        group,
        name,
        status: "not-run",
        error: `real-process execution halted: ${harness.halted}`,
      });
      return;
    }

    const owned = [];
    const token = { cancelled: false };
    const check = () => {
      if (token.cancelled) {
        throw new Error("cancelled after the test timeout");
      }
    };
    const ctx = {
      track: (entry) => {
        owned.push(entry);
        return entry;
      },
      createEnv: (mode, extraEnv) => ctx.track(realProcessEnv(mode, extraEnv)),
      delay: async (ms) => {
        check();
        await delay(ms);
        check();
      },
      waitUntil: async (predicate, timeoutMs, label) => {
        const deadline = Date.now() + timeoutMs;

        for (;;) {
          check();

          if (predicate()) {
            return;
          }

          if (Date.now() > deadline) {
            throw new Error(`timed out waiting for ${label}`);
          }

          await delay(5);
        }
      },
    };
    const work = Promise.resolve()
      .then(() => fn(ctx))
      .then(
        () => null,
        (error) => error,
      );
    let failure = null;
    const outcome = await settleWithin(work, testTimeoutMs);

    if (outcome.settled) {
      failure = outcome.value;
    } else {
      token.cancelled = true;
      failure = new Error(`timed out after ${testTimeoutMs}ms`);

      if (!(await settleWithin(work, graceMs)).settled) {
        harness.halted = "test work did not stop after its timeout";
      }
    }

    onCleanup?.();
    const problems = await releaseRealOwnership(owned, exitTimeoutMs);

    if (problems.length > 0) {
      harness.halted ??= "owned fixture cleanup was not confirmed";
      failure = new Error(
        [failure?.message, ...problems].filter(Boolean).join("; "),
      );
    }

    record(
      failure === null
        ? { kind: "real-process", group, name, status: "pass" }
        : {
            kind: "real-process",
            group,
            name,
            status: "fail",
            error: failure.message,
          },
    );
  };

  return harness;
};

// Harness self-tests: fake children only, so no real process is left running.
const harnessTest = (name, fn) => runTest("harness", "E", name, fn);

await harnessTest(
  "cleanup that cannot confirm an owned child's exit fails the test and halts later real-process work",
  async () => {
    const local = [];
    const harness = createRealProcessHarness({
      record: (result) => local.push(result),
      exitTimeoutMs: 30,
    });
    let child = null;
    let other = null;
    await harness.run("E", "stuck fixture", async (ctx) => {
      const env = ctx.track(createPipelineEnv());
      env.start();
      child = env.child();
      child.respondToSignals = false;
      // Started by the test but never registered with the harness.
      const unowned = createPipelineEnv();
      unowned.start();
      other = unowned.child();
    });
    assertEqual(local[0].status, "fail", "test failed");
    assert(
      local[0].error.includes("owned fixture exit not confirmed"),
      "cleanup failure reported",
    );
    assert(harness.halted !== null, "execution halted");
    assert(child.signals.includes("SIGKILL"), "owned child killed");
    assertEqual(other.signals.length, 0, "unowned child never signalled");
    let called = false;
    await harness.run("E", "later fixture", async () => {
      called = true;
    });
    assertEqual(called, false, "later work not started");
    assertEqual(local[1].status, "not-run", "later test reported as not run");
    child.exit(null, "SIGKILL");
  },
);

await harnessTest(
  "timed-out work is cancelled and awaited before cleanup; later tests still run",
  async () => {
    const local = [];
    const log = [];
    const harness = createRealProcessHarness({
      record: (result) => local.push(result),
      testTimeoutMs: 40,
      graceMs: 2000,
      exitTimeoutMs: 2000,
      onCleanup: () => log.push("cleanup"),
    });
    let child = null;
    await harness.run("E", "slow fixture", async (ctx) => {
      const env = ctx.track(createPipelineEnv());
      env.start();
      child = env.child();

      try {
        await ctx.waitUntil(() => false, 60000, "a condition that never holds");
      } finally {
        log.push("work ended");
      }
    });
    assertDeepEqual(
      log,
      ["work ended", "cleanup"],
      "work ended before cleanup",
    );
    assertEqual(local[0].status, "fail", "test failed");
    assert(local[0].error.includes("timed out after 40ms"), "timeout reported");
    assertEqual(harness.halted, null, "not halted: cleanup confirmed");
    assert(childEnded(child), "owned child ended");
    let ran = false;
    await harness.run("E", "next fixture", async () => {
      ran = true;
    });
    assert(ran, "next test ran");
    assertEqual(local[1].status, "pass", "next test passed");
  },
);

await harnessTest(
  "work that ignores cancellation halts real-process execution after its cleanup",
  async () => {
    const local = [];
    const harness = createRealProcessHarness({
      record: (result) => local.push(result),
      testTimeoutMs: 20,
      graceMs: 20,
      exitTimeoutMs: 1000,
    });
    let child = null;
    let release = null;
    const blocked = new Promise((resolve) => {
      release = resolve;
    });
    await harness.run("E", "hung fixture", async (ctx) => {
      const env = ctx.track(createPipelineEnv());
      env.start();
      child = env.child();
      await blocked;
    });
    release();
    assertEqual(local[0].status, "fail", "test failed");
    assertEqual(
      harness.halted,
      "test work did not stop after its timeout",
      "execution halted",
    );
    assert(childEnded(child), "owned child still released");
    await harness.run("E", "later fixture", async () => {});
    assertEqual(local[1].status, "not-run", "later test not run");
  },
);

await harnessTest(
  "a failing test body still releases every owned child; a confirmed spawn failure needs no signal",
  async () => {
    const local = [];
    const harness = createRealProcessHarness({
      record: (result) => local.push(result),
      exitTimeoutMs: 1000,
    });
    let running = null;
    let failed = null;
    await harness.run("E", "throwing fixture", async (ctx) => {
      const first = ctx.track(createPipelineEnv());
      first.start();
      running = first.child();
      const second = ctx.track(createPipelineEnv());
      second.start();
      failed = second.child();
      failed.failSpawn("ENOENT");
      throw new Error("synthetic test failure");
    });
    assertEqual(local[0].status, "fail", "test failed");
    assertEqual(local[0].error, "synthetic test failure", "failure reported");
    assertEqual(harness.halted, null, "not halted: cleanup confirmed");
    assert(childEnded(running), "running child ended");
    assertDeepEqual(
      failed.signals,
      [],
      "spawn failure confirmed without a signal",
    );
  },
);

const realHarness = createRealProcessHarness({
  record: (result) => results.push(result),
});
const realProcess = (group, name, fn) => realHarness.run(group, name, fn);

const spawnFixture = (ctx, mode, extraEnv = {}) => {
  const child = realSpawn(process.execPath, [fixturePath], {
    cwd: os.tmpdir(),
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    env: fixtureEnv(mode, extraEnv),
  });
  ctx.track({ children: [child] });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (text) => {
    stderr += text;
  });
  return { child, stderr: () => stderr };
};

// P3b-R1-F03: bounded fixture writes and lifetime, run as real processes.
await realProcess(
  "E",
  "fixture writes are bounded: a pipe the parent never drains ends the fixture with a reported write timeout",
  async (ctx) => {
    const started = Date.now();
    const fixture = spawnFixture(ctx, "framing", {
      LVK_P3B_FIXTURE_WRITE_TIMEOUT_MS: "300",
    });
    fixture.child.stdout.pause();
    await ctx.waitUntil(() => childEnded(fixture.child), 10000, "fixture end");
    await ctx.waitUntil(
      () => fixture.stderr().includes("fixture write timed out"),
      2000,
      "the write-timeout report",
    );
    assert(fixture.child.exitCode !== 0, "not a successful exit");
    info(
      "real-process",
      "E",
      `stalled fixture ended itself after ${Date.now() - started} ms`,
    );
  },
);

await realProcess("E", "fixture lifetime is bounded", async (ctx) => {
  const fixture = spawnFixture(ctx, "single", {
    LVK_P3B_FIXTURE_TS: "1",
    LVK_P3B_FIXTURE_LIFETIME_MS: "300",
  });
  fixture.child.stdout.resume();
  await ctx.waitUntil(() => childEnded(fixture.child), 10000, "fixture end");
  await ctx.waitUntil(
    () => fixture.stderr().includes("fixture lifetime elapsed"),
    2000,
    "the lifetime report",
  );
});

await realProcess(
  "E",
  "fixture ends when its parent's input pipe closes",
  async (ctx) => {
    const fixture = spawnFixture(ctx, "single", { LVK_P3B_FIXTURE_TS: "1" });
    let output = "";
    fixture.child.stdout.setEncoding("utf8");
    fixture.child.stdout.on("data", (text) => {
      output += text;
    });
    await ctx.waitUntil(() => output.includes("\n"), 10000, "fixture output");
    assert(!childEnded(fixture.child), "fixture alive before its input closes");
    fixture.child.stdin.end();
    await ctx.waitUntil(() => childEnded(fixture.child), 10000, "fixture end");
    await ctx.waitUntil(
      () => fixture.stderr().includes("parent input closed"),
      2000,
      "the input-closed report",
    );
  },
);

await realProcess(
  "E",
  "real pipes: a 1 MiB line, invalid UTF-8, CRLF, split writes, and a trailing incomplete line held only in the bounded carry",
  async (ctx) => {
    // The fixture stays alive after writing: on Windows, stdout EOF reaches
    // the parent only when the child exits, and exit retires the run first.
    // EOF accounting is covered by the fake-stream framing tests.
    const env = ctx.createEnv("framing");
    env.start();
    const partial = '{"partial":';
    await ctx.waitUntil(
      () =>
        env.publishCalls.length === 3 &&
        env.reader()?.framer.carryLength === partial.length,
      15000,
      "the trailing incomplete line",
    );
    assertDeepEqual(
      env.publishCalls,
      [json(v1Frame(1)), json(v1Frame(2)), json(v1Frame(3))],
      "eligible lines published once each",
    );
    assertDeepEqual(env.publishResults, [true, true, true], "accepted");
    assertDeepEqual(
      env.reader().framer.counters,
      { overflowLines: 1, invalidUtf8Lines: 1, partialLinesAtEof: 0 },
      "drops counted",
    );
    await ctx.delay(100);
    assertEqual(env.publishCalls.length, 3, "incomplete line never published");
    const tracker = env.child();
    assertEqual(tracker.stdout.isPaused(), false, "stdout flowing");
    const stopped = await env.stop();
    assertEqual(env.publishCalls.length, 3, "nothing published by stop");
    assertEqual(stopped.nativeTrackerStatus, "exited", "exited");
    assertEqual(stopped.lastMessage, STOPPED_MESSAGE, "exit confirmed");
    assert(
      tracker.exitCode !== null || tracker.signalCode !== null,
      "process ended",
    );
  },
);

await realProcess(
  "E",
  "real asynchronous spawn failure (ENOENT) retires the run",
  async (ctx) => {
    const env = ctx.track(
      createPipelineEnv({
        realTimers: true,
        spawnImpl: (_file, args, options) =>
          realSpawn(join(tmpRoot, "missing-tracker-binary"), args, {
            ...options,
            cwd: os.tmpdir(),
          }),
      }),
    );
    env.start();
    await ctx.waitUntil(
      () => env.status().nativeTrackerStatus === "error",
      10000,
      "spawn failure",
    );
    assert(env.status().lastError.includes("ENOENT"), "ENOENT diagnostic");
    assertEqual(env.status().motionBridgeStatus, "exited", "bridge stopped");
    assertEqual(env.server().closeCalls, 1, "listener closed");
    assertRunRetired(env, null, "after failure");
  },
);

await realProcess(
  "E",
  "real restart: the second tracker publishes into a fresh session; the first is gone",
  async (ctx) => {
    const env = ctx.createEnv("single", { LVK_P3B_FIXTURE_TS: "500" });
    env.start();
    const first = env.child();
    await ctx.waitUntil(
      () => env.publishCalls.length === 1,
      10000,
      "first frame",
    );
    await env.stop();
    assert(first.exitCode !== null || first.signalCode !== null, "first ended");
    env.start();
    await ctx.waitUntil(
      () => env.publishCalls.length === 2,
      10000,
      "second frame",
    );
    assertDeepEqual(env.publishResults, [true, true], "fresh timestamp domain");
    assertEqual(env.net.servers.length, 2, "fresh listener");
    await ctx.delay(100);
    assertEqual(env.publishCalls.length, 2, "nothing late");
    await env.stop();
  },
);

// ---- report ------------------------------------------------------------------

removeTmpRoot();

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

let total = 0;

for (const [kind, counts] of Object.entries(summary)) {
  total += counts.pass + counts.fail + counts["not-run"];
  console.log(
    `Electron tracker stdout P3b ${kind}: ${counts.pass} passed, ${counts.fail} failed, ${counts["not-run"]} not run.`,
  );
}

console.log(`Electron tracker stdout P3b total: ${total} checks.`);

if (results.some((result) => result.status === "fail")) {
  process.exit(1);
}

console.log(
  "Electron tracker stdout framing and pipeline ownership checks passed.",
);
