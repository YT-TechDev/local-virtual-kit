import type { Settings } from "./types";

/** Machine-readable codes; translated for display by the UI. */
export type SettingsErrorCode =
  // Reported by the Rust backend.
  | "configDirUnavailable"
  | "invalidSettings"
  | "writeFailed"
  | "recoveryFailed"
  // Detected in the frontend.
  | "ipcFailed"
  | "invalidResponse";

export const BACKEND_ERROR_CODES: readonly SettingsErrorCode[] = [
  "configDirUnavailable",
  "invalidSettings",
  "writeFailed",
  "recoveryFailed",
];

export class SettingsError extends Error {
  readonly code: SettingsErrorCode;

  constructor(code: SettingsErrorCode, detail: string) {
    super(detail);
    this.name = "SettingsError";
    this.code = code;
  }
}

export type LoadIssueCode =
  | "malformed"
  | "unsupportedVersion"
  | "invalid"
  | "readFailed";

export const LOAD_ISSUE_CODES: readonly LoadIssueCode[] = [
  "malformed",
  "unsupportedVersion",
  "invalid",
  "readFailed",
];

export interface LoadIssue {
  readonly code: LoadIssueCode;
  /** File name the unusable settings file was preserved as, if moved aside. */
  readonly preservedAs: string | null;
  readonly detail: string;
}

export interface LoadResult {
  readonly settings: Settings;
  /** "file" when read from the settings file, "defaults" otherwise. */
  readonly source: "file" | "defaults";
  readonly issue: LoadIssue | null;
  /**
   * False when the backend keeps an unusable or unreadable settings file in
   * place because it could not be preserved; saving and resetting are then
   * refused with `recoveryFailed` until the file is resolved.
   */
  readonly writable: boolean;
}

export type SettingsAdapterKind = "tauri" | "browserMock";

/** Persistence boundary used by the UI. */
export interface SettingsAdapter {
  readonly kind: SettingsAdapterKind;
  load(): Promise<LoadResult>;
  save(settings: Settings): Promise<Settings>;
  reset(): Promise<Settings>;
}

export function toSettingsError(
  error: unknown,
  fallback: SettingsErrorCode,
): SettingsError {
  return error instanceof SettingsError
    ? error
    : new SettingsError(
        fallback,
        error instanceof Error ? error.message : String(error),
      );
}
