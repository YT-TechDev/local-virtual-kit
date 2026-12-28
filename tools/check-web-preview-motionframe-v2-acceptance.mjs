#!/usr/bin/env node
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { PUBLIC_MOTION_FRAME_MAX_BYTES } from "../packages/motion-protocol/src/motion-frame-validation.js";

const previewUrl = new URL("../apps/web-preview/", import.meta.url);
const protocolUrl = new URL(
  "../packages/motion-protocol/src/motion-frame-validation.js",
  import.meta.url,
);
const ts = createRequire(new URL("package.json", previewUrl))("typescript");

async function loadProductionModules() {
  const temp = await mkdtemp(join(tmpdir(), "lvk-p4-"));
  const modules = [
    "motion/nativeMotionDiagnostics",
    "motion/nativeMotionFrameAcceptance",
    "motion/nativeMotionFrameConnection",
    "motion/nativeMotionFrameFallback",
    "motion/nativeMotionFrameFreshness",
    "motion/nativeMotionFrameLifecycle",
    "motion/nativeMotionFrameRuntime",
    "motion/upperBodyFreshness",
    "motion/upperBodyReads",
    "hooks/useNativeMotionFrame",
  ];

  try {
    for (const name of modules) {
      const fileName = `${name}.ts`;
      const source = await readFile(
        new URL(`src/${fileName}`, previewUrl),
        "utf8",
      );
      const output = ts.transpileModule(source, {
        fileName,
        compilerOptions: {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.ES2022,
          verbatimModuleSyntax: true,
        },
      }).outputText;
      const target = join(temp, `${name}.mjs`);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(
        target,
        output
          .replace(/from "(\.{1,2}\/[^"]+)"/g, 'from "$1.mjs"')
          .replace(
            'from "@lvk/motion-protocol"',
            `from ${JSON.stringify(protocolUrl.href)}`,
          )
          .replace('from "react"', 'from "../react.mjs"'),
      );
    }

    await writeFile(
      join(temp, "react.mjs"),
      `export let useCallback, useEffect, useRef, useState;
export function installHooks(hooks) {
  ({ useCallback, useEffect, useRef, useState } = hooks);
}`,
    );
    const load = (path) => import(pathToFileURL(join(temp, path)).href);
    const results = await Promise.all([
      load("motion/nativeMotionFrameAcceptance.mjs"),
      load("motion/nativeMotionFrameConnection.mjs"),
      load("motion/upperBodyFreshness.mjs"),
      load("hooks/useNativeMotionFrame.mjs"),
      load("react.mjs"),
    ]);
    return Object.assign({}, ...results);
  } finally {
    await rm(temp, { force: true, recursive: true });
  }
}

const {
  parseFreshNativeMotionFrame: parse,
  createNativeMotionFrameConnection,
  UpperBodyFreshness,
  useNativeMotionFrame,
  installHooks,
  NATIVE_MOTION_WS_URL,
  RECONNECT_DELAY_MS,
  NATIVE_FRAME_STALE_TIMEOUT_MS,
} = await loadProductionModules();

const direction = (x, y, z = 0) => ({ x, y, z });
const observed = (observationId, ageMs = 0) => ({
  state: "observed",
  observationId,
  ageMs,
  parts: {
    shoulderLine: direction(1, 0),
    leftUpperArm: direction(0, -1),
    leftForearm: direction(0, -1),
    rightUpperArm: direction(0, -1),
    rightForearm: direction(0, -1),
  },
});
const noDetection = (observationId, ageMs = 0) => ({
  state: "no_detection",
  observationId,
  ageMs,
});
const unobserved = { state: "unobserved" };
const unavailable = { state: "unavailable" };
const failed = { state: "failed" };

const v1 = (timestampMs, source = "native") => ({
  schemaVersion: 1,
  timestampMs,
  source,
  tracking: { status: "tracking", confidence: 0.8 },
  face: {
    position: direction(0.1, 0.2, 0.3),
    rotation: { pitch: 0, yaw: 0.4, roll: 0 },
  },
  eyes: { leftOpen: 0.7, rightOpen: 0.8, gaze: { x: 0.2, y: -0.1 } },
  mouth: { open: 0.1, smile: 0.5 },
});
const v2 = (timestampMs, upperBody, source = "native") => ({
  ...v1(timestampMs, source),
  schemaVersion: 2,
  upperBody,
});
const text = JSON.stringify;
const accept = (data) => parse(data, -Infinity);

function paddedV1(bytes, symbol = "x") {
  const base = text({ ...v1(1), extra: "" });
  const remaining = bytes - Buffer.byteLength(base);
  const unit = Buffer.byteLength(symbol);
  const padding =
    symbol.repeat(Math.floor(remaining / unit)) + "x".repeat(remaining % unit);
  return base.replace('"extra":""', `"extra":"${padding}"`);
}

