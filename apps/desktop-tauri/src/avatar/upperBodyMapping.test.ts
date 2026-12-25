import type { UpperBodyParts, UpperBodyRegion } from "@lvk/motion-protocol";
import { Quaternion, Vector3 } from "three";
import { describe, expect, it } from "vitest";
import { computePrimitiveUpperBodyTarget } from "../../../web-preview/src/motion/upperBodyMapping";
import { UpperBodyPresentation as ReferencePresentation } from "../../../web-preview/src/motion/upperBodyPresentation";
import {
  UPPER_BODY_JOINTS,
  upperBodyTarget,
  type UpperBodyPose,
} from "./upperBodyMapping";
import {
  UPPER_BODY_BLEND_MS,
  UpperBodyPresentation,
} from "./upperBodyPresentation";

const PARTS = [
  "shoulderLine",
  "leftUpperArm",
  "leftForearm",
  "rightUpperArm",
  "rightForearm",
] as const;
const NO_SPREAD = { left: 0, right: 0 };
const REST_SPREAD = { left: 0.16, right: -0.16 };

/** Deterministic pseudo-random numbers in [0, 1) (mulberry32). */
function random(seed: number) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Random valid parts; each is present with the given probability. */
function randomParts(next: () => number, presence: number): UpperBodyParts {
  const parts: UpperBodyParts = {};
  for (const name of PARTS) {
    if (next() >= presence) continue;
    if (name === "leftForearm" && !parts.leftUpperArm) continue;
    if (name === "rightForearm" && !parts.rightUpperArm) continue;
    const z = 2 * next() - 1;
    const angle = 2 * Math.PI * next();
    const r = Math.sqrt(1 - z * z);
    const x = r * Math.cos(angle);
    const y = r * Math.sin(angle);
    parts[name] = {
      x: name === "shoulderLine" ? Math.max(Math.abs(x), 1e-6) : x,
      y,
      z,
    };
  }
  return parts;
}

/** Absolute directions that a pose shows, by forward kinematics. */
function shownDirections(pose: UpperBodyPose, spread = NO_SPREAD) {
  const z = new Vector3(0, 0, 1);
  const down = () => new Vector3(0, -1, 0);
  const arm = (side: "left" | "right") => {
    const upper = pose.torso
      .clone()
      .multiply(new Quaternion().setFromAxisAngle(z, spread[side]))
      .multiply(pose[`${side}UpperArm`]);
    const fore = upper.clone().multiply(pose[`${side}Forearm`]);
    return [down().applyQuaternion(upper), down().applyQuaternion(fore)];
  };
  const [leftUpperArm, leftForearm] = arm("left");
  const [rightUpperArm, rightForearm] = arm("right");
  return {
    shoulderLine: new Vector3(1, 0, 0).applyQuaternion(pose.torso),
    leftUpperArm,
    leftForearm,
    rightUpperArm,
    rightForearm,
  };
}

const rotations = (parts: UpperBodyParts | null, spread = NO_SPREAD) => {
  const target = upperBodyTarget(parts, spread);
  return Object.fromEntries(
    UPPER_BODY_JOINTS.map((joint) => [joint, target[joint].rotation]),
  ) as Record<keyof typeof target, Quaternion>;
};

const angle = (q: Quaternion, [x, y, z, w]: readonly number[]) =>
  q.angleTo(new Quaternion(x, y, z, w));

