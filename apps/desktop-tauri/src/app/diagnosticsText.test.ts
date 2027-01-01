import { describe, expect, it } from "vitest";
import {
  FACE_FRAME,
  HELPER_CASES,
  LOST_FRAME,
  cameraSnapshot,
  clockedSessionWith,
  helperRecord,
  ipcDown,
  POSE_RECOVERIES,
  poseRecovery,
  poseReport,
  upperBodySnapshot,
  type ClockedSession,
} from "../runtime/clockedSession.testkit";
import {
  MAX_HELPER_RECORDS,
  NATIVE_CONTAINMENTS,
  NATIVE_ERROR_CODES,
  NATIVE_FRAME_STALE_MS,
  NATIVE_PHASES,
  NATIVE_ROUTES,
  OBS_OUTPUT_PHASES,
  createNativeRuntimeClient,
  type HelperRecord,
  type HelperSessionDiagnostics,
} from "../runtime/nativeRuntime";
import {
  createNativeSession,
  type NativeSessionStatus,
} from "../runtime/nativeSession";
import { UpperBodyReads } from "../runtime/upperBodyReads";
import {
  BACKEND_ERROR_CODES,
  LOAD_ISSUE_CODES,
  SettingsError,
  type SettingsAdapter,
} from "../settings/adapter";
import { loadInitialSettings } from "../settings/persistence";
import { DEFAULT_SETTINGS } from "../settings/types";
import { diagnosticsText, type DiagnosticsInput } from "./diagnosticsText";

const COUNTERS = {
  framesAccepted: 12,
  framesRejected: 3,
  obsFramesPublished: 9,
  pose: null,
};
/** Idle, as answered by the backend. */
const IDLE: NativeSessionStatus = {
  ...createNativeSession(null).getStatus(),
  available: true,
  cameraSupported: true,
  upperBodyEnabled: false,
  containment: "windowsJobObject",
};
const RUNNING: NativeSessionStatus = {
  ...IDLE,
  phase: "running",
  route: "camera",
  sessionId: 1,
  requestedCapture: DEFAULT_SETTINGS.camera,
  receiving: true,
  tracking: "tracking",
};

const textOf = (patch: Partial<DiagnosticsInput> = {}) =>
  diagnosticsText({
    version: "0.17.0",
    adapterKind: "tauri",
    status: IDLE,
    counters: COUNTERS,
    persistence: { kind: "saved" },
    loadIssue: null,
    ...patch,
  });
/** The lines by name. */
const valuesOf = (text: string): Partial<Record<string, string>> =>
  Object.fromEntries(
    text
      .split("\n")
      .slice(1)
      .map((line) => line.split(/: (.*)/).slice(0, 2)),
  );
const of = (status: Partial<NativeSessionStatus>, base = RUNNING) =>
  valuesOf(textOf({ status: { ...base, ...status } }));
const ofSession = ({ session }: ClockedSession) =>
  valuesOf(
    textOf({ status: session.getStatus(), counters: session.getCounters() }),
  );

/** Everything a line can look like: fixed words, plain numbers, a size. */
const WORD = "[a-z][A-Za-z_]*";
/** Of a Pose report: named counts, or a duration. */
const NAMED = `${WORD} (?:\\d+|unavailable|unrecognized)`;
const VALUE = `(?:${WORD}|-?\\d+|camera \\d+, \\d+x\\d+, [\\d.]+ fps|${NAMED}(?:, ${NAMED})+)`;
const LINE = new RegExp(
  `^[a-z][A-Za-z]+\\.${WORD}: (?:\\d+\\.\\d+\\.\\d+|${VALUE}(?: \\[last reported(?:: ${VALUE})?\\])?)$`,
);
/** Of a helper record: its event, and named words or counts. */
const RECORD = `${WORD}(?:, ${WORD} (?:${WORD}|\\d+))*`;
const RECORD_LINE = new RegExp(
  `^helperSession\\.record\\d+: ${RECORD}(?: \\[last reported(?:: ${RECORD})?\\])?$`,
);
function expectAllowlisted(text: string, maxLines = 40) {
  const [title, ...lines] = text.split("\n");
  expect(title).toBe("LVK Studio diagnostics");
  for (const line of lines) {
    const isRecord =
      line.startsWith("helperSession.record") && /\d:/.test(line);
    expect(line).toMatch(isRecord ? RECORD_LINE : LINE);
  }
  // The page has room for it, and it is one block of plain ASCII.
  expect(lines.length).toBeLessThan(maxLines);
  expect(text).not.toMatch(/[^\x20-\x7e\n]/);
}