test("public acceptance: both versions, native source, and unchanged v1 numeric rules", () => {
  const legacy = v1(-3.5);
  legacy.tracking.confidence = 2;
  legacy.eyes.leftOpen = -2.5;
  legacy.mouth.smile = 4;
  assert.deepEqual(accept(text(legacy)), legacy);
  const versioned = v2(1, observed(7));
  assert.deepEqual(accept(text(versioned)), versioned);
  assert.equal(accept(text(v1(2, "dummy"))), null);
  assert.equal(accept(text(v2(2, observed(7), "dummy"))), null);
});

test("public acceptance: unsupported, malformed, and non-string input", () => {
  for (const input of [
    text({ ...v1(1), schemaVersion: 3 }),
    text({ ...v1(1), schemaVersion: "2" }),
    text({ ...v1(1), timestampMs: "1" }),
    "{invalid-json",
    "null",
    "[]",
    v1(1),
    Buffer.from(text(v1(1))),
    null,
    1,
  ]) {
    assert.equal(accept(input), null);
  }
});

test("N18: 2049 UTF-8 bytes rejected before JSON.parse", (t) => {
  const jsonParse = t.mock.method(JSON, "parse");
  for (const input of [paddedV1(2049), paddedV1(2049, "顔😀")]) {
    assert.equal(Buffer.byteLength(input), 2049);
    assert.equal(accept(input), null);
  }
  assert.equal(jsonParse.mock.callCount(), 0);
});

test("public acceptance: exactly 2048 bytes, including multibyte text", () => {
  const versioned = v2(1, observed(7));
  const v2Text = text(versioned);
  for (const [input, expected] of [
    [paddedV1(PUBLIC_MOTION_FRAME_MAX_BYTES), v1(1)],
    [paddedV1(PUBLIC_MOTION_FRAME_MAX_BYTES, "顔😀"), v1(1)],
    [v2Text.padEnd(PUBLIC_MOTION_FRAME_MAX_BYTES), versioned],
  ]) {
    assert.equal(Buffer.byteLength(input), 2048);
    assert.deepEqual(accept(input), expected);
  }
  const multibyte = paddedV1(2049, "顔😀");
  assert.ok(multibyte.length < 2048);
  assert.equal(accept(multibyte), null);
});

test("public acceptance: v1 projection drops unknown fields at every nesting level", () => {
  const frame = v1(1);
  for (const object of [
    frame,
    frame.tracking,
    frame.face,
    frame.face.position,
    frame.face.rotation,
    frame.eyes,
    frame.eyes.gaze,
    frame.mouth,
  ]) {
    object.extra = "unapproved";
  }
  assert.deepEqual(accept(text(frame)), v1(1));
});

test("public acceptance: invalid v2 keys and invalid state and part combinations", () => {
  const body = observed(7);
  for (const invalid of [
    { ...v2(1, body), extra: 1 },
    { ...v2(1, body), face: { ...v1(1).face, extra: 1 } },
    v2(1, { ...body, ageMs: 401 }),
    v2(1, { ...body, observationId: 0 }),
    v2(1, { ...body, extra: 1 }),
    v2(1, { ...body, parts: { ...body.parts, extra: direction(0, 1) } }),
    v2(1, { ...body, parts: { ...body.parts, leftUpperArm: direction(0, 0) } }),
    v2(1, { ...body, parts: { leftUpperArm: direction(0, 1) } }),
    v2(1, {
      ...body,
      state: "partial",
      parts: { leftForearm: direction(0, 1) },
    }),
    v2(1, { ...unavailable, ageMs: 0 }),
  ]) {
    assert.equal(accept(text(invalid)), null);
  }
});

// Inspect TypeScript-private storage in this checker to qualify retention and counts.
const metadata = ({ current }) => current && [current.id, current.deadlineMs];
const readState = (body, at) => body.read(at).state;

test("S1: decreasing same-id age leaves H=7 and D unchanged", () => {
  const body = new UpperBodyFreshness();
  body.accept(observed(7, 120), 0);
  body.accept(observed(7, 100), 10);
  assert.deepEqual(body.read(10), unobserved);
  assert.deepEqual(metadata(body), [7, 280]);
  assert.equal(body.current.observation.ageMs, 120);
  assert.equal(body.anomalies.inconsistent, 1);
});

test("S2: 7 → 8 → 6 → 7 cannot resurrect observation 7", () => {
  const body = new UpperBodyFreshness();
  body.accept(observed(7), 0);
  body.accept(observed(8), 1);
  for (const [id, at] of [
    [6, 2],
    [7, 3],
  ]) {
    body.accept(observed(id), at);
    assert.deepEqual(body.read(at), unobserved);
    assert.deepEqual(metadata(body), [8, 401]);
  }
  assert.equal(body.anomalies.superseded, 2);
});

