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
import type { CameraSettings } from "../settings/types";
import { parseCameraSettings } from "../settings/validate";

/**
 * Typed client for the Native Core runtime IPC commands. The only arguments
 * are the closed route of a start, the four numbers a camera route requests
 * from the camera, and whether the start opens the OBS output: the executable,
 * its arguments, its environment, local files, and the address of the output
 * are decided in the Rust backend and cannot be chosen by the webview.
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
/** The routes that open a camera. */
export type NativeCameraRoute = Exclude<NativeRoute, "dummy">;

export function isCameraRoute(
  route: NativeRoute | null,
): route is NativeCameraRoute {
  return route === "camera" || route === "cameraUpperBody";
}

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
  "cameraConfigInvalid",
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
  "obsPortInUse",
  "obsOutputFailed",
  "obsCleanupUnresolved",
] as const;
export type NativeErrorCode = (typeof NATIVE_ERROR_CODES)[number];

/**
 * The OBS output of the session in the same snapshot. `failed`: it was
 * requested but nothing listens, because the start was refused or because the
 * output ended on its own. `cleanupUnresolved`: it is closed, but its release
 * is not confirmed, which blocks every start.
 */
export const OBS_OUTPUT_PHASES = [
  "disabled",
  "starting",
  "listening",
  "stopping",
  "failed",
  "cleanupUnresolved",
] as const;
export type ObsOutputPhase = (typeof OBS_OUTPUT_PHASES)[number];

export interface ObsOutputSnapshot {
  readonly phase: ObsOutputPhase;
  /** The bridge generation of the session, once there was one. */
  readonly generation: number | null;
  /** Connected clients. */
  readonly clients: number;
  readonly framesPublished: number;
  /** The system refuses new connections at the moment; it is retried. */
  readonly acceptFailing: boolean;
}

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
 * What Native Core reports about the Pose half of an upper-body session, at
 * most once per second. It is evidence for the diagnostics only and decides
 * nothing. `docs/POSE_RUNTIME_DIAGNOSTICS.md` defines every value.
 */
export const POSE_LANES = [
  "notStarted",
  "starting",
  "available",
  "failed",
  "stopping",
  "stopped",
] as const;
export type PoseLane = (typeof POSE_LANES)[number];

export const POSE_FAILURE_REASONS = [
  "launchFailure",
  "readyTimeout",
  "resultTimeout",
  "frameWriteTimeout",
  "frameAckMismatch",
  "malformedMessage",
  "childExit",
  "stderrLimit",
  "unknown",
] as const;
export type PoseFailureReason = (typeof POSE_FAILURE_REASONS)[number];

/** Counts since the session began. */
export const POSE_COUNTS = [
  "frames",
  "offered",
  "superseded",
  "skippedLane",
  "skippedContention",
  "missedTicks",
  "dispatched",
  "completed",
  "observed",
  "partial",
  "noDetection",
  "onTime",
  "late",
  "expiredDispatch",
  "expiredPublish",
  "expiredOutput",
  "snapshotContention",
] as const;
export type PoseCount = (typeof POSE_COUNTS)[number];

export const POSE_TIMINGS = [
  "frameInterval",
  "captureSubmit",
  "captureDispatch",
  "exchange",
  "resultWait",
  "inference",
  "captureResult",
  "observationInterval",
  "observationAge",
] as const;
export type PoseTimingName = (typeof POSE_TIMINGS)[number];

/** A duration over the session in whole milliseconds; zero is a value. */
export interface PoseTiming {
  /** Null when the newest event of this kind had no value. */
  readonly lastMs: number | null;
  readonly meanMs: number;
  readonly maxMs: number;
}

export interface PoseDiagnostics {
  /** Time from the arrival of the report until the backend's snapshot. */
  readonly ageMs: number;
  readonly lane: PoseLane;
  /** Present exactly when the lane failed. */
  readonly failureReason: PoseFailureReason | null;
  readonly counts: Readonly<Record<PoseCount, number>>;
  /** Null: never measured in this session. */
  readonly timings: Readonly<Record<PoseTimingName, PoseTiming | null>>;
}

