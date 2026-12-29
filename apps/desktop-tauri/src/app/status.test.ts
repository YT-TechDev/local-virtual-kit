import { describe, expect, it } from "vitest";
import { en } from "../i18n/resources/en";
import { ja } from "../i18n/resources/ja";
import {
  NATIVE_CONTAINMENTS,
  NATIVE_ERROR_CODES,
  NATIVE_PHASES,
  OBS_OUTPUT_PHASES,
} from "../runtime/nativeRuntime";
import {
  createNativeSession,
  isNativeEngaged,
  type NativeSessionStatus,
} from "../runtime/nativeSession";
import { RUNTIME_SOURCES } from "../runtime/runtimeSource";
import { BACKEND_ERROR_CODES, LOAD_ISSUE_CODES } from "../settings/adapter";
import {
  containmentKey,
  copyResultKey,
  errorMessageKey,
  faceTrackingKey,
  frameReception,
  isCameraSource,
  loadIssueMessageKey,
  nativeCleanupHintKey,
  nativeErrorKey,
  nativeFramesKey,
  nativeIssueKey,
  nativeLiveKey,
  nativeStatusKey,
  nativeTone,
  obsOutputKey,
  openResultKey,
  obsOutputTone,
  persistenceStatus,
  previewBadgeKey,
  refreshOutcomeKey,
  reportBasisKey,
  sourceInputKey,
  sourceLabelKey,
  sourceNoticeKey,
  sourceTrackingKey,
  upperBodyKey,
} from "./status";

const nativeStatus = (
  patch: Partial<NativeSessionStatus>,
): NativeSessionStatus => ({
  ...createNativeSession(null).getStatus(),
  available: true,
  ...patch,
});

