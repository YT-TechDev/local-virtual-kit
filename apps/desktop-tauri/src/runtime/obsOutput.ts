import type { ObsOutputPhase } from "./nativeRuntime";
import { isNativeEngaged, type NativeSessionStatus } from "./nativeSession";
import { sourceRoute, type ShownSource } from "./runtimeSource";

/**
 * OBS output on the webview's side.
 *
 * The user chooses whether the next Native Core session opens it. That choice
 * is kept only in memory, starts as off, opens nothing by itself, and cannot
 * change while a session exists or may exist. What the output really does is
 * known only from the backend.
 */

/** Fixed in the backend (`src-tauri/src/motion_bridge/bridge.rs`). */
export const OBS_MOTION_ENDPOINT = "ws://127.0.0.1:45731/motion";

/**
 * The existing Web Preview workflow (`docs/OBS_BROWSER_SOURCE_GUIDE.md`).
 * Shown as text to copy. LVK Studio does not serve these pages; on request it
 * asks the system to open one in the default browser (`localPreview.ts`).
 */
export const WEB_PREVIEW_COMMAND = "pnpm dev:web";
export const OBS_SETUP_URL = "http://localhost:5173/?source=native";
export const OBS_BROWSER_SOURCE_URL =
  "http://localhost:5173/?mode=obs&source=native";

export const DEFAULT_OBS_OUTPUT = false;

/** The choice is for the next session of a source that Native Core runs. */
export function canChangeObsOutput(
  source: ShownSource,
  native: NativeSessionStatus,
): boolean {
  return (
    native.available && sourceRoute(source) !== null && !isNativeEngaged(native)
  );
}

/** Returns the next choice, or the current one when it cannot change. */
export function selectObsOutput(
  current: boolean,
  next: boolean,
  source: ShownSource,
  native: NativeSessionStatus,
): boolean {
  return canChangeObsOutput(source, native) ? next : current;
}

/** `confirming`: the backend's current state is not known (yet). */
export type ObsOutputState = ObsOutputPhase | "confirming";

/**
 * The state that may be shown. The last reported one is not shown as current
 * while a start or stop is on its way, after a failed request, while an answer
 * is overdue, or while the backend state is uncertain. Only a transition that
 * the backend itself reports as in progress is shown as such.
 */
export function obsOutputState(status: NativeSessionStatus): ObsOutputState {
  if (!status.available) return "disabled";
  if (
    status.busy !== null ||
    status.ipcError !== null ||
    status.answerOverdue
  ) {
    return "confirming";
  }
  if (!status.uncertain) return status.obsPhase;
  const inProgress =
    status.obsPhase === "starting" || status.obsPhase === "stopping";
  return status.operationPending && inProgress ? status.obsPhase : "confirming";
}
