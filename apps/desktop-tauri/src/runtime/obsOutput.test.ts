import { describe, expect, it } from "vitest";
import { NATIVE_PHASES, OBS_OUTPUT_PHASES } from "./nativeRuntime";
import { createNativeSession, type NativeSessionStatus } from "./nativeSession";
import {
  canChangeObsOutput,
  DEFAULT_OBS_OUTPUT,
  OBS_BROWSER_SOURCE_URL,
  OBS_MOTION_ENDPOINT,
  OBS_SETUP_URL,
  obsOutputState,
  selectObsOutput,
} from "./obsOutput";
import { nativeStatusForSource, RUNTIME_SOURCES } from "./runtimeSource";

const native = (
  patch: Partial<NativeSessionStatus> = {},
): NativeSessionStatus => ({
  ...createNativeSession(null).getStatus(),
  available: true,
  ...patch,
});

describe("choice of the OBS output", () => {
  it("is off by default", () => {
    expect(DEFAULT_OBS_OUTPUT).toBe(false);
  });

  it("exists only for the Native Core sources of the desktop app", () => {
    for (const source of RUNTIME_SOURCES) {
      const possible = source !== "simulation";
      expect(canChangeObsOutput(source, native())).toBe(possible);
      expect(selectObsOutput(false, true, source, native())).toBe(possible);
      expect(canChangeObsOutput(source, native({ available: false }))).toBe(
        false,
      );
    }
    expect(canChangeObsOutput("nativeUnknown", native())).toBe(false);
  });

  it("is locked while a session exists or may exist", () => {
    for (const patch of [
      { busy: "start" },
      { busy: "stop" },
      { phase: "starting" },
      { phase: "running" },
      { phase: "stopping" },
      { phase: "error", cleanupPending: true },
      { uncertain: true },
      { phase: "stopped", uncertain: true, operationPending: true },
    ] as const) {
      for (const current of [true, false]) {
        expect(
          selectObsOutput(current, !current, "nativeDummy", native(patch)),
        ).toBe(current);
      }
    }
    for (const phase of ["idle", "stopped", "error"] as const) {
      expect(canChangeObsOutput("nativeDummy", native({ phase }))).toBe(true);
    }
  });
});

describe("shown state of the OBS output", () => {
  it("is the reported one while the backend state is known", () => {
    for (const obsPhase of OBS_OUTPUT_PHASES) {
      expect(obsOutputState(native({ obsPhase }))).toBe(obsPhase);
    }
    expect(obsOutputState(native({ available: false }))).toBe("disabled");
  });

  it("is never an outdated one", () => {
    for (const obsPhase of OBS_OUTPUT_PHASES) {
      for (const patch of [
        { busy: "start" },
        { busy: "stop" },
        { uncertain: true },
        { ipcError: "ipcFailed" },
        { uncertain: true, operationPending: true, ipcError: "ipcFailed" },
      ] as const) {
        expect(obsOutputState(native({ obsPhase, ...patch }))).toBe(
          "confirming",
        );
      }
      // Only a transition that the backend reports is shown meanwhile.
      const pending = { obsPhase, uncertain: true, operationPending: true };
      const transition = obsPhase === "starting" || obsPhase === "stopping";
      expect(obsOutputState(native(pending))).toBe(
        transition ? obsPhase : "confirming",
      );
    }
  });

  it("leaves out the refused start of another source", () => {
    const refused = native({
      phase: "error",
      route: "camera",
      sessionId: 3,
      error: "obsPortInUse",
      obsPhase: "failed",
    });
    const shown = (source: "nativeCamera" | "nativeDummy") =>
      obsOutputState(nativeStatusForSource(source, refused));
    expect(shown("nativeCamera")).toBe("failed");
    expect(shown("nativeDummy")).toBe("disabled");
  });

  it("covers every phase of the session", () => {
    for (const phase of NATIVE_PHASES) {
      expect(obsOutputState(native({ phase }))).toBe("disabled");
    }
  });
});

describe("addresses of the OBS workflow", () => {
  it("are the fixed local ones", () => {
    expect(OBS_MOTION_ENDPOINT).toBe("ws://127.0.0.1:45731/motion");
    expect(OBS_SETUP_URL).toBe("http://localhost:5173/?source=native");
    expect(OBS_BROWSER_SOURCE_URL).toBe(
      "http://localhost:5173/?mode=obs&source=native",
    );
  });
});
