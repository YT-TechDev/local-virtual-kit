import type { Direction3, UpperBodyParts } from "@lvk/motion-protocol";
import { act, createRoot, extend } from "@react-three/fiber";
import { createElement } from "react";
import * as THREE from "three";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { UpperBodyPresentation as ReferencePresentation } from "../../../web-preview/src/motion/upperBodyPresentation";
import fixture from "../../fixtures/motion-frames/native-v2-session.json";
import {
  NATIVE_RUNTIME_COMMANDS,
  createNativeRuntimeClient,
} from "../runtime/nativeRuntime";
import { createNativeSession } from "../runtime/nativeSession";
import {
  DEFAULT_CALIBRATION,
  DEFAULT_SETTINGS,
  type CalibrationSettings,
} from "../settings/types";
import { Character } from "./Character";
import { DEFAULT_ZOOM, type AvatarDriver } from "./types";

// The real `Character` in a React Three Fiber root without WebGL, and the
// real client and session in front of it. Only `invoke` and time are fake.

const ARM_REST = 0.16;
const LEFT_REST = { x: Math.sin(ARM_REST), y: -Math.cos(ARM_REST), z: 0 };
const RIGHT_REST = { ...LEFT_REST, x: -LEFT_REST.x };
const REST: Required<UpperBodyParts> = {
  shoulderLine: { x: 1, y: 0, z: 0 },
  leftUpperArm: LEFT_REST,
  leftForearm: LEFT_REST,
  rightUpperArm: RIGHT_REST,
  rightForearm: RIGHT_REST,
};

const unmounts: (() => Promise<void>)[] = [];

beforeAll(() => {
  extend(THREE as unknown as Parameters<typeof extend>[0]);
});

afterEach(async () => {
  for (const unmount of unmounts.splice(0)) await unmount();
  vi.unstubAllGlobals();
});

async function mount(
  initial: AvatarDriver,
  mode: "face" | "faceUpperBody",
  calibration: CalibrationSettings = DEFAULT_CALIBRATION,
) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const canvas = { addEventListener() {}, removeEventListener() {} };
  const gl = {
    domElement: canvas,
    shadowMap: {},
    xr: { addEventListener() {}, removeEventListener() {} },
    renderLists: { dispose() {} },
    setPixelRatio() {},
    setSize() {},
    render() {},
    forceContextLoss() {},
  };
  const root = createRoot(canvas as unknown as HTMLCanvasElement);
  await root.configure({
    gl: () => gl as unknown as THREE.WebGLRenderer,
    frameloop: "never",
    size: { width: 100, height: 100, top: 0, left: 0 },
  });
  const element = (driver: AvatarDriver) =>
    createElement(Character, {
      settings: {
        ...DEFAULT_SETTINGS,
        tracking: { mode, smoothing: 0, amplitude: 100 },
        calibration,
      },
      driver,
      angle: 0,
      zoom: DEFAULT_ZOOM,
      output: false,
      onFps() {},
    });
  const store = await act(async () => root.render(element(initial)));
  unmounts.push(() => act(async () => root.unmount()));

  const { scene } = store.getState();
  const avatar = scene.children[0];
  const [torso, , head] = avatar.children;
  // The avatar faces +Z: the arm at -X is its right one.
  const [rightArm, leftArm] = torso.children.slice(2);
  const upperArm = (arm: THREE.Object3D) => arm.children[0];
  const forearm = (arm: THREE.Object3D) => upperArm(arm).children[2];
  const at = (object: THREE.Object3D) =>
    new THREE.Vector3().setFromMatrixPosition(object.matrixWorld);
  const between = (from: THREE.Object3D, to: THREE.Object3D) =>
    at(to).sub(at(from)).normalize();
  const hand = (arm: THREE.Object3D) => forearm(arm).children[2];

  return {
    root: avatar,
    head,
    leftArm,
    rightArm,
    /** Local rotations of the tracked joints. */
    joints: [
      torso,
      ...[leftArm, rightArm].flatMap((arm) => [upperArm(arm), forearm(arm)]),
    ],
    render(atMs: number) {
      const clock = vi.spyOn(performance, "now").mockReturnValue(atMs);
      store.getState().advance(atMs / 1000);
      clock.mockRestore();
      scene.updateMatrixWorld(true);
    },
    setDriver: (driver: AvatarDriver) =>
      act(async () => root.render(element(driver))),
    hand: (side: "left" | "right") =>
      at(hand(side === "left" ? leftArm : rightArm)).toArray(),
    /** What the avatar shows, from the placement of its meshes. */
    directions: () => ({
      shoulderLine: between(rightArm, leftArm),
      leftUpperArm: between(leftArm, forearm(leftArm)),
      leftForearm: between(forearm(leftArm), hand(leftArm)),
      rightUpperArm: between(rightArm, forearm(rightArm)),
      rightForearm: between(forearm(rightArm), hand(rightArm)),
    }),
  };
}
type Avatar = Awaited<ReturnType<typeof mount>>;

