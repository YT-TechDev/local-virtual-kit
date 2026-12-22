import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SettingsError,
  type SettingsAdapter,
  type SettingsErrorCode,
} from "../settings/adapter";
import {
  createPersistenceController,
  SAVE_DEBOUNCE_MS,
  type PersistenceState,
} from "../settings/persistence";
import { DEFAULT_SETTINGS, type Settings } from "../settings/types";
import {
  CLOSE_FLUSH_TIMEOUT_MS,
  createCloseCoordinator,
  createCloseResponder,
  LIFECYCLE_COMMANDS,
  NATIVE_CLEANUP_UNCONFIRMED,
  type CloseResponse,
} from "./closeCoordinator";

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

/**
 * The real persistence controller and close coordinator, with an adapter whose
 * writes stay pending until the test settles them. Every save and every
 * response to the backend is recorded in one ordered log.
 */
function shutdownHarness(respondFails = false, closeErrors: unknown[] = []) {
  const log: string[] = [];
  let cleanupReports = 0;
  const writes: Deferred<Settings>[] = [];
  const resets: Deferred<Settings>[] = [];
  const states: PersistenceState[] = [];
  const failures: SettingsErrorCode[] = [];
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
      writes.push(d);
      return d.promise;
    },
    reset() {
      log.push("reset");
      const d = deferred<Settings>();
      resets.push(d);
      return d.promise;
    },
  };
  const controller = createPersistenceController(adapter, {
    onState: (s) => states.push(s),
  });
  const coordinator = createCloseCoordinator({
    flush: () => controller.flush(),
    respond: async (response: CloseResponse) => {
      log.push(`respond:${response}`);
      if (respondFails) throw new Error("backend unreachable");
      if (response === "close" && closeErrors.length > 0) {
        throw closeErrors.shift();
      }
    },
    onSaveFailed: (code) => failures.push(code),
    onCleanupUnconfirmed: () => {
      cleanupReports += 1;
    },
  });
  const lastState = () => states[states.length - 1];
  return {
    log,
    writes,
    resets,
    failures,
    controller,
    coordinator,
    lastState,
    cleanupReports: () => cleanupReports,
  };
}

const unconfirmed = { code: NATIVE_CLEANUP_UNCONFIRMED, detail: "test" };

