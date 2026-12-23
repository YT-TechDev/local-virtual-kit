import {
  AXES,
  CALIBRATION_BOUNDS,
  CAMERA_BOUNDS,
  LANGUAGE_PREFERENCES,
  OUTPUT_BACKGROUNDS,
  OUTPUT_RESOLUTIONS,
  PERCENT_MAX,
  PERCENT_MIN,
  PREVIEW_FPS_VALUES,
  STAGE_BACKGROUNDS,
  THEME_PREFERENCES,
  TRACKING_MODES,
  type AxisValues,
  type CalibrationSettings,
  type CameraSettings,
  type NumberBounds,
  type Settings,
} from "./types";

// Strict structural validation with the same rules as the Rust model:
// unknown fields, unknown values, missing fields and out-of-range numbers are
// rejected. Used for IPC responses and by the browser development mock; the
// Rust backend remains the authority for persisted settings.

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: UnknownRecord, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => key in value);
}

function isOneOf<T>(values: readonly T[], value: unknown): value is T {
  return values.includes(value as T);
}

function isPercent(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= PERCENT_MIN &&
    value <= PERCENT_MAX
  );
}

/** True for a finite number in range; nothing is rounded or clamped. */
export function isWithinBounds(
  value: unknown,
  { min, max, integer }: NumberBounds,
): value is number {
  return (
    typeof value === "number" &&
    value >= min &&
    value <= max &&
    (!integer || Number.isInteger(value))
  );
}

/** Returns the validated capture request, or null. */
export function parseCameraSettings(value: unknown): CameraSettings | null {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, ["index", "width", "height", "fps"])
  ) {
    return null;
  }
  const { index, width, height, fps } = value;
  return isWithinBounds(index, CAMERA_BOUNDS.index) &&
    isWithinBounds(width, CAMERA_BOUNDS.width) &&
    isWithinBounds(height, CAMERA_BOUNDS.height) &&
    isWithinBounds(fps, CAMERA_BOUNDS.fps)
    ? { index, width, height, fps }
    : null;
}

function parseAxes(value: unknown, bounds: NumberBounds): AxisValues | null {
  if (!isRecord(value) || !hasExactKeys(value, AXES)) return null;
  const { x, y, z } = value;
  return isWithinBounds(x, bounds) &&
    isWithinBounds(y, bounds) &&
    isWithinBounds(z, bounds)
    ? { x, y, z }
    : null;
}

function parseCalibrationSettings(value: unknown): CalibrationSettings | null {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, ["center", "sensitivity", "deadzone"])
  ) {
    return null;
  }
  const center = parseAxes(value.center, CALIBRATION_BOUNDS.center);
  const sensitivity = parseAxes(
    value.sensitivity,
    CALIBRATION_BOUNDS.sensitivity,
  );
  const deadzone = parseAxes(value.deadzone, CALIBRATION_BOUNDS.deadzone);
  return center && sensitivity && deadzone
    ? { center, sensitivity, deadzone }
    : null;
}

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

/** Returns validated settings (color normalized to lowercase), or null. */
export function parseSettings(value: unknown): Settings | null {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, [
      "language",
      "theme",
      "tracking",
      "camera",
      "calibration",
      "avatar",
      "output",
      "performance",
    ])
  ) {
    return null;
  }
  const { language, theme, tracking, avatar, output, performance } = value;
  if (
    !isOneOf(LANGUAGE_PREFERENCES, language) ||
    !isOneOf(THEME_PREFERENCES, theme)
  ) {
    return null;
  }
  if (
    !isRecord(tracking) ||
    !hasExactKeys(tracking, ["mode", "smoothing", "amplitude"]) ||
    !isOneOf(TRACKING_MODES, tracking.mode) ||
    !isPercent(tracking.smoothing) ||
    !isPercent(tracking.amplitude)
  ) {
    return null;
  }
  const camera = parseCameraSettings(value.camera);
  const calibration = parseCalibrationSettings(value.calibration);
  if (!camera || !calibration) return null;
  if (
    !isRecord(avatar) ||
    !hasExactKeys(avatar, ["color", "grid", "stage"]) ||
    typeof avatar.color !== "string" ||
    !HEX_COLOR.test(avatar.color) ||
    typeof avatar.grid !== "boolean" ||
    !isOneOf(STAGE_BACKGROUNDS, avatar.stage)
  ) {
    return null;
  }
  if (
    !isRecord(output) ||
    !hasExactKeys(output, ["resolution", "background"]) ||
    !isOneOf(OUTPUT_RESOLUTIONS, output.resolution) ||
    !isOneOf(OUTPUT_BACKGROUNDS, output.background)
  ) {
    return null;
  }
  if (
    !isRecord(performance) ||
    !hasExactKeys(performance, ["previewFps"]) ||
    !isOneOf(PREVIEW_FPS_VALUES, performance.previewFps)
  ) {
    return null;
  }
  return {
    language,
    theme,
    tracking: {
      mode: tracking.mode,
      smoothing: tracking.smoothing,
      amplitude: tracking.amplitude,
    },
    camera,
    calibration,
    avatar: {
      color: avatar.color.toLowerCase(),
      grid: avatar.grid,
      stage: avatar.stage,
    },
    output: { resolution: output.resolution, background: output.background },
    performance: { previewFps: performance.previewFps },
  };
}
