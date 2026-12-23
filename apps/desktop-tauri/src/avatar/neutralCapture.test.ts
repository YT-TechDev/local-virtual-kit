import { describe, expect, it } from "vitest";
import {
  NATIVE_FRAME_STALE_MS,
  createNativeRuntimeClient,
} from "../runtime/nativeRuntime";
import { createNativeSession } from "../runtime/nativeSession";
import { DEFAULT_CALIBRATION, DEFAULT_SETTINGS } from "../settings/types";
import { nativePoseAt } from "./nativePose";
import { neutralCaptureBlock, takeNeutral } from "./neutralCapture";

// The real client and session; only the backend's answers and time are fake.

const POSITION = { x: 0.31, y: -0.22, z: 0.07 };
const frame = (patch: object = {}) => ({
  schemaVersion: 1,
  timestampMs: 100,
  source: "native",
  tracking: { status: "tracking", confidence: 0.9 },
  face: { position: POSITION, rotation: { pitch: 0.1, yaw: 0.2, roll: 0 } },
  eyes: { leftOpen: 1, rightOpen: 1, gaze: { x: 0, y: 0 } },
  mouth: { open: 0, smile: 0 },
  ...patch,
});
const LOST = frame({ tracking: { status: "lost", confidence: 0 } });

const RUNNING = {
  phase: "running",
  route: "camera",
  requestedCapture: DEFAULT_SETTINGS.camera as object | null,
  cameraSupported: true,
  upperBodyEnabled: true,
  sessionId: 1 as number | null,
  containment: "windowsJobObject",
  frame: frame() as object | null,
  frameAgeMs: 10 as number | null,
  effectiveUpperBody: null as object | null,
  framesAccepted: 5,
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
  error: null as string | null,
  exitCode: null,
  shuttingDown: false,
  operationPending: false,
};
type Answer = Partial<typeof RUNNING>;
const DUMMY = { route: "dummy", requestedCapture: null };

/** A session that has received `first` (null: no answer yet). */
async function studio(first: Answer | null) {
  let nowMs = 1000;
  let answer: (() => Promise<unknown>) | null = null;
  const timers: (() => void)[] = [];
  const session = createNativeSession(
    createNativeRuntimeClient(() => answer!()),
    {
      now: () => nowMs,
      setTimer: (callback) => timers.push(callback),
      clearTimer: () => timers.splice(0),
    },
  );
  session.attach();
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const env = {
    session,
    take: () => takeNeutral(session.getStatus(), session.latestFrame(), nowMs),
    /** What the panel says without an attempt. */
    block: () => neutralCaptureBlock(session.getStatus()),
    pose: () => nativePoseAt(session.latestFrame(), nowMs),
    advance: (ms: number) => void (nowMs += ms),
    async poll(patch: Answer) {
      answer = async () => ({ ...RUNNING, ...patch });
      timers.splice(0).forEach((timer) => timer());
      await settle();
    },
    /** Polls whose answer does not arrive, or fails. */
    async pollWith(respond: () => Promise<unknown>) {
      answer = respond;
      timers.splice(0).forEach((timer) => timer());
      await settle();
    },
    /** Starts or stops without an answer. */
    request(action: () => Promise<void>) {
      answer = () => new Promise(() => {});
      void action();
    },
  };
  if (first) await env.poll(first);
  return env;
}

const refused = (block: string) => ({ ok: false, block });