function expectShown(avatar: Avatar, expected: Required<UpperBodyParts>) {
  const shown = avatar.directions();
  for (const name of Object.keys(expected) as (keyof typeof shown)[]) {
    const { x, y, z }: Direction3 = expected[name];
    expect(shown[name].angleTo(new THREE.Vector3(x, y, z)), name).toBeLessThan(
      1e-4,
    );
  }
}

const STARTED = fixture.steps[0].snapshot;
type Snapshot = Omit<
  typeof STARTED,
  "frame" | "frameAgeMs" | "effectiveUpperBody"
> & {
  frame: unknown;
  frameAgeMs: number | null;
  effectiveUpperBody: unknown;
};

/** A started native session whose backend answers with `answer`. */
async function studio(
  mode: "face" | "faceUpperBody" = "face",
  calibration?: CalibrationSettings,
) {
  let nowMs = 1000;
  let answer: Snapshot | null = STARTED;
  const timers: (() => void)[] = [];
  const client = createNativeRuntimeClient(async (command) => {
    if (answer === null) throw new Error("ipc down");
    return command === NATIVE_RUNTIME_COMMANDS.stop
      ? { ...STARTED, sessionId: answer.sessionId, phase: "stopped" }
      : structuredClone(answer);
  });
  const session = createNativeSession(client, {
    now: () => nowMs,
    setTimer: (callback) => timers.push(callback),
    clearTimer: () => timers.splice(0),
  });
  const native: AvatarDriver = {
    kind: "native",
    readFrame: session.latestFrame,
    readUpperBody: session.latestUpperBody,
  };
  const avatar = await mount(native, mode, calibration);
  // Long enough for the arms to come to rest.
  avatar.render(0);
  avatar.render(1000);
  session.attach();
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  return {
    session,
    avatar,
    native,
    now: () => nowMs,
    /** Renders every `frameMs` for `ms`. No snapshot arrives meanwhile. */
    elapse(ms: number, frameMs = 5) {
      const until = nowMs + ms;
      while (nowMs < until) {
        nowMs = Math.min(nowMs + frameMs, until);
        avatar.render(nowMs);
      }
    },
    /** Answers one poll, `afterMs` after the last frame, then renders. */
    async poll(next: Snapshot | null, afterMs = 0) {
      nowMs += afterMs;
      answer = next;
      timers.splice(0).forEach((timer) => timer());
      await settle();
      avatar.render(nowMs);
    },
    async stop() {
      const stopping = session.stop();
      avatar.render(nowMs);
      await stopping;
    },
    async start(next: Snapshot) {
      answer = next;
      await session.start("dummy");
      avatar.render(nowMs);
    },
  };
}

const step = (name: string) => {
  const found = fixture.steps.find((candidate) => candidate.name === name);
  if (!found) throw new Error(name);
  return found.snapshot as Snapshot;
};
const ALL = step("all parts observed");
const ALL_PARTS = (
  ALL.effectiveUpperBody as { region: { parts: Required<UpperBodyParts> } }
).region.parts;
const RIGHT_ARM = {
  ...REST,
  rightUpperArm: { x: -0.8, y: 0.6, z: 0 },
};

