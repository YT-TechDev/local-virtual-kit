import {
  HELPER_ATTRIBUTIONS,
  HELPER_CLEANUPS,
  HELPER_FAILURES,
  HELPER_TIMINGS,
  NATIVE_CONTAINMENTS,
  NATIVE_ERROR_CODES,
  NATIVE_PHASES,
  NATIVE_ROUTES,
  OBS_OUTPUT_PHASES,
  POSE_FAILURE_REASONS,
  POSE_LANES,
  POSE_RECOVERY_FAILURE_ROLES,
  POSE_RECOVERY_STATES,
  isCameraRoute,
  poseRecoveryFailureRole,
  type HelperRecord,
  type HelperSessionDiagnostics,
  type NativeRuntimeIpcErrorCode,
  type PoseDiagnostics,
  type PoseRecovery,
  type PoseTiming,
} from "../runtime/nativeRuntime";
import {
  hasNativeReport,
  nativeReportBasis,
  type NativeCounters,
  type NativeSessionStatus,
  type NativeTracking,
  type NativeUpperBodyState,
} from "../runtime/nativeSession";
import { obsOutputState } from "../runtime/obsOutput";
import type { UpperBodyReadReport } from "../runtime/upperBodyReads";
import {
  BACKEND_ERROR_CODES,
  LOAD_ISSUE_CODES,
  type LoadIssueCode,
  type SettingsAdapterKind,
  type SettingsErrorCode,
} from "../settings/adapter";
import type { PersistenceState } from "../settings/persistence";
import type { CameraSettings } from "../settings/types";
import { parseCameraSettings } from "../settings/validate";
import { frameReception } from "./status";

/**
 * The diagnostic text: what the user sees in the preview is what is copied.
 *
 * It is an allowlist. Each line is written here, and a value gets into it
 * only as a word of a fixed list, a checked number, or the version of the
 * app. Nothing is serialized, so an error message, a path, a file name or
 * tracking data cannot get in, whatever the state holds. The text is English
 * in every language of the app, stays in memory, and is sent nowhere.
 *
 * What the backend reported is marked unless it is the current state, and
 * what is not known is called unknown.
 */
export interface DiagnosticsInput {
  readonly version: string;
  readonly adapterKind: SettingsAdapterKind;
  readonly status: NativeSessionStatus;
  readonly counters: NativeCounters;
  /** What the avatar found in the upper body; none if left out. */
  readonly upperBodyReads?: UpperBodyReadReport | null;
  readonly persistence: PersistenceState;
  /** The code alone: the issue also names files. */
  readonly loadIssue: LoadIssueCode | null;
}

const TRACKING_WORDS: readonly NativeTracking[] = [
  "tracking",
  "lost",
  "not_started",
];
const UPPER_BODY_WORDS: readonly NativeUpperBodyState[] = [
  "observed",
  "partial",
  "no_detection",
  "unobserved",
  "unavailable",
  "failed",
];
const IPC_ERROR_WORDS: readonly NativeRuntimeIpcErrorCode[] = [
  "ipcFailed",
  "invalidResponse",
];
const SETTINGS_ERROR_WORDS: readonly SettingsErrorCode[] = [
  ...BACKEND_ERROR_CODES,
  "ipcFailed",
  "invalidResponse",
];
const PERSISTENCE_WORDS: readonly PersistenceState["kind"][] = [
  "saved",
  "defaults",
  "saving",
  "error",
  "disabled",
];
const VERSION = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/;

/** Stands for a value that is none of the expected ones, and hides it. */
const UNRECOGNIZED = "unrecognized";

const word = (allowed: readonly string[], value: string | null) =>
  value === null ? "none" : allowed.includes(value) ? value : UNRECOGNIZED;

const count = (value: number) =>
  Number.isSafeInteger(value) && value >= 0 ? String(value) : UNRECOGNIZED;

const yesNo = (value: boolean) => (value ? "yes" : "no");

/** Known for good once the backend has answered. */
const constant = (value: boolean | null, yes: string, no: string) =>
  value === null ? "unknown" : value ? yes : no;

