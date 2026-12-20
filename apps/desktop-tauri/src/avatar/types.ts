import type { Settings } from "../settings/types";

/** Inputs shared by the 3D preview and its 2D fallback. */
export interface AvatarViewProps {
  readonly settings: Settings;
  readonly running: boolean;
  readonly angle: number;
  readonly zoom: number;
  /** Output composition (OBS page): no grid or floor disc. */
  readonly output: boolean;
  readonly onFps: (value: number) => void;
}

export const DEFAULT_ZOOM = 5.8;
export const FIT_ZOOM = 5;
export const SIDE_ANGLE = -0.5;
