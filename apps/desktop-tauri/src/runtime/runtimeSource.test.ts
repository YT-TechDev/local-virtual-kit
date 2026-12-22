import { describe, expect, it } from "vitest";
import {
  INITIAL_SIMULATION,
  simulationReducer,
} from "../simulation/simulation";
import { createNativeSession, type NativeSessionStatus } from "./nativeSession";
import {
  DEFAULT_RUNTIME_SOURCE,
  canChangeSource,
  canStartSimulation,
  effectiveRuntimeSource,
  isSessionActive,
  selectRuntimeSource,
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
    for (const patch of [
      { uncertain: true },
      { phase: "running" as const, receiving: true },
      { phase: "error" as const, cleanupPending: true },
      { busy: "stop" as const },
    ]) {
      // Found after a reload, the selection is still the default; Stop must
      // stay reachable all the same.
      expect(effectiveRuntimeSource("simulation", native(patch))).toBe(
        "nativeDummy",
      );
      expect(canStartSimulation(INITIAL_SIMULATION, native(patch))).toBe(false);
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
    // Native v1 never drives the upper body, whatever the tracking mode.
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
});
