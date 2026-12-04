import {
  parsePublicMotionFrameText,
  type AnyMotionFrame,
} from "@lvk/motion-protocol";
import { isFreshMotionFrame } from "./nativeMotionFrameFreshness";

export const parseFreshNativeMotionFrame = (
  data: unknown,
  latestTimestampMs: number,
): AnyMotionFrame | null => {
  const parsed = parsePublicMotionFrameText(data);
  if (!parsed.ok || parsed.frame.source !== "native") {
    return null;
  }

  return isFreshMotionFrame(parsed.frame, latestTimestampMs)
    ? parsed.frame
    : null;
};
