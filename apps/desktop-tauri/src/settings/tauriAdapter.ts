import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import {
  BACKEND_ERROR_CODES,
  LOAD_ISSUE_CODES,
  SettingsError,
  type LoadIssueCode,
  type LoadResult,
  type SettingsAdapter,
  type SettingsErrorCode,
} from "./adapter";
import type { Settings } from "./types";
import { parseSettings } from "./validate";

/** IPC command names. Must match the Rust commands and capability permissions. */
export const SETTINGS_COMMANDS = {
  load: "settings_load",
  save: "settings_save",
  reset: "settings_reset",
} as const;

export type InvokeFn = (
  command: string,
  args?: Record<string, unknown>,
) => Promise<unknown>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Maps a rejected invoke to a SettingsError with a stable code. */
export function mapInvokeError(error: unknown): SettingsError {
  if (
    isRecord(error) &&
    BACKEND_ERROR_CODES.includes(error.code as SettingsErrorCode) &&
    typeof error.detail === "string"
  ) {
    return new SettingsError(error.code as SettingsErrorCode, error.detail);
  }
  // Anything else (permission denied, missing command, runtime failure) is
  // reported as an IPC failure, never silently replaced by mock storage.
  return new SettingsError(
    "ipcFailed",
    error instanceof Error ? error.message : String(error),
  );
}

function expectSettings(value: unknown): Settings {
  const settings = parseSettings(value);
  if (!settings) {
    throw new SettingsError(
      "invalidResponse",
      "settings response failed validation",
    );
  }
  return settings;
}

function expectLoadResult(value: unknown): LoadResult {
  if (
    !isRecord(value) ||
    (value.source !== "file" && value.source !== "defaults") ||
    typeof value.writable !== "boolean"
  ) {
    throw new SettingsError(
      "invalidResponse",
      "load response failed validation",
    );
  }
  const settings = expectSettings(value.settings);
  const issue = value.issue;
  const writable = value.writable;
  if (issue === null || issue === undefined) {
    return { settings, source: value.source, issue: null, writable };
  }
  if (
    !isRecord(issue) ||
    !LOAD_ISSUE_CODES.includes(issue.code as LoadIssueCode) ||
    (issue.preservedAs !== null && typeof issue.preservedAs !== "string") ||
    typeof issue.detail !== "string"
  ) {
    throw new SettingsError("invalidResponse", "load issue failed validation");
  }
  return {
    settings,
    source: value.source,
    issue: {
      code: issue.code as LoadIssueCode,
      preservedAs: issue.preservedAs as string | null,
      detail: issue.detail,
    },
    writable,
  };
}

/** Rust-backed persistence through the narrowly scoped settings commands. */
export function createTauriSettingsAdapter(
  invoke: InvokeFn = (command, args) => tauriInvoke(command, args),
): SettingsAdapter {
  async function call(
    command: string,
    args?: Record<string, unknown>,
  ): Promise<unknown> {
    try {
      return await invoke(command, args);
    } catch (error) {
      throw mapInvokeError(error);
    }
  }
  return {
    kind: "tauri",
    async load() {
      return expectLoadResult(await call(SETTINGS_COMMANDS.load));
    },
    async save(settings) {
      return expectSettings(await call(SETTINGS_COMMANDS.save, { settings }));
    },
    async reset() {
      return expectSettings(await call(SETTINGS_COMMANDS.reset));
    },
  };
}
