export type NativeMotionFrameRuntime = {
  createWebSocket: (url: string) => WebSocket;
  now: () => number;
  setTimeout: typeof window.setTimeout;
  clearTimeout: typeof window.clearTimeout;
};

export const createBrowserNativeMotionFrameRuntime =
  (): NativeMotionFrameRuntime => ({
    createWebSocket: (url) => new WebSocket(url),
    now: () => performance.now(),
    setTimeout: window.setTimeout.bind(window),
    clearTimeout: window.clearTimeout.bind(window),
  });
