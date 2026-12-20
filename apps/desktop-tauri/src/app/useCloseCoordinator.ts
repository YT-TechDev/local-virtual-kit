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
  readonly busy: boolean;
  readonly closeWithoutSaving: () => void;
  readonly keepOpen: () => void;
}

/** Waits for settings writes before the desktop window closes. */
export function useCloseCoordinator(
  enabled: boolean,
  flush: () => Promise<FlushOutcome>,
): CloseGuard {
  const [failure, setFailure] = useState<SettingsErrorCode | null>(null);
  const [busy, setBusy] = useState(false);
  const [coordinator] = useState(() =>
    enabled
      ? createCloseCoordinator({
          flush,
          respond: createCloseResponder(invoke),
          onSaveFailed: setFailure,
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
    async (choice: "close" | "keep") => {
      if (!coordinator) return;
      setBusy(true);
      if (choice === "close") await coordinator.closeWithoutSaving();
      else await coordinator.keepOpen();
      setBusy(false);
      setFailure(null);
    },
    [coordinator],
  );

  return {
    failure,
    busy,
    closeWithoutSaving: useCallback(() => void decide("close"), [decide]),
    keepOpen: useCallback(() => void decide("keep"), [decide]),
  };
}