test("S3: age 350 at r=0 is usable through t=50, then releases its parts", () => {
  const body = new UpperBodyFreshness();
  body.accept(observed(7, 350), 0);
  assert.equal(readState(body, 0), "observed");
  assert.equal(readState(body, 50), "observed");
  assert.deepEqual(body.read(50.000001), unobserved);
  assert.deepEqual(body.current, { id: 7, deadlineMs: 50, observation: null });
});

test("S4: changed parts on the current id invalidate its body", () => {
  const body = new UpperBodyFreshness();
  body.accept(observed(7), 0);
  const changed = observed(7, 1);
  changed.parts.leftUpperArm = direction(0, 1);
  body.accept(changed, 1);
  assert.deepEqual(body.read(1), unobserved);
  assert.deepEqual(metadata(body), [7, 400]);
  assert.equal(body.anomalies.inconsistent, 1);
  assert.deepEqual(body.current.observation, observed(7));
});

test("S5: id 7 at r=350 cannot extend D=300 or resurrect expired values", () => {
  const body = new UpperBodyFreshness();
  body.accept(observed(7, 100), 0);
  body.accept(observed(7, 150), 350);
  assert.deepEqual(metadata(body), [7, 300]);
  assert.deepEqual(body.read(350), unobserved);
  assert.deepEqual(body.read(600), unobserved);
});

test("S6: unobserved at r=33 allows valid same-id recovery at r=66", () => {
  const body = new UpperBodyFreshness();
  body.accept(observed(7, 100), 0);
  body.accept(unobserved, 33);
  assert.deepEqual(body.read(33), unobserved);
  body.accept(observed(7, 166), 66);
  assert.deepEqual(body.read(66), observed(7, 166));
  assert.deepEqual(metadata(body), [7, 300]);
});

test("S7: unobserved at r=250 followed by the same expired id at r=320", () => {
  const body = new UpperBodyFreshness();
  body.accept(observed(7, 100), 0);
  body.accept(unobserved, 250);
  body.accept(observed(7, 380), 320);
  assert.deepEqual(body.read(320), unobserved);
  assert.deepEqual(body.current, { id: 7, deadlineMs: 300, observation: null });
});

test("S8: id 8 at r=400 uses its own deadline of 750", () => {
  const body = new UpperBodyFreshness();
  body.accept(observed(7, 100), 0);
  body.accept(observed(8, 50), 400);
  assert.deepEqual(metadata(body), [8, 750]);
  assert.deepEqual(body.read(750), observed(8, 50));
  assert.deepEqual(body.read(750.000001), unobserved);
});

test("S9: burst delivery tightens D through 1380, 1347.1, and 1314.2", () => {
  const body = new UpperBodyFreshness();
  for (const [age, at, deadline] of [
    [20, 1000, 1380],
    [53, 1000.1, 1347.1],
    [86, 1000.2, 1314.2],
  ]) {
    body.accept(observed(9, age), at);
    assert.deepEqual(metadata(body), [9, deadline]);
  }
  assert.equal(readState(body, 1314.2), "observed");
  assert.deepEqual(body.read(1314.200001), unobserved);
});

test("S10: a later candidate of 547 cannot extend D=380", () => {
  const body = new UpperBodyFreshness();
  body.accept(observed(9, 20), 0);
  body.accept(observed(9, 53), 200);
  assert.deepEqual(metadata(body), [9, 380]);
  assert.equal(readState(body, 380), "observed");
  assert.deepEqual(body.read(380.000001), unobserved);
});

test("S12: failed is terminal and counts exactly two subsequent violations", () => {
  const body = new UpperBodyFreshness();
  body.accept(observed(5), 0);
  body.accept(failed, 1);
  assert.deepEqual(body.read(1), failed);
  assert.equal(body.current.observation, null);
  for (const [incoming, at] of [
    [observed(6), 2],
    [unavailable, 3],
    [failed, 4],
  ]) {
    body.accept(incoming, at);
    assert.deepEqual(body.read(at), failed);
    assert.equal(body.current.observation, null);
  }
  assert.equal(body.anomalies.afterFailure, 2);
});

test("S13: temporary states preserve H=1 and its deadline", () => {
  const body = new UpperBodyFreshness();
  for (const [at, incoming] of [
    unavailable,
    unobserved,
    observed(1),
    unobserved,
    unavailable,
  ].entries()) {
    body.accept(incoming, at);
    assert.deepEqual(body.read(at), incoming);
    assert.deepEqual(metadata(body), at < 2 ? null : [1, 402]);
  }
});

test("S14: newer no_detection supersedes id 7 and both later repeats", () => {
  const body = new UpperBodyFreshness();
  body.accept(observed(7), 0);
  body.accept(noDetection(8), 1);
  assert.deepEqual(body.read(1), noDetection(8));
  for (const at of [2, 3]) {
    body.accept(observed(7), at);
    assert.deepEqual(body.read(at), unobserved);
    assert.deepEqual(metadata(body), [8, 401]);
  }
  assert.equal(body.anomalies.superseded, 2);
});

