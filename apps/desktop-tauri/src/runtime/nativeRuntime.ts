import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import {
  isNativeMotionFrame,
  projectMotionFrameV1,
  type MotionFrame,
} from "@lvk/motion-protocol";
import type { InvokeFn } from "../settings/tauriAdapter";

/**
 * Typed client for the Native Core runtime IPC commands. The only argument is
 * the closed route of a start: the executable, its arguments, its environment
 * and local files are decided in the Rust backend and cannot be chosen by the
 * webview.
 */
export const NATIVE_RUNTIME_COMMANDS = {
  start: "native_runtime_start",
  stop: "native_runtime_stop",
  snapshot: "native_runtime_snapshot",
} as const;

/**
 * What Native Core runs: its synthetic dummy camera, or (experimental) the
 * local webcam with MediaPipe face tracking.
 */
export const NATIVE_ROUTES = ["dummy", "camera"] as const;
export type NativeRoute = (typeof NATIVE_ROUTES)[number];

export const NATIVE_PHASES = [
  "idle",
  "starting",
  "running",
  "stopping",
  "stopped",
  "error",
] as const;
export type NativePhase = (typeof NATIVE_PHASES)[number];

export const NATIVE_CONTAINMENTS = [
  "windowsJobObject",
  "childProcess",
] as const;
export type NativeContainment = (typeof NATIVE_CONTAINMENTS)[number];

export const NATIVE_ERROR_CODES = [
  "executableNotFound",
  "cameraUnsupported",
  "pythonNotConfigured",
  "pythonInvalid",
  "modelNotConfigured",
  "modelInvalid",
  "helperUnavailable",
  "mediapipeUnverified",
  "containmentFailed",
  "spawnFailed",
  "startupExit",
  "unexpectedExit",
  "terminationUnconfirmed",
  "previousSessionUnresolved",
] as const;
export type NativeErrorCode = (typeof NATIVE_ERROR_CODES)[number];

/** A canonical v1 MotionFrame from the Native Core route. */
export type NativeMotionFrame = MotionFrame & { readonly source: "native" };

/**
 * Same staleness threshold as the Rust supervisor and the Web Preview: a
 * frame older than this is never rendered.
 */
export const NATIVE_FRAME_STALE_MS = 1800;

export interface NativeRuntimeSnapshot {
  readonly phase: NativePhase;
  /**
   * The route of the latest start attempt the backend admitted. While a
   * session is live, or its end is unconfirmed, it is that session's route.
   */
  readonly route: NativeRoute | null;
  /** Whether this build can start the camera route; not whether it works. */
  readonly cameraSupported: boolean;
  readonly sessionId: number | null;
  readonly containment: NativeContainment;
  /** Latest accepted frame of the live session, only while it is fresh. */
  readonly frame: NativeMotionFrame | null;
  /** Age of the latest accepted frame of the live session. */
  readonly frameAgeMs: number | null;
  readonly framesAccepted: number;
  readonly framesRejected: number;
  readonly noFrameWarning: boolean;
  readonly cleanupPending: boolean;
  readonly error: NativeErrorCode | null;
  readonly exitCode: number | null;
  /** Application shutdown has begun: no session is admitted any more. */
  readonly shuttingDown: boolean;
  /**
   * A start, stop or shutdown is in progress in the backend, so this
   * snapshot may not yet show its effect.
   */
  readonly operationPending: boolean;
}

export type NativeRuntimeIpcErrorCode = "ipcFailed" | "invalidResponse";

export class NativeRuntimeIpcError extends Error {
  readonly code: NativeRuntimeIpcErrorCode;

