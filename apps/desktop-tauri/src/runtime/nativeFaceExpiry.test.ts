import { describe, expect, it } from "vitest";
import { nativePoseAt } from "../avatar/nativePose";
import { INITIAL_SIMULATION } from "../simulation/simulation";
import {
  FACE_FRAME,
  LOST_FRAME,
  cameraSnapshot,
  clockedSessionWith,
  idleSnapshot,
  ipcDown,
  upperBodySnapshot,
  type ClockedSession,
} from "./clockedSession.testkit";
import { NATIVE_FRAME_STALE_MS, type NativeRoute } from "./nativeRuntime";
import { isNativeEngaged, nativeReportBasis } from "./nativeSession";
import { obsOutputState } from "./obsOutput";
import { routeSource, sourceSignals } from "./runtimeSource";

/** What the indicators show, together with what the avatar does. */
function expectFace(
  env: ClockedSession,
  shown: "tracked" | "untracked" | "none",
  route: NativeRoute = "camera",
) {
  const status = env.session.getStatus();
  expect(status.receiving).toBe(shown !== "none");
  expect(status.tracking).toBe(
    { tracked: "tracking", untracked: "lost", none: null }[shown],
  );
  const signals = sourceSignals(
    routeSource(route),
    INITIAL_SIMULATION,
    status,
    "face",
  );
  expect(signals.head).toBe(shown === "tracked");
  expect(signals.expression).toBe(shown === "tracked");
  expect(nativePoseAt(env.session.latestFrame(), env.now()) !== null).toBe(
    shown === "tracked",
  );
}

const STALE = NATIVE_FRAME_STALE_MS;

