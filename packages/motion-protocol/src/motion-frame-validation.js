const TRACKING_STATUSES = new Set(["not_started", "tracking", "lost"]);
const MOTION_FRAME_SOURCES = new Set(["dummy", "native"]);

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
const isRecord = (value) => {
  return typeof value === "object" && value !== null && !Array.isArray(value);
};

/**
 * @param {unknown} value
 * @returns {value is number}
 */
const isFiniteNumber = (value) => {
  return typeof value === "number" && Number.isFinite(value);
};

/**
 * @param {unknown} value
 * @returns {value is import("./motion-frame").MotionFrameSource}
 */
const isMotionFrameSource = (value) => {
  return typeof value === "string" && MOTION_FRAME_SOURCES.has(value);
};

/**
 * @param {unknown} value
 * @returns {value is import("./motion-frame").TrackingStatus}
 */
const isTrackingStatus = (value) => {
  return typeof value === "string" && TRACKING_STATUSES.has(value);
};

/**
 * @param {unknown} value
 * @returns {value is import("./motion-frame").Vector2}
 */
const isVector2 = (value) => {
  return isRecord(value) && isFiniteNumber(value.x) && isFiniteNumber(value.y);
};

/**
 * @param {unknown} value
 * @returns {value is import("./motion-frame").Vector3}
 */
const isVector3 = (value) => {
  return (
    isRecord(value) &&
    isFiniteNumber(value.x) &&
    isFiniteNumber(value.y) &&
    isFiniteNumber(value.z)
  );
};

/**
 * @param {unknown} value
 * @returns {value is import("./motion-frame").EulerRotation}
 */
const isEulerRotation = (value) => {
  return (
    isRecord(value) &&
    isFiniteNumber(value.pitch) &&
    isFiniteNumber(value.yaw) &&
    isFiniteNumber(value.roll)
  );
};

/**
 * Validates the v0.1 MotionFrame shape without depending on renderer,
 * desktop, native, or platform runtime APIs.
 *
 * @param {unknown} value
 * @returns {value is import("./motion-frame").MotionFrame}
 */
export const isMotionFrame = (value) => {
  if (!isRecord(value)) {
    return false;
  }

  if (
    value.schemaVersion !== 1 ||
    !isMotionFrameSource(value.source) ||
    !isFiniteNumber(value.timestampMs)
  ) {
    return false;
  }

  if (!isRecord(value.tracking) || !isTrackingStatus(value.tracking.status)) {
    return false;
  }

  if (!isFiniteNumber(value.tracking.confidence)) {
    return false;
  }

  if (
    !isRecord(value.face) ||
    !isVector3(value.face.position) ||
    !isEulerRotation(value.face.rotation)
  ) {
    return false;
  }

  if (
    !isRecord(value.eyes) ||
    !isFiniteNumber(value.eyes.leftOpen) ||
    !isFiniteNumber(value.eyes.rightOpen)
  ) {
    return false;
  }

  if (!isVector2(value.eyes.gaze)) {
    return false;
  }

  if (
    !isRecord(value.mouth) ||
    !isFiniteNumber(value.mouth.open) ||
    !isFiniteNumber(value.mouth.smile)
  ) {
    return false;
  }

  return true;
};

/**
 * Validates native bridge MotionFrame input. Native bridge frames must use
 * the v0.1 MotionFrame schema and `source: "native"`.
 *
 * @param {unknown} value
 * @returns {value is import("./motion-frame").MotionFrame & { source: "native" }}
 */
export const isNativeMotionFrame = (value) => {
  return isMotionFrame(value) && value.source === "native";
};

/**
 * @param {unknown} data
 * @returns {(import("./motion-frame").MotionFrame & { source: "native" }) | null}
 */
