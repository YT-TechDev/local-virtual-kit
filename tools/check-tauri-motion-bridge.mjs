#!/usr/bin/env node
// Compatibility checker for the Rust MotionFrame bridge of LVK Studio
// (apps/desktop-tauri/src-tauri/src/motion_bridge, v0.17.0 Phase 5A).
//
// Runs the actual Rust implementation, as the ignored test
// `motion_bridge::tests::compatibility_fixture`, at its real endpoint
// ws://127.0.0.1:45731/motion and checks it from outside against references
// that it shares no code with:
//
//   - the Host/Origin policy vectors that both existing bridges are checked
//     with (tools/motion-ws-origin-policy-cases.mjs);
//   - the shared MotionFrame vectors and the shared public parser;
//   - the unchanged Web Preview native connection, over a real WebSocket.
//
// Synthetic frames and loopback only: no LVK Studio window, tracker, camera,
// browser, or OBS. Resource bounds and lifecycle are covered by the Rust
// tests. Needs Rust and an installed workspace; nothing else may use the port.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import net from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parsePublicMotionFrameText } from "../packages/motion-protocol/src/motion-frame-validation.js";
import {
  buildPolicyVectors,
  buildRequest,
  EXPECTED_REJECTION_RESPONSES,
  hostLine,
  POLICY_HOSTS,
  SECRET_MARKER,
} from "./motion-ws-origin-policy-cases.mjs";

const PORT = 45731;
const URL_MOTION = `ws://127.0.0.1:${PORT}/motion`;
const FIXTURE = "motion_bridge::tests::compatibility_fixture";
const MAX_PAYLOAD_BYTES = 1229;
const LIMIT_MS = 10_000;
// Below both the 8 pending handshakes and the 8 Open clients.
const PARALLEL_VECTORS = 6;

const crateUrl = new URL("../apps/desktop-tauri/src-tauri/", import.meta.url);
const vectorsUrl = new URL(
  "../apps/desktop-tauri/fixtures/motion-frames/",
  import.meta.url,
);
const previewUrl = new URL("../apps/web-preview/", import.meta.url);

// ---- the Rust bridge --------------------------------------------------------

function buildFixture() {
  const build = spawnSync(
    "cargo",
    ["test", "--locked", "--lib", "--no-run", "--message-format=json"],
    {
      cwd: fileURLToPath(crateUrl),
      encoding: "utf8",
      maxBuffer: 1 << 28,
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  assert.equal(build.status, 0, "cargo builds the test binary");
  const executable = build.stdout
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line))
    .find(
      (message) =>
        message.reason === "compiler-artifact" &&
        message.profile.test &&
        message.target.name === "lvk_studio_lib",
    )?.executable;
  assert.ok(executable, "cargo names the test binary");
  return executable;
}

class Bridge {
  constructor(executable) {
    this.answers = [];
    this.waiting = [];
    this.child = spawn(
      executable,
      ["--ignored", "--exact", "--nocapture", FIXTURE],
      { stdio: ["pipe", "pipe", "inherit"] },
    );
    this.exit = new Promise((resolve) => this.child.on("close", resolve));
    createInterface({ input: this.child.stdout }).on("line", (line) => {
      if (line.startsWith("@@")) {
        const waiting = this.waiting.shift();
        if (waiting) waiting(line.slice(2));
        else this.answers.push(line.slice(2));
      }
    });
  }

  answer() {
    const ready = this.answers.shift();
    return ready !== undefined
      ? Promise.resolve(ready)
      : within(
          "an answer of the fixture",
          new Promise((resolve) => this.waiting.push(resolve)),
        );
  }

  ask(command) {
    this.child.stdin.write(`${command}\n`);
    return this.answer();
  }

  async expect(command, expected) {
    const answer = await this.ask(command);
    assert.match(answer, expected, command.slice(0, 80));
    return answer;
  }

  start() {
    return this.expect("start", /^started \d+$/);
  }

