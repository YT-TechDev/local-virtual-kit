import { useCallback, useEffect, useRef, useState } from "react";
import type { SettingsAdapter } from "./adapter";
import {
  createPersistenceController,
  type FlushOutcome,
  type InitialSettings,
  type PersistenceState,
} from "./persistence";
import type { Settings } from "./types";

export interface SettingsHandle {
  readonly settings: Settings;
  readonly persistence: PersistenceState;
  /** Applies a change immediately and schedules a save. */
  readonly update: (recipe: (current: Settings) => Settings) => void;
  /** Restores defaults through the adapter. Resolves to false on failure. */
  readonly reset: () => Promise<boolean>;
  /**
   * Completes pending and in-flight writes. When saving is disabled there is
   * nothing that could be written (the UI already says changes are not
   * saved), so it resolves at once.
   */
  readonly flush: () => Promise<FlushOutcome>;
}

const NOTHING_TO_WRITE: FlushOutcome = { ok: true };

export function useSettings(
  adapter: SettingsAdapter,
  initial: InitialSettings,
): SettingsHandle {
  const [settings, setSettings] = useState(initial.settings);
  const [persistence, setPersistence] = useState(initial.persistence);
  const current = useRef(initial.settings);
  const [controller] = useState(() =>
    initial.writable
      ? createPersistenceController(adapter, { onState: setPersistence })
      : null,
  );

  useEffect(() => {
    if (!controller) return;
    // Best effort for page unloads (browser preview, reloads). Closing the
    // desktop window is coordinated separately and waits for the write.
    const flush = () => void controller.flush();
    window.addEventListener("pagehide", flush);
    return () => {
      window.removeEventListener("pagehide", flush);
      flush();
    };
  }, [controller]);

  const update = useCallback(
    (recipe: (current: Settings) => Settings) => {
      const next = recipe(current.current);
      if (next === current.current) return;
      current.current = next;
      setSettings(next);
      controller?.schedule(next);
    },
    [controller],
  );

  const reset = useCallback(async () => {
    if (!controller) return false;
    try {
      const defaults = await controller.reset();
      current.current = defaults;
      setSettings(defaults);
      return true;
    } catch {
      return false;
    }
  }, [controller]);

  const flush = useCallback(
    () => (controller ? controller.flush() : Promise.resolve(NOTHING_TO_WRITE)),
    [controller],
  );

  return { settings, persistence, update, reset, flush };
}
