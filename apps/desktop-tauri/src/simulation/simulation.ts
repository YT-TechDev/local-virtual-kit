import type { Settings, TrackingMode } from "../settings/types";

/**
 * Runtime state of the simulated tracking session. It lives only in memory:
 * it is not part of Settings and is never persisted or restored.
 */
export interface SimulationState {
  readonly running: boolean;
}

export type SimulationAction =
  | { readonly type: "start" }
  | { readonly type: "stop" };

export const INITIAL_SIMULATION: SimulationState = Object.freeze({
  running: false,
});

export function simulationReducer(
  state: SimulationState,
  action: SimulationAction,
): SimulationState {
  switch (action.type) {
    case "start":
      return state.running ? state : { running: true };
    case "stop":
      return state.running ? { running: false } : state;
  }
}

/** The tracking mode can only change while the simulation is stopped. */
export function canChangeTrackingMode(state: SimulationState): boolean {
  return !state.running;
}

/**
 * Returns settings with the new tracking mode, or the same object when the
 * change is not allowed (simulation running) or nothing changes.
 */
export function withTrackingMode(
  settings: Settings,
  mode: TrackingMode,
  state: SimulationState,
): Settings {
  if (!canChangeTrackingMode(state) || settings.tracking.mode === mode)
    return settings;
  return { ...settings, tracking: { ...settings.tracking, mode } };
}

/** Which simulated signals are active for a mode while running. */
export function activeSignals(state: SimulationState, mode: TrackingMode) {
  return {
    head: state.running,
    expression: state.running,
    arms: state.running && mode === "faceUpperBody",
  } as const;
}
