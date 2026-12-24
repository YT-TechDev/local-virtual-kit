import type { Vector3 } from "@lvk/motion-protocol";
import {
  AXES,
  CALIBRATION_BOUNDS,
  DEFAULT_CALIBRATION,
  type Axis,
  type AxisValues,
  type CalibrationSettings,
} from "../settings/types";

/**
 * Face-following calibration of the avatar's root position, with the bounds
 * and semantics of the Web Preview (`apps/web-preview/src/motion/
 * faceFollowingCalibration.ts`): per axis, the center is subtracted from
 * `face.position`, the difference is clamped to [-1, 1], the deadzone is taken
 * off its magnitude, and the rest is multiplied by the sensitivity.
 *
 * It only computes where LVK Studio draws the avatar. The MotionFrame is read
 * and never changed, and the Web Preview, also in OBS, has a calibration of
 * its own.
 */

const POSITION_MIN = -1;
const POSITION_MAX = 1;

const clamp = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, value));

function calibrateAxis(
  value: number,
  axis: Axis,
  { center, sensitivity, deadzone }: CalibrationSettings,
): number {
  const centered = clamp(value - center[axis], POSITION_MIN, POSITION_MAX);
  const magnitude = Math.abs(centered);
  if (magnitude <= deadzone[axis]) return 0;
  return Math.sign(centered) * (magnitude - deadzone[axis]) * sensitivity[axis];
}

/** The avatar's root offset for a face position. */
export function calibratedRootPosition(
  position: Vector3,
  calibration: CalibrationSettings = DEFAULT_CALIBRATION,
): readonly [number, number, number] {
  return [
    calibrateAxis(position.x, "x", calibration),
    calibrateAxis(position.y, "y", calibration),
    calibrateAxis(position.z, "z", calibration),
  ];
}

/** The center that makes a face position the neutral one. */
export function centerFrom(position: Vector3): AxisValues {
  const { min, max } = CALIBRATION_BOUNDS.center;
  return {
    x: clamp(position.x, min, max),
    y: clamp(position.y, min, max),
    z: clamp(position.z, min, max),
  };
}

export function isDefaultCalibration(calibration: CalibrationSettings) {
  return (["center", "sensitivity", "deadzone"] as const).every((part) =>
    AXES.every(
      (axis) => calibration[part][axis] === DEFAULT_CALIBRATION[part][axis],
    ),
  );
}
