import type {
  Direction3,
  MotionFrame,
  MotionFrameV2,
  UpperBodyRegion,
} from "./motion-frame";
import { createNeutralMotionFrame } from "./constants";
import { PUBLIC_MAX_OBSERVATION_AGE_MS } from "./motion-frame-validation.js";

const clamp01 = (value: number): number => Math.min(1, Math.max(0, value));

export const createDummyMotionFrame = (
  timestampMs: number = Date.now(),
): MotionFrame => {
  const seconds = timestampMs / 1000;
  const frame = createNeutralMotionFrame(timestampMs);

  return {
    ...frame,
    source: "dummy",
    face: {
      position: {
        x: Math.sin(seconds * 0.8) * 0.05,
        y: Math.sin(seconds * 0.6) * 0.04,
        z: 0,
      },
      rotation: {
        pitch: Math.sin(seconds * 0.7) * 0.12,
        yaw: Math.sin(seconds * 0.9) * 0.18,
        roll: Math.sin(seconds * 0.5) * 0.08,
      },
    },
    eyes: {
      leftOpen: clamp01(0.85 + Math.sin(seconds * 3) * 0.15),
      rightOpen: clamp01(0.85 + Math.sin(seconds * 3 + 0.2) * 0.15),
      gaze: {
        x: Math.sin(seconds * 0.9) * 0.25,
        y: Math.sin(seconds * 0.7) * 0.15,
      },
    },
    mouth: {
      open: clamp01(0.25 + Math.sin(seconds * 4) * 0.2),
      smile: clamp01(0.35 + Math.sin(seconds * 0.8) * 0.15),
    },
  };
};

/**
 * Explicit synthetic observation identity and age for
 * `createDummyMotionFrameV2`. `observationId` must be a safe integer >= 1 and
 * `ageMs` an integer in [0, PUBLIC_MAX_OBSERVATION_AGE_MS].
 */
export type DummyUpperBodyObservation = {
  observationId: number;
  ageMs: number;
};

/** Unit direction from a swing angle in the XY plane and a tilt toward +Z. */
const syntheticLimbDirection = (swing: number, tilt: number): Direction3 => ({
  x: Math.sin(swing) * Math.cos(tilt),
  y: -Math.cos(swing) * Math.cos(tilt),
  z: Math.sin(tilt),
});

const mirrorAcrossYZ = (direction: Direction3): Direction3 => ({
  x: -direction.x,
  y: direction.y,
  z: direction.z,
});

const assertDummyObservation = (
  observation: DummyUpperBodyObservation,
): void => {
  if (
    !Number.isSafeInteger(observation.observationId) ||
    observation.observationId < 1
  ) {
    throw new RangeError(
      "createDummyMotionFrameV2 requires a safe integer observationId >= 1",
    );
  }

  if (
    !Number.isInteger(observation.ageMs) ||
    observation.ageMs < 0 ||
    observation.ageMs > PUBLIC_MAX_OBSERVATION_AGE_MS
  ) {
    throw new RangeError(
      "createDummyMotionFrameV2 requires an integer ageMs within the public bound",
    );
  }
};

/**
 * Explicitly selected synthetic MotionFrame v2 generator for development and
 * fixtures. It never accesses a camera, backend, model, or network, and no
 * application selects it automatically. The v1 `createDummyMotionFrame`
 * remains the default dummy generator.
 *
 * Face fields equal `createDummyMotionFrame(timestampMs)`. Without an explicit
 * `observation`, `upperBody` is `{ state: "unobserved" }`: the generator never
 * invents observation identity or timing. With an explicit `observation`,
 * `upperBody` is `observed` with five deterministic synthetic directions in
 * Camera Frame C derived from `timestampMs`.
 */
export const createDummyMotionFrameV2 = (
  timestampMs: number = Date.now(),
  observation?: DummyUpperBodyObservation,
): MotionFrameV2 => {
  const faceFrame = createDummyMotionFrame(timestampMs);
  let upperBody: UpperBodyRegion = { state: "unobserved" };

  if (observation !== undefined) {
    assertDummyObservation(observation);

    const seconds = timestampMs / 1000;
    const torsoYaw = Math.sin(seconds * 0.5) * 0.35;
    const torsoRoll = Math.sin(seconds * 0.4) * 0.08;

    upperBody = {
      state: "observed",
      observationId: observation.observationId,
      ageMs: observation.ageMs,
      parts: {
        shoulderLine: {
          x: Math.cos(torsoRoll) * Math.cos(torsoYaw),
          y: Math.sin(torsoRoll),
          z: Math.cos(torsoRoll) * Math.sin(torsoYaw),
        },
        leftUpperArm: syntheticLimbDirection(
          0.35 + Math.sin(seconds * 0.9) * 0.2,
          Math.sin(seconds * 0.6) * 0.1,
        ),
        leftForearm: syntheticLimbDirection(
          0.55 + Math.sin(seconds * 1.3) * 0.35,
          0.3 + Math.sin(seconds * 0.7) * 0.2,
        ),
        rightUpperArm: mirrorAcrossYZ(
          syntheticLimbDirection(
            0.35 + Math.sin(seconds * 0.8 + 1) * 0.2,
            Math.sin(seconds * 0.5 + 0.4) * 0.1,
          ),
        ),
        rightForearm: mirrorAcrossYZ(
          syntheticLimbDirection(
            0.55 + Math.sin(seconds * 1.1 + 0.5) * 0.35,
            0.3 + Math.sin(seconds * 0.9 + 0.3) * 0.2,
          ),
        ),
      },
    };
  }

  return {
    schemaVersion: 2,
    timestampMs: faceFrame.timestampMs,
    source: "dummy",
    tracking: faceFrame.tracking,
    face: faceFrame.face,
    eyes: faceFrame.eyes,
    mouth: faceFrame.mouth,
    upperBody,
  };
};
