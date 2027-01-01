import type { TranslationKey } from "../i18n/resources/en";
import type {
  NativeContainment,
  NativeErrorCode,
  NativePhase,
  HelperAttribution,
  HelperCleanup,
  HelperFailure,
  PoseFailureReason,
  PoseLane,
  PoseRecoveryFailureRole,
  PoseRecoveryState,
  PoseTimingName,
} from "../runtime/nativeRuntime";
import {
  isNativeEngaged,
  type NativeRefreshOutcome,
  type NativeReportBasis,
  type NativeSessionStatus,
  type NativeUpperBodyState,
} from "../runtime/nativeSession";
import type { OpenResult } from "../runtime/localPreview";
import { obsOutputState, type ObsOutputState } from "../runtime/obsOutput";
import type { ShownSource } from "../runtime/runtimeSource";
import type {
  LoadIssueCode,
  SettingsAdapterKind,
  SettingsErrorCode,
} from "../settings/adapter";
import type { NeutralCaptureBlock } from "../avatar/neutralCapture";
import type { PersistenceState } from "../settings/persistence";
import type { CopyResult } from "./diagnosticsCopy";

export type StatusTone = "ok" | "neutral" | "warning";

const ERROR_KEYS = {
  configDirUnavailable: "errorConfigDirUnavailable",
  invalidSettings: "errorInvalidSettings",
  writeFailed: "errorWriteFailed",
  recoveryFailed: "errorRecoveryFailed",
  ipcFailed: "errorIpcFailed",
  invalidResponse: "errorInvalidResponse",
} as const satisfies Record<SettingsErrorCode, TranslationKey>;

const LOAD_ISSUE_KEYS = {
  malformed: "loadIssueMalformed",
  unsupportedVersion: "loadIssueUnsupportedVersion",
  invalid: "loadIssueInvalid",
  readFailed: "loadIssueReadFailed",
} as const satisfies Record<LoadIssueCode, TranslationKey>;

export type ErrorMessageKey = (typeof ERROR_KEYS)[SettingsErrorCode];
export type LoadIssueMessageKey = (typeof LOAD_ISSUE_KEYS)[LoadIssueCode];
export type PersistenceStatusKey = Extract<
  TranslationKey,
  | "saveDisabled"
  | "saveFailed"
  | "memoryOnly"
  | "saved"
  | "saving"
  | "defaultsInUse"
>;

export function errorMessageKey(code: SettingsErrorCode): ErrorMessageKey {
  return ERROR_KEYS[code];
}

export function loadIssueMessageKey(code: LoadIssueCode): LoadIssueMessageKey {
  return LOAD_ISSUE_KEYS[code];
}

/** Truthful, translated description of where settings currently stand. */
export function persistenceStatus(
  state: PersistenceState,
  adapterKind: SettingsAdapterKind,
): {
  key: PersistenceStatusKey;
  tone: StatusTone;
  detailKey: ErrorMessageKey | null;
} {
  if (state.kind === "disabled") {
    return {
      key: "saveDisabled",
      tone: "warning",
      detailKey: errorMessageKey(state.code),
    };
  }
  if (state.kind === "error") {
    return {
      key: "saveFailed",
      tone: "warning",
      detailKey: errorMessageKey(state.code),
    };
  }
  if (adapterKind === "browserMock") {
    return { key: "memoryOnly", tone: "neutral", detailKey: null };
  }
  switch (state.kind) {
    case "saved":
      return { key: "saved", tone: "ok", detailKey: null };
    case "saving":
      return { key: "saving", tone: "neutral", detailKey: null };
    case "defaults":
      return { key: "defaultsInUse", tone: "neutral", detailKey: null };
  }
}

export const TONE_DOT_CLASS: Record<StatusTone, string> = {
  ok: "dot green",
  neutral: "dot",
  warning: "dot warning",
};