test("age 0 and 400, expiry without messages, and repeats after expiry", () => {
  for (const age of [0, 400]) {
    const body = new UpperBodyFreshness();
    body.accept(observed(7, age), 20);
    const deadline = 420 - age;
    assert.deepEqual(body.read(deadline), observed(7, age));
    assert.deepEqual(body.read(deadline + 0.000001), unobserved);
    for (const at of [deadline + 1, deadline + 2]) {
      body.accept(observed(7, age), at);
      assert.deepEqual(body.read(at), unobserved);
    }
    assert.deepEqual(body.current, {
      id: 7,
      deadlineMs: deadline,
      observation: null,
    });
    assert.equal(body.anomalies.inconsistent, 0);
  }
});

test("repeated state mismatch preserves the last valid age, state and parts", () => {
  const body = new UpperBodyFreshness();
  body.accept(observed(7, 100), 0);
  for (const at of [1, 2]) {
    body.accept(noDetection(7, 300), at);
    assert.deepEqual(body.read(at), unobserved);
    assert.deepEqual(metadata(body), [7, 300]);
    assert.deepEqual(body.current.observation, observed(7, 100));
  }
  body.accept(observed(7, 101), 3);
  assert.deepEqual(body.read(3), observed(7, 101));
  assert.equal(body.anomalies.inconsistent, 2);
});

test("bounded retention across 10,000 observations and 65,540 terminal violations", () => {
  const body = new UpperBodyFreshness();
  for (let id = 1; id <= 10_000; id++) {
    body.accept(observed(id), id);
  }
  assert.deepEqual(Object.keys(body).sort(), [
    "anomalies",
    "current",
    "inactiveState",
  ]);
  assert.deepEqual(body.current, {
    id: 10_000,
    deadlineMs: 10_400,
    observation: observed(10_000),
  });
  body.accept(failed, 10_001);
  for (let index = 0; index < 65_540; index++) {
    body.accept(unobserved, 10_002 + index);
  }
  assert.deepEqual(body.current, {
    id: 10_000,
    deadlineMs: 10_400,
    observation: null,
  });
  assert.deepEqual(body.anomalies, {
    superseded: 0,
    inconsistent: 0,
    afterFailure: 65_535,
  });
});

class FakeWebSocket {
  static OPEN = 1;
  readyState = 0;
  closeCount = 0;

  constructor(url) {
    this.url = url;
  }

  open() {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen();
  }

  receive(data) {
    this.onmessage({ data });
  }

  close() {
    this.closeCount++;
    this.readyState = 3;
    this.onclose();
  }
}

function transport() {
  let time = 0;
  let reads = 0;
  let nextHandle = 1;
  const sockets = [];
  const pending = new Map();

  const at = (now) => {
    assert.ok(now >= time, "test clock must be monotonic");
    time = now;
  };

  return {
    at,
    now: () => time,
    clockReads: () => reads,
    sockets,
    pending,
    runtime: {
      createWebSocket: (url) => {
        const socket = new FakeWebSocket(url);
        sockets.push(socket);
        return socket;
      },
      now: () => {
        reads++;
        return time;
      },
      setTimeout: (callback, delay) => {
        const handle = nextHandle++;
        pending.set(handle, { handle, callback, delay, due: time + delay });
        return handle;
      },
      clearTimeout: (handle) => pending.delete(handle),
    },
    timer: (delay) => {
      const timers = [...pending.values()].filter(
        (entry) => entry.delay === delay,
      );
      assert.equal(timers.length, 1, `one pending ${delay} ms timer`);
      return timers[0];
    },
    fire: (timer) => {
      assert.equal(pending.get(timer.handle), timer);
      at(Math.max(time, timer.due));
      pending.delete(timer.handle);
      timer.callback();
    },
  };
}

function liveConnection(reconnectDelayMs = RECONNECT_DELAY_MS) {
  const sim = transport();
  const frames = [];
  const statuses = [];
  const connection = createNativeMotionFrameConnection({
    runtime: sim.runtime,
    callbacks: {
      setLatestFrame: (frame) => frames.push(frame),
      setConnectionStatus: (status) => statuses.push(status),
    },
    url: NATIVE_MOTION_WS_URL,
    reconnectDelayMs,
    staleFrameTimeoutMs: NATIVE_FRAME_STALE_TIMEOUT_MS,
  });
  connection.start();
  sim.sockets[0].open();
  return { ...sim, connection, frames, statuses, socket: sim.sockets[0] };
}

