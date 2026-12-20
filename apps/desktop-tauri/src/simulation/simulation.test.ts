import { describe, expect, it } from "vitest";
import { createTauriSettingsAdapter } from "../settings/tauriAdapter";
import { DEFAULT_SETTINGS } from "../settings/types";
import { createFpsStore } from "./fpsStore";
import {
  INITIAL_SIMULATION,
  activeSignals,
  canChangeTrackingMode,
  simulationReducer,
  withTrackingMode,
} from "./simulation";

const running = simulationReducer(INITIAL_SIMULATION, { type: "start" });

describe("simulation state", () => {
  it("starts stopped and toggles with start/stop", () => {
    expect(INITIAL_SIMULATION.running).toBe(false);
    expect(running.running).toBe(true);
    expect(simulationReducer(running, { type: "stop" }).running).toBe(false);
  });

  it("ignores redundant actions", () => {
    expect(simulationReducer(INITIAL_SIMULATION, { type: "stop" })).toBe(
      INITIAL_SIMULATION,
    );
    expect(simulationReducer(running, { type: "start" })).toBe(running);
  });
});

describe("tracking mode changes", () => {
  it("defaults to Face", () => {
    expect(DEFAULT_SETTINGS.tracking.mode).toBe("face");
  });

  it("are allowed while stopped", () => {
    expect(canChangeTrackingMode(INITIAL_SIMULATION)).toBe(true);
    const next = withTrackingMode(
      DEFAULT_SETTINGS,
      "faceUpperBody",
      INITIAL_SIMULATION,
    );
    expect(next.tracking.mode).toBe("faceUpperBody");
    expect(DEFAULT_SETTINGS.tracking.mode).toBe("face");
  });

  it("are refused while the simulation is running", () => {
    expect(canChangeTrackingMode(running)).toBe(false);
    expect(withTrackingMode(DEFAULT_SETTINGS, "faceUpperBody", running)).toBe(
      DEFAULT_SETTINGS,
    );
  });

  it("return the same object when nothing changes", () => {
    expect(withTrackingMode(DEFAULT_SETTINGS, "face", INITIAL_SIMULATION)).toBe(
      DEFAULT_SETTINGS,
    );
  });
});

describe("simulated signals", () => {
  it("are inactive while stopped", () => {
    expect(activeSignals(INITIAL_SIMULATION, "faceUpperBody")).toEqual({
      head: false,
      expression: false,
      arms: false,
    });
  });

  it("include arms only in Face + Upper Body", () => {
    expect(activeSignals(running, "face").arms).toBe(false);
    expect(activeSignals(running, "faceUpperBody").arms).toBe(true);
  });
});

describe("session state is never persisted", () => {
  it("saves only settings, without simulation state", async () => {
    const sent: unknown[] = [];
    const adapter = createTauriSettingsAdapter(async (_command, args) => {
      sent.push(args);
      return DEFAULT_SETTINGS;
    });
    const settings = withTrackingMode(
      DEFAULT_SETTINGS,
      "faceUpperBody",
      INITIAL_SIMULATION,
    );
    await adapter.save(settings);
    expect(sent).toEqual([{ settings }]);
    expect(JSON.stringify(sent)).not.toMatch(/running/);
  });
});

describe("fps store", () => {
  it("notifies subscribers only on change", () => {
    const store = createFpsStore();
    let calls = 0;
    const unsubscribe = store.subscribe(() => calls++);
    store.set(60);
    store.set(60);
    store.set(0);
    unsubscribe();
    store.set(30);
    expect(calls).toBe(2);
    expect(store.get()).toBe(30);
  });
});
