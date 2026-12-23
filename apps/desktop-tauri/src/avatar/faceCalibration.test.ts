import { describe, expect, it } from "vitest";
import {
  DEFAULT_FACE_FOLLOWING_CALIBRATION,
  FACE_FOLLOWING_MAX_CENTER,
  FACE_FOLLOWING_MAX_DEADZONE,
  FACE_FOLLOWING_MAX_SENSITIVITY,
  FACE_FOLLOWING_MIN_CENTER,
  FACE_FOLLOWING_MIN_DEADZONE,
  FACE_FOLLOWING_MIN_SENSITIVITY,
  applyFaceFollowingCalibration,
} from "../../../web-preview/src/motion/faceFollowingCalibration";
import type { NativeMotionFrame } from "../runtime/nativeRuntime";
import {
  CALIBRATION_BOUNDS,
  DEFAULT_CALIBRATION,
  type CalibrationSettings,
} from "../settings/types";
import {
  calibratedRootPosition,
  centerFrom,
  isDefaultCalibration,
} from "./faceCalibration";
import { mapNativeFrameToPose, nativePoseAt } from "./nativePose";

const calibration = (
  patch: Partial<CalibrationSettings>,
): CalibrationSettings => ({ ...DEFAULT_CALIBRATION, ...patch });

const all = (value: number) => ({ x: value, y: value, z: value });
const POSITIONS = [-3, -1, -0.45, -0.1, 0, 0.1, 0.25, 0.45, 1, 3].map((x) => ({
  x,
  y: x / 2,
  z: -x,
}));

const frame = (position: { x: number; y: number; z: number }) =>
  ({
    schemaVersion: 1,
    timestampMs: 1,
    source: "native",
    tracking: { status: "tracking", confidence: 1 },
    face: { position, rotation: { pitch: 0.2, yaw: -0.3, roll: 0.1 } },
    eyes: { leftOpen: 0.9, rightOpen: 0.8, gaze: { x: 0.1, y: 0.2 } },
    mouth: { open: 0.4, smile: 0.5 },
  }) satisfies NativeMotionFrame;