describe("upper-body mapping", () => {
  it.each<[string, UpperBodyParts, number[][]]>([
    [
      "arms down",
      { leftUpperArm: { x: 0, y: -1, z: 0 } },
      [
        [0, 0, 0, 1],
        [0, 0, 0, 1],
        [0, 0, 0, 1],
      ],
    ],
    [
      "left arm to its side, forearm up",
      {
        leftUpperArm: { x: 1, y: 0, z: 0 },
        leftForearm: { x: 0, y: 1, z: 0 },
      },
      [
        [0, 0, 0, 1],
        [0, 0, Math.SQRT1_2, Math.SQRT1_2],
        [0, 0, Math.SQRT1_2, Math.SQRT1_2],
      ],
    ],
    [
      "left arm toward the camera",
      { leftUpperArm: { x: 0, y: 0, z: 1 } },
      // The forearm without data still hangs down.
      [
        [0, 0, 0, 1],
        [-Math.SQRT1_2, 0, 0, Math.SQRT1_2],
        [Math.SQRT1_2, 0, 0, Math.SQRT1_2],
      ],
    ],
    [
      "left arm straight up: half a turn about Z",
      {
        leftUpperArm: { x: 0, y: 1, z: 0 },
        leftForearm: { x: 0, y: 1, z: 0 },
      },
      [
        [0, 0, 0, 1],
        [0, 0, 1, 0],
        [0, 0, 0, 1],
      ],
    ],
    [
      "torso turned to its right, left arm along the shoulders",
      {
        shoulderLine: { x: Math.SQRT1_2, y: 0, z: Math.SQRT1_2 },
        leftUpperArm: { x: Math.SQRT1_2, y: 0, z: Math.SQRT1_2 },
        leftForearm: { x: Math.SQRT1_2, y: 0, z: Math.SQRT1_2 },
      },
      [
        [0, -Math.sin(Math.PI / 8), 0, Math.cos(Math.PI / 8)],
        [0, 0, Math.SQRT1_2, Math.SQRT1_2],
        [0, 0, 0, 1],
      ],
    ],
    [
      "left shoulder raised by 30°",
      { shoulderLine: { x: Math.sqrt(3) / 2, y: 0.5, z: 0 } },
      [
        [0, 0, Math.sin(Math.PI / 12), Math.cos(Math.PI / 12)],
        [0, 0, -Math.sin(Math.PI / 12), Math.cos(Math.PI / 12)],
        [0, 0, 0, 1],
      ],
    ],
  ])("turns %s into parent-local rotations", (_, parts, expected) => {
    const pose = rotations(parts);
    expect(angle(pose.torso, expected[0])).toBeLessThan(1e-6);
    expect(angle(pose.leftUpperArm, expected[1])).toBeLessThan(1e-6);
    expect(angle(pose.leftForearm, expected[2])).toBeLessThan(1e-6);
  });

  it("gives the same rotations as the Web Preview", () => {
    const next = random(1);
    for (let i = 0; i < 2000; i++) {
      const parts = randomParts(next, i % 2 ? 1 : 0.6);
      const actual = upperBodyTarget(parts, NO_SPREAD);
      const reference = computePrimitiveUpperBodyTarget(parts);
      for (const joint of UPPER_BODY_JOINTS) {
        const context = `${joint} of ${JSON.stringify(parts)}`;
        const { rotation, usable } = actual[joint];
        expect(usable, context).toBe(reference.usable[joint]);
        expect(angle(rotation, reference.pose[joint]), context).toBeLessThan(
          1e-6,
        );
      }
    }
  });

  it("shows every given direction, whatever the spread of the shoulders", () => {
    const next = random(2);
    for (let i = 0; i < 2000; i++) {
      const parts = randomParts(next, 0.7);
      const spread = {
        left: 1.7 * next() - 0.85,
        right: 1.7 * next() - 0.85,
      };
      const shown = shownDirections(rotations(parts, spread), spread);
      for (const name of PARTS) {
        const side = name.startsWith("left") ? spread.left : spread.right;
        const direction =
          parts[name] ??
          (name === "shoulderLine"
            ? { x: 1, y: 0, z: 0 }
            : { x: Math.sin(side), y: -Math.cos(side), z: 0 });
        const expected = new Vector3(direction.x, direction.y, direction.z);
        // The antiparallel fallback is exact to 1.5e-3 rad (§8.4).
        expect(shown[name].angleTo(expected), name).toBeLessThan(1.5e-3);
      }
    }
  });

  it("is the identity without any part", () => {
    const pose = rotations(null, REST_SPREAD);
    for (const joint of UPPER_BODY_JOINTS) {
      expect(pose[joint].toArray()).toEqual([0, 0, 0, 1]);
    }
  });
});

