import { useSyncExternalStore } from "react";

/**
 * Measured preview frame rate (rendering only, not tracking throughput).
 * Kept outside React state so per-second updates re-render only the readers.
 */
export function createFpsStore() {
  let value = 0;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set(next: number) {
      if (next === value) return;
      value = next;
      listeners.forEach((listener) => listener());
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export type FpsStore = ReturnType<typeof createFpsStore>;

export function useFps(store: FpsStore): number {
  return useSyncExternalStore(store.subscribe, store.get, store.get);
}
