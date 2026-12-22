import type { SettingsErrorCode } from "../settings/adapter";
import type { FlushOutcome } from "../settings/persistence";

/**
 * Desktop close handshake (see `src-tauri/src/lifecycle.rs`). The backend
 * holds a window close request and dispatches this event in the page; the
 * frontend completes pending settings writes and answers with
 * `app_close_response`. Not used in the browser preview.
 */
export const CLOSE_REQUESTED_EVENT = "lvk:close-requested";

/** IPC command name. Must match the Rust handler and capability permission. */
export const LIFECYCLE_COMMANDS = {
  closeResponse: "app_close_response",
} as const;

export type CloseResponse = "acknowledge" | "close" | "cancel";

/**
 * The backend's answer to `close` when Native Core could not confirm that
 * its process ended: the window stays open and the close request stays
 * pending until the user tries again (`close`) or keeps the app open
 * (`cancel`).
 */
export const NATIVE_CLEANUP_UNCONFIRMED = "nativeCleanupUnconfirmed";

function isNativeCleanupUnconfirmed(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === NATIVE_CLEANUP_UNCONFIRMED
  );
}

/** A write that has not settled by then is treated as failed. */
export const CLOSE_FLUSH_TIMEOUT_MS = 5000;

export interface CloseCoordinatorOptions {
  /** Completes pending and in-flight settings writes. */
  readonly flush: () => Promise<FlushOutcome>;
  /** Sends the answer to the backend. */
  readonly respond: (response: CloseResponse) => Promise<unknown>;
  /** The latest settings could not be saved; the user must decide. */
  readonly onSaveFailed: (code: SettingsErrorCode) => void;
  /** Native Core did not confirm its end; the window stays open. */
  readonly onCleanupUnconfirmed: () => void;
  readonly timeoutMs?: number;
}

export interface CloseCoordinator {
  /** Handles a close request; repeated requests while busy are ignored. */
  request(): Promise<void>;
  /** After a failed save: close anyway. */
  closeWithoutSaving(): Promise<void>;
  /** After unconfirmed Native Core cleanup: try closing again. */
  retryClose(): Promise<void>;
  /** After a failed save or unconfirmed cleanup: keep the app open. */
  keepOpen(): Promise<void>;
  /** True while unconfirmed Native Core cleanup awaits the user's decision. */
  awaitingCleanupDecision(): boolean;
}

type Phase =
  | "idle"
  | "saving"
  | "awaitingUser"
  | "closing"
  | "awaitingCleanupDecision";

function withTimeout(
  work: Promise<FlushOutcome>,
  timeoutMs: number,
): Promise<FlushOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<FlushOutcome>((resolve) => {
    timer = setTimeout(
      () => resolve({ ok: false, code: "ipcFailed" }),
      timeoutMs,
    );
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

export function createCloseCoordinator({
  flush,
  respond,
  onSaveFailed,
  onCleanupUnconfirmed,
  timeoutMs = CLOSE_FLUSH_TIMEOUT_MS,
}: CloseCoordinatorOptions): CloseCoordinator {
  let phase: Phase = "idle";

  async function send(response: CloseResponse): Promise<boolean> {
    try {
      await respond(response);
      return true;
    } catch {
      return false;
    }
  }

  async function close() {
    phase = "closing";
    try {
      await respond("close");
    } catch (error) {
      if (isNativeCleanupUnconfirmed(error)) {
        // Never reported as closed: the user tries again or keeps it open.
        phase = "awaitingCleanupDecision";
        onCleanupUnconfirmed();
        return;
      }
      // If the backend cannot be reached the window stays open; a later
      // close request starts over.
      phase = "idle";
    }
  }

  return {
    async request() {
      if (phase !== "idle") return;
      phase = "saving";
      await send("acknowledge");
      const outcome = await withTimeout(
        flush().catch((): FlushOutcome => ({ ok: false, code: "ipcFailed" })),
        timeoutMs,
      );
      if (outcome.ok) {
        await close();
        return;
      }
      phase = "awaitingUser";
      onSaveFailed(outcome.code);
    },
    async closeWithoutSaving() {
      if (phase === "awaitingUser") await close();
    },
    async retryClose() {
      if (phase === "awaitingCleanupDecision") await close();
    },
    async keepOpen() {
      if (phase !== "awaitingUser" && phase !== "awaitingCleanupDecision") {
        return;
      }
      phase = "idle";
      await send("cancel");
    },
    awaitingCleanupDecision: () => phase === "awaitingCleanupDecision",
  };
}

/** Sends close responses through the narrowly scoped lifecycle command. */
export function createCloseResponder(
  invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown>,
): (response: CloseResponse) => Promise<unknown> {
  return (response) => invoke(LIFECYCLE_COMMANDS.closeResponse, { response });
}
