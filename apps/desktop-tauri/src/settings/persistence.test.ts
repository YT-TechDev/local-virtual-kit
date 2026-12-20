import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SettingsError,
  type LoadResult,
  type SettingsAdapter,
} from "./adapter";
import {
  createPersistenceController,
  loadInitialSettings,
  SAVE_DEBOUNCE_MS,
  type PersistenceState,
} from "./persistence";
import { DEFAULT_SETTINGS, type Settings } from "./types";

const withTheme = (theme: Settings["theme"]): Settings => ({
  ...DEFAULT_SETTINGS,
  theme,
});

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Adapter whose save/reset calls stay pending until the test settles them. */
function controllableAdapter() {
  const log: string[] = [];
  const pending: Deferred<Settings>[] = [];
  const adapter: SettingsAdapter = {
    kind: "tauri",
    load: async () => ({
      settings: DEFAULT_SETTINGS,
      source: "defaults",
      issue: null,
    }),
    save(settings) {
      log.push(`save:${settings.theme}`);
      const d = deferred<Settings>();
      pending.push(d);
      return d.promise;
    },
    reset() {
      log.push("reset");
      const d = deferred<Settings>();
      pending.push(d);
      return d.promise;
    },
  };
  return { adapter, log, pending };
}

function harness() {
  const states: PersistenceState[] = [];
  const io = controllableAdapter();
  const controller = createPersistenceController(io.adapter, {
    onState: (s) => states.push(s),
  });
  const last = () => states[states.length - 1];
  return { ...io, states, controller, last };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("persistence controller", () => {
  it("coalesces rapid changes into one save of the latest settings", async () => {
    const h = harness();
    h.controller.schedule(withTheme("light"));
    h.controller.schedule(withTheme("system"));
    h.controller.schedule(withTheme("dark"));
    expect(h.last()).toEqual({ kind: "saving" });
    expect(h.log).toEqual([]);
    await vi.advanceTimersByTimeAsync(SAVE_DEBOUNCE_MS);
    expect(h.log).toEqual(["save:dark"]);
    h.pending[0].resolve(withTheme("dark"));
    await vi.runAllTimersAsync();
    expect(h.last()).toEqual({ kind: "saved" });
  });

  it("never runs two writes at once", async () => {
    const h = harness();
    h.controller.schedule(withTheme("light"));
    await vi.advanceTimersByTimeAsync(SAVE_DEBOUNCE_MS);
    h.controller.schedule(withTheme("system"));
    await vi.advanceTimersByTimeAsync(SAVE_DEBOUNCE_MS);
    expect(h.log).toEqual(["save:light"]);
    h.pending[0].resolve(withTheme("light"));
    await vi.runAllTimersAsync();
    expect(h.log).toEqual(["save:light", "save:system"]);
    expect(h.last()).toEqual({ kind: "saving" });
    h.pending[1].resolve(withTheme("system"));
    await vi.runAllTimersAsync();
    expect(h.last()).toEqual({ kind: "saved" });
  });

  it("reports failures with their code, and a later success clears them", async () => {
    const h = harness();
    h.controller.schedule(withTheme("light"));
    await vi.advanceTimersByTimeAsync(SAVE_DEBOUNCE_MS);
    h.pending[0].reject(new SettingsError("writeFailed", "disk full"));
    await vi.runAllTimersAsync();
    expect(h.last()).toEqual({ kind: "error", code: "writeFailed" });

    h.controller.schedule(withTheme("dark"));
    await vi.advanceTimersByTimeAsync(SAVE_DEBOUNCE_MS);
    h.pending[1].resolve(withTheme("dark"));
    await vi.runAllTimersAsync();
    expect(h.last()).toEqual({ kind: "saved" });
  });

  it("does not let an older failure override a newer pending write", async () => {
    const h = harness();
    h.controller.schedule(withTheme("light"));
    await vi.advanceTimersByTimeAsync(SAVE_DEBOUNCE_MS);
    h.controller.schedule(withTheme("dark"));
    h.pending[0].reject(new SettingsError("writeFailed", "transient"));
    await vi.runAllTimersAsync();
    expect(h.last()).toEqual({ kind: "saving" });
    h.pending[1].resolve(withTheme("dark"));
    await vi.runAllTimersAsync();
    expect(h.last()).toEqual({ kind: "saved" });
  });

  it("flush writes a pending change immediately", async () => {
    const h = harness();
    h.controller.schedule(withTheme("light"));
    const done = h.controller.flush();
    expect(h.log).toEqual([]);
    await Promise.resolve();
    expect(h.log).toEqual(["save:light"]);
    h.pending[0].resolve(withTheme("light"));
    await done;
    expect(h.last()).toEqual({ kind: "saved" });
  });

  it("reset drops pending changes and runs after an in-flight write", async () => {
    const h = harness();
    h.controller.schedule(withTheme("light"));
    await vi.advanceTimersByTimeAsync(SAVE_DEBOUNCE_MS);
    h.controller.schedule(withTheme("system"));
    const reset = h.controller.reset();
    expect(h.log).toEqual(["save:light"]);
    h.pending[0].resolve(withTheme("light"));
    await vi.runAllTimersAsync();
    expect(h.log).toEqual(["save:light", "reset"]);
    h.pending[1].resolve(DEFAULT_SETTINGS);
    await expect(reset).resolves.toEqual(DEFAULT_SETTINGS);
    await vi.runAllTimersAsync();
    expect(h.log).toEqual(["save:light", "reset"]);
    expect(h.last()).toEqual({ kind: "saved" });
  });

  it("reports nothing after dispose", async () => {
    const h = harness();
    h.controller.schedule(withTheme("light"));
    const count = h.states.length;
    h.controller.dispose();
    await vi.runAllTimersAsync();
    expect(h.log).toEqual([]);
    expect(h.states.length).toBe(count);
  });
});

describe("loadInitialSettings", () => {
  const adapterReturning = (result: LoadResult | Error): SettingsAdapter => ({
    kind: "tauri",
    load: async () => {
      if (result instanceof Error) throw result;
      return result;
    },
    save: async (s) => s,
    reset: async () => DEFAULT_SETTINGS,
  });

  it("reports stored settings as saved", async () => {
    const stored = withTheme("light");
    const initial = await loadInitialSettings(
      adapterReturning({ settings: stored, source: "file", issue: null }),
    );
    expect(initial).toEqual({
      settings: stored,
      persistence: { kind: "saved" },
      loadIssue: null,
      writable: true,
    });
  });

  it("reports defaults and passes load issues through", async () => {
    const issue = {
      code: "unsupportedVersion" as const,
      preservedAs: "settings.rejected-1.json",
      detail: "",
    };
    const initial = await loadInitialSettings(
      adapterReturning({
        settings: DEFAULT_SETTINGS,
        source: "defaults",
        issue,
      }),
    );
    expect(initial.persistence).toEqual({ kind: "defaults" });
    expect(initial.loadIssue).toEqual(issue);
    expect(initial.writable).toBe(true);
  });

  it("never overwrites a settings file that could not be opened", async () => {
    const issue = {
      code: "readFailed" as const,
      preservedAs: null,
      detail: "locked",
    };
    const initial = await loadInitialSettings(
      adapterReturning({
        settings: DEFAULT_SETTINGS,
        source: "defaults",
        issue,
      }),
    );
    expect(initial.persistence).toEqual({ kind: "defaults" });
    expect(initial.loadIssue).toEqual(issue);
    expect(initial.writable).toBe(false);
  });

  it("disables writing when settings cannot be loaded at all", async () => {
    const initial = await loadInitialSettings(
      adapterReturning(new SettingsError("configDirUnavailable", "no home")),
    );
    expect(initial).toEqual({
      settings: DEFAULT_SETTINGS,
      persistence: { kind: "disabled", code: "configDirUnavailable" },
      loadIssue: null,
      writable: false,
    });
    const unknown = await loadInitialSettings(
      adapterReturning(new Error("boom")),
    );
    expect(unknown.persistence).toEqual({
      kind: "disabled",
      code: "ipcFailed",
    });
  });
});
