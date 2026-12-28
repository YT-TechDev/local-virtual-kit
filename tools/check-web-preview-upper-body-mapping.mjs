#!/usr/bin/env node
// F1: primitive avatar upper-body mapping, presentation, and integration.
// Runs the production mapping, presentation, P4 freshness, connection, hook,
// and DummyAvatar modules (transpiled with the existing TypeScript dev
// dependency) with an injected clock, fake WebSockets, and a fake React /
// React Three Fiber / JSX runtime. Expected directions come from fixture joint
// positions and this file's own rotation-matrix forward kinematics, never from
// the implementation's output. This is not browser, WebGL, OBS, or camera
// evidence.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

const repoUrl = new URL("../", import.meta.url);
const previewUrl = new URL("apps/web-preview/", repoUrl);
const protocolSrcUrl = new URL("packages/motion-protocol/src/", repoUrl);
const protocolUrl = new URL("motion-frame-validation.js", protocolSrcUrl);
const ts = createRequire(new URL("package.json", previewUrl))("typescript");

const PREVIEW_MODULES = [
  "motion/upperBodyMapping.ts",
  "motion/upperBodyPresentation.ts",
  "motion/upperBodyFreshness.ts",
  "motion/upperBodyReads.ts",
  "motion/nativeMotionDiagnostics.ts",
  "motion/nativeMotionFrameAcceptance.ts",
  "motion/nativeMotionFrameConnection.ts",
  "motion/nativeMotionFrameFallback.ts",
  "motion/nativeMotionFrameFreshness.ts",
  "motion/nativeMotionFrameLifecycle.ts",
  "motion/nativeMotionFrameRuntime.ts",
  "hooks/useNativeMotionFrame.ts",
  "components/DummyAvatar.tsx",
];

const transpile = (source, fileName) =>
  ts.transpileModule(source, {
    fileName,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
      verbatimModuleSyntax: true,
    },
  }).outputText;

async function loadProductionModules() {
  const temp = await mkdtemp(join(tmpdir(), "lvk-f1-"));
  try {
    for (const fileName of PREVIEW_MODULES) {
      const source = await readFile(
        new URL(`src/${fileName}`, previewUrl),
        "utf8",
      );
      const target = join(temp, fileName.replace(/\.tsx?$/, ".mjs"));
      await mkdir(dirname(target), { recursive: true });
      await writeFile(
        target,
        transpile(source, fileName)
          .replace(/from "(\.{1,2}\/[^"]+)"/g, 'from "$1.mjs"')
          .replace(
            'from "@lvk/motion-protocol"',
            `from ${JSON.stringify(protocolUrl.href)}`,
          )
          .replace('from "react/jsx-runtime"', 'from "../jsx-runtime.mjs"')
          .replace('from "react"', 'from "../react.mjs"')
          .replace('from "@react-three/fiber"', 'from "../fiber.mjs"'),
      );
    }

    for (const name of ["constants", "dummy-frame"]) {
      const source = await readFile(
        new URL(`${name}.ts`, protocolSrcUrl),
        "utf8",
      );
      const target = join(temp, "protocol", `${name}.mjs`);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(
        target,
        transpile(source, `${name}.ts`)
          .replace(
            'from "./motion-frame-validation.js"',
            `from ${JSON.stringify(protocolUrl.href)}`,
          )
          .replace(/from "\.\/(constants)"/g, 'from "./$1.mjs"'),
      );
    }

    await writeFile(
      join(temp, "react.mjs"),
      `export let useCallback, useEffect, useRef, useState;
export function installHooks(hooks) {
  ({ useCallback, useEffect, useRef, useState } = hooks);
}`,
    );
    await writeFile(
      join(temp, "fiber.mjs"),
      `export let useFrame;
export function installFrame(hook) {
  useFrame = hook;
}`,
    );
    await writeFile(
      join(temp, "jsx-runtime.mjs"),
      `export const Fragment = Symbol("Fragment");
export function jsx(type, props, key) {
  return { type, props, key };
}
export const jsxs = jsx;`,
    );

    const load = (path) => import(pathToFileURL(join(temp, path)).href);
    const results = await Promise.all([
      load("motion/upperBodyMapping.mjs"),
      load("motion/upperBodyPresentation.mjs"),
      load("motion/nativeMotionFrameAcceptance.mjs"),
      load("motion/nativeMotionFrameConnection.mjs"),
      load("hooks/useNativeMotionFrame.mjs"),
      load("components/DummyAvatar.mjs"),
      load("protocol/dummy-frame.mjs"),
      load("react.mjs"),
      load("fiber.mjs"),
    ]);
    return Object.assign({}, ...results);
  } finally {
    await rm(temp, { force: true, recursive: true });
  }
}

const {
  computePrimitiveUpperBodyTarget,
  computeTorsoOrientation,
  mirrorUpperBodyParts,
  shortestArcQuaternion,
  ANTIPARALLEL_DOT_THRESHOLD,
  UpperBodyPresentation,
  UPPER_BODY_TRACKING_BLEND_MS,
  UPPER_BODY_NEUTRAL_BLEND_MS,
  parseFreshNativeMotionFrame: parse,
  createNativeMotionFrameConnection,
  useNativeMotionFrame,
  NATIVE_MOTION_WS_URL,
  RECONNECT_DELAY_MS,
  NATIVE_FRAME_STALE_TIMEOUT_MS,
  DummyAvatar,
  createDummyMotionFrameV2,
  installHooks,
  installFrame,
} = await loadProductionModules();

// ---------------------------------------------------------------------------
// Independent linear algebra (rotation matrices; no production helpers).

const JOINTS = [
  "torso",
  "leftUpperArm",
  "leftForearm",
  "rightUpperArm",
  "rightForearm",
];
const LIMBS = ["leftUpperArm", "leftForearm", "rightUpperArm", "rightForearm"];
const PARTS = ["shoulderLine", ...LIMBS];
const REST = [0, -1, 0];
const SHOULDER_AXIS = [1, 0, 0];
const NEUTRAL = { shoulderLine: [1, 0, 0] };
for (const limb of LIMBS) NEUTRAL[limb] = [0, -1, 0];

const sub = (a, b) => a.map((value, index) => value - b[index]);
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const norm = (a) => Math.hypot(...a);
const unit = (a) => a.map((value) => value / norm(a));
const angle = (a, b) => Math.atan2(norm(cross(a, b)), dot(a, b));
const vec = ({ x, y, z }) => [x, y, z];
const dir = (a) => {
  const [x, y, z] = unit(a);
  return { x, y, z };
};
const M = ([x, y, z]) => [-x, y, z];

const matrixFromQuaternion = ([x, y, z, w]) => [
  [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
  [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
  [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)],
];
const multiply = (a, b) =>
  a.map((row) => [0, 1, 2].map((c) => dot(row, [b[0][c], b[1][c], b[2][c]])));
const apply = (m, v) => m.map((row) => dot(row, v));
const IDENTITY = [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
];
const rotationY = (phi) => [
  [Math.cos(phi), 0, Math.sin(phi)],
  [0, 1, 0],
  [-Math.sin(phi), 0, Math.cos(phi)],
];
const eulerXYZ = ([x, y, z]) =>
  multiply(
    multiply(
      [
        [1, 0, 0],
        [0, Math.cos(x), -Math.sin(x)],
        [0, Math.sin(x), Math.cos(x)],
      ],
      [
        [Math.cos(y), 0, Math.sin(y)],
        [0, 1, 0],
        [-Math.sin(y), 0, Math.cos(y)],
      ],
    ),
    [
      [Math.cos(z), -Math.sin(z), 0],
      [Math.sin(z), Math.cos(z), 0],
      [0, 0, 1],
    ],
  );

/** Absolute directions of a pose of local quaternions (A = identity). */
function forwardKinematics(pose) {
  const torso = matrixFromQuaternion(pose.torso);
  const result = { shoulderLine: apply(torso, SHOULDER_AXIS) };
  for (const side of ["left", "right"]) {
    const upper = multiply(
      torso,
      matrixFromQuaternion(pose[`${side}UpperArm`]),
    );
    const fore = multiply(upper, matrixFromQuaternion(pose[`${side}Forearm`]));
    result[`${side}UpperArm`] = apply(upper, REST);
    result[`${side}Forearm`] = apply(fore, REST);
  }
  return result;
}

/** Rotation angle between unit quaternions: 2 atan2(|a - s b|, |a + s b|). */
const quaternionAngle = (a, b) => {
  const sign =
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3] < 0 ? -1 : 1;
  const difference = Math.hypot(...a.map((v, i) => v - sign * b[i]));
  const sum = Math.hypot(...a.map((v, i) => v + sign * b[i]));
  return 2 * Math.atan2(difference, sum);
};
const IDENTITY_Q = [0, 0, 0, 1];

function assertNormalized(pose) {
  for (const joint of JOINTS) {
    assert.ok(pose[joint].every(Number.isFinite), `${joint} finite`);
    assert.ok(Math.abs(norm(pose[joint]) - 1) < 1e-12, `${joint} normalized`);
  }
}

