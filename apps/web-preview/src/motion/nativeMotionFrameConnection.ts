import type {
  AnyMotionFrame,
  MotionFrame,
  MotionFrameV2,
  UpperBodyRegion,
} from "@lvk/motion-protocol";
import type { NativeMotionFrameRuntime } from "./nativeMotionFrameRuntime";
import type { NativeMotionConnectionStatus } from "./nativeMotionFrameLifecycle";
import { parseFreshNativeMotionFrame } from "./nativeMotionFrameAcceptance";
import { isNativeFallbackReady } from "./nativeMotionFrameFallback";
import {
  getNativeMotionConnectingStatus,
  getNativeMotionReconnectStatus,
} from "./nativeMotionFrameLifecycle";
import { UpperBodyFreshness } from "./upperBodyFreshness";

export type NativeMotionFaceFrame =
  | MotionFrame
  | (Omit<MotionFrameV2, "upperBody"> & { upperBody?: never });

export type NativeMotionFrameConnectionCallbacks = {
  setLatestFrame: (frame: NativeMotionFaceFrame | null) => void;
  setConnectionStatus: (status: NativeMotionConnectionStatus) => void;
};

declare const nativeMotionConnectionIdentityBrand: unique symbol;

/**
 * Opaque identity of one WebSocket connection. A new identity is created for
 * every socket, and identities are compared by reference only, so they cannot
 * collide across reconnects or hook recreation. Observation ids are scoped to
 * one identity.
 */
export type NativeMotionConnectionIdentity = {
  readonly [nativeMotionConnectionIdentityBrand]: true;
};

/** One coherent read of the effective body and the connection it belongs to. */
export type NativeUpperBodySession = {
  readonly connection: NativeMotionConnectionIdentity;
  readonly body: UpperBodyRegion | null;
};

export type NativeMotionFrameConnection = {
  start: () => void;
  stop: () => void;
  readUpperBody: () => UpperBodyRegion | null;
  readUpperBodySession: () => NativeUpperBodySession | null;
};

type SocketSession = {
  socket: WebSocket;
  identity: NativeMotionConnectionIdentity;
  versionLock: AnyMotionFrame["schemaVersion"] | null;
  latestTimestampMs: number;
  upperBody: UpperBodyFreshness | null;
  rejectedFrameCount: number;
};

type ScheduledTimer = {
  handle: number;
};

