import { createContext, useContext, type Dispatch } from "react";
import type {
  NativeSession,
  NativeSessionStatus,
} from "../runtime/nativeSession";
import type { RuntimeSource, ShownSource } from "../runtime/runtimeSource";
import type { LoadIssue, SettingsAdapterKind } from "../settings/adapter";
import type { PersistenceState } from "../settings/persistence";
import type { Settings } from "../settings/types";
import type { FpsStore } from "../simulation/fpsStore";
import type {
  SimulationAction,
  SimulationState,
} from "../simulation/simulation";
import type { Category, Page } from "./navigation";

export interface ViewState {
  readonly angle: number;
  readonly zoom: number;
}

export interface StudioContextValue {
  readonly settings: Settings;
  readonly updateSettings: (recipe: (current: Settings) => Settings) => void;
  readonly persistence: PersistenceState;
  readonly loadIssue: LoadIssue | null;
  readonly adapterKind: SettingsAdapterKind;
  readonly settingsWritable: boolean;
  readonly simulation: SimulationState;
  readonly dispatchSimulation: Dispatch<SimulationAction>;
  /**
   * The source to show and control: the selection (in memory only, never
   * persisted), or Native Core while a session of it exists or may exist.
   */
  readonly source: ShownSource;
  readonly selectSource: (next: RuntimeSource) => void;
  readonly native: NativeSession;
  /** The whole Native Core state; decides what is locked or allowed. */
  readonly nativeStatus: NativeSessionStatus;
  /** The part of it that concerns the shown source, for display. */
  readonly sourceStatus: NativeSessionStatus;
  /**
   * Whether the next Native Core session opens the OBS output (in memory
   * only, never persisted). What the output does is in the native status.
   */
  readonly obsOutput: boolean;
  readonly selectObsOutput: (next: boolean) => void;
  readonly fpsStore: FpsStore;
  readonly view: ViewState;
  readonly setView: (recipe: (current: ViewState) => ViewState) => void;
  readonly navigate: (page: Page, category?: Category) => void;
  readonly requestReset: () => void;
}

export const StudioContext = createContext<StudioContextValue | null>(null);

export function useStudio(): StudioContextValue {
  const value = useContext(StudioContext);
  if (!value) throw new Error("useStudio must be used inside StudioContext");
  return value;
}