describe("the diagnostic text", () => {
  it("is this for a running camera session", () => {
    const text = textOf({
      status: { ...RUNNING, obsPhase: "listening", obsClients: 2 },
    });
    expect(text).toBe(`LVK Studio diagnostics
app.version: 0.17.0
app.environment: desktopApp
native.available: yes
native.cameraSources: offered
native.upperBodyOptIn: disabled
runtime.report: current
runtime.phase: running
runtime.route: camera
runtime.requestedRoute: none
runtime.operation: none
runtime.uncertain: no
runtime.containment: windowsJobObject
runtime.error: none
runtime.exitCode: none
runtime.ipcError: none
runtime.cleanupUnconfirmed: no
runtime.appClosing: no
frames.reception: fresh
frames.accepted: 12
frames.rejected: 3
face.tracking: tracking
upperBody.state: notApplicable
helperSession.report: none
camera.requestedCapture: camera 0, 640x480, 60 fps
obs.state: listening
obs.clients: 2
obs.framesPublished: 9
settings.status: saved
settings.error: none
settings.loadIssue: none`);
    // The same state gives the same text.
    expect(
      textOf({ status: { ...RUNNING, obsPhase: "listening", obsClients: 2 } }),
    ).toBe(text);
  });

  it("tells idle, starting, running, stopping and failed apart", () => {
    expect(of({}, IDLE)).toMatchObject({
      "runtime.phase": "idle",
      "runtime.route": "none",
      "frames.reception": "notRunning",
      "frames.accepted": "none",
      "face.tracking": "noCurrentFrame",
      "camera.requestedCapture": "none",
      "obs.state": "disabled",
      "obs.clients": "none",
    });
    const noFrame = { receiving: false, tracking: null };
    // A process that was started has not sent a frame yet.
    expect(of({ phase: "starting", ...noFrame })).toMatchObject({
      "runtime.phase": "starting",
      "frames.reception": "waiting",
      "face.tracking": "noCurrentFrame",
    });
    // Without a frame, but not yet known to have ended.
    expect(of({ phase: "stopping", ...noFrame })).toMatchObject({
      "runtime.phase": "stopping",
      "frames.reception": "expired",
    });
    expect(
      of({
        ...noFrame,
        phase: "error",
        error: "terminationUnconfirmed",
        exitCode: -1073741819,
        cleanupPending: true,
      }),
    ).toMatchObject({
      "runtime.phase": "error",
      "runtime.error": "terminationUnconfirmed",
      "runtime.exitCode": "-1073741819",
      "runtime.cleanupUnconfirmed": "yes",
    });
    expect(of({ shuttingDown: true })["runtime.appClosing"]).toBe("yes");
  });

  it.each([
    { phase: "error", error: "terminationUnconfirmed" },
    { phase: "error", error: "previousSessionUnresolved" },
    { phase: "error", error: "obsCleanupUnresolved" },
    { phase: "stopped", error: null },
  ] as const)(
    "does not call a session ended before that is confirmed: %j",
    async (end) => {
      const ended = { ...end, frame: null, frameAgeMs: null };
      const env = await clockedSessionWith(cameraSnapshot());
      void env.session.stop();
      await env.answer(
        "stop",
        cameraSnapshot({ ...ended, cleanupPending: true }),
      );
      const text = textOf({ status: env.session.getStatus() });
      expect(text).not.toContain("frames.reception: notRunning");
      expect(valuesOf(text)).toMatchObject({
        "runtime.report": "current",
        "runtime.phase": end.phase,
        "runtime.cleanupUnconfirmed": "yes",
        "frames.reception": "expired",
      });

      // Polling goes on until the end is confirmed; then it may be said.
      await env.poll(cameraSnapshot({ ...ended, cleanupPending: false }));
      expect(ofSession(env)).toMatchObject({
        "runtime.cleanupUnconfirmed": "no",
        "frames.reception": "notRunning",
      });
    },
  );

  it("tells the routes apart, and a dummy frame from a face", () => {
    expect(of({ route: "dummy", requestedCapture: null })).toMatchObject({
      "runtime.route": "dummy",
      "face.tracking": "syntheticFrames",
      "camera.requestedCapture": "none",
    });
    expect(of({ tracking: "lost" })["face.tracking"]).toBe("lost");
    const upper = { route: "cameraUpperBody" } as const;
    expect(of(upper)["upperBody.state"]).toBe("noCurrentData");
    expect(of({ ...upper, upperBody: "partial" })).toMatchObject({
      "runtime.route": "cameraUpperBody",
      "upperBody.state": "partial",
    });
    expect(of({ upperBodyEnabled: true })["native.upperBodyOptIn"]).toBe(
      "enabled",
    );
    expect(of({ cameraSupported: false })["native.cameraSources"]).toBe(
      "notOffered",
    );
  });

  it("tells the states of the OBS output apart", () => {
    for (const obsPhase of ["disabled", "failed", "cleanupUnresolved"] as const)
      expect(of({ obsPhase, obsClients: 0 })).toMatchObject({
        "obs.state": obsPhase,
        // Not "0": there is nothing to count.
        "obs.clients": "none",
        "obs.framesPublished": "none",
      });
    expect(of({ obsPhase: "listening", obsClients: 0 })).toMatchObject({
      "obs.state": "listening",
      "obs.clients": "0",
      "obs.framesPublished": "9",
    });
  });

  it("does not present the last report as the current state", async () => {
    const obsOutput = {
      phase: "listening",
      generation: 1,
      clients: 2,
      framesPublished: 7,
      acceptFailing: false,
    } as const;
    const outdated = {
      "runtime.report": "lastReported",
      "runtime.phase": "running [last reported]",
      "runtime.route": "camera [last reported]",
      "frames.accepted": "5 [last reported]",
      "camera.requestedCapture": "camera 0, 640x480, 60 fps [last reported]",
      "obs.state": "unknown [last reported: listening]",
      "obs.clients": "2 [last reported]",
    };
    // An answer that does not come.
    const silent = await clockedSessionWith(cameraSnapshot({ obsOutput }));
    silent.advance(NATIVE_FRAME_STALE_MS);
    expect(ofSession(silent)).toMatchObject({
      "runtime.report": "current",
      "frames.reception": "fresh",
      "obs.state": "listening",
    });
    silent.advance(1);
    expect(ofSession(silent)).toMatchObject({
      ...outdated,
      "runtime.ipcError": "none",
      "frames.reception": "expired",
      "face.tracking": "noCurrentFrame",
    });
    // A request that failed.
    const failed = await clockedSessionWith(cameraSnapshot({ obsOutput }));
    await failed.poll(ipcDown());
    expect(ofSession(failed)).toMatchObject({
      ...outdated,
      "runtime.ipcError": "ipcFailed",
      "frames.reception": "noAnswer",
    });
  });

  it("calls the state unknown during and after an operation", async () => {
    const env = await clockedSessionWith(cameraSnapshot());
    void env.session.stop();
    const unknown = {
      "runtime.report": "unknown",
      "runtime.phase": "unknown [last reported: running]",
      "runtime.cleanupUnconfirmed": "unknown [last reported: no]",
      "obs.state": "unknown [last reported: disabled]",
    };
    expect(ofSession(env)).toMatchObject({
      ...unknown,
      "runtime.operation": "stopRequested",
    });
    await env.answer("stop", ipcDown());
    expect(ofSession(env)).toMatchObject({
      ...unknown,
      "runtime.operation": "none",
      "runtime.uncertain": "yes",
      "runtime.ipcError": "ipcFailed",
    });
    expect(
      of({ uncertain: true, operationPending: true })["runtime.operation"],
    ).toBe("pendingInBackend");
    // What was asked for is not what runs.
    expect(
      of({ busy: "start", requestedRoute: "cameraUpperBody" }, IDLE),
    ).toMatchObject({
      "runtime.route": "unknown [last reported: none]",
      "runtime.requestedRoute": "cameraUpperBody",
      "runtime.operation": "startRequested",
    });
  });

  it("claims nothing before the first answer", () => {
    const before = createNativeSession({
      start: () => Promise.reject(new Error()),
      stop: () => Promise.reject(new Error()),
      snapshot: () => Promise.reject(new Error()),
    }).getStatus();
    const text = textOf({ status: before });
    const values = valuesOf(text);
    for (const name of [
      "native.cameraSources",
      "native.upperBodyOptIn",
      "runtime.report",
      "runtime.phase",
      "runtime.route",
      "runtime.containment",
      "runtime.error",
      "runtime.cleanupUnconfirmed",
      "frames.accepted",
      "upperBody.state",
      "obs.state",
      "obs.clients",
    ]) {
      expect(values[name], name).toBe("unknown");
    }
    expect(text).not.toContain("last reported");
  });

  it("claims no Native Core state outside the desktop app", () => {
    const text = textOf({
      adapterKind: "browserMock",
      status: createNativeSession(null).getStatus(),
    });
    expect(text).toBe(`LVK Studio diagnostics
app.version: 0.17.0
app.environment: browserPreview
native.available: no
settings.status: memoryOnly
settings.error: none
settings.loadIssue: none`);
  });

  it("names the state of the settings with fixed codes", () => {
    const settings = (patch: Partial<DiagnosticsInput>) =>
      valuesOf(textOf(patch));
    for (const kind of ["saved", "saving", "defaults"] as const) {
      expect(settings({ persistence: { kind } })).toMatchObject({
        "settings.status": kind,
        "settings.error": "none",
      });
    }
    for (const code of BACKEND_ERROR_CODES) {
      expect(settings({ persistence: { kind: "error", code } })).toMatchObject({
        "settings.status": "error",
        "settings.error": code,
      });
    }
    for (const loadIssue of LOAD_ISSUE_CODES) {
      expect(settings({ loadIssue })["settings.loadIssue"]).toBe(loadIssue);
    }
    // Not stored, but not reported as fine either.
    expect(
      settings({
        adapterKind: "browserMock",
        persistence: { kind: "disabled", code: "invalidResponse" },
      }),
    ).toMatchObject({
      "settings.status": "disabled",
      "settings.error": "invalidResponse",
    });
  });

  it("consists of listed words and numbers in every state", () => {
    const bases = [
      {},
      { uncertain: true },
      { ipcError: "invalidResponse" },
      { answerOverdue: true },
    ] as const;
    for (const base of bases) {
      const states: Partial<NativeSessionStatus>[] = [
        ...NATIVE_PHASES.map((phase) => ({ phase })),
        ...NATIVE_ROUTES.map((route) => ({ route, requestedRoute: route })),
        ...NATIVE_ERROR_CODES.map((error) => ({ error, exitCode: 101 })),
        ...NATIVE_CONTAINMENTS.map((containment) => ({ containment })),
        ...OBS_OUTPUT_PHASES.map((obsPhase) => ({ obsPhase })),
        { requestedCapture: { index: 9, width: 1, height: 7, fps: 29.97 } },
      ];
      for (const state of states) {
        const text = textOf({ status: { ...RUNNING, ...base, ...state } });
        expectAllowlisted(text);
        expect(text).not.toContain("unrecognized");
      }
    }
  });
});

