import { describe, expect, it } from "vitest";
import {
  NativeRuntimeIpcError,
  type EffectiveUpperBody,
  type NativeMotionFrame,
  type NativeRoute,
  type NativeRuntimeClient,
  type NativeRuntimeSnapshot,
  type NativeStartRequest,
  type ObsOutputSnapshot,
} from "./nativeRuntime";
import {
  NATIVE_POLL_INTERVAL_MS,
  NATIVE_POLL_RETRY_MS,
  canStartNative,
  canStopNative,
  createNativeSession,
  engagedRoute,
  isNativeEngaged,
  type NativeSession,
} from "./nativeSession";
import { upperBodyAt } from "./nativeUpperBody";
import { obsOutputState } from "./obsOutput";
import {
  canChangeSource,
  canStartSimulation,
  effectiveRuntimeSource,
  nativeStatusForSource,
  sourceSignals,
} from "./runtimeSource";
import { DEFAULT_SETTINGS, type CameraSettings } from "../settings/types";
import { INITIAL_SIMULATION } from "../simulation/simulation";

const FRAME: NativeMotionFrame = {
  schemaVersion: 1,
  timestampMs: 17,
  source: "native",
  tracking: { status: "tracking", confidence: 1 },
  face: {
    position: { x: 0, y: 0, z: 0 },
    rotation: { pitch: 0.1, yaw: 0.2, roll: 0.3 },
  },
  eyes: { leftOpen: 0.9, rightOpen: 0.8, gaze: { x: 0, y: 0 } },
  mouth: { open: 0.3, smile: 0.4 },
};

const CAMERA = DEFAULT_SETTINGS.camera;

const OBS_OFF: ObsOutputSnapshot = {
  phase: "disabled",
  generation: null,
  clients: 0,
  framesPublished: 0,
  acceptFailing: false,
};

function snapshot(
  patch: Partial<NativeRuntimeSnapshot> = {},
): NativeRuntimeSnapshot {
  return {
    phase: "idle",
    // The backend names a route from the first admitted start on.
    route:
      (patch.phase ?? "idle") !== "idle" || patch.sessionId != null
        ? "dummy"
        : null,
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
    obsOutput: OBS_OFF,
    cleanupPending: false,
    error: null,
    exitCode: null,
    shuttingDown: false,
    operationPending: false,
    ...patch,
  };
}

const running = (id: number, patch: Partial<NativeRuntimeSnapshot> = {}) =>
  snapshot({
    phase: "running",
    sessionId: id,
    frame: FRAME,
    frameAgeMs: 5,
    framesAccepted: 10,
    ...patch,
  });

type Call = {
  command: "start" | "stop" | "snapshot";
  route?: NativeRoute;
  obsOutput?: boolean;
  camera?: CameraSettings;
  resolve: (value: NativeRuntimeSnapshot) => void;
  reject: (error: unknown) => void;
};

/** A client whose calls settle only when the test says so. */
function controlledClient() {
  const calls: Call[] = [];
  const call = (command: Call["command"], request?: NativeStartRequest) =>
    new Promise<NativeRuntimeSnapshot>((resolve, reject) => {
      calls.push({ command, ...request, resolve, reject });
    });
  const client: NativeRuntimeClient = {
    start: (request) => call("start", request),
    stop: () => call("stop"),
    snapshot: () => call("snapshot"),
  };
  const pending = (command?: Call["command"]) =>
    calls.filter((c) => !command || c.command === command);
  return { client, calls, pending };
}

