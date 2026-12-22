import type { Direction3, UpperBodyParts } from "@lvk/motion-protocol";
import { Quaternion, Vector3 } from "three";

/**
 * Upper-body directions to joint rotations of the primitive avatar
 * (`docs/MOTION_MAPPING.md` §8, with the Web Preview's `upperBodyMapping.ts`
 * as the reference).
 *
 * Directions are absolute in Camera Frame C, whose axes are those of the
 * avatar: it faces +Z, so its anatomical left arm is the one at +X. A joint
 * rotation is relative to its parent: torso, then upper arm, then forearm.
 *
 * One thing is particular to this avatar. Its arms rest slightly spread, by a
 * rotation of the shoulder that also carries the simulated motion and stays
 * in place under the tracked rotations. It is therefore part of the upper
 * arm's parent, and an arm segment without data points along the spread rest
 * direction instead of straight down.
 */
export const UPPER_BODY_JOINTS = [
  "torso",
  "leftUpperArm",
  "leftForearm",
  "rightUpperArm",
  "rightForearm",
] as const;
export type UpperBodyJoint = (typeof UPPER_BODY_JOINTS)[number];

export type UpperBodyPose = Readonly<Record<UpperBodyJoint, Quaternion>>;

export type UpperBodyTarget = Readonly<
  Record<
    UpperBodyJoint,
    {
      readonly rotation: Quaternion;
      /** False when the joint has no data and `rotation` is neutral. */
      readonly usable: boolean;
    }
  >
>;

/** Current rotation (rad) of each shoulder about Z, by anatomical side. */
export interface ShoulderSpread {
  readonly left: number;
  readonly right: number;
}

const Y_AXIS = new Vector3(0, 1, 0);
const Z_AXIS = new Vector3(0, 0, 1);

/** Direction of every arm segment in its own space. */
const SEGMENT_REST = new Vector3(0, -1, 0);

/** Below this dot product, rest and target count as antiparallel. */
const ANTIPARALLEL_DOT = -1 + 1e-6;

const vector = ({ x, y, z }: Direction3) => new Vector3(x, y, z).normalize();

/**
 * Shortest rotation from the segment's rest direction to `target`, without
 * twist. An opposite target has no unique one: it is a half turn about Z.
 */
function segmentRotation(target: Vector3): Quaternion {
  const dot = SEGMENT_REST.dot(target);
  if (dot < ANTIPARALLEL_DOT) return new Quaternion(0, 0, 1, 0);
  const axis = new Vector3().crossVectors(SEGMENT_REST, target);
  return new Quaternion(axis.x, axis.y, axis.z, 1 + dot).normalize();
}

/** Yaw about Y, then roll about the torso's own Z; a line has no pitch. */
function torsoRotation(shoulderLine: Direction3): Quaternion {
  const { x, y, z } = vector(shoulderLine);
  const yaw = new Quaternion().setFromAxisAngle(Y_AXIS, Math.atan2(-z, x));
  const roll = Math.asin(Math.min(1, Math.max(-1, y)));
  return yaw.multiply(new Quaternion().setFromAxisAngle(Z_AXIS, roll));
}

function armTarget(
  torso: Quaternion,
  spread: number,
  upperArm: Direction3 | undefined,
  forearm: Direction3 | undefined,
) {
  const shoulder = new Quaternion().setFromAxisAngle(Z_AXIS, spread);
  const neutral = SEGMENT_REST.clone().applyQuaternion(shoulder);
  const segment = (parent: Quaternion, direction: Direction3 | undefined) => {
    const absolute = direction ? vector(direction) : neutral.clone();
    return {
      rotation: segmentRotation(
        absolute.applyQuaternion(parent.clone().invert()),
      ),
      usable: direction !== undefined,
    };
  };
  const upperParent = torso.clone().multiply(shoulder);
  const upper = segment(upperParent, upperArm);
  const fore = segment(upperParent.multiply(upper.rotation), forearm);
  return { upper, fore };
}

/**
 * The rotation every joint should have for the parts that are usable now.
 * Without any (`null`), every rotation is the identity, which is exactly the
 * avatar without upper-body support.
 */
export function upperBodyTarget(
  parts: UpperBodyParts | null,
  spread: ShoulderSpread,
): UpperBodyTarget {
  if (!parts) {
    const none = { rotation: new Quaternion(), usable: false };
    return {
      torso: none,
      leftUpperArm: none,
      leftForearm: none,
      rightUpperArm: none,
      rightForearm: none,
    };
  }
  const { shoulderLine } = parts;
  const torso = shoulderLine ? torsoRotation(shoulderLine) : new Quaternion();
  const left = armTarget(
    torso,
    spread.left,
    parts.leftUpperArm,
    parts.leftForearm,
  );
  const right = armTarget(
    torso,
    spread.right,
    parts.rightUpperArm,
    parts.rightForearm,
  );
  return {
    torso: { rotation: torso, usable: shoulderLine !== undefined },
    leftUpperArm: left.upper,
    leftForearm: left.fore,
    rightUpperArm: right.upper,
    rightForearm: right.fore,
  };
}