describe("native runtime status", () => {
  it("has a translation for every phase, error, containment and source", () => {
    for (const phase of NATIVE_PHASES) {
      expect(en[nativeStatusKey(nativeStatus({ phase }))]).toBeTruthy();
    }
    for (const code of NATIVE_ERROR_CODES) {
      expect(en[nativeErrorKey(code)]).toBeTruthy();
    }
    for (const containment of NATIVE_CONTAINMENTS) {
      expect(en[containmentKey(containment)]).toBeTruthy();
    }
    const outputs = [...OBS_OUTPUT_PHASES, "confirming"] as const;
    const labelsOfOutput = outputs.map((state) => en[obsOutputKey(state)]);
    expect(new Set(labelsOfOutput).size).toBe(outputs.length);
    for (const source of [...RUNTIME_SOURCES, "nativeUnknown"] as const) {
      expect(en[sourceLabelKey(source)]).toBeTruthy();
      expect(en[sourceInputKey(source)]).toBeTruthy();
      expect(en[sourceNoticeKey(source)]).toBeTruthy();
    }
    // An unknown route is labelled as neither route.
    const labels = [...RUNTIME_SOURCES, "nativeUnknown" as const].map(
      (source) => en[sourceLabelKey(source)],
    );
    expect(new Set(labels).size).toBe(labels.length);
  });

  it("names what the route tracks, not what the settings say", () => {
    expect(sourceTrackingKey("nativeDummy")).toBe("nativeFaceOnly");
    expect(sourceTrackingKey("nativeCamera")).toBe("nativeFaceOnly");
    expect(sourceTrackingKey("nativeCameraUpperBody")).toBe(
      "nativeFaceAndUpperBody",
    );
    // An unknown route claims nothing.
    expect(sourceTrackingKey("nativeUnknown")).toBe("nativeChecking");
    expect(
      [...RUNTIME_SOURCES, "nativeUnknown" as const].filter(isCameraSource),
    ).toEqual(["nativeCamera", "nativeCameraUpperBody"]);
  });

  it("shows pending start and stop before the backend answers", () => {
    expect(nativeStatusKey(nativeStatus({ busy: "start" }))).toBe(
      "nativeStarting",
    );
    expect(
      nativeStatusKey(nativeStatus({ busy: "stop", phase: "running" })),
    ).toBe("nativeStopping");
  });

  it("distinguishes process start from frame reception", () => {
    expect(nativeFramesKey(nativeStatus({ phase: "starting" }))).toBe(
      "nativeWaiting",
    );
    expect(
      nativeFramesKey(nativeStatus({ phase: "running", receiving: true })),
    ).toBe("nativeReceiving");
    expect(nativeFramesKey(nativeStatus({ phase: "running" }))).toBe(
      "nativeNotReceiving",
    );
    expect(nativeTone(nativeStatus({ phase: "starting" }))).toBe("neutral");
    expect(nativeTone(nativeStatus({ receiving: true }))).toBe("ok");
  });

  it("tells the reasons for missing frames apart", () => {
    const cases = [
      [{ phase: "running", receiving: true }, "fresh"],
      [{ busy: "start", phase: "stopped" }, "waiting"],
      [{ phase: "starting" }, "waiting"],
      [{ phase: "running" }, "expired"],
      // The process is not said to have stopped while its answer is missing.
      [{ phase: "running", answerOverdue: true }, "expired"],
      [{ phase: "running", busy: "stop" }, "expired"],
      [{ phase: "running", ipcError: "ipcFailed" }, "noAnswer"],
      [{ uncertain: true, ipcError: "invalidResponse" }, "noAnswer"],
      [{ uncertain: true }, "unknown"],
      [{ phase: "running", uncertain: true }, "unknown"],
      [{ phase: "idle" }, "notRunning"],
      [{ phase: "stopped" }, "notRunning"],
      // Its end is still awaited, so it is not "no session running".
      [{ phase: "stopping" }, "expired"],
      [{ phase: "error", error: "unexpectedExit" }, "notRunning"],
      [{ phase: "stopped", ipcError: "ipcFailed" }, "notRunning"],
    ] as const satisfies readonly (readonly [
      Partial<NativeSessionStatus>,
      string,
    ])[];
    const texts = new Map<string, string>();
    for (const [patch, reception] of cases) {
      const status = nativeStatus(patch);
      expect(frameReception(status), JSON.stringify(patch)).toBe(reception);
      texts.set(reception, en[nativeFramesKey(status)]);
    }
    expect(new Set(texts.values()).size).toBe(6);
  });

  describe("while the end of a session is not confirmed", () => {
    const UNRESOLVED = [
      { phase: "error", error: "terminationUnconfirmed" },
      { phase: "error", error: "previousSessionUnresolved" },
      { phase: "error", error: "obsCleanupUnresolved" },
      // Whatever else is reported with it.
      { phase: "error", error: "unexpectedExit" },
      { phase: "stopped" },
      { phase: "idle" },
    ] as const satisfies readonly Partial<NativeSessionStatus>[];

    it.each(UNRESOLVED)("does not take it for ended: %j", (patch) => {
      const status = nativeStatus({ ...patch, cleanupPending: true });
      expect(frameReception(status)).toBe("expired");
      for (const text of [en, ja]) {
        expect(text[nativeFramesKey(status)]).toBe(text.nativeNotReceiving);
      }
      // Trying to stop it again does not change that.
      expect(frameReception({ ...status, busy: "stop" })).toBe("expired");
    });

    it.each([...UNRESOLVED, { phase: "stopping" } as const])(
      "tells an IPC failure and an unknown state apart: %j",
      (patch) => {
        const status = nativeStatus({ ...patch, cleanupPending: true });
        const reception = (more: Partial<NativeSessionStatus>) =>
          frameReception({ ...status, ...more });
        expect(reception({ ipcError: "ipcFailed" })).toBe("noAnswer");
        expect(reception({ uncertain: true })).toBe("unknown");
        expect(reception({ uncertain: true, operationPending: true })).toBe(
          "unknown",
        );
      },
    );

    it.each(UNRESOLVED)("is over once it is confirmed: %j", (patch) => {
      const status = nativeStatus({ ...patch, cleanupPending: false });
      expect(frameReception(status)).toBe("notRunning");
      expect(nativeFramesKey(status)).toBe("nativeFramesNone");
    });

    it("never calls an engaged session not running", () => {
      for (const phase of NATIVE_PHASES) {
        for (const cleanupPending of [false, true]) {
          for (const uncertain of [false, true]) {
            for (const busy of [null, "start", "stop"] as const) {
              for (const ipcError of [null, "ipcFailed"] as const) {
                const status = nativeStatus({
                  phase,
                  cleanupPending,
                  uncertain,
                  busy,
                  ipcError,
                });
                expect(
                  frameReception(status) === "notRunning",
                  JSON.stringify(status),
                ).toBe(!isNativeEngaged(status));
              }
            }
          }
        }
      }
    });

    it("keeps following a frame that is still fresh during a stop", () => {
      const stopping = { busy: "stop", phase: "running" } as const;
      expect(
        frameReception(nativeStatus({ ...stopping, receiving: true })),
      ).toBe("fresh");
      expect(frameReception(nativeStatus(stopping))).toBe("expired");
    });
  });

  it("says in the preview why nothing moves, or what still does", () => {
    const badge = (
      patch: Partial<NativeSessionStatus>,
      signals = { head: false, arms: false },
    ) =>
      previewBadgeKey(
        "nativeCameraUpperBody",
        nativeStatus({ phase: "running", route: "cameraUpperBody", ...patch }),
        signals,
      );
    const tracked = { receiving: true, tracking: "tracking" } as const;
    expect(badge(tracked, { head: true, arms: false })).toBe("faceTracked");
    expect(badge({ receiving: true, tracking: "lost" })).toBe("faceNotTracked");
    // Not "running" alone, and not "stopped".
    expect(badge({})).toBe("nativeNotReceiving");
    expect(badge({ ipcError: "ipcFailed" })).toBe("nativeFramesNoAnswer");
    // The face is stale, the upper body is not: that is what is live.
    for (const [upperBody, key] of [
      ["observed", "upperBodyTracked"],
      ["partial", "upperBodyPartial"],
    ] as const) {
      expect(badge({ upperBody }, { head: false, arms: true })).toBe(key);
    }
    expect(badge({ phase: "starting" })).toBe("nativeStarting");
    expect(badge({ busy: "stop" })).toBe("nativeStopping");
    expect(badge({ uncertain: true })).toBe("nativeChecking");
    expect(badge({ phase: "stopping" })).toBe("nativeStopping");
    expect(badge({ phase: "stopped" })).toBe("nativeStopped");
    expect(badge({ phase: "error", error: "unexpectedExit" })).toBe(
      "nativeError",
    );
    // An unconfirmed end is still an error, but never "stopped".
    const unconfirmed = { cleanupPending: true } as const;
    expect(
      badge({
        ...unconfirmed,
        phase: "error",
        error: "terminationUnconfirmed",
      }),
    ).toBe("nativeError");
    expect(badge({ ...unconfirmed, phase: "stopped" })).toBe(
      "nativeNotReceiving",
    );
    expect(
      badge({ ...unconfirmed, phase: "error", ipcError: "ipcFailed" }),
    ).toBe("nativeFramesNoAnswer");
  });

  it("has a text of its own for every outcome of a refresh and a copy", () => {
    const refreshes = (
      [
        "applied",
        "superseded",
        "busy",
        "unavailable",
        "ipcFailed",
        "invalidResponse",
      ] as const
    ).map((outcome) => en[refreshOutcomeKey(outcome)]);
    expect(new Set(refreshes).size).toBe(6);
    expect(refreshes.filter((text) => /^Refreshed/.test(text))).toEqual([
      en.refreshApplied,
    ]);
    const copies = (
      ["pending", "copied", "failed", "unavailable"] as const
    ).map((result) => en[copyResultKey(result)]);
    expect(new Set(copies).size).toBe(4);
    const openings = (["pending", "requested", "failed"] as const).map(
      (result) => en[openResultKey(result)],
    );
    expect(new Set(openings).size).toBe(3);
    const bases = (["current", "lastReported", "unknown"] as const).map(
      (basis) => en[reportBasisKey(basis)],
    );
    expect(new Set(bases).size).toBe(3);
  });

  it("distinguishes frame reception from a tracked face", () => {
    const receiving = (tracking: NativeSessionStatus["tracking"]) =>
      nativeStatus({
        phase: "running",
        route: "camera",
        receiving: true,
        tracking,
      });
    expect(faceTrackingKey(receiving("tracking"))).toBe("faceTracked");
    expect(faceTrackingKey(receiving("lost"))).toBe("faceNotTracked");
    expect(faceTrackingKey(receiving("not_started"))).toBe("faceNotTracked");
    expect(faceTrackingKey(nativeStatus({ phase: "running" }))).toBe(
      "faceNoFrames",
    );
    expect(nativeFramesKey(receiving("lost"))).toBe("nativeReceiving");
    expect(nativeTone(receiving("tracking"))).toBe("ok");
    expect(nativeTone(receiving("lost"))).toBe("neutral");
  });

  it("describes the upper body apart from the face", () => {
    const states = [
      null,
      "observed",
      "partial",
      "no_detection",
      "unobserved",
      "unavailable",
      "failed",
    ] as const;
    const texts = states.map(
      (upperBody) =>
        en[upperBodyKey("nativeCamera", nativeStatus({ upperBody }))],
    );
    expect(new Set(texts).size).toBe(states.length);
    // Only the face routes can never have one; the others have none yet.
    const without = nativeStatus({ receiving: true });
    for (const source of ["nativeDummy", "nativeCamera"] as const) {
      expect(upperBodyKey(source, without)).toBe("nativeUpperBodyUnavailable");
    }
    for (const source of ["nativeCameraUpperBody", "nativeUnknown"] as const) {
      expect(upperBodyKey(source, without)).toBe("upperBodyNoData");
    }
    // The headline names what moves the avatar.
    const status = nativeStatus({
      receiving: true,
      tracking: "lost",
      upperBody: "partial",
    });
    const key = (head: boolean, arms: boolean) =>
      nativeLiveKey("nativeCameraUpperBody", status, { head, arms });
    expect(key(false, true)).toBe("upperBodyPartial");
    expect(key(false, false)).toBe("faceNotTracked");
    expect(
      nativeLiveKey("nativeDummy", status, { head: true, arms: true }),
    ).toBe("nativeLive");
  });

  it("rates an upper-body session by whatever is tracked", () => {
    const tone = (
      tracking: NativeSessionStatus["tracking"],
      upperBody: NativeSessionStatus["upperBody"],
    ) =>
      nativeTone(
        nativeStatus({
          phase: "running",
          route: "cameraUpperBody",
          receiving: true,
          tracking,
          upperBody,
        }),
      );
    expect(tone("tracking", "no_detection")).toBe("ok");
    expect(tone("lost", "partial")).toBe("ok");
    expect(tone("lost", "no_detection")).toBe("neutral");
    expect(tone("lost", null)).toBe("neutral");
    // Permanent for the session, so never shown as fine.
    expect(tone("tracking", "failed")).toBe("warning");
  });

  it("explains a camera start that failed in Native Core", () => {
    expect(
      nativeIssueKey(nativeStatus({ error: "startupExit", route: "camera" })),
    ).toBe("nativeErrorCameraStartupExit");
    expect(
      nativeIssueKey(nativeStatus({ error: "startupExit", route: "dummy" })),
    ).toBe("nativeErrorStartupExit");
    expect(
      nativeIssueKey(
        nativeStatus({ error: "startupExit", route: "cameraUpperBody" }),
      ),
    ).toBe("nativeErrorUpperBodyStartupExit");
    // The dummy route has no such requirements, so its texts name none.
    expect(en.nativeErrorStartupExit).not.toMatch(/camera|MediaPipe|OpenCV/);
  });

  it("reports problems honestly, most important first", () => {
    expect(nativeIssueKey(nativeStatus({}))).toBeNull();
    expect(nativeIssueKey(nativeStatus({ noFrameWarning: true }))).toBe(
      "nativeNoFrame",
    );
    expect(nativeIssueKey(nativeStatus({ cleanupPending: true }))).toBe(
      "nativeCleanupPending",
    );
    expect(
      nativeIssueKey(
        nativeStatus({ cleanupPending: true, error: "terminationUnconfirmed" }),
      ),
    ).toBe("nativeErrorTerminationUnconfirmed");
    expect(
      nativeIssueKey(
        nativeStatus({ error: "unexpectedExit", ipcError: "ipcFailed" }),
      ),
    ).toBe("errorIpcFailed");
    expect(nativeTone(nativeStatus({ error: "startupExit" }))).toBe("warning");
    expect(nativeIssueKey(nativeStatus({ shuttingDown: true }))).toBe(
      "nativeShuttingDown",
    );
  });

  it("reports an output that ended or refuses clients in a live session", () => {
    const live = { phase: "running", receiving: true } as const;
    const ended = nativeStatus({ ...live, obsPhase: "failed" });
    expect(nativeIssueKey(ended)).toBe("obsEnded");
    expect(nativeTone(ended)).toBe("warning");
    const refusing = nativeStatus({
      ...live,
      obsPhase: "listening",
      obsAcceptFailing: true,
    });
    expect(nativeIssueKey(refusing)).toBe("obsAcceptFailing");
    // A refused start names its own reason.
    expect(
      nativeIssueKey(
        nativeStatus({ error: "obsPortInUse", obsPhase: "failed" }),
      ),
    ).toBe("nativeErrorObsPortInUse");
    expect(obsOutputTone("listening")).toBe("ok");
    expect(obsOutputTone("confirming")).toBe("neutral");
    expect(obsOutputTone("failed")).toBe("warning");
    expect(obsOutputTone("cleanupUnresolved")).toBe("warning");
  });

  it("mentions an unconfirmed end next to an error that does not", () => {
    const hint = (patch: Partial<NativeSessionStatus>) =>
      nativeCleanupHintKey(nativeStatus({ cleanupPending: true, ...patch }));
    expect(hint({ error: "unexpectedExit" })).toBe("nativeCleanupPending");
    expect(hint({ error: "spawnFailed" })).toBe("nativeCleanupPending");
    // These say so themselves, and so does the issue without an error.
    expect(hint({ error: "terminationUnconfirmed" })).toBeNull();
    expect(hint({ error: "previousSessionUnresolved" })).toBeNull();
    expect(hint({ error: "obsCleanupUnresolved" })).toBeNull();
    expect(hint({ error: null })).toBeNull();
    expect(hint({ error: "unexpectedExit", uncertain: true })).toBeNull();
    expect(hint({ error: "unexpectedExit", cleanupPending: false })).toBeNull();
  });

  it("never presents an uncertain state as stopped or not started", () => {
    for (const phase of ["idle", "stopped", "running"] as const) {
      expect(nativeStatusKey(nativeStatus({ phase, uncertain: true }))).toBe(
        "nativeChecking",
      );
    }
    // A pending start or stop is still shown as such.
    expect(
      nativeStatusKey(nativeStatus({ busy: "stop", uncertain: true })),
    ).toBe("nativeStopping");
    // Before the first answer there is nothing to warn about yet.
    expect(nativeIssueKey(nativeStatus({ uncertain: true }))).toBeNull();
    expect(
      nativeIssueKey(nativeStatus({ uncertain: true, ipcError: "ipcFailed" })),
    ).toBe("nativeUncertain");
    // Pending backend work is explained, not shown as a settled state.
    expect(
      nativeIssueKey(nativeStatus({ uncertain: true, operationPending: true })),
    ).toBe("nativeUncertain");
    expect(
      nativeStatusKey(
        nativeStatus({
          phase: "idle",
          uncertain: true,
          operationPending: true,
        }),
      ),
    ).toBe("nativeChecking");
    expect(
      nativeTone(
        nativeStatus({ uncertain: true, ipcError: "invalidResponse" }),
      ),
    ).toBe("warning");
    expect(en.nativeChecking).toBeTruthy();
    expect(en.nativeUncertain).toBeTruthy();
  });
});

