import { describe, expect, it } from "vitest";
import {
  cameraSnapshot,
  clockedSessionWith,
  ipcDown,
  poseReport,
  upperBodySnapshot,
} from "./clockedSession.testkit";
import {
  POSE_COUNTS,
  POSE_FAILURE_REASONS,
  POSE_LANES,
  POSE_TIMINGS,
  parseNativeRuntimeSnapshot,
  type PoseDiagnostics,
} from "./nativeRuntime";

const RUNNING = poseReport("running");
const FAILED = poseReport("failed");
const UNMEASURED = poseReport("nothing measured");

/** As on the wire, where a v2 frame still carries its own `upperBody`. */
const withPose = (poseDiagnostics: unknown, patch: object = {}) => {
  const snapshot = upperBodySnapshot(1, 300);
  const upperBody = snapshot.effectiveUpperBody!.region;
  return {
    ...snapshot,
    frame: { ...snapshot.frame, upperBody },
    poseDiagnostics,
    ...patch,
  };
};
const parsed = (poseDiagnostics: unknown, patch: object = {}) =>
  parseNativeRuntimeSnapshot(withPose(poseDiagnostics, patch));
const counted = (frames: number): PoseDiagnostics => ({
  ...RUNNING,
  counts: { ...RUNNING.counts, frames },
});

describe("the Pose report of a snapshot", () => {
  it("is accepted as the backend sends it, and may be missing", () => {
    for (const report of [RUNNING, FAILED, UNMEASURED]) {
      expect(parsed(report)?.poseDiagnostics).toEqual(report);
    }
    expect(parsed(null)).toMatchObject({ poseDiagnostics: null });
    // It may come before the first frame.
    const starting = {
      phase: "starting",
      frame: null,
      frameAgeMs: null,
      effectiveUpperBody: null,
    };
    expect(parsed(UNMEASURED, starting)?.poseDiagnostics).toEqual(UNMEASURED);
    // A duration that was never measured is not a measured zero.
    expect(parsed(UNMEASURED)?.poseDiagnostics?.timings.exchange).toBeNull();
    expect(parsed(FAILED)?.poseDiagnostics?.timings.captureSubmit).toEqual({
      lastMs: 0,
      meanMs: 0,
      maxMs: 0,
    });
  });

  it("holds the listed values and nothing else", () => {
    for (const lane of POSE_LANES) {
      const failureReason = lane === "failed" ? "unknown" : null;
      expect(parsed({ ...RUNNING, lane, failureReason })).not.toBeNull();
    }
    for (const failureReason of POSE_FAILURE_REASONS) {
      expect(parsed({ ...FAILED, failureReason })).not.toBeNull();
    }
    expect(Object.keys(RUNNING.counts)).toEqual([...POSE_COUNTS]);
    expect(Object.keys(RUNNING.timings)).toEqual([...POSE_TIMINGS]);
    const extended = {
      ...RUNNING,
      stderr: "/home/someone",
      counts: { ...RUNNING.counts, path: "/home/someone" },
      timings: {
        ...RUNNING.timings,
        exchange: { ...RUNNING.timings.exchange, detail: "/home/someone" },
      },
    };
    expect(parsed(extended)?.poseDiagnostics).toEqual(RUNNING);
  });

  it("is refused with its snapshot when anything is unexpected", () => {
    const { counts, timings } = RUNNING;
    const timing = { lastMs: 1, meanMs: 2, maxMs: 3 };
    for (const report of [
      undefined,
      "available",
      [],
      {},
      { ...RUNNING, ageMs: -1 },
      { ...RUNNING, ageMs: null },
      { ...RUNNING, lane: "Available" },
      { ...RUNNING, lane: null },
      // A failure has a reason, and only a failure has one.
      { ...RUNNING, lane: "failed" },
      { ...RUNNING, failureReason: "childExit" },
      { ...FAILED, failureReason: "shutdownTimeout" },
      { ...RUNNING, counts: null },
      { ...RUNNING, counts: { ...counts, late: undefined } },
      { ...RUNNING, counts: { ...counts, late: "1" } },
      { ...RUNNING, counts: { ...counts, late: 0.5 } },
      { ...RUNNING, timings: null },
      { ...RUNNING, timings: { ...timings, inference: undefined } },
      { ...RUNNING, timings: { ...timings, inference: 12 } },
      { ...RUNNING, timings: { ...timings, inference: { lastMs: 1 } } },
      {
        ...RUNNING,
        timings: { ...timings, inference: { ...timing, meanMs: 4 } },
      },
      {
        ...RUNNING,
        timings: { ...timings, inference: { ...timing, lastMs: 4 } },
      },
      {
        ...RUNNING,
        timings: { ...timings, inference: { ...timing, maxMs: Infinity } },
      },
    ]) {
      expect(parsed(report), JSON.stringify(report)).toBeNull();
    }
  });

  it("belongs to a session of the upper-body route only", () => {
    expect(
      parseNativeRuntimeSnapshot(cameraSnapshot({ poseDiagnostics: RUNNING })),
    ).toBeNull();
    expect(
      parseNativeRuntimeSnapshot(
        cameraSnapshot({
          route: "dummy",
          requestedCapture: null,
          poseDiagnostics: RUNNING,
        }),
      ),
    ).toBeNull();
    expect(
      parsed(RUNNING, {
        phase: "error",
        sessionId: null,
        requestedCapture: null,
        frame: null,
        frameAgeMs: null,
        effectiveUpperBody: null,
      }),
    ).toBeNull();
  });
});