/**
 * What Native Core reports about its bounded replacement of the Pose helper,
 * only after a recoverable timeout and only when it changed. Evidence as
 * above; `exhausted` and `unrecoverable` are final for the session.
 */
export const POSE_RECOVERY_STATES = [
  "idle",
  "backoff",
  "starting",
  "recovered",
  "exhausted",
  "unrecoverable",
] as const;
export type PoseRecoveryState = (typeof POSE_RECOVERY_STATES)[number];

export interface PoseRecovery {
  readonly state: PoseRecoveryState;
  /** Attempts that the current failure streak has used, of `limit`. */
  readonly attempt: number;
  readonly limit: number;
  /** The latest failure of the lane; null only while nothing has failed. */
  readonly failure: PoseFailureReason | null;
  /** Counts since the session began. */
  readonly timeouts: number;
  readonly launched: number;
  readonly recovered: number;
  readonly resets: number;
}

/**
 * What `failure` is to the recovery. Only a result timeout starts one, so any
 * other failure came later. `notReported`: a recovery ended with a result
 * timeout, and the record does not say whether it is the one that started it.
 */
export const POSE_RECOVERY_FAILURE_ROLES = [
  "trigger",
  "afterLastAttempt",
  "laterFailure",
  "notReported",
] as const;
export type PoseRecoveryFailureRole =
  (typeof POSE_RECOVERY_FAILURE_ROLES)[number];

export function poseRecoveryFailureRole({
  state,
  failure,
}: PoseRecovery): PoseRecoveryFailureRole | null {
  if (failure === null) return null;
  if (state === "exhausted") return "afterLastAttempt";
  if (state !== "unrecoverable") return "trigger";
  return failure === "resultTimeout" ? "notReported" : "laterFailure";
}

/**
 * What Native Core recorded about a helper session: that it failed, how its
 * one recovery ended, and the timing of a result timeout. The backend rebuilds
 * each record from a closed grammar (`helper_diagnostics.rs`). They are
 * evidence for the diagnostics only and decide nothing.
 */
export const MAX_HELPER_RECORDS = 20;

/** `unknown`: a Face and a Pose helper run, and a record names neither. */
export const HELPER_ATTRIBUTIONS = ["face", "unknown"] as const;
export type HelperAttribution = (typeof HELPER_ATTRIBUTIONS)[number];

/** `none`: Native Core recorded no category. */
export const HELPER_FAILURES = [
  "none",
  "launchFailure",
  "readyTimeout",
  "malformedMessage",
  "resultTimeout",
  "childExit",
  "shutdownTimeout",
  "frameWriteTimeout",
  "frameAckMismatch",
] as const;
export type HelperFailure = (typeof HELPER_FAILURES)[number];

/** How the process of the failed helper session was released. */
export const HELPER_CLEANUPS = [
  "notApplicable",
  "confirmedRelease",
  "deferredRegistryTransfer",
  "unknown",
] as const;
export type HelperCleanup = (typeof HELPER_CLEANUPS)[number];

/** The values of a failure timing, in the order of the record. */
export const HELPER_TIMINGS = [
  "exchanges",
  "ageMs",
  "writeMs",
  "maxGapMs",
  "overshootMs",
  "lastWaitMs",
  "maxWaitMs",
  "slowWaits",
  "lastInferenceMs",
  "maxInferenceMs",
] as const;
export type HelperTimingName = (typeof HELPER_TIMINGS)[number];

/**
 * Those that are missing (null) until an exchange has succeeded. An inference
 * of 0 can also be one that the helper did not report.
 */
const NULLABLE_HELPER_TIMINGS = [
  "lastWaitMs",
  "maxWaitMs",
  "lastInferenceMs",
  "maxInferenceMs",
] as const satisfies readonly HelperTimingName[];
type NullableHelperTiming = (typeof NULLABLE_HELPER_TIMINGS)[number];

/** Where Native Core saturates them. */
const MAX_HELPER_TIMING = 999_999_999;

export type HelperFailureTiming = {
  readonly event: "failureTiming";
  /** 1: the first helper session; 2: its replacement. */
  readonly generation: 1 | 2;
} & {
  readonly [Name in HelperTimingName]: Name extends NullableHelperTiming
    ? number | null
    : number;
};