/** Every present part reconstructs; every absent part reconstructs neutral. */
function assertReconstructs(pose, parts, tolerance = 1e-9) {
  assertNormalized(pose);
  const actual = forwardKinematics(pose);
  for (const part of PARTS) {
    const expected = parts[part] ? unit(vec(parts[part])) : NEUTRAL[part];
    const error = angle(actual[part], expected);
    assert.ok(error <= tolerance, `${part} error ${error} > ${tolerance}`);
  }
}

function assertNeutral(pose, tolerance = 1e-12) {
  for (const joint of JOINTS) {
    assert.ok(
      quaternionAngle(pose[joint], IDENTITY_Q) <= tolerance,
      `${joint} not neutral`,
    );
  }
}

const usableOf = (frame) => JOINTS.map((joint) => frame.usable[joint]);
const ALL_USABLE = [true, true, true, true, true];
const NONE_USABLE = [false, false, false, false, false];

// ---------------------------------------------------------------------------
// Phase D-R1 §5.6.4 fixtures from synthetic joint positions in Camera Frame C.

const X1_JOINTS = {
  leftShoulder: [0.2, 1.4, 0],
  rightShoulder: [-0.2, 1.4, 0],
  leftElbow: [0.2, 1.1, 0],
  rightElbow: [-0.2, 1.1, 0],
  leftWrist: [0.2, 0.8, 0],
  rightWrist: [-0.2, 0.8, 0],
};

/** Producer derivation (Phase D §7.3): endpoint differences, normalized. */
function partsFromJoints(joints) {
  const parts = {};
  if (joints.leftShoulder && joints.rightShoulder) {
    parts.shoulderLine = dir(sub(joints.leftShoulder, joints.rightShoulder));
  }
  for (const side of ["left", "right"]) {
    const shoulder = joints[`${side}Shoulder`];
    const elbow = joints[`${side}Elbow`];
    const wrist = joints[`${side}Wrist`];
    if (shoulder && elbow) {
      parts[`${side}UpperArm`] = dir(sub(elbow, shoulder));
      if (wrist) parts[`${side}Forearm`] = dir(sub(wrist, elbow));
    }
  }
  return parts;
}

const transformJoints = (joints, matrix) =>
  Object.fromEntries(
    Object.entries(joints).map(([name, point]) => [name, apply(matrix, point)]),
  );

/** Mirrored scene: reflect every joint by M and exchange anatomical labels. */
const mirrorScene = (joints) =>
  Object.fromEntries(
    Object.entries(joints).map(([name, point]) => [
      name.startsWith("left")
        ? name.replace("left", "right")
        : name.replace("right", "left"),
      M(point),
    ]),
  );

/** Label exchange without reflection (X9). */
const swapLabels = (joints) =>
  Object.fromEntries(
    Object.entries(joints).map(([name, point]) => [
      name.startsWith("left")
        ? name.replace("left", "right")
        : name.replace("right", "left"),
      point,
    ]),
  );

const X1 = partsFromJoints(X1_JOINTS);
const X2 = partsFromJoints({
  ...X1_JOINTS,
  leftElbow: [0.5, 1.4, 0],
  leftWrist: [0.8, 1.4, 0],
});
const X3 = partsFromJoints({
  ...X1_JOINTS,
  rightElbow: [-0.5, 1.4, 0],
  rightWrist: [-0.8, 1.4, 0],
});
const X4_PHI = -Math.PI / 4;
const X4 = partsFromJoints(transformJoints(X1_JOINTS, rotationY(X4_PHI)));
const X5 = partsFromJoints(transformJoints(X1_JOINTS, rotationY(Math.PI)));
const X6_JOINTS = {
  ...X1_JOINTS,
  leftShoulder: [0.2, 1.5, 0.05],
  leftElbow: [0.5, 1.5, 0.1],
  leftWrist: [0.6, 1.8, 0.3],
};
const X6 = partsFromJoints(X6_JOINTS);
const {
  rightElbow: _droppedElbow,
  rightWrist: _droppedWrist,
  ...X10_JOINTS
} = X1_JOINTS;
const X10 = partsFromJoints(X10_JOINTS);

// X14: rotated torso (yaw -30°, roll 12°) with articulated, asymmetric arms.
const X14_YAW = -Math.PI / 6;
const X14_ROLL = Math.PI / 15;
const X14 = {
  shoulderLine: dir([
    Math.cos(X14_ROLL) * Math.cos(X14_YAW),
    Math.sin(X14_ROLL),
    -Math.cos(X14_ROLL) * Math.sin(X14_YAW),
  ]),
  leftUpperArm: dir([0.35, 0.25, 0.9]),
  leftForearm: dir([-0.6, 0.7, 0.4]),
  rightUpperArm: dir([-0.8, -0.3, 0.5]),
  rightForearm: dir([0.2, 0.9, -0.4]),
};

// Phase D §11.1 P2 parts (exact 6-decimal serialization).
const P2_PARTS = {
  shoulderLine: { x: 1, y: 0, z: 0 },
  leftUpperArm: { x: 0, y: -1, z: 0 },
  leftForearm: { x: 0.707107, y: -0.707107, z: 0 },
  rightUpperArm: { x: -0.707107, y: -0.707107, z: 0 },
  rightForearm: { x: 0, y: 0, z: 1 },
};

const observedBody = (observationId, parts, ageMs = 0) => ({
  state: Object.keys(parts).length === 5 ? "observed" : "partial",
  observationId,
  ageMs,
  parts,
});

const faceFields = (lost = false) => ({
  tracking: lost
    ? { status: "lost", confidence: 0 }
    : { status: "tracking", confidence: 0.8 },
  face: {
    position: lost ? { x: 0, y: 0, z: 0 } : { x: 0.1, y: 0.2, z: 0.3 },
    rotation: { pitch: 0, yaw: lost ? 0 : 0.4, roll: 0 },
  },
  eyes: { leftOpen: 0.7, rightOpen: 0.8, gaze: { x: 0.2, y: -0.1 } },
  mouth: { open: 0.1, smile: 0.5 },
});
const v1 = (timestampMs) => ({
  schemaVersion: 1,
  timestampMs,
  source: "native",
  ...faceFields(),
});
const v2 = (timestampMs, upperBody, { lost = false } = {}) => ({
  schemaVersion: 2,
  timestampMs,
  source: "native",
  ...faceFields(lost),
  upperBody,
});
const text = JSON.stringify;
const accepts = (parts) =>
  parse(text(v2(1, observedBody(1, parts))), -Infinity) !== null;

const target = (parts) => computePrimitiveUpperBodyTarget(parts);

// ---------------------------------------------------------------------------
// §15 Deterministic mathematical qualification.

test("X1: neutral torso and downward segments map to identity rotations", () => {
  assert.deepEqual(vec(X1.shoulderLine), [1, 0, 0]);
  for (const limb of LIMBS) assert.deepEqual(vec(X1[limb]), [0, -1, 0]);
  const { pose, usable } = target(X1);
  assert.deepEqual(Object.values(usable), ALL_USABLE);
  assertNeutral(pose);
  assertReconstructs(pose, X1);
  assertNeutral(target(null).pose, 0);
  assert.deepEqual(Object.values(target(null).usable), NONE_USABLE);
});

test("X2/X3: anatomical left T-pose reaches +X and right T-pose reaches -X", () => {
  assert.deepEqual(vec(X2.leftUpperArm), [1, 0, 0]);
  assert.deepEqual(vec(X2.leftForearm), [1, 0, 0]);
  assert.deepEqual(vec(X3.rightUpperArm), [-1, 0, 0]);
  const left = forwardKinematics(target(X2).pose);
  const right = forwardKinematics(target(X3).pose);
  assertReconstructs(target(X2).pose, X2);
  assertReconstructs(target(X3).pose, X3);
  assert.ok(
    left.leftUpperArm[0] > 0.999999 && left.rightUpperArm[1] < -0.999999,
  );
  assert.ok(
    right.rightUpperArm[0] < -0.999999 && right.leftUpperArm[1] < -0.999999,
  );
});

test("X4: torso yaw of -45° from a shoulder line of (0.707107, 0, 0.707107)", () => {
  const shoulder = vec(X4.shoulderLine);
  assert.ok(angle(shoulder, [Math.SQRT1_2, 0, Math.SQRT1_2]) < 1e-12);
  const orientation = computeTorsoOrientation(shoulder);
  assert.ok(Math.abs(orientation.yaw - X4_PHI) < 1e-12);
  assert.ok(Math.abs(orientation.roll) < 1e-12);
  const { pose } = target(X4);
  // The reconstructed shoulder axis, not only the angles.
  assert.ok(
    angle(apply(matrixFromQuaternion(pose.torso), SHOULDER_AXIS), shoulder) <
      1e-12,
  );
  assert.ok(angle(apply(rotationY(X4_PHI), SHOULDER_AXIS), shoulder) < 1e-12);
  assertReconstructs(pose, X4);
});