describe("avatar in a native v2 session", () => {
  it("follows the backend's snapshots of the shared session", async () => {
    const { avatar, elapse, poll, session } = await studio();
    const names: string[] = [];
    // What the previous step has led to when the next one is applied.
    const shownBefore: Record<string, () => void> = {
      "all parts observed": () => expectShown(avatar, REST),
      "the same observation repeated": () => expectShown(avatar, ALL_PARTS),
      "Face lost, one arm observed": () => expectShown(avatar, ALL_PARTS),
      // The forearm without data hangs in its rest direction.
      "last usable moment without new input": () =>
        expectShown(avatar, RIGHT_ARM),
      "a new observation": () => expectShown(avatar, REST),
      "failure hidden behind a later frame": () =>
        expectShown(avatar, ALL_PARTS),
      "no frame for longer than the Face threshold": () =>
        expectShown(avatar, REST),
    };
    for (const { name, advanceMs, snapshot } of fixture.steps) {
      names.push(name);
      elapse(advanceMs);
      shownBefore[name]?.();
      await poll(snapshot as Snapshot);
      const effective = (snapshot as Snapshot).effectiveUpperBody as {
        region: { state: string };
      } | null;
      expect(session.getStatus().upperBody, name).toBe(
        effective?.region.state ?? null,
      );
    }
    expect(names).toEqual(expect.arrayContaining(Object.keys(shownBefore)));
    elapse(100);
    expectShown(avatar, REST);
  });

  it("stays on an observation up to its deadline, then goes neutral alone", async () => {
    const { avatar, elapse, poll } = await studio();
    await poll(ALL); // 380 ms left
    elapse(380);
    expectShown(avatar, ALL_PARTS);
    elapse(1);
    const leaving = avatar.directions().leftUpperArm;
    elapse(50);
    expect(avatar.directions().leftUpperArm.y).toBeLessThan(leaving.y - 0.2);
    elapse(50);
    expectShown(avatar, REST);
    elapse(1000);
    expectShown(avatar, REST);
  });

  it("does not restart the blend or the deadline for repeated snapshots", async () => {
    const { avatar, elapse, poll } = await studio();
    await poll(ALL);
    let previous = avatar.directions().leftUpperArm.y;
    for (let ms = 10; ms <= 100; ms += 10) {
      elapse(10);
      await poll(ALL);
      const current = avatar.directions().leftUpperArm.y;
      expect(current).toBeGreaterThan(previous);
      previous = current;
    }
    expectShown(avatar, ALL_PARTS);
    for (let ms = 110; ms <= 380; ms += 10) {
      elapse(10);
      await poll(ALL);
      expectShown(avatar, ALL_PARTS);
    }
    elapse(1);
    await poll(ALL);
    elapse(100);
    expectShown(avatar, REST);
  });

  it("moves the body without a face and the face without a body", async () => {
    const frame = ALL.frame as { tracking: object; face: object };
    const { avatar, elapse, poll } = await studio();
    await poll({
      ...ALL,
      frame: { ...frame, tracking: { status: "lost", confidence: 0 } },
    });
    elapse(300);
    expectShown(avatar, ALL_PARTS);
    expect(avatar.head.rotation.y).toBeCloseTo(0, 6);

    await poll(step("failure hidden behind a later frame"));
    elapse(1000);
    expectShown(avatar, REST);
    expect(avatar.head.rotation.y).toBeCloseTo(0.2, 3);
    expect(avatar.head.rotation.x).toBeCloseTo(0.05, 3);
  });

  it("goes neutral when IPC fails, and when the session is stopped", async () => {
    const { avatar, elapse, poll, stop, start, session } = await studio();
    await poll(ALL);
    elapse(100);
    expectShown(avatar, ALL_PARTS);
    await poll(null);
    elapse(100);
    expectShown(avatar, REST);

    await poll({ ...ALL, sessionId: 2 });
    elapse(100);
    expectShown(avatar, ALL_PARTS);
    await stop();
    elapse(100);
    expectShown(avatar, REST);

    // The same observation id in the next session is a new observation.
    await start({ ...ALL, sessionId: 3 });
    expect(session.getStatus().sessionId).toBe(3);
    expectShown(avatar, REST);
    elapse(100);
    expectShown(avatar, ALL_PARTS);
  });

  it("leaves nothing behind for the simulation", async () => {
    const { avatar, elapse, poll } = await studio("faceUpperBody");
    await poll(ALL);
    elapse(100);
    await avatar.setDriver({ kind: "simulation", running: false });
    // The change is noticed by the first frame, 5 ms later.
    elapse(105);
    expectShown(avatar, REST);
    await avatar.setDriver({ kind: "simulation", running: true });
    elapse(500);
    for (const joint of avatar.joints) {
      expect(joint.quaternion.toArray()).toEqual([0, 0, 0, 1]);
    }
    expect(avatar.leftArm.rotation.z).toBeGreaterThan(0.3);
    expect(avatar.rightArm.rotation.z).toBeLessThan(-0.3);
  });
});

