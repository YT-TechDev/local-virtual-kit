import { describe, expect, it } from "vitest";
import {
  HELPER_CASES,
  cameraSnapshot,
  clockedSessionWith,
  helperRecord,
  idleSnapshot,
  ipcDown,
  upperBodySnapshot,
} from "./clockedSession.testkit";
import {
  HELPER_CLEANUPS,
  HELPER_FAILURES,
  HELPER_TIMINGS,
  MAX_HELPER_RECORDS,
  parseNativeRuntimeSnapshot,
  type HelperRecord,
  type HelperSessionDiagnostics,
} from "./nativeRuntime";
import type { NativeSessionStatus } from "./nativeSession";
import { nativeStatusForSource } from "./runtimeSource";

const RECORDS = HELPER_CASES.map(({ record }) => record);
const CHILD_EXIT = helperRecord("session failed (category=child-exit)");
const RECOVERED = helperRecord("recovery succeeded");
const TIMING = RECORDS.find((record) => record.event === "failureTiming")!;

const face = (...records: HelperRecord[]): HelperSessionDiagnostics => ({
  helper: "face",
  records,
});
const parsed = (helperSessionDiagnostics: unknown, patch: object = {}) =>
  parseNativeRuntimeSnapshot({
    ...cameraSnapshot(),
    helperSessionDiagnostics,
    ...patch,
  });
const parsedRecord = (record: unknown) =>
  parsed({ helper: "face", records: [record] })?.helperSessionDiagnostics
    ?.records[0];

describe("the helper records of a snapshot", () => {
  it("are accepted as the backend sends them", () => {
    // The fixture that the Rust tests produce: every category and disposition.
    const named = (event: string, key: string) =>
      RECORDS.filter((record) => record.event === event).map(
        (record) => (record as unknown as Record<string, unknown>)[key],
      );
    expect(named("sessionFailed", "category")).toEqual(HELPER_FAILURES);
    expect(named("recoveryFailed", "category")).toEqual(HELPER_FAILURES);
    expect(named("recoveryCleanup", "disposition")).toEqual(HELPER_CLEANUPS);
    expect(named("failureTiming", "generation")).toContain(1);
    expect(named("failureTiming", "generation")).toContain(2);
    for (const record of RECORDS) {
      expect(parsedRecord(record), JSON.stringify(record)).toEqual(record);
    }
  });

  it("may be missing, or none yet", () => {
    expect(parsed(null)?.helperSessionDiagnostics).toBeNull();
    expect(parsed(face())?.helperSessionDiagnostics).toEqual(face());
    expect(parsed(undefined)).toBeNull();
  });

  it("keep a value that was not available apart from zero", () => {
    const none = parsedRecord({ ...TIMING, lastWaitMs: null, maxWaitMs: 0 });
    expect(none).toMatchObject({ lastWaitMs: null, maxWaitMs: 0 });
  });

  it("are refused whole with anything that is not listed", () => {
    for (const record of [
      null,
      "session failed (category=child-exit)",
      [],
      {},
      { event: "shutdownIncomplete", category: "shutdownTimeout" },
      { event: "sessionFailed" },
      { event: "sessionFailed", category: "child-exit" },
      { event: "sessionFailed", category: "constructor" },
      { event: "recoveryFailed", category: null },
      { event: "recoveryCleanup", disposition: "released" },
      { ...TIMING, generation: 0 },
      { ...TIMING, generation: 3 },
      { ...TIMING, generation: "1" },
      { ...TIMING, exchanges: null },
      { ...TIMING, slowWaits: null },
      ...HELPER_TIMINGS.flatMap((name) =>
        [-1, 0.5, 1_000_000_000, "1", NaN, undefined].map((value) => ({
          ...TIMING,
          [name]: value,
        })),
      ),
    ]) {
      expect(parsedRecord(record), JSON.stringify(record)).toBeUndefined();
      expect(parsed({ helper: "face", records: [record] })).toBeNull();
      expect(
        parsed({ helper: "face", records: [CHILD_EXIT, record] }),
      ).toBeNull();
    }
    for (const value of [
      [],
      "face",
      { records: [] },
      { helper: "face" },
      { helper: "face", records: {} },
      { helper: "pose", records: [] },
      { helper: null, records: [] },
    ]) {
      expect(parsed(value), JSON.stringify(value)).toBeNull();
    }
  });

  it("are at most as many as the backend keeps", () => {
    const full = Array.from({ length: MAX_HELPER_RECORDS }, () => CHILD_EXIT);
    expect(
      parsed(face(...full))?.helperSessionDiagnostics?.records,
    ).toHaveLength(MAX_HELPER_RECORDS);
    expect(parsed(face(...full, CHILD_EXIT))).toBeNull();
  });

  it("are copied without anything that was added to them", () => {
    const path = "/home/someone/face_landmarker.task";
    const extended = {
      helper: "face",
      raw: path,
      records: RECORDS.slice(-MAX_HELPER_RECORDS).map((record) => ({
        ...record,
        raw: path,
      })),
    };
    const result = parsed(extended)?.helperSessionDiagnostics;
    expect(result).toEqual(face(...RECORDS.slice(-MAX_HELPER_RECORDS)));
    expect(JSON.stringify(result)).not.toContain("someone");
  });

  it("belong to a session of a camera route, and to its helper", () => {
    const unknown = { ...face(CHILD_EXIT), helper: "unknown" };
    const wire = (patch: object) => {
      const snapshot = upperBodySnapshot(1, 300);
      const upperBody = snapshot.effectiveUpperBody!.region;
      const frame = { ...snapshot.frame, upperBody };
      return parseNativeRuntimeSnapshot({ ...snapshot, frame, ...patch });
    };
    expect(
      wire({ helperSessionDiagnostics: unknown })?.helperSessionDiagnostics,
    ).toEqual(unknown);
    // Which of the two helpers it was is not known there, and known here.
    expect(wire({ helperSessionDiagnostics: face(CHILD_EXIT) })).toBeNull();
    expect(parsed(unknown)).toBeNull();

    const dummy = { route: "dummy", requestedCapture: null };
    expect(parsed(null, dummy)).not.toBeNull();
    expect(parsed(face(), dummy)).toBeNull();
    expect(parsed(unknown, dummy)).toBeNull();
    const noSession = {
      phase: "error",
      sessionId: null,
      requestedCapture: null,
      frame: null,
      frameAgeMs: null,
    };
    expect(parsed(null, noSession)).not.toBeNull();
    expect(parsed(face(), noSession)).toBeNull();
    expect(parsed(face(), { ...noSession, route: null })).toBeNull();
  });

  it("may outlast the frames of their session", () => {
    const ended = {
      phase: "error",
      error: "unexpectedExit",
      requestedCapture: null,
      frame: null,
      frameAgeMs: null,
    };
    expect(parsed(face(CHILD_EXIT), ended)?.helperSessionDiagnostics).toEqual(
      face(CHILD_EXIT),
    );
  });
});

