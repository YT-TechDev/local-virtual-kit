import {
  PUBLIC_MAX_OBSERVATION_AGE_MS,
  type UpperBodyRegion,
} from "@lvk/motion-protocol";
import type { CameraSettings } from "../settings/types";
import { freshForMs, isSampleFresh, type FrameAge } from "./frameFreshness";
import {
  NativeRuntimeIpcError,
  isCameraRoute,
  type HelperSessionDiagnostics,
  type NativeContainment,
  type NativeErrorCode,
  type NativeMotionFrame,
  type NativePhase,
  type NativeRoute,
  type NativeRuntimeClient,
  type NativeRuntimeIpcErrorCode,
  type NativeRuntimeSnapshot,
  type NativeStartRequest,
  type PoseDiagnostics,
  type PoseFailureReason,
  type PoseLane,
  type PoseRecovery,
  type ObsOutputPhase,
} from "./nativeRuntime";
import {
  createUpperBodyReceiver,
  upperBodyAt,
  type NativeUpperBodySample,
} from "./nativeUpperBody";
import { UpperBodyReads, type UpperBodyReadReport } from "./upperBodyReads";

/**
 * In-memory view of the Native Core runtime for the webview. Nothing here is
 * persisted; a session starts only from an explicit `start()` call and is
 * never restarted automatically.
 *
 * - Start and stop are single-flight; polling pauses while one is pending.
 * - Polling is single-flight: the next snapshot is requested only after the
 *   previous one has settled, at a bounded interval, and only while a session
 *   is starting, running or stopping, an earlier end is unconfirmed, or the
 *   backend state is uncertain.
 * - Every start, stop or poll result is fenced: results requested before the
 *   latest start/stop began or ended are discarded, and a snapshot of an
 *   older session never replaces a newer one.
 * - A failed, missing or malformed start/stop result proves nothing: the
 *   request may have taken effect. The state is then uncertain. So is any
 *   applied result or snapshot that reports another backend operation still
 *   pending (`operationPending`), whether it answers a start, a stop or a
 *   poll, and the state from creation until the first snapshot, so a
 *   reloaded webview never assumes that no session exists.
 * - Only an authoritative response settles it: the result of a start/stop
 *   or a snapshot requested after the latest start/stop ended here, not
 *   fenced out by epoch or session id, and with no backend operation
 *   pending. While uncertain, Start, source changes and the simulation are
 *   refused, Stop stays available, and polling retries (bounded,
 *   single-flight) however often it fails.
 * - `operationPending` covers only requests the backend has accepted; a
 *   request still in transit to the backend is not visible to it.
 * - The route of a session is what the backend reports. A route that was
 *   only requested here is kept apart, and only while the outcome of that
 *   start is unknown; otherwise an unknown route stays unknown, so a camera
 *   session is never presented as the dummy route (see `engagedRoute`).
 * - The upper body is kept apart from the Face frame and passes the same
 *   fences. It is dropped when a start or stop begins, on an IPC failure, and
 *   with every applied snapshot that carries none.
 * - What the status says about the face and the upper body ends on time, not
 *   with the next snapshot, since a poll may stay unanswered:
 *   `frameFreshness.ts` and `nativeUpperBody.ts` say when, each on its own.
 *   In the same way an answer stops counting as the current state when the
 *   next one is overdue. While attached, one timer waits for whichever comes
 *   first; it goes by the clock and by what is held then, so an obsolete one
 *   changes nothing. None of this says that anything stopped.
 * - `refresh()` is a poll that the user asks for, also while idle. It is the
 *   same single request with the same fences, starts nothing, and takes the
 *   place of a scheduled poll.
 * - The requested capture of a camera session is what the backend reports for
 *   it, never the current preferences or what was requested here.
 * - The OBS output is part of the same snapshots and passes the same fences.
 *   Its status is what the backend reported, never what was requested here;
 *   `obsOutput.ts` says when it may be shown.
 */

/** Whether the latest fresh frame carries a tracked face. */
export type NativeTracking = NativeMotionFrame["tracking"]["status"];

/** State of the session's upper body; see `docs/MOTION_PROTOCOL.md` §10.3. */
export type NativeUpperBodyState = UpperBodyRegion["state"];

export type NativeBusy = "start" | "stop" | null;

/** What came of a status refresh; only `applied` is a success. */
export type NativeRefreshOutcome =
  | "applied"
  /** Answered, but a start, a stop or a newer session made it outdated. */
  | "superseded"
  /** Not asked: a start, a stop or a cleanup is in progress. */
  | "busy"
  /** Not asked: outside the desktop app there is no backend. */
  | "unavailable"
  | NativeRuntimeIpcErrorCode;

