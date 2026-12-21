import { useSyncExternalStore } from "react";
import type {
  NativeCounters,
  NativeSession,
  NativeSessionStatus,
} from "./nativeSession";

export function useNativeStatus(session: NativeSession): NativeSessionStatus {
  return useSyncExternalStore(
    session.subscribeStatus,
    session.getStatus,
    session.getStatus,
  );
}

/** Frame counters change at the polling rate; read them only where shown. */
export function useNativeCounters(session: NativeSession): NativeCounters {
  return useSyncExternalStore(
    session.subscribeCounters,
    session.getCounters,
    session.getCounters,
  );
}
