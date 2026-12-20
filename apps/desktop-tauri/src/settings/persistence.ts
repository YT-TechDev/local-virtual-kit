import {
  toSettingsError,
  type LoadIssue,
  type SettingsAdapter,
  type SettingsErrorCode,
} from "./adapter";
import { DEFAULT_SETTINGS, type Settings } from "./types";

export type PersistenceState =
  /** The current settings are stored. */
  | { readonly kind: "saved" }
  /** Defaults are in use and nothing has been stored yet. */
  | { readonly kind: "defaults" }
  /** A change is waiting to be written or is being written. */
  | { readonly kind: "saving" }
  /** The latest write failed. */
  | { readonly kind: "error"; readonly code: SettingsErrorCode }
  /** Settings could not be loaded; writing is disabled for this session so a
   * possibly valid settings file is never overwritten with defaults. */
  | { readonly kind: "disabled"; readonly code: SettingsErrorCode };

export interface InitialSettings {
  readonly settings: Settings;
  readonly persistence: PersistenceState;
  readonly loadIssue: LoadIssue | null;
  readonly writable: boolean;
}

/** Loads settings for startup. Never throws. */
export async function loadInitialSettings(
  adapter: SettingsAdapter,
): Promise<InitialSettings> {
  try {
    const result = await adapter.load();
    return {
      settings: result.settings,
      persistence: { kind: result.source === "file" ? "saved" : "defaults" },
      loadIssue: result.issue,
      // A file that exists but could not be opened (for example while another
      // program holds it) is left in place by the backend. Saving stays off for
      // this run so that file is never replaced by defaults.
      writable: result.issue?.code !== "readFailed",
    };
  } catch (error) {
    return {
      settings: DEFAULT_SETTINGS,
      persistence: {
        kind: "disabled",
        code: toSettingsError(error, "ipcFailed").code,
      },
      loadIssue: null,
      writable: false,
    };
  }
}

export interface PersistenceController {
  /** Debounced save of the latest settings. */
  schedule(settings: Settings): void;
  /** Writes any pending change now; resolves when all queued work is done. */
  flush(): Promise<void>;
  /** Drops pending changes and restores defaults through the adapter. */
  reset(): Promise<Settings>;
  dispose(): void;
}

export interface PersistenceOptions {
  readonly delayMs?: number;
  readonly onState: (state: PersistenceState) => void;
}

export const SAVE_DEBOUNCE_MS = 200;

/**
 * Serializes all writes: at most one adapter call runs at a time, rapid
 * changes are coalesced, and the reported state always describes the most
 * recent request, so an older failure cannot mask a newer success or the
 * other way around.
 */
export function createPersistenceController(
  adapter: SettingsAdapter,
  { delayMs = SAVE_DEBOUNCE_MS, onState }: PersistenceOptions,
): PersistenceController {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: Settings | null = null;
  let queue: Promise<void> = Promise.resolve();
  let latest = 0;
  let disposed = false;

  const report = (state: PersistenceState) => {
    if (!disposed) onState(state);
  };

  function enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const id = ++latest;
    report({ kind: "saving" });
    const run = queue.then(operation);
    queue = run.then(
      () => {
        if (id === latest && pending === null) report({ kind: "saved" });
      },
      (error: unknown) => {
        if (id === latest && pending === null) {
          report({
            kind: "error",
            code: toSettingsError(error, "ipcFailed").code,
          });
        }
      },
    );
    return run;
  }

  function clearTimer() {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  }

  function flush(): Promise<void> {
    clearTimer();
    if (pending !== null) {
      const settings = pending;
      pending = null;
      void enqueue(() => adapter.save(settings)).catch(() => undefined);
    }
    return queue;
  }

  return {
    schedule(settings) {
      pending = settings;
      report({ kind: "saving" });
      clearTimer();
      timer = setTimeout(() => void flush(), delayMs);
    },
    flush,
    reset() {
      clearTimer();
      pending = null;
      return enqueue(() => adapter.reset());
    },
    dispose() {
      clearTimer();
      disposed = true;
    },
  };
}