const SOURCE_KEYS = {
  simulation: "sourceSimulation",
  nativeDummy: "sourceNativeDummy",
  nativeCamera: "sourceNativeCamera",
  nativeCameraUpperBody: "sourceNativeCameraUpperBody",
  nativeUnknown: "sourceNativeUnknown",
} as const satisfies Record<ShownSource, TranslationKey>;

const SOURCE_INPUT_KEYS = {
  simulation: "dummy",
  nativeDummy: "nativeInput",
  nativeCamera: "nativeCameraInput",
  nativeCameraUpperBody: "nativeCameraInput",
  nativeUnknown: "nativeChecking",
} as const satisfies Record<ShownSource, TranslationKey>;

const SOURCE_NOTICE_KEYS = {
  simulation: "mockNotice",
  nativeDummy: "nativeNotice",
  nativeCamera: "nativeCameraNotice",
  nativeCameraUpperBody: "nativeUpperBodyNotice",
  nativeUnknown: "nativeUnknownNotice",
} as const satisfies Record<ShownSource, TranslationKey>;

/** What a session of the source tracks, whatever the simulation settings. */
const SOURCE_TRACKING_KEYS = {
  simulation: null,
  nativeDummy: "nativeFaceOnly",
  nativeCamera: "nativeFaceOnly",
  nativeCameraUpperBody: "nativeFaceAndUpperBody",
  nativeUnknown: "nativeChecking",
} as const satisfies Record<ShownSource, TranslationKey | null>;

const NATIVE_PHASE_KEYS = {
  idle: "nativeIdle",
  starting: "nativeStarting",
  running: "nativeRunning",
  stopping: "nativeStopping",
  stopped: "nativeStopped",
  error: "nativeError",
} as const satisfies Record<NativePhase, TranslationKey>;

const NATIVE_ERROR_KEYS = {
  executableNotFound: "nativeErrorExecutableNotFound",
  cameraUnsupported: "nativeErrorCameraUnsupported",
  pythonNotConfigured: "nativeErrorPythonNotConfigured",
  pythonInvalid: "nativeErrorPythonInvalid",
  modelNotConfigured: "nativeErrorModelNotConfigured",
  modelInvalid: "nativeErrorModelInvalid",
  helperUnavailable: "nativeErrorHelperUnavailable",
  mediapipeUnverified: "nativeErrorMediapipeUnverified",
  upperBodyNotEnabled: "nativeErrorUpperBodyNotEnabled",
  cameraConfigInvalid: "nativeErrorCameraConfigInvalid",
  poseModelNotConfigured: "nativeErrorPoseModelNotConfigured",
  poseModelInvalid: "nativeErrorPoseModelInvalid",
  poseHelperUnavailable: "nativeErrorPoseHelperUnavailable",
  checksumLibraryUnavailable: "nativeErrorChecksumLibraryUnavailable",
  containmentFailed: "nativeErrorContainmentFailed",
  spawnFailed: "nativeErrorSpawnFailed",
  startupExit: "nativeErrorStartupExit",
  unexpectedExit: "nativeErrorUnexpectedExit",
  terminationUnconfirmed: "nativeErrorTerminationUnconfirmed",
  previousSessionUnresolved: "nativeErrorPreviousSessionUnresolved",
  obsPortInUse: "nativeErrorObsPortInUse",
  obsOutputFailed: "nativeErrorObsOutputFailed",
  obsCleanupUnresolved: "nativeErrorObsCleanupUnresolved",
} as const satisfies Record<NativeErrorCode, TranslationKey>;

const OBS_OUTPUT_KEYS = {
  disabled: "obsOff",
  starting: "obsOpening",
  listening: "obsListening",
  stopping: "obsClosing",
  failed: "obsFailed",
  cleanupUnresolved: "obsUnconfirmed",
  confirming: "nativeChecking",
} as const satisfies Record<ObsOutputState, TranslationKey>;