function capture(value: CameraSettings | null): string {
  if (value === null) return "none";
  const camera = parseCameraSettings(value);
  return camera
    ? `camera ${camera.index}, ${camera.width}x${camera.height}, ${camera.fps} fps`
    : UNRECOGNIZED;
}

function operation({ busy, operationPending }: NativeSessionStatus): string {
  if (busy === "start") return "startRequested";
  if (busy === "stop") return "stopRequested";
  return operationPending ? "pendingInBackend" : "none";
}

type Line = readonly [name: string, value: string];

/** Named counts in one line: `sent 3, answered 2`. */
const counts = (values: Readonly<Record<string, number>>) =>
  Object.entries(values)
    .map(([name, value]) => `${name} ${count(value)}`)
    .join(", ");

/** Whole milliseconds; what was not measured never reads as zero. */
const timing = (value: PoseTiming | null) =>
  value === null
    ? "notMeasured"
    : `last ${value.lastMs === null ? "unavailable" : count(value.lastMs)}, mean ${count(value.meanMs)}, max ${count(value.maxMs)}`;

/** One helper record; a value that Native Core did not have is no zero. */
function helperRecord(record: HelperRecord): string {
  switch (record.event) {
    case "sessionFailed":
    case "recoveryFailed":
      return `${record.event}, category ${word(HELPER_FAILURES, record.category)}`;
    case "recoveryCleanup":
      return `${record.event}, disposition ${word(HELPER_CLEANUPS, record.disposition)}`;
    case "recoverySucceeded":
      return record.event;
    case "failureTiming":
      return [
        record.event,
        `generation ${count(record.generation)}`,
        ...HELPER_TIMINGS.map((name) => {
          const value = record[name];
          return `${name} ${value === null ? "unavailable" : count(value)}`;
        }),
      ].join(", ");
    default:
      return UNRECOGNIZED;
  }
}

/** The helper records of a camera session, oldest first. */
function helperLines(
  session: HelperSessionDiagnostics | null,
  reported: (value: string) => string,
): Line[] {
  const lines: Line[] = !session?.records?.length
    ? [["helperSession.report", "none"]]
    : [
        ["helperSession.report", "received"],
        ["helperSession.helper", word(HELPER_ATTRIBUTIONS, session.helper)],
        ["helperSession.records", count(session.records.length)],
        ...session.records.map(
          (record, index) =>
            [`helperSession.record${index + 1}`, helperRecord(record)] as const,
        ),
      ];
  return lines.map(([name, value]) => [name, reported(value)]);
}

/** The Pose report of an upper-body session (`POSE_RUNTIME_DIAGNOSTICS.md`). */
function poseLines(
  pose: PoseDiagnostics | null,
  reported: (value: string) => string,
): Line[] {
  if (pose === null) return [["pose.report", reported("none")]];
  const { counts: n, timings: ms } = pose;
  const lines: Line[] = [
    ["pose.report", "received"],
    ["pose.reportAgeMs", count(pose.ageMs)],
    ["pose.lane", word(POSE_LANES, pose.lane)],
    ["pose.failureReason", word(POSE_FAILURE_REASONS, pose.failureReason)],
    ["pose.outputFrames", count(n.frames)],
    ["pose.offers", counts({ offered: n.offered, superseded: n.superseded })],
    [
      "pose.skipped",
      counts({
        laneNotReady: n.skippedLane,
        handoverBusy: n.skippedContention,
        missedTicks: n.missedTicks,
      }),
    ],
    [
      "pose.exchanges",
      counts({ dispatched: n.dispatched, completed: n.completed }),
    ],
    [
      "pose.results",
      counts({
        observed: n.observed,
        partial: n.partial,
        noDetection: n.noDetection,
      }),
    ],
    ["pose.timeliness", counts({ onTime: n.onTime, late: n.late })],
    [
      "pose.expired",
      counts({
        beforeDispatch: n.expiredDispatch,
        atPublication: n.expiredPublish,
        outputFrames: n.expiredOutput,
      }),
    ],
    ["pose.snapshotContention", count(n.snapshotContention)],
    ["pose.frameIntervalMs", timing(ms.frameInterval)],
    ["pose.captureToSubmitMs", timing(ms.captureSubmit)],
    ["pose.captureToDispatchMs", timing(ms.captureDispatch)],
    ["pose.exchangeMs", timing(ms.exchange)],
    ["pose.resultWaitMs", timing(ms.resultWait)],
    ["pose.inferenceMs", timing(ms.inference)],
    ["pose.captureToResultMs", timing(ms.captureResult)],
    ["pose.observationIntervalMs", timing(ms.observationInterval)],
    ["pose.observationAgeMs", timing(ms.observationAge)],
  ];
  return lines.map(([name, value]) => [name, reported(value)]);
}