describe("taking the neutral position", () => {
  it.each(["camera", "cameraUpperBody"])(
    "takes the tracked face of a running %s session",
    async (route) => {
      const region = { state: "unobserved" };
      const v2 = {
        frame: frame({ schemaVersion: 2, upperBody: region }),
        effectiveUpperBody: { region, remainingMs: null },
      };
      const { take, block } = await studio({
        route,
        ...(route === "cameraUpperBody" ? v2 : {}),
      });
      expect(block()).toBeNull();
      expect(take()).toEqual({ ok: true, center: POSITION });
    },
  );

  it("keeps the center within its range", async () => {
    const far = { position: { x: 1.5, y: -3, z: 0.5 } };
    const { take } = await studio({
      frame: frame({ face: { ...frame().face, ...far } }),
    });
    expect(take()).toEqual({ ok: true, center: { x: 1, y: -1, z: 0.5 } });
  });

  it("refuses the dummy camera, although it sends tracked frames", async () => {
    const { take, block, session } = await studio(DUMMY);
    expect(session.getStatus()).toMatchObject({
      receiving: true,
      tracking: "tracking",
    });
    expect(block()).toBe("noCameraSession");
    expect(take()).toEqual(refused("noCameraSession"));
  });

  it("refuses without a session, and outside the desktop app", async () => {
    const idle = await studio({
      ...DUMMY,
      phase: "idle",
      sessionId: null,
      frame: null,
      frameAgeMs: null,
    });
    expect(idle.take()).toEqual(refused("noCameraSession"));
    const browser = createNativeSession(null);
    expect(takeNeutral(browser.getStatus(), null, 0)).toEqual(
      refused("unavailable"),
    );
  });

  it("refuses a lost face and a missing frame", async () => {
    const env = await studio({ frame: LOST });
    expect(env.take()).toEqual(refused("noFace"));
    await env.poll({ frame: null, frameAgeMs: null });
    expect(env.take()).toEqual(refused("noFrame"));
    await env.poll({ phase: "starting", frame: null, frameAgeMs: null });
    expect(env.take()).toEqual(refused("noFrame"));
    await env.poll({});
    expect(env.take()).toMatchObject({ ok: true });
  });

  it("uses the age that rendering uses", async () => {
    const env = await studio({ frameAgeMs: 100 });
    env.advance(NATIVE_FRAME_STALE_MS - 100);
    expect(env.pose()).not.toBeNull();
    expect(env.take()).toMatchObject({ ok: true });
    // No answer meanwhile: the status still says that a face is tracked.
    env.advance(1);
    expect(env.block()).toBeNull();
    expect(env.pose()).toBeNull();
    expect(env.take()).toEqual(refused("noFrame"));
  });

  it("does not count a repeated frame as a new one", async () => {
    const env = await studio({ frameAgeMs: 1700 });
    env.advance(60);
    // The backend serves the same frame again, with its real age.
    await env.poll({ frameAgeMs: 1760 });
    env.advance(40);
    expect(env.take()).toMatchObject({ ok: true });
    env.advance(1);
    expect(env.take()).toEqual(refused("noFrame"));
  });

  it("refuses while the state of the backend is not known", async () => {
    const attaching = await studio(null);
    expect(attaching.take()).toEqual(refused("unknown"));

    const pending = await studio({ operationPending: true });
    expect(pending.take()).toEqual(refused("unknown"));

    const failing = await studio({});
    await failing.pollWith(() => Promise.reject(new Error("ipc down")));
    expect(failing.take()).toEqual(refused("unknown"));

    const stopping = await studio({});
    stopping.request(() => stopping.session.stop());
    // The last frame is still there, and fresh.
    expect(stopping.session.latestFrame()).not.toBeNull();
    expect(stopping.take()).toEqual(refused("unknown"));
  });

  it("refuses a session that has ended or is ending", async () => {
    for (const patch of [
      { phase: "stopping" },
      { phase: "stopped" },
      { phase: "error", error: "unexpectedExit" },
      { phase: "error", error: "terminationUnconfirmed", cleanupPending: true },
    ]) {
      const { take, session } = await studio(patch);
      expect(session.latestFrame()).not.toBeNull();
      expect(take(), JSON.stringify(patch)).toEqual(refused("noCameraSession"));
    }
  });

  it("refuses a frame of another session", async () => {
    const { session } = await studio({});
    const old = session.latestFrame();
    const next = await studio({ sessionId: 2 });
    const status = next.session.getStatus();
    expect(takeNeutral(status, old, 1000)).toEqual(refused("noFrame"));
    expect(takeNeutral(status, next.session.latestFrame(), 1000)).toMatchObject(
      { ok: true },
    );
  });

  it("changes neither the frame nor the calibration it is given for", async () => {
    const { take, session } = await studio({});
    const before = structuredClone(session.latestFrame());
    const taken = take();
    expect(session.latestFrame()).toEqual(before);
    expect(Object.keys(taken)).toEqual(["ok", "center"]);
    expect(DEFAULT_CALIBRATION.center).toEqual({ x: 0, y: 0, z: 0 });
  });
});
