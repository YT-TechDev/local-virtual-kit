import type { AnyMotionFrame } from "@lvk/motion-protocol";

export const isFreshMotionFrame = (
  frame: AnyMotionFrame | null,
  latestTimestampMs: number,
): frame is AnyMotionFrame => {
  return frame !== null && frame.timestampMs > latestTimestampMs;
};
