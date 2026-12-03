export type MotionFrameSource = "dummy" | "native";

export type TrackingStatus = "not_started" | "tracking" | "lost";

export type Vector2 = {
  x: number;
  y: number;
};

export type Vector3 = {
  x: number;
  y: number;
  z: number;
};

export type EulerRotation = {
  pitch: number;
  yaw: number;
  roll: number;
};

export type TrackingQuality = {
  status: TrackingStatus;
  confidence: number;
};

export type FacePose = {
  position: Vector3;
  rotation: EulerRotation;
};

export type EyeState = {
  leftOpen: number;
  rightOpen: number;
  gaze: Vector2;
};

export type MouthState = {
  open: number;
  smile: number;
};

export type MotionFrame = {
  schemaVersion: 1;
  timestampMs: number;
  source: MotionFrameSource;
  tracking: TrackingQuality;
  face: FacePose;
  eyes: EyeState;
  mouth: MouthState;
};

// ---------------------------------------------------------------------------
// MotionFrame v2 (dormant). v2 is an additional schema version; the v1
// `MotionFrame` type above is unchanged. No in-repository producer emits v2
// and no in-repository consumer is wired to the v2 entry points yet.
// ---------------------------------------------------------------------------

/**
 * Public upper-body region state.
 *
 * - `observed`: current observation, all five parts present.
 * - `partial`: current observation, one to four parts present.
 * - `no_detection`: current observation, no usable upper body found.
 * - `unobserved`: lane running, but no current observation is published.
 * - `unavailable`: lane not running yet, or not running.
 * - `failed`: ordinary terminal Pose failure for this producer session. It
 *   does not imply that helper-process cleanup was confirmed, and it is never
 *   used to represent a containment-integrity failure.
 */
export type UpperBodyState =
  | "observed"
  | "partial"
  | "no_detection"
  | "unobserved"
  | "unavailable"
  | "failed";

/**
 * Unit direction in Camera Frame C: +X toward the right edge of the
 * unmirrored camera image, +Y toward the top edge, +Z from the scene toward
 * the camera. Each component is finite and in [-1, 1];
 * `abs(norm - 1) <= 1e-3`.
 */
export type Direction3 = Vector3;

/**
 * Absolute segment directions in Camera Frame C. Part labels are anatomical
 * sides of the subject. A missing part is an omitted property.
 */
export type UpperBodyParts = {
  /** Right shoulder to left shoulder. `x > 0` whenever present. */
  shoulderLine?: Direction3;
  /** Left shoulder to left elbow. */
  leftUpperArm?: Direction3;
  /** Left elbow to left wrist. Requires `leftUpperArm`. */
  leftForearm?: Direction3;
  /** Right shoulder to right elbow. */
  rightUpperArm?: Direction3;
  /** Right elbow to right wrist. Requires `rightUpperArm`. */
  rightForearm?: Direction3;
};

export type UpperBodyRegion =
  | {
      state: "observed";
      observationId: number;
      ageMs: number;
      parts: Required<UpperBodyParts>;
    }
  | {
      state: "partial";
      observationId: number;
      ageMs: number;
      parts: UpperBodyParts;
    }
  | {
      state: "no_detection";
      observationId: number;
      ageMs: number;
    }
  | {
      state: "unobserved" | "unavailable" | "failed";
    };

/**
 * MotionFrame v2: every v1 field with unchanged meaning (`tracking` stays
 * Face-specific), plus the required `upperBody` region.
 */
export type MotionFrameV2 = Omit<MotionFrame, "schemaVersion"> & {
  schemaVersion: 2;
  upperBody: UpperBodyRegion;
};

export type AnyMotionFrame = MotionFrame | MotionFrameV2;

/** Bounded, non-sensitive failure reasons of `parsePublicMotionFrameText`. */
export type PublicMotionFrameParseFailureReason =
  | "not_string"
  | "too_large"
  | "invalid_json"
  | "unsupported_version"
  | "invalid_frame";

export type PublicMotionFrameParseResult =
  | { ok: true; version: 1; frame: MotionFrame }
  | { ok: true; version: 2; frame: MotionFrameV2 }
  | { ok: false; reason: PublicMotionFrameParseFailureReason };
