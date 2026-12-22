import { describe, expect, it } from "vitest";
import {
  INITIAL_SIMULATION,
  simulationReducer,
} from "../simulation/simulation";
import { createNativeSession, type NativeSessionStatus } from "./nativeSession";
import {
  DEFAULT_RUNTIME_SOURCE,
  RUNTIME_SOURCES,
  canChangeSource,
  canStartSimulation,
  effectiveRuntimeSource,
  isSessionActive,
  nativeStatusForSource,
  selectRuntimeSource,
  sourceRoute,
  sourceSignals,
} from "./runtimeSource";

const idleNative = (available = true): NativeSessionStatus => ({
  ...createNativeSession(null).getStatus(),
  available,
});
const native = (patch: Partial<NativeSessionStatus>): NativeSessionStatus => ({
  ...idleNative(),
  ...patch,
});
const simulating = simulationReducer(INITIAL_SIMULATION, { type: "start" });

describe("runtime source", () => {
  it("defaults to the simulation", () => {
    expect(DEFAULT_RUNTIME_SOURCE).toBe("simulation");
  });

  it("changes only while no session is active", () => {
    expect(
      selectRuntimeSource(
        "simulation",
        "nativeDummy",
        INITIAL_SIMULATION,
        idleNative(),
      ),
    ).toBe("nativeDummy");
    expect(
      selectRuntimeSource(
        "simulation",
        "nativeDummy",
        simulating,
        idleNative(),
      ),
    ).toBe("simulation");
    for (const patch of [
      { busy: "start" as const },
      { phase: "starting" as const },
      { phase: "running" as const, receiving: true },
      { phase: "stopping" as const },
      { phase: "error" as const, cleanupPending: true },
      // A start or stop whose result was lost: a session may exist.
      { uncertain: true },
      { phase: "stopped" as const, uncertain: true },
      // A backend operation is still pending.
      { phase: "idle" as const, uncertain: true, operationPending: true },
    ]) {
      expect(canChangeSource(INITIAL_SIMULATION, native(patch))).toBe(false);
      expect(
        selectRuntimeSource(
          "nativeDummy",
          "simulation",
          INITIAL_SIMULATION,
          native(patch),
        ),
      ).toBe("nativeDummy");
    }
    // A finished or failed session no longer blocks the change.
    for (const phase of ["stopped", "error", "idle"] as const) {
      expect(canChangeSource(INITIAL_SIMULATION, native({ phase }))).toBe(true);
    }
  });

  it("shows and controls Native Core while a session may exist", () => {
    for (const [route, expected] of [
      ["dummy", "nativeDummy"],
      ["camera", "nativeCamera"],
    ] as const) {
      for (const patch of [
        { uncertain: true, requestedRoute: route },
        { uncertain: true, phase: "running" as const, route },
        { phase: "running" as const, receiving: true, route },
        { phase: "error" as const, cleanupPending: true, route },
        { busy: "start" as const, requestedRoute: route },
        { busy: "stop" as const, phase: "running" as const, route },
      ]) {
        // Found after a reload, the selection is still the default; Stop must
        // stay reachable all the same. A selection never relabels a session.
        for (const selected of RUNTIME_SOURCES) {
          expect(effectiveRuntimeSource(selected, native(patch))).toBe(
            expected,
          );
        }
        expect(canStartSimulation(INITIAL_SIMULATION, native(patch))).toBe(
          false,
        );
      }
    }
    for (const phase of ["idle", "stopped", "error"] as const) {
      expect(effectiveRuntimeSource("simulation", native({ phase }))).toBe(
        "simulation",
      );
      expect(effectiveRuntimeSource("nativeDummy", native({ phase }))).toBe(
        "nativeDummy",
      );
    }
    expect(canStartSimulation(INITIAL_SIMULATION, idleNative())).toBe(true);
    expect(canStartSimulation(simulating, idleNative())).toBe(false);
    // The browser preview has no Native Core and keeps its selection.
    expect(
      effectiveRuntimeSource(
        "simulation",
        createNativeSession(null).getStatus(),
      ),
    ).toBe("simulation");
    expect(
      canStartSimulation(
        INITIAL_SIMULATION,
        createNativeSession(null).getStatus(),
      ),
    ).toBe(true);
  });

  it("claims no route while it is unknown", () => {
    for (const patch of [
      { uncertain: true },
      { uncertain: true, busy: "stop" as const },
      // The latest session ended; what is pending now is not known.
      { uncertain: true, phase: "stopped" as const, route: "dummy" as const },
    ]) {
      for (const selected of RUNTIME_SOURCES) {
        expect(effectiveRuntimeSource(selected, native(patch))).toBe(
          "nativeUnknown",
        );
      }
      expect(canStartSimulation(INITIAL_SIMULATION, native(patch))).toBe(false);
      expect(
        isSessionActive("nativeUnknown", INITIAL_SIMULATION, native(patch)),
      ).toBe(true);
    }
    expect(RUNTIME_SOURCES).not.toContain("nativeUnknown");
    expect(sourceRoute("nativeUnknown")).toBeNull();
    expect(sourceRoute("simulation")).toBeNull();
    expect(sourceRoute("nativeDummy")).toBe("dummy");
    expect(sourceRoute("nativeCamera")).toBe("camera");
  });

  it("selects the camera only where the backend supports it", () => {
    const select = (patch: Partial<NativeSessionStatus>) =>
      selectRuntimeSource(
        "simulation",
        "nativeCamera",
        INITIAL_SIMULATION,
        native(patch),
      );
    expect(select({ cameraSupported: true })).toBe("nativeCamera");
    expect(select({ cameraSupported: false })).toBe("simulation");
    // Not known yet, and outside the desktop app.
    expect(select({ cameraSupported: null })).toBe("simulation");
    expect(select({ cameraSupported: true, available: false })).toBe(
      "simulation",
    );
    // Never while another session runs.
    expect(
      select({ cameraSupported: true, phase: "running", route: "dummy" }),
    ).toBe("simulation");
    expect(
      selectRuntimeSource(
        "simulation",
        "nativeCamera",
        simulating,
        native({ cameraSupported: true }),
      ),
    ).toBe("simulation");
  });

  it("shows a source only the outcome of its own session", () => {
    const failed = native({
      phase: "error",
      route: "camera",
      error: "pythonNotConfigured",
      sessionId: 2,
      exitCode: 1,
    });
    expect(nativeStatusForSource("nativeCamera", failed)).toBe(failed);
    expect(nativeStatusForSource("nativeDummy", failed)).toMatchObject({
      phase: "idle",
      route: null,
      error: null,
      exitCode: null,
      sessionId: null,
    });
    // Whatever may still run is never hidden.
    const unresolved = { ...failed, cleanupPending: true };
    expect(nativeStatusForSource("nativeDummy", unresolved)).toBe(unresolved);
  });

  it("never selects Native Core outside the desktop app", () => {
    expect(
      selectRuntimeSource(
        "simulation",
        "nativeDummy",
        INITIAL_SIMULATION,
        idleNative(false),
      ),
    ).toBe("simulation");
  });

  it("tracks activity of the selected source only", () => {
    const live = native({ phase: "running", receiving: true });
    expect(isSessionActive("simulation", simulating, idleNative())).toBe(true);
    expect(isSessionActive("simulation", INITIAL_SIMULATION, live)).toBe(false);
    expect(isSessionActive("nativeDummy", INITIAL_SIMULATION, live)).toBe(true);
    expect(isSessionActive("nativeDummy", simulating, idleNative())).toBe(
      false,
    );
  });

  it("keeps simulation and native signals separate", () => {
    const live = native({ phase: "running", receiving: true });
    expect(
      sourceSignals("simulation", simulating, live, "faceUpperBody"),
    ).toEqual({ head: true, expression: true, arms: true });
    expect(
      sourceSignals("simulation", INITIAL_SIMULATION, live, "face"),
    ).toEqual({ head: false, expression: false, arms: false });
    // A v1 session never drives the upper body, whatever the tracking mode.
    expect(
      sourceSignals("nativeDummy", simulating, live, "faceUpperBody"),
    ).toEqual({ head: true, expression: true, arms: false });
    expect(
      sourceSignals(
        "nativeDummy",
        simulating,
        native({ phase: "starting" }),
        "face",
      ),
    ).toEqual({ head: false, expression: false, arms: false });
  });

  it("counts camera signals only while a face is tracked", () => {
    const received = (tracking: NativeSessionStatus["tracking"]) =>
      sourceSignals(
        "nativeCamera",
        simulating,
        native({
          phase: "running",
          route: "camera",
          receiving: tracking !== null,
          tracking,
        }),
        "faceUpperBody",
      );
    const none = { head: false, expression: false, arms: false };
    expect(received("tracking")).toEqual({
      head: true,
      expression: true,
      arms: false,
    });
    expect(received("lost")).toEqual(none);
    expect(received("not_started")).toEqual(none);
    expect(received(null)).toEqual(none);
  });

  it("counts the upper body only while it is tracked, whatever the face", () => {
    const arms = (
      upperBody: NativeSessionStatus["upperBody"],
      tracking: NativeSessionStatus["tracking"],
    ) =>
      sourceSignals(
        "nativeCamera",
        INITIAL_SIMULATION,
        native({
          phase: "running",
          route: "camera",
          receiving: true,
          tracking,
          upperBody,
        }),
        "faceUpperBody",
      );
    for (const state of ["observed", "partial"] as const) {
      expect(arms(state, "lost")).toEqual({
        head: false,
        expression: false,
        arms: true,
      });
    }
    for (const state of [
      null,
      "no_detection",
      "unobserved",
      "unavailable",
      "failed",
    ] as const) {
      expect(arms(state, "tracking")).toEqual({
        head: true,
        expression: true,
        arms: false,
      });
    }
  });
});