export type HelperRecord =
  | {
      readonly event: "sessionFailed" | "recoveryFailed";
      readonly category: HelperFailure;
    }
  | { readonly event: "recoveryCleanup"; readonly disposition: HelperCleanup }
  | { readonly event: "recoverySucceeded" }
  | HelperFailureTiming;

export interface HelperSessionDiagnostics {
  readonly helper: HelperAttribution;
  /** The newest records in the order received. */
  readonly records: readonly HelperRecord[];
}

/** What a record of a route is about; null for the route without a helper. */
const ROUTE_HELPERS = {
  dummy: null,
  camera: "face",
  cameraUpperBody: "unknown",
} as const satisfies Record<NativeRoute, HelperAttribution | null>;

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
  /**
   * What the session of a camera route was started to request from the camera,
   * whatever the preferences are by now. Not what the camera delivers.
   */
  readonly requestedCapture: CameraSettings | null;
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
  /** The live session's latest Pose report; null until one has arrived. */
  readonly poseDiagnostics: PoseDiagnostics | null;
  /**
   * The live session's latest Pose recovery record. Null until one has
   * arrived, which says nothing about a failure or a recovery.
   */
  readonly poseRecovery: PoseRecovery | null;
  /**
   * The helper records of the current, or most recent, session, also after its
   * end. Null for a route without a helper, and after a start that was refused
   * before it got a session; without records while nothing was recorded.
   */
  readonly helperSessionDiagnostics: HelperSessionDiagnostics | null;
  readonly framesAccepted: number;
  readonly framesRejected: number;
  readonly noFrameWarning: boolean;
  readonly obsOutput: ObsOutputSnapshot;
  /** The end of a process or of an OBS output is unconfirmed. */
  readonly cleanupPending: boolean;
  readonly error: NativeErrorCode | null;
  readonly exitCode: number | null;
  /** Application shutdown has begun: no session is admitted any more. */
  readonly shuttingDown: boolean;
  /**
   * A start, stop or shutdown, or the cleanup after an unexpected exit, is in
   * progress in the backend, so this snapshot may not yet show its effect.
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

/** The timing, null if it was never measured, or undefined if invalid. */
function parsePoseTiming(value: unknown): PoseTiming | null | undefined {
  if (value === null) return null;
  if (!isRecord(value)) return undefined;
  const { lastMs, meanMs, maxMs } = value;
  return isNullableCount(lastMs) &&
    isCount(meanMs) &&
    isCount(maxMs) &&
    meanMs <= maxMs &&
    (lastMs ?? 0) <= maxMs
    ? { lastMs, meanMs, maxMs }
    : undefined;
}

/** A fresh projection of a report, or null when anything is unexpected. */
function parsePoseDiagnostics(value: unknown): PoseDiagnostics | null {
  if (!isRecord(value)) return null;
  const { ageMs, lane, failureReason, counts, timings } = value;
  if (
    !isCount(ageMs) ||
    !isOneOf(POSE_LANES, lane) ||
    !(failureReason === null || isOneOf(POSE_FAILURE_REASONS, failureReason)) ||
    (lane === "failed") !== (failureReason !== null) ||
    !isRecord(counts) ||
    !isRecord(timings)
  ) {
    return null;
  }
  const parsedCounts = {} as Record<PoseCount, number>;
  for (const name of POSE_COUNTS) {
    const count = counts[name];
    if (!isCount(count)) return null;
    parsedCounts[name] = count;
  }
  const parsedTimings = {} as Record<PoseTimingName, PoseTiming | null>;
  for (const name of POSE_TIMINGS) {
    const timing = parsePoseTiming(timings[name]);
    if (timing === undefined) return null;
    parsedTimings[name] = timing;
  }
  return {
    ageMs,
    lane,
    failureReason,
    counts: parsedCounts,
    timings: parsedTimings,
  };
}

/**
 * A fresh projection of a record, or null when anything is unexpected. Whether
 * its counts fit the recovery budget is decided where the line is parsed
 * (`pose_recovery.rs`).
 */