const CONTAINMENT_KEYS = {
  windowsJobObject: "containmentJobObject",
  childProcess: "containmentChildProcess",
} as const satisfies Record<NativeContainment, TranslationKey>;

const UPPER_BODY_KEYS = {
  observed: "upperBodyTracked",
  partial: "upperBodyPartial",
  no_detection: "upperBodyNotDetected",
  unobserved: "upperBodyNoData",
  unavailable: "upperBodyNotRunning",
  failed: "upperBodyFailed",
} as const satisfies Record<NativeUpperBodyState, TranslationKey>;

const NEUTRAL_BLOCK_KEYS = {
  unavailable: "sourceDesktopOnly",
  unknown: "neutralUnknown",
  noCameraSession: "neutralNoCameraSession",
  noFrame: "neutralNoFrame",
  noFace: "neutralNoFace",
} as const satisfies Record<NeutralCaptureBlock, TranslationKey>;

const REPORT_BASIS_KEYS = {
  current: "diagReportCurrent",
  lastReported: "diagReportOutdated",
  unknown: "diagReportUnknown",
} as const satisfies Record<NativeReportBasis, TranslationKey>;

const REFRESH_KEYS = {
  applied: "refreshApplied",
  superseded: "refreshSuperseded",
  busy: "refreshBusy",
  unavailable: "sourceDesktopOnly",
  ipcFailed: "refreshFailed",
  invalidResponse: "refreshInvalid",
} as const satisfies Record<NativeRefreshOutcome, TranslationKey>;

const COPY_KEYS = {
  pending: "copyPending",
  copied: "copyDone",
  failed: "copyFailed",
  unavailable: "copyUnavailable",
} as const satisfies Record<CopyResult, TranslationKey>;

const OPEN_KEYS = {
  pending: "openPending",
  requested: "openRequested",
  failed: "openFailed",
} as const satisfies Record<OpenResult, TranslationKey>;

const POSE_LANE_KEYS = {
  notStarted: "poseLaneNotStarted",
  starting: "poseLaneStarting",
  available: "poseLaneAvailable",
  failed: "poseLaneFailed",
  stopping: "poseLaneStopping",
  stopped: "poseLaneStopped",
} as const satisfies Record<PoseLane, TranslationKey>;

const POSE_FAILURE_KEYS = {
  launchFailure: "poseFailureLaunch",
  readyTimeout: "poseFailureReadyTimeout",
  resultTimeout: "poseFailureResultTimeout",
  frameWriteTimeout: "poseFailureFrameWriteTimeout",
  frameAckMismatch: "poseFailureFrameAckMismatch",
  malformedMessage: "poseFailureMalformedMessage",
  childExit: "poseFailureChildExit",
  stderrLimit: "poseFailureStderrLimit",
  unknown: "poseFailureUnknown",
} as const satisfies Record<PoseFailureReason, TranslationKey>;

const POSE_RECOVERY_STATE_KEYS = {
  idle: "poseRecoveryIdle",
  backoff: "poseRecoveryBackoff",
  starting: "poseRecoveryStarting",
  recovered: "poseRecoveryRecovered",
  exhausted: "poseRecoveryExhausted",
  unrecoverable: "poseRecoveryUnrecoverable",
} as const satisfies Record<PoseRecoveryState, TranslationKey>;

const POSE_RECOVERY_FAILURE_ROLE_KEYS = {
  trigger: "poseRecoveryTrigger",
  afterLastAttempt: "poseRecoveryAfterLastAttempt",
  laterFailure: "poseRecoveryLaterFailure",
  notReported: "poseRecoveryRoleNotReported",
} as const satisfies Record<PoseRecoveryFailureRole, TranslationKey>;

