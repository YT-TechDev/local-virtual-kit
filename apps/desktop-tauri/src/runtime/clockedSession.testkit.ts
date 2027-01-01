import {
  NativeRuntimeIpcError,
  type HelperRecord,
  type NativeMotionFrame,
  type NativeRuntimeClient,
  type NativeRuntimeSnapshot,
  type PoseDiagnostics,
  type PoseRecovery,
} from "./nativeRuntime";
import {
  NATIVE_POLL_INTERVAL_MS,
  NATIVE_POLL_RETRY_MS,
  createNativeSession,
} from "./nativeSession";
import { DEFAULT_SETTINGS } from "../settings/types";
import helperRecords from "../../fixtures/helper-session/records.json";
import poseReports from "../../fixtures/pose-diagnostics/reports.json";
import poseRecoveries from "../../fixtures/pose-recovery/records.json";

/**
 * Test support: a native session whose clock, timers and backend answers are
 * controlled by the test. A timer runs when the clock reaches it, as in the
 * webview, and an answer arrives only when the test gives it.
 */

export const FACE_FRAME: NativeMotionFrame = {
  schemaVersion: 1,
  timestampMs: 100,
  source: "native",
  tracking: { status: "tracking", confidence: 0.9 },
  face: {
    position: { x: 0.31, y: -0.22, z: 0.07 },
    rotation: { pitch: 0.1, yaw: 0.2, roll: 0 },
  },
  eyes: { leftOpen: 1, rightOpen: 1, gaze: { x: 0, y: 0 } },
  mouth: { open: 0, smile: 0 },
};
export const LOST_FRAME: NativeMotionFrame = {
  ...FACE_FRAME,
  tracking: { status: "lost", confidence: 0 },
};

type SnapshotPatch = Partial<NativeRuntimeSnapshot>;

export const idleSnapshot = (
  patch: SnapshotPatch = {},
): NativeRuntimeSnapshot => ({
  phase: "idle",
  route: null,
  requestedCapture: null,
  cameraSupported: true,
  upperBodyEnabled: true,
  sessionId: null,
  containment: "windowsJobObject",
  frame: null,
  frameAgeMs: null,
  effectiveUpperBody: null,
  poseDiagnostics: null,
  poseRecovery: null,
  helperSessionDiagnostics: null,
  framesAccepted: 0,
  framesRejected: 0,
  noFrameWarning: false,
  obsOutput: {
    phase: "disabled",
    generation: null,
    clients: 0,
    framesPublished: 0,
    acceptFailing: false,
  },
  cleanupPending: false,
  error: null,
  exitCode: null,
  shuttingDown: false,
  operationPending: false,
  ...patch,
});

/** A camera session with a tracked face in a frame that was just accepted. */
export const cameraSnapshot = (
  patch: SnapshotPatch = {},
): NativeRuntimeSnapshot =>
  idleSnapshot({
    phase: "running",
    route: "camera",
    requestedCapture: DEFAULT_SETTINGS.camera,
    sessionId: 1,
    frame: FACE_FRAME,
    frameAgeMs: 0,
    framesAccepted: 5,
    ...patch,
  });

/** A session of the upper-body route; `remainingMs` as of the snapshot. */
export const upperBodySnapshot = (
  observationId: number,
  remainingMs: number,
  patch: SnapshotPatch = {},
): NativeRuntimeSnapshot =>
  cameraSnapshot({
    route: "cameraUpperBody",
    frame: { ...FACE_FRAME, schemaVersion: 2 },
    effectiveUpperBody: {
      region: {
        state: "partial",
        observationId,
        ageMs: 0,
        parts: { leftUpperArm: { x: 0, y: -1, z: 0 } },
      },
      remainingMs,
    },
    ...patch,
  });

/** The Pose reports of the fixture that the Rust tests produce as well. */
export const poseReport = (
  name: "nothing measured" | "running" | "failed",
): PoseDiagnostics =>
  poseReports.reports.find((report) => report.name === name)!
    .snapshot as PoseDiagnostics;

/** The Pose recovery records that the Rust tests parse as well. */
export const POSE_RECOVERIES = poseRecoveries.records.map(
  ({ snapshot }) => snapshot as PoseRecovery,
);
export const poseRecovery = (
  name:
    | "initial"
    | "backoff"
    | "starting"
    | "recovered"
    | "reset"
    | "exhausted"
    | "unrecoverable, later failure"
    | "unrecoverable, result timeout",
): PoseRecovery =>
  poseRecoveries.records.find((record) => record.name === name)!
    .snapshot as PoseRecovery;

