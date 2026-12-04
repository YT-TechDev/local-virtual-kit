import type { Direction3, UpperBodyParts } from "@lvk/motion-protocol";

// Pure F1 mapping from absolute Camera Frame C directions to the local joint
// rotations of the primitive avatar. Freshness, ordering, and observation
// identity are owned by P4 (upperBodyFreshness.ts); this module only converts
// parts that the caller has already determined to be usable.

export type Vector3Tuple = [number, number, number];

/** Unit quaternion as [x, y, z, w] (Three.js `Quaternion.fromArray` order). */
export type QuaternionTuple = [number, number, number, number];

export const PRIMITIVE_UPPER_BODY_JOINTS = [
  "torso",
  "leftUpperArm",
  "leftForearm",
  "rightUpperArm",
  "rightForearm",
] as const;

export type PrimitiveUpperBodyJoint =
  (typeof PRIMITIVE_UPPER_BODY_JOINTS)[number];

/** Local joint rotations, each relative to its parent in the avatar hierarchy. */
export type PrimitiveUpperBodyPose = Record<
  PrimitiveUpperBodyJoint,
  QuaternionTuple
>;

/** Whether each joint is driven by a usable part of the current observation. */
export type PrimitiveUpperBodyUsability = Record<
  PrimitiveUpperBodyJoint,
  boolean
>;

export type PrimitiveUpperBodyTarget = {
  pose: PrimitiveUpperBodyPose;
  usable: PrimitiveUpperBodyUsability;
};

/**
 * Camera Frame C to primitive-avatar space (row-major 3x3, `A` in Phase D-R1
 * §5.6.6). The primitive avatar faces +Z toward the viewer, so its anatomical
 * left is on +X, its up is +Y, and its front is +Z: the same axes as C. The
 * avatar therefore shows the subject as the unmirrored camera sees it, which
 * matches the existing Face mapping of `face.position.x` to root +X. The
 * primitive avatar has no framing rotation; the root translation and the head
 * rotation do not rotate the body, so no other rotation is part of `A`.
 */
export const CAMERA_FRAME_C_TO_PRIMITIVE_AVATAR = [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
] as const;

/** Rest direction of every arm segment in its own local space. */
export const UPPER_BODY_SEGMENT_REST_DIRECTION: Vector3Tuple = [0, -1, 0];

/** Phase D §10.3 neutral directions in C, used for every unusable part. */
export const NEUTRAL_SHOULDER_LINE_DIRECTION: Vector3Tuple = [1, 0, 0];
export const NEUTRAL_SEGMENT_DIRECTION: Vector3Tuple = [0, -1, 0];

/**
 * Below this dot product the rest and target directions are treated as
 * antiparallel and the rotation is π about the fallback axis.
 */
export const ANTIPARALLEL_DOT_THRESHOLD = -1 + 1e-6;

/** Local +Z: perpendicular to the segment rest direction (0, -1, 0). */
export const ANTIPARALLEL_FALLBACK_AXIS: Vector3Tuple = [0, 0, 1];

/** Defensive lower bound for a direction's norm before normalization. */
const MIN_DIRECTION_NORM = 1e-6;

export const IDENTITY_QUATERNION: QuaternionTuple = [0, 0, 0, 1];

const ANTIPARALLEL_ROTATION: QuaternionTuple = [
  ANTIPARALLEL_FALLBACK_AXIS[0],
  ANTIPARALLEL_FALLBACK_AXIS[1],
  ANTIPARALLEL_FALLBACK_AXIS[2],
  0,
];

const dot3 = (a: Readonly<Vector3Tuple>, b: Readonly<Vector3Tuple>): number =>
  a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

const cross3 = (a: Vector3Tuple, b: Vector3Tuple): Vector3Tuple => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];

const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value));