/** The same categories as those of a Pose failure, and two more. */
const HELPER_FAILURE_KEYS = {
  none: "helperFailureNone",
  launchFailure: "poseFailureLaunch",
  readyTimeout: "poseFailureReadyTimeout",
  resultTimeout: "poseFailureResultTimeout",
  frameWriteTimeout: "poseFailureFrameWriteTimeout",
  frameAckMismatch: "poseFailureFrameAckMismatch",
  malformedMessage: "poseFailureMalformedMessage",
  childExit: "poseFailureChildExit",
  shutdownTimeout: "helperFailureShutdownTimeout",
} as const satisfies Record<HelperFailure, TranslationKey>;

const HELPER_CLEANUP_KEYS = {
  notApplicable: "helperCleanupNotApplicable",
  confirmedRelease: "helperCleanupConfirmed",
  deferredRegistryTransfer: "helperCleanupDeferred",
  unknown: "helperCleanupUnknown",
} as const satisfies Record<HelperCleanup, TranslationKey>;

const HELPER_ATTRIBUTION_KEYS = {
  face: "helperAttributionFace",
  unknown: "helperAttributionUnknown",
} as const satisfies Record<HelperAttribution, TranslationKey>;

const POSE_TIMING_KEYS = {
  frameInterval: "poseFrameInterval",
  captureSubmit: "poseCaptureSubmit",
  captureDispatch: "poseCaptureDispatch",
  exchange: "poseExchange",
  resultWait: "poseResultWait",
  inference: "poseInference",
  captureResult: "poseCaptureResult",
  observationInterval: "poseObservationInterval",
  observationAge: "poseObservationAge",
} as const satisfies Record<PoseTimingName, TranslationKey>;

export function poseLaneKey(lane: PoseLane) {
  return POSE_LANE_KEYS[lane];
}

export function poseFailureKey(reason: PoseFailureReason) {
  return POSE_FAILURE_KEYS[reason];
}

export function poseRecoveryStateKey(state: PoseRecoveryState) {
  return POSE_RECOVERY_STATE_KEYS[state];
}

export function poseRecoveryFailureRoleKey(role: PoseRecoveryFailureRole) {
  return POSE_RECOVERY_FAILURE_ROLE_KEYS[role];
}

export function helperFailureKey(category: HelperFailure) {
  return HELPER_FAILURE_KEYS[category];
}

export function helperCleanupKey(disposition: HelperCleanup) {
  return HELPER_CLEANUP_KEYS[disposition];
}

export function helperAttributionKey(helper: HelperAttribution) {
  return HELPER_ATTRIBUTION_KEYS[helper];
}

export function poseTimingKey(name: PoseTimingName) {
  return POSE_TIMING_KEYS[name];
}

export function sourceLabelKey(source: ShownSource) {
  return SOURCE_KEYS[source];
}

export function sourceInputKey(source: ShownSource) {
  return SOURCE_INPUT_KEYS[source];
}

export function sourceNoticeKey(source: ShownSource) {
  return SOURCE_NOTICE_KEYS[source];
}

export function sourceTrackingKey(source: ShownSource) {
  return SOURCE_TRACKING_KEYS[source];
}

/** Sources that use the webcam, so that a face may or may not be tracked. */
export function isCameraSource(source: ShownSource): boolean {
  return source === "nativeCamera" || source === "nativeCameraUpperBody";
}

export function nativeErrorKey(code: NativeErrorCode) {
  return NATIVE_ERROR_KEYS[code];
}

export function obsOutputKey(state: ObsOutputState) {
  return OBS_OUTPUT_KEYS[state];
}

export function obsOutputTone(state: ObsOutputState): StatusTone {
  if (state === "failed" || state === "cleanupUnresolved") return "warning";
  return state === "listening" ? "ok" : "neutral";
}

/** Why no neutral position can be taken. */
export function neutralBlockKey(block: NeutralCaptureBlock) {
  return NEUTRAL_BLOCK_KEYS[block];
}