test("S11: reconnect permits id 7 at r=500 with deadline 510", () => {
  // This fixture fixes the reconnect receipt at r=500; production uses 1000 ms.
  const sim = liveConnection(500);
  sim.socket.receive(text(v2(1000, observed(7, 100))));
  assert.deepEqual(sim.connection.readUpperBody(), observed(7, 100));
  sim.socket.close();
  assert.equal(sim.connection.readUpperBody(), null);
  sim.fire(sim.timer(500));
  const next = sim.sockets[1];
  next.open();
  assert.equal(sim.now(), 500);
  next.receive(text(v2(1, observed(7, 390))));
  sim.at(510);
  assert.deepEqual(sim.connection.readUpperBody(), observed(7, 390));
  sim.at(510.000001);
  assert.deepEqual(sim.connection.readUpperBody(), unobserved);
});

test("first invalid frame cannot lock the version or advance timestamps", () => {
  for (const [invalid, first] of [
    [text(v2(999, failed, "dummy")), v1(1)],
    [text({ ...v1(999), schemaVersion: 5 }), v2(1, observed(7))],
    [paddedV1(2049), v2(1, observed(7))],
    [{ ...v1(999) }, v2(1, observed(7))],
    ["{broken", v1(1)],
    [text(v2(999, { ...observed(7), ageMs: 401 })), v1(1)],
  ]) {
    const sim = liveConnection();
    const waiting = sim.timer(1800);
    sim.socket.receive(invalid);
    assert.deepEqual(sim.frames, [null]);
    assert.equal(sim.statuses.at(-1), "connected_waiting_for_frame");
    assert.equal(sim.timer(1800), waiting);
    sim.socket.receive(text(first));
    assert.equal(sim.frames.at(-1).schemaVersion, first.schemaVersion);
    assert.equal(sim.frames.at(-1).timestampMs, 1);
    assert.equal(sim.statuses.at(-1), "connected");
    sim.connection.stop();
  }
});

test("both version-mix directions and timestamp rejection preserve accepted state and timer", () => {
  for (const version of [1, 2]) {
    const sim = liveConnection();
    const make = (timestamp, body) =>
      version === 1 ? v1(timestamp) : v2(timestamp, body);
    sim.socket.receive(text(make(10, observed(7))));
    const latest = sim.frames.at(-1);
    const timer = sim.timer(1800);
    const original = [sim.frames.length, sim.statuses.length];
    sim.at(100);
    for (const invalid of [
      text(version === 1 ? v2(100, failed) : v1(100)),
      text(make(10, observed(10))),
      text(make(9, failed)),
      text(v2(110, observed(90), "dummy")),
      paddedV1(2049, "顔"),
      text({ ...v2(101, failed), extra: 1 }),
      v1(200),
      "{",
    ]) {
      sim.socket.receive(invalid);
      assert.deepEqual([sim.frames.length, sim.statuses.length], original);
      assert.equal(sim.frames.at(-1), latest);
      assert.equal(sim.timer(1800), timer);
      assert.deepEqual(
        sim.connection.readUpperBody(),
        version === 1 ? null : observed(7),
      );
    }
    sim.socket.receive(text(make(11, observed(7, 100))));
    assert.equal(sim.frames.at(-1).timestampMs, 11);
    assert.notEqual(sim.timer(1800), timer);
    sim.connection.stop();
  }
});

test("receipt clock is sampled once before parsing and independent of producer and wall time", (t) => {
  t.mock.method(Date, "now", () => 1_000_000);
  const sim = liveConnection();
  sim.at(10);
  const reads = sim.clockReads();
  const wire = text(v2(987_654_321, observed(7, 350)));
  sim.socket.onmessage({
    get data() {
      assert.equal(sim.clockReads(), reads + 1);
      sim.at(34);
      return wire;
    },
  });
  assert.equal(sim.clockReads(), reads + 1);
  sim.at(60);
  assert.deepEqual(sim.connection.readUpperBody(), observed(7, 350));
  sim.at(60.000001);
  assert.deepEqual(sim.connection.readUpperBody(), unobserved);
  assert.equal(sim.frames.at(-1).timestampMs, 987_654_321);
  assert.equal(sim.statuses.at(-1), "connected");
});

test("Face Lost stays independent, partial parts stay absent and projections compare canonically", () => {
  const sim = liveConnection();
  sim.socket.receive(text(v2(1, observed(7))));
  const body = {
    state: "partial",
    observationId: 8,
    ageMs: 0,
    parts: { leftUpperArm: direction(0, 1), rightUpperArm: direction(0, -1) },
  };
  const frame = v2(2, body);
  frame.tracking.status = "lost";
  const { upperBody, ...face } = frame;
  sim.socket.receive(text(frame));
  assert.deepEqual(sim.frames.at(-1), face);
  assert.ok(!Object.hasOwn(sim.frames.at(-1), "upperBody"));
  const snapshot = sim.connection.readUpperBody();
  assert.deepEqual(snapshot, upperBody);
  snapshot.parts.leftUpperArm.y = -1;
  const reordered = {
    ...body,
    ageMs: 10,
    parts: {
      rightUpperArm: { y: -1, z: 0, x: -0 },
      leftUpperArm: { z: 0, x: 0, y: 1 },
    },
  };
  sim.at(10);
  sim.socket.receive(text(v2(3, reordered)));
  assert.deepEqual(sim.connection.readUpperBody(), { ...body, ageMs: 10 });
});

