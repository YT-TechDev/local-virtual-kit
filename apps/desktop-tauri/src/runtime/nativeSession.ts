import {
  NativeRuntimeIpcError,
  type NativeContainment,
  type NativeErrorCode,
  type NativeMotionFrame,
  type NativePhase,
  type NativeRuntimeClient,
  type NativeRuntimeIpcErrorCode,
  type NativeRuntimeSnapshot,
} from "./nativeRuntime";

/**
 * In-memory view of the Native Core runtime for the webview. Nothing here is
 * persisted; a session starts only from an explicit `start()` call and is
 * never restarted automatically.
 *
 * - Start and stop are single-flight; polling pauses while one is pending.
 * - Polling is single-flight: the next snapshot is requested only after the
 *   previous one has settled, at a bounded interval, and only while a session
 *   is starting, running or stopping (or an earlier end is unconfirmed).
 * - Every start, stop or poll result is fenced: results requested before the
 *   latest start/stop began or ended are discarded, and a snapshot of an
 *   older session never replaces a newer one.
 */

export type NativeBusy = "start" | "stop" | null;

export interface NativeSessionStatus {
  /** False outside the desktop app: Native Core cannot be started there. */
  readonly available: boolean;
  readonly busy: NativeBusy;
  readonly phase: NativePhase;
  readonly sessionId: number | null;
  readonly containment: NativeContainment | null;
  /** True while the latest snapshot carried a fresh valid frame. */
  readonly receiving: boolean;
  readonly noFrameWarning: boolean;
  readonly cleanupPending: boolean;
  readonly error: NativeErrorCode | null;
  readonly exitCode: number | null;
  readonly ipcError: NativeRuntimeIpcErrorCode | null;
}

export interface NativeCounters {
  readonly framesAccepted: number;
  readonly framesRejected: number;
}

/** The latest accepted frame and when it was observed locally. */
export interface NativeFrameSample {
  readonly frame: NativeMotionFrame;
  readonly sessionId: number;
  /** Frame age reported by the backend when the snapshot was taken. */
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

/** A session is starting, running, stopping or not yet confirmed ended. */
export function isNativeEngaged(status: NativeSessionStatus): boolean {
  return (
    status.busy !== null ||
    ACTIVE_PHASES.has(status.phase) ||
    status.cleanupPending
  );
}

/** Whether Stop applies: a live session or an unconfirmed earlier end. */
export function canStopNative(status: NativeSessionStatus): boolean {
  return (
    status.available &&
    status.busy === null &&
    (ACTIVE_PHASES.has(status.phase) || status.cleanupPending)
  );
}

export function canStartNative(status: NativeSessionStatus): boolean {
  return status.available && !isNativeEngaged(status);
}

const INITIAL_COUNTERS: NativeCounters = Object.freeze({
  framesAccepted: 0,
  framesRejected: 0,
});

function initialStatus(available: boolean): NativeSessionStatus {
  return Object.freeze({
    available,
    busy: null,
    phase: "idle",
    sessionId: null,
    containment: null,
    receiving: false,
    noFrameWarning: false,
    cleanupPending: false,
    error: null,
    exitCode: null,
    ipcError: null,
  });
}

function shallowEqual<T extends object>(a: T, b: T): boolean {
  return (Object.keys(a) as (keyof T)[]).every((key) => a[key] === b[key]);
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
  /** Enables polling while mounted; returns the matching detach. */
  attach(): () => void;
  start(): Promise<void>;
  stop(): Promise<void>;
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
  const statusListeners = new Set<() => void>();
  const counterListeners = new Set<() => void>();

  // Incremented whenever a start or stop begins and ends.
  let epoch = 0;
  let newestSessionId: number | null = null;
  let attached = 0;
  let timer: unknown = null;
  let pollInFlight = false;
  // One poll regardless of phase, to learn the backend state.
  let resync = false;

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

  const apply = (snapshot: NativeRuntimeSnapshot) => {
    const id = snapshot.sessionId;
    if (newestSessionId !== null && (id === null || id < newestSessionId)) {
      return;
    }
    newestSessionId = id;
    sample =
      snapshot.frame && id !== null && snapshot.frameAgeMs !== null
        ? {
            frame: snapshot.frame,
            sessionId: id,
            ageMs: snapshot.frameAgeMs,
            receivedAtMs: now(),
          }
        : null;
    setStatus({
      phase: snapshot.phase,
      sessionId: id,
      containment: snapshot.containment,
      receiving: sample !== null,
      noFrameWarning: snapshot.noFrameWarning,
      cleanupPending: snapshot.cleanupPending,
      error: snapshot.error,
      exitCode: snapshot.exitCode,
      ipcError: null,
    });
    setCounters({
      framesAccepted: snapshot.framesAccepted,
      framesRejected: snapshot.framesRejected,
    });
  };

  const failIpc = (error: unknown) => {
    sample = null;
    setStatus({
      receiving: false,
      ipcError:
        error instanceof NativeRuntimeIpcError ? error.code : "ipcFailed",
    });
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
    (resync || ACTIVE_PHASES.has(status.phase) || status.cleanupPending);

  const schedule = (delay: number) => {
    if (timer !== null || pollInFlight || !shouldPoll()) return;
    timer = setTimer(() => {
      timer = null;
      void poll();
    }, delay);
  };

  const poll = async () => {
    if (!client || pollInFlight || !shouldPoll()) return;
    pollInFlight = true;
    resync = false;
    const requested = epoch;
    let delay = NATIVE_POLL_INTERVAL_MS;
    try {
      const snapshot = await client.snapshot();
      if (requested === epoch) apply(snapshot);
    } catch (error) {
      if (requested === epoch) {
        failIpc(error);
        delay = NATIVE_POLL_RETRY_MS;
      }
    } finally {
      pollInFlight = false;
      schedule(delay);
    }
  };

  const run = async (kind: "start" | "stop") => {
    if (!client) return;
    if (kind === "start" ? !canStartNative(status) : !canStopNative(status)) {
      return;
    }
    epoch++;
    cancelTimer();
    setStatus({ busy: kind, ipcError: null });
    try {
      const snapshot = await (kind === "start"
        ? client.start()
        : client.stop());
      epoch++;
      apply(snapshot);
    } catch (error) {
      epoch++;
      failIpc(error);
      resync = true;
    }
    setStatus({ busy: null });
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
    attach() {
      attached++;
      resync = true;
      schedule(0);
      let detached = false;
      return () => {
        if (detached) return;
        detached = true;
        attached--;
        if (attached === 0) cancelTimer();
      };
    },
    start: () => run("start"),
    stop: () => run("stop"),
  };
}
