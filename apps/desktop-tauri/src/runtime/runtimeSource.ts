import type { TrackingMode } from "../settings/types";
import { activeSignals, type SimulationState } from "../simulation/simulation";
import type { NativeRoute } from "./nativeRuntime";
import {
  engagedRoute,
  isNativeEngaged,
  isRouteSupported,
  type NativeSessionStatus,
} from "./nativeSession";

/**
 * Where avatar motion comes from. Kept only in memory: every launch starts
 * with the simulation, and Native Core runs only after an explicit Start.
 * Selecting a source never starts a process or opens a camera.
 */
export const RUNTIME_SOURCES = [
  "simulation",
  "nativeDummy",
  "nativeCamera",
  "nativeCameraUpperBody",
] as const;
export type RuntimeSource = (typeof RUNTIME_SOURCES)[number];

export const DEFAULT_RUNTIME_SOURCE: RuntimeSource = "simulation";

/**
 * What the Studio shows. `nativeUnknown`: a Native Core session may exist,
 * but which route it runs is not known (yet). It is never a selection.
 */
export type ShownSource = RuntimeSource | "nativeUnknown";

const SOURCE_ROUTES = {
  simulation: null,
  nativeDummy: "dummy",
  nativeCamera: "camera",
  nativeCameraUpperBody: "cameraUpperBody",
  nativeUnknown: null,
} as const satisfies Record<ShownSource, NativeRoute | null>;

const ROUTE_SOURCES = {
  dummy: "nativeDummy",
  camera: "nativeCamera",
  cameraUpperBody: "nativeCameraUpperBody",
} as const satisfies Record<NativeRoute, RuntimeSource>;

/** The Native Core route of a source; null for every other source. */
export function sourceRoute(source: ShownSource): NativeRoute | null {
  return SOURCE_ROUTES[source];
}

/** The source that runs a Native Core route. */
export function routeSource(route: NativeRoute): RuntimeSource {
  return ROUTE_SOURCES[route];
}

/** True while the shown source has an active (or unsettled) session. */
export function isSessionActive(
  source: ShownSource,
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

/** Whether a source can run here at all, regardless of active sessions. */
export function isSourceAvailable(
  source: RuntimeSource,
  native: NativeSessionStatus,
): boolean {
  const route = sourceRoute(source);
  return (
    route === null || (native.available && isRouteSupported(native, route))
  );
}

/**
 * The source the Studio shows and controls. An engaged Native Core session,
 * including one whose state is uncertain or one found after the webview was
 * reloaded, always shows as Native Core with the route that is known for it:
 * its Stop stays reachable and the simulation cannot be started over it.
 */
export function effectiveRuntimeSource(
  selected: RuntimeSource,
  native: NativeSessionStatus,
): ShownSource {
  if (!native.available || !isNativeEngaged(native)) return selected;
  const route = engagedRoute(native);
  return route === null ? "nativeUnknown" : routeSource(route);
}

/**
 * The Native Core status as far as it concerns the shown source: the outcome
 * of an ended session or refused start of another route is left out.
 */
export function nativeStatusForSource(
  source: ShownSource,
  native: NativeSessionStatus,
): NativeSessionStatus {
  const route = sourceRoute(source);
  if (route === null || native.route === null || native.route === route) {
    return native;
  }
  if (isNativeEngaged(native)) return native;
  return {
    ...native,
    phase: "idle",
    route: null,
    requestedCapture: null,
    sessionId: null,
    helperSession: null,
    // Not engaged, so nothing listens: at most a refused start is left out.
    obsPhase: "disabled",
    error: null,
    exitCode: null,
  };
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
  return isSourceAvailable(next, native) ? next : current;
}

/** Which signals drive the avatar for the shown source. */
export function sourceSignals(
  source: ShownSource,
  simulation: SimulationState,
  native: NativeSessionStatus,
  mode: TrackingMode,
): { head: boolean; expression: boolean; arms: boolean } {
  if (source === "simulation") return activeSignals(simulation, mode);
  // With a camera, receiving a frame does not mean that a face is tracked.
  const face =
    native.receiving &&
    (source === "nativeDummy" || native.tracking === "tracking");
  // Independent of the face, and only ever true for the upper-body route: the
  // others have no upper body, whatever the tracking mode of the simulation.
  const arms =
    native.upperBody === "observed" || native.upperBody === "partial";
  return { head: face, expression: face, arms };
}