test("X5/X9: back-facing and label-swapped shoulders are rejected at validation", () => {
  assert.ok(X5.shoulderLine.x < 0);
  assert.equal(accepts(X5), false);
  const swapped = partsFromJoints(swapLabels(X6_JOINTS));
  assert.ok(swapped.shoulderLine.x < 0);
  assert.equal(accepts(swapped), false);
  // Defensive local handling never turns the torso's back to the viewer.
  const local = target({ shoulderLine: X5.shoulderLine });
  assert.equal(local.usable.torso, false);
  assertNeutral(local.pose, 0);
});

test("X6: asymmetric raised left arm with depth and combined torso yaw and roll", () => {
  assert.ok(accepts(X6));
  const { yaw, roll } = computeTorsoOrientation(vec(X6.shoulderLine));
  assert.ok(Math.abs(yaw) > 0.05 && Math.abs(roll) > 0.05);
  assertReconstructs(target(X6).pose, X6);
});

test("X7/PM1: shoulder mirroring is (x, -y, -z) and equals the mirrored scene", () => {
  const mirrored = mirrorUpperBodyParts(X6);
  const scene = partsFromJoints(mirrorScene(X6_JOINTS));
  for (const part of PARTS) {
    assert.ok(angle(vec(mirrored[part]), vec(scene[part])) < 1e-12, part);
  }
  const { x, y, z } = X6.shoulderLine;
  assert.deepEqual(vec(mirrored.shoulderLine), [x, -y, -z]);
  assert.ok(accepts(mirrored));
  // The limb rule applied to the shoulder line turns the avatar around.
  assert.equal(accepts({ ...mirrored, shoulderLine: { x: -x, y, z } }), false);

  // PM1: independently written expectation for P2's parts.
  assert.deepEqual(mirrorUpperBodyParts(P2_PARTS), {
    shoulderLine: { x: 1, y: -0, z: -0 },
    leftUpperArm: { x: 0.707107, y: -0.707107, z: 0 },
    leftForearm: { x: -0, y: 0, z: 1 },
    rightUpperArm: { x: -0, y: -1, z: 0 },
    rightForearm: { x: -0.707107, y: -0.707107, z: 0 },
  });
  assertReconstructs(target(mirrorUpperBodyParts(X6)).pose, scene);
});

test("X8: a mirrored capture is self-consistent and stays undetectable (documented limit)", () => {
  const capture = partsFromJoints(mirrorScene(X6_JOINTS));
  assert.ok(capture.shoulderLine.x > 0);
  assert.ok(accepts(capture));
  assert.equal(target(capture).usable.torso, true);
});

test("X10: partial observation keeps right-side segments neutral and unusable", () => {
  assert.deepEqual(Object.keys(X10), [
    "shoulderLine",
    "leftUpperArm",
    "leftForearm",
  ]);
  assert.ok(accepts(X10));
  const raised = {
    ...X10,
    leftUpperArm: dir([1, 0.2, 0]),
    leftForearm: dir([0.2, 1, 0.3]),
  };
  const { pose, usable } = target(raised);
  assert.deepEqual(usable, {
    torso: true,
    leftUpperArm: true,
    leftForearm: true,
    rightUpperArm: false,
    rightForearm: false,
  });
  assertReconstructs(pose, raised);
  const mirrored = mirrorUpperBodyParts(X10);
  assert.deepEqual(Object.keys(mirrored), [
    "shoulderLine",
    "rightUpperArm",
    "rightForearm",
  ]);
  assert.ok(accepts(mirrored));
});

test("X11: exact antiparallel targets rotate π about local +Z", () => {
  assert.deepEqual(shortestArcQuaternion(REST, [0, 1, 0]), [0, 0, 1, 0]);
  const up = {
    ...X1,
    leftUpperArm: dir([0, 1, 0]),
    rightUpperArm: dir([0, 1, 0]),
  };
  delete up.leftForearm;
  const { pose } = target(up);
  assert.deepEqual(pose.leftUpperArm, [0, 0, 1, 0]);
  assertReconstructs(pose, up, 1e-15);
  // With a yawed torso the local target is still antiparallel.
  const yawed = { ...up, shoulderLine: X4.shoulderLine };
  assertReconstructs(target(yawed).pose, yawed, 1e-12);
});

test("X12: near-antiparallel targets stay finite, normalized, and continuous", () => {
  const threshold = Math.acos(-ANTIPARALLEL_DOT_THRESHOLD);
  for (const epsilon of [
    1e-12,
    1e-9,
    1e-6,
    1e-4,
    1e-3,
    threshold * 0.999,
    threshold * 1.001,
    2e-3,
    1e-2,
    0.1,
  ]) {
    for (let k = 0; k < 16; k++) {
      const azimuth = (k * Math.PI) / 8;
      const goal = [
        Math.sin(epsilon) * Math.cos(azimuth),
        Math.cos(epsilon),
        Math.sin(epsilon) * Math.sin(azimuth),
      ];
      const q = shortestArcQuaternion(REST, goal);
      assert.ok(q.every(Number.isFinite) && Math.abs(norm(q) - 1) < 1e-12);
      const error = angle(apply(matrixFromQuaternion(q), REST), unit(goal));
      const fallback = dot(REST, unit(goal)) < ANTIPARALLEL_DOT_THRESHOLD;
      assert.ok(
        error <= (fallback ? epsilon + 1e-15 : 1e-9),
        `ε=${epsilon} error=${error}`,
      );
      assert.ok(error <= 1.5e-3);
    }
  }
  assert.deepEqual(shortestArcQuaternion(REST, REST), [0, 0, 0, 1]);
});

test("X13: degenerate vectors are rejected publicly and handled defensively", () => {
  assert.equal(accepts({ ...X1, leftUpperArm: { x: 0, y: 0, z: 0 } }), false);
  assert.equal(
    accepts({ ...X1, leftUpperArm: { x: 0, y: -0.5, z: 0 } }),
    false,
  );
  for (const bad of [
    { x: 0, y: 0, z: 0 },
    { x: Number.NaN, y: -1, z: 0 },
    { x: 0, y: Number.POSITIVE_INFINITY, z: 0 },
    { x: 1e-12, y: 0, z: 0 },
  ]) {
    const { pose, usable } = target({
      ...X2,
      leftUpperArm: bad,
      leftForearm: bad,
    });
    assert.equal(usable.leftUpperArm, false);
    assert.equal(usable.leftForearm, false);
    assertReconstructs(pose, {
      ...X2,
      leftUpperArm: undefined,
      leftForearm: undefined,
    });
    assert.equal(shortestArcQuaternion(REST, vec(bad)), null);
  }
  assert.equal(
    target({ shoulderLine: { x: 0, y: 1, z: 0 } }).usable.torso,
    false,
  );
});

test("X14: parent-local rotations under a rotated torso and articulated forearms", () => {
  assert.ok(accepts(X14));
  const { pose } = target(X14);
  assertReconstructs(pose, X14);
  // Forearm local rotation is relative to the upper arm, not absolute.
  const torso = matrixFromQuaternion(pose.torso);
  const upper = multiply(torso, matrixFromQuaternion(pose.leftUpperArm));
  const local = apply(matrixFromQuaternion(pose.leftForearm), REST);
  const expectedLocal = apply(
    [0, 1, 2].map((r) => [upper[0][r], upper[1][r], upper[2][r]]),
    vec(X14.leftForearm),
  );
  assert.ok(angle(local, expectedLocal) < 1e-9);
  assert.ok(angle(local, vec(X14.leftForearm)) > 0.5);
  // Applying the parent twice would not reconstruct the absolute direction.
  const doubled = apply(multiply(upper, upper), local);
  assert.ok(angle(doubled, vec(X14.leftForearm)) > 0.1);
});

test("missing shoulder with usable arms and missing forearm with usable upper arm", () => {
  const noShoulder = {
    leftUpperArm: dir([1, 1, 0.2]),
    leftForearm: dir([0, 1, 0.5]),
    rightUpperArm: dir([-1, -0.5, 0.4]),
  };
  const first = target(noShoulder);
  assert.equal(first.usable.torso, false);
  assert.equal(first.usable.rightForearm, false);
  assertNeutral(
    {
      torso: first.pose.torso,
      leftUpperArm: IDENTITY_Q,
      leftForearm: IDENTITY_Q,
      rightUpperArm: IDENTITY_Q,
      rightForearm: IDENTITY_Q,
    },
    0,
  );
  assertReconstructs(first.pose, noShoulder);
  const noForearm = {
    shoulderLine: X14.shoulderLine,
    leftUpperArm: dir([1, 0, 0]),
    rightUpperArm: dir([-0.3, 0.9, 0.3]),
  };
  const second = target(noForearm);
  assert.deepEqual(Object.values(second.usable), [
    true,
    true,
    false,
    true,
    false,
  ]);
  // Absent forearms target the §10.3 neutral absolute direction (0, -1, 0).
  assertReconstructs(second.pose, noForearm);
});