describe("avatar rendered no more often than it is observed", () => {
  /** A snapshot of session 1 with this observation, taken at `ageMs`. */
  const observed = (
    observationId: number,
    parts: UpperBodyParts,
    ageMs = 0,
  ): Snapshot => ({
    ...ALL,
    effectiveUpperBody: {
      region: {
        state: Object.keys(parts).length === 5 ? "observed" : "partial",
        observationId,
        ageMs,
        parts,
      },
      remainingMs: 400 - ageMs,
    },
  });
  /** Torso and arms at a moment of a synthetic movement. */
  const moving = (atMs: number): Required<UpperBodyParts> => {
    const phase = (2 * Math.PI * atMs) / 3000;
    const raise = (Math.PI / 4) * (1 - Math.cos(phase));
    const turn = 0.6 * Math.sin(phase);
    const [x, y] = [Math.sin(raise), -Math.cos(raise)];
    return {
      shoulderLine: { x: Math.cos(turn), y: 0, z: Math.sin(turn) },
      leftUpperArm: { x, y, z: 0 },
      leftForearm: { x, y: 0, z: -y },
      rightUpperArm: { x: -x, y, z: 0 },
      rightForearm: { x: -x, y: 0, z: -y },
    };
  };
  const RAISED = moving(1500);

  it.each([
    ["5 Hz, rendered every 200 ms", 200, 200],
    ["5 Hz, rendered every 250 ms", 200, 250],
    ["12 Hz, rendered every 100 ms", 85, 100],
  ])("shows every fresh observation at %s", async (_, observedMs, frameMs) => {
    const { avatar, poll } = await studio();
    for (let atMs = frameMs; atMs <= 6000; atMs += frameMs) {
      const index = Math.floor(atMs / observedMs);
      const parts = moving(index * observedMs);
      const ageMs = atMs - index * observedMs;
      await poll(observed(index, parts, ageMs), frameMs);
      expectShown(avatar, parts);
    }
  });

  it("advances at every frame of a new observation", async () => {
    const { avatar, poll } = await studio();
    const { x, y, z } = RAISED.leftUpperArm;
    const target = new THREE.Vector3(x, y, z);
    const left = () => avatar.directions().leftUpperArm.angleTo(target);
    const whole = left();
    expect(whole).toBeGreaterThan(1);
    for (let frame = 1; frame <= 8; frame++) {
      await poll(observed(frame, RAISED), 40);
      // smoothstep(40 / 100) = 0.352 of what was left
      expect(left(), `frame ${frame}`).toBeCloseTo(whole * 0.648 ** frame, 5);
    }
  });

  it("turns the torso like the Web Preview at the same frames", async () => {
    // The torso is the joint that both avatars rest at the identity.
    const { avatar, poll, now } = await studio();
    const reference = new ReferencePresentation();
    type Session = NonNullable<Parameters<typeof reference.update>[0]>;
    const connection = {} as Session["connection"];
    const torso = avatar.joints[0].quaternion;
    let lastFrameMs = now();
    let id = 0;
    let turned = 0;
    const cadence = [16, 200, 33, 5, 90, 250, 40, 120];
    for (let frame = 0; frame < 200; frame++) {
      // Mostly a new observation, sometimes a repeated one or none.
      if (frame % 5 !== 3) id++;
      const next = observed(id, moving(id * 85));
      const lost = { region: { state: "unobserved" }, remainingMs: null };
      if (frame % 11 === 7) next.effectiveUpperBody = lost;
      await poll(next, cadence[frame % cadence.length]);
      const { region } = next.effectiveUpperBody as { region: unknown };
      const { pose } = reference.update(
        { connection, body: region } as unknown as Session,
        now(),
        lastFrameMs,
      );
      lastFrameMs = now();
      const expected = new THREE.Quaternion(...pose.torso);
      expect(torso.angleTo(expected), `frame ${frame}`).toBeLessThan(1e-6);
      if (torso.angleTo(new THREE.Quaternion()) > 0.1) turned++;
    }
    expect(turned).toBeGreaterThan(100);
  });

  it("keeps partial data, deadlines and sessions apart", async () => {
    const { avatar, elapse, poll, start, stop } = await studio();
    await poll(ALL, 200);
    expectShown(avatar, ALL_PARTS);
    const { rightUpperArm } = RIGHT_ARM;
    await poll(observed(2, { rightUpperArm }), 200);
    expectShown(avatar, RIGHT_ARM);

    // Usable for 400 ms, whatever the frames: here up to the second one.
    await poll(observed(3, RAISED), 200);
    elapse(400, 200);
    expectShown(avatar, RAISED);
    elapse(200, 200);
    expectShown(avatar, REST);
    await poll(observed(3, RAISED, 399), 200);
    expectShown(avatar, REST);

    await poll(observed(4, RAISED), 200);
    expectShown(avatar, RAISED);
    await poll(step("failure hidden behind a later frame"), 200);
    expectShown(avatar, REST);

    await poll(observed(5, RAISED), 200);
    await poll(null, 200);
    expectShown(avatar, REST);

    await poll(observed(6, RAISED), 200);
    await stop();
    elapse(200, 200);
    expectShown(avatar, REST);
    await start({ ...observed(6, ALL_PARTS), sessionId: 2 });
    elapse(200, 200);
    expectShown(avatar, ALL_PARTS);
  });

  it("keeps the arms at rest with a face alone", async () => {
    const { avatar, poll } = await studio();
    const frame = { ...(ALL.frame as object), schemaVersion: 1 };
    delete (frame as { upperBody?: unknown }).upperBody;
    const v1 = {
      ...ALL,
      route: "camera",
      frame,
      effectiveUpperBody: null,
      helperSessionDiagnostics: { helper: "face", records: [] },
    };
    for (let i = 0; i < 10; i++) {
      await poll(v1, 200);
      for (const joint of avatar.joints) {
        expect(joint.quaternion.toArray()).toEqual([0, 0, 0, 1]);
      }
    }
    expect(avatar.head.rotation.y).toBeCloseTo(0.2, 3);
  });

  it("counts the frames of the simulation too", async () => {
    const { avatar, elapse, native, poll } = await studio();
    await poll(observed(1, RAISED), 200);
    expectShown(avatar, RAISED);
    // The first simulated frame already leaves the tracked pose.
    await avatar.setDriver({ kind: "simulation", running: false });
    elapse(200, 200);
    expectShown(avatar, REST);
    // The simulation goes on; it is the last frame that counts afterwards.
    elapse(1000);
    await avatar.setDriver(native);
    const { x, y, z } = RAISED.leftUpperArm;
    const target = new THREE.Vector3(x, y, z);
    const left = () => avatar.directions().leftUpperArm.angleTo(target);
    const whole = left();
    await poll(observed(2, RAISED), 50);
    expect(left()).toBeCloseTo(whole / 2, 5);
    await poll(observed(3, RAISED), 100);
    expectShown(avatar, RAISED);
  });
});