export const parseNativeMotionFrameJson = (data) => {
  if (typeof data !== "string") {
    return null;
  }

  try {
    const parsed = JSON.parse(data);
    return isNativeMotionFrame(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

// ---------------------------------------------------------------------------
// MotionFrame v2 foundation (dormant).
//
// The exports above are the unchanged v1 API. Everything below is additive:
// strict v2 validation, canonical projection for v1 and v2, and the bounded
// public text parser. No in-repository producer or consumer uses these yet.
// ---------------------------------------------------------------------------

/** Maximum UTF-8 byte length of one public MotionFrame text. */
export const PUBLIC_MOTION_FRAME_MAX_BYTES = /** @type {const} */ (2048);

/** Maximum public `upperBody.ageMs` value (inclusive). */
export const PUBLIC_MAX_OBSERVATION_AGE_MS = /** @type {const} */ (400);

const DIRECTION_NORM_TOLERANCE = 1e-3;

const UPPER_BODY_PART_NAMES = /** @type {const} */ ([
  "shoulderLine",
  "leftUpperArm",
  "leftForearm",
  "rightUpperArm",
  "rightForearm",
]);

const UPPER_BODY_PART_COUNT = UPPER_BODY_PART_NAMES.length;

const V2_FRAME_KEYS = [
  "schemaVersion",
  "timestampMs",
  "source",
  "tracking",
  "face",
  "eyes",
  "mouth",
  "upperBody",
];
const TRACKING_KEYS = ["status", "confidence"];
const FACE_KEYS = ["position", "rotation"];
const VECTOR3_KEYS = ["x", "y", "z"];
const EULER_KEYS = ["pitch", "yaw", "roll"];
const EYES_KEYS = ["leftOpen", "rightOpen", "gaze"];
const VECTOR2_KEYS = ["x", "y"];
const MOUTH_KEYS = ["open", "smile"];
const OBSERVATION_REGION_KEYS = ["state", "observationId", "ageMs", "parts"];
const NO_DETECTION_REGION_KEYS = ["state", "observationId", "ageMs"];
const STATE_ONLY_REGION_KEYS = ["state"];

/**
 * True when `record` has exactly the listed own keys: no missing key, no
 * additional key, and no symbol or non-enumerable extras.
 *
 * @param {Record<string, unknown>} record
 * @param {readonly string[]} allowedKeys
 * @returns {boolean}
 */
const hasExactKeys = (record, allowedKeys) => {
  const ownKeys = Reflect.ownKeys(record);

  if (ownKeys.length !== allowedKeys.length) {
    return false;
  }

  return ownKeys.every(
    (key) => typeof key === "string" && allowedKeys.includes(key),
  );
};

/**
 * @param {Record<string, unknown>} record
 * @param {string} key
 * @returns {boolean}
 */
const hasOwn = (record, key) =>
  Object.prototype.hasOwnProperty.call(record, key);

/**
 * @param {unknown} value
 * @returns {value is import("./motion-frame").Vector2}
 */
const isStrictVector2 = (value) => {
  return (
    isRecord(value) && hasExactKeys(value, VECTOR2_KEYS) && isVector2(value)
  );
};

/**
 * @param {unknown} value
 * @returns {value is import("./motion-frame").Vector3}
 */
const isStrictVector3 = (value) => {
  return (
    isRecord(value) && hasExactKeys(value, VECTOR3_KEYS) && isVector3(value)
  );
};

/**
 * @param {unknown} value
 * @returns {value is import("./motion-frame").EulerRotation}
 */
const isStrictEulerRotation = (value) => {
  return (
    isRecord(value) && hasExactKeys(value, EULER_KEYS) && isEulerRotation(value)
  );
};

/**
 * V-DIR: finite components in [-1, 1] and `abs(norm - 1) <= 1e-3`.
 *
 * @param {unknown} value
 * @returns {value is import("./motion-frame").Direction3}
 */
const isDirection3 = (value) => {
  if (!isStrictVector3(value)) {
    return false;
  }

  const { x, y, z } = value;

  if (x < -1 || x > 1 || y < -1 || y > 1 || z < -1 || z > 1) {
    return false;
  }

  const norm = Math.sqrt(x * x + y * y + z * z);
  return Math.abs(norm - 1) <= DIRECTION_NORM_TOLERANCE;
};

/**
 * @param {unknown} value
 * @returns {boolean}
 */
const isObservationId = (value) => {
  return Number.isSafeInteger(value) && /** @type {number} */ (value) >= 1;
};

/**
 * @param {unknown} value
 * @returns {boolean}
 */
const isObservationAgeMs = (value) => {
  return (
    Number.isInteger(value) &&
    /** @type {number} */ (value) >= 0 &&
    /** @type {number} */ (value) <= PUBLIC_MAX_OBSERVATION_AGE_MS
  );
};

/**
 * Validates `upperBody.parts` for `observed` (exactly five parts) or
 * `partial` (one to four parts), including V-DIR, V-HEMI, and V-DEP.
 *
 * @param {unknown} value
 * @param {"observed" | "partial"} state
 * @returns {boolean}
 */
const isUpperBodyParts = (value, state) => {
  if (!isRecord(value)) {
    return false;
  }

  const ownKeys = Reflect.ownKeys(value);
  const partCount = ownKeys.length;

  if (
    !ownKeys.every(
      (key) =>
        typeof key === "string" &&
        /** @type {readonly string[]} */ (UPPER_BODY_PART_NAMES).includes(key),
    )
  ) {
    return false;
  }

  if (state === "observed" && partCount !== UPPER_BODY_PART_COUNT) {
    return false;
  }

  if (
    state === "partial" &&
    (partCount < 1 || partCount > UPPER_BODY_PART_COUNT - 1)
  ) {
    return false;
  }

  for (const name of UPPER_BODY_PART_NAMES) {
    if (hasOwn(value, name) && !isDirection3(value[name])) {
      return false;
    }
  }

  // V-HEMI: shoulderLine points toward +X whenever present.
  if (hasOwn(value, "shoulderLine")) {
    const shoulderLine = /** @type {import("./motion-frame").Direction3} */ (
      value.shoulderLine
    );

    if (!(shoulderLine.x > 0)) {
      return false;
    }
  }

  // V-DEP: a forearm requires the same-side upper arm.
  if (hasOwn(value, "leftForearm") && !hasOwn(value, "leftUpperArm")) {
    return false;
  }

  if (hasOwn(value, "rightForearm") && !hasOwn(value, "rightUpperArm")) {
    return false;
  }

  return true;
};

/**
 * @param {unknown} value
 * @returns {value is import("./motion-frame").UpperBodyRegion}
 */
const isUpperBodyRegion = (value) => {
  if (!isRecord(value)) {
    return false;
  }

  switch (value.state) {
    case "observed":
    case "partial":
      return (
        hasExactKeys(value, OBSERVATION_REGION_KEYS) &&
        isObservationId(value.observationId) &&
        isObservationAgeMs(value.ageMs) &&
        isUpperBodyParts(value.parts, value.state)
      );
    case "no_detection":
      return (
        hasExactKeys(value, NO_DETECTION_REGION_KEYS) &&
        isObservationId(value.observationId) &&
        isObservationAgeMs(value.ageMs)
      );
    case "unobserved":
    case "unavailable":
    case "failed":
      return hasExactKeys(value, STATE_ONLY_REGION_KEYS);
    default:
      return false;
  }
};

/**
 * Strictly validates a MotionFrame v2 value: exact keys at every object
 * level, v1-inherited fields with their unchanged v1 numeric domain, and the
 * `upperBody` state, numeric, and cross-field rules. Both `native` and
 * `dummy` sources are accepted; native transport callers must additionally
 * require `source === "native"`.
 *
 * @param {unknown} value
 * @returns {value is import("./motion-frame").MotionFrameV2}
 */
export const isMotionFrameV2 = (value) => {
  if (!isRecord(value) || !hasExactKeys(value, V2_FRAME_KEYS)) {
    return false;
  }

  if (
    value.schemaVersion !== 2 ||
    !isMotionFrameSource(value.source) ||
    !isFiniteNumber(value.timestampMs)
  ) {
    return false;
  }

  const { tracking, face, eyes, mouth } = value;

  if (
    !isRecord(tracking) ||
    !hasExactKeys(tracking, TRACKING_KEYS) ||
    !isTrackingStatus(tracking.status) ||
    !isFiniteNumber(tracking.confidence)
  ) {
    return false;
  }

  if (
    !isRecord(face) ||
    !hasExactKeys(face, FACE_KEYS) ||
    !isStrictVector3(face.position) ||
    !isStrictEulerRotation(face.rotation)
  ) {
    return false;
  }

  if (
    !isRecord(eyes) ||
    !hasExactKeys(eyes, EYES_KEYS) ||
    !isFiniteNumber(eyes.leftOpen) ||
    !isFiniteNumber(eyes.rightOpen) ||
    !isStrictVector2(eyes.gaze)
  ) {
    return false;
  }

  if (
    !isRecord(mouth) ||
    !hasExactKeys(mouth, MOUTH_KEYS) ||
    !isFiniteNumber(mouth.open) ||
    !isFiniteNumber(mouth.smile)
  ) {
    return false;
  }

  return isUpperBodyRegion(value.upperBody);
};

/**
 * @param {import("./motion-frame").Vector3} value
 * @returns {import("./motion-frame").Vector3}
 */
const projectVector3 = (value) => ({ x: value.x, y: value.y, z: value.z });

/**
 * Builds the canonical Face-lane projection shared by v1 and v2, reading only
 * allowlisted properties. Never spreads the input.
 *
 * @param {import("./motion-frame").AnyMotionFrame} frame
 */
const projectFaceFields = (frame) => ({
  timestampMs: frame.timestampMs,
  source: frame.source,
  tracking: {
    status: frame.tracking.status,
    confidence: frame.tracking.confidence,
  },
  face: {
    position: projectVector3(frame.face.position),
    rotation: {
      pitch: frame.face.rotation.pitch,
      yaw: frame.face.rotation.yaw,
      roll: frame.face.rotation.roll,
    },
  },
  eyes: {
    leftOpen: frame.eyes.leftOpen,
    rightOpen: frame.eyes.rightOpen,
    gaze: {
      x: frame.eyes.gaze.x,
      y: frame.eyes.gaze.y,
    },
  },
  mouth: {
    open: frame.mouth.open,
    smile: frame.mouth.smile,
  },
});

/**
 * Returns a new canonical v1 MotionFrame containing only the v1 allowlisted
 * properties, in canonical key order. Unknown properties are removed at every
 * nesting level. Throws a `TypeError` when the input is not a valid v1 frame
 * under the existing lenient v1 rules (`isMotionFrame`).
 *
 * @param {import("./motion-frame").MotionFrame} frame
 * @returns {import("./motion-frame").MotionFrame}
 */
export const projectMotionFrameV1 = (frame) => {
  if (!isMotionFrame(frame)) {
    throw new TypeError("projectMotionFrameV1 requires a valid v1 MotionFrame");
  }

  const faceFields = projectFaceFields(frame);

  return {
    schemaVersion: 1,
    timestampMs: faceFields.timestampMs,
    source: faceFields.source,
    tracking: faceFields.tracking,
    face: faceFields.face,
    eyes: faceFields.eyes,
    mouth: faceFields.mouth,
  };
};

/**
 * @param {import("./motion-frame").UpperBodyParts} parts
 * @returns {import("./motion-frame").UpperBodyParts}
 */
const projectPartialParts = (parts) => {
  /** @type {import("./motion-frame").UpperBodyParts} */
  const projected = {};

  for (const name of UPPER_BODY_PART_NAMES) {
    const direction = hasOwn(parts, name) ? parts[name] : undefined;

    if (direction !== undefined) {
      projected[name] = projectVector3(direction);
    }
  }

  return projected;
};

/**
 * @param {Required<import("./motion-frame").UpperBodyParts>} parts
 * @returns {Required<import("./motion-frame").UpperBodyParts>}
 */
const projectObservedParts = (parts) => ({
  shoulderLine: projectVector3(parts.shoulderLine),
  leftUpperArm: projectVector3(parts.leftUpperArm),
  leftForearm: projectVector3(parts.leftForearm),
  rightUpperArm: projectVector3(parts.rightUpperArm),
  rightForearm: projectVector3(parts.rightForearm),
});

/**
 * @param {import("./motion-frame").UpperBodyRegion} region
 * @returns {import("./motion-frame").UpperBodyRegion}
 */
const projectUpperBodyRegion = (region) => {
  switch (region.state) {
    case "observed":
      return {
        state: "observed",
        observationId: region.observationId,
        ageMs: region.ageMs,
        parts: projectObservedParts(region.parts),
      };
    case "partial":
      return {
        state: "partial",
        observationId: region.observationId,
        ageMs: region.ageMs,
        parts: projectPartialParts(region.parts),
      };
    case "no_detection":
      return {
        state: "no_detection",
        observationId: region.observationId,
        ageMs: region.ageMs,
      };
    default:
      return { state: region.state };
  }
};

/**
 * Canonical v2 projection, built independently of the validator. Callers must
 * validate with `isMotionFrameV2` first.
 *
 * @param {import("./motion-frame").MotionFrameV2} frame
 * @returns {import("./motion-frame").MotionFrameV2}
 */
const projectMotionFrameV2 = (frame) => {
  const faceFields = projectFaceFields(frame);

  return {
    schemaVersion: 2,
    timestampMs: faceFields.timestampMs,
    source: faceFields.source,
    tracking: faceFields.tracking,
    face: faceFields.face,
    eyes: faceFields.eyes,
    mouth: faceFields.mouth,
    upperBody: projectUpperBodyRegion(frame.upperBody),
  };
};

/**
 * True when the UTF-8 encoding of `text` is longer than `maxBytes`.
 * Unpaired surrogates count as 3 bytes (encoded as U+FFFD, as `TextEncoder`
 * would). Uses only ECMAScript string operations, so it has no DOM or Node.js
 * runtime dependency. Every UTF-16 code unit encodes to at least one byte,
 * so input longer than `maxBytes` code units is rejected without scanning.
 *
 * @param {string} text
 * @param {number} maxBytes
 * @returns {boolean}
 */
const exceedsUtf8ByteLength = (text, maxBytes) => {
  if (text.length > maxBytes) {
    return true;
  }

  let bytes = 0;

  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charCodeAt(index);

    if (unit < 0x80) {
      bytes += 1;
    } else if (unit < 0x800) {
      bytes += 2;
    } else if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = index + 1 < text.length ? text.charCodeAt(index + 1) : 0;

      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }

    if (bytes > maxBytes) {
      return true;
    }
  }

  return false;
};

/**
 * @param {import("./motion-frame").PublicMotionFrameParseFailureReason} reason
 * @returns {import("./motion-frame").PublicMotionFrameParseResult}
 */
const parseFailure = (reason) => ({ ok: false, reason });

/**
 * Bounded, hardened public MotionFrame text parser.
 *
 * 1. Rejects non-string input.
 * 2. Rejects text above `PUBLIC_MOTION_FRAME_MAX_BYTES` UTF-8 bytes before
 *    JSON parsing.
 * 3. Parses JSON (`JSON.parse`; duplicate keys keep the last value).
 * 4. Discriminates `schemaVersion` exactly (`1` or `2`).
 * 5. Validates v1 leniently (`isMotionFrame`) or v2 strictly
 *    (`isMotionFrameV2`).
 * 6. Returns only a newly constructed canonical projection, never the parsed
 *    object. Failure reasons are fixed strings and never contain input.
 *
 * Both `native` and `dummy` sources are accepted. Native transport callers
 * must additionally require `frame.source === "native"`.
 *
 * @param {unknown} text
 * @returns {import("./motion-frame").PublicMotionFrameParseResult}
 */
export const parsePublicMotionFrameText = (text) => {
  if (typeof text !== "string") {
    return parseFailure("not_string");
  }

  if (exceedsUtf8ByteLength(text, PUBLIC_MOTION_FRAME_MAX_BYTES)) {
    return parseFailure("too_large");
  }

  /** @type {unknown} */
  let parsed;

  try {
    parsed = JSON.parse(text);
  } catch {
    return parseFailure("invalid_json");
  }

  if (!isRecord(parsed)) {
    return parseFailure("invalid_frame");
  }

  if (parsed.schemaVersion === 1) {
    return isMotionFrame(parsed)
      ? { ok: true, version: 1, frame: projectMotionFrameV1(parsed) }
      : parseFailure("invalid_frame");
  }

  if (parsed.schemaVersion === 2) {
    return isMotionFrameV2(parsed)
      ? { ok: true, version: 2, frame: projectMotionFrameV2(parsed) }
      : parseFailure("invalid_frame");
  }

  return parseFailure("unsupported_version");
};
