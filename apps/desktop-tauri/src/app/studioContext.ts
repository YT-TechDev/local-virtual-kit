import { createContext, useContext, type Dispatch } from "react";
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