/** Returns a unit copy, or null for a non-finite or degenerate vector. */
export const normalizeVector3 = (vector: Vector3Tuple): Vector3Tuple | null => {
  if (!vector.every(Number.isFinite)) {
    return null;
  }
  const norm = Math.hypot(vector[0], vector[1], vector[2]);
  if (!(norm >= MIN_DIRECTION_NORM)) {
    return null;
  }
  return [vector[0] / norm, vector[1] / norm, vector[2] / norm];
};

export const normalizeQuaternion = (
  quaternion: QuaternionTuple,
): QuaternionTuple => {
  const norm = Math.hypot(...quaternion);
  return [
    quaternion[0] / norm,
    quaternion[1] / norm,
    quaternion[2] / norm,
    quaternion[3] / norm,
  ];
};

/** Hamilton product `a * b` (apply `b`, then `a`). */
export const multiplyQuaternions = (
  a: QuaternionTuple,
  b: QuaternionTuple,
): QuaternionTuple => [
  a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
  a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
  a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
  a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
];

/** Inverse of a unit quaternion. */
export const conjugateQuaternion = (
  quaternion: QuaternionTuple,
): QuaternionTuple => [
  -quaternion[0],
  -quaternion[1],
  -quaternion[2],
  quaternion[3],
];

/** Rotates `vector` by the unit quaternion `quaternion`. */
export const rotateVector3 = (
  quaternion: QuaternionTuple,
  vector: Vector3Tuple,
): Vector3Tuple => {
  const axis: Vector3Tuple = [quaternion[0], quaternion[1], quaternion[2]];
  const w = quaternion[3];
  const t = cross3(axis, vector).map((value) => 2 * value) as Vector3Tuple;
  const u = cross3(axis, t);
  return [
    vector[0] + w * t[0] + u[0],
    vector[1] + w * t[1] + u[1],
    vector[2] + w * t[2] + u[2],
  ];
};

const axisAngleQuaternion = (
  axis: Vector3Tuple,
  angle: number,
): QuaternionTuple => {
  const half = angle / 2;
  const sin = Math.sin(half);
  return [axis[0] * sin, axis[1] * sin, axis[2] * sin, Math.cos(half)];
};

/**
 * Shortest-arc rotation taking unit `from` to unit `to`. Twist about the
 * target is undefined by a direction, so none is added. When
 * `dot(from, to) < ANTIPARALLEL_DOT_THRESHOLD` the result is π about
 * ANTIPARALLEL_FALLBACK_AXIS, which must be perpendicular to `from`. Otherwise
 * the quaternion (from × to, 1 + dot) is normalized; its norm is
 * sqrt(2 (1 + dot)) >= sqrt(2e-6), so there is no near-zero division. Returns
 * null for a non-finite or degenerate input.
 */
export const shortestArcQuaternion = (
  from: Vector3Tuple,
  to: Vector3Tuple,
): QuaternionTuple | null => {
  const unitFrom = normalizeVector3(from);
  const unitTo = normalizeVector3(to);
  if (unitFrom === null || unitTo === null) {
    return null;
  }

  const cosine = dot3(unitFrom, unitTo);
  if (cosine < ANTIPARALLEL_DOT_THRESHOLD) {
    return [...ANTIPARALLEL_ROTATION];
  }

  const axis = cross3(unitFrom, unitTo);
  return normalizeQuaternion([axis[0], axis[1], axis[2], 1 + cosine]);
};