describe("the Pose report in the diagnostic text", () => {
  const UPPER_BODY: NativeSessionStatus = {
    ...RUNNING,
    route: "cameraUpperBody",
    upperBody: "observed",
    poseLane: "available",
  };
  const poseText = (
    pose: DiagnosticsInput["counters"]["pose"],
    status: Partial<NativeSessionStatus> = {},
  ) =>
    textOf({
      status: { ...UPPER_BODY, ...status },
      counters: { ...COUNTERS, pose },
    });
  const poseLinesOf = (text: string) =>
    text
      .split("\n")
      .filter((line) => line.startsWith("pose."))
      .join("\n");

  it("is this for a running session", () => {
    const text = poseText(poseReport("running"));
    expectAllowlisted(text, 55);
    expect(poseLinesOf(text)).toBe(`pose.report: received
pose.reportAgeMs: 412
pose.lane: available
pose.failureReason: none
pose.outputFrames: 300
pose.offers: offered 50, superseded 0
pose.skipped: laneNotReady 20, handoverBusy 0, missedTicks 1
pose.exchanges: dispatched 50, completed 49
pose.results: observed 40, partial 5, noDetection 3
pose.timeliness: onTime 46, late 2
pose.expired: beforeDispatch 0, atPublication 1, outputFrames 12
pose.snapshotContention: 0
pose.frameIntervalMs: last 33, mean 34, max 60
pose.captureToSubmitMs: last 18, mean 19, max 40
pose.captureToDispatchMs: last 19, mean 20, max 45
pose.exchangeMs: last 70, mean 75, max 380
pose.resultWaitMs: last 68, mean 73, max 378
pose.inferenceMs: last 60, mean 62, max 350
pose.captureToResultMs: last 90, mean 96, max 420
pose.observationIntervalMs: last 200, mean 205, max 900
pose.observationAgeMs: last 120, mean 160, max 900`);
  });

  it("names the failure, and tells a zero from what was not measured", () => {
    const failed = valuesOf(
      poseText(poseReport("failed"), { upperBody: "failed" }),
    );
    expect(failed).toMatchObject({
      "upperBody.state": "failed",
      "pose.lane": "failed",
      "pose.failureReason": "resultTimeout",
      "pose.captureToSubmitMs": "last 0, mean 0, max 0",
      "pose.inferenceMs": "notMeasured",
      "pose.observationAgeMs": "last unavailable, mean 150, max 250",
    });
    const unmeasured = valuesOf(poseText(poseReport("nothing measured")));
    expect(unmeasured["pose.lane"]).toBe("notStarted");
    expect(unmeasured["pose.outputFrames"]).toBe("0");
    expect(
      Object.entries(unmeasured).filter(([, v]) => v === "notMeasured"),
    ).toHaveLength(9);
  });

  it("is said to be missing, outdated or unknown when it is", async () => {
    expect(poseLinesOf(poseText(null))).toBe("pose.report: none");
    const outdated = poseText(poseReport("running"), { answerOverdue: true });
    expectAllowlisted(outdated, 55);
    expect(valuesOf(outdated)).toMatchObject({
      "pose.lane": "available [last reported]",
      "pose.exchanges": "dispatched 50, completed 49 [last reported]",
    });
    const unknown = poseText(poseReport("running"), { uncertain: true });
    expectAllowlisted(unknown, 55);
    expect(valuesOf(unknown)["pose.lane"]).toBe(
      "unknown [last reported: available]",
    );
  });

  it("is not mentioned for a route without a Pose half", () => {
    for (const route of [null, "dummy", "camera"] as const) {
      expect(poseLinesOf(poseText(null, { route }))).toBe("");
      expect(poseLinesOf(poseText(poseReport("running"), { route }))).toBe("");
    }
  });

  it("holds only listed words and numbers, whatever the report holds", () => {
    const sentinel = "/home/someone/pose_landmarker.task" as never;
    const report = poseReport("running");
    const every = <T extends object>(values: T) =>
      Object.fromEntries(
        Object.keys(values).map((key) => [key, sentinel]),
      ) as never;
    const text = poseText({
      ageMs: sentinel,
      lane: sentinel,
      failureReason: sentinel,
      counts: every(report.counts),
      timings: {
        ...report.timings,
        exchange: { lastMs: sentinel, meanMs: sentinel, maxMs: sentinel },
      },
    });
    expectAllowlisted(text, 55);
    expect(text).not.toMatch(/someone|landmarker/);
    expect(valuesOf(text)).toMatchObject({
      "pose.lane": "unrecognized",
      "pose.exchangeMs":
        "last unrecognized, mean unrecognized, max unrecognized",
    });
  });
});

