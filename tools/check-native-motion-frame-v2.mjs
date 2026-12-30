#!/usr/bin/env node
// v0.16.0 Phase E / E7a (dormant, AL-0): native MotionFrame v2 output.
//
// Usage:
//   node tools/check-native-motion-frame-v2.mjs <coordinator-smoke> <synthetic-helper> [--only <case,...>]
//
// Runs the v2-output cases of lvk-multi-region-coordinator-smoke (one process per
// case: the containment decision and integrity latch are process-wide) and
// parses every emitted "[mr-v2] <label> <frame>" line with the shared public
// parser. Integrated cases label their lines "frame" and are also checked as
// one producer session (docs/MOTION_PROTOCOL.md sections 10.5 and 10.15).
//
// No camera, OpenCV, model, or network. Runtime cases run on Windows and
// Linux only. Output holds counts and fixed tokens only.
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import {
  parsePublicMotionFrameText,
  PUBLIC_MOTION_FRAME_MAX_BYTES,
} from "../packages/motion-protocol/src/motion-frame-validation.js";

const PREFIX = "[native-v2]";
const LINE_PREFIX = "[mr-v2] ";
const PUBLIC_STATES = [
  "observed",
  "partial",
  "no_detection",
  "unobserved",
  "unavailable",
  "failed",
];

const fail = (message, detail = "") => {
  console.error(`${PREFIX} FAILED: ${message}`);
  if (detail) console.error(detail.slice(0, 4000));
  process.exit(1);
};

const states = (frames) => new Set(frames.map((f) => f.upperBody.state));

// Producer rules of one session: strictly increasing timestamps, ids that
// start at 1 and advance by 1, and repeats that keep state and parts while
// their age never decreases. `failed` is terminal.
function checkSession(name, frames) {
  let previous = null;
  let timestamp = -Infinity;
  let failed = false;
  let repeats = 0;
  for (const { timestampMs, upperBody: body } of frames) {
    if (!(timestampMs > timestamp)) fail(`${name}: timestamp order`);
    timestamp = timestampMs;
    if (failed && body.state !== "failed") fail(`${name}: failed is sticky`);
    failed = body.state === "failed";
    if (body.observationId === undefined) continue;
    const key = JSON.stringify([body.state, body.parts]);
    if (body.observationId === previous?.id) {
      repeats += 1;
      if (key !== previous.key) fail(`${name}: a repeated observation changed`);
      if (body.ageMs < previous.ageMs) fail(`${name}: age decreased`);
    } else if (body.observationId !== (previous?.id ?? 0) + 1) {
      fail(`${name}: observation ids must advance by 1`);
    }
    previous = { id: body.observationId, ageMs: body.ageMs, key };
  }
  return { ids: previous?.id ?? 0, repeats };
}

