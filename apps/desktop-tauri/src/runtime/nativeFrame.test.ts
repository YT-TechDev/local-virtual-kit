import { parsePublicMotionFrameText } from "@lvk/motion-protocol";
import { describe, expect, it } from "vitest";
import corpus from "../../fixtures/motion-frames/native-v1-vectors.json";
import type { InvokeFn } from "../settings/tauriAdapter";
import {
  NATIVE_RUNTIME_COMMANDS,
  NativeRuntimeIpcError,
  createNativeRuntimeClient,
  parseNativeFrame,
  parseNativeRuntimeSnapshot,
} from "./nativeRuntime";

type Vector =
  | { name: string; line: string; accept: unknown }
  | { name: string; line: string; reject: string };

const vectors = corpus.vectors as Vector[];

const REASONS = {
  too_large: "tooLarge",
  invalid_json: "invalidJson",
  unsupported_version: "unsupportedVersion",
  invalid_frame: "invalidFrame",
  not_string: "invalidFrame",
} as const;

/** The native route: the shared parser, then version 1 and source native. */
function routeOutcome(line: string) {
  const parsed = parsePublicMotionFrameText(line);
  if (!parsed.ok) return { reject: REASONS[parsed.reason] };
  if (parsed.version !== 1) return { reject: "unsupportedVersion" };
  if (parsed.frame.source !== "native") return { reject: "nonNativeSource" };
  return { accept: parsed.frame };
}

const NATIVE_FRAME = {
  schemaVersion: 1,
  timestampMs: 17,
  source: "native",
  tracking: { status: "tracking", confidence: 1 },
  face: {
    position: { x: 0.1, y: -0.2, z: 0 },
    rotation: { pitch: 0.01, yaw: -0.02, roll: 0.03 },
  },
  eyes: { leftOpen: 0.9, rightOpen: 0.8, gaze: { x: 0.1, y: -0.1 } },
  mouth: { open: 0.3, smile: 0.4 },
} as const;

const SNAPSHOT = {
  phase: "running",
  route: "camera",
  cameraSupported: true,
  sessionId: 2,
  containment: "windowsJobObject",
  frame: NATIVE_FRAME,
  frameAgeMs: 12,
  framesAccepted: 40,
  framesRejected: 1,
  noFrameWarning: false,
  cleanupPending: false,
  error: null,
  exitCode: null,
  shuttingDown: false,
  operationPending: false,
} as const;

describe("shared native v1 vectors", () => {
  it("covers accepted and rejected lines", () => {
    expect(vectors.filter((v) => "accept" in v).length).toBeGreaterThan(5);
    expect(vectors.filter((v) => "reject" in v).length).toBeGreaterThan(10);
  });

  // The Rust projection is checked against the same file, so the webview
  // and the backend agree with the shared MotionFrame contract.
  it.each(vectors)("$name", (vector) => {
    const outcome = routeOutcome(vector.line);
    if ("accept" in vector) {
      expect(outcome).toEqual({ accept: vector.accept });
      // What the backend serves is accepted again, unchanged.
      expect(parseNativeFrame(vector.accept)).toEqual(vector.accept);
    } else {
      expect(outcome).toEqual({ reject: vector.reject });
    }
  });
});

describe("native frame validation", () => {
  it("returns a fresh canonical projection", () => {
    const input = {
      ...NATIVE_FRAME,
      extra: true,
      face: { ...NATIVE_FRAME.face },
    };
    const frame = parseNativeFrame(input);
    expect(frame).toEqual(NATIVE_FRAME);
    expect(frame).not.toBe(input);
    expect(Object.keys(frame!)).toEqual([
      "schemaVersion",
      "timestampMs",
      "source",
      "tracking",
      "face",
      "eyes",
      "mouth",
    ]);
  });

  it("rejects dummy, v2 and malformed frames", () => {
    expect(parseNativeFrame({ ...NATIVE_FRAME, source: "dummy" })).toBeNull();
    expect(
      parseNativeFrame({
        ...NATIVE_FRAME,
        schemaVersion: 2,
        upperBody: { state: "unavailable" },
      }),
    ).toBeNull();
    expect(
      parseNativeFrame({ ...NATIVE_FRAME, mouth: { open: "0.3", smile: 0 } }),
    ).toBeNull();
    expect(parseNativeFrame(null)).toBeNull();
    expect(parseNativeFrame(JSON.stringify(NATIVE_FRAME))).toBeNull();
  });
});