describe("face-following calibration", () => {
  it("reproduces the mapping before it by default", () => {
    const clamp = (value: number) => Math.min(1, Math.max(-1, value));
    for (const { x, y, z } of POSITIONS) {
      const expected = [clamp(x) * 3.2, clamp(y) * 2.4, clamp(z) * 0.9];
      for (const shown of [
        calibratedRootPosition({ x, y, z }),
        calibratedRootPosition({ x, y, z }, DEFAULT_CALIBRATION),
        mapNativeFrameToPose(frame({ x, y, z })).rootPosition,
      ]) {
        shown.forEach((value, i) => expect(value).toBeCloseTo(expected[i], 15));
      }
    }
  });

  it("subtracts the center, clamps, takes off the deadzone, then scales", () => {
    const shown = (x: number, patch: Partial<CalibrationSettings>) =>
      calibratedRootPosition(all(x), calibration(patch))[0];
    expect(shown(0.5, { center: all(0.2), sensitivity: all(2) })).toBeCloseTo(
      0.6,
    );
    // The clamp is on the difference: 1 - (-1) = 2 becomes 1.
    expect(shown(1, { center: all(-1), sensitivity: all(2) })).toBe(2);
    const deadzone = { deadzone: all(0.1), sensitivity: all(2) };
    expect(shown(0.1, deadzone)).toBe(0);
    expect(shown(-0.1, deadzone)).toBe(0);
    expect(shown(0.3, deadzone)).toBeCloseTo(0.4);
    expect(shown(-0.3, deadzone)).toBeCloseTo(-0.4);
    expect(shown(1, { sensitivity: all(0) })).toBe(0);
  });

  it("handles each axis on its own", () => {
    const [x, y, z] = calibratedRootPosition(
      { x: 0.5, y: 0.5, z: 0.5 },
      {
        center: { x: 0.5, y: 0, z: 0 },
        sensitivity: { x: 8, y: 2, z: 4 },
        deadzone: { x: 0, y: 0, z: 0.25 },
      },
    );
    expect([x, y, z]).toEqual([0, 1, 1]);
  });

  it("agrees with the Web Preview on defaults, bounds and results", () => {
    expect(DEFAULT_CALIBRATION).toEqual(DEFAULT_FACE_FOLLOWING_CALIBRATION);
    expect(CALIBRATION_BOUNDS).toMatchObject({
      center: {
        min: FACE_FOLLOWING_MIN_CENTER,
        max: FACE_FOLLOWING_MAX_CENTER,
      },
      sensitivity: {
        min: FACE_FOLLOWING_MIN_SENSITIVITY,
        max: FACE_FOLLOWING_MAX_SENSITIVITY,
      },
      deadzone: {
        min: FACE_FOLLOWING_MIN_DEADZONE,
        max: FACE_FOLLOWING_MAX_DEADZONE,
      },
    });
    for (const center of [-1, -0.3, 0, 0.123, 1]) {
      for (const sensitivity of [0, 0.9, 3.2, 8]) {
        for (const deadzone of [0, 0.05, 0.45]) {
          const value = {
            center: all(center),
            sensitivity: all(sensitivity),
            deadzone: all(deadzone),
          };
          for (const position of POSITIONS) {
            const reference = applyFaceFollowingCalibration(position, value);
            calibratedRootPosition(position, value).forEach((shown, i) =>
              expect(shown).toBeCloseTo(reference[i], 15),
            );
          }
        }
      }
    }
  });

  it("puts the avatar in the middle for the face its center came from", () => {
    for (const position of [
      { x: 0.31, y: -0.22, z: 0.07 },
      { x: -1, y: 1, z: 0 },
    ]) {
      const center = centerFrom(position);
      expect(center).toEqual(position);
      const shown = calibratedRootPosition(position, calibration({ center }));
      shown.forEach((value) => expect(value).toBeCloseTo(0, 15));
    }
    expect(centerFrom({ x: 2, y: -2, z: 0.5 })).toEqual({
      x: 1,
      y: -1,
      z: 0.5,
    });
  });

  it("recognizes the defaults by value", () => {
    expect(isDefaultCalibration(structuredClone(DEFAULT_CALIBRATION))).toBe(
      true,
    );
    for (const part of ["center", "sensitivity", "deadzone"] as const) {
      const changed = { ...DEFAULT_CALIBRATION[part], z: 0.4 };
      expect(isDefaultCalibration(calibration({ [part]: changed }))).toBe(
        false,
      );
    }
  });
});

describe("calibrated native pose", () => {
  const strong: CalibrationSettings = {
    center: { x: -0.5, y: 0.5, z: 0.25 },
    sensitivity: all(8),
    deadzone: all(0.2),
  };
  const FRAME = frame({ x: 0.25, y: -0.5, z: 0.75 });
  const sample = (status: "tracking" | "lost" = "tracking") => ({
    frame: { ...FRAME, tracking: { status, confidence: 1 } },
    sessionId: 1,
    ageMs: 10,
    receivedAtMs: 1000,
  });

  it("differs only in the root position, and leaves the frame alone", () => {
    const before = structuredClone(FRAME);
    const plain = mapNativeFrameToPose(FRAME);
    const pose = mapNativeFrameToPose(Object.freeze(FRAME), strong);
    expect(pose.rootPosition).not.toEqual(plain.rootPosition);
    expect(pose).toEqual({ ...plain, rootPosition: pose.rootPosition });
    expect(FRAME).toEqual(before);
  });

  it("is still neutral without a tracked face", () => {
    expect(nativePoseAt(sample(), 1000, strong)).toEqual(
      mapNativeFrameToPose(FRAME, strong),
    );
    expect(nativePoseAt(null, 1000, strong)).toBeNull();
    expect(nativePoseAt(sample("lost"), 1000, strong)).toBeNull();
    expect(nativePoseAt(sample(), 1000 + 1791, strong)).toBeNull();
  });
});