/**
 * The Pose recovery of an upper-body session, as far as it was reported. No
 * record is `none`: neither a recovery nor its absence follows from that.
 */
function poseRecoveryLines(
  recovery: PoseRecovery | null,
  reported: (value: string) => string,
): Line[] {
  if (recovery === null) return [["poseRecovery.report", reported("none")]];
  const { attempt, limit, launched, recovered } = recovery;
  const lines: Line[] = [
    ["poseRecovery.report", "received"],
    ["poseRecovery.state", word(POSE_RECOVERY_STATES, recovery.state)],
    ["poseRecovery.attempts", counts({ used: attempt, limit })],
    [
      "poseRecovery.latestFailure",
      word(POSE_FAILURE_REASONS, recovery.failure),
    ],
    [
      "poseRecovery.latestFailureRole",
      word(POSE_RECOVERY_FAILURE_ROLES, poseRecoveryFailureRole(recovery)),
    ],
    ["poseRecovery.recoverableTimeouts", count(recovery.timeouts)],
    ["poseRecovery.replacements", counts({ launched, recovered })],
    ["poseRecovery.budgetResets", count(recovery.resets)],
  ];
  return lines.map(([name, value]) => [name, reported(value)]);
}

/**
 * What the avatar of this window found at its rendered frames. Counted here,
 * not reported by the backend, so it is never outdated. The overlay of the Web
 * Preview has the same lines (`UPPER_BODY_PRESENTATION_DIAGNOSTICS.md`).
 */
function avatarLines(reads: UpperBodyReadReport | null | undefined): Line[] {
  if (!reads) return [["avatar.report", "none"]];
  return [
    ["avatar.frames", count(reads.frames)],
    ["avatar.frameIntervalMs", timing(reads.frameIntervalMs)],
    ["avatar.states", counts(reads.states)],
    ["avatar.usable", counts(reads.usable)],
    ["avatar.dropped", counts(reads.dropped)],
    ["avatar.observations", count(reads.observations)],
    ["avatar.observationAgeMs", timing(reads.observationAgeMs)],
    ["avatar.interruptions", count(reads.interruptions)],
    ["avatar.interruptionMs", timing(reads.interruptionMs)],
  ];
}

