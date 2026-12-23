import { isCameraRoute, NATIVE_FRAME_STALE_MS } from "../runtime/nativeRuntime";
import type {
  NativeFrameSample,
  NativeSessionStatus,
} from "../runtime/nativeSession";
import type { AxisValues } from "../settings/types";
import { centerFrom } from "./faceCalibration";
import { sampleAgeMs } from "./nativePose";

/**
 * Taking the current face position as the neutral one. It happens once, for
 * an explicit user action, and only from a face that a camera session tracks
 * at that moment. Nothing but the resulting center is kept.
 */

/** Why no neutral position can be taken now. */
export type NeutralCaptureBlock =
  /** Not the desktop app. */
  | "unavailable"
  /** What the backend runs is not known at the moment. */
  | "unknown"
  /** No running camera session: none at all, the dummy route, or an ended one. */
  | "noCameraSession"
  /** The camera session has no fresh frame. */
  | "noFrame"
  /** Its latest frame tracks no face. */
  | "noFace";

/** What the status alone says about it; `takeNeutral` decides. */
export function neutralCaptureBlock(
  status: NativeSessionStatus,
): NeutralCaptureBlock | null {
  if (!status.available) return "unavailable";
  if (status.busy !== null || status.uncertain || status.ipcError !== null) {
    return "unknown";
  }
  if (
    !isCameraRoute(status.route) ||
    status.sessionId === null ||
    status.cleanupPending ||
    (status.phase !== "starting" && status.phase !== "running")
  ) {
    return "noCameraSession";
  }
  if (status.phase !== "running" || !status.receiving) return "noFrame";
  return status.tracking === "tracking" ? null : "noFace";
}

export type NeutralCapture =
  | { readonly ok: true; readonly center: AxisValues }
  | { readonly ok: false; readonly block: NeutralCaptureBlock };

/**
 * The neutral center from the latest frame at local time `nowMs`. `status` and
 * `sample` must be read from the session at that time: a rendered status may
 * be older. The age of the frame is the one that rendering uses, so a frame
 * that no longer moves the avatar cannot be taken either, however often the
 * backend repeated it or for however long it has not answered.
 */
export function takeNeutral(
  status: NativeSessionStatus,
  sample: NativeFrameSample | null,
  nowMs: number,
): NeutralCapture {
  const block = neutralCaptureBlock(status);
  if (block) return { ok: false, block };
  if (
    !sample ||
    sample.sessionId !== status.sessionId ||
    sampleAgeMs(sample, nowMs) > NATIVE_FRAME_STALE_MS
  ) {
    return { ok: false, block: "noFrame" };
  }
  if (sample.frame.tracking.status !== "tracking") {
    return { ok: false, block: "noFace" };
  }
  return { ok: true, center: centerFrom(sample.frame.face.position) };
}
