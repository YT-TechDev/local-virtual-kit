import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useState } from "react";
import type { SettingsErrorCode } from "../settings/adapter";
import type { FlushOutcome } from "../settings/persistence";
import {
  CLOSE_REQUESTED_EVENT,
  createCloseCoordinator,
  createCloseResponder,
} from "./closeCoordinator";

export interface CloseGuard {
  /** Set while the user must decide after a failed save on close. */
  readonly failure: SettingsErrorCode | null;
  /** Set while the user must decide after unconfirmed Native Core cleanup. */
  readonly cleanupUnconfirmed: boolean;
  readonly busy: boolean;
  readonly closeWithoutSaving: () => void;
  readonly retryClose: () => void;
  readonly keepOpen: () => void;
}

/** Waits for settings writes before the desktop window closes. */
export function useCloseCoordinator(
  enabled: boolean,
  flush: () => Promise<FlushOutcome>,
): CloseGuard {
  const [failure, setFailure] = useState<SettingsErrorCode | null>(null);
  const [cleanupUnconfirmed, setCleanupUnconfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [coordinator] = useState(() =>
    enabled
      ? createCloseCoordinator({
          flush,
          respond: createCloseResponder(invoke),
          onSaveFailed: setFailure,
          onCleanupUnconfirmed: () => setCleanupUnconfirmed(true),
        })
      : null,
  );

  useEffect(() => {
    if (!coordinator) return;
    const onRequest = () => void coordinator.request();
    window.addEventListener(CLOSE_REQUESTED_EVENT, onRequest);
    return () => window.removeEventListener(CLOSE_REQUESTED_EVENT, onRequest);
  }, [coordinator]);

  const decide = useCallback(
    async (choice: "close" | "retry" | "keep") => {
      if (!coordinator) return;
      setBusy(true);
      if (choice === "close") await coordinator.closeWithoutSaving();
      else if (choice === "retry") await coordinator.retryClose();
      else await coordinator.keepOpen();
      setBusy(false);
      setFailure(null);
      // Cleanup may be unconfirmed again after this decision.
      setCleanupUnconfirmed(coordinator.awaitingCleanupDecision());
    },
    [coordinator],
  );

  return {
    failure,
    cleanupUnconfirmed,
    busy,
    closeWithoutSaving: useCallback(() => void decide("close"), [decide]),
    retryClose: useCallback(() => void decide("retry"), [decide]),
    keepOpen: useCallback(() => void decide("keep"), [decide]),
  };
}