describe("persistence status", () => {
  it("describes the desktop states truthfully", () => {
    expect(persistenceStatus({ kind: "saved" }, "tauri")).toMatchObject({
      key: "saved",
      tone: "ok",
    });
    expect(persistenceStatus({ kind: "saving" }, "tauri")).toMatchObject({
      key: "saving",
    });
    expect(persistenceStatus({ kind: "defaults" }, "tauri")).toMatchObject({
      key: "defaultsInUse",
    });
    expect(
      persistenceStatus({ kind: "error", code: "writeFailed" }, "tauri"),
    ).toEqual({
      key: "saveFailed",
      tone: "warning",
      detailKey: "errorWriteFailed",
    });
    expect(
      persistenceStatus({ kind: "disabled", code: "ipcFailed" }, "tauri"),
    ).toMatchObject({
      key: "saveDisabled",
      tone: "warning",
    });
  });

  it("never reports the browser mock as saved", () => {
    expect(persistenceStatus({ kind: "saved" }, "browserMock").key).toBe(
      "memoryOnly",
    );
    expect(
      persistenceStatus(
        { kind: "error", code: "invalidSettings" },
        "browserMock",
      ).key,
    ).toBe("saveFailed");
  });

  it("has a translation for every machine-readable code", () => {
    for (const code of [
      ...BACKEND_ERROR_CODES,
      "ipcFailed",
      "invalidResponse",
    ] as const) {
      expect(en[errorMessageKey(code)]).toBeTruthy();
    }
    for (const code of LOAD_ISSUE_CODES) {
      expect(en[loadIssueMessageKey(code)]).toBeTruthy();
    }
  });
});
