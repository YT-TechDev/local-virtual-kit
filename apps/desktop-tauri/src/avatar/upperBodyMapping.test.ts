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
  const ARM_FORWARD = { leftUpperArm: { x: 0, y: 0, z: 1 } };
  const partial = (
    observationId: number,
    parts: UpperBodyParts = ARM_SIDE,
    ageMs = 0,
  ): UpperBodyRegion => ({ state: "partial", observationId, ageMs, parts });

  /** Rotation of the left upper arm (rad) at each time. */
  const run = (
    steps: readonly (readonly [
      atMs: number,
      owner: number | null,
      region: UpperBodyRegion | null,
    ])[],
  ) => {
    const presentation = new UpperBodyPresentation();
    return steps.map(([atMs, owner, region]) => {
      const pose = presentation.update(owner, region, NO_SPREAD, atMs);
      return pose.leftUpperArm.angleTo(new Quaternion());
    });
  };
  const FULL = Math.PI / 2;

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

  it("moves like the Web Preview through random sessions", () => {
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
      nowMs += 40 * next();
      const event = next();
      if (event < 0.03) owner = [null, 0, 1][Math.floor(3 * next())];
      else if (event < 0.25) region = partial(++id, randomParts(next, 0.6));
      else if (event < 0.3) region = { state: "unobserved" };
      else if (event < 0.35) region = partial(id, ARM_FORWARD);
      // The Web Preview always has a parts region with at least one part.
      if ("parts" in region && Object.keys(region.parts).length === 0) {
        region = { state: "no_detection", observationId: id, ageMs: 0 };
      }
      const pose = actual.update(
        owner,
        owner === null ? null : region,
        NO_SPREAD,
        nowMs,
      );
      const expected = reference.update(
        owner === null
          ? null
          : ({
              connection: connections[owner],
              body: region,
            } as unknown as Session),
        nowMs,
      ).pose;
      for (const joint of UPPER_BODY_JOINTS) {
        expect(angle(pose[joint], expected[joint])).toBeLessThan(1e-4);
      }
      if (pose.leftUpperArm.angleTo(new Quaternion()) > 0.1) moved++;
    }
    expect(moved).toBeGreaterThan(500);
  });
});