  constructor(code: NativeRuntimeIpcErrorCode) {
    super(`native runtime ${code}`);
    this.name = "NativeRuntimeIpcError";
    this.code = code;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOneOf<T extends string>(
  values: readonly T[],
  value: unknown,
): value is T {
  return (
    typeof value === "string" && (values as readonly string[]).includes(value)
  );
}

const isCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;

const isNullableCount = (value: unknown): value is number | null =>
  value === null || isCount(value);

/**
 * Validates a received frame with the shared MotionFrame contract and returns
 * a fresh canonical v1 projection, or null when it is not a native v1 frame.
 */
export function parseNativeFrame(value: unknown): NativeMotionFrame | null {
  if (!isNativeMotionFrame(value)) return null;
  const frame = projectMotionFrameV1(value);
  return frame.source === "native" ? (frame as NativeMotionFrame) : null;
}

/** Validates a snapshot from the backend; null when anything is unexpected. */
export function parseNativeRuntimeSnapshot(
  value: unknown,
): NativeRuntimeSnapshot | null {
  if (!isRecord(value)) return null;
  const {
    phase,
    route,
    cameraSupported,
    sessionId,
    containment,
    frame,
    frameAgeMs,
    framesAccepted,
    framesRejected,
    noFrameWarning,
    cleanupPending,
    error,
    exitCode,
    shuttingDown,
    operationPending,
  } = value;
  if (
    !isOneOf(NATIVE_PHASES, phase) ||
    !(route === null || isOneOf(NATIVE_ROUTES, route)) ||
    typeof cameraSupported !== "boolean" ||
    !isNullableCount(sessionId) ||
    !isOneOf(NATIVE_CONTAINMENTS, containment) ||
    !isNullableCount(frameAgeMs) ||
    !isCount(framesAccepted) ||
    !isCount(framesRejected) ||
    typeof noFrameWarning !== "boolean" ||
    typeof cleanupPending !== "boolean" ||
    !(error === null || isOneOf(NATIVE_ERROR_CODES, error)) ||
    !(exitCode === null || Number.isSafeInteger(exitCode)) ||
    typeof shuttingDown !== "boolean" ||
    typeof operationPending !== "boolean"
  ) {
    return null;
  }
  // Everything after the first admitted start belongs to a route. A session
  // without one is refused instead of being taken for either route.
  if (
    route === null &&
    (phase !== "idle" || sessionId !== null || cleanupPending)
  ) {
    return null;
  }
  let parsedFrame: NativeMotionFrame | null = null;
  if (frame !== null) {
    parsedFrame = parseNativeFrame(frame);
    // A frame always belongs to a session and carries its age.
    if (!parsedFrame || sessionId === null || frameAgeMs === null) return null;
  }
  return {
    phase,
    route,
    cameraSupported,
    sessionId,
    containment,
    frame: parsedFrame,
    frameAgeMs,
    framesAccepted,
    framesRejected,
    noFrameWarning,
    cleanupPending,
    error,
    exitCode: exitCode as number | null,
    shuttingDown,
    operationPending,
  };
}

export interface NativeRuntimeClient {
  start(route: NativeRoute): Promise<NativeRuntimeSnapshot>;
  stop(): Promise<NativeRuntimeSnapshot>;
  snapshot(): Promise<NativeRuntimeSnapshot>;
}

export function createNativeRuntimeClient(
  invoke: InvokeFn = tauriInvoke,
): NativeRuntimeClient {
  const call = async (
    command: string,
    args?: { readonly route: NativeRoute },
  ): Promise<NativeRuntimeSnapshot> => {
    let response: unknown;
    try {
      response = await (args ? invoke(command, args) : invoke(command));
    } catch {
      // Backend details are not shown in the UI; the code is enough.
      throw new NativeRuntimeIpcError("ipcFailed");
    }
    const snapshot = parseNativeRuntimeSnapshot(response);
    if (!snapshot) throw new NativeRuntimeIpcError("invalidResponse");
    return snapshot;
  };
  return {
    start: (route) => call(NATIVE_RUNTIME_COMMANDS.start, { route }),
    stop: () => call(NATIVE_RUNTIME_COMMANDS.stop),
    snapshot: () => call(NATIVE_RUNTIME_COMMANDS.snapshot),
  };
}
