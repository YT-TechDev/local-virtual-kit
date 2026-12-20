import { SettingsError, type SettingsAdapter } from "./adapter";
import { DEFAULT_SETTINGS, type Settings } from "./types";
import { parseSettings } from "./validate";

/**
 * Browser-only development adapter. Selected only when the page is NOT running
 * inside Tauri (for example `pnpm dev:web` in a regular browser). Settings live
 * in memory for the lifetime of the page and are never written anywhere; the
 * UI labels this mode explicitly. It is never used as a fallback inside Tauri.
 */
export function createBrowserMockSettingsAdapter(): SettingsAdapter {
  let stored: Settings | null = null;
  return {
    kind: "browserMock",
    async load() {
      return stored
        ? { settings: stored, source: "file", issue: null, writable: true }
        : {
            settings: DEFAULT_SETTINGS,
            source: "defaults",
            issue: null,
            writable: true,
          };
    },
    async save(settings) {
      const valid = parseSettings(settings);
      if (!valid) {
        throw new SettingsError(
          "invalidSettings",
          "settings failed validation",
        );
      }
      stored = valid;
      return valid;
    },
    async reset() {
      stored = DEFAULT_SETTINGS;
      return DEFAULT_SETTINGS;
    },
  };
}