export interface NativeSessionStatus {
  /** False outside the desktop app: Native Core cannot be started there. */
  readonly available: boolean;
  readonly busy: NativeBusy;
  readonly phase: NativePhase;
  /** Route of the latest admitted start, as reported by the backend. */
  readonly route: NativeRoute | null;
  /**
   * Route of a start requested here whose outcome is not known yet: it is
   * in flight, or its result was lost and nothing has settled it since.
   */
  readonly requestedRoute: NativeRoute | null;
  /**
   * What the camera session of `route` requested when it started, as reported
   * by the backend. The object stays the same until its values change.
   */
  readonly requestedCapture: CameraSettings | null;
  /** Null until the backend has answered once. */
  readonly cameraSupported: boolean | null;
  /** The upper-body route was opted in to; null as above. */
  readonly upperBodyEnabled: boolean | null;
  readonly sessionId: number | null;
  readonly containment: NativeContainment | null;
  /**
   * True while the latest valid frame is fresh, as in `isSampleFresh`. False
   * says nothing about the process, the camera or the OBS output.
   */
  readonly receiving: boolean;
  /** Tracking status of that frame; null while not receiving. */
  readonly tracking: NativeTracking | null;
  /**
   * Upper-body state, independent of the Face: that of the latest snapshot
   * until its observation expires, as in `upperBodyAt`. Null when the session
   * has none (yet), so always for a route other than the upper-body one.
   */
  readonly upperBody: NativeUpperBodyState | null;
  /**
   * Lane and failure of the Pose report in `NativeCounters.pose`, null without
   * one. They are part of the status so that a change of either is one, and
   * whoever takes the counts with the status takes the report that says so.
   */
  readonly poseLane: PoseLane | null;
  readonly poseFailureReason: PoseFailureReason | null;
  /**
   * The latest Pose recovery record of the live session, null without one. The
   * object stays the same until its values change, which is rare: Native Core
   * reports only changes.
   */
  readonly poseRecovery: PoseRecovery | null;
  /**
   * The helper records of the session, also after its end; null without a
   * session of a route that has a helper. The object stays the same until its
   * records change.
   */
  readonly helperSession: HelperSessionDiagnostics | null;
  readonly noFrameWarning: boolean;
  /**
   * OBS output of the session as last reported. While the backend state is
   * not known this may be outdated: show it through `obsOutputState`.
   */
  readonly obsPhase: ObsOutputPhase;
  readonly obsClients: number;
  readonly obsAcceptFailing: boolean;
  /** The end of a process or of an OBS output is unconfirmed. */
  readonly cleanupPending: boolean;
  readonly error: NativeErrorCode | null;
  readonly exitCode: number | null;
  readonly ipcError: NativeRuntimeIpcErrorCode | null;
  /**
   * The backend state is not settled: nothing authoritative has been
   * received since creation, since a start/stop whose result was lost or
   * invalid, or while the backend reports an operation still pending. A
   * Native Core process may or may not exist.
   */
  readonly uncertain: boolean;
  /** The latest applied response reported a pending backend operation. */
  readonly operationPending: boolean;
  /**
   * The backend has not answered for longer than a frame stays fresh although
   * a session was live. What it reported before may be outdated; it does not
   * mean that anything stopped or failed.
   */
  readonly answerOverdue: boolean;
  /** Studio is closing: Native Core admits no session any more. */
  readonly shuttingDown: boolean;
}

export interface NativeCounters {
  readonly framesAccepted: number;
  readonly framesRejected: number;
  /** Frames handed to the open OBS output. */
  readonly obsFramesPublished: number;
  /** The latest Pose report of the live session, if there is one. */
  readonly pose: PoseDiagnostics | null;
}

/**
 * How far the status describes the backend now. `current`: as it answered
 * last, with nothing pending since. `lastReported`: it answered before, but
 * the latest request failed or its answer is overdue. `unknown`: an operation
 * is in progress or its outcome is not settled.
 */
export type NativeReportBasis = "current" | "lastReported" | "unknown";

export function nativeReportBasis(
  status: NativeSessionStatus,
): NativeReportBasis {
  if (!status.available || status.busy !== null || status.uncertain) {
    return "unknown";
  }
  return status.ipcError !== null || status.answerOverdue
    ? "lastReported"
    : "current";
}