describe("avatar with a face-following calibration", () => {
  // The face of the shared session is at (0.1, -0.05, 0).
  const calibration: CalibrationSettings = {
    center: { x: -0.4, y: -0.05, z: 0 },
    sensitivity: { x: 2, y: 8, z: 8 },
    deadzone: { x: 0.1, y: 0, z: 0 },
  };
  const expectRoot = (avatar: Avatar, expected: number[]) =>
    avatar.root.position
      .toArray()
      .forEach((value, i) => expect(value).toBeCloseTo(expected[i], 3));

  it("moves only the root of the avatar", async () => {
    const plain = await studio();
    const calibrated = await studio("face", calibration);
    for (const { poll, elapse } of [plain, calibrated]) {
      await poll(ALL);
      elapse(100);
    }
    expectShown(calibrated.avatar, ALL_PARTS);
    // The head and the root settle later than the upper body.
    for (const { elapse } of [plain, calibrated]) elapse(900);
    expectRoot(plain.avatar, [0.1 * 3.2, -0.05 * 2.4, 0]);
    expectRoot(calibrated.avatar, [(0.5 - 0.1) * 2, 0, 0]);
    expect(calibrated.avatar.head.rotation.toArray()).toEqual(
      plain.avatar.head.rotation.toArray(),
    );
    expectShown(calibrated.avatar, REST);
  });

  it("still returns to the middle when the face is lost", async () => {
    const { avatar, elapse, poll } = await studio("face", calibration);
    await poll(ALL);
    elapse(1000);
    expectRoot(avatar, [0.8, 0, 0]);
    const lost = { tracking: { status: "lost", confidence: 0 } };
    await poll({ ...ALL, frame: { ...(ALL.frame as object), ...lost } });
    elapse(1000);
    expectRoot(avatar, [0, 0, 0]);
    expect(avatar.head.rotation.y).toBeCloseTo(0, 3);
  });

  it("does not apply to the simulation", async () => {
    const driver = { kind: "simulation", running: false } as const;
    const avatar = await mount(driver, "face", calibration);
    avatar.render(0);
    avatar.render(5000);
    expect(avatar.root.position.toArray()).toEqual([0, 0, 0]);
  });
});