/** Lets queued promise callbacks run without advancing the debounce timer. */
const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("close coordination", () => {
  it("writes a change made just before the close request, then closes", async () => {
    const h = shutdownHarness();
    h.controller.schedule(withTheme("light"));
    const closing = h.coordinator.request();
    await settle();
    // Written at once, not after the debounce delay; not closed yet.
    expect(h.log).toEqual(["respond:acknowledge", "save:light"]);
    h.writes[0].resolve(withTheme("light"));
    await closing;
    expect(h.log).toEqual([
      "respond:acknowledge",
      "save:light",
      "respond:close",
    ]);
    expect(h.lastState()).toEqual({ kind: "saved" });
  });

  it("waits for a write that is already in progress", async () => {
    const h = shutdownHarness();
    h.controller.schedule(withTheme("light"));
    await vi.advanceTimersByTimeAsync(SAVE_DEBOUNCE_MS);
    expect(h.log).toEqual(["save:light"]);
    const closing = h.coordinator.request();
    await settle();
    expect(h.log).toEqual(["save:light", "respond:acknowledge"]);
    h.writes[0].resolve(withTheme("light"));
    await closing;
    expect(h.log).toEqual([
      "save:light",
      "respond:acknowledge",
      "respond:close",
    ]);
  });

  it("after rapid changes writes only the latest settings, after the in-flight write", async () => {
    const h = shutdownHarness();
    h.controller.schedule(withTheme("light"));
    await vi.advanceTimersByTimeAsync(SAVE_DEBOUNCE_MS);
    h.controller.schedule(withTheme("system"));
    h.controller.schedule(withTheme("dark"));
    const closing = h.coordinator.request();
    await settle();
    h.writes[0].resolve(withTheme("light"));
    await settle();
    expect(h.log).toEqual(["save:light", "respond:acknowledge", "save:dark"]);
    h.writes[1].resolve(withTheme("dark"));
    await closing;
    expect(h.log).toEqual([
      "save:light",
      "respond:acknowledge",
      "save:dark",
      "respond:close",
    ]);
    expect(h.lastState()).toEqual({ kind: "saved" });
  });

  it("does not close when the write fails; the user decides", async () => {
    const h = shutdownHarness();
    h.controller.schedule(withTheme("light"));
    const closing = h.coordinator.request();
    await settle();
    h.writes[0].reject(new SettingsError("writeFailed", "disk full"));
    await closing;
    expect(h.failures).toEqual(["writeFailed"]);
    expect(h.log).toEqual(["respond:acknowledge", "save:light"]);
    // Never reported as saved.
    expect(h.lastState()).toEqual({ kind: "error", code: "writeFailed" });

    // Repeated close requests do not start another shutdown meanwhile.
    await h.coordinator.request();
    expect(h.log).toEqual(["respond:acknowledge", "save:light"]);

    await h.coordinator.closeWithoutSaving();
    expect(h.log).toEqual([
      "respond:acknowledge",
      "save:light",
      "respond:close",
    ]);
  });

  it("keeping the app open after a failure lets a later close retry the write", async () => {
    const h = shutdownHarness();
    h.controller.schedule(withTheme("light"));
    const first = h.coordinator.request();
    await settle();
    h.writes[0].reject(new SettingsError("writeFailed", "disk full"));
    await first;
    await h.coordinator.keepOpen();
    expect(h.log).toEqual([
      "respond:acknowledge",
      "save:light",
      "respond:cancel",
    ]);

    const second = h.coordinator.request();
    await settle();
    expect(h.log.slice(3)).toEqual(["respond:acknowledge", "save:light"]);
    h.writes[1].resolve(withTheme("light"));
    await second;
    expect(h.log.slice(5)).toEqual(["respond:close"]);
    expect(h.lastState()).toEqual({ kind: "saved" });
  });

  it("does not close while settings left by a failed save and a failed reset stay unsaved", async () => {
    const h = shutdownHarness();
    h.controller.schedule(withTheme("light"));
    await vi.advanceTimersByTimeAsync(SAVE_DEBOUNCE_MS);
    const reset = h.controller.reset().catch(() => "failed");
    h.writes[0].reject(new SettingsError("writeFailed", "disk full"));
    await settle();
    h.resets[0].reject(new SettingsError("writeFailed", "disk full"));
    expect(await reset).toBe("failed");

    const closing = h.coordinator.request();
    await settle();
    // The unsaved settings are written again before closing.
    expect(h.log).toEqual([
      "save:light",
      "reset",
      "respond:acknowledge",
      "save:light",
    ]);
    h.writes[1].reject(new SettingsError("writeFailed", "still full"));
    await closing;
    expect(h.failures).toEqual(["writeFailed"]);
    expect(h.log).not.toContain("respond:close");
    expect(h.lastState()).toEqual({ kind: "error", code: "writeFailed" });

    // The user's explicit decision still closes without saving.
    await h.coordinator.closeWithoutSaving();
    expect(h.log.at(-1)).toBe("respond:close");
  });

  it("closes once the retried settings are stored after a failed save and reset", async () => {
    const h = shutdownHarness();
    h.controller.schedule(withTheme("light"));
    await vi.advanceTimersByTimeAsync(SAVE_DEBOUNCE_MS);
    const reset = h.controller.reset().catch(() => "failed");
    h.writes[0].reject(new SettingsError("writeFailed", "disk full"));
    await settle();
    h.resets[0].reject(new SettingsError("writeFailed", "disk full"));
    await reset;

    const closing = h.coordinator.request();
    await settle();
    h.writes[1].resolve(withTheme("light"));
    await closing;
    expect(h.failures).toEqual([]);
    expect(h.log.slice(-2)).toEqual(["save:light", "respond:close"]);
    expect(h.lastState()).toEqual({ kind: "saved" });
  });

  it("closes at once when nothing is pending", async () => {
    const h = shutdownHarness();
    await h.coordinator.request();
    expect(h.log).toEqual(["respond:acknowledge", "respond:close"]);
  });

  it("handles concurrent close requests once", async () => {
    const h = shutdownHarness();
    h.controller.schedule(withTheme("light"));
    const a = h.coordinator.request();
    const b = h.coordinator.request();
    await settle();
    h.writes[0].resolve(withTheme("light"));
    await Promise.all([a, b]);
    expect(h.log).toEqual([
      "respond:acknowledge",
      "save:light",
      "respond:close",
    ]);
  });

  it("treats a write that never settles as failed instead of hanging", async () => {
    const h = shutdownHarness();
    h.controller.schedule(withTheme("light"));
    const closing = h.coordinator.request();
    await vi.advanceTimersByTimeAsync(CLOSE_FLUSH_TIMEOUT_MS);
    await closing;
    expect(h.failures).toEqual(["ipcFailed"]);
    expect(h.log).toEqual(["respond:acknowledge", "save:light"]);
  });

  it("starts over on the next request when the backend cannot be reached", async () => {
    const h = shutdownHarness(true);
    await h.coordinator.request();
    await h.coordinator.request();
    expect(h.log).toEqual([
      "respond:acknowledge",
      "respond:close",
      "respond:acknowledge",
      "respond:close",
    ]);
  });

  it("decisions are ignored unless a failed save is waiting for one", async () => {
    const h = shutdownHarness();
    await h.coordinator.closeWithoutSaving();
    await h.coordinator.retryClose();
    await h.coordinator.keepOpen();
    expect(h.log).toEqual([]);
  });
});