test("determinism, normalization, and finite rotations across the valid domain", () => {
  assert.deepEqual(target(X14), target(X14));
  let seed = 0x5eed;
  const random = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const sphere = () => {
    const z = 2 * random() - 1;
    const phi = 2 * Math.PI * random();
    const r = Math.sqrt(1 - z * z);
    return [r * Math.cos(phi), z, r * Math.sin(phi)];
  };
  const special = [
    [0, 1, 0],
    [0, -1, 0],
    [1, 0, 0],
    [-1, 0, 0],
    [0, 0, 1],
    [0, 0, -1],
  ];
  let maxError = 0;
  for (let index = 0; index < 20_000; index++) {
    let shoulder = sphere();
    shoulder[0] = Math.abs(shoulder[0]) || 1e-9;
    if (index % 997 === 0) shoulder = unit([1e-6, 1, 1e-6 * (index % 3)]);
    const parts = { shoulderLine: dir(shoulder) };
    for (const limb of LIMBS) {
      parts[limb] = dir(
        index % 13 === 0 ? special[(index + limb.length) % 6] : sphere(),
      );
    }
    if (index % 101 === 0) assert.ok(accepts(parts));
    const { pose, usable } = target(parts);
    assert.deepEqual(Object.values(usable), ALL_USABLE);
    assertNormalized(pose);
    const actual = forwardKinematics(pose);
    for (const part of PARTS) {
      const error = angle(actual[part], vec(parts[part]));
      maxError = Math.max(maxError, error);
      assert.ok(error <= 1.5e-3, `${index} ${part} ${error}`);
    }
    const mirrored = mirrorUpperBodyParts(parts);
    assert.deepEqual(mirrorUpperBodyParts(mirrored), parts);
  }
  for (let id = 1; id <= 1000; id++) {
    const { upperBody } = createDummyMotionFrameV2(id, {
      observationId: id,
      ageMs: 0,
    });
    assert.ok(parse(text({ ...v2(id, upperBody) }), -Infinity));
    assertReconstructs(target(upperBody.parts).pose, upperBody.parts);
  }
  assert.ok(maxError <= 1.5e-3);
});

test("mirroring is an involution preserving norms, hemisphere, dependencies, and partiality", () => {
  for (const parts of [
    X1,
    X2,
    X3,
    X4,
    X6,
    X10,
    X14,
    P2_PARTS,
    { shoulderLine: X6.shoulderLine },
    { rightUpperArm: X14.rightUpperArm, rightForearm: X14.rightForearm },
  ]) {
    const mirrored = mirrorUpperBodyParts(parts);
    assert.deepEqual(mirrorUpperBodyParts(mirrored), parts);
    assert.equal(Object.keys(mirrored).length, Object.keys(parts).length);
    for (const [name, value] of Object.entries(mirrored)) {
      assert.equal(
        norm(vec(value)),
        norm(
          vec(
            parts[
              name.replace(/^(left|right)/, (s) =>
                s === "left" ? "right" : "left",
              )
            ] ?? parts[name],
          ),
        ),
      );
    }
    if (parts.shoulderLine) assert.ok(mirrored.shoulderLine.x > 0);
    for (const side of ["left", "right"]) {
      if (mirrored[`${side}Forearm`]) assert.ok(mirrored[`${side}UpperArm`]);
    }
    assert.ok(accepts(mirrored));
  }
  // Asymmetric sides swap with the limb reflection M.
  const mirrored = mirrorUpperBodyParts(X14);
  assert.deepEqual(vec(mirrored.leftUpperArm), M(vec(X14.rightUpperArm)));
  assert.deepEqual(vec(mirrored.leftForearm), M(vec(X14.rightForearm)));
  assert.deepEqual(vec(mirrored.rightUpperArm), M(vec(X14.leftUpperArm)));
  assert.deepEqual(vec(mirrored.rightForearm), M(vec(X14.leftForearm)));
});

// ---------------------------------------------------------------------------
// P4 connection harness (fake WebSocket and injected monotonic clock).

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
    sockets,
    pending,
    runtime: {
      createWebSocket: (url) => {
        const socket = new FakeWebSocket(url);
        sockets.push(socket);
        return socket;
      },
      now: () => time,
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
      at(Math.max(time, timer.due));
      pending.delete(timer.handle);
      timer.callback();
    },
  };
}

function liveConnection(reconnectDelayMs = RECONNECT_DELAY_MS) {
  const sim = transport();
  const frames = [];
  const connection = createNativeMotionFrameConnection({
    runtime: sim.runtime,
    callbacks: {
      setLatestFrame: (frame) => frames.push(frame),
      setConnectionStatus: () => {},
    },
    url: NATIVE_MOTION_WS_URL,
    reconnectDelayMs,
    staleFrameTimeoutMs: NATIVE_FRAME_STALE_TIMEOUT_MS,
  });
  connection.start();
  sim.sockets[0].open();
  const presentation = new UpperBodyPresentation();
  let timestampMs = 0;
  let lastFrameMs = null;
  const socket = () => sim.sockets.at(-1);
  return {
    ...sim,
    connection,
    frames,
    presentation,
    socket,
    /** Delivers one frame at the current receipt time. */
    send: (upperBody, options) =>
      socket().receive(text(v2(++timestampMs, upperBody, options))),
    sendV1: () => socket().receive(text(v1(++timestampMs))),
    /** Evaluates P4 and the presentation at test time `t`. */
    render: (t) => {
      sim.at(t);
      return presentation.update(connection.readUpperBodySession(), t);
    },
    /** `render` as `DummyAvatar` calls it, with the time of the last frame. */
    renderFrame: (t) => {
      sim.at(t);
      const displayedMs = lastFrameMs ?? t;
      lastFrameMs = t;
      return presentation.update(
        connection.readUpperBodySession(),
        t,
        displayedMs,
      );
    },
  };
}

const TPOSE = {
  shoulderLine: dir([1, 0, 0]),
  leftUpperArm: dir([1, 0, 0]),
  leftForearm: dir([1, 0, 0]),
  rightUpperArm: dir([-1, 0, 0]),
  rightForearm: dir([-1, 0, 0]),
};
const targetPose = (parts) => target(parts).pose;
const poseDistance = (a, b) =>
  Math.max(...JOINTS.map((joint) => quaternionAngle(a[joint], b[joint])));
const NEUTRAL_POSE = targetPose(null);

/** Displayed progress along the slerp from `from` to `to`, in [0, 1]. */
const progressBetween = (pose, from, to) => {
  const total = poseDistance(from, to);
  return 1 - poseDistance(pose, to) / total;
};
const smoothstep = (s) => s * s * (3 - 2 * s);

test("presentation constants are finite, bounded presentation durations", () => {
  assert.equal(UPPER_BODY_TRACKING_BLEND_MS, 100);
  assert.equal(UPPER_BODY_NEUTRAL_BLEND_MS, 100);
});

test("1/2: v1 keeps the body neutral; a valid v2 observation is reconstructed", () => {
  const legacy = liveConnection();
  legacy.sendV1();
  assert.deepEqual(legacy.frames.at(-1), v1(1));
  for (const t of [0, 50, 100, 1000]) {
    const frame = legacy.render(t);
    assert.deepEqual(usableOf(frame), NONE_USABLE);
    assertNeutral(frame.pose, 0);
  }
  assert.equal(legacy.connection.readUpperBodySession().body, null);

  const sim = liveConnection();
  sim.send(observedBody(7, X6));
  assert.deepEqual(usableOf(sim.render(0)), ALL_USABLE);
  assertReconstructs(sim.render(UPPER_BODY_TRACKING_BLEND_MS).pose, X6);
});

test("3: Face Lost does not suppress a valid independent body", () => {
  const sim = liveConnection();
  sim.send(observedBody(7, X6), { lost: true });
  assert.equal(sim.frames.at(-1).tracking.status, "lost");
  assert.deepEqual(usableOf(sim.render(0)), ALL_USABLE);
  assertReconstructs(sim.render(100).pose, X6);
});

test("4: partial body targets missing parts at neutral immediately, without reuse", () => {
  const sim = liveConnection();
  sim.send(observedBody(7, TPOSE));
  sim.render(0);
  assertReconstructs(sim.render(100).pose, TPOSE);
  const partial = {
    shoulderLine: TPOSE.shoulderLine,
    leftUpperArm: X6.leftUpperArm,
    leftForearm: X6.leftForearm,
  };
  sim.at(150);
  sim.send(observedBody(8, partial));
  const first = sim.render(150);
  assert.deepEqual(usableOf(first), [true, true, true, false, false]);
  const final = sim.render(250).pose;
  assertReconstructs(final, partial);
  assert.ok(quaternionAngle(final.rightUpperArm, IDENTITY_Q) === 0);
});