describe("the helper records of a session", () => {
  const snapshot = (
    records: readonly HelperRecord[],
    sessionId = 1,
    patch: Parameters<typeof cameraSnapshot>[0] = {},
  ) =>
    cameraSnapshot({
      sessionId,
      helperSessionDiagnostics: {
        helper: "face",
        records: records.map((record) => ({ ...record })),
      },
      ...patch,
    });

  it("change the status only when there is another one", async () => {
    const env = await clockedSessionWith(snapshot([CHILD_EXIT]));
    const status = env.session.getStatus();
    expect(status.helperSession).toEqual(face(CHILD_EXIT));
    let heard = 0;
    env.session.subscribeStatus(() => heard++);

    // Another object with the same records, as in every answer.
    await env.poll(snapshot([CHILD_EXIT]));
    expect(env.session.getStatus()).toBe(status);
    expect(heard).toBe(0);

    await env.poll(snapshot([CHILD_EXIT, TIMING]));
    expect(heard).toBe(1);
    expect(env.session.getStatus().helperSession).toEqual(
      face(CHILD_EXIT, TIMING),
    );
    // As many as before, but not the same.
    await env.poll(snapshot([CHILD_EXIT, RECOVERED]));
    expect(heard).toBe(2);
    expect(env.session.getStatus().helperSession).toEqual(
      face(CHILD_EXIT, RECOVERED),
    );
  });

  it("change nothing else of the session", async () => {
    const env = await clockedSessionWith(snapshot([]));
    const others = (status: NativeSessionStatus) => ({
      ...status,
      helperSession: null,
    });
    const before = others(env.session.getStatus());
    await env.poll(snapshot([CHILD_EXIT, TIMING, RECOVERED]));
    expect(others(env.session.getStatus())).toEqual(before);
    expect(before).toMatchObject({ phase: "running", receiving: true });
  });

  it("stay after its end, and never pass on to the next session", async () => {
    const env = await clockedSessionWith(snapshot([CHILD_EXIT]));
    const ended = { frame: null, frameAgeMs: null } as const;
    void env.session.stop();
    await env.answer(
      "stop",
      snapshot([CHILD_EXIT], 1, { ...ended, phase: "stopped" }),
    );
    expect(env.session.getStatus()).toMatchObject({
      phase: "stopped",
      helperSession: face(CHILD_EXIT),
    });
    // They are not those of a source that is selected now.
    const status = env.session.getStatus();
    expect(nativeStatusForSource("nativeCamera", status)).toBe(status);
    expect(nativeStatusForSource("nativeDummy", status)).toMatchObject({
      helperSession: null,
    });

    void env.session.refresh();
    await env.answer("snapshot", snapshot([], 2));
    expect(env.session.getStatus()).toMatchObject({
      sessionId: 2,
      helperSession: face(),
    });
    // A late answer about the first session changes nothing.
    await env.poll(snapshot([CHILD_EXIT], 1));
    expect(env.session.getStatus()).toMatchObject({
      sessionId: 2,
      helperSession: face(),
    });

    await env.poll(
      idleSnapshot({ phase: "running", route: "dummy", sessionId: 3 }),
    );
    expect(env.session.getStatus()).toMatchObject({
      sessionId: 3,
      helperSession: null,
    });
  });

  it("stay the last ones reported while no answer arrives", async () => {
    const env = await clockedSessionWith(snapshot([CHILD_EXIT]));
    await env.poll(ipcDown());
    expect(env.session.getStatus()).toMatchObject({
      ipcError: "ipcFailed",
      helperSession: face(CHILD_EXIT),
    });
  });
});