describe("the Pose recovery in the diagnostic text", () => {
  const recoveryText = (
    recovery: NativeSessionStatus["poseRecovery"],
    status: Partial<NativeSessionStatus> = {},
  ) =>
    textOf({
      status: {
        ...RUNNING,
        route: "cameraUpperBody",
        upperBody: "observed",
        poseRecovery: recovery,
        ...status,
      },
    });
  const recoveryLinesOf = (text: string) =>
    text
      .split("\n")
      .filter((line) => line.startsWith("poseRecovery."))
      .join("\n");

  it("is this for a replacement that returned a result", () => {
    const text = recoveryText(poseRecovery("recovered"));
    expectAllowlisted(text, 45);
    expect(recoveryLinesOf(text)).toBe(`poseRecovery.report: received
poseRecovery.state: recovered
poseRecovery.attempts: used 2, limit 3
poseRecovery.latestFailure: resultTimeout
poseRecovery.latestFailureRole: trigger
poseRecovery.recoverableTimeouts: 4
poseRecovery.replacements: launched 4, recovered 3
poseRecovery.budgetResets: 1`);
  });

  it("names every state, and the failure only as far as it is known", () => {
    for (const recovery of POSE_RECOVERIES) {
      const text = recoveryText(recovery);
      expectAllowlisted(text, 45);
      expect(text).not.toContain("unrecognized");
      expect(valuesOf(text)["poseRecovery.state"]).toBe(recovery.state);
    }
    const failureOf = (name: Parameters<typeof poseRecovery>[0]) => {
      const values = valuesOf(recoveryText(poseRecovery(name)));
      return [
        values["poseRecovery.latestFailure"],
        values["poseRecovery.latestFailureRole"],
      ];
    };
    expect(failureOf("initial")).toEqual(["none", "none"]);
    expect(failureOf("backoff")).toEqual(["resultTimeout", "trigger"]);
    expect(failureOf("reset")).toEqual(["resultTimeout", "trigger"]);
    expect(failureOf("exhausted")).toEqual([
      "resultTimeout",
      "afterLastAttempt",
    ]);
    expect(failureOf("unrecoverable, later failure")).toEqual([
      "readyTimeout",
      "laterFailure",
    ]);
    expect(failureOf("unrecoverable, result timeout")).toEqual([
      "resultTimeout",
      "notReported",
    ]);
    const unknown = { ...poseRecovery("unrecoverable, later failure") };
    expect(
      valuesOf(recoveryText({ ...unknown, failure: "unknown" })),
    ).toMatchObject({ "poseRecovery.latestFailure": "unknown" });
  });

  it("is said to be missing, outdated or unknown when it is", () => {
    expect(recoveryLinesOf(recoveryText(null))).toBe(
      "poseRecovery.report: none",
    );
    const exhausted = poseRecovery("exhausted");
    const outdated = recoveryText(exhausted, { answerOverdue: true });
    expectAllowlisted(outdated, 45);
    expect(valuesOf(outdated)).toMatchObject({
      "poseRecovery.state": "exhausted [last reported]",
      "poseRecovery.attempts": "used 3, limit 3 [last reported]",
    });
    const unknown = recoveryText(exhausted, { uncertain: true });
    expectAllowlisted(unknown, 45);
    expect(valuesOf(unknown)["poseRecovery.state"]).toBe(
      "unknown [last reported: exhausted]",
    );
    // No other route has a Pose half.
    for (const route of [null, "dummy", "camera"] as const) {
      expect(recoveryLinesOf(recoveryText(exhausted, { route }))).toBe("");
    }
  });

  it("holds only listed words and numbers, whatever the record holds", () => {
    const sentinel = "/home/someone/pose_landmarker.task" as never;
    const text = recoveryText({
      state: sentinel,
      attempt: sentinel,
      limit: sentinel,
      failure: sentinel,
      timeouts: sentinel,
      launched: sentinel,
      recovered: sentinel,
      resets: sentinel,
    });
    expectAllowlisted(text, 45);
    expect(text).not.toMatch(/someone|landmarker/);
    expect(valuesOf(text)["poseRecovery.state"]).toBe("unrecognized");
  });
});