test("5/6: a new observation starts one transition; same-id repeats never restart it", () => {
  const samples = [0, 10, 25, 50, 75, 99, 100, 140];
  const run = (repeat) => {
    const sim = liveConnection();
    sim.send(observedBody(7, X14, 0));
    return samples.map((t) => {
      sim.at(t);
      if (repeat && t > 0 && t <= 100) sim.send(observedBody(7, X14, t));
      return structuredClone(sim.render(t).pose);
    });
  };
  const single = run(false);
  const repeated = run(true);
  assert.deepEqual(repeated, single);
  const goal = targetPose(X14);
  samples.forEach((t, index) => {
    const expected = smoothstep(Math.min(1, t / UPPER_BODY_TRACKING_BLEND_MS));
    assert.ok(
      Math.abs(progressBetween(single[index], NEUTRAL_POSE, goal) - expected) <
        1e-9,
      `t=${t}`,
    );
  });
  assert.ok(poseDistance(single[5], goal) > 0);
  assertReconstructs(single[6], X14);
});

test("7: same-id recovery before expiry retargets on the original timeline", () => {
  // Recovery after the original transition finished returns at once.
  const late = liveConnection();
  late.send(observedBody(7, X14, 0));
  late.render(0);
  late.render(100);
  late.at(200);
  late.send({ state: "unobserved" });
  const invalid = late.render(200);
  assert.deepEqual(usableOf(invalid), NONE_USABLE);
  assert.ok(
    progressBetween(late.render(250).pose, targetPose(X14), NEUTRAL_POSE) > 0.4,
  );
  late.at(260);
  late.send(observedBody(7, X14, 260));
  const recovered = late.render(260);
  assert.deepEqual(usableOf(recovered), ALL_USABLE);
  assertReconstructs(recovered.pose, X14);
  // Recovery does not extend the P4 deadline of 400 ms.
  assert.deepEqual(usableOf(late.render(400)), ALL_USABLE);
  assert.deepEqual(usableOf(late.render(400.000001)), NONE_USABLE);

  // Recovery inside the original transition completes at its original end.
  const early = liveConnection();
  early.send(observedBody(7, X14, 0));
  early.render(0);
  early.render(30);
  early.at(40);
  early.send({ state: "unobserved" });
  early.render(40);
  early.at(60);
  early.send(observedBody(7, X14, 60));
  early.render(60);
  assert.ok(poseDistance(early.render(99).pose, targetPose(X14)) > 0);
  assertReconstructs(early.render(100).pose, X14);
});

test("8/16/17: expired same-id repeat stays neutral; neutral blending is not extended", () => {
  const sim = liveConnection();
  sim.send(observedBody(7, X14, 100));
  sim.render(0);
  sim.render(100);
  sim.at(250);
  sim.send({ state: "unobserved" });
  assert.deepEqual(usableOf(sim.render(250)), NONE_USABLE);
  sim.at(320);
  sim.send(observedBody(7, X14, 380));
  assert.deepEqual(usableOf(sim.render(320)), NONE_USABLE);
  for (const t of [330, 340]) {
    sim.at(t);
    sim.send({ state: "unobserved" });
    sim.render(t);
  }
  assert.ok(poseDistance(sim.render(349.9).pose, NEUTRAL_POSE) > 0);
  assertNeutral(sim.render(250 + UPPER_BODY_NEUTRAL_BLEND_MS).pose, 0);
  sim.at(400);
  sim.send({ state: "failed" });
  assertNeutral(sim.render(400).pose, 0);
});

test("9/10: lower ids cannot resurrect a target; no_detection supersedes it", () => {
  const sim = liveConnection();
  sim.send(observedBody(7, TPOSE));
  sim.render(0);
  sim.at(10);
  sim.send(observedBody(8, X14));
  sim.render(10);
  assertReconstructs(sim.render(110).pose, X14);
  for (const [id, t] of [
    [6, 120],
    [7, 130],
  ]) {
    sim.at(t);
    sim.send(observedBody(id, TPOSE, 0));
    assert.deepEqual(usableOf(sim.render(t)), NONE_USABLE);
  }
  assertNeutral(sim.render(220).pose, 0);

  const superseded = liveConnection();
  superseded.send(observedBody(7, X14));
  superseded.render(0);
  superseded.render(100);
  superseded.at(150);
  superseded.send({ state: "no_detection", observationId: 8, ageMs: 0 });
  assert.deepEqual(usableOf(superseded.render(150)), NONE_USABLE);
  assertNeutral(superseded.render(250).pose, 0);
});

test("11: failed cancels the tracking target and stays terminal through P4", () => {
  const sim = liveConnection();
  sim.send(observedBody(7, X14));
  sim.render(0);
  sim.at(50);
  sim.send({ state: "failed" });
  assert.deepEqual(usableOf(sim.render(50)), NONE_USABLE);
  sim.at(60);
  sim.send(observedBody(9, X6));
  assert.equal(sim.frames.at(-1).timestampMs, 3);
  assert.deepEqual(sim.connection.readUpperBodySession().body, {
    state: "failed",
  });
  assert.deepEqual(usableOf(sim.render(60)), NONE_USABLE);
  assertNeutral(sim.render(150).pose, 0);
});

test("12/13/14: exact deadline usable, neutral at the first later evaluation, without messages", () => {
  const sim = liveConnection();
  sim.send(observedBody(7, X14, 100));
  const received = sim.frames.length;
  sim.render(0);
  assertReconstructs(sim.render(300).pose, X14);
  assert.deepEqual(usableOf(sim.render(300)), ALL_USABLE);
  const expired = sim.render(300.000001);
  assert.deepEqual(usableOf(expired), NONE_USABLE);
  assertReconstructs(expired.pose, X14);
  assert.ok(
    Math.abs(
      progressBetween(
        sim.render(350.000001).pose,
        targetPose(X14),
        NEUTRAL_POSE,
      ) - 0.5,
    ) < 1e-6,
  );
  assertNeutral(sim.render(400.000001).pose, 0);
  assert.equal(sim.frames.length, received);
});

test("15: expiry during an active tracking transition blends to neutral at once", () => {
  const sim = liveConnection();
  sim.send(observedBody(7, X14, 350));
  sim.render(0);
  sim.render(25);
  const atDeadline = sim.render(50);
  assert.deepEqual(usableOf(atDeadline), ALL_USABLE);
  const middle = structuredClone(atDeadline.pose);
  assert.deepEqual(usableOf(sim.render(50.000001)), NONE_USABLE);
  let previous = poseDistance(middle, NEUTRAL_POSE);
  for (const t of [60, 80, 100, 120, 140]) {
    const distance = poseDistance(sim.render(t).pose, NEUTRAL_POSE);
    assert.ok(distance <= previous + 1e-12);
    previous = distance;
  }
  assertNeutral(sim.render(150.000001).pose, 0);
});

test("18: reconnect with the same observation id and no intermediate render", () => {
  const sim = liveConnection(100);
  sim.send(observedBody(7, TPOSE));
  sim.render(0);
  const before = sim.connection.readUpperBodySession().connection;
  assertReconstructs(sim.render(100).pose, TPOSE);
  sim.at(150);
  sim.socket().close();
  sim.fire(sim.timer(100));
  sim.socket().open();
  sim.send(observedBody(7, X14));
  const session = sim.connection.readUpperBodySession();
  assert.notEqual(session.connection, before);
  assert.equal(session.body.observationId, 7);
  const first = sim.render(250);
  assertReconstructs(first.pose, TPOSE);
  assert.deepEqual(usableOf(first), ALL_USABLE);
  assert.ok(
    Math.abs(
      progressBetween(
        sim.render(300).pose,
        targetPose(TPOSE),
        targetPose(X14),
      ) - 0.5,
    ) < 1e-9,
  );
  assertReconstructs(sim.render(350).pose, X14);
});

test("P4-N04: identity is opaque, stable per socket, and new for every connection", () => {
  const sim = liveConnection(100);
  assert.equal(sim.connection.readUpperBodySession().body, null);
  sim.send(observedBody(7, X6));
  const first = sim.connection.readUpperBodySession();
  assert.deepEqual(Object.keys(first), ["connection", "body"]);
  assert.equal(Reflect.ownKeys(first.connection).length, 0);
  assert.ok(Object.isFrozen(first.connection));
  assert.notEqual(first.connection, sim.socket());
  assert.equal(
    sim.connection.readUpperBodySession().connection,
    first.connection,
  );
  assert.deepEqual(sim.connection.readUpperBody(), first.body);
  sim.socket().close();
  assert.equal(sim.connection.readUpperBodySession(), null);
  const seen = new Set([first.connection]);
  for (let index = 0; index < 50; index++) {
    sim.fire(sim.timer(100));
    sim.socket().open();
    const identity = sim.connection.readUpperBodySession().connection;
    assert.ok(!seen.has(identity));
    seen.add(identity);
    sim.socket().close();
  }
  sim.connection.stop();
  assert.equal(sim.connection.readUpperBodySession(), null);
});

// ---------------------------------------------------------------------------
// Fake React / R3F rendering of the production hook and DummyAvatar.

