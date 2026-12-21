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
    expect(session.getStatus().phase).toBe("idle");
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
      phase: "idle",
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
