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
   * Writes any pending change now (and retries unsaved settings left by a
   * failed save or reset), waits for all queued work including changes made
   * meanwhile, and reports whether the latest settings are stored. Never
   * rejects.
   */
  flush(): Promise<FlushOutcome>;
  /**
   * Drops pending changes and restores defaults through the adapter. If the
   * reset fails, unsaved settings stay unsaved for the next flush.
   */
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
  /**
   * The latest settings that are not known to be stored. Cleared only when a
   * save of exactly these settings succeeds, or a reset that started after
   * them succeeds; a failed save or a failed reset keeps them for a retry.
   */
  let unsaved: Settings | null = null;
  let lastFailure: SettingsErrorCode = "writeFailed";
  let queue: Promise<void> = Promise.resolve();
  let latest = 0;
  /** Id of the last settled operation; equal to `latest` when idle. */
  let settled = 0;
  let disposed = false;

  const report = (state: PersistenceState) => {
    if (!disposed) onState(state);
  };

  function enqueue<T>(
    operation: () => Promise<T>,
    onSuccess: () => void,
  ): Promise<T> {
    const id = ++latest;
    report({ kind: "saving" });
    const run = queue.then(operation);
    queue = run.then(
      () => {
        settled = id;
        onSuccess();
        if (id === latest && pending === null) report({ kind: "saved" });
      },
      (error: unknown) => {
        settled = id;
        lastFailure = toSettingsError(error, "ipcFailed").code;
        if (id === latest && pending === null) {
          report({ kind: "error", code: lastFailure });
        }
      },
    );
    return run;
  }

  function save(settings: Settings) {
    void enqueue(
      () => adapter.save(settings),
      () => {
        if (unsaved === settings) unsaved = null;
      },
    ).catch(() => undefined);
  }

  function clearTimer() {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  }

  function writePending() {
    clearTimer();
    if (pending === null) return;
    const settings = pending;
    pending = null;
    save(settings);
  }

  async function flush(): Promise<FlushOutcome> {
    // Settings this flush wrote itself; a failure of those is reported, not
    // retried again, so a persistent failure cannot loop.
    const written = new Set<Settings>();
    const writeNext = () => {
      let settings: Settings | null = null;
      if (pending !== null) {
        clearTimer();
        settings = pending;
        pending = null;
      } else if (unsaved !== null && !written.has(unsaved)) {
        settings = unsaved;
      }
      if (settings === null) return false;
      written.add(settings);
      save(settings);
      return true;
    };
    // Retry at once unless a queued write may still store the settings.
    if (pending !== null || settled === latest) writeNext();
    for (;;) {
      const current = queue;
      await current;
      if (current !== queue) continue;
      // Changes made meanwhile, or unsaved settings left by a failed save or
      // reset, are written before reporting.
      if (!writeNext()) break;
    }
    return unsaved === null ? { ok: true } : { ok: false, code: lastFailure };
  }

  return {
    schedule(settings) {
      pending = settings;
      unsaved = settings;
      report({ kind: "saving" });
      clearTimer();
      timer = setTimeout(writePending, delayMs);
    },
    flush,
    reset() {
      clearTimer();
      pending = null;
      // Defaults supersede the unsaved settings only once the reset succeeds.
      const superseded = unsaved;
      return enqueue(
        () => adapter.reset(),
        () => {
          if (unsaved === superseded) unsaved = null;
        },
      );
    },
    dispose() {
      clearTimer();
      disposed = true;
    },
  };
}