function mountNativeHook(t, sim) {
  const savedWindow = globalThis.window;
  const savedWebSocket = globalThis.WebSocket;
  globalThis.window = sim.runtime;
  // The browser runtime constructs sockets; route them to the fake transport.
  globalThis.WebSocket = class extends FakeWebSocket {
    constructor(url) {
      super(url);
      sim.sockets.push(this);
    }
  };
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
  const hooks = {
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
    useCallback: (callback) => callback,
    useEffect(setup, nextDeps) {
      if (
        deps === undefined ||
        nextDeps.some((value, index) => value !== deps[index])
      ) {
        deps = nextDeps;
        effect = setup;
      }
    },
  };
  return {
    render(enabled) {
      installHooks(hooks);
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

function expand(element) {
  if (element === null || element === undefined || element === false) return [];
  if (Array.isArray(element)) return element.flatMap(expand);
  if (typeof element.type === "function")
    return expand(element.type(element.props));
  const { children, ...props } = element.props ?? {};
  return [{ type: element.type, props, children: expand(children) }];
}

function mountAvatar(initialProps) {
  const slots = [];
  let cursor = 0;
  let frameCallback = null;
  let mounted = true;
  const hooks = {
    useState(initial) {
      const index = cursor++;
      if (!(index in slots))
        slots[index] = typeof initial === "function" ? initial() : initial;
      return [
        slots[index],
        (value) => {
          assert.ok(mounted, "unmounted avatar published state");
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
    useCallback: (callback) => callback,
    useEffect() {},
  };
  const avatar = {
    render(props) {
      installHooks(hooks);
      installFrame((callback) => {
        frameCallback = callback;
      });
      cursor = 0;
      const [root] = expand(DummyAvatar(props));
      return root;
    },
    frame() {
      assert.ok(mounted && typeof frameCallback === "function");
      frameCallback();
    },
    unmount() {
      mounted = false;
      frameCallback = null;
    },
  };
  avatar.render(initialProps);
  return avatar;
}

/** World transforms of every node, composed from the rendered props. */
function worldNodes(root) {
  const nodes = [];
  const visit = (node, parent, ancestors) => {
    let local = IDENTITY;
    if (node.props.quaternion)
      local = matrixFromQuaternion(node.props.quaternion);
    if (node.props.rotation) local = eulerXYZ(node.props.rotation);
    const position = node.props.position ?? [0, 0, 0];
    const world = {
      node,
      ancestors,
      rotation: multiply(parent.rotation, local),
      position: parent.position.map(
        (value, index) => value + apply(parent.rotation, position)[index],
      ),
    };
    nodes.push(world);
    for (const child of node.children)
      visit(child, world, [...ancestors, node]);
  };
  visit(root, { rotation: IDENTITY, position: [0, 0, 0] }, []);
  return nodes;
}
const named = (nodes, name) => {
  const found = nodes.filter((entry) => entry.node.props.name === name);
  assert.equal(found.length, 1, name);
  return found[0];
};

/** Absolute segment directions measured from rendered joint positions. */
function renderedDirections(root) {
  const nodes = worldNodes(root);
  const result = {
    shoulderLine: unit(
      sub(
        named(nodes, "left-shoulder").position,
        named(nodes, "right-shoulder").position,
      ),
    ),
  };
  for (const side of ["left", "right"]) {
    const shoulder = named(nodes, `${side}-shoulder`).position;
    const elbow = named(nodes, `${side}-elbow`).position;
    const forearm = named(nodes, `${side}-forearm`);
    const mesh = worldNodes(forearm.node)[1];
    result[`${side}UpperArm`] = unit(sub(elbow, shoulder));
    result[`${side}Forearm`] = unit(
      apply(forearm.rotation, mesh.node.props.position),
    );
  }
  return result;
}

function assertRenderedReconstructs(root, parts, tolerance = 1e-9) {
  const actual = renderedDirections(root);
  for (const part of PARTS) {
    const expected = parts[part] ? unit(vec(parts[part])) : NEUTRAL[part];
    assert.ok(angle(actual[part], expected) <= tolerance, `${part} rendered`);
  }
}

const motionOf = (
  trackingStatus = "tracking",
  headRotation = [0.1, -0.2, 0.3],
) => ({
  trackingStatus,
  confidence: 0.8,
  rootPosition: [0.4, -0.1, 0.2],
  headRotation,
  eyeOpen: { left: 0.7, right: 0.9 },
  gaze: [0.2, -0.1],
  mouth: { open: 0.3, smile: 0.4 },
});

const headOf = (root) => root.children.find((child) => child.props.rotation);
const torsoOf = (root) =>
  root.children.find((child) => child.props.name === "torso");

test("integration: the rendered primitive avatar consumes P4 at every frame", (t) => {
  const sim = liveConnection();
  t.mock.method(performance, "now", () => sim.now());
  let reads = 0;
  const reader = () => {
    reads++;
    return sim.connection.readUpperBodySession();
  };
  const props = { motion: motionOf(), readUpperBodySession: reader };
  const avatar = mountAvatar(props);
  let root = avatar.render(props);
  assertRenderedReconstructs(root, {});
  sim.send(observedBody(7, X14, 100));
  for (const now of [0, 50, 100, 200, 300]) {
    sim.at(now);
    avatar.frame();
  }
  assert.equal(reads, 5);
  root = avatar.render(props);
  assertRenderedReconstructs(root, X14);
  // Expiry with no message: the next rendered frame targets neutral.
  sim.at(400.000001);
  avatar.frame();
  sim.at(500.000001);
  avatar.frame();
  assertRenderedReconstructs(avatar.render(props), {});
  assert.equal(reads, 7);
});

test("integration: hierarchy, anatomical sides, unchanged head, and Face independence", (t) => {
  const sim = liveConnection();
  t.mock.method(performance, "now", () => sim.now());
  const reader = () => sim.connection.readUpperBodySession();
  sim.send(observedBody(7, X14, 0));
  const avatar = mountAvatar({
    motion: motionOf(),
    readUpperBodySession: reader,
  });
  avatar.frame();
  sim.at(100);
  avatar.frame();

  const tracking = avatar.render({
    motion: motionOf("tracking"),
    readUpperBodySession: reader,
  });
  const lost = avatar.render({
    motion: motionOf("lost"),
    readUpperBodySession: reader,
  });
  const notStarted = avatar.render({
    motion: motionOf("not_started"),
    readUpperBodySession: reader,
  });
  assert.deepEqual(torsoOf(lost), torsoOf(tracking));
  assert.deepEqual(torsoOf(notStarted), torsoOf(tracking));
  assertRenderedReconstructs(tracking, X14);

  // Frames rendered while the Face is lost or not started still articulate.
  for (const status of ["lost", "not_started"]) {
    const faceless = mountAvatar({
      motion: motionOf(status),
      readUpperBodySession: reader,
    });
    faceless.frame();
    sim.at(sim.now() + 100);
    faceless.frame();
    assertRenderedReconstructs(
      faceless.render({
        motion: motionOf(status),
        readUpperBodySession: reader,
      }),
      X14,
    );
  }

  // Root -> [torso -> arms, head]; the head is never under the torso.
  assert.deepEqual(tracking.props.position, [0.4, -0.1, 0.2]);
  const head = headOf(tracking);
  assert.deepEqual(head.props.rotation, [0.1, -0.2, 0.3]);
  const nodes = worldNodes(tracking);
  for (const name of [
    "left-upper-arm",
    "left-forearm",
    "right-upper-arm",
    "right-forearm",
  ]) {
    assert.ok(
      named(nodes, name).ancestors.some((node) => node.props.name === "torso"),
    );
  }
  assert.ok(
    named(nodes, "left-forearm").ancestors.some(
      (node) => node.props.name === "left-upper-arm",
    ),
  );
  assert.ok(
    named(nodes, "right-forearm").ancestors.some(
      (node) => node.props.name === "right-upper-arm",
    ),
  );
  assert.ok(
    !nodes
      .find((entry) => entry.node === head)
      .ancestors.some((node) => node.props.name === "torso"),
  );

  const neutral = mountAvatar({
    motion: motionOf("tracking"),
    readUpperBodySession: null,
  }).render({ motion: motionOf("tracking"), readUpperBodySession: null });
  assert.deepEqual(headOf(neutral), head);
  // Primitive anatomical left shoulder is on +X; the torso keeps its geometry.
  const neutralNodes = worldNodes(neutral);
  assert.ok(
    named(neutralNodes, "left-shoulder").position[0] >
      named(neutralNodes, "right-shoulder").position[0],
  );
  const torso = torsoOf(neutral);
  assert.deepEqual(torso.props.position, [0, -1.15, 0]);
  assert.deepEqual(torso.children[0].props.scale, [0.9, 1.35, 0.45]);
  assert.equal(torso.children[0].props.position, undefined);
  assert.deepEqual(torso.props.quaternion, [0, 0, 0, 1]);
});

// ---------------------------------------------------------------------------
// Render cadence against observation cadence. Every stream below is synthetic.

/** Both arms swing together between hanging and horizontal, once per 2 s. */
const SWING_PERIOD_MS = 2000;
const swingAngle = (t) =>
  (Math.PI / 4) * (1 - Math.cos((2 * Math.PI * t) / SWING_PERIOD_MS));
const swingParts = (t) => {
  const phi = swingAngle(t);
  const segment = (sideSign) =>
    dir([sideSign * Math.sin(phi), -Math.cos(phi), 0]);
  return {
    shoulderLine: dir([1, 0, 0]),
    leftUpperArm: segment(1),
    leftForearm: segment(1),
    rightUpperArm: segment(-1),
    rightForearm: segment(-1),
  };
};

/**
 * Drives the production P4 connection and presentation with a synthetic
 * producer: one MotionFrame at every time in `frameTimes`, and a new
 * observation, captured `latencyMs` earlier, at most every `observationMs`.
 */
function playStream({
  frameTimes,
  observationMs = 0,
  latencyMs = 100,
  renderMs,
  durationMs = 6000,
  bodyOf = (id, parts, ageMs) => observedBody(id, parts, ageMs),
}) {
  const sim = liveConnection();
  const renders = [];
  let id = 0;
  let capturedAt = 0;
  let nextObservationAt = 0;
  let index = 0;
  for (let t = 0; t <= durationMs; t += renderMs) {
    for (; index < frameTimes.length && frameTimes[index] <= t; index++) {
      const now = frameTimes[index];
      sim.at(now);
      if (now >= nextObservationAt) {
        id++;
        capturedAt = now - latencyMs;
        nextObservationAt = now + observationMs;
      }
      const ageMs = Math.floor(now - capturedAt);
      sim.send(
        ageMs > 400
          ? { state: "unobserved" }
          : bodyOf(id, swingParts(capturedAt), ageMs),
      );
    }
    const frame = structuredClone(sim.renderFrame(t));
    renders.push({
      t,
      body: sim.connection.readUpperBody(),
      pose: frame.pose,
      usable: frame.usable,
      left: quaternionAngle(frame.pose.leftUpperArm, IDENTITY_Q),
      right: quaternionAngle(frame.pose.rightUpperArm, IDENTITY_Q),
    });
  }
  return renders;
}
const every = (intervalMs, durationMs = 6000) =>
  Array.from(
    { length: Math.floor(durationMs / intervalMs) + 1 },
    (_, index) => index * intervalMs,
  );
/** Joint rotation in degrees; `quaternionAngle` is half the rotation angle. */
const rotationDegrees = (halfAngle) => (2 * halfAngle * 180) / Math.PI;
/** Range of a joint's rotation after the first swing, in degrees. */
const travel = (renders, side) => {
  const angles = renders
    .filter(({ t }) => t >= SWING_PERIOD_MS)
    .map((entry) => rotationDegrees(entry[side]));
  return Math.max(...angles) - Math.min(...angles);
};

test("cadence: arms follow fresh observations however often frames are rendered", () => {
  for (const [name, frameMs, observationMs] of [
    ["about 12 frames per second", 85, 0],
    ["10 frames per second", 100, 0],
    ["30 frames per second", 1000 / 30, 0],
    ["30 frames per second with repeated observations", 1000 / 30, 85],
    ["60 frames per second with repeated observations", 1000 / 60, 60],
  ]) {
    for (const renderMs of [1000 / 60, 1000 / 30, 50, 85, 100, 125]) {
      const renders = playStream({
        frameTimes: every(frameMs),
        observationMs,
        renderMs,
      });
      for (const side of ["left", "right"]) {
        const range = travel(renders, side);
        assert.ok(
          range > 60,
          `${name}, rendered every ${renderMs.toFixed(1)} ms: ${side} arm moved ${range.toFixed(1)} of 90 degrees`,
        );
      }
    }
  }
});

test("cadence: irregular arrivals and short validity windows still move the arms", () => {
  // Deterministic arrival gaps of 25 to 145 ms, 85 ms on average.
  const gaps = [85, 25, 145, 60, 110, 40, 130, 85];
  const frameTimes = [0];
  while (frameTimes.at(-1) < 6000)
    frameTimes.push(
      frameTimes.at(-1) + gaps[(frameTimes.length - 1) % gaps.length],
    );
  for (const [latencyMs, minimumDegrees] of [
    [100, 60],
    // 50 ms remain of each observation, so the arms often return to neutral.
    [350, 25],
  ]) {
    for (const renderMs of [1000 / 60, 1000 / 30, 100, 125]) {
      const renders = playStream({ frameTimes, latencyMs, renderMs });
      assert.ok(
        travel(renders, "left") > minimumDegrees,
        `latency ${latencyMs}, rendered every ${renderMs.toFixed(1)} ms: ${travel(renders, "left").toFixed(1)} degrees`,
      );
    }
  }
});

test("cadence: mixed states and independently missing arms show only current parts", () => {
  // The body of each synthetic observation, by its id.
  const cycle = [
    (id, parts, ageMs) => observedBody(id, parts, ageMs),
    (id, { leftUpperArm: _upper, leftForearm: _fore, ...parts }, ageMs) =>
      observedBody(id, parts, ageMs),
    (id, { rightUpperArm: _upper, rightForearm: _fore, ...parts }, ageMs) =>
      observedBody(id, parts, ageMs),
    (id, { leftForearm: _fore, ...parts }, ageMs) =>
      observedBody(id, parts, ageMs),
    (id, { shoulderLine }, ageMs) => observedBody(id, { shoulderLine }, ageMs),
    (id, _parts, ageMs) => ({
      state: "no_detection",
      observationId: id,
      ageMs,
    }),
    () => ({ state: "unobserved" }),
  ];
  const bodyOf = (id, parts, ageMs) =>
    cycle[id % cycle.length](id, parts, ageMs);
  for (const renderMs of [1000 / 60, 1000 / 30, 85, 100, 125]) {
    const renders = playStream({
      frameTimes: every(85, 12_000),
      durationMs: 12_000,
      renderMs,
      bodyOf,
    });
    for (const { t, body, pose, usable } of renders) {
      const parts = body?.parts ?? {};
      assert.deepEqual(
        JOINTS.map((joint) => usable[joint]),
        PARTS.map((part) => part in parts),
      );
      // With a blend duration between frames, exactly the current parts.
      if (renderMs >= 100 && t > 0) assertReconstructs(pose, parts);
    }
    for (const side of ["left", "right"])
      assert.ok(
        travel(renders, side) > 60,
        `rendered every ${renderMs.toFixed(1)} ms: ${side} arm moved ${travel(renders, side).toFixed(1)} of 90 degrees`,
      );
  }
});

test("cadence: an observation per rendered frame advances the blend and never overshoots", () => {
  const sim = liveConnection();
  sim.send(observedBody(1, TPOSE));
  assertNeutral(sim.renderFrame(0).pose, 0);
  // The same target under a new id at every rendered frame: the elapsed time
  // is kept, so each frame covers its share of the remaining distance.
  let remaining = poseDistance(NEUTRAL_POSE, targetPose(TPOSE));
  for (let frame = 1; frame <= 8; frame++) {
    const t = frame * 40;
    sim.at(t);
    sim.send(observedBody(frame + 1, TPOSE));
    const distance = poseDistance(sim.renderFrame(t).pose, targetPose(TPOSE));
    assert.ok(
      Math.abs(distance - remaining * (1 - smoothstep(0.4))) < 1e-9,
      `frame ${frame}`,
    );
    remaining = distance;
  }
  // A blend ends one blend duration after the last frame with the old pose.
  const settled = liveConnection();
  settled.send(observedBody(1, TPOSE));
  settled.renderFrame(0);
  settled.renderFrame(100);
  settled.at(116);
  settled.send(observedBody(2, X14));
  assert.ok(
    Math.abs(
      progressBetween(
        settled.renderFrame(116).pose,
        targetPose(TPOSE),
        targetPose(X14),
      ) - smoothstep(0.16),
    ) < 1e-9,
  );
  assert.ok(poseDistance(settled.renderFrame(199).pose, targetPose(X14)) > 0);
  assertReconstructs(settled.renderFrame(200).pose, X14);
  // From a full blend duration per frame on, the current target is displayed.
  sim.at(420);
  sim.send(observedBody(20, X6));
  sim.renderFrame(420);
  sim.at(520);
  sim.send(observedBody(21, X14));
  assertReconstructs(sim.renderFrame(520).pose, X14);
});

test("cadence: a replaced blend keeps no superseded or expired target", () => {
  // The arms alternate between present and missing at every rendered frame.
  const sim = liveConnection();
  const { shoulderLine } = TPOSE;
  for (let frame = 0; frame < 10; frame++) {
    const t = frame * 100;
    const present = frame % 2 === 0;
    sim.at(t);
    sim.send(observedBody(frame + 1, present ? TPOSE : { shoulderLine }));
    const { pose, usable } = sim.renderFrame(t);
    assert.equal(usable.leftUpperArm, present);
    if (frame > 0) assertReconstructs(pose, present ? TPOSE : { shoulderLine });
  }
  // Each observation expires before the next rendered frame.
  const expiring = liveConnection();
  for (let frame = 0; frame < 10; frame++) {
    expiring.at(frame * 200);
    expiring.send(observedBody(frame + 1, TPOSE, 350));
    const shown = expiring.renderFrame(frame * 200);
    assert.deepEqual(usableOf(shown), ALL_USABLE);
    if (frame > 0) assertReconstructs(shown.pose, TPOSE);
    const after = expiring.renderFrame(frame * 200 + 100);
    assert.deepEqual(usableOf(after), NONE_USABLE);
    assertNeutral(after.pose, 0);
  }
  // A terminal failure that replaces such a blend is neutral and stays so.
  const failing = liveConnection();
  for (const id of [1, 2]) {
    failing.at(id * 100);
    failing.send(observedBody(id, TPOSE));
    failing.renderFrame(id * 100);
  }
  failing.at(300);
  failing.send({ state: "failed" });
  assertNeutral(failing.renderFrame(300).pose, 0);
  failing.at(400);
  failing.send(observedBody(3, TPOSE));
  assert.deepEqual(usableOf(failing.renderFrame(400)), NONE_USABLE);
  assertNeutral(failing.renderFrame(500).pose, 0);
});

test("cadence: stop, restart, and schema changes keep sessions apart", () => {
  const sim = liveConnection(100);
  const reconnect = () => {
    sim.fire(sim.timer(100));
    sim.socket().open();
  };
  for (const id of [1, 2, 3, 4]) {
    sim.at(id * 100);
    sim.send(observedBody(id, TPOSE));
    sim.renderFrame(id * 100);
  }
  assertReconstructs(sim.renderFrame(400).pose, TPOSE);
  // Restart between two rendered frames: the same id is a new observation.
  sim.socket().close();
  reconnect();
  sim.send(observedBody(4, X14));
  const restarted = sim.renderFrame(500);
  assert.deepEqual(usableOf(restarted), ALL_USABLE);
  assertReconstructs(restarted.pose, X14);
  // Stopped: neutral from the next rendered frame on.
  sim.socket().close();
  const stopped = sim.renderFrame(600);
  assert.deepEqual(usableOf(stopped), NONE_USABLE);
  assertNeutral(stopped.pose, 0);
  // A v1 session has no body, and a v2 session after it starts afresh.
  reconnect();
  sim.sendV1();
  assert.deepEqual(usableOf(sim.renderFrame(700)), NONE_USABLE);
  assertNeutral(sim.renderFrame(800).pose, 0);
  sim.socket().close();
  reconnect();
  sim.send(observedBody(4, TPOSE));
  assertReconstructs(sim.renderFrame(900).pose, TPOSE);
});

test("integration: the rendered avatar follows one new observation per rendered frame", (t) => {
  const sim = liveConnection();
  t.mock.method(performance, "now", () => sim.now());
  const props = {
    motion: motionOf(),
    readUpperBodySession: () => sim.connection.readUpperBodySession(),
  };
  const avatar = mountAvatar(props);
  for (let frame = 0; frame <= 20; frame++) {
    const now = frame * 100;
    sim.at(now);
    sim.send(observedBody(frame + 1, swingParts(now)));
    avatar.frame();
    if (frame > 0)
      assertRenderedReconstructs(avatar.render(props), swingParts(now));
  }
});

test("19/20: source switch, enable toggle, unmount, and GLB switching reset ownership", (t) => {
  t.mock.method(Date, "now", () => 2_000_000);
  const sim = transport();
  t.mock.method(performance, "now", () => sim.now());
  const hook = mountNativeHook(t, sim);
  hook.render(true);
  hook.commitEffects();
  sim.sockets[0].open();
  sim.sockets[0].receive(text(v2(1, observedBody(7, X14))));
  let state = hook.render(true);
  const presentation = new UpperBodyPresentation();
  presentation.update(state.readUpperBodySession(), 0);
  sim.at(100);
  assertReconstructs(
    presentation.update(state.readUpperBodySession(), 100).pose,
    X14,
  );

  // Primitive -> GLB -> primitive: a remounted avatar starts from neutral.
  const reader = () => state.readUpperBodySession();
  const before = mountAvatar({
    motion: motionOf(),
    readUpperBodySession: reader,
  });
  before.frame();
  assertRenderedReconstructs(
    before.render({ motion: motionOf(), readUpperBodySession: reader }),
    {},
  );
  sim.at(200);
  before.frame();
  assertRenderedReconstructs(
    before.render({ motion: motionOf(), readUpperBodySession: reader }),
    X14,
  );
  before.unmount();
  const after = mountAvatar({
    motion: motionOf(),
    readUpperBodySession: reader,
  });
  after.frame();
  assertRenderedReconstructs(
    after.render({ motion: motionOf(), readUpperBodySession: reader }),
    {},
  );

  // Source switch / enable toggle: the disabled reader is null at once.
  const disabled = hook.render(false);
  assert.equal(disabled.readUpperBodySession(), null);
  hook.commitEffects();
  const off = presentation.update(disabled.readUpperBodySession(), 200);
  assert.deepEqual(usableOf(off), NONE_USABLE);
  assertNeutral(presentation.update(null, 300).pose, 0);

  // Re-enabled: a new connection with the same id starts a fresh transition.
  state = hook.render(true);
  hook.commitEffects();
  sim.sockets[1].open();
  sim.at(310);
  sim.sockets[1].receive(text(v2(1, observedBody(7, X14))));
  assertNeutral(presentation.update(state.readUpperBodySession(), 310).pose, 0);
  assertReconstructs(
    presentation.update(state.readUpperBodySession(), 410).pose,
    X14,
  );
  hook.unmount();
  assert.equal(state.readUpperBodySession(), null);
  assert.deepEqual(
    usableOf(presentation.update(state.readUpperBodySession(), 420)),
    NONE_USABLE,
  );

  // Expired before remount: a fresh avatar stays neutral.
  const expired = mountAvatar({
    motion: motionOf(),
    readUpperBodySession: reader,
  });
  expired.frame();
  sim.at(10_000);
  expired.frame();
  assertRenderedReconstructs(
    expired.render({ motion: motionOf(), readUpperBodySession: reader }),
    {},
  );
});

test("source contract: wiring, GLB independence, dummy v1 default, and registration", async () => {
  const read = (path) => readFile(new URL(path, repoUrl), "utf8");
  const [preview, glb, avatar, mapping, presentation, hook, pkg] =
    await Promise.all([
      read("apps/web-preview/src/components/AvatarPreview.tsx"),
      read("apps/web-preview/src/components/LoadedGlbAvatar.tsx"),
      read("apps/web-preview/src/components/DummyAvatar.tsx"),
      read("apps/web-preview/src/motion/mapMotionFrameToAvatar.ts"),
      read("apps/web-preview/src/motion/upperBodyPresentation.ts"),
      read("apps/web-preview/src/hooks/useNativeMotionFrame.ts"),
      read("apps/web-preview/package.json"),
    ]);
  assert.match(
    preview,
    /readUpperBodySession,\n\s+connectionStatus: nativeStatus,/,
  );
  assert.match(
    preview,
    /<DummyAvatar\s+motion=\{fallbackState\.renderedMotion\}\s+readUpperBodySession=\{\s*source === "native" \? readUpperBodySession : null\s*\}\s*\/>/,
  );
  assert.match(
    preview,
    /<LoadedGlbAvatar\s+motion=\{fallbackState\.renderedMotion\}\s+scene=\{localAvatarScene\}\s+uniformScale/,
  );
  assert.match(preview, /readUpperBodySession=\{readUpperBodySession\}/);
  assert.match(preview, /createDummyMotionFrame\(timestampMs\)/);
  for (const source of [preview, glb, avatar, mapping]) {
    assert.ok(!source.includes("createDummyMotionFrameV2"));
  }
  for (const needle of ["upperBody", "UpperBody", "quaternion"]) {
    assert.ok(!glb.includes(needle), `LoadedGlbAvatar must ignore ${needle}`);
    assert.ok(
      !mapping.includes(needle),
      `Face mapping must not reference ${needle}`,
    );
  }
  for (const needle of [
    "trackingStatus",
    "confidence",
    "tracking.status",
    "AvatarMotionState",
    "faceFollowing",
  ]) {
    assert.ok(
      !presentation.includes(needle),
      `presentation must not read ${needle}`,
    );
  }
  const frameBody = avatar.slice(
    avatar.indexOf("useFrame(() => {"),
    avatar.indexOf("});", avatar.indexOf("useFrame(() => {")),
  );
  assert.ok(
    frameBody.length > 0 && !frameBody.includes("motion"),
    "body evaluation must not depend on Face motion",
  );
  assert.match(
    avatar,
    /useFrame\(\(\) => \{[\s\S]*readUpperBodySession\?\.\(\)[\s\S]*performance\.now\(\)/,
  );
  assert.match(
    hook,
    /enabled \? \(connectionRef\.current\?\.readUpperBodySession\(\) \?\? null\) : null/,
  );
  const script = JSON.parse(pkg).scripts.test;
  assert.equal(
    script.split("check-web-preview-upper-body-mapping.mjs").length - 1,
    1,
  );
  assert.equal(
    script.split("check-web-preview-motionframe-v2-acceptance.mjs").length - 1,
    1,
  );
});