const CASES = {
  "v2-mapping": (frames) => {
    const seen = states(frames);
    if (!PUBLIC_STATES.every((state) => seen.has(state))) {
      fail("v2-mapping: every public state must be emitted");
    }
    return `states=${seen.size}`;
  },
  "v2-output": (frames) => {
    const { ids, repeats } = checkSession("v2-output", frames);
    if (ids < 2 || repeats < 1) {
      fail(`v2-output: new and repeated observations (${ids}/${repeats})`);
    }
    const lost = frames.filter(
      (f) => f.tracking.status === "lost" && f.upperBody.state === "observed",
    ).length;
    if (lost < 1) fail("v2-output: an observed body while Face is Lost");
    return `observations=${ids} repeats=${repeats} observed-while-lost=${lost}`;
  },
  "v2-pose-failure": (frames) => {
    checkSession("v2-pose-failure", frames);
    if (states(frames).has("observed")) fail("v2-pose-failure: no values");
    return `failed=${frames.filter((f) => f.upperBody.state === "failed").length}`;
  },
  // #676: `unavailable` while a replacement is pending, then a new
  // observation; a pose of the ended session is never published again.
  "pose-recovery": (frames) => {
    const { ids } = checkSession("pose-recovery", frames);
    const outage = frames.findIndex((f) => f.upperBody.state === "unavailable");
    const idsOf = (part) => part.map((f) => f.upperBody.observationId ?? 0);
    const before = Math.max(0, ...idsOf(frames.slice(0, outage)));
    const after = idsOf(frames.slice(outage)).filter((id) => id > 0);
    if (outage < 0 || before < 1 || after.length < 1) {
      fail("pose-recovery: observations before and after an outage");
    }
    if (Math.min(...after) !== before + 1) {
      fail("pose-recovery: a pose of the ended session was published");
    }
    if (states(frames).has("failed")) fail("pose-recovery: never failed");
    if (frames.some((f) => f.tracking.status !== "tracking")) {
      fail("pose-recovery: Face tracks throughout");
    }
    return `observations=${ids} resumed-at=${before + 1}`;
  },
  "pose-recovery-exhausted": (frames) => {
    const { ids } = checkSession("pose-recovery-exhausted", frames);
    const failed = frames.filter((f) => f.upperBody.state === "failed");
    if (ids < 4 || failed.length < 1) {
      fail(`pose-recovery-exhausted: observations, then failed (${ids})`);
    }
    if (failed.some((f) => f.tracking.status !== "tracking")) {
      fail("pose-recovery-exhausted: Face tracks after the Pose failure");
    }
    return `observations=${ids} failed=${failed.length}`;
  },
  // Suppression: the smoke asserts the frame count; no emitted frame may
  // describe the compromise as an ordinary failure.
  ...Object.fromEntries(
    [
      "v2-pose-compromise",
      "v2-lp-int-before-p1",
      "v2-lp-int-after-serialize",
    ].map((name) => [
      name,
      (frames) => {
        checkSession(name, frames);
        if (states(frames).has("failed")) {
          fail(`${name}: a compromise is never published as failed`);
        }
        return "";
      },
    ]),
  ),
};

const [smokeArgument, helperArgument, ...flags] = process.argv.slice(2);
if (!smokeArgument || !helperArgument) {
  fail("usage: <coordinator-smoke> <synthetic-helper> [--only cases]");
}
if (process.platform !== "win32" && process.platform !== "linux") {
  console.log(`${PREFIX} NOT RUN: platform=${process.platform}`);
  process.exit(0);
}
const only = flags[0] === "--only" ? flags[1]?.split(",") : null;
const names = only ?? Object.keys(CASES);
let widest = 0;
for (const name of names) {
  if (!CASES[name]) fail(`unknown case ${name}`);
  // Absolute paths: the contained launch rejects a relative helper path.
  const result = spawnSync(
    resolve(smokeArgument),
    [resolve(helperArgument), "--case", name],
    {
      encoding: "utf8",
      timeout: 90000,
      maxBuffer: 1 << 24,
      windowsHide: true,
    },
  );
  const stdout = (result.stdout ?? "").replaceAll("\r\n", "\n").split("\n");
  if (
    result.status !== 0 ||
    !stdout.some((line) => line.startsWith(`[mr-coordinator] case=${name} ok `))
  ) {
    fail(
      `${name}: the smoke did not pass (status ${result.status})`,
      result.error?.message ?? result.stderr,
    );
  }
  const frames = [];
  for (const line of stdout) {
    if (!line.startsWith(LINE_PREFIX)) continue;
    const rest = line.slice(LINE_PREFIX.length);
    const label = rest.slice(0, rest.indexOf(" "));
    const text = rest.slice(label.length + 1);
    const parsed = parsePublicMotionFrameText(text);
    if (!parsed.ok || parsed.version !== 2) {
      fail(`${name}: rejected by the public parser (${parsed.reason})`, text);
    }
    if (parsed.frame.source !== "native") fail(`${name}: source`);
    if (label !== "frame" && parsed.frame.upperBody.state !== label) {
      fail(`${name}: expected ${label}`, text);
    }
    // Native output is already the canonical projection (same keys and order).
    if (JSON.stringify(parsed.frame) !== JSON.stringify(JSON.parse(text))) {
      fail(`${name}: not in canonical form`, text);
    }
    widest = Math.max(widest, Buffer.byteLength(`${text}\n`));
    frames.push(parsed.frame);
  }
  const detail = CASES[name](frames);
  console.log(`${PREFIX} ${name} ok frames=${frames.length} ${detail}`);
}
if (widest > PUBLIC_MOTION_FRAME_MAX_BYTES) fail(`widest frame ${widest} B`);
console.log(`${PREFIX} OK cases=${names.length} widest=${widest} B`);
