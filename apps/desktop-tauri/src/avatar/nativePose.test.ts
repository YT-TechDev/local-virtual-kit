import { describe, expect, it } from "vitest";
import { sampleAgeMs } from "../runtime/frameFreshness";
import {
  NATIVE_FRAME_STALE_MS,
  type NativeMotionFrame,
} from "../runtime/nativeRuntime";
import {
  createNativeSession,
  type NativeFrameSample,
} from "../runtime/nativeSession";
import { DEFAULT_SETTINGS } from "../settings/types";
import {
  NEUTRAL_FACE_POSE,
  eyeScale,
  mapNativeFrameToPose,
  nativePoseAt,
} from "./nativePose";

const FRAME: NativeMotionFrame = {
  schemaVersion: 1,
  timestampMs: 100,
  source: "native",
  tracking: { status: "tracking", confidence: 0.9 },
  face: {
    position: { x: 0.25, y: -0.5, z: 2 },
    rotation: { pitch: 0.2, yaw: -1.5, roll: 0.1 },
  },
  eyes: { leftOpen: 1.2, rightOpen: -0.1, gaze: { x: 0.3, y: -3 } },
  mouth: { open: 0.4, smile: 0.5 },
};

const sample = (
  patch: Partial<NativeFrameSample> = {},
  frame: NativeMotionFrame = FRAME,
): NativeFrameSample => ({
  frame,
  sessionId: 1,
  ageMs: 10,
  receivedAtMs: 1000,
  ...patch,
});

describe("native pose mapping", () => {
  it("follows the Web Preview mapping conventions", () => {
    expect(mapNativeFrameToPose(FRAME)).toEqual({
      rootPosition: [0.25 * 3.2, -0.5 * 2.4, 1 * 0.9],
      headRotation: [0.2, -1, 0.1],
      eyeOpen: { left: 1, right: 0 },
      gaze: [0.3, -1],
      mouth: { open: 0.4, smile: 0.5 },
    });
  });

  it("maps openness to the avatar's eye height", () => {
    expect(eyeScale(1)).toBe(1);
    expect(eyeScale(0)).toBeCloseTo(0.25);
  });

  it("renders a fresh tracking frame", () => {
    expect(nativePoseAt(sample(), 1500)).toEqual(mapNativeFrameToPose(FRAME));
  });

  it("is neutral without a usable frame", () => {
    expect(nativePoseAt(null, 1000)).toBeNull();
    for (const status of ["lost", "not_started"] as const) {
      expect(
        nativePoseAt(
          sample({}, { ...FRAME, tracking: { status, confidence: 0 } }),
          1000,
        ),
      ).toBeNull();
    }
    expect(NEUTRAL_FACE_POSE).toEqual({
      rootPosition: [0, 0, 0],
      headRotation: [0, 0, 0],
      eyeOpen: { left: 1, right: 1 },
      gaze: [0, 0],
      mouth: { open: 0, smile: 0 },
    });
  });

  it("goes neutral once the frame is stale, also when polling stalls", () => {
    const s = sample({ ageMs: 100, receivedAtMs: 1000 });
    expect(sampleAgeMs(s, 1500)).toBe(600);
    expect(sampleAgeMs(s, 900)).toBe(100);
    const lastFresh = 1000 + NATIVE_FRAME_STALE_MS - 100;
    expect(nativePoseAt(s, lastFresh)).not.toBeNull();
    expect(nativePoseAt(s, lastFresh + 1)).toBeNull();
    expect(
      nativePoseAt(sample({ ageMs: NATIVE_FRAME_STALE_MS + 1 }), 1000),
    ).toBeNull();
  });

  it("drives head and expression from a camera session, without a fallback", async () => {
    let frame: NativeMotionFrame | null = FRAME;
    const respond = async () => ({
      phase: "running" as const,
      route: "camera" as const,
      requestedCapture: DEFAULT_SETTINGS.camera,
      cameraSupported: true,
      upperBodyEnabled: false,
      sessionId: 1,
      containment: "windowsJobObject" as const,
      frame,
      frameAgeMs: 10,
      effectiveUpperBody: null,
      poseDiagnostics: null,
      poseRecovery: null,
      helperSessionDiagnostics: null,
      framesAccepted: 1,
      framesRejected: 0,
      noFrameWarning: false,
      obsOutput: {
        phase: "disabled" as const,
        generation: null,
        clients: 0,
        framesPublished: 0,
        acceptFailing: false,
      },
      cleanupPending: false,
      error: null,
      exitCode: null,
      shuttingDown: false,
      operationPending: false,
    });
    const timers: (() => void)[] = [];
    const session = createNativeSession(
      { start: respond, stop: respond, snapshot: respond },
      { now: () => 1000, setTimer: (callback) => timers.push(callback) },
    );
    session.attach();
    const poll = async () => {
      timers.pop()?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
      return nativePoseAt(session.latestFrame(), 1000);
    };
    expect(await poll()).toEqual(mapNativeFrameToPose(FRAME));
    // Face loss, no fresh frame, recovery: never an invented movement.
    frame = { ...FRAME, tracking: { status: "lost", confidence: 0 } };
    expect(await poll()).toBeNull();
    frame = null;
    expect(await poll()).toBeNull();
    frame = FRAME;
    expect(await poll()).toEqual(mapNativeFrameToPose(FRAME));
  });
});
