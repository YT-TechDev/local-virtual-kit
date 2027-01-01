import { describe, expect, it } from "vitest";
import {
  POSE_RECOVERIES,
  cameraSnapshot,
  clockedSessionWith,
  helperRecord,
  ipcDown,
  poseRecovery,
  poseReport,
  upperBodySnapshot,
} from "./clockedSession.testkit";
import {
  POSE_FAILURE_REASONS,
  POSE_RECOVERY_STATES,
  parseNativeRuntimeSnapshot,
  poseRecoveryFailureRole,
  type PoseRecovery,
} from "./nativeRuntime";

const RECOVERED = poseRecovery("recovered");

/** As on the wire, where a v2 frame still carries its own `upperBody`. */
const parsed = (recovery: unknown, patch: object = {}) => {
  const snapshot = upperBodySnapshot(1, 300);
  const upperBody = snapshot.effectiveUpperBody!.region;
  return parseNativeRuntimeSnapshot({
    ...snapshot,
    frame: { ...snapshot.frame, upperBody },
    poseRecovery: recovery,
    ...patch,
  });
};

describe("the Pose recovery of a snapshot", () => {
  it("is accepted in every state as the backend sends it", () => {
    for (const recovery of POSE_RECOVERIES) {
      expect(parsed(recovery)?.poseRecovery).toEqual(recovery);
    }
    expect(new Set(POSE_RECOVERIES.map(({ state }) => state))).toEqual(
      new Set(POSE_RECOVERY_STATES),
    );
    expect(parsed(null)).toMatchObject({ poseRecovery: null });
    const ended = poseRecovery("unrecoverable, later failure");
    for (const failure of POSE_FAILURE_REASONS) {
      expect(parsed({ ...ended, failure })?.poseRecovery).toEqual({
        ...ended,
        failure,
      });
    }
    // Nothing else of the value is taken.
    const extended = { ...RECOVERED, stderr: "/home/someone" };
    expect(parsed(extended)?.poseRecovery).toEqual(RECOVERED);
  });

  it("is refused with its snapshot when anything is unexpected", () => {
    for (const recovery of [
      undefined,
      "recovered",
      [],
      {},
      { ...RECOVERED, state: "Recovered" },
      { ...RECOVERED, state: null },
      { ...RECOVERED, attempt: -1 },
      { ...RECOVERED, attempt: "2" },
      { ...RECOVERED, attempt: 4 },
      { ...RECOVERED, limit: null },
      { ...RECOVERED, failure: "shutdownTimeout" },
      { ...RECOVERED, failure: undefined },
      // A failure is named exactly when a timeout was counted.
      { ...RECOVERED, failure: null },
      { ...poseRecovery("initial"), failure: "resultTimeout" },
      { ...RECOVERED, timeouts: 0.5 },
      { ...RECOVERED, timeouts: Infinity },
      // Each of them needs one of those before it.
      { ...RECOVERED, launched: 5 },
      { ...RECOVERED, recovered: 5 },
      { ...RECOVERED, resets: 4 },
      { ...RECOVERED, resets: undefined },
    ]) {
      expect(parsed(recovery), JSON.stringify(recovery)).toBeNull();
    }
  });

  it("belongs to a session of the upper-body route only", () => {
    const poseRecovery = RECOVERED;
    for (const snapshot of [
      cameraSnapshot({ poseRecovery }),
      cameraSnapshot({ route: "dummy", requestedCapture: null, poseRecovery }),
    ]) {
      expect(parseNativeRuntimeSnapshot(snapshot)).toBeNull();
    }
    expect(
      parsed(RECOVERED, {
        phase: "error",
        sessionId: null,
        requestedCapture: null,
        frame: null,
        frameAgeMs: null,
        effectiveUpperBody: null,
      }),
    ).toBeNull();
  });

  it("tells the timeout that started it from a later failure", () => {
    const roles = POSE_RECOVERIES.map((recovery) => [
      recovery.state,
      poseRecoveryFailureRole(recovery),
    ]);
    expect(roles).toEqual([
      ["idle", null],
      ["backoff", "trigger"],
      ["starting", "trigger"],
      ["recovered", "trigger"],
      ["idle", "trigger"],
      ["exhausted", "afterLastAttempt"],
      ["unrecoverable", "laterFailure"],
      // The record does not say which timeout this is.
      ["unrecoverable", "notReported"],
    ]);
  });
});

describe("the Pose recovery of a session", () => {
  const snapshot = (recovery: PoseRecovery | null, sessionId = 1) =>
    upperBodySnapshot(1, 300, { poseRecovery: recovery, sessionId });

  it("changes the status when it changes, and nothing else of it", async () => {
    const env = await clockedSessionWith(snapshot(null));
    const before = env.session.getStatus();
    expect(before.poseRecovery).toBeNull();
    for (const name of ["backoff", "starting", "recovered"] as const) {
      await env.poll(snapshot(poseRecovery(name)));
      // The same again is no change, although it is a new object.
      const status = env.session.getStatus();
      await env.poll(snapshot({ ...poseRecovery(name) }));
      expect(env.session.getStatus()).toBe(status);
      // An observation of the body expires on its own.
      const { upperBody } = status;
      expect(status).toEqual({
        ...before,
        upperBody,
        poseRecovery: poseRecovery(name),
      });
    }
  });

  it("is apart from the Pose report and from the helper records", async () => {
    const env = await clockedSessionWith(
      upperBodySnapshot(1, 300, { poseDiagnostics: poseReport("running") }),
    );
    // Neither a running Pose half nor a helper record is a Pose recovery.
    const helperSessionDiagnostics = {
      helper: "unknown",
      records: [helperRecord("recovery succeeded")],
    } as const;
    await env.poll(upperBodySnapshot(1, 300, { helperSessionDiagnostics }));
    expect(env.session.getStatus().poseRecovery).toBeNull();

    await env.poll(snapshot(poseRecovery("exhausted")));
    expect(env.session.getStatus()).toMatchObject({
      phase: "running",
      tracking: "tracking",
      error: null,
      poseLane: null,
      helperSession: null,
      poseRecovery: poseRecovery("exhausted"),
    });
  });

  it("never outlives its session or comes from an earlier one", async () => {
    const env = await clockedSessionWith(snapshot(poseRecovery("exhausted")));
    void env.session.stop();
    await env.answer(
      "stop",
      upperBodySnapshot(1, 300, {
        phase: "stopped",
        frame: null,
        frameAgeMs: null,
        effectiveUpperBody: null,
      }),
    );
    expect(env.session.getStatus().poseRecovery).toBeNull();

    void env.session.refresh();
    await env.answer("snapshot", snapshot(null, 2));
    await env.poll(snapshot(poseRecovery("exhausted"), 1));
    expect(env.session.getStatus()).toMatchObject({
      sessionId: 2,
      poseRecovery: null,
    });
    // The next session may count less than the one before it.
    await env.poll(snapshot(poseRecovery("backoff"), 2));
    expect(env.session.getStatus().poseRecovery).toEqual(
      poseRecovery("backoff"),
    );
  });

  it("stays the last one that was reported while no answer arrives", async () => {
    const env = await clockedSessionWith(snapshot(RECOVERED));
    await env.poll(ipcDown());
    expect(env.session.getStatus()).toMatchObject({
      ipcError: "ipcFailed",
      poseRecovery: RECOVERED,
    });
  });
});
