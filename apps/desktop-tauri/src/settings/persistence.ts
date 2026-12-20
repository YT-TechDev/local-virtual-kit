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
  /** Settings could not be loaded, or the backend protects an unpreserved
   * settings file; writing is disabled for this session so that file is never
   * overwritten with defaults. */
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
      // The backend decides writability: it refuses to replace a settings
      // file that could not be opened or preserved.
      persistence: !result.writable
        ? { kind: "disabled", code: "recoveryFailed" }
        : { kind: result.source === "file" ? "saved" : "defaults" },
      loadIssue: result.issue,
      writable: result.writable,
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

/** Whether the latest settings are stored once all queued work is done. */
export type FlushOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: SettingsErrorCode };

export interface PersistenceController {
  /** Debounced save of the latest settings. */
  schedule(settings: Settings): void;
  /**
   * Writes any pending change now (and retries the latest save if it failed),
   * waits for all queued work including changes made meanwhile, and reports
   * whether the latest settings are stored. Never rejects.
   */
  flush(): Promise<FlushOutcome>;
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
  /** The latest save, if it failed and nothing newer replaced it. */
  let failed: { settings: Settings; code: SettingsErrorCode } | null = null;
  let queue: Promise<void> = Promise.resolve();
  let latest = 0;
  let disposed = false;

  const report = (state: PersistenceState) => {
    if (!disposed) onState(state);
  };

  function enqueue<T>(
    operation: () => Promise<T>,
    saving: Settings | null,
  ): Promise<T> {
    const id = ++latest;
    report({ kind: "saving" });
    const run = queue.then(operation);
    queue = run.then(
      () => {
        if (id !== latest) return;
        failed = null;
        if (pending === null) report({ kind: "saved" });
      },
      (error: unknown) => {
        if (id !== latest || pending !== null) return;
        const code = toSettingsError(error, "ipcFailed").code;
        // A failed reset leaves the stored settings as they were; only a
        // failed save leaves the latest settings unsaved.
        if (saving !== null) failed = { settings: saving, code };
        report({ kind: "error", code });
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

  function writeLatest() {
    clearTimer();
    const settings = pending ?? failed?.settings ?? null;
    if (settings === null) return;
    pending = null;
    failed = null;
    void enqueue(() => adapter.save(settings), settings).catch(() => undefined);
  }

  async function flush(): Promise<FlushOutcome> {
    writeLatest();
    for (;;) {
      const current = queue;
      await current;
      if (current !== queue) continue;
      // A change made while waiting is written before reporting.
      if (pending === null) break;
      writeLatest();
    }
    return failed === null ? { ok: true } : { ok: false, code: failed.code };
  }

  return {
    schedule(settings) {
      pending = settings;
      report({ kind: "saving" });
      clearTimer();
      timer = setTimeout(writeLatest, delayMs);
    },
    flush,
    reset() {
      clearTimer();
      // Defaults replace any unsaved change, but only once the reset succeeds.
      const unsaved = pending ?? failed?.settings ?? null;
      pending = null;
      return enqueue(() => adapter.reset(), null).catch((error: unknown) => {
        if (unsaved !== null && pending === null && failed === null) {
          failed = {
            settings: unsaved,
            code: toSettingsError(error, "ipcFailed").code,
          };
        }
        throw error;
      });
    },
    dispose() {
      clearTimer();
      disposed = true;
    },
  };
}
