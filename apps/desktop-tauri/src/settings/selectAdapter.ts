import { isTauri } from "@tauri-apps/api/core";
import type { SettingsAdapter } from "./adapter";
import { createBrowserMockSettingsAdapter } from "./browserMockAdapter";
import { createTauriSettingsAdapter } from "./tauriAdapter";

/**
 * Inside the Tauri webview, settings always go through the Rust backend; IPC
 * failures are reported, never replaced by mock storage. Outside Tauri (a
 * plain browser during UI development) the memory-only mock is used.
 */
export function selectSettingsAdapter(
  runningInTauri: boolean = isTauri(),
): SettingsAdapter {
  return runningInTauri
    ? createTauriSettingsAdapter()
    : createBrowserMockSettingsAdapter();
}
