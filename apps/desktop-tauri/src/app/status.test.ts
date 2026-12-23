import { describe, expect, it } from "vitest";
import { en } from "../i18n/resources/en";
import {
  NATIVE_CONTAINMENTS,
  NATIVE_ERROR_CODES,
  NATIVE_PHASES,
} from "../runtime/nativeRuntime";
import {
  createNativeSession,
  type NativeSessionStatus,
} from "../runtime/nativeSession";
import { RUNTIME_SOURCES } from "../runtime/runtimeSource";
import { BACKEND_ERROR_CODES, LOAD_ISSUE_CODES } from "../settings/adapter";
import {
  containmentKey,
  errorMessageKey,
  faceTrackingKey,
  isCameraSource,
  loadIssueMessageKey,
  nativeErrorKey,
  nativeFramesKey,
  nativeIssueKey,
  nativeLiveKey,
  nativeStatusKey,
  nativeTone,
  persistenceStatus,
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