describe("the Pose report of a session", () => {
  const snapshot = (pose: PoseDiagnostics | null, sessionId = 1) =>
    upperBodySnapshot(1, 300, { poseDiagnostics: pose, sessionId });

  it("changes the status with its lane or reason, not with its counts", async () => {
    const env = await clockedSessionWith(snapshot(null));
    expect(env.session.getStatus()).toMatchObject({
      poseLane: null,
      poseFailureReason: null,
    });
    await env.poll(snapshot(RUNNING));
    const running = env.session.getStatus();
    expect(running).toMatchObject({ poseLane: "available" });
    expect(env.session.getCounters().pose).toEqual(RUNNING);

    await env.poll(snapshot(counted(301)));
    expect(env.session.getStatus()).toBe(running);
    expect(env.session.getCounters().pose?.counts.frames).toBe(301);

    // Whoever hears of the failure reads the report that says so.
    let heard: PoseDiagnostics | null = null;
    env.session.subscribeStatus(() => {
      heard = env.session.getCounters().pose;
    });
    await env.poll(snapshot(FAILED));
    expect(env.session.getStatus()).toMatchObject({
      phase: "running",
      receiving: true,
      poseLane: "failed",
      poseFailureReason: "resultTimeout",
    });
    expect(heard).toEqual(FAILED);
  });

  it("never outlives its session or comes from an earlier one", async () => {
    const env = await clockedSessionWith(snapshot(FAILED));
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
    const none = { poseLane: null, poseFailureReason: null };
    expect(env.session.getStatus()).toMatchObject(none);
    expect(env.session.getCounters().pose).toBeNull();

    // The next session begins without a report, and a late answer about the
    // first one changes nothing.
    void env.session.refresh();
    await env.answer("snapshot", snapshot(null, 2));
    expect(env.session.getStatus()).toMatchObject({ sessionId: 2, ...none });
    await env.poll(snapshot(FAILED, 1));
    expect(env.session.getStatus()).toMatchObject({ sessionId: 2, ...none });
    expect(env.session.getCounters().pose).toBeNull();
  });

  it("stays the last one that was reported while no answer arrives", async () => {
    const env = await clockedSessionWith(snapshot(RUNNING));
    await env.poll(ipcDown());
    expect(env.session.getStatus()).toMatchObject({
      ipcError: "ipcFailed",
      poseLane: "available",
    });
    expect(env.session.getCounters().pose).toEqual(RUNNING);
  });
});