describe("close with unconfirmed Native Core cleanup", () => {
  it("is never treated as closed; the user can try again until it is confirmed", async () => {
    const h = shutdownHarness(false, [unconfirmed, unconfirmed]);
    await h.coordinator.request();
    expect(h.cleanupReports()).toBe(1);
    expect(h.coordinator.awaitingCleanupDecision()).toBe(true);
    expect(h.log).toEqual(["respond:acknowledge", "respond:close"]);

    // Close requests while the user decides start nothing new.
    await h.coordinator.request();
    await h.coordinator.closeWithoutSaving();
    expect(h.log).toEqual(["respond:acknowledge", "respond:close"]);

    await h.coordinator.retryClose();
    expect(h.cleanupReports()).toBe(2);
    expect(h.coordinator.awaitingCleanupDecision()).toBe(true);
    await h.coordinator.retryClose();
    expect(h.cleanupReports()).toBe(2);
    expect(h.coordinator.awaitingCleanupDecision()).toBe(false);
    expect(h.log).toEqual([
      "respond:acknowledge",
      "respond:close",
      "respond:close",
      "respond:close",
    ]);
    // Closed now: later decisions do nothing.
    await h.coordinator.retryClose();
    await h.coordinator.keepOpen();
    expect(h.log).toHaveLength(4);
  });

  it("keeping the app open cancels the pending close; a later close starts over", async () => {
    const h = shutdownHarness(false, [unconfirmed]);
    h.controller.schedule(withTheme("light"));
    const first = h.coordinator.request();
    await settle();
    h.writes[0].resolve(withTheme("light"));
    await first;
    expect(h.cleanupReports()).toBe(1);
    await h.coordinator.keepOpen();
    expect(h.coordinator.awaitingCleanupDecision()).toBe(false);
    expect(h.log).toEqual([
      "respond:acknowledge",
      "save:light",
      "respond:close",
      "respond:cancel",
    ]);
    expect(h.lastState()).toEqual({ kind: "saved" });

    await h.coordinator.request();
    expect(h.log.slice(4)).toEqual(["respond:acknowledge", "respond:close"]);
  });

  it("can follow closing without saving after a failed save", async () => {
    const h = shutdownHarness(false, [unconfirmed]);
    h.controller.schedule(withTheme("light"));
    const closing = h.coordinator.request();
    await settle();
    h.writes[0].reject(new SettingsError("writeFailed", "disk full"));
    await closing;
    await h.coordinator.closeWithoutSaving();
    expect(h.failures).toEqual(["writeFailed"]);
    expect(h.cleanupReports()).toBe(1);
    // Retrying does not write the unsaved settings again.
    await h.coordinator.retryClose();
    expect(h.log).toEqual([
      "respond:acknowledge",
      "save:light",
      "respond:close",
      "respond:close",
    ]);
  });

  it("other close failures still start over on the next request", async () => {
    const h = shutdownHarness(false, [new Error("ipc")]);
    await h.coordinator.request();
    expect(h.cleanupReports()).toBe(0);
    await h.coordinator.retryClose();
    await h.coordinator.request();
    expect(h.log).toEqual([
      "respond:acknowledge",
      "respond:close",
      "respond:acknowledge",
      "respond:close",
    ]);
  });
});

describe("close responder", () => {
  it("answers through the lifecycle command only", async () => {
    const calls: unknown[] = [];
    const respond = createCloseResponder(async (command, args) => {
      calls.push({ command, args });
    });
    await respond("acknowledge");
    await respond("close");
    expect(calls).toEqual([
      {
        command: LIFECYCLE_COMMANDS.closeResponse,
        args: { response: "acknowledge" },
      },
      { command: "app_close_response", args: { response: "close" } },
    ]);
  });
});