describe("runtime snapshot validation", () => {
  it("accepts the backend wire format", () => {
    expect(parseNativeRuntimeSnapshot(SNAPSHOT)).toEqual(SNAPSHOT);
    const idle = {
      ...SNAPSHOT,
      phase: "idle",
      route: null,
      cameraSupported: false,
      sessionId: null,
      containment: "childProcess",
      frame: null,
      frameAgeMs: null,
      framesAccepted: 0,
      framesRejected: 0,
    };
    expect(parseNativeRuntimeSnapshot(idle)).toEqual(idle);
    const failed = {
      ...idle,
      phase: "error",
      route: "dummy",
      sessionId: 3,
      error: "startupExit",
      exitCode: 3221225781,
    };
    expect(parseNativeRuntimeSnapshot(failed)).toEqual(failed);
    // A start refused before any session existed names only its route.
    const refused = {
      ...idle,
      phase: "error",
      route: "camera",
      error: "modelNotConfigured",
    };
    expect(parseNativeRuntimeSnapshot(refused)).toEqual(refused);
  });

  it("serves only the canonical frame projection", () => {
    const parsed = parseNativeRuntimeSnapshot({
      ...SNAPSHOT,
      frame: { ...NATIVE_FRAME, debug: "x" },
    });
    expect(parsed?.frame).toEqual(NATIVE_FRAME);
  });

  it.each([
    ["unknown phase", { phase: "paused" }],
    ["unknown route", { route: "opencv" }],
    ["session without a route", { route: null }],
    ["missing route", { route: undefined }],
    ["string camera support", { cameraSupported: "true" }],
    ["unknown error code", { error: "crashed" }],
    ["unknown containment", { containment: "none" }],
    ["negative counter", { framesAccepted: -1 }],
    ["fractional session id", { sessionId: 1.5 }],
    ["string flag", { cleanupPending: "false" }],
    ["missing shutdown flag", { shuttingDown: undefined }],
    ["string pending flag", { operationPending: "true" }],
    ["fractional exit code", { exitCode: 0.5 }],
    ["non-native frame", { frame: { ...NATIVE_FRAME, source: "dummy" } }],
    ["v2 frame", { frame: { ...NATIVE_FRAME, schemaVersion: 2 } }],
    ["frame without a session", { sessionId: null }],
    ["frame without an age", { frameAgeMs: null }],
  ])("rejects a snapshot with %s", (_, patch) => {
    expect(parseNativeRuntimeSnapshot({ ...SNAPSHOT, ...patch })).toBeNull();
  });

  it("rejects missing fields and non-objects", () => {
    const missing: Record<string, unknown> = { ...SNAPSHOT };
    delete missing.exitCode;
    expect(parseNativeRuntimeSnapshot(missing)).toBeNull();
    expect(parseNativeRuntimeSnapshot(null)).toBeNull();
    expect(parseNativeRuntimeSnapshot([SNAPSHOT])).toBeNull();
  });
});

describe("native runtime client", () => {
  it("calls the fixed commands with nothing but the closed route", async () => {
    const calls: { command: string; args?: Record<string, unknown> }[] = [];
    const invoke: InvokeFn = async (command, args) => {
      calls.push({ command, args });
      return SNAPSHOT;
    };
    const client = createNativeRuntimeClient(invoke);
    await client.start("dummy");
    await client.start("camera");
    await client.snapshot();
    await client.stop();
    expect(calls).toEqual([
      { command: NATIVE_RUNTIME_COMMANDS.start, args: { route: "dummy" } },
      { command: NATIVE_RUNTIME_COMMANDS.start, args: { route: "camera" } },
      { command: NATIVE_RUNTIME_COMMANDS.snapshot, args: undefined },
      { command: NATIVE_RUNTIME_COMMANDS.stop, args: undefined },
    ]);
  });

  it("reports IPC failures and unexpected responses by code only", async () => {
    const failing = createNativeRuntimeClient(async () => {
      throw new Error("native_runtime_start not allowed by ACL");
    });
    const error = await failing.start("camera").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NativeRuntimeIpcError);
    expect((error as NativeRuntimeIpcError).code).toBe("ipcFailed");
    expect((error as Error).message).not.toContain("ACL");

    const invalid = createNativeRuntimeClient(async () => ({ phase: "x" }));
    const invalidError = await invalid.snapshot().catch((e: unknown) => e);
    expect((invalidError as NativeRuntimeIpcError).code).toBe(
      "invalidResponse",
    );
  });
});