/** Shortest-path spherical interpolation; `amount` is clamped to [0, 1]. */
export const slerpQuaternions = (
  from: QuaternionTuple,
  to: QuaternionTuple,
  amount: number,
): QuaternionTuple => {
  if (!(amount > 0)) {
    return [...from];
  }
  if (amount >= 1) {
    return [...to];
  }

  let cosine =
    from[0] * to[0] + from[1] * to[1] + from[2] * to[2] + from[3] * to[3];
  let end = to;
  if (cosine < 0) {
    cosine = -cosine;
    end = [-to[0], -to[1], -to[2], -to[3]];
  }

  let fromWeight = 1 - amount;
  let toWeight = amount;
  if (cosine < 0.9995) {
    const angle = Math.acos(cosine);
    const sin = Math.sin(angle);
    fromWeight = Math.sin((1 - amount) * angle) / sin;
    toWeight = Math.sin(amount * angle) / sin;
  }

  return normalizeQuaternion([
    from[0] * fromWeight + end[0] * toWeight,
    from[1] * fromWeight + end[1] * toWeight,
    from[2] * fromWeight + end[2] * toWeight,
    from[3] * fromWeight + end[3] * toWeight,
  ]);
};

const toAvatarSpace = (direction: Vector3Tuple): Vector3Tuple => {
  const [row0, row1, row2] = CAMERA_FRAME_C_TO_PRIMITIVE_AVATAR;
  return [dot3(row0, direction), dot3(row1, direction), dot3(row2, direction)];
};

const usableDirection = (
  direction: Direction3 | undefined,
): Vector3Tuple | null =>
  direction === undefined
    ? null
    : normalizeVector3([direction.x, direction.y, direction.z]);

export type TorsoOrientation = {
  yaw: number;
  roll: number;
  quaternion: QuaternionTuple;
};

/**
 * Torso rotation from a unit shoulder line in avatar space:
 * `yaw = atan2(-z, x)`, `roll = asin(clamp(y, -1, 1))`, and
 * `R = Ry(yaw) * Rz(roll)` (roll about the torso's own Z after yaw about
 * world Y). Then `R * (1, 0, 0) = (cos roll cos yaw, sin roll,
 * -cos roll sin yaw)`, which is the shoulder line itself. Torso pitch is not
 * defined by a shoulder line and stays 0. No angle clamp is applied: V-HEMI
 * (x > 0) bounds yaw to (-90°, 90°), roll lies in [-90°, 90°], and a clamp
 * would prevent exact reconstruction.
 */
export const computeTorsoOrientation = (
  shoulderLine: Vector3Tuple,
): TorsoOrientation => {
  const yaw = Math.atan2(-shoulderLine[2], shoulderLine[0]);
  const roll = Math.asin(clamp(shoulderLine[1], -1, 1));
  return {
    yaw,
    roll,
    quaternion: multiplyQuaternions(
      axisAngleQuaternion([0, 1, 0], yaw),
      axisAngleQuaternion([0, 0, 1], roll),
    ),
  };
};

const neutralUsability = (): PrimitiveUpperBodyUsability => ({
  torso: false,
  leftUpperArm: false,
  leftForearm: false,
  rightUpperArm: false,
  rightForearm: false,
});

export const createNeutralPrimitiveUpperBodyPose =
  (): PrimitiveUpperBodyPose => ({
    torso: [...IDENTITY_QUATERNION],
    leftUpperArm: [...IDENTITY_QUATERNION],
    leftForearm: [...IDENTITY_QUATERNION],
    rightUpperArm: [...IDENTITY_QUATERNION],
    rightForearm: [...IDENTITY_QUATERNION],
  });

type SegmentTarget = {
  local: QuaternionTuple;
  world: QuaternionTuple;
  usable: boolean;
};

/**
 * Local rotation of one segment whose parent has world rotation
 * `parentWorld`: `localTarget = inverse(parentWorld) * (A * d)`, then the
 * shortest arc from the local rest direction. An unusable part targets its
 * §10.3 neutral direction through the same conversion.
 */
const computeSegmentTarget = (
  parentWorld: QuaternionTuple,
  direction: Vector3Tuple | null,
): SegmentTarget => {
  const toLocal = (absolute: Vector3Tuple) =>
    shortestArcQuaternion(
      UPPER_BODY_SEGMENT_REST_DIRECTION,
      rotateVector3(conjugateQuaternion(parentWorld), toAvatarSpace(absolute)),
    );

  let usable = direction !== null;
  let local = direction === null ? null : toLocal(direction);
  if (local === null) {
    usable = false;
    local = toLocal(NEUTRAL_SEGMENT_DIRECTION) ?? [...IDENTITY_QUATERNION];
  }

  return {
    local,
    world: normalizeQuaternion(multiplyQuaternions(parentWorld, local)),
    usable,
  };
};

