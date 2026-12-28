import { useCallback, useEffect, useRef, useState } from "react";
import {
  NativeMotionDiagnostics,
  type NativeMotionReport,
} from "../motion/nativeMotionDiagnostics";
import {
  createNativeMotionFrameConnection,
  type NativeMotionFaceFrame,
  type NativeMotionFrameConnection,
} from "../motion/nativeMotionFrameConnection";
import type { NativeMotionConnectionStatus } from "../motion/nativeMotionFrameLifecycle";
import { createBrowserNativeMotionFrameRuntime } from "../motion/nativeMotionFrameRuntime";
export type { NativeMotionConnectionStatus } from "../motion/nativeMotionFrameLifecycle";

export const NATIVE_MOTION_WS_URL = "ws://127.0.0.1:45731/motion";
export const RECONNECT_DELAY_MS = 1000;
export const NATIVE_FRAME_STALE_TIMEOUT_MS = 1800;

type NativeMotionFrameState = {
  latestFrame: NativeMotionFaceFrame | null;
  readUpperBody: NativeMotionFrameConnection["readUpperBody"];
  readUpperBodySession: NativeMotionFrameConnection["readUpperBodySession"];
  /** Counts since the native source was enabled; null while it is not. */
  readDiagnostics: () => NativeMotionReport | null;
  connectionStatus: NativeMotionConnectionStatus;
  receivedFrameCount: number;
  lastFrameReceivedAtMs: number | null;
};

export function useNativeMotionFrame(enabled: boolean): NativeMotionFrameState {
  const [latestFrame, setLatestFrame] = useState<NativeMotionFaceFrame | null>(
    null,
  );
  const [connectionStatus, setConnectionStatus] =
    useState<NativeMotionConnectionStatus>("disabled");
  const [receivedFrameCount, setReceivedFrameCount] = useState(0);
  const [lastFrameReceivedAtMs, setLastFrameReceivedAtMs] = useState<
    number | null
  >(null);
  const connectionRef = useRef<NativeMotionFrameConnection | null>(null);
  const diagnosticsRef = useRef<NativeMotionDiagnostics | null>(null);
  const readUpperBody = useCallback(
    () => (enabled ? (connectionRef.current?.readUpperBody() ?? null) : null),
    [enabled],
  );
  const readUpperBodySession = useCallback(
    () =>
      enabled ? (connectionRef.current?.readUpperBodySession() ?? null) : null,
    [enabled],
  );
  const readDiagnostics = useCallback(
    () => diagnosticsRef.current?.report() ?? null,
    [],
  );

  useEffect(() => {
    const resetNativeFrameState = () => {
      setLatestFrame(null);
      setConnectionStatus("disabled");
      setReceivedFrameCount(0);
      setLastFrameReceivedAtMs(null);
    };

    resetNativeFrameState();
    if (!enabled) {
      return;
    }

    const setReceivedNativeFrame = (frame: NativeMotionFaceFrame | null) => {
      setLatestFrame(frame);

      if (frame === null) {
        return;
      }

      setReceivedFrameCount((count) => count + 1);
      setLastFrameReceivedAtMs(Date.now());
    };

    const runtime = createBrowserNativeMotionFrameRuntime();
    const diagnostics = new NativeMotionDiagnostics();
    const connection = createNativeMotionFrameConnection({
      runtime,
      callbacks: {
        setLatestFrame: setReceivedNativeFrame,
        setConnectionStatus,
      },
      url: NATIVE_MOTION_WS_URL,
      reconnectDelayMs: RECONNECT_DELAY_MS,
      staleFrameTimeoutMs: NATIVE_FRAME_STALE_TIMEOUT_MS,
      diagnostics,
    });
    connectionRef.current = connection;
    diagnosticsRef.current = diagnostics;
    connection.start();

    return () => {
      connectionRef.current = null;
      diagnosticsRef.current = null;
      connection.stop();
    };
  }, [enabled]);

  return {
    latestFrame: enabled ? latestFrame : null,
    readUpperBody,
    readUpperBodySession,
    readDiagnostics,
    connectionStatus: enabled ? connectionStatus : "disabled",
    receivedFrameCount: enabled ? receivedFrameCount : 0,
    lastFrameReceivedAtMs: enabled ? lastFrameReceivedAtMs : null,
  };
}