describe("the helper records in the diagnostic text", () => {
  const TIMING =
    "failure timing (generation=1, exchanges=240, ageMs=8123, writeMs=3, maxGapMs=18, overshootMs=14, lastWaitMs=31, maxWaitMs=70, slowWaits=2, lastInferenceMs=0, maxInferenceMs=60)";
  const NOTHING_MEASURED =
    "failure timing (generation=2, exchanges=0, ageMs=0, writeMs=0, maxGapMs=0, overshootMs=0, lastWaitMs=na, maxWaitMs=na, slowWaits=0, lastInferenceMs=na, maxInferenceMs=na)";
  const helperText = (
    helperSession: HelperSessionDiagnostics | null,
    status: Partial<NativeSessionStatus> = {},
  ) => {
    const text = textOf({ status: { ...RUNNING, helperSession, ...status } });
    expectAllowlisted(text, 60);
    return text
      .split("\n")
      .filter((line) => line.startsWith("helperSession."))
      .join("\n");
  };
  const face = (...records: HelperRecord[]) =>
    ({ helper: "face", records }) as const;

  it("are these after a timeout and a recovery that failed", () => {
    expect(
      helperText(
        face(
          helperRecord("session failed (category=result-timeout)"),
          helperRecord(TIMING),
          helperRecord("recovery gen1-cleanup (disposition=confirmed-release)"),
          helperRecord("recovery succeeded"),
          helperRecord(NOTHING_MEASURED),
          helperRecord("recovery failed (category=ready-timeout)"),
        ),
      ),
    ).toBe(`helperSession.report: received
helperSession.helper: face
helperSession.records: 6
helperSession.record1: sessionFailed, category resultTimeout
helperSession.record2: failureTiming, generation 1, exchanges 240, ageMs 8123, writeMs 3, maxGapMs 18, overshootMs 14, lastWaitMs 31, maxWaitMs 70, slowWaits 2, lastInferenceMs 0, maxInferenceMs 60
helperSession.record3: recoveryCleanup, disposition confirmedRelease
helperSession.record4: recoverySucceeded
helperSession.record5: failureTiming, generation 2, exchanges 0, ageMs 0, writeMs 0, maxGapMs 0, overshootMs 0, lastWaitMs unavailable, maxWaitMs unavailable, slowWaits 0, lastInferenceMs unavailable, maxInferenceMs unavailable
helperSession.record6: recoveryFailed, category readyTimeout`);
  });

  it("have a line of their own for each kind, up to the bound", () => {
    const all = HELPER_CASES.map(({ record }) => record);
    const texts = new Set<string>();
    for (const record of all) {
      const text = helperText(face(record));
      expect(text).not.toMatch(/unrecognized|undefined|null|NaN/);
      texts.add(text);
    }
    expect(texts.size).toBe(all.length);
    const full = helperText(face(...all.slice(-MAX_HELPER_RECORDS)));
    expect(full.match(/^helperSession\.record\d+: /gm)).toHaveLength(
      MAX_HELPER_RECORDS,
    );
  });

  it("claim no helper that they do not name", () => {
    const record = helperRecord("session failed (category=child-exit)");
    expect(
      helperText(
        { helper: "unknown", records: [record] },
        { route: "cameraUpperBody" },
      ),
    ).toContain("helperSession.helper: unknown\n");
  });

  it("are missing, outdated or unknown when they are", () => {
    expect(helperText(null)).toBe("helperSession.report: none");
    expect(helperText(face())).toBe("helperSession.report: none");
    const failed = face(helperRecord("session failed (category=child-exit)"));
    expect(helperText(failed, { answerOverdue: true })).toContain(
      "helperSession.record1: sessionFailed, category childExit [last reported]",
    );
    expect(helperText(failed, { uncertain: true })).toContain(
      "helperSession.record1: unknown [last reported: sessionFailed, category childExit]",
    );
    // They stay after the end of the session, whose phase says that it ended.
    const ended = { phase: "error", receiving: false, tracking: null } as const;
    expect(helperText(failed, ended)).toBe(helperText(failed));
  });

  it("are not mentioned for a route without a helper", () => {
    const failed = face(helperRecord("session failed (category=child-exit)"));
    for (const route of [null, "dummy"] as const) {
      expect(helperText(failed, { route })).toBe("");
    }
  });

  it("hold only listed words and numbers, whatever a record holds", () => {
    const sentinel = "/home/someone/face_landmarker.task";
    const spoiled = HELPER_CASES.flatMap(({ record }) =>
      Object.keys(record).map((key) => ({
        ...record,
        [key]: sentinel,
        detail: sentinel,
      })),
    ) as unknown as HelperRecord[];
    for (const record of spoiled) {
      const text = helperText({ helper: sentinel as never, records: [record] });
      expect(text).toContain("helperSession.helper: unrecognized");
      expect(text).toMatch(/record1: .*unrecognized/);
      expect(text).not.toMatch(/someone|landmarker/);
    }
  });
});