export const createNativeMotionFrameConnection = (options: {
  runtime: NativeMotionFrameRuntime;
  callbacks: NativeMotionFrameConnectionCallbacks;
  url: string;
  reconnectDelayMs: number;
  staleFrameTimeoutMs: number;
}): NativeMotionFrameConnection => {
  const { runtime, callbacks, url, reconnectDelayMs, staleFrameTimeoutMs } =
    options;

  let session: SocketSession | null = null;
  let reconnectTimer: ScheduledTimer | undefined;
  let staleFrameTimer: ScheduledTimer | undefined;
  let isStopped = false;
  let hasAttemptedConnection = false;

  const clearReconnectTimer = () => {
    const timer = reconnectTimer;
    reconnectTimer = undefined;
    if (timer !== undefined) {
      runtime.clearTimeout(timer.handle);
    }
  };

  const clearStaleFrameTimer = () => {
    const timer = staleFrameTimer;
    staleFrameTimer = undefined;
    if (timer !== undefined) {
      runtime.clearTimeout(timer.handle);
    }
  };

  const clearNativeFrame = () => {
    callbacks.setLatestFrame(null);
  };

  const markFallbackIfSocketIsOpen = () => {
    if (
      !isNativeFallbackReady(
        isStopped,
        session?.socket.readyState ?? null,
        WebSocket.OPEN,
      )
    ) {
      return;
    }

    session?.upperBody?.expire(runtime.now());
    clearNativeFrame();
    callbacks.setConnectionStatus("fallback");
  };

  const resetStaleFrameTimer = () => {
    clearStaleFrameTimer();
    const timer: ScheduledTimer = {
      handle: runtime.setTimeout(() => {
        if (staleFrameTimer !== timer) {
          return;
        }
        staleFrameTimer = undefined;
        markFallbackIfSocketIsOpen();
      }, staleFrameTimeoutMs),
    };
    staleFrameTimer = timer;
  };

  const scheduleReconnect = () => {
    const reconnectStatus = getNativeMotionReconnectStatus(
      isStopped,
      reconnectTimer !== undefined,
    );
    if (reconnectStatus === null) {
      return;
    }

    clearStaleFrameTimer();
    const timer: ScheduledTimer = {
      handle: runtime.setTimeout(() => {
        if (reconnectTimer !== timer) {
          return;
        }
        reconnectTimer = undefined;
        connect();
      }, reconnectDelayMs),
    };
    reconnectTimer = timer;
    clearNativeFrame();
    callbacks.setConnectionStatus(reconnectStatus);
  };

  function connect() {
    if (isStopped || session !== null || reconnectTimer !== undefined) {
      return;
    }

    const activeWebSocket = runtime.createWebSocket(url);
    session = {
      socket: activeWebSocket,
      identity: Object.freeze({}) as NativeMotionConnectionIdentity,
      versionLock: null,
      latestTimestampMs: -Infinity,
      upperBody: null,
      rejectedFrameCount: 0,
    };

    activeWebSocket.onopen = () => {
      if (
        session?.socket !== activeWebSocket ||
        activeWebSocket.readyState !== WebSocket.OPEN
      ) {
        return;
      }

      resetStaleFrameTimer();
      callbacks.setConnectionStatus("connected_waiting_for_frame");
    };

    activeWebSocket.onmessage = (event: MessageEvent<unknown>) => {
      const receivedAtMs = runtime.now();
      const current = session;
      if (
        current?.socket !== activeWebSocket ||
        activeWebSocket.readyState !== WebSocket.OPEN
      ) {
        return;
      }

      const frame = parseFreshNativeMotionFrame(
        event.data,
        current.latestTimestampMs,
      );
      if (
        frame === null ||
        (current.versionLock !== null &&
          frame.schemaVersion !== current.versionLock)
      ) {
        current.rejectedFrameCount = Math.min(
          current.rejectedFrameCount + 1,
          65_535,
        );
        return;
      }

      current.versionLock = frame.schemaVersion;
      current.latestTimestampMs = frame.timestampMs;

      let faceFrame: NativeMotionFaceFrame;
      if (frame.schemaVersion === 2) {
        const { upperBody, ...face } = frame;
        current.upperBody ??= new UpperBodyFreshness();
        current.upperBody.accept(upperBody, receivedAtMs);
        faceFrame = face;
      } else {
        faceFrame = frame;
      }

      resetStaleFrameTimer();
      callbacks.setLatestFrame(faceFrame);
      if (session === current) {
        callbacks.setConnectionStatus("connected");
      }
    };

    activeWebSocket.onerror = () => {
      if (session?.socket !== activeWebSocket) {
        return;
      }

      activeWebSocket.close();
    };

    activeWebSocket.onclose = () => {
      if (session?.socket !== activeWebSocket) {
        return;
      }

      session = null;
      scheduleReconnect();
    };

    const connectingStatus = getNativeMotionConnectingStatus(
      hasAttemptedConnection,
    );
    hasAttemptedConnection = true;
    clearNativeFrame();
    callbacks.setConnectionStatus(connectingStatus);
  }

  const readUpperBodySession = (): NativeUpperBodySession | null => {
    if (session?.socket.readyState !== WebSocket.OPEN) {
      return null;
    }
    return {
      connection: session.identity,
      body: session.upperBody?.read(runtime.now()) ?? null,
    };
  };

  return {
    start: () => {
      connect();
    },
    stop: () => {
      isStopped = true;
      const socket = session?.socket;
      session = null;
      clearReconnectTimer();
      clearStaleFrameTimer();
      socket?.close();
    },
    readUpperBody: () => readUpperBodySession()?.body ?? null,
    readUpperBodySession,
  };
};