describe("expiry of the face status", () => {
  it("follows a frame of a prompt answer without another snapshot", async () => {
    const env = await clockedSessionWith(cameraSnapshot());
    expectFace(env, "tracked");
    const before = env.session.getStatus();
    const changes: boolean[] = [];
    env.session.subscribeStatus(() =>
      changes.push(env.session.getStatus().receiving),
    );

    // The next poll is sent and never answered.
    env.advanceTo(1000 + STALE);
    expect(env.open("snapshot")).toHaveLength(1);
    expectFace(env, "tracked");
    expect(changes).toEqual([]);

    env.advanceTo(1000 + STALE + 1);
    expectFace(env, "none");
    expect(changes[0]).toBe(false);

    // Nothing else is concluded, and nothing else is asked.
    env.advanceTo(60_000);
    expect(changes).not.toContain(true);
    expect(env.session.getStatus()).toMatchObject({
      phase: before.phase,
      route: before.route,
      sessionId: before.sessionId,
      obsPhase: before.obsPhase,
      cleanupPending: false,
      error: null,
      ipcError: null,
      uncertain: false,
    });
    expect(isNativeEngaged(env.session.getStatus())).toBe(true);
    expect(env.open("snapshot")).toHaveLength(1);
    expect(env.sent("stop")).toBe(0);
    expect(env.timers()).toBe(0);
  });

  it.each([
    [STALE - 1, true],
    [STALE, true],
    [STALE + 1, false],
  ])("counts a frame as %i ms old at the receipt", async (ageMs, fresh) => {
    const env = await clockedSessionWith(cameraSnapshot({ frame: null }));
    env.advance(33);
    // Part of the age is reported, the rest is the duration of the request.
    await env.poll(cameraSnapshot({ frameAgeMs: 700 }), ageMs - 700);
    expect(env.session.latestFrame()).toMatchObject({ ageMs });
    expectFace(env, fresh ? "tracked" : "none");
  });

  it.each([
    [STALE - 1, true],
    [STALE, true],
    [STALE + 1, false],
  ])("counts a frame as %i ms old while waiting", async (ageMs, fresh) => {
    const env = await clockedSessionWith(cameraSnapshot({ frameAgeMs: 300 }));
    env.advance(ageMs - 300);
    expectFace(env, fresh ? "tracked" : "none");
  });

  it("never activates for a frame that is stale on arrival", async () => {
    const env = await clockedSessionWith(idleSnapshot());
    const receiving: boolean[] = [];
    env.session.subscribeStatus(() =>
      receiving.push(env.session.getStatus().receiving),
    );
    void env.session.start("dummy");
    env.advance(2000);
    await env.answer(
      "start",
      cameraSnapshot({ route: "dummy", requestedCapture: null }),
    );
    expect(env.session.latestFrame()).not.toBeNull();
    expectFace(env, "none", "dummy");
    expect(receiving).not.toContain(true);
    expect(env.session.getStatus()).toMatchObject({
      phase: "running",
      busy: null,
    });
  });

  it("does not extend a frame that the backend repeats", async () => {
    const env = await clockedSessionWith(cameraSnapshot({ frameAgeMs: 1700 }));
    env.advance(33);
    await env.answer("snapshot", cameraSnapshot({ frameAgeMs: 1733 }));
    env.advance(67);
    expectFace(env, "tracked");
    env.advance(1);
    expectFace(env, "none");
  });

  it("ends when a fresh frame arrives, without another start", async () => {
    const env = await clockedSessionWith(cameraSnapshot());
    env.advance(STALE + 100);
    expectFace(env, "none");
    // The answer that was missing: too old by now. Then a prompt one.
    await env.answer("snapshot", cameraSnapshot({ frameAgeMs: 0 }));
    expectFace(env, "none");
    env.advance(33);
    await env.answer("snapshot", cameraSnapshot({ frameAgeMs: 10 }));
    expectFace(env, "tracked");
    expect(env.sent("start")).toBe(0);
    expect(env.session.getStatus().sessionId).toBe(1);
  });

  it("tells fresh frames without a face from no fresh frames", async () => {
    const env = await clockedSessionWith(cameraSnapshot({ frame: LOST_FRAME }));
    expectFace(env, "untracked");
    env.advance(STALE);
    expectFace(env, "untracked");
    env.advance(1);
    expectFace(env, "none");
  });

  it("keeps to a fractional clock and to a timer that is early", async () => {
    const env = await clockedSessionWith(cameraSnapshot(), 1000.25);
    env.advance(STALE);
    expectFace(env, "tracked");
    env.runObsoleteTimers();
    expectFace(env, "tracked");
    env.advance(1);
    expectFace(env, "none");
  });

  it("leaves a newer frame to its own age", async () => {
    const env = await clockedSessionWith(cameraSnapshot());
    env.advance(1000);
    await env.answer("snapshot", cameraSnapshot());
    // Requested at 1033 and answered at 2000, so stale after 2833.
    env.advanceTo(2833);
    expect(env.runObsoleteTimers()).toBeGreaterThan(0);
    expectFace(env, "tracked");
    env.advanceTo(2834);
    expectFace(env, "none");
  });

  it("ignores obsolete timers and answers of an earlier session", async () => {
    const env = await clockedSessionWith(cameraSnapshot());
    env.advance(33);
    const stopped = env.session.stop();
    await env.answer("stop", cameraSnapshot({ phase: "stopped", frame: null }));
    await stopped;
    expectFace(env, "none");
    env.advanceTo(2000);
    void env.session.start("dummy");
    const dummy = { route: "dummy", requestedCapture: null } as const;
    await env.answer("start", cameraSnapshot({ ...dummy, sessionId: 2 }));
    expectFace(env, "tracked", "dummy");

    // The poll from before the stop, answered with a frame of its session.
    await env.answer("snapshot", cameraSnapshot());
    expect(env.session.getStatus().sessionId).toBe(2);
    env.advanceTo(2801); // The frame of session 1 would be stale by now.
    env.runObsoleteTimers();
    expectFace(env, "tracked", "dummy");
    // A current request that is answered for the earlier session.
    await env.answer("snapshot", cameraSnapshot());
    expectFace(env, "tracked", "dummy");
    env.advanceTo(2000 + STALE + 1);
    expectFace(env, "none", "dummy");
  });

  it("goes on while a stop is unanswered, as the avatar does", async () => {
    const env = await clockedSessionWith(cameraSnapshot());
    void env.session.stop();
    env.advance(STALE);
    expectFace(env, "tracked");
    env.advance(1);
    expectFace(env, "none");
    expect(env.session.getStatus()).toMatchObject({
      busy: "stop",
      phase: "running",
    });
  });

  it("is over at once after an IPC failure, and recovers", async () => {
    const env = await clockedSessionWith(cameraSnapshot());
    await env.poll(ipcDown());
    expectFace(env, "none");
    expect(env.session.getStatus().ipcError).toBe("ipcFailed");
    const failed = env.session.getStatus();
    env.runObsoleteTimers();
    expect(env.session.getStatus()).toBe(failed);
    await env.poll(cameraSnapshot());
    expectFace(env, "tracked");
    expect(env.session.getStatus().ipcError).toBeNull();
  });

  it("is called off by detach and caught up with by attach", async () => {
    const env = await clockedSessionWith(cameraSnapshot());
    env.advance(33);
    env.detach();
    expect(env.timers()).toBe(0);
    env.advance(STALE);
    env.runObsoleteTimers();
    env.session.attach();
    // No snapshot is needed to notice.
    expectFace(env, "none");
    expect(env.sent("snapshot")).toBe(2);

    const again = await clockedSessionWith(cameraSnapshot());
    again.detach();
    again.advance(1000);
    again.session.attach();
    expectFace(again, "tracked");
    again.advanceTo(1000 + STALE + 1);
    expectFace(again, "none");
  });
});