describe("what the avatar read, in the diagnostic text", () => {
  const avatarText = (
    upperBodyReads: DiagnosticsInput["upperBodyReads"],
    status: Partial<NativeSessionStatus> = {},
  ) => {
    const text = textOf({
      status: { ...RUNNING, route: "cameraUpperBody", ...status },
      upperBodyReads,
    });
    expectAllowlisted(text, 45);
    return text
      .split("\n")
      .filter((line) => line.startsWith("avatar."))
      .join("\n");
  };
  const reads = new UpperBodyReads();
  const leftArm = { leftUpperArm: { x: 0, y: -1, z: 0 } };
  const seen = { state: "partial", ageMs: 0, parts: leftArm } as const;
  reads.record(1, { ...seen, observationId: 1 }, 120, 0);
  reads.record(1, { ...seen, observationId: 1 }, 160, 40);
  reads.record(1, { state: "unobserved" }, null, 60);
  reads.record(1, { ...seen, observationId: 2 }, 130, 80);

  it("is this in a session with an upper body", () => {
    expect(avatarText(reads.report())).toBe(`avatar.frames: 4
avatar.frameIntervalMs: last 20, mean 27, max 40
avatar.states: observed 0, partial 3, no_detection 0, unobserved 1, unavailable 0, failed 0, none 0
avatar.usable: shoulderLine 0, leftUpperArm 3, leftForearm 0, rightUpperArm 0, rightForearm 0
avatar.dropped: shoulderLine 0, leftUpperArm 1, leftForearm 0, rightUpperArm 0, rightForearm 0
avatar.observations: 2
avatar.observationAgeMs: last 130, mean 137, max 160
avatar.interruptions: 1
avatar.interruptionMs: last 20, mean 20, max 20`);
  });

  it("is counted here, and so is never outdated", () => {
    expect(avatarText(reads.report(), { answerOverdue: true })).toBe(
      avatarText(reads.report()),
    );
  });

  it("is said to be missing, and is not mentioned for another route", () => {
    expect(avatarText(null)).toBe("avatar.report: none");
    for (const route of [null, "dummy", "camera"] as const) {
      expect(avatarText(reads.report(), { route })).toBe("");
    }
  });
});

