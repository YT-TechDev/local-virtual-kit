import { parsePublicMotionFrameText } from "@lvk/motion-protocol";
import { describe, expect, it } from "vitest";
import corpusV1 from "../../fixtures/motion-frames/native-v1-vectors.json";
import corpusV2 from "../../fixtures/motion-frames/native-v2-vectors.json";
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

const CORPORA = [
  { version: 1 as const, vectors: corpusV1.vectors as Vector[] },
  { version: 2 as const, vectors: corpusV2.vectors as Vector[] },
];

const REASONS = {
  too_large: "tooLarge",
  invalid_json: "invalidJson",
  unsupported_version: "unsupportedVersion",
  invalid_frame: "invalidFrame",
  not_string: "invalidFrame",
} as const;

/** One session: the shared parser, then its version and source native. */
function sessionOutcome(line: string, version: 1 | 2) {
  const parsed = parsePublicMotionFrameText(line);
  if (!parsed.ok) return { reject: REASONS[parsed.reason] };
  if (parsed.version !== version) return { reject: "unsupportedVersion" };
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

const CAPTURE = { index: 1, width: 1280, height: 720, fps: 29.97 };

const SNAPSHOT = {
  phase: "running",
  route: "camera",
  requestedCapture: CAPTURE,
  cameraSupported: true,
  upperBodyEnabled: false,
  sessionId: 2,
  containment: "windowsJobObject",
  frame: NATIVE_FRAME,
  frameAgeMs: 12,
  effectiveUpperBody: null,
  poseDiagnostics: null,
  poseRecovery: null,
  helperSessionDiagnostics: null,
  framesAccepted: 40,
  framesRejected: 1,
  noFrameWarning: false,
  obsOutput: {
    phase: "disabled",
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
} as const;

const PARTIAL = {
  state: "partial",
  observationId: 7,
  ageMs: 20,
  parts: { leftUpperArm: { x: 0, y: -1, z: 0 } },
} as const;

const NATIVE_FRAME_V2 = {
  ...NATIVE_FRAME,
  schemaVersion: 2,
  upperBody: PARTIAL,
} as const;

const SNAPSHOT_V2 = {
  ...SNAPSHOT,
  route: "cameraUpperBody",
  upperBodyEnabled: true,
  frame: NATIVE_FRAME_V2,
  effectiveUpperBody: { region: PARTIAL, remainingMs: 370 },
} as const;

describe.each(CORPORA)(
  "shared native v$version vectors",
  ({ version, vectors }) => {
    it("covers accepted and rejected lines", () => {
      expect(vectors.filter((v) => "accept" in v).length).toBeGreaterThan(5);
      expect(vectors.filter((v) => "reject" in v).length).toBeGreaterThan(10);
    });

    // The Rust projection is checked against the same file, so the webview
    // and the backend agree with the shared MotionFrame contract.
    it.each(vectors)("$name", (vector) => {
      const outcome = sessionOutcome(vector.line, version);
      if ("accept" in vector) {
        // Compared as JSON, which has no negative zero.
        const json = (value: unknown) => JSON.parse(JSON.stringify(value));
        expect(json(outcome)).toEqual({ accept: json(vector.accept) });
        // What the backend serves is accepted again, unchanged; only the
        // Face lane of a v2 frame is exposed.
        const face = { ...(json(vector.accept) as Record<string, unknown>) };
        delete face.upperBody;
        expect(json(parseNativeFrame(vector.accept))).toEqual(face);
      } else {
        expect(outcome).toEqual({ reject: vector.reject });
      }
    });
  },
);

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

  it("keeps the raw upper body of a v2 frame out of the result", () => {
    const { upperBody, ...face } = NATIVE_FRAME_V2;
    expect(upperBody.state).toBe("partial");
    expect(parseNativeFrame(NATIVE_FRAME_V2)).toEqual(face);
    expect(parseNativeFrame(NATIVE_FRAME)).not.toHaveProperty("upperBody");
  });

  it.each([
    ["a dummy source", { source: "dummy" }],
    ["no upperBody", { upperBody: undefined }],
    ["an unknown key", { debug: 1 }],
    ["an unknown body state", { upperBody: { state: "tracking" } }],
    [
      "a failed body with parts",
      { upperBody: { ...PARTIAL, state: "failed" } },
    ],
    ["version 1", { schemaVersion: 1 as number, source: "dummy" }],
    ["version 3", { schemaVersion: 3 }],
  ])("rejects a v2 frame with %s", (_, patch) => {
    expect(parseNativeFrame({ ...NATIVE_FRAME_V2, ...patch })).toBeNull();
  });

  it("rejects dummy and malformed frames", () => {
    expect(parseNativeFrame({ ...NATIVE_FRAME, source: "dummy" })).toBeNull();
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
      requestedCapture: null,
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
    for (const error of [
      "upperBodyNotEnabled",
      "cameraConfigInvalid",
      "poseModelNotConfigured",
      "poseModelInvalid",
      "poseHelperUnavailable",
      "checksumLibraryUnavailable",
      "obsPortInUse",
      "obsOutputFailed",
      "obsCleanupUnresolved",
    ]) {
      const body = { ...refused, route: "cameraUpperBody", error };
      expect(parseNativeRuntimeSnapshot(body)).toEqual(body);
    }
  });

  it("ties the frame version to the route of the session", () => {
    for (const route of ["dummy", "camera"]) {
      const requestedCapture = route === "camera" ? CAPTURE : null;
      const snapshot = { ...SNAPSHOT, route, requestedCapture };
      expect(parseNativeRuntimeSnapshot(snapshot)).toEqual(snapshot);
      const body = { ...SNAPSHOT_V2, route, requestedCapture };
      expect(parseNativeRuntimeSnapshot(body)).toBeNull();
      // Nor an upper body without a frame.
      expect(parseNativeRuntimeSnapshot({ ...body, frame: null })).toBeNull();
    }
    expect(
      parseNativeRuntimeSnapshot({ ...SNAPSHOT, route: "cameraUpperBody" }),
    ).toBeNull();
    // Before its first frame the upper-body session has neither.
    const starting = {
      ...SNAPSHOT_V2,
      phase: "starting",
      frame: null,
      frameAgeMs: null,
      effectiveUpperBody: null,
    };
    expect(parseNativeRuntimeSnapshot(starting)).toEqual(starting);
  });

  it("ties a requested capture to the session of a camera route", () => {
    const parse = (patch: object) =>
      parseNativeRuntimeSnapshot({ ...SNAPSHOT, ...patch });
    expect(parse({})?.requestedCapture).toEqual(CAPTURE);
    expect(parseNativeRuntimeSnapshot(SNAPSHOT_V2)?.requestedCapture).toEqual(
      CAPTURE,
    );
    // It stays known while the end of the session is not confirmed.
    const ended = {
      phase: "error",
      error: "terminationUnconfirmed",
      cleanupPending: true,
      frame: null,
      frameAgeMs: null,
    };
    expect(parse(ended)?.requestedCapture).toEqual(CAPTURE);

    expect(parse({ route: "dummy" })).toBeNull();
    expect(parse({ ...ended, sessionId: null })).toBeNull();
    expect(parse({ requestedCapture: null })).toBeNull();
    expect(parse({ requestedCapture: undefined })).toBeNull();
    for (const patch of [
      { index: 17 },
      { width: 0 },
      { height: 480.5 },
      { fps: "60" },
      { backend: "msmf" },
    ]) {
      expect(
        parse({ requestedCapture: { ...CAPTURE, ...patch } }),
        JSON.stringify(patch),
      ).toBeNull();
    }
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
    ["missing upper-body flag", { upperBodyEnabled: undefined }],
    ["string upper-body flag", { upperBodyEnabled: "1" }],
    ["unknown error code", { error: "crashed" }],
    ["unknown containment", { containment: "none" }],
    ["negative counter", { framesAccepted: -1 }],
    ["fractional session id", { sessionId: 1.5 }],
    ["string flag", { cleanupPending: "false" }],
    ["missing shutdown flag", { shuttingDown: undefined }],
    ["string pending flag", { operationPending: "true" }],
    ["fractional exit code", { exitCode: 0.5 }],
    ["non-native frame", { frame: { ...NATIVE_FRAME, source: "dummy" } }],
    ["invalid v2 frame", { frame: { ...NATIVE_FRAME, schemaVersion: 2 } }],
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

describe("OBS output of a snapshot", () => {
  const OFF = SNAPSHOT.obsOutput;
  const LISTENING = {
    phase: "listening",
    generation: 3,
    clients: 2,
    framesPublished: 39,
    acceptFailing: true,
  } as const;
  const stopping = { ...OFF, phase: "stopping", generation: 3 };
  const failed = { ...OFF, phase: "failed" };
  const unresolved = { ...OFF, phase: "cleanupUnresolved", generation: 3 };
  const quiet = { frame: null, frameAgeMs: null, framesAccepted: 0 };
  const parse = (obsOutput: unknown, patch: object = {}) =>
    parseNativeRuntimeSnapshot({ ...SNAPSHOT, ...patch, obsOutput });

  it("accepts every state that the backend can report", () => {
    const starting = { ...quiet, phase: "starting" };
    const error = { ...quiet, phase: "error" };
    const cases: [object, object][] = [
      [OFF, {}],
      [LISTENING, {}],
      [{ ...LISTENING, clients: 0, framesPublished: 0 }, starting],
      [{ ...OFF, phase: "starting" }, starting],
      [stopping, { ...quiet, phase: "stopping" }],
      // The cleanup after an unexpected exit.
      [stopping, { ...error, error: "unexpectedExit" }],
      // A refused start, and an output that ended while the session goes on.
      [failed, { ...error, error: "obsPortInUse" }],
      [{ ...failed, generation: 3 }, {}],
      [unresolved, { ...error, cleanupPending: true }],
    ];
    for (const [obsOutput, patch] of cases) {
      const parsed = parse(obsOutput, patch);
      expect(parsed, JSON.stringify(obsOutput)).not.toBeNull();
      expect(parsed?.obsOutput).toEqual(obsOutput);
    }
  });

  it("keeps only the known fields", () => {
    const more = { ...LISTENING, peers: ["127.0.0.1:50000"] };
    expect(parse(more)?.obsOutput).toEqual(LISTENING);
  });

  it.each([
    ["missing", undefined, {}],
    ["a flag", true, {}],
    ["in an unknown phase", { ...OFF, phase: "open" }, {}],
    ["without a client count", { ...LISTENING, clients: undefined }, {}],
    ["with a negative count", { ...LISTENING, clients: -1 }, {}],
    ["with a fractional count", { ...LISTENING, framesPublished: 0.5 }, {}],
    ["with a string flag", { ...LISTENING, acceptFailing: "false" }, {}],
    ["listening without a generation", { ...LISTENING, generation: null }, {}],
    ["off with a generation", { ...OFF, generation: 3 }, {}],
    ["off with clients", { ...OFF, clients: 1 }, {}],
    ["failed with frames", { ...failed, framesPublished: 1 }, {}],
    ["starting in a running session", { ...OFF, phase: "starting" }, {}],
    ["listening after its session", LISTENING, { ...quiet, phase: "stopped" }],
    ["listening in a failed session", LISTENING, { ...quiet, phase: "error" }],
    [
      "failed without a session",
      failed,
      { ...quiet, phase: "error", sessionId: null },
    ],
    [
      "unconfirmed without a pending cleanup",
      unresolved,
      { ...quiet, phase: "error" },
    ],
  ])("rejects a snapshot whose output is %s", (_, obsOutput, patch) => {
    expect(parse(obsOutput, patch)).toBeNull();
  });
});

describe("effective upper body of a snapshot", () => {
  const parse = (patch: object) =>
    parseNativeRuntimeSnapshot({ ...SNAPSHOT_V2, ...patch });
  const body = (region: unknown, remainingMs: unknown) => ({
    effectiveUpperBody: { region, remainingMs },
  });

  it("accepts it next to the Face lane of a v2 frame", () => {
    const { upperBody, ...face } = NATIVE_FRAME_V2;
    expect(upperBody).toEqual(PARTIAL);
    expect(parse({})).toEqual({ ...SNAPSHOT_V2, frame: face });
    // It outlives the frame: a failure stays visible without fresh frames.
    const failed = {
      frame: null,
      frameAgeMs: 1801,
      ...body({ state: "failed" }, null),
    };
    expect(parse(failed)).toEqual({ ...SNAPSHOT_V2, ...failed });
  });

  it.each([
    ["missing", { effectiveUpperBody: undefined }],
    ["not an object", { effectiveUpperBody: "failed" }],
    ["missing next to a v2 frame", { effectiveUpperBody: null }],
    ["present next to a v1 frame", { frame: NATIVE_FRAME }],
    ["without a session", { frame: null, sessionId: null }],
    ["without a frame age", { frame: null, frameAgeMs: null }],
    ["an invalid region", body({ ...PARTIAL, parts: {} }, 370)],
    ["an unknown state", body({ state: "tracking" }, null)],
    ["an unknown region key", body({ state: "failed", reason: "x" }, null)],
    ["an observation without time", body(PARTIAL, null)],
    ["negative time", body(PARTIAL, -1)],
    ["fractional time", body(PARTIAL, 0.5)],
    ["more time than its age leaves", body(PARTIAL, 381)],
    ["time without an observation", body({ state: "unobserved" }, 10)],
  ])("rejects a snapshot whose body is %s", (_, patch) => {
    expect(parse(patch)).toBeNull();
  });
});

describe("native runtime client", () => {
  it("calls the fixed commands with only the bounded choices", async () => {
    const calls: { command: string; args?: Record<string, unknown> }[] = [];
    const invoke: InvokeFn = async (command, args) => {
      calls.push({ command, args });
      return SNAPSHOT;
    };
    const client = createNativeRuntimeClient(invoke);
    await client.start({ route: "dummy", obsOutput: false });
    await client.start({ route: "camera", obsOutput: true, camera: CAPTURE });
    // Nothing else is passed on, whatever a caller adds.
    const more = {
      obsOutput: true,
      port: 80,
      args: ["--source", "x"],
      camera: { ...CAPTURE, backend: "msmf" },
    };
    await client.start({ route: "cameraUpperBody", ...more });
    await client.start({ route: "dummy", ...more });
    await client.snapshot();
    await client.stop();
    expect(calls).toEqual([
      {
        command: NATIVE_RUNTIME_COMMANDS.start,
        args: { route: "dummy", obsOutput: false },
      },
      {
        command: NATIVE_RUNTIME_COMMANDS.start,
        args: { route: "camera", obsOutput: true, camera: CAPTURE },
      },
      {
        command: NATIVE_RUNTIME_COMMANDS.start,
        args: { route: "cameraUpperBody", obsOutput: true, camera: CAPTURE },
      },
      {
        command: NATIVE_RUNTIME_COMMANDS.start,
        args: { route: "dummy", obsOutput: true },
      },
      { command: NATIVE_RUNTIME_COMMANDS.snapshot, args: undefined },
      { command: NATIVE_RUNTIME_COMMANDS.stop, args: undefined },
    ]);
  });

  it("reports IPC failures and unexpected responses by code only", async () => {
    const failing = createNativeRuntimeClient(async () => {
      throw new Error("native_runtime_start not allowed by ACL");
    });
    const error = await failing
      .start({ route: "camera", obsOutput: false, camera: CAPTURE })
      .catch((e: unknown) => e);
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