/** Why the requested capture cannot be changed now, if it cannot. */
export function cameraLockKey(status: NativeSessionStatus) {
  if (!isNativeEngaged(status)) return null;
  if (status.cleanupPending) return "nativeCleanupPending" as const;
  return status.busy !== null || status.uncertain
    ? ("cameraLockedChecking" as const)
    : ("cameraLocked" as const);
}

export function containmentKey(containment: NativeContainment) {
  return CONTAINMENT_KEYS[containment];
}

export function nativePhaseKey(phase: NativePhase) {
  return NATIVE_PHASE_KEYS[phase];
}

export function reportBasisKey(basis: NativeReportBasis) {
  return REPORT_BASIS_KEYS[basis];
}

export function refreshOutcomeKey(outcome: NativeRefreshOutcome) {
  return REFRESH_KEYS[outcome];
}

export function copyResultKey(result: CopyResult) {
  return COPY_KEYS[result];
}

export function openResultKey(result: OpenResult) {
  return OPEN_KEYS[result];
}

/** Session state as shown to the user, including pending start/stop. */
export function nativeStatusKey(status: NativeSessionStatus) {
  if (status.busy === "start") return NATIVE_PHASE_KEYS.starting;
  if (status.busy === "stop") return NATIVE_PHASE_KEYS.stopping;
  // Never shown as stopped or not started while that is not known.
  if (status.uncertain) return "nativeChecking";
  return NATIVE_PHASE_KEYS[status.phase];
}

/**
 * Whether valid MotionFrames arrive. `expired`: no frame is current (any
 * more), which does not mean that anything stopped; also while a session is
 * stopping or its end is not confirmed. `noAnswer`: a session may exist, but
 * the latest request to the backend failed. `notRunning`: no session exists,
 * and none may exist.
 */
export type FrameReception =
  | "fresh"
  | "waiting"
  | "expired"
  | "noAnswer"
  | "unknown"
  | "notRunning";

const FRAME_RECEPTION_KEYS = {
  fresh: "nativeReceiving",
  waiting: "nativeWaiting",
  expired: "nativeNotReceiving",
  noAnswer: "nativeFramesNoAnswer",
  unknown: "nativeChecking",
  notRunning: "nativeFramesNone",
} as const satisfies Record<FrameReception, TranslationKey>;

/** Process start alone is not enough for `fresh`. */
export function frameReception(status: NativeSessionStatus): FrameReception {
  if (status.receiving) return "fresh";
  if (!isNativeEngaged(status)) return "notRunning";
  if (status.ipcError !== null) return "noAnswer";
  if (status.busy === "start") return "waiting";
  if (status.uncertain) return "unknown";
  // Engaged in any other phase: running, stopping, or not confirmed ended.
  return status.phase === "starting" ? "waiting" : "expired";
}

export function nativeFramesKey(status: NativeSessionStatus) {
  return FRAME_RECEPTION_KEYS[frameReception(status)];
}

/**
 * Whether a camera route tracks a face. Reported apart from reception: Native
 * Core keeps sending frames while no face is found.
 */
export function faceTrackingKey(status: NativeSessionStatus) {
  if (!status.receiving) return "faceNoFrames" as const;
  return status.tracking === "tracking"
    ? ("faceTracked" as const)
    : ("faceNotTracked" as const);
}

/**
 * What the session reports about the upper body, apart from the face. Routes
 * other than the upper-body one never have any; that one, and a session whose
 * route is not known, may just have reported nothing yet.
 */
export function upperBodyKey(source: ShownSource, status: NativeSessionStatus) {
  if (status.upperBody !== null) return UPPER_BODY_KEYS[status.upperBody];
  return source === "nativeCameraUpperBody" || source === "nativeUnknown"
    ? ("upperBodyNoData" as const)
    : ("nativeUpperBodyUnavailable" as const);
}