/**
 * Converts the usable parts of one qualified observation into local target
 * rotations. Pass `null` when no observation is usable; every joint then
 * targets the neutral pose. Each part is independent: an absent or invalid
 * part targets its neutral direction and never reuses another value.
 */
export const computePrimitiveUpperBodyTarget = (
  parts: UpperBodyParts | null,
): PrimitiveUpperBodyTarget => {
  if (parts === null) {
    return {
      pose: createNeutralPrimitiveUpperBodyPose(),
      usable: neutralUsability(),
    };
  }

  const shoulder = usableDirection(parts.shoulderLine);
  const shoulderInAvatar = shoulder === null ? null : toAvatarSpace(shoulder);
  // Defensive V-HEMI: never turn the torso's back to the viewer.
  const torsoUsable = shoulderInAvatar !== null && shoulderInAvatar[0] > 0;
  const torso = torsoUsable
    ? normalizeQuaternion(computeTorsoOrientation(shoulderInAvatar).quaternion)
    : ([...IDENTITY_QUATERNION] as QuaternionTuple);

  const leftUpperArm = computeSegmentTarget(
    torso,
    usableDirection(parts.leftUpperArm),
  );
  const leftForearm = computeSegmentTarget(
    leftUpperArm.world,
    usableDirection(parts.leftForearm),
  );
  const rightUpperArm = computeSegmentTarget(
    torso,
    usableDirection(parts.rightUpperArm),
  );
  const rightForearm = computeSegmentTarget(
    rightUpperArm.world,
    usableDirection(parts.rightForearm),
  );

  return {
    pose: {
      torso,
      leftUpperArm: leftUpperArm.local,
      leftForearm: leftForearm.local,
      rightUpperArm: rightUpperArm.local,
      rightForearm: rightForearm.local,
    },
    usable: {
      torso: torsoUsable,
      leftUpperArm: leftUpperArm.usable,
      leftForearm: leftForearm.usable,
      rightUpperArm: rightUpperArm.usable,
      rightForearm: rightForearm.usable,
    },
  };
};

const reflectLimb = (direction: Direction3): Direction3 => ({
  x: -direction.x,
  y: direction.y,
  z: direction.z,
});

const reflectShoulderLine = (direction: Direction3): Direction3 => ({
  x: direction.x,
  y: -direction.y,
  z: -direction.z,
});

/**
 * Phase D-R1 §5.6.5 presentation mirroring with `M = diag(-1, 1, 1)`: limbs
 * are reflected by `M` and exchange sides; `shoulderLine' = -M * shoulderLine`
 * because the endpoint exchange also reverses the segment. Absent parts stay
 * absent. This is a pure transform; no mirrored body presentation is enabled.
 */
export const mirrorUpperBodyParts = (parts: UpperBodyParts): UpperBodyParts => {
  const mirrored: UpperBodyParts = {};
  if (parts.shoulderLine !== undefined) {
    mirrored.shoulderLine = reflectShoulderLine(parts.shoulderLine);
  }
  if (parts.rightUpperArm !== undefined) {
    mirrored.leftUpperArm = reflectLimb(parts.rightUpperArm);
  }
  if (parts.rightForearm !== undefined) {
    mirrored.leftForearm = reflectLimb(parts.rightForearm);
  }
  if (parts.leftUpperArm !== undefined) {
    mirrored.rightUpperArm = reflectLimb(parts.leftUpperArm);
  }
  if (parts.leftForearm !== undefined) {
    mirrored.rightForearm = reflectLimb(parts.leftForearm);
  }
  return mirrored;
};