  stop() {
    return this.expect("stop", /^stopped Released$/);
  }

  async quiet() {
    await until("no connection is left", async () =>
      /handshaking=0 rejecting=0 open=0/.test(await this.ask("status")),
    );
  }
}

// ---- helpers ----------------------------------------------------------------

function within(what, promise) {
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out: ${what}`)), LIMIT_MS);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

async function until(what, condition) {
  const deadline = Date.now() + LIMIT_MS;
  while (!(await condition())) {
    assert.ok(Date.now() < deadline, `timed out: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

/** A raw client that keeps every byte it receives. */
class RawClient {
  constructor(request) {
    this.received = Buffer.alloc(0);
    this.closed = false;
    this.socket = net.connect(PORT, "127.0.0.1", () =>
      this.socket.write(request),
    );
    this.socket.on("data", (chunk) => {
      this.received = Buffer.concat([this.received, chunk]);
    });
    this.socket.on("error", () => {});
    this.socket.on("close", () => {
      this.closed = true;
    });
  }

  /** The `101` head once it is complete. */
  async upgraded() {
    await until("a 101 response", () => this.received.includes("\r\n\r\n"));
    const end = this.received.indexOf("\r\n\r\n") + 4;
    const head = this.received.subarray(0, end).toString("latin1");
    this.received = this.received.subarray(end);
    return head;
  }

  /** The next message: exactly one final, unmasked text frame. */
  async message() {
    await until("a message", () => this.received.length >= 4);
    assert.equal(this.received[0], 0x81);
    const long = this.received[1] === 126;
    assert.ok(long || this.received[1] < 126);
    const start = long ? 4 : 2;
    const length = long ? this.received.readUInt16BE(2) : this.received[1];
    assert.ok(length <= MAX_PAYLOAD_BYTES);
    await until("the payload", () => this.received.length >= start + length);
    const text = this.received.toString("utf8", start, start + length);
    this.received = this.received.subarray(start + length);
    return text;
  }
}

const acceptValue = (key) =>
  crypto
    .createHash("sha1")
    .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest("base64");

const switchingProtocols = (key) =>
  "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n" +
  `Connection: Upgrade\r\nSec-WebSocket-Accept: ${acceptValue(key)}\r\n\r\n`;

const vectorsOf = async (name) =>
  JSON.parse(await readFile(new URL(name, vectorsUrl), "utf8")).vectors;

const lineAt = (template, timestampMs) =>
  JSON.stringify({ ...JSON.parse(template), timestampMs });

const [v1Vectors, v2Vectors] = await Promise.all([
  vectorsOf("native-v1-vectors.json"),
  vectorsOf("native-v2-vectors.json"),
]);
const V1_LINE = v1Vectors.find((vector) => vector.accept).line;
const V2_LINE = v2Vectors.find((vector) => vector.accept).line;

// ---- checks -----------------------------------------------------------------

/** Every policy vector: outcome, exact bytes, and what the client can see. */
async function checkPolicyVectors(bridge) {
  const vectors = buildPolicyVectors();
  assert.ok(vectors.length >= 400);

  const check = async ({ group, name, request, expected }, replays) => {
    const label = `${group}: ${name}`;
    const client = new RawClient(request);
    if (expected === "101") {
      const key = /^Sec-WebSocket-Key: (.*)\r$/m.exec(request.toString())[1];
      assert.equal(await client.upgraded(), switchingProtocols(key), label);
      if (replays) {
        assert.equal(JSON.parse(await client.message()).timestampMs, 5, label);
      }
      assert.equal(client.received.length, 0, label);
      client.socket.destroy();
    } else {
      await until(`${label}: closed`, () => client.closed);
      const response = EXPECTED_REJECTION_RESPONSES[expected];
      assert.ok(client.received.equals(response), label);
      assert.ok(!client.received.includes(SECRET_MARKER), label);
    }
  };

  for (const [command, line, replays] of [
    ["v1", V1_LINE, true],
    ["v2", V2_LINE, false],
  ]) {
    await bridge.start();
    await bridge.expect(`${command} ${lineAt(line, 5)}`, /^published$/);
    const remaining = [...vectors];
    const worker = async () => {
      for (let next; (next = remaining.shift()) !== undefined; ) {
        await check(next, replays);
      }
    };
    await Promise.all(Array.from({ length: PARALLEL_VECTORS }, worker));
    await bridge.quiet();
    await bridge.expect("status", /^status Listening .*published=1$/);
    await bridge.stop();
  }
  return `${vectors.length} vectors in a v1 and in a v2 session`;
}

/** What a client receives is the shared parser's projection of the line. */
async function checkCanonicalMessages(bridge) {
  let accepted = 0;
  let refused = 0;
  for (const [command, vectors] of [
    ["v1", v1Vectors],
    ["v2", v2Vectors],
  ]) {
    for (const { name, line, accept } of vectors) {
      if (/[\r\n]/.test(line)) continue;
      await bridge.start();
      const client = new RawClient(buildRequest([hostLine(POLICY_HOSTS[0])]));
      await client.upgraded();
      if (accept) {
        await bridge.expect(`${command} ${line}`, /^published$/);
        const text = await client.message();
        const received = parsePublicMotionFrameText(text);
        const reference = parsePublicMotionFrameText(line);
        assert.ok(received.ok && reference.ok, name);
        // Same keys in the same order, and the same numbers. The bridge keeps
        // the sign of a negative zero, which JSON.stringify drops.
        const canonical = JSON.stringify(reference.frame);
        assert.equal(JSON.stringify(JSON.parse(text)), canonical, name);
        assert.deepEqual(JSON.parse(canonical), accept, name);
        accepted += 1;
      } else {
        await bridge.expect(`${command} ${line}`, /^invalid /);
        refused += 1;
      }
      await bridge.stop();
      await until(`${name}: closed`, () => client.closed);
      assert.equal(client.received.length, 0, name);
    }
  }
  assert.ok(accepted > 20 && refused > 20);
  return `${accepted} accepted and ${refused} refused lines`;
}

/** Loads the Web Preview modules as they are, without a bundler. */
async function loadWebPreviewConnection() {
  const ts = createRequire(new URL("package.json", previewUrl))("typescript");
  const protocol = new URL(
    "../packages/motion-protocol/src/motion-frame-validation.js",
    import.meta.url,
  );
  const directory = await mkdtemp(join(tmpdir(), "lvk-tauri-bridge-"));
  try {
    for (const name of [
      "nativeMotionFrameAcceptance",
      "nativeMotionFrameConnection",
      "nativeMotionFrameFallback",
      "nativeMotionFrameFreshness",
      "nativeMotionFrameLifecycle",
      "upperBodyFreshness",
    ]) {
      const source = new URL(`src/motion/${name}.ts`, previewUrl);
      const { outputText } = ts.transpileModule(
        await readFile(source, "utf8"),
        {
          compilerOptions: {
            target: ts.ScriptTarget.ES2022,
            module: ts.ModuleKind.ES2022,
            verbatimModuleSyntax: true,
          },
        },
      );
      await writeFile(
        join(directory, `${name}.mjs`),
        outputText
          .replace(/from "(\.\/[^"]+)"/g, 'from "$1.mjs"')
          .replace(
            'from "@lvk/motion-protocol"',
            `from ${JSON.stringify(protocol.href)}`,
          ),
      );
    }
    return await import(
      pathToFileURL(join(directory, "nativeMotionFrameConnection.mjs")).href
    );
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
}

/**
 * The unchanged Web Preview connection over a real WebSocket, with the
 * `Origin` that a browser would send: v1 with replay, a version change across
 * a bridge restart, and v2 without replay.
 */
async function checkWebPreviewConsumer(bridge) {
  const { createNativeMotionFrameConnection } =
    await loadWebPreviewConnection();
  const consumer = (origin) => {
    const seen = { statuses: [], frames: [], connection: null };
    seen.connection = createNativeMotionFrameConnection({
      runtime: {
        createWebSocket: (url) =>
          new WebSocket(url, { headers: { origin: `http://${origin}` } }),
        now: () => performance.now(),
        setTimeout,
        clearTimeout,
      },
      callbacks: {
        setLatestFrame: (frame) => frame && seen.frames.push(frame),
        setConnectionStatus: (status) => seen.statuses.push(status),
      },
      url: URL_MOTION,
      reconnectDelayMs: 50,
      staleFrameTimeoutMs: 1800,
    });
    seen.connection.start();
    return seen;
  };
  const timestamps = ({ frames }) => frames.map((frame) => frame.timestampMs);
  const saw = (seen, ...expected) =>
    until(`frames ${expected}`, () => {
      const actual = timestamps(seen);
      assert.deepEqual(actual, expected.slice(0, actual.length));
      return actual.length === expected.length;
    });
  const connected = (seen, times = 1) =>
    until(
      "the consumer is connected",
      () =>
        seen.statuses.filter((status) =>
          status.startsWith("connected_waiting_for_frame"),
        ).length === times,
    );

  await bridge.start();
  const early = consumer("localhost:5173");
  await connected(early);
  await bridge.expect(`v1 ${lineAt(V1_LINE, 1000)}`, /^published$/);
  await bridge.expect(`v1 ${lineAt(V1_LINE, 1016)}`, /^published$/);
  await saw(early, 1000, 1016);
  assert.equal(early.statuses.at(-1), "connected");
  assert.deepEqual(
    early.frames[1],
    parsePublicMotionFrameText(lineAt(V1_LINE, 1016)).frame,
  );
  assert.equal(early.connection.readUpperBody(), null);

  // A new v1 consumer starts with the latest frame.
  const late = consumer("127.0.0.1:5173");
  await saw(late, 1016);

  // A page of another origin never gets a frame.
  const foreign = consumer("localhost:4173");
  await until("the foreign page is refused", () =>
    foreign.statuses.includes("reconnecting"),
  );
  foreign.connection.stop();
  assert.deepEqual(foreign.frames, []);

  // A new session: earlier timestamps, the other version, nothing replayed.
  await bridge.stop();
  await bridge.start();
  await Promise.all([connected(early, 2), connected(late, 2)]);
  await bridge.expect(`v2 ${lineAt(V2_LINE, 10)}`, /^published$/);
  await saw(early, 1000, 1016, 10);
  await saw(late, 1016, 10);
  assert.equal(early.frames.at(-1).schemaVersion, 2);
  assert.deepEqual(
    early.connection.readUpperBody(),
    JSON.parse(V2_LINE).upperBody,
  );

  // A new v2 consumer waits for the next live frame.
  const live = consumer("localhost:5173");
  await connected(live);
  await bridge.expect(`v2 ${lineAt(V2_LINE, 26)}`, /^published$/);
  await saw(live, 26);
  await saw(early, 1000, 1016, 10, 26);

  for (const { connection } of [early, late, live]) connection.stop();
  await bridge.quiet();
  await bridge.stop();
  return "v1 with replay, restart, and v2 live only";
}

// ---- main -------------------------------------------------------------------

const bridge = new Bridge(buildFixture());
try {
  assert.equal(await bridge.answer(), "ready");
  for (const check of [
    checkPolicyVectors,
    checkCanonicalMessages,
    checkWebPreviewConsumer,
  ]) {
    console.log(`ok ${check.name}: ${await check(bridge)}`);
  }
  bridge.child.stdin.end();
  assert.equal(await within("the end of the fixture", bridge.exit), 0);
} finally {
  bridge.child.kill();
}
console.log(
  `${basename(import.meta.url)}: passed on Node.js ${process.version}`,
);
