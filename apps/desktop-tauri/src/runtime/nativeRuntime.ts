import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import {
  PUBLIC_MAX_OBSERVATION_AGE_MS,
  createNeutralMotionFrame,
  isNativeMotionFrame,
  parsePublicMotionFrameText,
  projectMotionFrameV1,
  type MotionFrame,
  type MotionFrameV2,
  type UpperBodyRegion,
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
 * local webcam with MediaPipe tracking of the face, or of the face and the
 * upper body.
 */
export const NATIVE_ROUTES = ["dummy", "camera", "cameraUpperBody"] as const;
export type NativeRoute = (typeof NATIVE_ROUTES)[number];

/** The MotionFrame version of a route, fixed for each of its sessions. */
const ROUTE_FRAME_VERSIONS = {
  dummy: 1,
  camera: 1,
  cameraUpperBody: 2,
} as const satisfies Record<NativeRoute, NativeMotionFrame["schemaVersion"]>;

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
  "upperBodyNotEnabled",
  "poseModelNotConfigured",
  "poseModelInvalid",
  "poseHelperUnavailable",
  "checksumLibraryUnavailable",
  "containmentFailed",
  "spawnFailed",
  "startupExit",
  "unexpectedExit",
  "terminationUnconfirmed",
  "previousSessionUnresolved",
] as const;
export type NativeErrorCode = (typeof NATIVE_ERROR_CODES)[number];

/**
 * The Face lane of a canonical MotionFrame from Native Core. The `upperBody`
 * of a v2 frame is validated and left out: it is only what that frame says,
 * and what may be shown is `NativeRuntimeSnapshot.effectiveUpperBody`.
 */
export type NativeMotionFrame = (
  | MotionFrame
  | Omit<MotionFrameV2, "upperBody">
) & { readonly source: "native" };

/**
 * The upper body that may be shown, decided by the backend from every frame
 * it accepted (`docs/MOTION_PROTOCOL.md` §10.14).
 */
export interface EffectiveUpperBody {
  readonly region: UpperBodyRegion;
  /**
   * How long the observation in `region` stayed usable when the backend took
   * the snapshot; null for a region without an observation.
   */
  readonly remainingMs: number | null;
}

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
  /** Whether this build can start a camera route; not whether it works. */
  readonly cameraSupported: boolean;
  /**
   * Whether it can also start the upper-body route: the development opt-in
   * was given when the app was launched. Not whether the route works.
   */
  readonly upperBodyEnabled: boolean;
  readonly sessionId: number | null;
  readonly containment: NativeContainment;
  /** Latest accepted frame of the live session, only while it is fresh. */
  readonly frame: NativeMotionFrame | null;
  /** Age of the latest accepted frame of the live session. */
  readonly frameAgeMs: number | null;
  /** Null without a v2 frame, so for every route but the upper-body one. */
  readonly effectiveUpperBody: EffectiveUpperBody | null;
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

/** The shared parser's canonical v2 projection of an IPC value, or null. */
function parseFrameV2(value: unknown): MotionFrameV2 | null {
  const parsed = parsePublicMotionFrameText(JSON.stringify(value));
  return parsed.ok && parsed.version === 2 ? parsed.frame : null;
}

/**
 * Validates a received frame with the shared MotionFrame contract and returns
 * a fresh canonical projection, or null when it is not a native v1 or v2
 * frame. Neither version is ever converted into the other.
 */
export function parseNativeFrame(value: unknown): NativeMotionFrame | null {
  if (isNativeMotionFrame(value)) {
    const frame = projectMotionFrameV1(value);
    return frame.source === "native" ? (frame as NativeMotionFrame) : null;
  }
  const frame = parseFrameV2(value);
  if (frame?.source !== "native") return null;
  const { schemaVersion, timestampMs, source, tracking, face, eyes, mouth } =
    frame;
  return { schemaVersion, timestampMs, source, tracking, face, eyes, mouth };
}

/** Validates the region with the shared contract, inside a v2 frame. */
function parseEffectiveUpperBody(value: unknown): EffectiveUpperBody | null {
  if (!isRecord(value)) return null;
  const { remainingMs } = value;
  const region = parseFrameV2({
    ...createNeutralMotionFrame(0),
    schemaVersion: 2,
    upperBody: value.region,
  })?.upperBody;
  if (!region) return null;
  if (!("observationId" in region)) {
    return remainingMs === null ? { region, remainingMs } : null;
  }
  // Age and remaining time never add up to more than the contract allows.
  return isCount(remainingMs) &&
    remainingMs <= PUBLIC_MAX_OBSERVATION_AGE_MS - region.ageMs
    ? { region, remainingMs }
    : null;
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
    upperBodyEnabled,
    sessionId,
    containment,
    frame,
    frameAgeMs,
    effectiveUpperBody,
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
    typeof upperBodyEnabled !== "boolean" ||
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
  // without one is refused instead of being taken for any route.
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
  let parsedBody: EffectiveUpperBody | null = null;
  if (effectiveUpperBody !== null) {
    parsedBody = parseEffectiveUpperBody(effectiveUpperBody);
    // It comes from accepted frames of a session, as `frame` does.
    if (!parsedBody || sessionId === null || frameAgeMs === null) return null;
  }
  // The route fixes the version of its session: every v2 frame comes with an
  // effective body, and a v1 session never has one. (Both need a session, so
  // the route is known here.)
  const version = route === null ? null : ROUTE_FRAME_VERSIONS[route];
  if (parsedBody && version !== 2) return null;
  if (
    parsedFrame &&
    (parsedFrame.schemaVersion !== version || (version === 2) !== !!parsedBody)
  ) {
    return null;
  }
  return {
    phase,
    route,
    cameraSupported,
    upperBodyEnabled,
    sessionId,
    containment,
    frame: parsedFrame,
    frameAgeMs,
    effectiveUpperBody: parsedBody,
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