describe("an answer that is overdue", () => {
  const output = {
    phase: "listening",
    generation: 1,
    clients: 2,
    framesPublished: 7,
    acceptFailing: false,
  } as const;
  const basis = (env: ClockedSession) =>
    nativeReportBasis(env.session.getStatus());
  const obs = (env: ClockedSession) => obsOutputState(env.session.getStatus());

  it("leaves the last report as it was, but not as the current state", async () => {
    // Without any frame, so that nothing else could tell.
    const env = await clockedSessionWith(
      cameraSnapshot({ phase: "starting", frame: null, obsOutput: output }),
    );
    env.advance(STALE);
    expect(basis(env)).toBe("current");
    expect(obs(env)).toBe("listening");
    env.advance(1);
    expect(basis(env)).toBe("lastReported");
    expect(obs(env)).toBe("confirming");
    // Neither stopped nor failed, and still waiting for the same answer.
    env.advanceTo(60_000);
    expect(env.session.getStatus()).toMatchObject({
      phase: "starting",
      obsPhase: "listening",
      obsClients: 2,
      error: null,
      ipcError: null,
      uncertain: false,
      cleanupPending: false,
    });
    expect(env.sent("snapshot")).toBe(2);

    await env.answer("snapshot", cameraSnapshot({ obsOutput: output }));
    // This answer itself took too long to be the current state.
    expect(basis(env)).toBe("lastReported");
    await env.poll(cameraSnapshot({ obsOutput: output }));
    expect(basis(env)).toBe("current");
    expect(obs(env)).toBe("listening");
  });

  it("does not exist without a live session, which nobody asks about", async () => {
    for (const patch of [
      {},
      { phase: "stopped", route: "dummy", sessionId: 1 },
      { phase: "error", route: "dummy", sessionId: 1, error: "spawnFailed" },
    ] as const) {
      const env = await clockedSessionWith(idleSnapshot(patch));
      env.advanceTo(60_000);
      expect(basis(env)).toBe("current");
      expect(env.sent("snapshot")).toBe(1);
      expect(env.timers()).toBe(0);
    }
  });

  it("is told apart from a failed request and from an unknown state", async () => {
    const failed = await clockedSessionWith(cameraSnapshot());
    await failed.poll(ipcDown());
    expect(basis(failed)).toBe("lastReported");
    expect(failed.session.getStatus().answerOverdue).toBe(false);

    const stopping = await clockedSessionWith(cameraSnapshot());
    void stopping.session.stop();
    expect(basis(stopping)).toBe("unknown");
    stopping.advanceTo(60_000);
    expect(basis(stopping)).toBe("unknown");
    expect(stopping.session.getStatus().answerOverdue).toBe(false);
    await stopping.answer("stop", ipcDown());
    expect(basis(stopping)).toBe("unknown");
  });
});

describe("expiry of the face and the upper body", () => {
  const upperBody = "cameraUpperBody";

  it("is independent: the face outlives the upper body", async () => {
    const env = await clockedSessionWith(upperBodySnapshot(4, 300));
    env.advance(301);
    expect(env.session.getStatus().upperBody).toBe("unobserved");
    expectFace(env, "tracked", upperBody);
    env.advanceTo(1000 + STALE + 1);
    expectFace(env, "none", upperBody);
    expect(env.session.getStatus().upperBody).toBe("unobserved");
  });

  it("is independent: the upper body outlives the face", async () => {
    const env = await clockedSessionWith(
      upperBodySnapshot(4, 300, { frameAgeMs: STALE - 100 }),
    );
    env.advance(101);
    expectFace(env, "none", upperBody);
    const status = env.session.getStatus();
    expect(status.upperBody).toBe("partial");
    expect(
      sourceSignals(
        "nativeCameraUpperBody",
        INITIAL_SIMULATION,
        status,
        "face",
      ),
    ).toEqual({ head: false, expression: false, arms: true });
    env.advanceTo(1300);
    expect(env.session.getStatus().upperBody).toBe("partial");
    env.advanceTo(1301);
    expect(env.session.getStatus().upperBody).toBe("unobserved");
  });

  it("does not touch the frames themselves", async () => {
    const env = await clockedSessionWith(cameraSnapshot());
    const sample = env.session.latestFrame();
    env.advance(STALE + 1);
    expect(env.session.latestFrame()).toBe(sample);
    expect(sample?.frame).toEqual(FACE_FRAME);
  });
});