describe("what never gets into the diagnostic text", () => {
  const SENTINELS = [
    "C:\\Users\\someone\\AppData\\Roaming\\LVK\\settings.json",
    "/home/someone/.venv/bin/python",
    "settings.invalid-1700000000.json",
    "Error: spawn failed\n    at start (main.js:1:2)",
    "LVK_UPPER_BODY_MODEL=/models/pose_landmarker.task",
    "https://example.invalid/session/abc",
    "token=0123456789abcdef",
    "someone@workstation",
  ];
  /** No sentinel, and no part of one that would tell something. */
  const expectClean = (text: string) => {
    expectAllowlisted(text);
    expect(text).not.toMatch(
      /someone|json|python|main\.js|LVK_|example|token|workstation|[\\/@=<>{}"]/,
    );
  };

  it("is any text in place of a listed word, a number or a version", () => {
    for (const sentinel of SENTINELS) {
      // Whatever its type says, each value is a text that must not be shown.
      const status = Object.fromEntries(
        Object.keys(RUNNING).map((key) => [
          key,
          key === "busy" ? null : (sentinel as unknown),
        ]),
      ) as unknown as NativeSessionStatus;
      for (const patch of [
        {},
        { uncertain: false },
        { uncertain: false, answerOverdue: false, ipcError: null },
        { obsPhase: "listening", uncertain: false } as const,
      ]) {
        const text = textOf({
          version: sentinel,
          status: { ...status, ...patch },
          counters: {
            framesAccepted: sentinel,
            framesRejected: { toString: () => sentinel },
            obsFramesPublished: sentinel,
          } as never,
          persistence: { kind: "error", code: sentinel as never },
          loadIssue: sentinel as never,
        });
        expectClean(text);
        expect(text).toContain("unrecognized");
      }
      // One value at a time, too.
      for (const key of Object.keys(RUNNING)) {
        expectClean(
          textOf({ status: { ...RUNNING, [key]: sentinel as never } }),
        );
      }
      for (const field of ["index", "width", "height", "fps"]) {
        expect(
          of({
            requestedCapture: {
              ...DEFAULT_SETTINGS.camera,
              [field]: sentinel,
            },
          })["camera.requestedCapture"],
        ).toBe("unrecognized");
      }
    }
  });

  it("is a number that makes no sense as one", () => {
    for (const value of [NaN, Infinity, -1, 0.31, 2 ** 53]) {
      const text = textOf({
        status: { ...RUNNING, obsPhase: "listening", obsClients: value },
        counters: {
          framesAccepted: value,
          framesRejected: value,
          obsFramesPublished: value,
          pose: null,
        },
      });
      expect(text.match(/: unrecognized$/gm)).toHaveLength(4);
      expectAllowlisted(text);
    }
    expect(of({ exitCode: 0.31 })["runtime.exitCode"]).toBe("unrecognized");
  });

  it("is anything added to the state it is given", () => {
    const [path] = SENTINELS;
    const input: DiagnosticsInput = {
      version: "0.17.0",
      adapterKind: "tauri",
      status: { ...RUNNING, frame: FACE_FRAME, stderr: path } as never,
      counters: { ...COUNTERS, detail: path } as never,
      persistence: {
        kind: "error",
        code: "writeFailed",
        detail: path,
      } as never,
      loadIssue: null,
    };
    expect(diagnosticsText({ ...input, error: new Error(path) } as never)).toBe(
      textOf({
        status: RUNNING,
        persistence: { kind: "error", code: "writeFailed" },
      }),
    );
  });

  it("is tracking data of a session, or the message of an error", async () => {
    const face = await clockedSessionWith(cameraSnapshot());
    const lost = await clockedSessionWith(
      cameraSnapshot({ frame: LOST_FRAME }),
    );
    const upper = await clockedSessionWith(upperBodySnapshot(4242, 500));
    for (const { session } of [face, lost, upper]) {
      expect(session.latestFrame()).not.toBeNull();
      const text = textOf({
        status: session.getStatus(),
        counters: session.getCounters(),
      });
      expectClean(text);
      // Neither positions nor confidence, neither parts nor observations.
      expect(text).not.toMatch(/0\.31|0\.22|0\.07|0\.9|leftUpperArm|4242/);
    }

    const [path] = SENTINELS;
    const session = createNativeSession(
      createNativeRuntimeClient(() => Promise.reject(new Error(path))),
    );
    await session.refresh();
    const failing: SettingsAdapter = {
      kind: "tauri",
      load: () => Promise.reject(new SettingsError("ipcFailed", path)),
      save: () => Promise.reject(new Error(path)),
      reset: () => Promise.reject(new Error(path)),
    };
    const { persistence } = await loadInitialSettings(failing);
    const text = textOf({ status: session.getStatus(), persistence });
    expectClean(text);
    expect(valuesOf(text)).toMatchObject({
      "runtime.ipcError": "ipcFailed",
      "settings.error": "ipcFailed",
    });
    // Its file name stays on the settings page.
    const recovered = await loadInitialSettings({
      ...failing,
      load: async () => ({
        settings: DEFAULT_SETTINGS,
        source: "defaults",
        issue: { code: "malformed", preservedAs: SENTINELS[2], detail: path },
        writable: true,
      }),
    });
    expectClean(textOf({ loadIssue: recovered.loadIssue!.code }));
    expectClean(textOf({ loadIssue: recovered.loadIssue as never }));
  });

  it("is the number of a session", () => {
    expect(textOf({ status: { ...RUNNING, sessionId: 987654 } })).not.toContain(
      "987654",
    );
  });
});
