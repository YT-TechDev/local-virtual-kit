import { describe, expect, it } from "vitest";
import {
  NATIVE_FRAME_STALE_MS,
  createNativeRuntimeClient,
} from "../runtime/nativeRuntime";
import {
  NATIVE_POLL_INTERVAL_MS,
  NATIVE_POLL_RETRY_MS,
  createNativeSession,
} from "../runtime/nativeSession";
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
  poseDiagnostics: null,
  poseRecovery: null,
  helperSessionDiagnostics: null,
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
  type Timer = { readonly callback: () => void; readonly ms: number };
  const timers: Timer[] = [];
  const isPoll = ({ ms }: Timer) =>
    [0, NATIVE_POLL_INTERVAL_MS, NATIVE_POLL_RETRY_MS].includes(ms);
  const run = (which: (timer: Timer) => boolean) => {
    const due = timers.filter(which);
    timers.splice(0, timers.length, ...timers.filter((each) => !which(each)));
    due.forEach((timer) => timer.callback());
  };
  const session = createNativeSession(
    createNativeRuntimeClient(() => answer!()),
    {
      now: () => nowMs,
      setTimer: (callback, ms) => {
        const timer = { callback, ms };
        timers.push(timer);
        return timer;
      },
      clearTimer: (timer) => {
        const index = timers.indexOf(timer as Timer);
        if (index >= 0) timers.splice(index, 1);
      },
    },
  );
  session.attach();
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  /** Answers what `request` asks the backend, `delayMs` later. */
  const answered = async (
    request: () => void,
    patch: Answer,
    delayMs: number,
  ) => {
    let respond: ((value: unknown) => void) | null = null;
    answer = () => new Promise((resolve) => (respond = resolve));
    request();
    nowMs += delayMs;
    expect(respond).not.toBeNull();
    respond!({ ...RUNNING, ...patch });
    await settle();
  };
  const env = {
    session,
    take: () => takeNeutral(session.getStatus(), session.latestFrame(), nowMs),
    /** What the panel says without an attempt. */
    block: () => neutralCaptureBlock(session.getStatus()),
    pose: () => nativePoseAt(session.latestFrame(), nowMs),
    /** Time passes, and the status follows; no poll is sent. */
    advance(ms: number) {
      nowMs += ms;
      run((timer) => !isPoll(timer));
    },
    /** Time passes, but no timer has run yet. */
    advanceUnnoticed: (ms: number) => void (nowMs += ms),
    poll: (patch: Answer, delayMs = 0) =>
      answered(() => run(isPoll), patch, delayMs),
    start: (patch: Answer, delayMs = 0) =>
      answered(
        () => void session.start("camera", false, DEFAULT_SETTINGS.camera),
        patch,
        delayMs,
      ),
    /** Polls whose answer does not arrive, or fails. */
    async pollWith(respond: () => Promise<unknown>) {
      answer = respond;
      run(isPoll);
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

const IDLE = {
  ...DUMMY,
  phase: "idle",
  sessionId: null,
  frame: null,
  frameAgeMs: null,
};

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
    const idle = await studio(IDLE);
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
    // Until the timer of the status has run, a face still seems to be tracked.
    env.advanceUnnoticed(1);
    expect(env.block()).toBeNull();
    expect(env.pose()).toBeNull();
    expect(env.take()).toEqual(refused("noFrame"));
    env.advance(0);
    expect(env.block()).toBe("noFrame");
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

/**
 * The backend states the age of a frame when it builds the answer. How long
 * that takes to arrive is not known, only how long the request took in all.
 */
describe("a frame in a delayed answer", () => {
  type Env = Awaited<ReturnType<typeof studio>>;
  /** Rendering and the neutral position always agree on a frame. */
  const expectUsable = (env: Env, center: object = POSITION) => {
    expect(env.block()).toBeNull();
    expect(env.pose()).not.toBeNull();
    expect(env.take()).toEqual({ ok: true, center });
  };
  const expectStale = (env: Env) => {
    // Not the lack of a frame decides, but its age, and the panel says so.
    expect(env.session.latestFrame()).not.toBeNull();
    expect(env.block()).toBe("noFrame");
    expect(env.pose()).toBeNull();
    expect(env.take()).toEqual(refused("noFrame"));
  };

  it("is neither shown nor taken if it may be stale on arrival", async () => {
    const env = await studio({});
    expectUsable(env);
    await env.poll({ frameAgeMs: 100 }, 2000);
    expectStale(env);
  });

  it.each([
    [NATIVE_FRAME_STALE_MS - 1, true],
    [NATIVE_FRAME_STALE_MS, true],
    [NATIVE_FRAME_STALE_MS + 1, false],
  ])("counts as %i ms old on arrival", async (ageMs, usable) => {
    const env = await studio({});
    await env.poll({ frameAgeMs: 100 }, ageMs - 100);
    if (usable) expectUsable(env);
    else expectStale(env);
  });

  it("has the time after its arrival added once", async () => {
    const env = await studio({});
    await env.poll({ frameAgeMs: 100 }, 500);
    env.advance(NATIVE_FRAME_STALE_MS - 600);
    // Reading changes nothing.
    expectUsable(env);
    expectUsable(env);
    env.advance(1);
    expectStale(env);
  });

  it("is not made usable by more such answers", async () => {
    const env = await studio({});
    for (let i = 0; i < 3; i++) {
      await env.poll({ frameAgeMs: 100 }, 2000);
      expectStale(env);
    }
    // Nor by a prompt one with its real age.
    await env.poll({ frameAgeMs: 2100 });
    expectStale(env);
  });

  it("gives way to a fresh frame of the same session", async () => {
    const env = await studio({});
    await env.poll({ frameAgeMs: 100 }, 2000);
    expectStale(env);
    const position = { x: -0.1, y: 0.2, z: 0.3 };
    const next = frame({ face: { ...frame().face, position } });
    await env.poll({ frame: next, frameAgeMs: 20 }, 30);
    expect(env.session.latestFrame()).toMatchObject({ sessionId: 1 });
    expectUsable(env, position);
  });

  it("is treated the same in the answer to a start", async () => {
    const slow = await studio(IDLE);
    await slow.start({ frameAgeMs: 100 }, 2000);
    expect(slow.session.getStatus()).toMatchObject({
      busy: null,
      phase: "running",
      sessionId: 1,
    });
    expectStale(slow);
    await slow.poll({ frameAgeMs: 20 });
    expectUsable(slow);

    const env = await studio(IDLE);
    await env.start({ frameAgeMs: 100 }, 500);
    env.advance(NATIVE_FRAME_STALE_MS - 600);
    expectUsable(env);
    env.advance(1);
    expectStale(env);
  });
});