/** Whether the backend has answered at all since the webview was loaded. */
export function hasNativeReport(status: NativeSessionStatus): boolean {
  return status.cameraSupported !== null;
}

/** The latest accepted frame and when it was observed locally. */
export interface NativeFrameSample {
  readonly frame: NativeMotionFrame;
  readonly sessionId: number;
  /**
   * The most that the frame can have aged until `receivedAtMs`: its age when
   * the backend took the snapshot, and the whole duration of the request,
   * because it is not known when during the request that was.
   */
  readonly ageMs: number;
  /** Local monotonic time (ms) at which that snapshot was received. */
  readonly receivedAtMs: number;
}

export const NATIVE_POLL_INTERVAL_MS = 33;
export const NATIVE_POLL_RETRY_MS = 500;

const ACTIVE_PHASES: ReadonlySet<NativePhase> = new Set([
  "starting",
  "running",
  "stopping",
]);

/**
 * A session is starting, running, stopping, not yet confirmed ended, or may
 * exist (uncertain). Nothing else may take over while this holds.
 */
export function isNativeEngaged(status: NativeSessionStatus): boolean {
  return (
    status.busy !== null ||
    ACTIVE_PHASES.has(status.phase) ||
    status.cleanupPending ||
    status.uncertain
  );
}

/**
 * Whether Stop applies: a live session, an unconfirmed earlier end, or an
 * uncertain state (Stop ends a session if one exists and changes nothing
 * otherwise).
 */
export function canStopNative(status: NativeSessionStatus): boolean {
  return (
    status.available &&
    status.busy === null &&
    (ACTIVE_PHASES.has(status.phase) ||
      status.cleanupPending ||
      status.uncertain)
  );
}

/** Whether the backend offers a route here; not whether it would work. */
export function isRouteSupported(
  status: NativeSessionStatus,
  route: NativeRoute,
): boolean {
  switch (route) {
    case "dummy":
      return true;
    case "camera":
      return status.cameraSupported === true;
    case "cameraUpperBody":
      return (
        status.cameraSupported === true && status.upperBodyEnabled === true
      );
  }
}

/**
 * Whether a refresh applies. Not during a lifecycle operation: its own result
 * and the polls after it settle the state.
 */
export function canRefreshNative(status: NativeSessionStatus): boolean {
  return status.available && status.busy === null && !status.operationPending;
}

export function canStartNative(
  status: NativeSessionStatus,
  route: NativeRoute,
): boolean {
  return (
    status.available &&
    !status.shuttingDown &&
    !isNativeEngaged(status) &&
    isRouteSupported(status, route)
  );
}

/**
 * The route of the session that exists or may exist, for an engaged status:
 * the backend's route for a session it reported, otherwise the route
 * requested here. Null means unknown (nothing has been reported since the
 * webview loaded, or another operation is pending): any route may be running.
 */
export function engagedRoute(status: NativeSessionStatus): NativeRoute | null {
  return ACTIVE_PHASES.has(status.phase) || status.cleanupPending
    ? status.route
    : status.requestedRoute;
}

const INITIAL_COUNTERS: NativeCounters = Object.freeze({
  framesAccepted: 0,
  framesRejected: 0,
  obsFramesPublished: 0,
  pose: null,
});

function initialStatus(available: boolean): NativeSessionStatus {
  return Object.freeze({
    available,
    busy: null,
    phase: "idle",
    route: null,
    requestedRoute: null,
    requestedCapture: null,
    cameraSupported: null,
    upperBodyEnabled: null,
    sessionId: null,
    containment: null,
    receiving: false,
    tracking: null,
    upperBody: null,
    poseLane: null,
    poseFailureReason: null,
    poseRecovery: null,
    helperSession: null,
    noFrameWarning: false,
    obsPhase: "disabled",
    obsClients: 0,
    obsAcceptFailing: false,
    cleanupPending: false,
    error: null,
    exitCode: null,
    ipcError: null,
    // In the desktop app a session may already exist (a reloaded webview).
    uncertain: available,
    operationPending: false,
    answerOverdue: false,
    shuttingDown: false,
  });
}

function shallowEqual<T extends object>(a: T, b: T): boolean {
  return (Object.keys(a) as (keyof T)[]).every((key) => a[key] === b[key]);
}

/** `next`, or `current` if it says the same. */
function settled<T extends object>(current: T | null, next: T | null) {
  return current && next && shallowEqual(current, next) ? current : next;
}