/** Every kind of helper record, as the Rust tests parse them, with its line. */
export const HELPER_CASES = helperRecords.records as readonly {
  readonly line: string;
  readonly record: HelperRecord;
}[];
export const helperRecord = (line: string): HelperRecord =>
  HELPER_CASES.find((each) => each.line === `[helper-session] ${line}`)!.record;

type Command = "start" | "stop" | "snapshot";
interface Call {
  readonly command: Command;
  settled: boolean;
  readonly resolve: (value: NativeRuntimeSnapshot) => void;
  readonly reject: (error: unknown) => void;
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

export function clockedSession(startMs = 1000) {
  const calls: Call[] = [];
  const call = (command: Command) =>
    new Promise<NativeRuntimeSnapshot>((resolve, reject) => {
      calls.push({ command, settled: false, resolve, reject });
    });
  const client: NativeRuntimeClient = {
    start: () => call("start"),
    stop: () => call("stop"),
    snapshot: () => call("snapshot"),
  };

  interface Timer {
    readonly callback: () => void;
    readonly ms: number;
    readonly at: number;
  }
  const waiting = new Set<Timer>();
  const everSet: Timer[] = [];
  let nowMs = startMs;
  const session = createNativeSession(client, {
    now: () => nowMs,
    setTimer: (callback, ms) => {
      const timer = { callback, ms, at: nowMs + ms };
      waiting.add(timer);
      everSet.push(timer);
      return timer;
    },
    clearTimer: (timer) => waiting.delete(timer as Timer),
  });

  const advanceTo = (untilMs: number) => {
    const next = () => [...waiting].sort((a, b) => a.at - b.at)[0];
    let runs = 0;
    for (let due = next(); due && due.at <= untilMs; due = next()) {
      // Fail, rather than hang, on a timer that is set for right now.
      if (++runs > 1000) throw new Error("the clock does not advance");
      waiting.delete(due);
      nowMs = Math.max(nowMs, due.at);
      due.callback();
    }
    nowMs = untilMs;
  };
  const open = (command?: Command) =>
    calls.filter(
      (each) => !each.settled && (!command || each.command === command),
    );

  const env = {
    session,
    now: () => nowMs,
    advanceTo,
    advance: (ms: number) => advanceTo(nowMs + ms),
    /** Moves the clock without running timers, as while the page is frozen. */
    freeze: (ms: number) => void (nowMs += ms),
    /** How often a command was sent, answered or not. */
    sent: (command: Command) =>
      calls.filter((each) => each.command === command).length,
    /** Requests of a command that are still unanswered. */
    open,
    /** Answers the oldest open request of a command. */
    async answer(command: Command, value: NativeRuntimeSnapshot | Error) {
      const target = open(command)[0];
      if (!target) throw new Error(`no open ${command} request`);
      target.settled = true;
      if (value instanceof Error) target.reject(value);
      else target.resolve(value);
      await settled();
    },
    /** Lets the next poll be sent, and answers it `delayMs` later. */
    async poll(value: NativeRuntimeSnapshot | Error, delayMs = 0) {
      if (open("snapshot").length === 0) advanceTo(nowMs + 500);
      nowMs += delayMs;
      await env.answer("snapshot", value);
    },
    /** Runs every expiry timer that was called off or has run, once more. */
    runObsoleteTimers() {
      const polls = [0, NATIVE_POLL_INTERVAL_MS, NATIVE_POLL_RETRY_MS];
      const obsolete = everSet.filter(
        (timer) => !waiting.has(timer) && !polls.includes(timer.ms),
      );
      obsolete.forEach((timer) => timer.callback());
      return obsolete.length;
    },
    timers: () => waiting.size,
  };
  return env;
}

export type ClockedSession = ReturnType<typeof clockedSession>;

/** An attached session that has received `first` without any delay. */
export async function clockedSessionWith(
  first: NativeRuntimeSnapshot,
  startMs = 1000,
) {
  const env = clockedSession(startMs);
  const detach = env.session.attach();
  env.advance(0);
  await env.answer("snapshot", first);
  return { ...env, detach };
}

export const ipcDown = () => new NativeRuntimeIpcError("ipcFailed");
