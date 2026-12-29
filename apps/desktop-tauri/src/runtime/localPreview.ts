import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import type { InvokeFn } from "../settings/tauriAdapter";
import { OBS_BROWSER_SOURCE_URL, OBS_SETUP_URL } from "./obsOutput";

/**
 * Opening a Web Preview page in the default browser, only when the user asks
 * for it.
 *
 * The webview names one of two pages; the backend decides which address that
 * is (`src-tauri/src/local_preview/`) and asks the system to open it. The
 * MotionFrame endpoint is not a page and has no name here.
 */

/** IPC command names. Must match the Rust commands and capability permissions. */
export const LOCAL_PREVIEW_COMMANDS = { open: "local_preview_open" } as const;

/** What the backend opens for each name; a test compares it with the source. */
export const PREVIEW_URLS = {
  setup: OBS_SETUP_URL,
  obs: OBS_BROWSER_SOURCE_URL,
} as const;

export type PreviewDestination = keyof typeof PREVIEW_URLS;

/** Settles once the system has taken or refused the request. */
export type OpenPreview = (destination: PreviewDestination) => Promise<void>;

export function createOpenPreview(invoke: InvokeFn = tauriInvoke): OpenPreview {
  return async (destination) => {
    await invoke(LOCAL_PREVIEW_COMMANDS.open, { destination });
  };
}

/**
 * `requested`: the system took the request. Whether a browser shows the page
 * is not known.
 */
export type OpenResult = "pending" | "requested" | "failed";

/** The requests for one page, and what came of the latest one. */
export interface PreviewOpening {
  getResult(): OpenResult | null;
  subscribe(listener: () => void): () => void;
  /** To be called directly from the user's action. */
  open(): Promise<void>;
}

export function createPreviewOpening(
  destination: PreviewDestination,
  openPreview: OpenPreview,
): PreviewOpening {
  let result: OpenResult | null = null;
  const listeners = new Set<() => void>();
  const setResult = (next: OpenResult) => {
    result = next;
    listeners.forEach((listener) => listener());
  };
  return {
    getResult: () => result,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async open() {
      // A second click meanwhile would only open the page twice.
      if (result === "pending") return;
      setResult("pending");
      let settled: OpenResult = "requested";
      try {
        await openPreview(destination);
      } catch {
        // The reason may name anything; the result is enough.
        settled = "failed";
      }
      setResult(settled);
    },
  };
}
