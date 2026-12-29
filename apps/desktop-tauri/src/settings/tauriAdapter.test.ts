import { describe, expect, it } from "vitest";
import capability from "../../src-tauri/capabilities/main-window.json";
import { LIFECYCLE_COMMANDS } from "../app/closeCoordinator";
import { LOCAL_PREVIEW_COMMANDS } from "../runtime/localPreview";
import { NATIVE_RUNTIME_COMMANDS } from "../runtime/nativeRuntime";
import { SettingsError } from "./adapter";
import { createBrowserMockSettingsAdapter } from "./browserMockAdapter";
import { selectSettingsAdapter } from "./selectAdapter";
import {
  SETTINGS_COMMANDS,
  createTauriSettingsAdapter,
  mapInvokeError,
  type InvokeFn,
} from "./tauriAdapter";
import { DEFAULT_SETTINGS } from "./types";

const rustSources = import.meta.glob(
  ["../../src-tauri/build.rs", "../../src-tauri/src/lib.rs"],
  {
    query: "?raw",
    import: "default",
    eager: true,
  },
) as Record<string, string>;

function recordingInvoke(response: unknown) {
  const calls: { command: string; args?: Record<string, unknown> }[] = [];
  const invoke: InvokeFn = async (command, args) => {
    calls.push({ command, args });
    return response;
  };
  return { calls, invoke };
}

async function codeOf(promise: Promise<unknown>) {
  const error = await promise.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(SettingsError);
  return (error as SettingsError).code;
}

describe("IPC contract", () => {
  it("command names match the Rust handlers and capability permissions exactly", () => {
    const settingsNames = Object.values(SETTINGS_COMMANDS);
    const lifecycleNames = Object.values(LIFECYCLE_COMMANDS);
    const nativeNames = Object.values(NATIVE_RUNTIME_COMMANDS);
    const previewNames = Object.values(LOCAL_PREVIEW_COMMANDS);
    const names = [
      ...settingsNames,
      ...lifecycleNames,
      ...nativeNames,
      ...previewNames,
    ];
    const buildRs = rustSources["../../src-tauri/build.rs"];
    const libRs = rustSources["../../src-tauri/src/lib.rs"];
    for (const name of names) expect(buildRs).toContain(`"${name}"`);
    for (const name of settingsNames) {
      expect(libRs).toContain(`commands::${name}`);
    }
    for (const name of lifecycleNames) {
      expect(libRs).toContain(`lifecycle::${name}`);
    }
    for (const name of nativeNames) {
      expect(libRs).toContain(`native_runtime::commands::${name}`);
    }
    for (const name of previewNames) {
      expect(libRs).toContain(`local_preview::${name}`);
    }
    expect([...capability.permissions].sort()).toEqual(
      names.map((name) => `allow-${name.replace(/_/g, "-")}`).sort(),
    );
    expect(capability.windows).toEqual(["main"]);
  });
});