/** Headline of a receiving native session. */
export function nativeLiveKey(
  source: ShownSource,
  status: NativeSessionStatus,
  signals: { readonly head: boolean; readonly arms: boolean },
) {
  if (source === "nativeDummy") return "nativeLive" as const;
  // Never "no face" alone while the upper body moves the avatar.
  return signals.arms && !signals.head
    ? upperBodyKey(source, status)
    : faceTrackingKey(status);
}

/**
 * Headline of the preview for a native session. Without fresh frames it is
 * the state of the session, or why frames are missing while that one says
 * nothing about it, or would call a session stopped whose end is not
 * confirmed; but never that alone while the upper body, which has its own
 * expiry, still moves the avatar.
 */
export function previewBadgeKey(
  source: ShownSource,
  status: NativeSessionStatus,
  signals: { readonly head: boolean; readonly arms: boolean },
) {
  if (status.receiving || signals.arms) {
    return nativeLiveKey(source, status, signals);
  }
  const reception = frameReception(status);
  const explained = status.phase === "stopping" || status.phase === "error";
  return status.busy === null &&
    (reception === "noAnswer" || (reception === "expired" && !explained))
    ? FRAME_RECEPTION_KEYS[reception]
    : nativeStatusKey(status);
}

export type NativeIssueKey =
  | ErrorMessageKey
  | (typeof NATIVE_ERROR_KEYS)[NativeErrorCode]
  | "nativeErrorCameraStartupExit"
  | "nativeErrorUpperBodyStartupExit"
  | "nativeUncertain"
  | "nativeCleanupPending"
  | "nativeShuttingDown"
  | "obsEnded"
  | "nativeNoFrame"
  | "obsAcceptFailing";

/** The most important problem to show, if any. */
export function nativeIssueKey(
  status: NativeSessionStatus,
): NativeIssueKey | null {
  if (status.uncertain && (status.ipcError || status.operationPending)) {
    return "nativeUncertain";
  }
  if (status.ipcError) return errorMessageKey(status.ipcError);
  if (status.error === "startupExit") {
    // The camera routes have requirements that only Native Core can check.
    if (status.route === "camera") return "nativeErrorCameraStartupExit";
    if (status.route === "cameraUpperBody") {
      return "nativeErrorUpperBodyStartupExit";
    }
  }
  if (status.error) return nativeErrorKey(status.error);
  if (status.cleanupPending) return "nativeCleanupPending";
  if (status.shuttingDown) return "nativeShuttingDown";
  const obs = obsOutputState(status);
  // Without an error the session goes on, but its output does not.
  if (obs === "failed") return "obsEnded";
  if (status.noFrameWarning) return "nativeNoFrame";
  if (obs === "listening" && status.obsAcceptFailing) return "obsAcceptFailing";
  return null;
}

/** Errors whose message already says that an end is not confirmed. */
const CLEANUP_ERRORS: ReadonlySet<NativeErrorCode> = new Set([
  "terminationUnconfirmed",
  "previousSessionUnresolved",
  "obsCleanupUnresolved",
]);

/**
 * Shown next to an error that does not mention it: the failed session's
 * process or OBS output has not been confirmed as ended either.
 */
export function nativeCleanupHintKey(status: NativeSessionStatus) {
  const unmentioned =
    status.error !== null && !CLEANUP_ERRORS.has(status.error);
  return status.cleanupPending &&
    unmentioned &&
    !status.uncertain &&
    status.ipcError === null
    ? ("nativeCleanupPending" as const)
    : null;
}

export function nativeTone(status: NativeSessionStatus): StatusTone {
  // A failed upper body stays failed until a restart, even with a good face.
  if (nativeIssueKey(status) || status.upperBody === "failed") return "warning";
  const camera =
    status.route === "camera" || status.route === "cameraUpperBody";
  if (camera && status.tracking !== "tracking") {
    return status.upperBody === "observed" || status.upperBody === "partial"
      ? "ok"
      : "neutral";
  }
  return status.receiving ? "ok" : "neutral";
}
