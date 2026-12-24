import {
  NATIVE_FRAME_STALE_MS,
  type NativeMotionFrame,
} from "../runtime/nativeRuntime";
import type { NativeFrameSample } from "../runtime/nativeSession";
import type { CalibrationSettings } from "../settings/types";
import { calibratedRootPosition } from "./faceCalibration";

/**
 * Face pose for the primitive avatar, mapped from a native v1 MotionFrame with
 * the Web Preview conventions (apps/web-preview mapMotionFrameToAvatar):
 * rotations are radians clamped to [-1, 1], openness and expression values are
 * clamped to [0, 1], gaze to [-1, 1], and the root offset is the position with
 * the face-following calibration (`faceCalibration.ts`), which affects nothing
 * else.
 *
 * Unlike the Web Preview renderer, no idle motion is synthesized: without a
 * usable frame the avatar holds the neutral pose.
 */
export interface AvatarFacePose {
  readonly rootPosition: readonly [number, number, number];
  readonly headRotation: readonly [number, number, number];
  readonly eyeOpen: { readonly left: number; readonly right: number };
  readonly gaze: readonly [number, number];
  readonly mouth: { readonly open: number; readonly smile: number };
}

export const NEUTRAL_FACE_POSE: AvatarFacePose = Object.freeze({
  rootPosition: Object.freeze([0, 0, 0] as const),
  headRotation: Object.freeze([0, 0, 0] as const),
  eyeOpen: Object.freeze({ left: 1, right: 1 }),
  gaze: Object.freeze([0, 0] as const),
  mouth: Object.freeze({ open: 0, smile: 0 }),
});

const clamp = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, value));
const clamp01 = (value: number) => clamp(value, 0, 1);

/** Without a `calibration`, the default one. */
export function mapNativeFrameToPose(
  frame: NativeMotionFrame,
  calibration?: CalibrationSettings,
): AvatarFacePose {
  const { position, rotation } = frame.face;
  return {
    rootPosition: calibratedRootPosition(position, calibration),
    headRotation: [
      clamp(rotation.pitch, -1, 1),
      clamp(rotation.yaw, -1, 1),
      clamp(rotation.roll, -1, 1),
    ],
    eyeOpen: {
      left: clamp01(frame.eyes.leftOpen),
      right: clamp01(frame.eyes.rightOpen),
    },
    gaze: [clamp(frame.eyes.gaze.x, -1, 1), clamp(frame.eyes.gaze.y, -1, 1)],
    mouth: {
      open: clamp01(frame.mouth.open),
      smile: clamp01(frame.mouth.smile),
    },
  };
}

/** Age of a sample at local time `nowMs`. */
export function sampleAgeMs(sample: NativeFrameSample, nowMs: number): number {
  return sample.ageMs + Math.max(0, nowMs - sample.receivedAtMs);
}

/**
 * The pose to render now, or null for neutral: no frame, a stale frame (also
 * when polling stops delivering), or a frame that is not tracking. Neutral is
 * the same whatever the calibration is.
 */
export function nativePoseAt(
  sample: NativeFrameSample | null,
  nowMs: number,
  calibration?: CalibrationSettings,
): AvatarFacePose | null {
  if (!sample) return null;
  if (sampleAgeMs(sample, nowMs) > NATIVE_FRAME_STALE_MS) return null;
  if (sample.frame.tracking.status !== "tracking") return null;
  return mapNativeFrameToPose(sample.frame, calibration);
}

// Feature proportions of the Web Preview primitive avatar, relative to the
// neutral size: eye height 0.04 + open * 0.12, mouth width 0.28 + smile * 0.3,
// mouth height 0.05 + open * 0.22.
export const EYE_CLOSED_SCALE = 0.04 / 0.16;
export const MOUTH_SMILE_GAIN = 0.3 / 0.28;
export const MOUTH_OPEN_GAIN = 0.22 / 0.05;

/** Eye height relative to fully open, for openness in [0, 1]. */
export const eyeScale = (open: number) =>
  EYE_CLOSED_SCALE + (1 - EYE_CLOSED_SCALE) * open;
