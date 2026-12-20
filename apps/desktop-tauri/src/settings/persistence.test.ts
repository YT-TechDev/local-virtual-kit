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
      writable: true,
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

  it("flush reports when the latest settings are stored", async () => {
    const h = harness();
    await expect(h.controller.flush()).resolves.toEqual({ ok: true });
    expect(h.log).toEqual([]);

    h.controller.schedule(withTheme("light"));
    const done = h.controller.flush();
    await Promise.resolve();
    h.pending[0].resolve(withTheme("light"));
    await expect(done).resolves.toEqual({ ok: true });
  });

  it("flush retries a failed save and reports a persistent failure", async () => {
    const h = harness();
    h.controller.schedule(withTheme("light"));
    await vi.advanceTimersByTimeAsync(SAVE_DEBOUNCE_MS);
    h.pending[0].reject(new SettingsError("writeFailed", "disk full"));
    await vi.runAllTimersAsync();
    expect(h.last()).toEqual({ kind: "error", code: "writeFailed" });

    const first = h.controller.flush();
    await Promise.resolve();
    expect(h.log).toEqual(["save:light", "save:light"]);
    h.pending[1].reject(new SettingsError("writeFailed", "still full"));
    await expect(first).resolves.toEqual({ ok: false, code: "writeFailed" });
    expect(h.last()).toEqual({ kind: "error", code: "writeFailed" });

    const second = h.controller.flush();
    await Promise.resolve();
    h.pending[2].resolve(withTheme("light"));
    await expect(second).resolves.toEqual({ ok: true });
    expect(h.last()).toEqual({ kind: "saved" });
  });

  it("flush also writes changes made while it waits", async () => {
    const h = harness();
    h.controller.schedule(withTheme("light"));
    const done = h.controller.flush();
    await Promise.resolve();
    h.controller.schedule(withTheme("dark"));
    h.pending[0].resolve(withTheme("light"));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.log).toEqual(["save:light", "save:dark"]);
    h.pending[1].resolve(withTheme("dark"));
    await expect(done).resolves.toEqual({ ok: true });
  });

  it("a failed reset keeps an unsaved change for the next flush", async () => {
    const h = harness();
    h.controller.schedule(withTheme("light"));
    const reset = h.controller.reset();
    await Promise.resolve();
    expect(h.log).toEqual(["reset"]);
    h.pending[0].reject(new SettingsError("writeFailed", "disk full"));
    await expect(reset).rejects.toBeInstanceOf(SettingsError);

    const done = h.controller.flush();
    await Promise.resolve();
    expect(h.log).toEqual(["reset", "save:light"]);
    h.pending[1].resolve(withTheme("light"));
    await expect(done).resolves.toEqual({ ok: true });
  });

  describe("an in-flight save followed by a reset (F02-R1)", () => {
    const writeFailed = (detail: string) =>
      new SettingsError("writeFailed", detail);

    /** light is being saved when a reset is requested. */
    async function saveThenReset() {
      const h = harness();
      h.controller.schedule(withTheme("light"));
      await vi.advanceTimersByTimeAsync(SAVE_DEBOUNCE_MS);
      const reset = h.controller.reset();
      reset.catch(() => undefined);
      expect(h.log).toEqual(["save:light"]);
      return { ...h, reset };
    }

    it("both fail: flush retries the unsaved settings and succeeds", async () => {
      const h = await saveThenReset();
      h.pending[0].reject(writeFailed("save"));
      await vi.advanceTimersByTimeAsync(0);
      h.pending[1].reject(writeFailed("reset"));
      await expect(h.reset).rejects.toMatchObject({ code: "writeFailed" });
      expect(h.last()).toEqual({ kind: "error", code: "writeFailed" });

      const done = h.controller.flush();
      await Promise.resolve();
      expect(h.log).toEqual(["save:light", "reset", "save:light"]);
      h.pending[2].resolve(withTheme("light"));
      await expect(done).resolves.toEqual({ ok: true });
      expect(h.last()).toEqual({ kind: "saved" });
    });

    it("both fail and the retry fails: flush reports the failure", async () => {
      const h = await saveThenReset();
      h.pending[0].reject(writeFailed("save"));
      await vi.advanceTimersByTimeAsync(0);
      h.pending[1].reject(writeFailed("reset"));
      await expect(h.reset).rejects.toMatchObject({ code: "writeFailed" });

      const done = h.controller.flush();
      await Promise.resolve();
      h.pending[2].reject(writeFailed("retry"));
      await expect(done).resolves.toEqual({ ok: false, code: "writeFailed" });
      expect(h.log).toEqual(["save:light", "reset", "save:light"]);
      expect(h.last()).toEqual({ kind: "error", code: "writeFailed" });
    });

    it("save succeeds, reset fails: the stored settings stand", async () => {
      const h = await saveThenReset();
      h.pending[0].resolve(withTheme("light"));
      await vi.advanceTimersByTimeAsync(0);
      h.pending[1].reject(writeFailed("reset"));
      await expect(h.reset).rejects.toMatchObject({ code: "writeFailed" });

      await expect(h.controller.flush()).resolves.toEqual({ ok: true });
      // Nothing is rewritten: light is already stored.
      expect(h.log).toEqual(["save:light", "reset"]);
    });

    it("save fails, reset succeeds: defaults supersede the failed save", async () => {
      const h = await saveThenReset();
      h.pending[0].reject(writeFailed("save"));
      await vi.advanceTimersByTimeAsync(0);
      h.pending[1].resolve(DEFAULT_SETTINGS);
      await expect(h.reset).resolves.toEqual(DEFAULT_SETTINGS);
      expect(h.last()).toEqual({ kind: "saved" });

      await expect(h.controller.flush()).resolves.toEqual({ ok: true });
      expect(h.log).toEqual(["save:light", "reset"]);
    });

    it("a change made during the reset is kept even if the reset succeeds", async () => {
      const h = await saveThenReset();
      h.controller.schedule(withTheme("dark"));
      h.pending[0].reject(writeFailed("save"));
      await vi.advanceTimersByTimeAsync(0);
      h.pending[1].resolve(DEFAULT_SETTINGS);
      await h.reset;

      const done = h.controller.flush();
      await vi.advanceTimersByTimeAsync(0);
      expect(h.log).toEqual(["save:light", "reset", "save:dark"]);
      h.pending[2].resolve(withTheme("dark"));
      await expect(done).resolves.toEqual({ ok: true });
    });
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
      adapterReturning({
        settings: stored,
        source: "file",
        issue: null,
        writable: true,
      }),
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
        writable: true,
      }),
    );
    expect(initial.persistence).toEqual({ kind: "defaults" });
    expect(initial.loadIssue).toEqual(issue);
    expect(initial.writable).toBe(true);
  });

  it("disables writing while the backend protects an unpreserved file", async () => {
    for (const issue of [
      { code: "readFailed" as const, preservedAs: null, detail: "locked" },
      { code: "malformed" as const, preservedAs: null, detail: "no rename" },
    ]) {
      const initial = await loadInitialSettings(
        adapterReturning({
          settings: DEFAULT_SETTINGS,
          source: "defaults",
          issue,
          writable: false,
        }),
      );
      expect(initial).toEqual({
        settings: DEFAULT_SETTINGS,
        persistence: { kind: "disabled", code: "recoveryFailed" },
        loadIssue: issue,
        writable: false,
      });
    }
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
