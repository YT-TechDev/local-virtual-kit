import { describe, expect, it } from "vitest";
import {
  NativeRuntimeIpcError,
  type NativeMotionFrame,
  type NativeRuntimeClient,
  type NativeRuntimeSnapshot,
} from "./nativeRuntime";
import {
  NATIVE_POLL_INTERVAL_MS,
  NATIVE_POLL_RETRY_MS,
  canStartNative,
  canStopNative,
  createNativeSession,
  isNativeEngaged,
} from "./nativeSession";
import {
  canChangeSource,
  canStartSimulation,
  effectiveRuntimeSource,
} from "./runtimeSource";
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

function snapshot(
  patch: Partial<NativeRuntimeSnapshot> = {},
): NativeRuntimeSnapshot {
  return {
    phase: "idle",
    sessionId: null,
    containment: "windowsJobObject",
    frame: null,
    frameAgeMs: null,
    framesAccepted: 0,
    framesRejected: 0,
    noFrameWarning: false,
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
  resolve: (value: NativeRuntimeSnapshot) => void;
  reject: (error: unknown) => void;
};

/** A client whose calls settle only when the test says so. */
function controlledClient() {
  const calls: Call[] = [];
  const call = (command: Call["command"]) =>
    new Promise<NativeRuntimeSnapshot>((resolve, reject) => {
      calls.push({ command, resolve, reject });
    });
  const client: NativeRuntimeClient = {
    start: () => call("start"),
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
    delays: () => [...timers.values()].map((t) => t.ms),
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
    await session.start();
    await session.stop();
    expect(session.getStatus()).toMatchObject({
      available: false,
      phase: "idle",
      busy: null,
      uncertain: false,
    });
    expect(canStartNative(session.getStatus())).toBe(false);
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
    expect(canStartNative(session.getStatus())).toBe(true);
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

    const started = session.start();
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

    const restarted = session.start();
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
    void session.start();
    void session.start();
    void session.stop();
    expect(pending("start")).toHaveLength(1);
    expect(pending("stop")).toHaveLength(0);
    await settle(pending("start")[0], running(1));

    // A running session cannot be started again.
    void session.start();
    expect(pending("start")).toHaveLength(1);
    void session.stop();
    void session.stop();
    expect(pending("stop")).toHaveLength(1);
  });

  it("polls single-flight at a bounded interval", async () => {
    const { session, calls, pending, timers, settle } = await attachedIdle();
    void session.start();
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
    void session.start();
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
    void session.start();
    await settle(pending("start")[0], running(5));
    timers.fire();
    await settle(calls.at(-1), running(4, { framesAccepted: 1 }));
    expect(session.getStatus().sessionId).toBe(5);
    expect(session.latestFrame()?.sessionId).toBe(5);
    expect(session.getCounters().framesAccepted).toBe(10);
  });

  it("reports IPC failures, retries slower, and recovers", async () => {
    const { session, calls, pending, timers, settle } = await attachedIdle();
    void session.start();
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
    void session.start();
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
    void session.start();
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
    expect(canStartNative(status)).toBe(false);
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
    canStart: canStartNative(status),
    canStop: canStopNative(status),
  };
};

describe("native session with uncertain backend state", () => {
  it("does not assume that a start whose result was lost did nothing", async () => {
    const { session, pending, timers, settle } = await attachedIdle();
    void session.start();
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
    void session.start();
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
    void session.start();
    await settle(pending("start")[0], new Error("lost"));
    await session.start();
    await session.start();
    expect(pending("start")).toHaveLength(1);
    // Source switching and simulation start are derived from engagement
    // (see runtimeSource.test.ts); both are blocked here.
    expect(isNativeEngaged(session.getStatus())).toBe(true);
  });

  it("offers Stop while uncertain and settles on its result", async () => {
    const { session, pending, timers, settle } = await attachedIdle();
    void session.start();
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
    void session.start();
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
    void session.start();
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
    void session.start();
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
    void session.start();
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
    await session.start();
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
    await session.start();
    expect(calls.filter((c) => c.command === "start")).toHaveLength(0);
  });
});

/** Controls plus what the Studio derives from them for the other source. */
const lockedOut = (session: ReturnType<typeof createNativeSession>) => {
  const status = session.getStatus();
  return {
    uncertain: status.uncertain,
    canStart: canStartNative(status),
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

describe("native session with pending backend operations", () => {
  it("stays uncertain when Stop after a failed Start reports pending work", async () => {
    const { session, pending, timers, settle } = await attachedIdle();
    void session.start();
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
    void session.start();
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
    expect(lockedOut(session)).toEqual(UNSETTLED);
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
    void session.start();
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
    void session.start();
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
      expect(lockedOut(session)).toEqual(UNSETTLED);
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
    void session.start();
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
    expect(lockedOut(session)).toEqual(UNSETTLED);
    // An older session's settled snapshot is fenced out.
    timers.fire();
    await settle(
      pending("snapshot").at(-1),
      snapshot({ phase: "stopped", sessionId: 1 }),
    );
    expect(lockedOut(session)).toEqual(UNSETTLED);
    expect(session.getStatus().sessionId).toBe(2);
    timers.fire();
    await settle(
      pending("snapshot").at(-1),
      snapshot({ phase: "stopped", sessionId: 2 }),
    );
    expect(lockedOut(session).uncertain).toBe(false);
  });
});
