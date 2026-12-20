let webgl2Available: boolean | undefined;

/**
 * three.js (r163+) requires WebGL 2. Probed once with a throwaway context that
 * is released immediately. A failed renderer creation inside React Three
 * Fiber happens asynchronously and is not caught by React error boundaries,
 * so availability is checked before the Canvas is mounted.
 */
export function isWebgl2Available(): boolean {
  if (webgl2Available === undefined) {
    try {
      const gl = document.createElement("canvas").getContext("webgl2");
      webgl2Available = gl !== null;
      gl?.getExtension("WEBGL_lose_context")?.loseContext();
    } catch {
      webgl2Available = false;
    }
  }
  return webgl2Available;
}
