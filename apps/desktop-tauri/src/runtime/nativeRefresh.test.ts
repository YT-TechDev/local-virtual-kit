import { describe, expect, it } from "vitest";
import {
  cameraSnapshot,
  clockedSession,
  clockedSessionWith,
  idleSnapshot,
  ipcDown,
  type ClockedSession,
} from "./clockedSession.testkit";
import {
  NativeRuntimeIpcError,
  createNativeRuntimeClient,
} from "./nativeRuntime";
import {
  NATIVE_POLL_INTERVAL_MS,
  NATIVE_POLL_RETRY_MS,
  canRefreshNative,
  createNativeSession,
  nativeReportBasis,
} from "./nativeSession";

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Asks for a refresh and collects its outcome. */
function refresh({ session }: ClockedSession) {
  const seen: string[] = [];
  void session.refresh().then((outcome) => seen.push(outcome));
  return seen;
}

/** Nothing but snapshots were ever requested. */
function expectReadOnly(env: ClockedSession) {
  expect(env.sent("start")).toBe(0);
  expect(env.sent("stop")).toBe(0);
}

describe("refreshing the status", () => {
  it("asks an idle backend once and starts nothing", async () => {
    const env = await clockedSessionWith(idleSnapshot());
    expect(env.timers()).toBe(0);
    const outcome = refresh(env);
    expect(env.open("snapshot")).toHaveLength(1);
    // Not a success before the answer, however long that takes.
    env.advance(60_000);
    await settle();
    expect(outcome).toEqual([]);
    await env.answer(
      "snapshot",
      idleSnapshot({ phase: "stopped", route: "dummy", sessionId: 3 }),
    );
    expect(outcome).toEqual(["applied"]);
    expect(env.session.getStatus()).toMatchObject({
      phase: "stopped",
      sessionId: 3,
    });
    // One request, and no polling afterwards.
    env.advance(60_000);
    expect(env.sent("snapshot")).toBe(2);
    expect(env.timers()).toBe(0);
    expectReadOnly(env);
  });

  it("takes the place of a poll and leaves the cadence as it is", async () => {
    const env = await clockedSessionWith(cameraSnapshot());
    env.advance(10); // The next poll is due in 23 ms.
    const outcome = refresh(env);
    expect(env.open("snapshot")).toHaveLength(1);
    env.advance(NATIVE_POLL_INTERVAL_MS);
    expect(env.open("snapshot")).toHaveLength(1);
    await env.answer("snapshot", cameraSnapshot({ framesAccepted: 9 }));
    expect(outcome).toEqual(["applied"]);
    expect(env.session.getCounters().framesAccepted).toBe(9);

    const sent = env.sent("snapshot");
    env.advance(NATIVE_POLL_INTERVAL_MS - 1);
    expect(env.sent("snapshot")).toBe(sent);
    env.advance(1);
    expect(env.sent("snapshot")).toBe(sent + 1);
    expectReadOnly(env);
  });

  it("joins a request that is on its way, however often it is asked", async () => {
    const env = await clockedSessionWith(cameraSnapshot());
    env.advance(NATIVE_POLL_INTERVAL_MS);
    expect(env.open("snapshot")).toHaveLength(1);
    const outcomes = [1, 2, 3, 4].map(() => refresh(env));
    expect(env.open("snapshot")).toHaveLength(1);
    await env.answer("snapshot", cameraSnapshot());
    expect(outcomes).toEqual(Array(4).fill(["applied"]));
    // Nothing was queued behind it.
    expect(env.open("snapshot")).toHaveLength(0);
    env.advance(NATIVE_POLL_INTERVAL_MS);
    expect(env.open("snapshot")).toHaveLength(1);

    const idle = await clockedSessionWith(idleSnapshot());
    const both = [refresh(idle), refresh(idle)];
    expect(idle.open("snapshot")).toHaveLength(1);
    await idle.answer("snapshot", idleSnapshot());
    expect(both).toEqual([["applied"], ["applied"]]);
    expect(idle.sent("snapshot")).toBe(2);
  });

  it("is not sent during a start, a stop or a cleanup", async () => {
    const env = await clockedSessionWith(idleSnapshot());
    void env.session.start("dummy");
    expect(canRefreshNative(env.session.getStatus())).toBe(false);
    expect(await env.session.refresh()).toBe("busy");
    await env.answer("start", cameraSnapshot({ sessionId: 1 }));
    void env.session.stop();
    expect(await env.session.refresh()).toBe("busy");
    await env.answer(
      "stop",
      cameraSnapshot({ phase: "stopping", operationPending: true }),
    );
    expect(env.session.getStatus().busy).toBeNull();
    expect(await env.session.refresh()).toBe("busy");
    expect(env.sent("snapshot")).toBe(1);
    // The polls that settle this go on.
    env.advance(NATIVE_POLL_INTERVAL_MS);
    expect(env.sent("snapshot")).toBe(2);
  });

  it("changes nothing if a start or stop came in between", async () => {
    const env = await clockedSessionWith(idleSnapshot());
    const outcome = refresh(env);
    void env.session.start("dummy");
    const started = cameraSnapshot({ sessionId: 1, framesAccepted: 2 });
    await env.answer("start", started);
    const status = env.session.getStatus();
    // The backend's answer from before the start.
    await env.answer("snapshot", idleSnapshot());
    expect(outcome).toEqual(["superseded"]);
    expect(env.session.getStatus()).toBe(status);
    expect(env.session.getCounters().framesAccepted).toBe(2);
    // Polling of the new session was only waiting for that answer.
    env.advance(NATIVE_POLL_INTERVAL_MS);
    expect(env.open("snapshot")).toHaveLength(1);

    const failing = refresh(env);
    void env.session.stop();
    await env.answer("stop", cameraSnapshot({ phase: "stopped", frame: null }));
    await env.answer("snapshot", ipcDown());
    expect(failing).toEqual(["superseded"]);
    expect(env.session.getStatus()).toMatchObject({
      phase: "stopped",
      ipcError: null,
    });
  });

  it("is no success for an answer of an earlier session", async () => {
    const env = await clockedSessionWith(cameraSnapshot({ sessionId: 5 }));
    const status = env.session.getStatus();
    const outcome = refresh(env);
    await env.answer("snapshot", cameraSnapshot({ sessionId: 4 }));
    expect(outcome).toEqual(["superseded"]);
    expect(env.session.getStatus()).toBe(status);
  });

  it.each(["ipcFailed", "invalidResponse"] as const)(
    "reports %s and concludes nothing else",
    async (code) => {
      const env = await clockedSessionWith(idleSnapshot());
      const outcome = refresh(env);
      await env.answer("snapshot", new NativeRuntimeIpcError(code));
      expect(outcome).toEqual([code]);
      const status = env.session.getStatus();
      expect(status).toMatchObject({
        phase: "idle",
        ipcError: code,
        error: null,
        uncertain: false,
      });
      expect(nativeReportBasis(status)).toBe("lastReported");
      // Still one shot. The next one can succeed.
      env.advance(60_000);
      expect(env.sent("snapshot")).toBe(2);
      const next = refresh(env);
      await env.answer("snapshot", idleSnapshot());
      expect(next).toEqual(["applied"]);
      expect(nativeReportBasis(env.session.getStatus())).toBe("current");

      const live = await clockedSessionWith(cameraSnapshot());
      const failed = refresh(live);
      await live.answer("snapshot", new NativeRuntimeIpcError(code));
      expect(failed).toEqual([code]);
      expect(live.session.getStatus().phase).toBe("running");
      // Polling goes on, at the slower rate as after any failure.
      live.advance(NATIVE_POLL_RETRY_MS - 1);
      expect(live.open("snapshot")).toHaveLength(0);
      live.advance(1);
      expect(live.open("snapshot")).toHaveLength(1);
      expectReadOnly(live);
    },
  );

  it("takes a malformed answer of the backend for a failure", async () => {
    const commands: string[] = [];
    const session = createNativeSession(
      createNativeRuntimeClient(async (command) => {
        commands.push(command);
        return { ...idleSnapshot(), phase: "/home/someone/secret" };
      }),
    );
    expect(await session.refresh()).toBe("invalidResponse");
    expect(session.getStatus()).toMatchObject({
      phase: "idle",
      ipcError: "invalidResponse",
      uncertain: true,
    });
    expect(commands).toEqual(["native_runtime_snapshot"]);
  });

  it("settles a state that is not known yet", async () => {
    const env = clockedSession();
    expect(nativeReportBasis(env.session.getStatus())).toBe("unknown");
    const outcome = refresh(env);
    await env.answer("snapshot", idleSnapshot());
    expect(outcome).toEqual(["applied"]);
    expect(nativeReportBasis(env.session.getStatus())).toBe("current");
  });

  it("does not pretend to work outside the desktop app", async () => {
    const session = createNativeSession(null);
    session.attach();
    const before = session.getStatus();
    expect(canRefreshNative(before)).toBe(false);
    expect(await session.refresh()).toBe("unavailable");
    expect(session.getStatus()).toBe(before);
  });
});