/** `next`, or `current` if it says the same. */
function settledHelperSession(
  current: HelperSessionDiagnostics | null,
  next: HelperSessionDiagnostics | null,
): HelperSessionDiagnostics | null {
  return current &&
    next &&
    current.helper === next.helper &&
    current.records.length === next.records.length &&
    current.records.every((record, index) =>
      shallowEqual(record, next.records[index]),
    )
    ? current
    : next;
}

/** The request for a start; null without the capture that a camera needs. */
function startRequest(
  route: NativeRoute,
  obsOutput: boolean,
  camera: CameraSettings | undefined,
): NativeStartRequest | null {
  if (!isCameraRoute(route)) return { route, obsOutput };
  return camera ? { route, obsOutput, camera } : null;
}

export interface NativeSessionOptions {
  readonly now?: () => number;
  readonly setTimer?: (callback: () => void, ms: number) => unknown;
  readonly clearTimer?: (id: unknown) => void;
}

export interface NativeSession {
  getStatus(): NativeSessionStatus;
  subscribeStatus(listener: () => void): () => void;
  getCounters(): NativeCounters;
  subscribeCounters(listener: () => void): () => void;
  /** Latest accepted frame; read by the renderer without React updates. */
  latestFrame(): NativeFrameSample | null;
  /**
   * Latest upper body, read the same way and valid as `upperBodyAt` says. For
   * the avatar, once per rendered frame: every read is counted.
   */
  latestUpperBody(): NativeUpperBodySample | null;
  /**
   * What these reads found in the latest session that had an upper body; null
   * before the first one. A new object each time, for diagnostics only.
   */
  upperBodyReads(): UpperBodyReadReport | null;
  /** Enables polling while mounted; returns the matching detach. */
  attach(): () => void;
  /**
   * `obsOutput` (default: off) and `camera` are for this session only, until
   * it ends. A camera route needs `camera`; the dummy route does not send it.
   */
  start(route: "dummy", obsOutput?: boolean): Promise<void>;
  start(
    route: NativeRoute,
    obsOutput: boolean,
    camera: CameraSettings,
  ): Promise<void>;
  stop(): Promise<void>;
  /**
   * Asks once for the current state. Joins a poll that is on its way, so
   * there is never a second request, and starts and changes nothing.
   */
  refresh(): Promise<NativeRefreshOutcome>;
}