test("body-only anomalies preserve Face, ordering, and whole-frame freshness", () => {
  const sim = liveConnection();
  sim.socket.receive(text(v2(1, observed(7, 100))));
  const timer = sim.timer(1800);
  sim.at(20);
  const anomaly = v2(2, observed(7, 99));
  anomaly.face.position.x = 0.75;
  sim.socket.receive(text(anomaly));
  assert.equal(sim.frames.at(-1).face.position.x, 0.75);
  assert.equal(sim.frames.at(-1).timestampMs, 2);
  assert.equal(sim.statuses.at(-1), "connected");
  assert.deepEqual(sim.connection.readUpperBody(), unobserved);
  const refreshed = sim.timer(1800);
  assert.notEqual(refreshed, timer);
  assert.equal(refreshed.due, 1820);
  sim.socket.receive(text(v2(2, observed(7, 110))));
  assert.equal(sim.timer(1800), refreshed);
  assert.deepEqual(sim.connection.readUpperBody(), unobserved);
  sim.socket.receive(text(v2(3, observed(7, 110))));
  assert.deepEqual(sim.connection.readUpperBody(), observed(7, 110));
});

test("silence preserves H, version and timestamp, and cannot revive an observation", () => {
  const sim = liveConnection();
  sim.socket.receive(text(v2(10, observed(7))));
  assert.equal(sim.timer(1800).due, 1800);
  sim.fire(sim.timer(1800));
  assert.equal(sim.statuses.at(-1), "fallback");
  assert.equal(sim.frames.at(-1), null);
  for (const invalid of [v1(40), v2(10, failed), v2(9, observed(8))]) {
    sim.socket.receive(text(invalid));
    assert.equal(sim.frames.at(-1), null);
    assert.equal(sim.pending.size, 0);
  }
  for (const [ts, id] of [
    [11, 7],
    [12, 6],
    [13, 7],
  ]) {
    sim.socket.receive(text(v2(ts, observed(id, 50))));
    assert.equal(sim.frames.at(-1).timestampMs, ts);
    assert.deepEqual(sim.connection.readUpperBody(), unobserved);
  }
  sim.socket.receive(text(v2(14, observed(8))));
  assert.deepEqual(sim.connection.readUpperBody(), observed(8));
});

test("terminal body stays failed across Face updates and silence and resets on reconnect", () => {
  const sim = liveConnection();
  for (const [index, state] of [
    observed(5),
    failed,
    observed(6),
    unavailable,
    failed,
  ].entries()) {
    const frame = v2(100 + index, state);
    frame.face.rotation.yaw = index / 10;
    sim.socket.receive(text(frame));
    assert.deepEqual(sim.connection.readUpperBody(), index ? failed : state);
    assert.equal(sim.frames.at(-1).face.rotation.yaw, index / 10);
  }
  sim.socket.receive(text(v1(500)));
  assert.equal(sim.frames.at(-1).timestampMs, 104);
  sim.fire(sim.timer(1800));
  assert.deepEqual(sim.connection.readUpperBody(), failed);
  sim.socket.receive(text(v2(105, unobserved)));
  assert.deepEqual(sim.connection.readUpperBody(), failed);
  assert.equal(sim.frames.at(-1).timestampMs, 105);
  sim.socket.close();
  assert.equal(sim.connection.readUpperBody(), null);
  sim.fire(sim.timer(1000));
  const next = sim.sockets[1];
  next.open();
  next.receive(text(v2(1, observed(1))));
  assert.deepEqual(sim.connection.readUpperBody(), observed(1));
  assert.equal(sim.frames.at(-1).timestampMs, 1);
});

test("v1 waiting, fallback, and reconnect preserve behavior and reset the version", () => {
  const sim = liveConnection();
  assert.deepEqual(sim.statuses, ["connecting", "connected_waiting_for_frame"]);
  assert.equal(sim.timer(1800).due, 1800);
  sim.fire(sim.timer(1800));
  assert.equal(sim.statuses.at(-1), "fallback");
  assert.equal(sim.frames.at(-1), null);
  assert.equal(sim.connection.readUpperBody(), null);
  sim.socket.receive(text(v1(99)));
  assert.deepEqual(sim.frames.at(-1), v1(99));
  assert.equal(sim.statuses.at(-1), "connected");
  sim.socket.close();
  assert.equal(sim.statuses.at(-1), "reconnecting");
  assert.equal(sim.timer(1000).due, 2800);
  sim.fire(sim.timer(1000));
  const next = sim.sockets[1];
  assert.equal(next.url, "ws://127.0.0.1:45731/motion");
  next.open();
  next.receive(text(v2(1, observed(1))));
  assert.equal(sim.frames.at(-1).schemaVersion, 2);
  assert.equal(sim.frames.at(-1).timestampMs, 1);
  assert.deepEqual(sim.connection.readUpperBody(), observed(1));
});