describe("Tauri settings adapter", () => {
  it("loads through settings_load and validates the response", async () => {
    const { calls, invoke } = recordingInvoke({
      settings: DEFAULT_SETTINGS,
      source: "file",
      issue: null,
      writable: true,
    });
    const result = await createTauriSettingsAdapter(invoke).load();
    expect(calls).toEqual([{ command: "settings_load", args: undefined }]);
    expect(result).toEqual({
      settings: DEFAULT_SETTINGS,
      source: "file",
      issue: null,
      writable: true,
    });
  });

  it("passes load issues through", async () => {
    const issue = {
      code: "malformed",
      preservedAs: "settings.rejected-1.json",
      detail: "x",
    };
    const { invoke } = recordingInvoke({
      settings: DEFAULT_SETTINGS,
      source: "defaults",
      issue,
      writable: true,
    });
    expect((await createTauriSettingsAdapter(invoke).load()).issue).toEqual(
      issue,
    );
  });

  it("passes the backend's write protection through", async () => {
    const issue = { code: "malformed", preservedAs: null, detail: "x" };
    const { invoke } = recordingInvoke({
      settings: DEFAULT_SETTINGS,
      source: "defaults",
      issue,
      writable: false,
    });
    const result = await createTauriSettingsAdapter(invoke).load();
    expect(result.writable).toBe(false);
    expect(result.issue).toEqual(issue);
  });

  it("saves only the settings object through settings_save", async () => {
    const { calls, invoke } = recordingInvoke(DEFAULT_SETTINGS);
    await createTauriSettingsAdapter(invoke).save(DEFAULT_SETTINGS);
    expect(calls).toEqual([
      { command: "settings_save", args: { settings: DEFAULT_SETTINGS } },
    ]);
  });

  it("resets through settings_reset", async () => {
    const { calls, invoke } = recordingInvoke(DEFAULT_SETTINGS);
    expect(await createTauriSettingsAdapter(invoke).reset()).toEqual(
      DEFAULT_SETTINGS,
    );
    expect(calls[0].command).toBe("settings_reset");
  });

  it("rejects malformed responses", async () => {
    const adapter = (response: unknown) =>
      createTauriSettingsAdapter(recordingInvoke(response).invoke);
    expect(
      await codeOf(adapter({ theme: "dark" }).save(DEFAULT_SETTINGS)),
    ).toBe("invalidResponse");
    expect(
      await codeOf(
        adapter({ settings: DEFAULT_SETTINGS, source: "cloud" }).load(),
      ),
    ).toBe("invalidResponse");
    expect(
      await codeOf(
        adapter({
          settings: DEFAULT_SETTINGS,
          source: "file",
          issue: { code: "nope" },
          writable: true,
        }).load(),
      ),
    ).toBe("invalidResponse");
    expect(
      await codeOf(
        adapter({
          settings: DEFAULT_SETTINGS,
          source: "file",
          issue: null,
        }).load(),
      ),
    ).toBe("invalidResponse");
  });

  it("maps backend error codes and treats everything else as an IPC failure", async () => {
    const failing = (error: unknown) =>
      createTauriSettingsAdapter(async () => {
        throw error;
      });
    expect(
      await codeOf(
        failing({ code: "writeFailed", detail: "disk full" }).save(
          DEFAULT_SETTINGS,
        ),
      ),
    ).toBe("writeFailed");
    expect(
      await codeOf(
        failing({ code: "configDirUnavailable", detail: "" }).load(),
      ),
    ).toBe("configDirUnavailable");
    expect(
      await codeOf(
        failing({ code: "recoveryFailed", detail: "protected" }).reset(),
      ),
    ).toBe("recoveryFailed");
    expect(
      await codeOf(
        failing("settings_save not allowed by ACL").save(DEFAULT_SETTINGS),
      ),
    ).toBe("ipcFailed");
    expect(mapInvokeError({ code: "somethingElse", detail: "x" }).code).toBe(
      "ipcFailed",
    );
  });
});

describe("adapter selection", () => {
  it("always uses the Rust backend inside Tauri", () => {
    expect(selectSettingsAdapter(true).kind).toBe("tauri");
  });

  it("uses the isolated memory-only mock outside Tauri", () => {
    expect(selectSettingsAdapter(false).kind).toBe("browserMock");
  });
});

describe("browser mock adapter", () => {
  it("keeps settings in memory and validates them", async () => {
    const mock = createBrowserMockSettingsAdapter();
    expect(await mock.load()).toEqual({
      settings: DEFAULT_SETTINGS,
      source: "defaults",
      issue: null,
      writable: true,
    });
    const changed = { ...DEFAULT_SETTINGS, theme: "light" as const };
    await mock.save(changed);
    expect((await mock.load()).settings).toEqual(changed);
    expect(
      await codeOf(
        mock.save({
          ...DEFAULT_SETTINGS,
          language: "de",
        } as unknown as typeof changed),
      ),
    ).toBe("invalidSettings");
    expect(await mock.reset()).toEqual(DEFAULT_SETTINGS);
  });
});