export function createNativeSession(
  client: NativeRuntimeClient | null,
  options: NativeSessionOptions = {},
): NativeSession {
  const now = options.now ?? (() => performance.now());
  const setTimer =
    options.setTimer ?? ((callback, ms) => globalThis.setTimeout(callback, ms));
  const clearTimer =
    options.clearTimer ??
    ((id) => globalThis.clearTimeout(id as ReturnType<typeof setTimeout>));

  let status = initialStatus(client !== null);
  let counters = INITIAL_COUNTERS;
  let sample: NativeFrameSample | null = null;
  let body: NativeUpperBodySample | null = null;
  // The latest answer about a live session: it ages from its request on, and
  // counts as the current state for as long as a frame counts as fresh.
  let answer: FrameAge | null = null;
  const receiver = createUpperBodyReceiver();
  const reads = new UpperBodyReads();
  const statusListeners = new Set<() => void>();
  const counterListeners = new Set<() => void>();

  // Incremented whenever a start or stop begins and ends.
  let epoch = 0;
  let newestSessionId: number | null = null;
  let attached = 0;
  let timer: unknown = null;
  let pollInFlight: Promise<NativeRefreshOutcome> | null = null;
  // Poll regardless of phase until a snapshot is applied (after attach).
  let resync = false;
  // The timer that waits for the next expiry; any other one changes nothing.
  let expiry: { readonly timer: unknown } | null = null;

  const setStatus = (patch: Partial<NativeSessionStatus>) => {
    const next = { ...status, ...patch };
    if (shallowEqual(next, status)) return;
    status = Object.freeze(next);
    statusListeners.forEach((listener) => listener());
  };

  const setCounters = (next: NativeCounters) => {
    if (shallowEqual(next, counters)) return;
    counters = Object.freeze({ ...next });
    counterListeners.forEach((listener) => listener());
  };

  const cancelExpiry = () => {
    if (expiry === null) return;
    clearTimer(expiry.timer);
    expiry = null;
  };

  /** What the clock decides about the status. */
  const statusAt = (nowMs: number) => {
    const frame = sample && isSampleFresh(sample, nowMs) ? sample.frame : null;
    return {
      receiving: frame !== null,
      tracking: frame?.tracking.status ?? null,
      upperBody: body && upperBodyAt(body, nowMs).state,
      answerOverdue: answer !== null && !isSampleFresh(answer, nowMs),
    };
  };

  /** Replaces the expiry timer with one for the next change of `statusAt`. */
  const watchExpiry = (nowMs: number) => {
    cancelExpiry();
    if (attached === 0) return;
    const leftMs = [
      sample && freshForMs(sample, nowMs),
      body && body.deadlineMs !== null ? body.deadlineMs - nowMs : null,
      answer && freshForMs(answer, nowMs),
    ].filter((ms) => ms !== null && ms >= 0) as number[];
    if (leftMs.length === 0) return;
    const watch: { readonly timer: unknown } = {
      // Each is usable up to and including its end; timers drop fractions.
      timer: setTimer(
        () => {
          if (expiry !== watch) return;
          expiry = null;
          reconcile();
        },
        Math.floor(Math.min(...leftMs)) + 1,
      ),
    };
    expiry = watch;
  };

  /** Brings the status in line with what is held at the current time. */
  const reconcile = () => {
    const nowMs = now();
    watchExpiry(nowMs);
    setStatus(statusAt(nowMs));
  };

  /**
   * Applies a current response (a start/stop result, or a poll requested
   * after the latest start/stop ended) unless it belongs to an older
   * session; fenced-out responses change nothing, uncertainty included. A
   * response that reports a pending backend operation establishes or keeps
   * uncertainty; only one without settles it. `requestedAtMs` is the local
   * time just before the request. Returns whether it was applied.
   */
  const apply = (
    snapshot: NativeRuntimeSnapshot,
    requestedAtMs: number,
  ): boolean => {
    const id = snapshot.sessionId;
    if (newestSessionId !== null && (id === null || id < newestSessionId)) {
      return false;
    }
    newestSessionId = id;
    resync = false;
    const receivedAtMs = now();
    sample =
      snapshot.frame && id !== null && snapshot.frameAgeMs !== null
        ? {
            frame: snapshot.frame,
            sessionId: id,
            ageMs:
              snapshot.frameAgeMs + Math.max(0, receivedAtMs - requestedAtMs),
            receivedAtMs,
          }
        : null;
    body =
      snapshot.effectiveUpperBody && id !== null
        ? receiver.receive(id, snapshot.effectiveUpperBody, requestedAtMs)
        : null;
    // Only the state of a live session changes on its own, and only then the
    // next answer is awaited.
    answer =
      ACTIVE_PHASES.has(snapshot.phase) || snapshot.cleanupPending
        ? { ageMs: 0, receivedAtMs: requestedAtMs }
        : null;
    watchExpiry(receivedAtMs);
    // First, so that whoever is told of a new status reads the counts of it.
    setCounters({
      framesAccepted: snapshot.framesAccepted,
      framesRejected: snapshot.framesRejected,
      obsFramesPublished: snapshot.obsOutput.framesPublished,
      pose: snapshot.poseDiagnostics,
    });
    setStatus({
      phase: snapshot.phase,
      route: snapshot.route,
      requestedRoute: snapshot.operationPending ? status.requestedRoute : null,
      requestedCapture: settled(
        status.requestedCapture,
        snapshot.requestedCapture,
      ),
      cameraSupported: snapshot.cameraSupported,
      upperBodyEnabled: snapshot.upperBodyEnabled,
      sessionId: id,
      containment: snapshot.containment,
      ...statusAt(receivedAtMs),
      poseLane: snapshot.poseDiagnostics?.lane ?? null,
      poseFailureReason: snapshot.poseDiagnostics?.failureReason ?? null,
      poseRecovery: settled(status.poseRecovery, snapshot.poseRecovery),
      helperSession: settledHelperSession(
        status.helperSession,
        snapshot.helperSessionDiagnostics,
      ),
      noFrameWarning: snapshot.noFrameWarning,
      obsPhase: snapshot.obsOutput.phase,
      obsClients: snapshot.obsOutput.clients,
      obsAcceptFailing: snapshot.obsOutput.acceptFailing,
      cleanupPending: snapshot.cleanupPending,
      error: snapshot.error,
      exitCode: snapshot.exitCode,
      ipcError: null,
      uncertain: snapshot.operationPending,
      operationPending: snapshot.operationPending,
      shuttingDown: snapshot.shuttingDown,
    });
    return true;
  };

  const failIpc = (error: unknown): NativeRuntimeIpcErrorCode => {
    const ipcError =
      error instanceof NativeRuntimeIpcError ? error.code : "ipcFailed";
    sample = null;
    body = null;
    answer = null;
    cancelExpiry();
    setStatus({ ...statusAt(now()), ipcError });
    return ipcError;
  };

  const cancelTimer = () => {
    if (timer === null) return;
    clearTimer(timer);
    timer = null;
  };

  const shouldPoll = () =>
    client !== null &&
    attached > 0 &&
    status.busy === null &&
    (resync ||
      status.uncertain ||
      ACTIVE_PHASES.has(status.phase) ||
      status.cleanupPending);

  const schedule = (delay: number) => {
    if (timer !== null || pollInFlight || !shouldPoll()) return;
    timer = setTimer(() => {
      timer = null;
      if (client && shouldPoll()) void poll(client);
    }, delay);
  };

  const requestSnapshot = async (
    from: NativeRuntimeClient,
  ): Promise<NativeRefreshOutcome> => {
    const requested = epoch;
    try {
      const requestedAtMs = now();
      const snapshot = await from.snapshot();
      return requested === epoch && apply(snapshot, requestedAtMs)
        ? "applied"
        : "superseded";
    } catch (error) {
      return requested === epoch ? failIpc(error) : "superseded";
    }
  };

  /** Sends the only snapshot request, or joins the one that is on its way. */
  const poll = (from: NativeRuntimeClient): Promise<NativeRefreshOutcome> => {
    pollInFlight ??= requestSnapshot(from).then((outcome) => {
      pollInFlight = null;
      schedule(
        outcome === "applied" || outcome === "superseded"
          ? NATIVE_POLL_INTERVAL_MS
          : NATIVE_POLL_RETRY_MS,
      );
      return outcome;
    });
    return pollInFlight;
  };

  const run = async (
    busy: "start" | "stop",
    request: () => Promise<NativeRuntimeSnapshot>,
    requestedRoute: NativeRoute | null,
  ) => {
    epoch++;
    cancelTimer();
    // The frame is kept, and expires, as the avatar goes on showing it.
    body = null;
    answer = null;
    const beganAtMs = now();
    watchExpiry(beganAtMs);
    setStatus({
      busy,
      requestedRoute,
      ...statusAt(beganAtMs),
      ipcError: null,
    });
    try {
      const requestedAtMs = now();
      const snapshot = await request();
      epoch++;
      apply(snapshot, requestedAtMs);
    } catch (error) {
      epoch++;
      failIpc(error);
      // The request may have taken effect: neither started nor stopped is
      // assumed until an authoritative snapshot says which.
      setStatus({ uncertain: true });
    }
    setStatus({
      busy: null,
      requestedRoute: status.uncertain ? status.requestedRoute : null,
    });
    schedule(NATIVE_POLL_INTERVAL_MS);
  };

  return {
    getStatus: () => status,
    subscribeStatus(listener) {
      statusListeners.add(listener);
      return () => statusListeners.delete(listener);
    },
    getCounters: () => counters,
    subscribeCounters(listener) {
      counterListeners.add(listener);
      return () => counterListeners.delete(listener);
    },
    latestFrame: () => sample,
    latestUpperBody() {
      const nowMs = now();
      const region = body && upperBodyAt(body, nowMs);
      reads.record(
        body && body.sessionId,
        region,
        body && region && "observationId" in region && body.deadlineMs !== null
          ? PUBLIC_MAX_OBSERVATION_AGE_MS - (body.deadlineMs - nowMs)
          : null,
        nowMs,
      );
      return body;
    },
    upperBodyReads: () => reads.report(),
    attach() {
      attached++;
      resync = true;
      schedule(0);
      reconcile();
      let detached = false;
      return () => {
        if (detached) return;
        detached = true;
        attached--;
        if (attached > 0) return;
        cancelTimer();
        cancelExpiry();
      };
    },
    async start(
      route: NativeRoute,
      obsOutput = false,
      camera?: CameraSettings,
    ) {
      if (!client || !canStartNative(status, route)) return;
      const request = startRequest(route, obsOutput, camera);
      if (!request) return;
      await run("start", () => client.start(request), route);
    },
    async stop() {
      if (!client || !canStopNative(status)) return;
      // A stop does not settle which route a lost start may have started.
      await run("stop", () => client.stop(), status.requestedRoute);
    },
    async refresh() {
      if (!client) return "unavailable";
      if (!canRefreshNative(status)) return "busy";
      cancelTimer();
      return poll(client);
    },
  };
}
