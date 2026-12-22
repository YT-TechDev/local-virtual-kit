import type { UpperBodyRegion } from "@lvk/motion-protocol";
import type { EffectiveUpperBody } from "./nativeRuntime";

/**
 * Upper-body freshness on the webview's side of the IPC boundary.
 *
 * The backend decides which observation is usable and until when, from every
 * frame it accepted (`src-tauri/src/native_runtime/upper_body.rs`). Its clock
 * cannot be read here, so a snapshot says how long the observation stayed
 * usable when it was taken. The webview counts that time from its request for
 * the snapshot, which is never later than the snapshot itself: however slow a
 * response is, a body never outlives the backend's deadline.
 *
 * Snapshots arrive several times per observation. For the same observation
 * the deadline can only move earlier, so repeated snapshots neither extend
 * nor revive it.
 */

/** The body of the latest applied snapshot. Read it with `upperBodyAt`. */
export interface NativeUpperBodySample {
  readonly sessionId: number;
  readonly region: UpperBodyRegion;
  /**
   * Last local monotonic time (ms) at which the observation in `region` is
   * usable; null for a region without an observation.
   */
  readonly deadlineMs: number | null;
}

const UNOBSERVED: UpperBodyRegion = Object.freeze({ state: "unobserved" });

export interface UpperBodyReceiver {
  /** Takes the body of an applied snapshot requested at `requestedAtMs`. */
  receive(
    sessionId: number,
    body: EffectiveUpperBody,
    requestedAtMs: number,
  ): NativeUpperBodySample;
}

export function createUpperBodyReceiver(): UpperBodyReceiver {
  // The newest observation of the newest session, whatever became of it.
  let mark: {
    readonly sessionId: number;
    readonly observationId: number;
    readonly deadlineMs: number;
  } | null = null;
  return {
    receive(sessionId, { region, remainingMs }, requestedAtMs) {
      if (!("observationId" in region) || remainingMs === null) {
        return { sessionId, region, deadlineMs: null };
      }
      const { observationId } = region;
      const known = mark?.sessionId === sessionId ? mark : null;
      if (known && observationId < known.observationId) {
        return { sessionId, region: UNOBSERVED, deadlineMs: null };
      }
      const deadlineMs = Math.min(
        requestedAtMs + remainingMs,
        known?.observationId === observationId ? known.deadlineMs : Infinity,
      );
      mark = { sessionId, observationId, deadlineMs };
      return { sessionId, region, deadlineMs };
    },
  };
}

/** The region that may be shown at local time `nowMs`. */
export function upperBodyAt(
  sample: NativeUpperBodySample,
  nowMs: number,
): UpperBodyRegion {
  return sample.deadlineMs !== null && nowMs > sample.deadlineMs
    ? UNOBSERVED
    : sample.region;
}