describe("upper-body presentation", () => {
  const ARM_SIDE = { leftUpperArm: { x: 1, y: 0, z: 0 } };
  const ARM_DOWN = { leftUpperArm: { x: 0, y: -1, z: 0 } };
  const ARM_FORWARD = { leftUpperArm: { x: 0, y: 0, z: 1 } };
  const partial = (
    observationId: number,
    parts: UpperBodyParts = ARM_SIDE,
    ageMs = 0,
  ): UpperBodyRegion => ({ state: "partial", observationId, ageMs, parts });

  type Step = readonly [
    atMs: number,
    owner: number | null,
    region: UpperBodyRegion | null,
  ];

  /** Rotation of the left upper arm (rad) at each time. */
  const run = (steps: readonly Step[]) => {
    const presentation = new UpperBodyPresentation();
    return steps.map(([atMs, owner, region]) => {
      const pose = presentation.update(owner, region, NO_SPREAD, atMs);
      return pose.leftUpperArm.angleTo(new Quaternion());
    });
  };

  /** The same at rendered frames, with the time of the last one. */
  const runFrames = (steps: readonly Step[]) => {
    const presentation = new UpperBodyPresentation();
    let lastFrameMs = steps[0][0];
    return steps.map(([atMs, owner, region]) => {
      const pose = presentation.update(
        owner,
        region,
        NO_SPREAD,
        atMs,
        lastFrameMs,
      );
      lastFrameMs = atMs;
      return pose.leftUpperArm.angleTo(new Quaternion());
    });
  };
  const FULL = Math.PI / 2;
  const smoothstep = (t: number) => t * t * (3 - 2 * t);

  it("eases to a new observation once; repeats do not restart it", () => {
    const [start, half, almost, end, later] = run([
      [0, 1, partial(1)],
      [50, 1, partial(1, ARM_SIDE, 50)],
      [99, 1, partial(1, ARM_SIDE, 50)],
      [100, 1, partial(1, ARM_SIDE, 100)],
      [390, 1, partial(1, ARM_SIDE, 390)],
    ]);
    expect(UPPER_BODY_BLEND_MS).toBe(100);
    expect(start).toBe(0);
    expect(half).toBeCloseTo(FULL / 2, 6);
    expect(almost).toBeLessThan(FULL);
    expect(end).toBeCloseTo(FULL, 6);
    expect(later).toBeCloseTo(FULL, 6);
  });

  it("eases to neutral from the first frame without data", () => {
    for (const region of [
      { state: "unobserved" },
      { state: "unavailable" },
      { state: "failed" },
      { state: "no_detection", observationId: 2, ageMs: 0 },
      partial(2, { rightUpperArm: { x: -1, y: 0, z: 0 } }),
    ] as const) {
      const [, , begin, half, end] = run([
        [0, 1, partial(1)],
        [100, 1, partial(1)],
        [200, 1, region],
        [250, 1, region],
        [300, 1, region],
      ]);
      expect(begin).toBeCloseTo(FULL, 6);
      expect(half).toBeCloseTo(FULL / 2, 6);
      expect(end).toBeCloseTo(0, 6);
    }
  });

  it("resumes an interrupted observation on its own timeline", () => {
    const [, , , , resumed] = run([
      [0, 1, partial(1)],
      [100, 1, partial(1)],
      [110, 1, { state: "unobserved" }],
      [160, 1, { state: "unobserved" }],
      [170, 1, partial(1)],
    ]);
    expect(resumed).toBeCloseTo(FULL, 6);
  });

  it("takes the same id of another session for a new observation", () => {
    const [, , fresh, half] = run([
      [0, 1, partial(1)],
      [100, 1, partial(1)],
      [200, 2, partial(1, { leftUpperArm: { x: 0, y: -1, z: 0 } })],
      [250, 2, partial(1, { leftUpperArm: { x: 0, y: -1, z: 0 } })],
    ]);
    expect(fresh).toBeCloseTo(FULL, 6);
    expect(half).toBeCloseTo(FULL / 2, 6);
  });

  it.each([
    ["5 Hz, rendered every 200 ms", 200, 200],
    ["5 Hz, rendered every 250 ms", 200, 250],
    ["5 Hz, rendered every 16 ms", 200, 16],
    ["12 Hz, rendered every 85 ms", 85, 85],
    ["12 Hz, rendered every 125 ms", 85, 125],
    ["30 Hz, rendered every 33 ms", 33, 33],
    ["30 Hz, rendered every 100 ms", 33, 100],
  ])("follows fresh observations at %s", (_, observedMs, renderedMs) => {
    // The arm swings between hanging and horizontal, once per 3 s.
    const periodMs = 3000;
    const steps: Step[] = [];
    for (let atMs = 0; atMs <= 4 * periodMs; atMs += renderedMs) {
      const index = Math.floor(atMs / observedMs);
      const capturedMs = index * observedMs;
      const swing =
        (FULL / 2) * (1 - Math.cos((2 * Math.PI * capturedMs) / periodMs));
      const arm = { x: Math.sin(swing), y: -Math.cos(swing), z: 0 };
      const ageMs = atMs - capturedMs;
      steps.push([atMs, 1, partial(index + 1, { leftUpperArm: arm }, ageMs)]);
    }
    const shown = runFrames(steps).slice(Math.ceil(periodMs / renderedMs));
    const travel = Math.max(...shown) - Math.min(...shown);
    expect(travel).toBeGreaterThan(FULL * 0.75);
    expect(travel).toBeLessThan(FULL + 1e-6);
  });

  it("advances by the time since the last frame, whatever is new", () => {
    // One target under a new id at every frame: each frame covers its share
    // of what is left.
    const frames = Array.from({ length: 9 }, (_, index) => index);
    const shown = runFrames(
      frames.map((index) => [index * 40, 1, partial(index + 1)]),
    );
    for (const index of frames) {
      const left = (1 - smoothstep(0.4)) ** index;
      expect(shown[index], `frame ${index}`).toBeCloseTo(FULL * (1 - left), 6);
    }
    // A blend ends 100 ms after the last frame with the pose it leaves.
    const [, settled, begun, almost, ended] = runFrames([
      [0, 1, partial(1)],
      [100, 1, partial(1)],
      [116, 1, partial(2, ARM_DOWN)],
      [199, 1, partial(2, ARM_DOWN, 83)],
      [200, 1, partial(2, ARM_DOWN, 84)],
    ]);
    expect(settled).toBeCloseTo(FULL, 6);
    expect(begun).toBeCloseTo(FULL * (1 - smoothstep(0.16)), 6);
    expect(almost).toBeGreaterThan(0);
    expect(ended).toBeCloseTo(0, 6);
  });

  it("shows only what is current when a blend fits between two frames", () => {
    const missing = partial(3, { rightUpperArm: { x: -1, y: 0, z: 0 } });
    const steps: (readonly [...Step, expected: number])[] = [
      [0, 1, partial(1), 0],
      [100, 1, partial(2), FULL],
      // The arm is lost, returns, and is lost with the whole observation.
      [200, 1, missing, 0],
      [300, 1, partial(4), FULL],
      [400, 1, { state: "unobserved" }, 0],
      [500, 1, { state: "unobserved" }, 0],
      // An interrupted observation is back on its own timeline.
      [600, 1, partial(4), FULL],
      [700, 1, { state: "failed" }, 0],
      // Sessions with the same id, without and with a frame between them.
      [800, 2, partial(1), FULL],
      [900, 3, partial(1, ARM_DOWN), 0],
      [1000, 4, partial(1), FULL],
      [1100, null, null, 0],
      [1200, 5, partial(1), FULL],
    ];
    const shown = runFrames(
      steps.map(([at, owner, region]) => [at, owner, region]),
    );
    steps.forEach(([atMs, , , expected], index) => {
      expect(shown[index], `at ${atMs} ms`).toBeCloseTo(expected, 6);
    });
  });

  it.each([
    ["without frame times", 40, 0.25, false],
    ["at the usual cadence", 40, 0.25, true],
    ["rendered as slowly as observed", 40, 0.9, true],
    ["rendered slower than a blend", 250, 0.9, true],
  ])("moves like the Web Preview %s", (_, maxFrameMs, observed, timed) => {
    const next = random(3);
    const actual = new UpperBodyPresentation();
    const reference = new ReferencePresentation();
    type Session = NonNullable<Parameters<typeof reference.update>[0]>;
    const connections = [0, 1].map(() => ({}) as Session["connection"]);
    let owner: number | null = 0;
    let region: UpperBodyRegion = { state: "unobserved" };
    let id = 0;
    let nowMs = 0;
    let moved = 0;
    for (let i = 0; i < 5000; i++) {
      const lastFrameMs = nowMs;
      nowMs += maxFrameMs * next();
      const displayedMs = timed ? lastFrameMs : undefined;
      const event = next();
      if (event < 0.03) owner = [null, 0, 1][Math.floor(3 * next())];
      else if (event < observed) region = partial(++id, randomParts(next, 0.6));
      else if (event < observed + 0.05) region = { state: "unobserved" };
      else if (event < observed + 0.1) region = partial(id, ARM_FORWARD);
      // The Web Preview always has a parts region with at least one part.
      if ("parts" in region && Object.keys(region.parts).length === 0) {
        region = { state: "no_detection", observationId: id, ageMs: 0 };
      }
      const pose = actual.update(
        owner,
        owner === null ? null : region,
        NO_SPREAD,
        nowMs,
        displayedMs,
      );
      const expected = reference.update(
        owner === null
          ? null
          : ({
              connection: connections[owner],
              body: region,
            } as unknown as Session),
        nowMs,
        displayedMs,
      ).pose;
      for (const joint of UPPER_BODY_JOINTS) {
        expect(angle(pose[joint], expected[joint])).toBeLessThan(1e-4);
      }
      if (pose.leftUpperArm.angleTo(new Quaternion()) > 0.1) moved++;
    }
    expect(moved).toBeGreaterThan(500);
  });
});