function parsePoseRecovery(value: unknown): PoseRecovery | null {
  if (!isRecord(value)) return null;
  const { state, attempt, limit, failure } = value;
  const { timeouts, launched, recovered, resets } = value;
  return isOneOf(POSE_RECOVERY_STATES, state) &&
    isCount(attempt) &&
    isCount(limit) &&
    attempt <= limit &&
    (failure === null || isOneOf(POSE_FAILURE_REASONS, failure)) &&
    isCount(timeouts) &&
    (failure === null) === (timeouts === 0) &&
    isCount(launched) &&
    launched <= timeouts &&
    isCount(recovered) &&
    recovered <= launched &&
    isCount(resets) &&
    resets <= recovered
    ? {
        state,
        attempt,
        limit,
        failure,
        timeouts,
        launched,
        recovered,
        resets,
      }
    : null;
}

/** A fresh projection of a record, or null when anything is unexpected. */
function parseHelperRecord(value: unknown): HelperRecord | null {
  if (!isRecord(value)) return null;
  const { event } = value;
  switch (event) {
    case "sessionFailed":
    case "recoveryFailed": {
      const { category } = value;
      return isOneOf(HELPER_FAILURES, category) ? { event, category } : null;
    }
    case "recoveryCleanup": {
      const { disposition } = value;
      return isOneOf(HELPER_CLEANUPS, disposition)
        ? { event, disposition }
        : null;
    }
    case "recoverySucceeded":
      return { event };
    case "failureTiming": {
      const { generation } = value;
      if (generation !== 1 && generation !== 2) return null;
      const timings = {} as Record<HelperTimingName, number | null>;
      for (const name of HELPER_TIMINGS) {
        const timing = value[name];
        const valid =
          timing === null
            ? isOneOf(NULLABLE_HELPER_TIMINGS, name)
            : isCount(timing) && timing <= MAX_HELPER_TIMING;
        if (!valid) return null;
        timings[name] = timing as number | null;
      }
      return { event, generation, ...timings } as HelperFailureTiming;
    }
    default:
      return null;
  }
}

/** The records as those of a session of `route`; null as above. */
function parseHelperSessionDiagnostics(
  value: unknown,
  route: NativeRoute | null,
): HelperSessionDiagnostics | null {
  const helper = route && ROUTE_HELPERS[route];
  if (
    helper === null ||
    !isRecord(value) ||
    value.helper !== helper ||
    !Array.isArray(value.records) ||
    value.records.length > MAX_HELPER_RECORDS
  ) {
    return null;
  }
  const records: HelperRecord[] = [];
  for (const each of value.records) {
    const record = parseHelperRecord(each);
    if (!record) return null;
    records.push(record);
  }
  return { helper, records };
}

/** What a phase of the output says about its session's phase. */
const OBS_SESSION_PHASES: Partial<
  Record<ObsOutputPhase, readonly NativePhase[]>
> = {
  starting: ["starting"],
  listening: ["starting", "running"],
};

/**
 * Validates the output together with the session it belongs to, so that the
 * status of one session is never taken for that of another.
 */
function parseObsOutput(
  value: unknown,
  session: {
    readonly phase: NativePhase;
    readonly sessionId: number | null;
    readonly cleanupPending: boolean;
  },
): ObsOutputSnapshot | null {
  if (!isRecord(value)) return null;
  const { phase, generation, clients, framesPublished, acceptFailing } = value;
  if (
    !isOneOf(OBS_OUTPUT_PHASES, phase) ||
    !isNullableCount(generation) ||
    !isCount(clients) ||
    !isCount(framesPublished) ||
    typeof acceptFailing !== "boolean"
  ) {
    return null;
  }
  const opened =
    phase === "listening" ||
    phase === "stopping" ||
    phase === "cleanupUnresolved";
  if (
    (phase !== "disabled" && session.sessionId === null) ||
    (opened && generation === null) ||
    ((phase === "disabled" || phase === "starting") && generation !== null) ||
    // Only an open listener has clients or publishes.
    (phase !== "listening" &&
      (clients > 0 || framesPublished > 0 || acceptFailing)) ||
    (phase === "cleanupUnresolved" && !session.cleanupPending) ||
    OBS_SESSION_PHASES[phase]?.includes(session.phase) === false
  ) {
    return null;
  }
  return { phase, generation, clients, framesPublished, acceptFailing };
}

