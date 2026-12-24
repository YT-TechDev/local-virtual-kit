import { NATIVE_FRAME_STALE_MS } from "./nativeRuntime";
import type { NativeFrameSample } from "./nativeSession";

/**
 * How long a received frame counts as current. Rendering, the status and the
 * neutral position all go by this one rule, so an indicator never says that
 * a face is tracked while the avatar is already neutral, or the other way
 * around. The upper body has a rule of its own (`nativeUpperBody.ts`).
 */

/** The part of a sample that decides it. */
export type FrameAge = Pick<NativeFrameSample, "ageMs" | "receivedAtMs">;

/** Age of a sample at local time `nowMs`. */
export function sampleAgeMs(sample: FrameAge, nowMs: number): number {
  return sample.ageMs + Math.max(0, nowMs - sample.receivedAtMs);
}

/** How long a sample stays fresh from `nowMs` on; negative once it is stale. */
export function freshForMs(sample: FrameAge, nowMs: number): number {
  return NATIVE_FRAME_STALE_MS - sampleAgeMs(sample, nowMs);
}

/** Fresh up to and including an age of `NATIVE_FRAME_STALE_MS`. */
export function isSampleFresh(sample: FrameAge, nowMs: number): boolean {
  return freshForMs(sample, nowMs) >= 0;
}