/** Manual timers: nothing runs until `fire` is called. */
function manualTimers() {
  let nextId = 1;
  const timers = new Map<number, { callback: () => void; ms: number }>();
  return {
    setTimer: (callback: () => void, ms: number) => {
      const id = nextId++;
      timers.set(id, { callback, ms });
      return id;
    },
    clearTimer: (id: unknown) => {
      timers.delete(id as number);
    },
    /** Of the polls; `nativeFaceExpiry.test.ts` covers the expiry timer. */
    delays: () =>
      [...timers.values()]
        .map((t) => t.ms)
        .filter((ms) =>
          [0, NATIVE_POLL_INTERVAL_MS, NATIVE_POLL_RETRY_MS].includes(ms),
        ),
    fire() {
      const all = [...timers.entries()];
      timers.clear();
      for (const [, timer] of all) timer.callback();
    },
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function setup() {
  const { client, calls, pending } = controlledClient();
  const timers = manualTimers();
  let now = 1000;
  const session = createNativeSession(client, {
    now: () => now,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  const settle = async (
    call: Call | undefined,
    value: NativeRuntimeSnapshot | Error,
  ) => {
    expect(call).toBeDefined();
    if (value instanceof Error) call!.reject(value);
    else call!.resolve(value);
    await flush();
  };
  return {
    session,
    calls,
    pending,
    timers,
    settle,
    setNow: (value: number) => {
      now = value;
    },
  };
}

/** Attaches and answers the initial resync poll with an idle backend. */
async function attachedIdle() {
  const env = setup();
  env.session.attach();
  env.timers.fire();
  await env.settle(env.calls.at(-1), snapshot());
  return env;
}

describe("native session", () => {
  it("is unavailable without a desktop client and never starts", async () => {
    const session = createNativeSession(null);
    session.attach();
    await session.start("dummy");
    await session.stop();
    expect(session.getStatus()).toMatchObject({
      available: false,
      phase: "idle",
      busy: null,
      uncertain: false,
    });
    expect(canStartNative(session.getStatus(), "dummy")).toBe(false);
    expect(session.latestFrame()).toBeNull();
  });

  it("resyncs once on attach and does not poll an idle backend", async () => {
    const { session, calls, timers, settle } = setup();
    session.attach();
    expect(timers.delays()).toEqual([0]);
    timers.fire();
    expect(calls.map((c) => c.command)).toEqual(["snapshot"]);
    await settle(calls[0], snapshot());
    expect(timers.delays()).toEqual([]);
    expect(session.getStatus()).toMatchObject({
      phase: "idle",
      uncertain: false,
    });
    expect(canStartNative(session.getStatus(), "dummy")).toBe(true);
  });

  it("picks up a session that is already running in the backend", async () => {
    const { session, calls, timers, settle } = setup();
    session.attach();
    timers.fire();
    await settle(calls[0], running(4));
    expect(session.getStatus()).toMatchObject({
      phase: "running",
      sessionId: 4,
      receiving: true,
    });
    expect(timers.delays()).toEqual([NATIVE_POLL_INTERVAL_MS]);
  });

  it("starts, receives frames, stops and restarts", async () => {
    const { session, calls, pending, timers, settle, setNow } =
      await attachedIdle();

    const started = session.start("dummy");
    expect(session.getStatus().busy).toBe("start");
    expect(isNativeEngaged(session.getStatus())).toBe(true);
    await settle(
      pending("start")[0],
      snapshot({ phase: "starting", sessionId: 1 }),
    );
    await started;
    expect(session.getStatus()).toMatchObject({
      busy: null,
      phase: "starting",
      sessionId: 1,
      receiving: false,
    });

    // Process start is not frame reception: polling continues until frames.
    expect(timers.delays()).toEqual([NATIVE_POLL_INTERVAL_MS]);
    setNow(2000);
    timers.fire();
    await settle(calls.at(-1), running(1, { framesAccepted: 3 }));
    expect(session.getStatus()).toMatchObject({
      phase: "running",
      receiving: true,
    });
    expect(session.getCounters()).toEqual({
      framesAccepted: 3,
      framesRejected: 0,
      obsFramesPublished: 0,
      pose: null,
    });
    expect(session.latestFrame()).toEqual({
      frame: FRAME,
      sessionId: 1,
      ageMs: 5,
      receivedAtMs: 2000,
    });

    const stopped = session.stop();
    expect(timers.delays()).toEqual([]);
    await settle(
      pending("stop")[0],
      snapshot({ phase: "stopped", sessionId: 1, framesAccepted: 3 }),
    );
    await stopped;
    expect(session.getStatus()).toMatchObject({
      phase: "stopped",
      receiving: false,
    });
    expect(session.latestFrame()).toBeNull();
    expect(timers.delays()).toEqual([]);

    const restarted = session.start("dummy");
    await settle(
      pending("start")[1],
      snapshot({ phase: "starting", sessionId: 2 }),
    );
    await restarted;
    expect(session.getStatus()).toMatchObject({
      phase: "starting",
      sessionId: 2,
    });
  });

  it("ignores duplicate and overlapping start and stop requests", async () => {
    const { session, pending, settle } = await attachedIdle();
    void session.start("dummy");
    void session.start("dummy");
    void session.stop();
    expect(pending("start")).toHaveLength(1);
    expect(pending("stop")).toHaveLength(0);
    await settle(pending("start")[0], running(1));

    // A running session cannot be started again.
    void session.start("dummy");
    expect(pending("start")).toHaveLength(1);
    void session.stop();
    void session.stop();
    expect(pending("stop")).toHaveLength(1);
  });

  it("polls single-flight at a bounded interval", async () => {
    const { session, calls, pending, timers, settle } = await attachedIdle();
    void session.start("dummy");
    await settle(pending("start")[0], running(1));
    timers.fire();
    expect(pending("snapshot")).toHaveLength(2); // resync + this poll
    // While the poll is unanswered nothing else is scheduled.
    expect(timers.delays()).toEqual([]);
    timers.fire();
    expect(pending("snapshot")).toHaveLength(2);
    await settle(calls.at(-1), running(1));
    expect(timers.delays()).toEqual([NATIVE_POLL_INTERVAL_MS]);
  });

  it("discards a poll answered after a stop began", async () => {
    const { session, calls, pending, timers, settle } = await attachedIdle();
    void session.start("dummy");
    await settle(pending("start")[0], running(1));
    timers.fire();
    const inFlight = calls.at(-1);

    void session.stop();
    await settle(
      pending("stop")[0],
      snapshot({ phase: "stopped", sessionId: 1 }),
    );
    // The older poll still reports the running session; it must not win.
    await settle(inFlight, running(1, { framesAccepted: 99 }));
    expect(session.getStatus()).toMatchObject({
      phase: "stopped",
      receiving: false,
    });
    expect(session.getCounters().framesAccepted).toBe(0);
    expect(session.latestFrame()).toBeNull();
    expect(timers.delays()).toEqual([]);
  });

  it("never lets an older session replace a newer one", async () => {
    const { session, calls, pending, timers, settle } = await attachedIdle();
    void session.start("dummy");
    await settle(pending("start")[0], running(5));
    timers.fire();
    await settle(calls.at(-1), running(4, { framesAccepted: 1 }));
    expect(session.getStatus().sessionId).toBe(5);
    expect(session.latestFrame()?.sessionId).toBe(5);
    expect(session.getCounters().framesAccepted).toBe(10);
  });

  it("reports IPC failures, retries slower, and recovers", async () => {
    const { session, calls, pending, timers, settle } = await attachedIdle();
    void session.start("dummy");
    await settle(pending("start")[0], running(1));
    timers.fire();
    await settle(calls.at(-1), new NativeRuntimeIpcError("invalidResponse"));
    expect(session.getStatus()).toMatchObject({
      ipcError: "invalidResponse",
      receiving: false,
    });
    expect(session.latestFrame()).toBeNull();
    expect(timers.delays()).toEqual([NATIVE_POLL_RETRY_MS]);
    timers.fire();
    await settle(calls.at(-1), running(1));
    expect(session.getStatus()).toMatchObject({
      ipcError: null,
      receiving: true,
    });
  });

  it("resyncs after a failed start instead of guessing", async () => {
    const { session, calls, pending, timers, settle } = await attachedIdle();
    void session.start("dummy");
    await settle(pending("start")[0], new Error("ipc down"));
    expect(session.getStatus()).toMatchObject({
      busy: null,
      ipcError: "ipcFailed",
      uncertain: true,
    });
    timers.fire();
    expect(calls.at(-1)?.command).toBe("snapshot");
    await settle(
      calls.at(-1),
      snapshot({ phase: "error", sessionId: 1, error: "spawnFailed" }),
    );
    expect(session.getStatus()).toMatchObject({
      phase: "error",
      error: "spawnFailed",
      ipcError: null,
      uncertain: false,
    });
    expect(timers.delays()).toEqual([]);
  });

  it("keeps polling while an earlier end is unconfirmed and allows a retry", async () => {
    const { session, calls, pending, timers, settle } = await attachedIdle();
    void session.start("dummy");
    await settle(pending("start")[0], running(1));
    void session.stop();
    await settle(
      pending("stop")[0],
      snapshot({
        phase: "error",
        sessionId: 1,
        error: "terminationUnconfirmed",
        cleanupPending: true,
      }),
    );
    const status = session.getStatus();
    expect(isNativeEngaged(status)).toBe(true);
    expect(canStartNative(status, "dummy")).toBe(false);
    expect(canStopNative(status)).toBe(true);
    expect(timers.delays()).toEqual([NATIVE_POLL_INTERVAL_MS]);
    timers.fire();
    await settle(calls.at(-1), snapshot({ phase: "stopped", sessionId: 1 }));
    expect(session.getStatus()).toMatchObject({
      phase: "stopped",
      cleanupPending: false,
      error: null,
    });
    expect(timers.delays()).toEqual([]);
  });

  it("stops polling when detached", async () => {
    const { session, pending, timers, settle } = setup();
    const detach = session.attach();
    timers.fire();
    await settle(pending("snapshot")[0], running(1));
    expect(timers.delays()).toEqual([NATIVE_POLL_INTERVAL_MS]);
    detach();
    detach();
    expect(timers.delays()).toEqual([]);
  });

  it("notifies status listeners only when something visible changes", async () => {
    const { session, calls, timers, settle } = setup();
    let notified = 0;
    session.subscribeStatus(() => notified++);
    session.attach();
    timers.fire();
    await settle(calls.at(-1), running(1));
    const afterFirst = notified;
    timers.fire();
    await settle(calls.at(-1), running(1, { framesAccepted: 11 }));
    expect(notified).toBe(afterFirst);
    expect(session.getCounters().framesAccepted).toBe(11);
  });
});

/** Status flags that decide which controls are offered. */
const controls = (session: ReturnType<typeof createNativeSession>) => {
  const status = session.getStatus();
  return {
    engaged: isNativeEngaged(status),
    canStart: canStartNative(status, "dummy"),
    canStop: canStopNative(status),
  };
};

describe("age of a received frame", () => {
  /** A running session 1 whose frame was answered at once, at 1000. */
  async function receiving() {
    const env = await attachedIdle();
    void env.session.start("dummy");
    await env.settle(env.pending("start")[0], running(1));
    return env;
  }
  const DELAYED = { frame: FRAME, frameAgeMs: 100 };

  it("is the reported one if the answer took no time", async () => {
    const { session, calls, timers, setNow, settle } = await receiving();
    expect(session.latestFrame()).toMatchObject({
      ageMs: 5,
      receivedAtMs: 1000,
    });
    setNow(1500);
    timers.fire();
    await settle(calls.at(-1), running(1, DELAYED));
    expect(session.latestFrame()).toMatchObject({
      ageMs: 100,
      receivedAtMs: 1500,
    });
  });

  it("includes the whole duration of the request, for every command", async () => {
    const delayed = { sessionId: 1, ageMs: 2100, receivedAtMs: 3000 };

    const polled = await receiving();
    polled.timers.fire();
    polled.setNow(3000);
    await polled.settle(polled.calls.at(-1), running(1, DELAYED));
    expect(polled.session.latestFrame()).toMatchObject(delayed);

    const started = await attachedIdle();
    void started.session.start("dummy");
    started.setNow(3000);
    await started.settle(started.pending("start")[0], running(1, DELAYED));
    expect(started.session.latestFrame()).toMatchObject(delayed);

    // The stop is still pending in the backend, which serves the last frame.
    const stopped = await receiving();
    void stopped.session.stop();
    stopped.setNow(3000);
    await stopped.settle(
      stopped.pending("stop")[0],
      running(1, { ...DELAYED, phase: "stopping", operationPending: true }),
    );
    expect(stopped.session.latestFrame()).toMatchObject(delayed);
  });

  it("is never less than the reported one", async () => {
    const { session, calls, timers, setNow, settle } = await receiving();
    timers.fire();
    setNow(900);
    await settle(calls.at(-1), running(1, DELAYED));
    expect(session.latestFrame()).toMatchObject({ ageMs: 100 });
  });

  it("does not matter for a response that is fenced out", async () => {
    const { session, calls, pending, timers, setNow, settle } =
      await receiving();
    timers.fire();
    const oldPoll = calls.at(-1);
    void session.stop();
    await settle(
      pending("stop")[0],
      snapshot({ phase: "stopped", sessionId: 1 }),
    );
    void session.start("dummy");
    await settle(pending("start")[1], running(2));
    const current = session.latestFrame();
    expect(current).toMatchObject({ sessionId: 2, ageMs: 5 });

    // Requested before the stop, and answered with the frame of its time.
    setNow(1200);
    await settle(oldPoll, running(1, { frameAgeMs: 0 }));
    expect(session.latestFrame()).toBe(current);
    // A current request that is answered for the earlier session.
    timers.fire();
    await settle(calls.at(-1), running(1, { frameAgeMs: 0 }));
    expect(session.latestFrame()).toBe(current);
  });
});

describe("native session with uncertain backend state", () => {
  it("does not assume that a start whose result was lost did nothing", async () => {
    const { session, pending, timers, settle } = await attachedIdle();
    void session.start("dummy");
    // The backend started session 1, but the response never arrives intact.
    await settle(
      pending("start")[0],
      new NativeRuntimeIpcError("invalidResponse"),
    );
    expect(session.getStatus()).toMatchObject({
      busy: null,
      uncertain: true,
      ipcError: "invalidResponse",
      receiving: false,
    });
    expect(controls(session)).toEqual({
      engaged: true,
      canStart: false,
      canStop: true,
    });
    // Reconciliation is scheduled, not abandoned.
    expect(timers.delays()).toEqual([NATIVE_POLL_INTERVAL_MS]);
    expect(session.latestFrame()).toBeNull();
  });

  it("keeps reconciling, bounded, while snapshots keep failing", async () => {
    const { session, pending, timers, settle } = await attachedIdle();
    void session.start("dummy");
    await settle(pending("start")[0], new Error("lost"));
    for (let attempt = 1; attempt <= 5; attempt++) {
      timers.fire();
      // Single-flight: one request at a time.
      expect(timers.delays()).toEqual([]);
      await settle(pending("snapshot").at(-1), new Error("still lost"));
      expect(session.getStatus().uncertain).toBe(true);
      expect(controls(session).canStop).toBe(true);
      expect(timers.delays()).toEqual([NATIVE_POLL_RETRY_MS]);
    }
    expect(pending("snapshot")).toHaveLength(1 + 5); // attach + retries
    expect(pending("start")).toHaveLength(1);
  });

  it("refuses another start while uncertain and keeps the source locked", async () => {
    const { session, pending, settle } = await attachedIdle();
    void session.start("dummy");
    await settle(pending("start")[0], new Error("lost"));
    await session.start("dummy");
    await session.start("dummy");
    expect(pending("start")).toHaveLength(1);
    // Source switching and simulation start are derived from engagement
    // (see runtimeSource.test.ts); both are blocked here.
    expect(isNativeEngaged(session.getStatus())).toBe(true);
  });

  it("offers Stop while uncertain and settles on its result", async () => {
    const { session, pending, timers, settle } = await attachedIdle();
    void session.start("dummy");
    await settle(pending("start")[0], new Error("lost"));
    const stopping = session.stop();
    expect(session.getStatus().busy).toBe("stop");
    // Polling pauses while the stop is pending.
    expect(timers.delays()).toEqual([]);
    await settle(
      pending("stop")[0],
      snapshot({ phase: "stopped", sessionId: 1 }),
    );
    await stopping;
    expect(session.getStatus()).toMatchObject({
      phase: "stopped",
      sessionId: 1,
      uncertain: false,
      ipcError: null,
    });
    expect(controls(session)).toEqual({
      engaged: false,
      canStart: true,
      canStop: false,
    });
    expect(timers.delays()).toEqual([]);
  });

  it("restores an accurate running state from a later snapshot", async () => {
    const { session, pending, timers, settle } = await attachedIdle();
    void session.start("dummy");
    await settle(pending("start")[0], new Error("lost"));
    timers.fire();
    await settle(pending("snapshot").at(-1), new Error("still lost"));
    timers.fire();
    await settle(pending("snapshot").at(-1), running(1));
    expect(session.getStatus()).toMatchObject({
      phase: "running",
      sessionId: 1,
      receiving: true,
      uncertain: false,
      ipcError: null,
    });
    expect(controls(session)).toEqual({
      engaged: true,
      canStart: false,
      canStop: true,
    });
    expect(session.latestFrame()?.sessionId).toBe(1);
    expect(timers.delays()).toEqual([NATIVE_POLL_INTERVAL_MS]);
  });

  it("restores normal controls from a later stopped snapshot", async () => {
    const { session, pending, timers, settle } = await attachedIdle();
    void session.start("dummy");
    await settle(pending("start")[0], new Error("lost"));
    timers.fire();
    // The request never reached the backend: nothing was started.
    await settle(pending("snapshot").at(-1), snapshot());
    expect(session.getStatus()).toMatchObject({
      phase: "idle",
      uncertain: false,
      ipcError: null,
    });
    expect(controls(session)).toEqual({
      engaged: false,
      canStart: true,
      canStop: false,
    });
    expect(timers.delays()).toEqual([]);
  });

  it("does not assume that a stop whose result was lost did nothing", async () => {
    const { session, pending, timers, settle } = await attachedIdle();
    void session.start("dummy");
    await settle(pending("start")[0], running(1));
    void session.stop();
    // The backend stopped session 1, but the response was lost.
    await settle(pending("stop")[0], new Error("lost"));
    expect(session.getStatus()).toMatchObject({
      uncertain: true,
      receiving: false,
    });
    expect(session.latestFrame()).toBeNull();
    expect(controls(session)).toEqual({
      engaged: true,
      canStart: false,
      canStop: true,
    });
    timers.fire();
    await settle(
      pending("snapshot").at(-1),
      snapshot({ phase: "stopped", sessionId: 1 }),
    );
    expect(session.getStatus()).toMatchObject({
      phase: "stopped",
      uncertain: false,
    });
    expect(controls(session).canStart).toBe(true);
    expect(timers.delays()).toEqual([]);
  });

  it("never lets an older snapshot settle a newer operation", async () => {
    const { session, calls, pending, timers, settle } = await attachedIdle();
    void session.start("dummy");
    await settle(pending("start")[0], running(1));
    timers.fire();
    const olderPoll = calls.at(-1);

    void session.stop();
    await settle(pending("stop")[0], new Error("lost"));
    // Requested before the stop: it still shows the running session and
    // must neither settle the uncertainty nor revive the session.
    await settle(olderPoll, running(1, { framesAccepted: 50 }));
    expect(session.getStatus().uncertain).toBe(true);
    expect(session.getCounters().framesAccepted).toBe(10);
    expect(session.latestFrame()).toBeNull();

    // A snapshot taken while the stop is still running in the backend is
    // shown but does not settle either.
    timers.fire();
    await settle(
      pending("snapshot").at(-1),
      snapshot({ phase: "stopping", sessionId: 1, operationPending: true }),
    );
    expect(session.getStatus()).toMatchObject({
      phase: "stopping",
      uncertain: true,
    });
    expect(controls(session).canStart).toBe(false);

    // A snapshot of an older session is fenced out entirely.
    timers.fire();
    await settle(pending("snapshot").at(-1), snapshot({ sessionId: null }));
    expect(session.getStatus()).toMatchObject({
      phase: "stopping",
      uncertain: true,
    });

    timers.fire();
    await settle(
      pending("snapshot").at(-1),
      snapshot({ phase: "stopped", sessionId: 1 }),
    );
    expect(session.getStatus()).toMatchObject({
      phase: "stopped",
      uncertain: false,
    });
  });

  it("attaches to an existing backend session without starting another", async () => {
    // A reloaded webview: the backend still runs session 3.
    const { session, pending, timers, settle } = setup();
    expect(session.getStatus().uncertain).toBe(true);
    expect(controls(session)).toEqual({
      engaged: true,
      canStart: false,
      canStop: true,
    });
    await session.start("dummy");
    expect(pending("start")).toHaveLength(0);

    session.attach();
    timers.fire();
    await settle(pending("snapshot")[0], new Error("not ready"));
    expect(session.getStatus()).toMatchObject({
      uncertain: true,
      ipcError: "ipcFailed",
    });
    expect(timers.delays()).toEqual([NATIVE_POLL_RETRY_MS]);
    timers.fire();
    await settle(pending("snapshot")[1], running(3));
    expect(session.getStatus()).toMatchObject({
      phase: "running",
      sessionId: 3,
      uncertain: false,
    });
    expect(controls(session)).toEqual({
      engaged: true,
      canStart: false,
      canStop: true,
    });
    void session.stop();
    await settle(
      pending("stop")[0],
      snapshot({ phase: "stopped", sessionId: 3 }),
    );
    expect(pending("start")).toHaveLength(0);
    expect(controls(session).canStart).toBe(true);
  });

  it("refuses to start once Studio is closing", async () => {
    const { session, calls, timers, settle } = setup();
    session.attach();
    timers.fire();
    await settle(
      calls[0],
      snapshot({ phase: "stopped", sessionId: 1, shuttingDown: true }),
    );
    expect(session.getStatus()).toMatchObject({
      shuttingDown: true,
      uncertain: false,
    });
    expect(controls(session).canStart).toBe(false);
    await session.start("dummy");
    expect(calls.filter((c) => c.command === "start")).toHaveLength(0);
  });
});

/** Controls plus what the Studio derives from them for the other source. */
const lockedOut = (session: ReturnType<typeof createNativeSession>) => {
  const status = session.getStatus();
  return {
    uncertain: status.uncertain,
    canStart: canStartNative(status, "dummy"),
    canStop: canStopNative(status),
    canChangeSource: canChangeSource(INITIAL_SIMULATION, status),
    canStartSimulation: canStartSimulation(INITIAL_SIMULATION, status),
    shownSource: effectiveRuntimeSource("simulation", status),
  };
};

const UNSETTLED = {
  uncertain: true,
  canStart: false,
  canStop: true,
  canChangeSource: false,
  canStartSimulation: false,
  shownSource: "nativeDummy",
} as const;

/**
 * As above after a session is reported stopped while something else is still
 * pending: what that may start is not known, so no route is claimed.
 */
const UNSETTLED_AFTER_STOP = {
  ...UNSETTLED,
  shownSource: "nativeUnknown",
} as const;

describe("native session with pending backend operations", () => {
  it("stays uncertain when Stop after a failed Start reports pending work", async () => {
    const { session, pending, timers, settle } = await attachedIdle();
    void session.start("dummy");
    await settle(pending("start")[0], new Error("lost"));
    void session.stop();
    // The lost start is still pending in the backend: idle is not settled.
    await settle(
      pending("stop")[0],
      snapshot({ phase: "idle", operationPending: true }),
    );
    expect(lockedOut(session)).toEqual(UNSETTLED);
    expect(session.getStatus().operationPending).toBe(true);
    // Reconciliation continues.
    expect(timers.delays()).toEqual([NATIVE_POLL_INTERVAL_MS]);

    // The lost start ran after the stop: the backend now runs session 1.
    timers.fire();
    await settle(pending("snapshot").at(-1), running(1));
    expect(session.getStatus()).toMatchObject({
      phase: "running",
      sessionId: 1,
      uncertain: false,
      operationPending: false,
    });
    expect(lockedOut(session)).toMatchObject({
      uncertain: false,
      canStart: false,
      canStop: true,
      canStartSimulation: false,
    });
  });

  it("does not settle on Start or Stop results that report other pending work", async () => {
    const { session, pending, timers, settle } = await attachedIdle();
    void session.start("dummy");
    await settle(
      pending("start")[0],
      snapshot({ phase: "starting", sessionId: 1, operationPending: true }),
    );
    expect(lockedOut(session)).toEqual(UNSETTLED);
    timers.fire();
    await settle(pending("snapshot").at(-1), running(1));
    expect(session.getStatus().uncertain).toBe(false);

    void session.stop();
    await settle(
      pending("stop")[0],
      snapshot({ phase: "stopped", sessionId: 1, operationPending: true }),
    );
    expect(session.getStatus().phase).toBe("stopped");
    expect(lockedOut(session)).toEqual(UNSETTLED_AFTER_STOP);
    expect(timers.delays()).toEqual([NATIVE_POLL_INTERVAL_MS]);
    timers.fire();
    await settle(
      pending("snapshot").at(-1),
      snapshot({ phase: "stopped", sessionId: 1 }),
    );
    expect(lockedOut(session)).toEqual({
      uncertain: false,
      canStart: true,
      canStop: false,
      canChangeSource: true,
      canStartSimulation: true,
      shownSource: "simulation",
    });
    expect(timers.delays()).toEqual([]);
  });

  it("becomes uncertain when a poll reports pending work after it was settled", async () => {
    const { session, pending, timers, settle } = await attachedIdle();
    void session.start("dummy");
    await settle(pending("start")[0], running(1));
    expect(session.getStatus().uncertain).toBe(false);
    timers.fire();
    await settle(
      pending("snapshot").at(-1),
      running(1, { operationPending: true }),
    );
    expect(lockedOut(session)).toEqual(UNSETTLED);
    timers.fire();
    await settle(pending("snapshot").at(-1), running(1));
    expect(session.getStatus()).toMatchObject({
      phase: "running",
      uncertain: false,
    });
  });

  it("keeps uncertainty through repeated failures after a pending result", async () => {
    const { session, pending, timers, settle } = await attachedIdle();
    void session.start("dummy");
    await settle(pending("start")[0], running(1));
    void session.stop();
    await settle(
      pending("stop")[0],
      snapshot({ phase: "stopped", sessionId: 1, operationPending: true }),
    );
    for (let attempt = 0; attempt < 4; attempt++) {
      timers.fire();
      expect(timers.delays()).toEqual([]); // single-flight
      await settle(pending("snapshot").at(-1), new Error("lost"));
      expect(lockedOut(session)).toEqual(UNSETTLED_AFTER_STOP);
      expect(timers.delays()).toEqual([NATIVE_POLL_RETRY_MS]);
    }
    // Stop stays reachable and is sent while uncertain.
    void session.stop();
    expect(pending("stop")).toHaveLength(2);
    await settle(
      pending("stop")[1],
      snapshot({ phase: "stopped", sessionId: 1 }),
    );
    expect(lockedOut(session).canStart).toBe(true);
    // Start was never sent again meanwhile.
    expect(pending("start")).toHaveLength(1);
  });

  it("never lets stale or fenced-out responses settle a pending operation", async () => {
    const { session, calls, pending, timers, settle } = await attachedIdle();
    void session.start("dummy");
    await settle(pending("start")[0], running(2));
    timers.fire();
    const olderPoll = calls.at(-1);
    void session.stop();
    await settle(
      pending("stop")[0],
      snapshot({ phase: "stopped", sessionId: 2, operationPending: true }),
    );
    // Requested before the stop: discarded although it reports nothing
    // pending.
    await settle(olderPoll, snapshot({ phase: "stopped", sessionId: 2 }));
    expect(lockedOut(session)).toEqual(UNSETTLED_AFTER_STOP);
    // An older session's settled snapshot is fenced out.
    timers.fire();
    await settle(
      pending("snapshot").at(-1),
      snapshot({ phase: "stopped", sessionId: 1 }),
    );
    expect(lockedOut(session)).toEqual(UNSETTLED_AFTER_STOP);
    expect(session.getStatus().sessionId).toBe(2);
    timers.fire();
    await settle(
      pending("snapshot").at(-1),
      snapshot({ phase: "stopped", sessionId: 2 }),
    );
    expect(lockedOut(session).uncertain).toBe(false);
  });
});

/** The camera route in the same harness. */
const camera = (patch: Partial<NativeRuntimeSnapshot>) =>
  snapshot({ route: "camera", ...patch });
const cameraRunning = (
  id: number,
  patch: Partial<NativeRuntimeSnapshot> = {},
) => running(id, { route: "camera", ...patch });

const shown = (session: ReturnType<typeof createNativeSession>) =>
  effectiveRuntimeSource("simulation", session.getStatus());

describe("native session routes", () => {
  it("requests the given route and shows it before the backend answers", async () => {
    const { session, pending, settle } = await attachedIdle();
    void session.start("camera", false, CAMERA);
    expect(pending("start").map((call) => call.route)).toEqual(["camera"]);
    expect(session.getStatus()).toMatchObject({
      busy: "start",
      requestedRoute: "camera",
      route: null,
    });
    expect(shown(session)).toBe("nativeCamera");
    await settle(
      pending("start")[0],
      camera({ phase: "starting", sessionId: 1 }),
    );
    expect(session.getStatus()).toMatchObject({
      phase: "starting",
      route: "camera",
      requestedRoute: null,
    });
    expect(shown(session)).toBe("nativeCamera");
  });

  it("keeps the camera route through reception, stop and unconfirmed cleanup", async () => {
    const { session, pending, timers, settle } = await attachedIdle();
    void session.start("camera", false, CAMERA);
    await settle(pending("start")[0], cameraRunning(1));
    expect(shown(session)).toBe("nativeCamera");
    void session.stop();
    expect(session.getStatus().busy).toBe("stop");
    expect(shown(session)).toBe("nativeCamera");
    await settle(
      pending("stop")[0],
      camera({
        phase: "error",
        sessionId: 1,
        error: "terminationUnconfirmed",
        cleanupPending: true,
      }),
    );
    expect(lockedOut(session)).toMatchObject({
      canStart: false,
      canStop: true,
      canChangeSource: false,
      shownSource: "nativeCamera",
    });
    timers.fire();
    await settle(
      pending("snapshot").at(-1),
      camera({ phase: "stopped", sessionId: 1 }),
    );
    expect(lockedOut(session)).toMatchObject({
      canStart: true,
      canChangeSource: true,
      shownSource: "simulation",
    });
  });

  it("finds a running camera session after a reload without starting one", async () => {
    const { session, pending, timers, settle } = setup();
    // Nothing is known yet: no route is claimed, least of all the dummy one.
    expect(engagedRoute(session.getStatus())).toBeNull();
    expect(lockedOut(session)).toEqual(UNSETTLED_AFTER_STOP);
    session.attach();
    timers.fire();
    await settle(pending("snapshot")[0], new Error("not ready"));
    expect(shown(session)).toBe("nativeUnknown");
    timers.fire();
    await settle(pending("snapshot")[1], cameraRunning(7));
    expect(session.getStatus()).toMatchObject({
      route: "camera",
      sessionId: 7,
      tracking: "tracking",
      uncertain: false,
    });
    expect(shown(session)).toBe("nativeCamera");
    await session.start("dummy");
    await session.start("camera", false, CAMERA);
    expect(pending("start")).toHaveLength(0);
  });

  it("stops an unidentified session after a reload", async () => {
    const { session, pending, settle } = setup();
    session.attach();
    void session.stop();
    expect(pending("stop")).toHaveLength(1);
    expect(shown(session)).toBe("nativeUnknown");
    await settle(
      pending("stop")[0],
      camera({ phase: "stopped", sessionId: 7 }),
    );
    expect(session.getStatus()).toMatchObject({
      phase: "stopped",
      route: "camera",
      uncertain: false,
    });
  });

  it("does not take a lost camera start for the earlier dummy session", async () => {
    const { session, pending, timers, settle } = await attachedIdle();
    void session.start("dummy");
    await settle(pending("start")[0], running(1));
    void session.stop();
    await settle(
      pending("stop")[0],
      snapshot({ phase: "stopped", sessionId: 1 }),
    );
    void session.start("camera", false, CAMERA);
    await settle(pending("start")[1], new Error("lost"));
    // The backend last reported the dummy route; a camera may be open now.
    expect(session.getStatus()).toMatchObject({
      route: "dummy",
      requestedRoute: "camera",
      uncertain: true,
    });
    expect(lockedOut(session)).toEqual({
      ...UNSETTLED,
      shownSource: "nativeCamera",
    });
    // A pending backend operation settles nothing, in either direction.
    timers.fire();
    await settle(
      pending("snapshot").at(-1),
      snapshot({ phase: "stopped", sessionId: 1, operationPending: true }),
    );
    expect(shown(session)).toBe("nativeCamera");
    // Nor does a stop whose result is lost.
    void session.stop();
    await settle(pending("stop")[1], new Error("lost"));
    expect(lockedOut(session)).toEqual({
      ...UNSETTLED,
      shownSource: "nativeCamera",
    });
    timers.fire();
    await settle(pending("snapshot").at(-1), cameraRunning(2));
    expect(session.getStatus()).toMatchObject({
      route: "camera",
      requestedRoute: null,
      uncertain: false,
    });
  });

  it("trusts the backend's route over the requested one", async () => {
    const { session, pending, timers, settle } = await attachedIdle();
    void session.start("dummy");
    await settle(pending("start")[0], new Error("lost"));
    // Another (earlier) request won in the backend.
    timers.fire();
    await settle(
      pending("snapshot").at(-1),
      cameraRunning(1, { operationPending: true }),
    );
    expect(session.getStatus().uncertain).toBe(true);
    expect(shown(session)).toBe("nativeCamera");
  });

  it("never lets an older response change the route of a newer session", async () => {
    const { session, calls, pending, timers, settle } = await attachedIdle();
    void session.start("dummy");
    await settle(pending("start")[0], running(1));
    timers.fire();
    const olderPoll = calls.at(-1);
    void session.stop();
    await settle(
      pending("stop")[0],
      snapshot({ phase: "stopped", sessionId: 1 }),
    );
    void session.start("camera", false, CAMERA);
    await settle(
      pending("start")[1],
      camera({ phase: "starting", sessionId: 2 }),
    );
    await settle(olderPoll, running(1));
    expect(session.getStatus()).toMatchObject({
      route: "camera",
      sessionId: 2,
      phase: "starting",
      receiving: false,
    });
    timers.fire();
    await settle(pending("snapshot").at(-1), running(1));
    expect(session.getStatus()).toMatchObject({
      route: "camera",
      sessionId: 2,
    });
    expect(session.latestFrame()).toBeNull();
  });

  it("reports a refused camera start and never starts anything else", async () => {
    const { session, calls, pending, timers, settle } = await attachedIdle();
    void session.start("camera", false, CAMERA);
    await settle(
      pending("start")[0],
      camera({ phase: "error", error: "pythonNotConfigured" }),
    );
    expect(session.getStatus()).toMatchObject({
      phase: "error",
      route: "camera",
      error: "pythonNotConfigured",
      sessionId: null,
      receiving: false,
    });
    expect(timers.delays()).toEqual([]);
    expect(calls.map((call) => call.command)).toEqual(["snapshot", "start"]);
    // Corrected configuration: an explicit new start is possible.
    expect(canStartNative(session.getStatus(), "camera")).toBe(true);
  });

  it("offers the camera route only where the backend supports it", async () => {
    const { session, pending, timers, settle } = setup();
    expect(session.getStatus().cameraSupported).toBeNull();
    session.attach();
    timers.fire();
    await settle(pending("snapshot")[0], snapshot({ cameraSupported: false }));
    expect(canStartNative(session.getStatus(), "camera")).toBe(false);
    expect(canStartNative(session.getStatus(), "dummy")).toBe(true);
    await session.start("camera", false, CAMERA);
    expect(pending("start")).toHaveLength(0);
  });

  it("separates frame reception from face tracking", async () => {
    const { session, pending, timers, settle } = await attachedIdle();
    void session.start("camera", false, CAMERA);
    await settle(pending("start")[0], cameraRunning(1));
    expect(session.getStatus()).toMatchObject({
      receiving: true,
      tracking: "tracking",
    });
    timers.fire();
    const lost: NativeMotionFrame = {
      ...FRAME,
      tracking: { status: "lost", confidence: 0 },
    };
    await settle(pending("snapshot").at(-1), cameraRunning(1, { frame: lost }));
    expect(session.getStatus()).toMatchObject({
      receiving: true,
      tracking: "lost",
    });
    // Recovery is visible without a restart.
    timers.fire();
    await settle(pending("snapshot").at(-1), cameraRunning(1));
    expect(session.getStatus().tracking).toBe("tracking");
    // Neither a stale frame nor a failed poll keeps the last status.
    timers.fire();
    await settle(
      pending("snapshot").at(-1),
      cameraRunning(1, { frame: null, frameAgeMs: 4000 }),
    );
    expect(session.getStatus()).toMatchObject({
      receiving: false,
      tracking: null,
    });
    timers.fire();
    await settle(pending("snapshot").at(-1), cameraRunning(1));
    timers.fire();
    await settle(pending("snapshot").at(-1), new Error("lost"));
    expect(session.getStatus()).toMatchObject({
      receiving: false,
      tracking: null,
    });
  });
});

describe("native session upper body", () => {
  const arm = (observationId: number, ageMs = 0) =>
    ({
      state: "partial",
      observationId,
      ageMs,
      parts: { leftUpperArm: { x: 0, y: -1, z: 0 } },
    }) as const;
  const FRAME_V2: NativeMotionFrame = { ...FRAME, schemaVersion: 2 };
  const withBody = (
    id: number,
    effectiveUpperBody: EffectiveUpperBody,
    patch: Partial<NativeRuntimeSnapshot> = {},
  ) =>
    running(id, {
      route: "cameraUpperBody",
      frame: FRAME_V2,
      effectiveUpperBody,
      ...patch,
    });
  const shown = (session: NativeSession, atMs: number) => {
    const body = session.latestUpperBody();
    return body && upperBodyAt(body, atMs);
  };

  /** A session 1 that has just been started and reports `arm(4)`. */
  async function started() {
    const env = await attachedIdle();
    void env.session.start("cameraUpperBody", false, CAMERA);
    await env.settle(
      env.pending("start")[0],
      withBody(1, { region: arm(4), remainingMs: 300 }),
    );
    expect(env.session.getStatus().upperBody).toBe("partial");
    return env;
  }

  it("has none in a v1 session", async () => {
    const { session, pending, settle } = await attachedIdle();
    void session.start("camera", false, CAMERA);
    await settle(pending("start")[0], running(1));
    expect(session.latestFrame()).not.toBeNull();
    expect(session.latestUpperBody()).toBeNull();
    expect(session.getStatus().upperBody).toBeNull();
  });

  it("is independent of the Face, and the Face of it", async () => {
    const { session, calls, timers, settle } = await started();
    timers.fire();
    await settle(
      calls.at(-1),
      withBody(
        1,
        { region: arm(5), remainingMs: 400 },
        {
          frame: {
            ...FRAME_V2,
            tracking: { status: "lost", confidence: 0 },
          },
        },
      ),
    );
    expect(session.getStatus()).toMatchObject({
      tracking: "lost",
      upperBody: "partial",
    });
    expect(shown(session, 1400)).toEqual(arm(5));
    timers.fire();
    await settle(
      calls.at(-1),
      withBody(1, { region: { state: "failed" }, remainingMs: null }),
    );
    expect(session.getStatus()).toMatchObject({
      tracking: "tracking",
      receiving: true,
      upperBody: "failed",
    });
    expect(shown(session, 1000)).toEqual({ state: "failed" });
  });

  it("counts the remaining time from the request, not the response", async () => {
    const { session, calls, timers, settle, setNow } = await started();
    setNow(2000);
    timers.fire();
    setNow(2250);
    await settle(
      calls.at(-1),
      withBody(1, { region: arm(5), remainingMs: 300 }),
    );
    expect(session.getStatus().upperBody).toBe("partial");
    expect(shown(session, 2300)).toEqual(arm(5));
    expect(shown(session, 2301)).toEqual({ state: "unobserved" });

    // A response slower than that brings nothing usable.
    timers.fire();
    setNow(2700);
    await settle(
      calls.at(-1),
      withBody(1, { region: arm(6), remainingMs: 400 }),
    );
    expect(session.getStatus().upperBody).toBe("unobserved");
    expect(shown(session, 2700)).toEqual({ state: "unobserved" });
  });

  it("expires while polling stalls and is not revived by a repeat", async () => {
    const { session, calls, timers, settle, setNow } = await started();
    timers.fire(); // This poll stays unanswered.
    expect(shown(session, 1300)).toEqual(arm(4));
    expect(shown(session, 1301)).toEqual({ state: "unobserved" });
    setNow(1310);
    await settle(
      calls.at(-1),
      withBody(1, { region: arm(4), remainingMs: 400 }),
    );
    expect(session.getStatus().upperBody).toBe("unobserved");
    expect(shown(session, 1310)).toEqual({ state: "unobserved" });
  });

  it("is dropped at once by an IPC failure", async () => {
    const { session, calls, timers, settle } = await started();
    timers.fire();
    await settle(calls.at(-1), new Error("ipc down"));
    expect(session.latestUpperBody()).toBeNull();
    expect(session.getStatus().upperBody).toBeNull();
  });

  it("does not survive a stop, nor a poll answered after it", async () => {
    const { session, calls, pending, timers, settle } = await started();
    timers.fire();
    const inFlight = calls.at(-1);
    void session.stop();
    expect(session.latestUpperBody()).toBeNull();
    expect(session.getStatus().upperBody).toBeNull();
    await settle(inFlight, withBody(1, { region: arm(9), remainingMs: 400 }));
    expect(session.latestUpperBody()).toBeNull();
    await settle(
      pending("stop")[0],
      snapshot({ phase: "stopped", sessionId: 1 }),
    );
    expect(session.latestUpperBody()).toBeNull();
  });

  it("belongs to one session: a newer one starts over", async () => {
    const { session, calls, pending, timers, settle } = await started();
    void session.stop();
    await settle(
      pending("stop")[0],
      snapshot({ phase: "stopped", sessionId: 1 }),
    );
    void session.start("cameraUpperBody", false, CAMERA);
    await settle(
      pending("start")[1],
      withBody(2, { region: arm(1), remainingMs: 400 }),
    );
    expect(session.latestUpperBody()).toMatchObject({ sessionId: 2 });
    expect(shown(session, 1400)).toEqual(arm(1));
    // A response of the retired session changes nothing.
    timers.fire();
    await settle(
      calls.at(-1),
      withBody(1, { region: { state: "failed" }, remainingMs: null }),
    );
    expect(session.getStatus().upperBody).toBe("partial");
    expect(session.latestUpperBody()).toMatchObject({ sessionId: 2 });
  });

  it("counts what the avatar reads, by session", async () => {
    const { session, calls, timers, settle, setNow } = await attachedIdle();
    session.latestUpperBody();
    expect(session.upperBodyReads()).toBeNull();
    void session.start("cameraUpperBody", false, CAMERA);
    await settle(
      calls.at(-1),
      withBody(1, { region: arm(4), remainingMs: 300 }),
    );
    // Received at 1000 with an age of 100 ms; valid until 1300.
    for (const atMs of [1010, 1250, 1350]) {
      setNow(atMs);
      session.latestUpperBody();
    }
    expect(session.upperBodyReads()).toMatchObject({
      frames: 3,
      states: { partial: 2, unobserved: 1 },
      usable: { leftUpperArm: 2, rightUpperArm: 0 },
      observations: 1,
      interruptions: 1,
      frameIntervalMs: { lastMs: 100, meanMs: 170, maxMs: 240 },
      observationAgeMs: { lastMs: 350, meanMs: 230, maxMs: 350 },
    });

    timers.fire();
    await settle(
      calls.at(-1),
      withBody(2, { region: arm(4), remainingMs: 400 }),
    );
    session.latestUpperBody();
    expect(session.upperBodyReads()).toMatchObject({
      frames: 1,
      observations: 1,
      interruptions: 0,
    });
  });

  it("is kept while the backend reports a pending operation", async () => {
    const { session, calls, timers, settle } = await started();
    timers.fire();
    await settle(
      calls.at(-1),
      withBody(
        1,
        { region: arm(5), remainingMs: 400 },
        { operationPending: true },
      ),
    );
    expect(session.getStatus()).toMatchObject({
      uncertain: true,
      upperBody: "partial",
    });
  });

  describe("expiry in the status", () => {
    /** Timers that run when the clock reaches them, and no earlier. */
    function clockedSession(startMs = 1000) {
      const { client, calls, pending } = controlledClient();
      type Timer = { callback: () => void; ms: number; at: number };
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
      const next = () => [...waiting].sort((a, b) => a.at - b.at)[0];
      return {
        session,
        calls,
        pending,
        advanceTo(untilMs: number) {
          let runs = 0;
          for (let due = next(); due && due.at <= untilMs; due = next()) {
            // Fail, rather than hang, on a timer that is set for right now.
            if (++runs > 1000) throw new Error("the clock does not advance");
            waiting.delete(due);
            nowMs = Math.max(nowMs, due.at);
            due.callback();
          }
          nowMs = untilMs;
        },
        /** Times at which the timers that are still set will run. */
        waiting: () =>
          [...waiting].map((timer) => timer.at).sort((a, b) => a - b),
        /** Runs the timer that is set for `at` before its time. */
        runEarly(at: number) {
          const timer = [...waiting].find((candidate) => candidate.at === at);
          expect(timer).toBeDefined();
          waiting.delete(timer!);
          timer!.callback();
        },
        /** Runs every expiry timer that is no longer set, as if it were. */
        runObsoleteExpiries() {
          const polls = [0, NATIVE_POLL_INTERVAL_MS, NATIVE_POLL_RETRY_MS];
          const old = everSet.filter(
            (timer) => !waiting.has(timer) && !polls.includes(timer.ms),
          );
          expect(old).not.toEqual([]);
          old.forEach((timer) => timer.callback());
        },
        async settle(call: Call | undefined, value: unknown) {
          expect(call).toBeDefined();
          if (value instanceof Error) call!.reject(value);
          else call!.resolve(value as NativeRuntimeSnapshot);
          await flush();
        },
      };
    }
    type Clocked = ReturnType<typeof clockedSession>;

    /** Session 1 at 1000 ms, reporting `arm(4)` as usable up to 1300 ms. */
    async function observing() {
      const env = clockedSession();
      const { session } = env;
      const detach = session.attach();
      env.advanceTo(1000);
      await env.settle(env.calls.at(-1), snapshot());
      void session.start("dummy");
      await env.settle(
        env.pending("start")[0],
        withBody(1, { region: arm(4), remainingMs: 300 }),
      );
      const states: (string | null)[] = [];
      session.subscribeStatus(() => states.push(session.getStatus().upperBody));
      return { ...env, detach, states };
    }

    const signals = (session: NativeSession) =>
      sourceSignals(
        "nativeDummy",
        INITIAL_SIMULATION,
        session.getStatus(),
        "face",
      );

    /** Status, signal and renderer agree on whether the body is usable. */
    function expectBody({ session }: Clocked, atMs: number, usable: boolean) {
      const state = usable ? "partial" : "unobserved";
      expect(session.getStatus().upperBody).toBe(state);
      expect(shown(session, atMs)?.state).toBe(state);
      expect(signals(session).arms).toBe(usable);
    }

    it("follows the deadline while a poll stays unanswered", async () => {
      const env = await observing();
      const { session, pending, advanceTo, states } = env;
      const polls = pending("snapshot").length;
      const before = session.getStatus();
      const face = session.latestFrame();

      advanceTo(1300); // The deadline itself is still usable.
      expect(pending("snapshot")).toHaveLength(polls + 1);
      expectBody(env, 1300, true);
      expect(states).toEqual([]);

      advanceTo(1301);
      expectBody(env, 1301, false);
      expect(states).toEqual(["unobserved"]);

      // Only the body changed, once, and polling is still single-flight.
      advanceTo(2795); // Up to here the face is fresh.
      expect(states).toEqual(["unobserved"]);
      expect(pending("snapshot")).toHaveLength(polls + 1);
      expect(session.getStatus()).toEqual({
        ...before,
        upperBody: "unobserved",
      });
      expect(session.latestFrame()).toBe(face);
      expect(signals(session)).toMatchObject({ head: true, expression: true });

      // Then the face expires as well, by its own rule.
      advanceTo(60_000);
      expectBody(env, 60_000, false);
      expect(signals(session)).toMatchObject({ head: false });
      expect(pending("snapshot")).toHaveLength(polls + 1);
      expect(env.waiting()).toEqual([]);
    });

    it("keeps to a fractional deadline and to a timer that is early", async () => {
      const env = clockedSession(1000.25);
      const { session, pending, advanceTo, settle } = env;
      session.attach();
      advanceTo(1000.25);
      await settle(env.calls.at(-1), snapshot());
      void session.start("dummy");
      advanceTo(1010.5);
      await settle(
        pending("start")[0],
        withBody(1, { region: arm(4), remainingMs: 300 }),
      );
      const expiry = env.waiting()[1];
      expect(expiry).toBeGreaterThan(1300.25);
      expect(expiry).toBeLessThanOrEqual(1301.25);
      advanceTo(1300.25);
      expectBody(env, 1300.25, true);
      // Whenever it runs, it goes by the clock and waits for the rest.
      env.runEarly(expiry);
      expectBody(env, 1300.25, true);
      expect(env.waiting()).toEqual([1301.25]);
      advanceTo(1301.25);
      expectBody(env, 1301.25, false);
    });

    it("is not postponed or undone by repeated snapshots", async () => {
      const env = await observing();
      const { calls, advanceTo, settle, states } = env;
      for (let atMs = 1033; atMs < 1500; atMs += NATIVE_POLL_INTERVAL_MS) {
        advanceTo(atMs);
        await settle(
          calls.at(-1),
          withBody(1, { region: arm(4), remainingMs: 400 }),
        );
        expectBody(env, atMs, atMs <= 1300);
      }
      expect(states).toEqual(["unobserved"]);
    });

    it("leaves a newer observation to its own deadline", async () => {
      const env = await observing();
      const { calls, advanceTo, settle, states } = env;
      advanceTo(1033);
      await settle(
        calls.at(-1),
        withBody(1, { region: arm(5), remainingMs: 400 }),
      );
      expect(env.waiting()).toEqual([1066, 1434]);
      advanceTo(1433); // Past the first deadline; the next poll hangs.
      env.runObsoleteExpiries();
      expectBody(env, 1433, true);
      expect(states).toEqual([]);
      expect(env.waiting()).toEqual([1434]);
      advanceTo(1434);
      expectBody(env, 1434, false);
      expect(states).toEqual(["unobserved"]);
    });

    it("leaves a newer session to its own deadline", async () => {
      const env = await observing();
      const { session, pending, advanceTo, settle } = env;
      void session.stop();
      await settle(
        pending("stop")[0],
        snapshot({ phase: "stopped", sessionId: 1 }),
      );
      advanceTo(1250);
      void session.start("dummy");
      // The same observation id as in the retired session.
      await settle(
        pending("start")[1],
        withBody(2, { region: arm(4), remainingMs: 400 }),
      );
      advanceTo(1650);
      env.runObsoleteExpiries();
      expect(session.getStatus().sessionId).toBe(2);
      expectBody(env, 1650, true);
      advanceTo(1651);
      expectBody(env, 1651, false);
    });

    it.each<[string, (env: Awaited<ReturnType<typeof observing>>) => unknown]>([
      ["a stop begins", ({ session }) => void session.stop()],
      [
        "a stop has ended",
        async ({ session, pending, settle }) => {
          void session.stop();
          await settle(
            pending("stop")[0],
            snapshot({ phase: "stopped", sessionId: 1 }),
          );
        },
      ],
      [
        "a restart begins",
        async ({ session, pending, settle }) => {
          void session.stop();
          await settle(
            pending("stop")[0],
            snapshot({ phase: "stopped", sessionId: 1 }),
          );
          void session.start("dummy");
        },
      ],
      [
        "a poll fails",
        async ({ advanceTo, calls, settle }) => {
          advanceTo(1033);
          await settle(calls.at(-1), new Error("ipc down"));
        },
      ],
      [
        "the session ends by itself",
        async ({ advanceTo, calls, settle }) => {
          advanceTo(1033);
          await settle(
            calls.at(-1),
            snapshot({ phase: "error", sessionId: 1, error: "unexpectedExit" }),
          );
        },
      ],
    ])("is called off when %s", async (_, end) => {
      const env = await observing();
      await end(env);
      expect(env.session.getStatus().upperBody).toBeNull();
      expect(env.waiting()).not.toContain(1301);
      const ended = env.session.getStatus();
      env.states.length = 0;
      env.advanceTo(1301);
      env.runObsoleteExpiries();
      expect(env.session.getStatus()).toBe(ended);
      expect(env.states).toEqual([]);
    });

    it("is called off by detach and caught up with by attach", async () => {
      const env = await observing();
      const { session, calls, advanceTo, settle, states } = env;
      advanceTo(1033); // This poll is still unanswered at the detach.
      env.detach();
      expect(env.waiting()).toEqual([]);
      // Attached again in time: the deadline is as before.
      const detach = session.attach();
      expect(env.waiting()).toEqual([1301]);
      detach();
      expect(env.waiting()).toEqual([]);
      // A response that arrives while detached sets no timer either.
      await settle(
        calls.at(-1),
        withBody(1, { region: arm(5), remainingMs: 400 }),
      );
      expect(env.waiting()).toEqual([]);
      advanceTo(1434);
      env.runObsoleteExpiries();
      expect(states).toEqual([]);
      // Attached again too late: no snapshot is needed to notice.
      session.attach();
      expectBody(env, 1434, false);
      expect(states).toEqual(["unobserved"]);
      // The resync poll, and the expiry of the face.
      expect(env.waiting()).toEqual([1434, 2829]);
    });

    it("sets no timer for a state without an observation", async () => {
      const env = await observing();
      env.advanceTo(1033);
      await env.settle(
        env.calls.at(-1),
        withBody(1, { region: { state: "failed" }, remainingMs: null }),
      );
      // The next poll, and the expiry of the face.
      expect(env.waiting()).toEqual([1066, 2829]);
      env.advanceTo(5000);
      expect(env.session.getStatus().upperBody).toBe("failed");
    });

    it("changes nothing in a v1 session", async () => {
      const env = clockedSession();
      const { session, calls, pending, advanceTo, settle } = env;
      session.attach();
      advanceTo(1000);
      await settle(calls.at(-1), snapshot());
      void session.start("camera", false, CAMERA);
      await settle(pending("start")[0], running(1, { route: "camera" }));
      const status = session.getStatus();
      expect(status).toMatchObject({ receiving: true, upperBody: null });
      // The next poll, and the expiry of the face.
      expect(env.waiting()).toEqual([1033, 2796]);
      advanceTo(2795);
      expect(session.getStatus()).toBe(status);
      advanceTo(5000);
      expect(session.getStatus().upperBody).toBeNull();
      expect(env.waiting()).toEqual([]);
    });
  });
});

describe("requested capture of a camera session", () => {
  const CAPTURE = { index: 2, width: 1280, height: 720, fps: 30 };

  it("sends the values of this start, and none for the dummy camera", async () => {
    for (const route of ["camera", "cameraUpperBody"] as const) {
      const { session, pending } = await attachedIdle();
      void session.start(route, false, CAPTURE);
      expect(pending("start")[0]).toMatchObject({ route, camera: CAPTURE });
    }
    const { session, pending } = await attachedIdle();
    void session.start("dummy", false, CAPTURE);
    expect(pending("start")[0]).not.toHaveProperty("camera");
  });

  it("asks for nothing without them", async () => {
    const { session, pending } = await attachedIdle();
    const start = session.start as (route: NativeRoute) => Promise<void>;
    await start("camera");
    await start("cameraUpperBody");
    expect(pending("start")).toEqual([]);
    expect(session.getStatus().busy).toBeNull();
  });

  it("shows what the backend reports, whatever was asked for here", async () => {
    const { session, calls, pending, timers, settle } = await attachedIdle();
    void session.start("camera", false, CAPTURE);
    // Not known until the backend says that the session exists.
    expect(session.getStatus().requestedCapture).toBeNull();
    const admitted = { ...CAPTURE, index: 3 };
    await settle(
      pending("start")[0],
      cameraRunning(1, { requestedCapture: admitted }),
    );
    const shownCapture = session.getStatus().requestedCapture;
    expect(shownCapture).toEqual(admitted);

    // The same values in the next snapshots do not change the status.
    const status = session.getStatus();
    timers.fire();
    await settle(
      calls.at(-1),
      cameraRunning(1, { requestedCapture: { ...admitted } }),
    );
    expect(session.getStatus()).toBe(status);

    // It belongs to its session: kept until the end is confirmed.
    void session.stop();
    await settle(
      pending("stop")[0],
      camera({
        phase: "error",
        sessionId: 1,
        requestedCapture: { ...admitted },
        error: "terminationUnconfirmed",
        cleanupPending: true,
      }),
    );
    expect(session.getStatus().requestedCapture).toBe(shownCapture);
    void session.stop();
    await settle(pending("stop")[1], snapshot({ phase: "stopped" }));
  });

  it("is not shown for another source", async () => {
    const { session, pending, settle } = await attachedIdle();
    void session.start("camera", false, CAPTURE);
    await settle(
      pending("start")[0],
      camera({
        phase: "error",
        sessionId: 1,
        requestedCapture: CAPTURE,
        error: "unexpectedExit",
      }),
    );
    const status = session.getStatus();
    expect(nativeStatusForSource("nativeCamera", status)).toMatchObject({
      requestedCapture: CAPTURE,
    });
    expect(nativeStatusForSource("nativeDummy", status)).toMatchObject({
      requestedCapture: null,
    });
  });
});

describe("OBS output of a session", () => {
  const listening = (
    generation: number,
    patch: Partial<ObsOutputSnapshot> = {},
  ) => ({
    obsOutput: {
      ...OBS_OFF,
      phase: "listening",
      generation,
      ...patch,
    } as const,
  });
  const shown = (session: NativeSession) => obsOutputState(session.getStatus());

  it("asks for it only when the start says so", async () => {
    const { session, pending, settle } = await attachedIdle();
    void session.start("dummy");
    expect(pending("start")[0]).toMatchObject({ obsOutput: false });
    await settle(pending("start")[0], new Error("lost"));
    void session.stop();
    await settle(pending("stop")[0], snapshot());
    void session.start("camera", true, CAMERA);
    expect(pending("start")[1]).toMatchObject({
      route: "camera",
      obsOutput: true,
    });
  });

  it("reports what the backend does, not what was asked for", async () => {
    const { session, calls, pending, timers, settle } = await attachedIdle();
    expect(shown(session)).toBe("disabled");
    void session.start("dummy", true);
    expect(shown(session)).toBe("confirming");
    await settle(
      pending("start")[0],
      snapshot({ phase: "starting", sessionId: 1, ...listening(1) }),
    );
    expect(shown(session)).toBe("listening");

    timers.fire();
    await settle(
      calls.at(-1),
      running(1, listening(1, { clients: 2, framesPublished: 9 })),
    );
    expect(session.getStatus()).toMatchObject({ obsClients: 2 });
    expect(session.getCounters().obsFramesPublished).toBe(9);

    // It ends on its own: the session goes on, and nothing is restarted.
    timers.fire();
    await settle(
      calls.at(-1),
      running(1, { obsOutput: { ...OBS_OFF, phase: "failed", generation: 1 } }),
    );
    expect(shown(session)).toBe("failed");
    expect(session.getStatus()).toMatchObject({
      phase: "running",
      receiving: true,
      obsClients: 0,
    });
    expect(session.getCounters().obsFramesPublished).toBe(0);
    expect(pending("start")).toHaveLength(1);

    // A second session that was started without it has none.
    void session.stop();
    await settle(
      pending("stop")[0],
      snapshot({ phase: "stopped", sessionId: 1 }),
    );
    void session.start("dummy");
    await settle(pending("start")[1], running(2));
    expect(shown(session)).toBe("disabled");
  });

  it("never brings back the output of an earlier session or poll", async () => {
    const { session, calls, pending, timers, settle } = await attachedIdle();
    void session.start("dummy", true);
    await settle(pending("start")[0], running(1, listening(1)));
    timers.fire();
    const inFlight = calls.at(-1);
    void session.stop();
    await settle(
      pending("stop")[0],
      snapshot({ phase: "stopped", sessionId: 1 }),
    );
    // Requested before the stop.
    await settle(inFlight, running(1, listening(1, { clients: 1 })));
    expect(shown(session)).toBe("disabled");

    void session.start("dummy");
    await settle(pending("start")[1], running(2));
    timers.fire();
    // Of the session before.
    await settle(calls.at(-1), running(1, listening(1, { clients: 1 })));
    expect(shown(session)).toBe("disabled");
    expect(session.getStatus()).toMatchObject({ sessionId: 2, obsClients: 0 });
  });

  it("is unknown after a lost start until the backend settles it", async () => {
    const { session, pending, timers, settle } = await attachedIdle();
    void session.start("dummy", true);
    await settle(pending("start")[0], new Error("lost"));
    expect(shown(session)).toBe("confirming");
    expect(canStopNative(session.getStatus())).toBe(true);
    // The start is still running in the backend and opens the output.
    timers.fire();
    await settle(
      pending("snapshot").at(-1),
      snapshot({
        phase: "starting",
        sessionId: 1,
        operationPending: true,
        obsOutput: { ...OBS_OFF, phase: "starting" },
      }),
    );
    expect(shown(session)).toBe("starting");
    timers.fire();
    await settle(
      pending("snapshot").at(-1),
      snapshot({
        phase: "starting",
        sessionId: 1,
        operationPending: true,
        ...listening(1),
      }),
    );
    // Open, but the outcome of the start is not known yet.
    expect(shown(session)).toBe("confirming");
    timers.fire();
    await settle(pending("snapshot").at(-1), running(1, listening(1)));
    expect(shown(session)).toBe("listening");
  });

  it("is unknown after a lost stop or poll, never shown as open", async () => {
    const { session, pending, timers, settle } = await attachedIdle();
    void session.start("dummy", true);
    await settle(pending("start")[0], running(1, listening(1)));
    timers.fire();
    await settle(pending("snapshot").at(-1), new Error("lost poll"));
    expect(shown(session)).toBe("confirming");
    timers.fire();
    await settle(pending("snapshot").at(-1), running(1, listening(1)));
    expect(shown(session)).toBe("listening");

    void session.stop();
    expect(shown(session)).toBe("confirming");
    await settle(pending("stop")[0], new Error("lost"));
    expect(shown(session)).toBe("confirming");
    expect(canStopNative(session.getStatus())).toBe(true);
    timers.fire();
    await settle(
      pending("snapshot").at(-1),
      snapshot({ phase: "stopped", sessionId: 1 }),
    );
    expect(shown(session)).toBe("disabled");
  });

  it("is taken from the backend after the webview was reloaded", async () => {
    const { session, calls, timers, settle } = setup();
    expect(shown(session)).toBe("confirming");
    session.attach();
    timers.fire();
    await settle(
      calls.at(-1),
      running(7, { route: "camera", ...listening(4, { clients: 1 }) }),
    );
    expect(shown(session)).toBe("listening");
    expect(session.getStatus()).toMatchObject({ sessionId: 7, obsClients: 1 });
  });

  it("keeps asking until the cleanup after an exit is settled", async () => {
    const { session, calls, pending, timers, settle } = await attachedIdle();
    void session.start("dummy", true);
    await settle(pending("start")[0], running(1, listening(1)));
    const ended = {
      phase: "error",
      sessionId: 1,
      error: "unexpectedExit",
    } as const;
    timers.fire();
    await settle(
      calls.at(-1),
      snapshot({
        ...ended,
        operationPending: true,
        obsOutput: { ...OBS_OFF, phase: "stopping", generation: 1 },
      }),
    );
    expect(shown(session)).toBe("stopping");
    expect(canStartNative(session.getStatus(), "dummy")).toBe(false);
    timers.fire();
    await settle(
      calls.at(-1),
      snapshot({
        ...ended,
        cleanupPending: true,
        obsOutput: { ...OBS_OFF, phase: "cleanupUnresolved", generation: 1 },
      }),
    );
    expect(shown(session)).toBe("cleanupUnresolved");
    // Blocks every start, with or without the output; Stop stays reachable.
    expect(canStartNative(session.getStatus(), "dummy")).toBe(false);
    expect(canStopNative(session.getStatus())).toBe(true);
    void session.start("dummy", false);
    expect(pending("start")).toHaveLength(1);
  });
});