function runtimeLines({
  status,
  counters,
  upperBodyReads,
}: DiagnosticsInput): Line[] {
  const basis = nativeReportBasis(status);
  const known = hasNativeReport(status);
  /** A value as the backend reported it, and whether it still holds. */
  const reported = (value: string) => {
    if (!known) return "unknown";
    if (basis === "current") return value;
    return basis === "lastReported"
      ? `${value} [last reported]`
      : `unknown [last reported: ${value}]`;
  };
  const hasSession = status.sessionId !== null;
  const cameraRoute = isCameraRoute(status.route);

  const obsState = obsOutputState(status);
  const lastObs = word(OBS_OUTPUT_PHASES, status.obsPhase);
  // Only an open output has clients and sends frames.
  const obsCount = (value: number) =>
    reported(status.obsPhase === "listening" ? count(value) : "none");

  return [
    [
      "native.cameraSources",
      constant(status.cameraSupported, "offered", "notOffered"),
    ],
    [
      "native.upperBodyOptIn",
      constant(status.upperBodyEnabled, "enabled", "disabled"),
    ],
    ["runtime.report", known ? basis : "unknown"],
    ["runtime.phase", reported(word(NATIVE_PHASES, status.phase))],
    ["runtime.route", reported(word(NATIVE_ROUTES, status.route))],
    ["runtime.requestedRoute", word(NATIVE_ROUTES, status.requestedRoute)],
    ["runtime.operation", operation(status)],
    ["runtime.uncertain", yesNo(status.uncertain)],
    [
      "runtime.containment",
      reported(word(NATIVE_CONTAINMENTS, status.containment)),
    ],
    ["runtime.error", reported(word(NATIVE_ERROR_CODES, status.error))],
    [
      "runtime.exitCode",
      reported(
        status.exitCode === null
          ? "none"
          : Number.isSafeInteger(status.exitCode)
            ? String(status.exitCode)
            : UNRECOGNIZED,
      ),
    ],
    ["runtime.ipcError", word(IPC_ERROR_WORDS, status.ipcError)],
    ["runtime.cleanupUnconfirmed", reported(yesNo(status.cleanupPending))],
    ["runtime.appClosing", reported(yesNo(status.shuttingDown))],
    ["frames.reception", frameReception(status)],
    [
      "frames.accepted",
      reported(hasSession ? count(counters.framesAccepted) : "none"),
    ],
    [
      "frames.rejected",
      reported(hasSession ? count(counters.framesRejected) : "none"),
    ],
    [
      "face.tracking",
      !status.receiving
        ? "noCurrentFrame"
        : cameraRoute
          ? word(TRACKING_WORDS, status.tracking)
          : "syntheticFrames",
    ],
    [
      "upperBody.state",
      status.upperBody !== null
        ? word(UPPER_BODY_WORDS, status.upperBody)
        : basis === "unknown"
          ? "unknown"
          : status.route === "cameraUpperBody"
            ? "noCurrentData"
            : "notApplicable",
    ],
    // The dummy route has no helper.
    ...(cameraRoute ? helperLines(status.helperSession, reported) : []),
    // No other route has a Pose half.
    ...(status.route === "cameraUpperBody"
      ? [
          ...poseLines(counters.pose, reported),
          ...poseRecoveryLines(status.poseRecovery, reported),
          ...avatarLines(upperBodyReads),
        ]
      : []),
    // As requested from the camera; nothing measures what it delivers.
    ["camera.requestedCapture", reported(capture(status.requestedCapture))],
    [
      "obs.state",
      obsState !== "confirming"
        ? word(OBS_OUTPUT_PHASES, obsState)
        : known
          ? `unknown [last reported: ${lastObs}]`
          : "unknown",
    ],
    ["obs.clients", obsCount(status.obsClients)],
    ["obs.framesPublished", obsCount(counters.obsFramesPublished)],
  ];
}

function settingsLines({
  adapterKind,
  persistence,
  loadIssue,
}: DiagnosticsInput): Line[] {
  const kind = word(PERSISTENCE_WORDS, persistence.kind);
  const failed =
    persistence.kind === "error" || persistence.kind === "disabled";
  return [
    // The browser preview keeps settings in memory: nothing is ever stored.
    [
      "settings.status",
      adapterKind === "browserMock" && !failed ? "memoryOnly" : kind,
    ],
    [
      "settings.error",
      word(SETTINGS_ERROR_WORDS, failed ? persistence.code : null),
    ],
    ["settings.loadIssue", word(LOAD_ISSUE_CODES, loadIssue)],
  ];
}

/** One line per value, without a line break at the end. */
export function diagnosticsText(input: DiagnosticsInput): string {
  const { version, adapterKind, status } = input;
  const lines: Line[] = [
    ["app.version", VERSION.test(version) ? version : UNRECOGNIZED],
    [
      "app.environment",
      adapterKind === "tauri" ? "desktopApp" : "browserPreview",
    ],
    // Whether it can be started from here. Its files are checked at a start.
    ["native.available", yesNo(status.available)],
    // Outside the desktop app there is no backend that could report.
    ...(status.available ? runtimeLines(input) : []),
    ...settingsLines(input),
  ];
  return [
    "LVK Studio diagnostics",
    ...lines.map(([name, value]) => `${name}: ${value}`),
  ].join("\n");
}
