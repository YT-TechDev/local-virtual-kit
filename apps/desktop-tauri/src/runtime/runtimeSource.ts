import type { TrackingMode } from "../settings/types";
import { activeSignals, type SimulationState } from "../simulation/simulation";
import { isNativeEngaged, type NativeSessionStatus } from "./nativeSession";

/**
 * Where avatar motion comes from. Kept only in memory: every launch starts
 * with the simulation, and Native Core runs only after an explicit Start.
 */
export const RUNTIME_SOURCES = ["simulation", "nativeDummy"] as const;
export type RuntimeSource = (typeof RUNTIME_SOURCES)[number];

export const DEFAULT_RUNTIME_SOURCE: RuntimeSource = "simulation";

/** True while the selected source has an active (or unsettled) session. */
export function isSessionActive(
  source: RuntimeSource,
  simulation: SimulationState,
  native: NativeSessionStatus,
): boolean {
  return source === "simulation" ? simulation.running : isNativeEngaged(native);
}

/**
 * The source can change only while neither the simulation nor a Native Core
 * session is active, so the two never drive the avatar at the same time.
 */
export function canChangeSource(
  simulation: SimulationState,
  native: NativeSessionStatus,
): boolean {
  return !simulation.running && !isNativeEngaged(native);
}

/**
 * The source the Studio shows and controls. An engaged Native Core session,
 * including one whose state is uncertain or one found after the webview was
 * reloaded, always shows as Native Core: its Stop stays reachable and the
 * simulation cannot be started over it.
 */
export function effectiveRuntimeSource(
  selected: RuntimeSource,
  native: NativeSessionStatus,
): RuntimeSource {
  return native.available && isNativeEngaged(native) ? "nativeDummy" : selected;
}

/** The simulation starts only while no Native Core session may exist. */
export function canStartSimulation(
  simulation: SimulationState,
  native: NativeSessionStatus,
): boolean {
  return !simulation.running && !isNativeEngaged(native);
}

/** Returns the next source, or the current one when a change is not allowed. */
export function selectRuntimeSource(
  current: RuntimeSource,
  next: RuntimeSource,
  simulation: SimulationState,
  native: NativeSessionStatus,
): RuntimeSource {
  if (next === current || !canChangeSource(simulation, native)) return current;
  if (next === "nativeDummy" && !native.available) return current;
  return next;
}

/** Which signals drive the avatar for the selected source. */
export function sourceSignals(
  source: RuntimeSource,
  simulation: SimulationState,
  native: NativeSessionStatus,
  mode: TrackingMode,
): { head: boolean; expression: boolean; arms: boolean } {
  if (source === "simulation") return activeSignals(simulation, mode);
  // The Native Core v1 route carries face data only; upper body is never
  // driven from it.
  return { head: native.receiving, expression: native.receiving, arms: false };
}
