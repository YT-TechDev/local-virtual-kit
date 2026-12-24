// Frontend mirror of the Rust settings model (src-tauri/src/settings/model.rs).
// Rust owns validation and persistence; these types describe the wire format.
// The shared fixtures in fixtures/settings/ keep the defaults and the accepted
// values of both sides identical (checked by tests on both sides).

export const SETTINGS_SCHEMA_VERSION = 2;

export const LANGUAGE_PREFERENCES = ["system", "en", "ja"] as const;
export const THEME_PREFERENCES = ["dark", "light", "system"] as const;
export const TRACKING_MODES = ["face", "faceUpperBody"] as const;
export const STAGE_BACKGROUNDS = ["slate", "black"] as const;
export const OUTPUT_RESOLUTIONS = [
  "1920x1080",
  "1280x720",
  "1080x1080",
] as const;
export const OUTPUT_BACKGROUNDS = ["transparent", "solid"] as const;
export const PREVIEW_FPS_VALUES = [30, 60] as const;
export const PERCENT_MIN = 0;
export const PERCENT_MAX = 100;
export const AXES = ["x", "y", "z"] as const;

export interface NumberBounds {
  readonly min: number;
  readonly max: number;
  readonly integer: boolean;
}

/** What Native Core accepts as a requested capture, on every camera route. */
export const CAMERA_BOUNDS = {
  index: { min: 0, max: 16, integer: true },
  width: { min: 1, max: 7680, integer: true },
  height: { min: 1, max: 4320, integer: true },
  fps: { min: 1, max: 240, integer: false },
} as const satisfies Record<string, NumberBounds>;

/** As in the Web Preview's `faceFollowingCalibration.ts`. */
export const CALIBRATION_BOUNDS = {
  center: { min: -1, max: 1, integer: false },
  sensitivity: { min: 0, max: 8, integer: false },
  deadzone: { min: 0, max: 0.45, integer: false },
} as const satisfies Record<string, NumberBounds>;

export type LanguagePreference = (typeof LANGUAGE_PREFERENCES)[number];
export type ThemePreference = (typeof THEME_PREFERENCES)[number];
export type TrackingMode = (typeof TRACKING_MODES)[number];
export type StageBackground = (typeof STAGE_BACKGROUNDS)[number];
export type OutputResolution = (typeof OUTPUT_RESOLUTIONS)[number];
export type OutputBackground = (typeof OUTPUT_BACKGROUNDS)[number];
export type PreviewFps = (typeof PREVIEW_FPS_VALUES)[number];
export type Axis = (typeof AXES)[number];
export type AxisValues = { readonly [axis in Axis]: number };

/**
 * What a camera session requests from the camera when it starts. The camera
 * may deliver something else; none of this is measured.
 */
export type CameraSettings = {
  readonly [field in keyof typeof CAMERA_BOUNDS]: number;
};
export type CameraField = keyof CameraSettings;

/**
 * Calibration of the avatar's root position in LVK Studio, applied where a
 * received MotionFrame is mapped to the avatar and nowhere else.
 */
export type CalibrationSettings = {
  readonly [part in keyof typeof CALIBRATION_BOUNDS]: AxisValues;
};

/**
 * Persisted user preferences. Runtime session state (such as whether the
 * simulation is running) is intentionally not part of this type.
 */
export interface Settings {
  readonly language: LanguagePreference;
  readonly theme: ThemePreference;
  readonly tracking: {
    readonly mode: TrackingMode;
    readonly smoothing: number;
    readonly amplitude: number;
  };
  readonly camera: CameraSettings;
  readonly calibration: CalibrationSettings;
  readonly avatar: {
    readonly color: string;
    readonly grid: boolean;
    readonly stage: StageBackground;
  };
  readonly output: {
    readonly resolution: OutputResolution;
    readonly background: OutputBackground;
  };
  readonly performance: {
    readonly previewFps: PreviewFps;
  };
}

export const DEFAULT_CALIBRATION: CalibrationSettings = Object.freeze({
  center: Object.freeze({ x: 0, y: 0, z: 0 }),
  sensitivity: Object.freeze({ x: 3.2, y: 2.4, z: 0.9 }),
  deadzone: Object.freeze({ x: 0, y: 0, z: 0 }),
});

export const DEFAULT_SETTINGS: Settings = Object.freeze({
  language: "system",
  theme: "dark",
  tracking: Object.freeze({ mode: "face", smoothing: 65, amplitude: 75 }),
  camera: Object.freeze({ index: 0, width: 640, height: 480, fps: 60 }),
  calibration: DEFAULT_CALIBRATION,
  avatar: Object.freeze({ color: "#7774e8", grid: true, stage: "slate" }),
  output: Object.freeze({ resolution: "1920x1080", background: "transparent" }),
  performance: Object.freeze({ previewFps: 60 }),
});

/** Display label for an output resolution identifier ("1920x1080" -> "1920×1080"). */
export function formatResolution(resolution: OutputResolution): string {
  return resolution.replace("x", "\u00d7");
}