test("retired sockets and cleared stale or reconnect timers cannot publish or mutate", () => {
  const sim = liveConnection();
  const clearedOnFirstFrame = sim.timer(1800);
  sim.socket.receive(text(v2(100, observed(7))));
  const clearedOnClose = sim.timer(1800);
  clearedOnFirstFrame.callback();
  assert.equal(sim.timer(1800), clearedOnClose);
  assert.deepEqual(sim.connection.readUpperBody(), observed(7));
  sim.socket.close();
  const reconnect = sim.timer(1000);
  sim.fire(reconnect);
  const next = sim.sockets[1];
  next.open();
  next.receive(text(v2(1, observed(1))));
  const currentTimer = sim.timer(1800);
  const original = [sim.frames.length, sim.statuses.length];
  sim.socket.readyState = FakeWebSocket.OPEN;
  sim.socket.onopen();
  sim.socket.receive(text(v2(999, failed)));
  sim.socket.onerror();
  sim.socket.onclose();
  clearedOnClose.callback();
  reconnect.callback();
  assert.equal(sim.socket.closeCount, 1);
  assert.equal(sim.sockets.length, 2);
  assert.equal(sim.pending.size, 1);
  assert.deepEqual([sim.frames.length, sim.statuses.length], original);
  assert.equal(sim.timer(1800), currentTimer);
  assert.deepEqual(sim.connection.readUpperBody(), observed(1));
  next.receive(text(v2(2, observed(2))));
  assert.deepEqual(sim.connection.readUpperBody(), observed(2));
  assert.equal(sim.frames.at(-1).timestampMs, 2);

  next.close();
  const stoppedReconnect = sim.timer(1000);
  reconnect.callback();
  assert.equal(sim.timer(1000), stoppedReconnect);
  sim.connection.stop();
  stoppedReconnect.callback();
  assert.equal(sim.pending.size, 0);
  assert.equal(sim.connection.readUpperBody(), null);
  assert.equal(sim.sockets.length, 2);
});

test("stop retires an active body and suppresses late socket and stale timer callbacks", () => {
  const sim = liveConnection();
  sim.socket.receive(text(v2(1, observed(1))));
  const stale = sim.timer(1800);
  const original = [sim.frames.length, sim.statuses.length];
  sim.connection.stop();
  sim.socket.readyState = FakeWebSocket.OPEN;
  sim.socket.onopen();
  sim.socket.receive(text(v2(2, failed)));
  sim.socket.onerror();
  sim.socket.onclose();
  stale.callback();
  assert.equal(sim.socket.closeCount, 1);
  assert.equal(sim.connection.readUpperBody(), null);
  assert.equal(sim.pending.size, 0);
  assert.deepEqual([sim.frames.length, sim.statuses.length], original);
});

// Stand in for React's state slots and effect lifecycle. Socket and hook logic are real.
function mountNativeHook(t, sim) {
  const savedWindow = globalThis.window;
  const savedWebSocket = globalThis.WebSocket;
  globalThis.window = sim.runtime;
  globalThis.WebSocket = class extends FakeWebSocket {
    constructor(url) {
      super(url);
      sim.sockets.push(this);
    }
  };
  t.mock.method(performance, "now", sim.runtime.now);
  t.after(() => {
    if (savedWindow === undefined) {
      delete globalThis.window;
    } else {
      globalThis.window = savedWindow;
    }
    globalThis.WebSocket = savedWebSocket;
  });

  const slots = [];
  let cursor = 0;
  let mounted = true;
  let effect;
  let cleanup;
  let deps;
  installHooks({
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = initial;
      return [
        slots[index],
        (value) => {
          assert.ok(mounted, "retired hook published state");
          slots[index] =
            typeof value === "function" ? value(slots[index]) : value;
        },
      ];
    },
    useRef(initial) {
      const index = cursor++;
      slots[index] ??= { current: initial };
      return slots[index];
    },
    useCallback(callback) {
      return callback;
    },
    useEffect(setup, nextDeps) {
      if (
        deps === undefined ||
        nextDeps.some((value, index) => value !== deps[index])
      ) {
        deps = nextDeps;
        effect = setup;
      }
    },
  });
  return {
    render(enabled) {
      cursor = 0;
      return useNativeMotionFrame(enabled);
    },
    commitEffects() {
      if (effect) {
        cleanup?.();
        cleanup = effect();
        effect = undefined;
      }
    },
    unmount() {
      mounted = false;
      cleanup?.();
    },
  };
}