describe("avatar without an upper body", () => {
  const HAND_X = 0.45 + 1.1 * Math.sin(ARM_REST);
  const HAND_Y = 1.91 - 1.1 * Math.cos(ARM_REST);
  const expectNearly = (actual: number[], expected: number[]) =>
    expected.forEach((value, i) => expect(actual[i]).toBeCloseTo(value, 6));

  it("shows a v1 session as before: Face only, arms at rest", async () => {
    const { avatar, elapse, poll } = await studio("faceUpperBody");
    const frame = { ...(ALL.frame as object), schemaVersion: 1 };
    delete (frame as { upperBody?: unknown }).upperBody;
    await poll({
      ...ALL,
      route: "camera",
      frame,
      effectiveUpperBody: null,
      helperSessionDiagnostics: { helper: "face", records: [] },
    });
    elapse(1000);
    // The Face moves the root by its offset (0.1, -0.05) and turns the head.
    const root = [0.1 * 3.2, -0.05 * 2.4];
    expect(avatar.head.rotation.y).toBeCloseTo(0.2, 3);
    const hand = avatar.hand("left");
    expect(hand[0]).toBeCloseTo(HAND_X + root[0], 3);
    expect(hand[1]).toBeCloseTo(HAND_Y + root[1], 3);
    for (const joint of avatar.joints) {
      expect(joint.quaternion.toArray()).toEqual([0, 0, 0, 1]);
    }
  });

  it("keeps the simulation's arms", async () => {
    const avatar = await mount(
      { kind: "simulation", running: false },
      "faceUpperBody",
    );
    avatar.render(0);
    avatar.render(5000);
    expectNearly(avatar.hand("left"), [HAND_X, HAND_Y, 0]);
    expectNearly(avatar.hand("right"), [-HAND_X, HAND_Y, 0]);
  });
});
