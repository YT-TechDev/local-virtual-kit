// Frontend mirror of the Rust settings model (src-tauri/src/settings/model.rs).
// Rust owns validation and persistence; these types describe the wire format.
// The shared fixture fixtures/settings/default-settings.v1.json keeps the
// defaults of both sides identical (checked by tests on both sides).

export const SETTINGS_SCHEMA_VERSION = 1;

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

export type LanguagePreference = (typeof LANGUAGE_PREFERENCES)[number];
export type ThemePreference = (typeof THEME_PREFERENCES)[number];
export type TrackingMode = (typeof TRACKING_MODES)[number];
export type StageBackground = (typeof STAGE_BACKGROUNDS)[number];
export type OutputResolution = (typeof OUTPUT_RESOLUTIONS)[number];
export type OutputBackground = (typeof OUTPUT_BACKGROUNDS)[number];
export type PreviewFps = (typeof PREVIEW_FPS_VALUES)[number];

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

export const DEFAULT_SETTINGS: Settings = Object.freeze({
  language: "system",
  theme: "dark",
  tracking: Object.freeze({ mode: "face", smoothing: 65, amplitude: 75 }),
  avatar: Object.freeze({ color: "#7774e8", grid: true, stage: "slate" }),
  output: Object.freeze({ resolution: "1920x1080", background: "transparent" }),
  performance: Object.freeze({ previewFps: 60 }),
});

/** Display label for an output resolution identifier ("1920x1080" -> "1920×1080"). */
export function formatResolution(resolution: OutputResolution): string {
  return resolution.replace("x", "\u00d7");
}
