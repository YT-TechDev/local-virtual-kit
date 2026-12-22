import type { NativeFrameSample } from "../runtime/nativeSession";
import type { NativeUpperBodySample } from "../runtime/nativeUpperBody";
import type { Settings } from "../settings/types";

/**
 * What moves the avatar. The simulation synthesizes motion while running;
 * the native driver only follows received MotionFrames and otherwise holds
 * the neutral pose. Exactly one driver is active at a time.
 */
export type AvatarDriver =
  | { readonly kind: "simulation"; readonly running: boolean }
  | {
      readonly kind: "native";
      readonly readFrame: () => NativeFrameSample | null;
      readonly readUpperBody: () => NativeUpperBodySample | null;
    };

/** Inputs shared by the 3D preview and its 2D fallback. */
export interface AvatarViewProps {
  readonly settings: Settings;
  readonly driver: AvatarDriver;
  readonly angle: number;
  readonly zoom: number;
  /** Output composition (OBS page): no grid or floor disc. */
  readonly output: boolean;
  readonly onFps: (value: number) => void;
}

export const DEFAULT_ZOOM = 5.8;
export const FIT_ZOOM = 5;
export const SIDE_ANGLE = -0.5;