test("hook: source switch, enable toggle, metrics, and unmount", (t) => {
  t.mock.method(Date, "now", () => 2_000_000);
  const sim = transport();
  const hook = mountNativeHook(t, sim);
  hook.render(true);
  hook.commitEffects();
  const first = sim.sockets[0];
  first.open();
  first.receive(text(v2(50, observed(7, 100))));
  first.receive(text(v2(51, observed(7, 99))));
  first.receive(text(v2(51, failed)));
  let state = hook.render(true);
  assert.equal(state.receivedFrameCount, 2);
  assert.equal(state.lastFrameReceivedAtMs, 2_000_000);
  assert.equal(state.latestFrame.timestampMs, 51);
  assert.deepEqual(state.readUpperBody(), unobserved);
  first.receive(text(v2(52, observed(7, 101))));
  const enabledReader = hook.render(true).readUpperBody;
  assert.deepEqual(enabledReader(), observed(7, 101));

  // AvatarPreview drives enabled from source === "native".
  const disabled = hook.render(false);
  assert.equal(disabled.readUpperBody(), null);
  assert.equal(disabled.latestFrame, null);
  assert.equal(disabled.receivedFrameCount, 0);
  assert.equal(disabled.lastFrameReceivedAtMs, null);
  const oldTimer = sim.timer(1800);
  hook.commitEffects();
  assert.equal(enabledReader(), null);
  assert.equal(first.closeCount, 1);
  first.receive(text(v2(100, failed)));
  oldTimer.callback();

  hook.render(true);
  hook.commitEffects();
  const second = sim.sockets[1];
  second.open();
  sim.at(20);
  second.receive(text(v2(1, observed(1, 400))));
  state = hook.render(true);
  assert.equal(state.receivedFrameCount, 1);
  assert.deepEqual(state.readUpperBody(), observed(1, 400));
  sim.at(20.000001);
  assert.deepEqual(state.readUpperBody(), unobserved);
  second.receive(text(v2(2, observed(2))));
  assert.deepEqual(state.readUpperBody(), observed(2));
  const oldStale = sim.timer(1800);
  hook.unmount();
  assert.equal(state.readUpperBody(), null);
  second.receive(text(v2(3, failed)));
  oldStale.callback();
  assert.equal(sim.pending.size, 0);
});

test("hook: diagnostics count what was received and what the avatar read", (t) => {
  const sim = transport();
  const hook = mountNativeHook(t, sim);
  const { readDiagnostics, readUpperBody } = hook.render(true);
  assert.equal(readDiagnostics(), null);
  hook.commitEffects();
  const { readUpperBodySession } = hook.render(true);
  readUpperBodySession();
  assert.deepEqual(readDiagnostics(), {
    connections: 0,
    framesAccepted: 0,
    framesRejected: 0,
    receiptIntervalMs: null,
    upperBody: null,
  });

  const first = sim.sockets[0];
  first.open();
  first.receive(text(v2(1, observed(7, 100))));
  sim.at(40);
  first.receive(text(v2(1, observed(8))));
  first.receive("{");
  first.receive(text(v2(2, observed(7, 140))));
  // Only the reads of the avatar count.
  assert.deepEqual(readUpperBody(), observed(7, 140));
  sim.at(50);
  assert.deepEqual(readUpperBodySession().body, observed(7, 140));
  sim.at(301);
  assert.deepEqual(readUpperBodySession().body, unobserved);
  let report = readDiagnostics();
  assert.deepEqual(
    [report.connections, report.framesAccepted, report.framesRejected],
    [1, 2, 2],
  );
  assert.deepEqual(report.receiptIntervalMs, {
    lastMs: 40,
    meanMs: 40,
    maxMs: 40,
  });
  assert.equal(report.upperBody.frames, 2);
  assert.equal(report.upperBody.states.observed, 1);
  assert.equal(report.upperBody.states.unobserved, 1);
  assert.equal(report.upperBody.interruptions, 1);
  assert.deepEqual(report.upperBody.observationAgeMs, {
    lastMs: 150,
    meanMs: 150,
    maxMs: 150,
  });

  // The time between two connections is not one between two frames, and a new
  // connection starts the counts of the avatar over, not those of the page.
  first.close();
  assert.equal(readUpperBodySession(), null);
  assert.equal(readDiagnostics().upperBody.states.none, 1);
  sim.fire(sim.timer(RECONNECT_DELAY_MS));
  const second = sim.sockets[1];
  second.open();
  second.receive(text(v2(1, observed(7))));
  readUpperBodySession();
  report = readDiagnostics();
  assert.deepEqual(
    [report.connections, report.framesAccepted, report.framesRejected],
    [2, 3, 2],
  );
  assert.equal(report.receiptIntervalMs.maxMs, 40);
  assert.equal(report.upperBody.frames, 1);
  assert.equal(report.upperBody.observations, 1);

  hook.render(false);
  hook.commitEffects();
  assert.equal(readDiagnostics(), null);
  hook.unmount();
});