/** Validates a snapshot from the backend; null when anything is unexpected. */
export function parseNativeRuntimeSnapshot(
  value: unknown,
): NativeRuntimeSnapshot | null {
  if (!isRecord(value)) return null;
  const {
    phase,
    route,
    requestedCapture,
    cameraSupported,
    upperBodyEnabled,
    sessionId,
    containment,
    frame,
    frameAgeMs,
    effectiveUpperBody,
    poseDiagnostics,
    poseRecovery,
    helperSessionDiagnostics,
    framesAccepted,
    framesRejected,
    noFrameWarning,
    obsOutput,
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
  let parsedCapture: CameraSettings | null = null;
  if (requestedCapture !== null) {
    parsedCapture = parseCameraSettings(requestedCapture);
    // Only a session of a camera route has one.
    if (!parsedCapture || !isCameraRoute(route) || sessionId === null) {
      return null;
    }
  } else if (
    isCameraRoute(route) &&
    (phase === "starting" || phase === "running")
  ) {
    return null;
  }
  const parsedOutput = parseObsOutput(obsOutput, {
    phase,
    sessionId,
    cleanupPending,
  });
  if (!parsedOutput) return null;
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
  let parsedPose: PoseDiagnostics | null = null;
  if (poseDiagnostics !== null) {
    parsedPose = parsePoseDiagnostics(poseDiagnostics);
    // Only the upper-body route has a Pose half.
    if (!parsedPose || sessionId === null || version !== 2) return null;
  }
  let parsedRecovery: PoseRecovery | null = null;
  if (poseRecovery !== null) {
    parsedRecovery = parsePoseRecovery(poseRecovery);
    if (!parsedRecovery || sessionId === null || version !== 2) return null;
  }
  let parsedHelper: HelperSessionDiagnostics | null = null;
  if (helperSessionDiagnostics !== null) {
    parsedHelper = parseHelperSessionDiagnostics(
      helperSessionDiagnostics,
      route,
    );
    if (!parsedHelper || sessionId === null) return null;
  }
  return {
    phase,
    route,
    requestedCapture: parsedCapture,
    cameraSupported,
    upperBodyEnabled,
    sessionId,
    containment,
    frame: parsedFrame,
    frameAgeMs,
    effectiveUpperBody: parsedBody,
    poseDiagnostics: parsedPose,
    poseRecovery: parsedRecovery,
    helperSessionDiagnostics: parsedHelper,
    framesAccepted,
    framesRejected,
    noFrameWarning,
    obsOutput: parsedOutput,
    cleanupPending,
    error,
    exitCode: exitCode as number | null,
    shuttingDown,
    operationPending,
  };
}

/** Everything the webview may say about a start. */
export type NativeStartRequest = {
  /** Opens the OBS output for this session; fixed until it ends. */
  readonly obsOutput: boolean;
} & (
  | { readonly route: "dummy" }
  | {
      readonly route: NativeCameraRoute;
      /** Requested from the camera; fixed until the session ends. */
      readonly camera: CameraSettings;
    }
);

/** The request as sent, without anything else a caller may have added. */
function startArguments(request: NativeStartRequest): Record<string, unknown> {
  const { route, obsOutput } = request;
  if (route === "dummy") return { route, obsOutput };
  const { index, width, height, fps } = request.camera;
  return { route, obsOutput, camera: { index, width, height, fps } };
}

export interface NativeRuntimeClient {
  start(request: NativeStartRequest): Promise<NativeRuntimeSnapshot>;
  stop(): Promise<NativeRuntimeSnapshot>;
  snapshot(): Promise<NativeRuntimeSnapshot>;
}

export function createNativeRuntimeClient(
  invoke: InvokeFn = tauriInvoke,
): NativeRuntimeClient {
  const call = async (
    command: string,
    args?: Record<string, unknown>,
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
    start: (request) =>
      call(NATIVE_RUNTIME_COMMANDS.start, startArguments(request)),
    stop: () => call(NATIVE_RUNTIME_COMMANDS.stop),
    snapshot: () => call(NATIVE_RUNTIME_COMMANDS.snapshot),
  };
}
