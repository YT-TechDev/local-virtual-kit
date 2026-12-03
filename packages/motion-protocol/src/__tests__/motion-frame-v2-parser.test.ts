import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isMotionFrameV2,
  parsePublicMotionFrameText,
  PUBLIC_MAX_OBSERVATION_AGE_MS,
  PUBLIC_MOTION_FRAME_MAX_BYTES,
} from "../motion-frame-validation.js";
import type {
  MotionFrameV2,
  PublicMotionFrameParseResult,
} from "../motion-frame";

// All values in this file are synthetic. Fixture IDs follow Phase D §11
// (P1–P7, N1–N17, R1–R4) as amended by Phase D-R1 §7.2.

type JsonObject = Record<string, unknown>;

const FAILURE_REASONS = [
  "not_string",
  "too_large",
  "invalid_json",
  "unsupported_version",
  "invalid_frame",
];

/** P1: canonical v1 native frame text in Native Core writer layout. */
const P1_TEXT =
  '{"schemaVersion":1,"timestampMs":1000,"source":"native",' +
  '"tracking":{"status":"tracking","confidence":0.900000},' +
  '"face":{"position":{"x":0.100000,"y":-0.200000,"z":0.300000},' +
  '"rotation":{"pitch":0.100000,"yaw":-0.200000,"roll":0.050000}},' +
  '"eyes":{"leftOpen":1.000000,"rightOpen":1.000000,"gaze":{"x":0.000000,"y":0.000000}},' +
  '"mouth":{"open":0.000000,"smile":0.000000}}';

/** P2: observed, all five parts, Face tracking (Phase D §11.1). */
const P2_TEXT =
  '{"schemaVersion":2,"timestampMs":1033,"source":"native",' +
  '"tracking":{"status":"tracking","confidence":0.900000},' +
  '"face":{"position":{"x":0.100000,"y":-0.200000,"z":0.300000},' +
  '"rotation":{"pitch":0.100000,"yaw":-0.200000,"roll":0.050000}},' +
  '"eyes":{"leftOpen":1.000000,"rightOpen":1.000000,"gaze":{"x":0.000000,"y":0.000000}},' +
  '"mouth":{"open":0.000000,"smile":0.000000},' +
  '"upperBody":{"state":"observed","observationId":7,"ageMs":120,' +
  '"parts":{"shoulderLine":{"x":1.000000,"y":0.000000,"z":0.000000},' +
  '"leftUpperArm":{"x":0.000000,"y":-1.000000,"z":0.000000},' +
  '"leftForearm":{"x":0.707107,"y":-0.707107,"z":0.000000},' +
  '"rightUpperArm":{"x":-0.707107,"y":-0.707107,"z":0.000000},' +
  '"rightForearm":{"x":0.000000,"y":0.000000,"z":1.000000}}}}';

const p2 = (): JsonObject => JSON.parse(P2_TEXT) as JsonObject;

const v2WithBody = (upperBody: unknown): JsonObject => ({
  ...p2(),
  upperBody,
});

const faceLost = (frame: JsonObject): JsonObject => ({
  ...frame,
  tracking: { status: "lost", confidence: 0 },
  face: {
    position: { x: 0, y: 0, z: 0 },
    rotation: { pitch: 0, yaw: 0, roll: 0 },
  },
  eyes: { leftOpen: 1, rightOpen: 1, gaze: { x: 0, y: 0 } },
  mouth: { open: 0, smile: 0 },
});

const unit = (x: number, y: number, z: number) => ({ x, y, z });

const allParts = () => ({
  shoulderLine: unit(1, 0, 0),
  leftUpperArm: unit(0, -1, 0),
  leftForearm: unit(0, -1, 0),
  rightUpperArm: unit(0, -1, 0),
  rightForearm: unit(0, -1, 0),
});

const observedBody = (overrides: JsonObject = {}): JsonObject => ({
  state: "observed",
  observationId: 7,
  ageMs: 120,
  parts: allParts(),
  ...overrides,
});

const parse = (value: unknown): PublicMotionFrameParseResult =>
  parsePublicMotionFrameText(value);

const parseObject = (value: unknown): PublicMotionFrameParseResult =>
  parse(JSON.stringify(value));

const expectRejected = (
  result: PublicMotionFrameParseResult,
  reason: string = "invalid_frame",
) => {
  expect(result).toEqual({ ok: false, reason });
};

const expectV2 = (result: PublicMotionFrameParseResult): MotionFrameV2 => {
  if (!result.ok || result.version !== 2) {
    throw new Error(
      `expected an accepted v2 frame, got ${JSON.stringify(result)}`,
    );
  }

  return result.frame;
};

const utf8Length = (text: string): number =>
  new TextEncoder().encode(text).length;

/** Pads `text` (a JSON object text) with trailing spaces to `bytes` bytes. */
const padToBytes = (text: string, bytes: number): string =>
  text + " ".repeat(bytes - utf8Length(text));

describe("parsePublicMotionFrameText: positive fixtures", () => {
  it("P1: accepts a v1 native frame as version 1", () => {
    const result = parse(P1_TEXT);

    expect(result.ok).toBe(true);
    expect(result.ok && result.version).toBe(1);
    expect(result.ok && result.frame).toEqual(JSON.parse(P1_TEXT));
  });

  it("P2: accepts observed with all five parts", () => {
    const frame = expectV2(parse(P2_TEXT));

    expect(frame).toEqual(JSON.parse(P2_TEXT));
    expect(frame.upperBody.state).toBe("observed");
  });

  it("P3: accepts partial with Face Lost (Face Lost never invalidates body)", () => {
    const body = {
      state: "partial",
      observationId: 8,
      ageMs: 230,
      parts: {
        shoulderLine: unit(1, 0, 0),
        leftUpperArm: unit(0, -1, 0),
      },
    };
    const frame = expectV2(parseObject(faceLost(v2WithBody(body))));

    expect(frame.tracking).toEqual({ status: "lost", confidence: 0 });
    expect(frame.upperBody).toEqual(body);
  });

  it("accepts observed body data while Face is Lost or not started", () => {
    for (const status of ["lost", "not_started"]) {
      const frame = expectV2(
        parseObject({
          ...faceLost(p2()),
          tracking: { status, confidence: 0 },
          upperBody: observedBody(),
        }),
      );

      expect(frame.tracking.status).toBe(status);
      expect(frame.upperBody.state).toBe("observed");
    }
  });

  it("P4: accepts a fresh no_detection", () => {
    const body = { state: "no_detection", observationId: 9, ageMs: 15 };
    expect(expectV2(parseObject(v2WithBody(body))).upperBody).toEqual(body);
  });

  it.each([
    ["P5", "unavailable"],
    ["P6", "failed"],
    ["P7", "unobserved"],
  ])("%s: accepts the state-only region %s", (_id, state) => {
    expect(expectV2(parseObject(v2WithBody({ state }))).upperBody).toEqual({
      state,
    });
  });

  it("accepts every one of the six upper-body states", () => {
    const bodies = [
      observedBody(),
      {
        state: "partial",
        observationId: 1,
        ageMs: 0,
        parts: { shoulderLine: unit(1, 0, 0) },
      },
      { state: "no_detection", observationId: 1, ageMs: 400 },
      { state: "unobserved" },
      { state: "unavailable" },
      { state: "failed" },
    ];

    expect(
      bodies.map(
        (body) => expectV2(parseObject(v2WithBody(body))).upperBody.state,
      ),
    ).toEqual([
      "observed",
      "partial",
      "no_detection",
      "unobserved",
      "unavailable",
      "failed",
    ]);
  });

  it("accepts the retained sequence frames (same id, increasing age)", () => {
    for (const ageMs of [120, 153, 186]) {
      expect(parseObject(v2WithBody(observedBody({ ageMs }))).ok).toBe(true);
    }
  });

  it("accepts partial with one to four parts", () => {
    const sets = [
      { leftUpperArm: unit(0, -1, 0) },
      { rightUpperArm: unit(0, -1, 0), rightForearm: unit(0, -1, 0) },
      {
        shoulderLine: unit(1, 0, 0),
        leftUpperArm: unit(0, -1, 0),
        leftForearm: unit(1, 0, 0),
      },
      {
        shoulderLine: unit(1, 0, 0),
        leftUpperArm: unit(0, -1, 0),
        leftForearm: unit(0, -1, 0),
        rightUpperArm: unit(0, -1, 0),
      },
    ];

    for (const parts of sets) {
      const body = { state: "partial", observationId: 3, ageMs: 10, parts };
      expect(expectV2(parseObject(v2WithBody(body))).upperBody).toEqual(body);
    }
  });
});

describe("parsePublicMotionFrameText: negative fixtures", () => {
  const parts = allParts();

  const cases: Array<[string, () => unknown, string?]> = [
    [
      "N1 unknown nested property inside a part",
      () =>
        v2WithBody(
          observedBody({
            parts: {
              ...parts,
              leftUpperArm: { ...unit(0, -1, 0), raw: [1, 2, 3] },
            },
          }),
        ),
    ],
    [
      "N2 unknown top-level property in v2",
      () => ({ ...p2(), landmarks: [[0.1, 0.2, 0.3]] }),
    ],
    [
      "N3 schemaVersion 3",
      () => ({ ...p2(), schemaVersion: 3 }),
      "unsupported_version",
    ],
    [
      "N4 observed with four parts",
      () => {
        const { rightForearm: _omit, ...four } = parts;
        return v2WithBody(observedBody({ parts: four }));
      },
    ],
    [
      "N5 partial with leftForearm but no leftUpperArm",
      () =>
        v2WithBody({
          state: "partial",
          observationId: 7,
          ageMs: 1,
          parts: { leftForearm: unit(0, -1, 0) },
        }),
    ],
    [
      "N6 zero vector",
      () =>
        v2WithBody(
          observedBody({ parts: { ...parts, leftUpperArm: unit(0, 0, 0) } }),
        ),
    ],
    [
      "N7 component outside [-1, 1]",
      () =>
        v2WithBody(
          observedBody({
            parts: { ...parts, leftUpperArm: unit(0, -1.0005, 0) },
          }),
        ),
    ],
    ["N8 ageMs 401", () => v2WithBody(observedBody({ ageMs: 401 }))],
    ["N9 ageMs 12.5", () => v2WithBody(observedBody({ ageMs: 12.5 }))],
    [
      "N10 no_detection with parts",
      () =>
        v2WithBody({
          state: "no_detection",
          observationId: 9,
          ageMs: 15,
          parts: {},
        }),
    ],
    [
      "N11 unavailable with observationId",
      () => v2WithBody({ state: "unavailable", observationId: 1 }),
    ],
    [
      "N12 shoulderLine.x <= 0",
      () =>
        v2WithBody(
          observedBody({ parts: { ...parts, shoulderLine: unit(0, 1, 0) } }),
        ),
    ],
    [
      "N13 observationId 0",
      () => v2WithBody(observedBody({ observationId: 0 })),
    ],
    [
      "N15 partial with zero parts",
      () =>
        v2WithBody({ state: "partial", observationId: 7, ageMs: 1, parts: {} }),
    ],
    [
      "N16 a part with value null",
      () =>
        v2WithBody(observedBody({ parts: { ...parts, leftForearm: null } })),
    ],
    ["N17 unknown state", () => v2WithBody({ state: "retained" })],
  ];

  it.each(cases)("%s is rejected", (_name, build, reason = "invalid_frame") => {
    const value = build();

    expectRejected(parseObject(value), reason);
    expect(isMotionFrameV2(value)).toBe(false);
  });

  it("N14: dummy source is valid schema, so native callers must check source", () => {
    const result = parseObject({ ...p2(), source: "dummy" });

    // The general schema accepts dummy. A native transport path (P2–P4) must
    // reject it with an explicit `source === "native"` check.
    const nativePathAccepts = result.ok && result.frame.source === "native";

    expect(result.ok).toBe(true);
    expect(result.ok && result.frame.source).toBe("dummy");
    expect(nativePathAccepts).toBe(false);
    expect(expectV2(parse(P2_TEXT)).source).toBe("native");
  });

  it("R1: a __proto__ key at the top level of v2 is rejected", () => {
    const text = P2_TEXT.replace(
      '"schemaVersion":2,',
      '"schemaVersion":2,"__proto__":{"polluted":true},',
    );

    expectRejected(parse(text));
    expect(({} as JsonObject).polluted).toBeUndefined();
  });

  it("R2: a 1e999 literal (Infinity) is rejected", () => {
    const text = P2_TEXT.replace(
      '"leftForearm":{"x":0.707107',
      '"leftForearm":{"x":1e999',
    );

    expectRejected(parse(text));
    expectRejected(
      parse(P1_TEXT.replace('"confidence":0.900000', '"confidence":1e999')),
    );
  });

  it("R3: text longer than 2048 bytes is rejected", () => {
    expectRejected(parse(padToBytes(P2_TEXT, 3000)), "too_large");
  });

  it("R4: v1 with an unknown nested property is accepted and the property is removed", () => {
    const input = JSON.parse(P1_TEXT) as JsonObject;
    (input.face as JsonObject).landmarks = [[0.1, 0.2, 0.3]];
    const result = parseObject(input);

    expect(result.ok && result.version).toBe(1);
    expect(result.ok && result.frame).toEqual(JSON.parse(P1_TEXT));
    expect(JSON.stringify(result.ok && result.frame)).not.toContain(
      "landmarks",
    );
  });
});

describe("parsePublicMotionFrameText: version, JSON, and input type", () => {
  it.each([0, 3, -1, 1.5, "1", "2", null, true])(
    "rejects schemaVersion %j as unsupported",
    (schemaVersion) => {
      expectRejected(
        parseObject({ ...p2(), schemaVersion }),
        "unsupported_version",
      );
    },
  );

  it("rejects a missing schemaVersion as unsupported", () => {
    const { schemaVersion: _omit, ...rest } = p2();
    expectRejected(parseObject(rest), "unsupported_version");
  });

  it.each(["", "{not-json", '{"schemaVersion":2', "[", "undefined", "NaN"])(
    "rejects malformed JSON %j",
    (text) => {
      expectRejected(parse(text), "invalid_json");
    },
  );

  it.each(["null", "42", '"text"', "[]", "true"])(
    "rejects non-object JSON %s",
    (text) => {
      expectRejected(parse(text), "invalid_frame");
    },
  );

  it.each([
    undefined,
    null,
    42,
    true,
    {},
    [],
    JSON.parse(P2_TEXT),
    new String(P2_TEXT),
  ])("rejects non-string input %#", (value) => {
    expectRejected(parse(value), "not_string");
  });

  it("rejects a v1 frame that fails the existing lenient v1 rules", () => {
    const input = JSON.parse(P1_TEXT) as JsonObject;
    delete input.mouth;
    expectRejected(parseObject(input));
  });

  it("rejects a v2 frame with v1 shape only (missing upperBody)", () => {
    const { upperBody: _omit, ...rest } = p2();
    expectRejected(parseObject(rest));
  });
});

describe("parsePublicMotionFrameText: v2 field and state rules", () => {
  it.each([
    ["observed", ["observationId"]],
    ["observed", ["ageMs"]],
    ["observed", ["parts"]],
    ["partial", ["observationId"]],
    ["partial", ["ageMs"]],
    ["partial", ["parts"]],
    ["no_detection", ["observationId"]],
    ["no_detection", ["ageMs"]],
  ])("rejects %s missing %j", (state, missing) => {
    const body: JsonObject = {
      state,
      observationId: 7,
      ageMs: 10,
      parts: state === "partial" ? { shoulderLine: unit(1, 0, 0) } : allParts(),
    };

    if (state === "no_detection") {
      delete body.parts;
    }

    for (const key of missing) {
      delete body[key];
    }

    expectRejected(parseObject(v2WithBody(body)));
  });

  it.each(["unobserved", "unavailable", "failed"])(
    "rejects %s carrying observationId, ageMs, or parts",
    (state) => {
      for (const extra of [
        { observationId: 1 },
        { ageMs: 0 },
        { parts: allParts() },
      ]) {
        expectRejected(parseObject(v2WithBody({ state, ...extra })));
      }
    },
  );

  it("rejects partial with all five parts", () => {
    expectRejected(
      parseObject(
        v2WithBody({
          state: "partial",
          observationId: 7,
          ageMs: 1,
          parts: allParts(),
        }),
      ),
    );
  });

  it("rejects unknown part names and non-object regions or parts", () => {
    for (const body of [
      observedBody({ parts: { ...allParts(), leftHand: unit(0, -1, 0) } }),
      {
        state: "partial",
        observationId: 7,
        ageMs: 1,
        parts: { torso: unit(1, 0, 0) },
      },
      observedBody({ parts: [] }),
      observedBody({ parts: null }),
      null,
      [],
      "observed",
      {},
    ]) {
      expectRejected(parseObject(v2WithBody(body)));
    }
  });

  it("rejects null upperBody and explicit nulls for forbidden fields", () => {
    expectRejected(parseObject(v2WithBody(null)));
    expectRejected(parseObject(v2WithBody({ state: "failed", parts: null })));
    expectRejected(
      parseObject(
        v2WithBody({
          state: "no_detection",
          observationId: 1,
          ageMs: 0,
          parts: null,
        }),
      ),
    );
  });

  it("enforces observationId safe-integer boundaries", () => {
    const accepted = [1, 2, Number.MAX_SAFE_INTEGER];
    const rejected = [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "7", null];

    for (const observationId of accepted) {
      expect(parseObject(v2WithBody(observedBody({ observationId }))).ok).toBe(
        true,
      );
    }

    for (const observationId of rejected) {
      expectRejected(parseObject(v2WithBody(observedBody({ observationId }))));
    }

    // 2^53 is not representable as a safe integer, even written as text.
    expectRejected(
      parse(
        JSON.stringify(v2WithBody(observedBody())).replace(
          '"observationId":7',
          '"observationId":9007199254740992',
        ),
      ),
    );
  });

  it("enforces ageMs boundaries 0 and 400, rejecting 401", () => {
    expect(PUBLIC_MAX_OBSERVATION_AGE_MS).toBe(400);

    for (const ageMs of [0, 1, 399, 400]) {
      expect(parseObject(v2WithBody(observedBody({ ageMs }))).ok).toBe(true);
      expect(
        parseObject(
          v2WithBody({ state: "no_detection", observationId: 1, ageMs }),
        ).ok,
      ).toBe(true);
    }

    for (const ageMs of [401, -1, 400.5, 0.5, "0", null]) {
      expectRejected(parseObject(v2WithBody(observedBody({ ageMs }))));
      expectRejected(
        parseObject(
          v2WithBody({ state: "no_detection", observationId: 1, ageMs }),
        ),
      );
    }
  });

  it("enforces direction norm tolerance abs(norm - 1) <= 1e-3", () => {
    const withLeftUpperArm = (direction: unknown) =>
      parseObject(
        v2WithBody(
          observedBody({ parts: { ...allParts(), leftUpperArm: direction } }),
        ),
      );

    for (const y of [-1, -0.9991, -0.99905]) {
      expect(withLeftUpperArm(unit(0, y, 0)).ok).toBe(true);
    }

    expect(withLeftUpperArm(unit(0, 0, 1)).ok).toBe(true);
    expect(withLeftUpperArm(unit(0.57735, -0.57735, 0.57735)).ok).toBe(true);
    expect(
      withLeftUpperArm(
        unit(0.5773502691896258, -0.5773502691896258, 0.5773502691896258),
      ).ok,
    ).toBe(true);
    // Norm just above 1 (1.0009) with components inside [-1, 1].
    expect(withLeftUpperArm(unit(0.7077435, -0.7077435, 0)).ok).toBe(true);

    for (const direction of [
      unit(0, -0.9989, 0),
      unit(0, -0.5, 0),
      unit(0.7079, -0.7079, 0),
      unit(0.6, -0.6, 0.6),
      unit(0, 0, 0),
      unit(1e-7, 0, 0),
    ]) {
      expectRejected(withLeftUpperArm(direction));
    }
  });

  it("enforces direction component boundaries [-1, 1] and finiteness", () => {
    const withRightUpperArm = (direction: unknown) =>
      parseObject(
        v2WithBody(
          observedBody({ parts: { ...allParts(), rightUpperArm: direction } }),
        ),
      );

    expect(withRightUpperArm(unit(-1, 0, 0)).ok).toBe(true);
    expect(withRightUpperArm(unit(0, 1, 0)).ok).toBe(true);
    expect(withRightUpperArm(unit(-0, -1, 0)).ok).toBe(true);

    for (const direction of [
      unit(-1.0000001, 0, 0),
      unit(0, 1.0005, 0),
      { x: 0, y: -1 },
      { x: 0, y: -1, z: 0, w: 0 },
      { x: "0", y: -1, z: 0 },
      { x: 0, y: -1, z: null },
    ]) {
      expectRejected(withRightUpperArm(direction));
    }
  });

  it("enforces V-HEMI: shoulderLine.x > 0 strictly", () => {
    const withShoulderLine = (direction: unknown) =>
      parseObject(
        v2WithBody(
          observedBody({ parts: { ...allParts(), shoulderLine: direction } }),
        ),
      );

    expect(withShoulderLine(unit(0.0001, 0.99999999, 0)).ok).toBe(true);
    expect(withShoulderLine(unit(0.707107, 0, 0.707107)).ok).toBe(true);

    expectRejected(withShoulderLine(unit(0, 1, 0)));
    expectRejected(withShoulderLine(unit(-0, 0, 1)));
    expectRejected(withShoulderLine(unit(-1, 0, 0)));
    expectRejected(withShoulderLine(unit(-0.707107, 0, 0.707107)));
    expectRejected(
      parseObject(
        v2WithBody({
          state: "partial",
          observationId: 1,
          ageMs: 0,
          parts: { shoulderLine: unit(-1, 0, 0) },
        }),
      ),
    );
  });

  it("enforces V-DEP: a forearm requires the same-side upper arm", () => {
    const partial = (parts: JsonObject) =>
      parseObject(
        v2WithBody({ state: "partial", observationId: 1, ageMs: 0, parts }),
      );

    expect(
      partial({ leftUpperArm: unit(0, -1, 0), leftForearm: unit(0, -1, 0) }).ok,
    ).toBe(true);
    expect(
      partial({ rightUpperArm: unit(0, -1, 0), rightForearm: unit(0, -1, 0) })
        .ok,
    ).toBe(true);
    expect(partial({ leftUpperArm: unit(0, -1, 0) }).ok).toBe(true);

    expectRejected(partial({ leftForearm: unit(0, -1, 0) }));
    expectRejected(partial({ rightForearm: unit(0, -1, 0) }));
    expectRejected(
      partial({ rightUpperArm: unit(0, -1, 0), leftForearm: unit(0, -1, 0) }),
    );
    expectRejected(
      partial({
        shoulderLine: unit(1, 0, 0),
        leftUpperArm: unit(0, -1, 0),
        rightForearm: unit(0, -1, 0),
      }),
    );
  });

  it("keeps the v1 numeric domain for inherited Face fields in v2", () => {
    const frame = {
      ...p2(),
      timestampMs: -12.5,
      tracking: { status: "tracking", confidence: 7 },
      face: {
        position: { x: 40, y: -40, z: 1e10 },
        rotation: { pitch: 9, yaw: -9, roll: 9 },
      },
      eyes: { leftOpen: -3, rightOpen: 3, gaze: { x: 2, y: -2 } },
      mouth: { open: 5, smile: -5 },
    };

    expect(expectV2(parseObject(frame))).toEqual(frame);
  });

  it("rejects invalid inherited Face fields in v2", () => {
    const base = p2();

    for (const frame of [
      { ...base, source: "camera" },
      { ...base, timestampMs: "1033" },
      { ...base, tracking: { status: "detected", confidence: 1 } },
      { ...base, tracking: { status: "tracking" } },
      { ...base, eyes: { leftOpen: 1, rightOpen: 1 } },
      { ...base, mouth: { open: 0, smile: null } },
    ]) {
      expectRejected(parseObject(frame));
    }
  });

  it("rejects unknown keys at every v2 nesting level", () => {
    const paths: string[][] = [
      [],
      ["tracking"],
      ["face"],
      ["face", "position"],
      ["face", "rotation"],
      ["eyes"],
      ["eyes", "gaze"],
      ["mouth"],
      ["upperBody"],
      ["upperBody", "parts"],
      ["upperBody", "parts", "shoulderLine"],
      ["upperBody", "parts", "leftUpperArm"],
      ["upperBody", "parts", "leftForearm"],
      ["upperBody", "parts", "rightUpperArm"],
      ["upperBody", "parts", "rightForearm"],
    ];

    expect(parse(P2_TEXT).ok).toBe(true);

    for (const path of paths) {
      for (const extraKey of [
        "extra",
        "__proto__",
        "constructor",
        "prototype",
        "toString",
      ]) {
        const frame = p2();
        let target: JsonObject = frame;

        for (const key of path) {
          target = target[key] as JsonObject;
        }

        Object.defineProperty(target, extraKey, {
          value: { private: 1 },
          enumerable: true,
          configurable: true,
          writable: true,
        });

        const text = JSON.stringify(frame);
        expect(text).toContain(`"${extraKey}"`);
        expectRejected(parse(text));
      }
    }

    for (const state of ["unobserved", "unavailable", "failed"]) {
      expectRejected(parseObject(v2WithBody({ state, extra: 1 })));
    }

    expectRejected(
      parseObject(
        v2WithBody({
          state: "no_detection",
          observationId: 1,
          ageMs: 0,
          extra: 1,
        }),
      ),
    );
  });

  it("isMotionFrameV2 rejects symbol and non-enumerable extra keys", () => {
    const withSymbol = p2();
    (withSymbol as Record<symbol, unknown>)[Symbol("extra")] = 1;
    const withHidden = p2();
    Object.defineProperty(withHidden.tracking, "hidden", {
      value: 1,
      enumerable: false,
    });

    expect(isMotionFrameV2(p2())).toBe(true);
    expect(isMotionFrameV2(withSymbol)).toBe(false);
    expect(isMotionFrameV2(withHidden)).toBe(false);
  });

  it("isMotionFrameV2 rejects v1 frames", () => {
    expect(isMotionFrameV2(JSON.parse(P1_TEXT))).toBe(false);
  });
});

describe("parsePublicMotionFrameText: canonical projection", () => {
  it("returns a new object, never the parsed object", () => {
    const parseSpy = vi.spyOn(JSON, "parse");

    try {
      for (const text of [P1_TEXT, P2_TEXT]) {
        parseSpy.mockClear();
        const result = parse(text);
        const parsedValue = parseSpy.mock.results[0]?.value as JsonObject;

        expect(result.ok).toBe(true);
        expect(parsedValue).toBeDefined();
        expect(result.ok && result.frame).not.toBe(parsedValue);
        expect(result.ok && result.frame.face).not.toBe(parsedValue.face);
        expect(result.ok && result.frame.face.position).not.toBe(
          (parsedValue.face as JsonObject).position,
        );
      }
    } finally {
      parseSpy.mockRestore();
    }
  });

  it("rebuilds v2 nested objects, including each part", () => {
    const parseSpy = vi.spyOn(JSON, "parse");

    try {
      const frame = expectV2(parse(P2_TEXT));
      const parsedValue = parseSpy.mock.results[0]?.value as MotionFrameV2;

      expect(frame.upperBody).not.toBe(parsedValue.upperBody);

      if (
        frame.upperBody.state !== "observed" ||
        parsedValue.upperBody.state !== "observed"
      ) {
        throw new Error("expected observed");
      }

      expect(frame.upperBody.parts).not.toBe(parsedValue.upperBody.parts);
      expect(frame.upperBody.parts.leftForearm).not.toBe(
        parsedValue.upperBody.parts.leftForearm,
      );
    } finally {
      parseSpy.mockRestore();
    }
  });

  it("emits canonical key order for v1 and v2 regardless of input order", () => {
    const reversed = (value: unknown): unknown => {
      if (value === null || typeof value !== "object" || Array.isArray(value)) {
        return value;
      }

      return Object.fromEntries(
        Object.entries(value as JsonObject)
          .reverse()
          .map(([key, nested]) => [key, reversed(nested)]),
      );
    };

    const v2Input = reversed(JSON.parse(P2_TEXT));
    const v1Input = reversed(JSON.parse(P1_TEXT));

    expect(Object.keys(v2Input as JsonObject)[0]).toBe("upperBody");

    const v2 = parseObject(v2Input);
    const v1 = parseObject(v1Input);

    expect(JSON.stringify(v2.ok && v2.frame)).toBe(
      JSON.stringify(JSON.parse(P2_TEXT)),
    );
    expect(JSON.stringify(v1.ok && v1.frame)).toBe(
      JSON.stringify(JSON.parse(P1_TEXT)),
    );
    expect(Object.keys(v2.ok ? v2.frame : {})).toEqual([
      "schemaVersion",
      "timestampMs",
      "source",
      "tracking",
      "face",
      "eyes",
      "mouth",
      "upperBody",
    ]);
  });

  it("orders upperBody keys and partial parts canonically", () => {
    const body = {
      parts: {
        rightUpperArm: unit(0, -1, 0),
        leftForearm: unit(0, -1, 0),
        leftUpperArm: unit(0, -1, 0),
        shoulderLine: unit(1, 0, 0),
      },
      ageMs: 5,
      observationId: 4,
      state: "partial",
    };
    const frame = expectV2(parseObject(v2WithBody(body)));

    expect(JSON.stringify(frame.upperBody)).toBe(
      '{"state":"partial","observationId":4,"ageMs":5,"parts":{' +
        '"shoulderLine":{"x":1,"y":0,"z":0},' +
        '"leftUpperArm":{"x":0,"y":-1,"z":0},' +
        '"leftForearm":{"x":0,"y":-1,"z":0},' +
        '"rightUpperArm":{"x":0,"y":-1,"z":0}}}',
    );
  });

  it("removes synthetic private data at every v1 nesting level", () => {
    const input = JSON.parse(P1_TEXT) as Record<string, JsonObject>;
    const privateData = {
      rawLandmarks: [[0.11, 0.22, 0.33]],
      transformMatrix: [1, 0, 0, 0, 1, 0, 0, 0, 1],
      helper: { requestId: 42, path: "synthetic/private/path" },
      metadata: { nested: { deeper: { secret: "synthetic-private-value" } } },
    };
    const keys = Object.keys(privateData);

    Object.assign(input, privateData);
    Object.assign(input.tracking!, privateData);
    Object.assign(input.face!, privateData);
    Object.assign(input.face!.position as JsonObject, privateData);
    Object.assign(input.face!.rotation as JsonObject, privateData);
    Object.assign(input.eyes!, privateData);
    Object.assign(input.eyes!.gaze as JsonObject, privateData);
    Object.assign(input.mouth!, privateData);

    const inputText = JSON.stringify(input);
    expect(inputText).toContain("synthetic-private-value");

    const result = parse(inputText);
    const output = JSON.stringify(result.ok && result.frame);

    expect(result.ok && result.version).toBe(1);
    expect(result.ok && result.frame).toEqual(JSON.parse(P1_TEXT));

    for (const key of [...keys, "synthetic-private-value", "requestId"]) {
      expect(output).not.toContain(key);
    }
  });

  it("does not let prototype-related v1 keys survive or pollute prototypes", () => {
    const text = P1_TEXT.replace(
      '"schemaVersion":1,',
      '"schemaVersion":1,"__proto__":{"polluted":true,"face":{"leak":1}},"constructor":{"prototype":{"polluted":true}},',
    ).replace('"mouth":{', '"mouth":{"__proto__":{"polluted":true},');
    const result = parse(text);
    const output = JSON.stringify(result.ok && result.frame);

    expect(result.ok && result.version).toBe(1);
    expect(output).not.toContain("__proto__");
    expect(output).not.toContain("constructor");
    expect(output).not.toContain("polluted");
    expect(({} as JsonObject).polluted).toBeUndefined();
    expect(Object.getPrototypeOf(result.ok && result.frame)).toBe(
      Object.prototype,
    );
  });

  it("a v1 __proto__ property cannot supply a missing required field", () => {
    const input = JSON.parse(P1_TEXT) as JsonObject;
    const mouth = input.mouth;
    delete input.mouth;
    const text = JSON.stringify(input).replace(
      "{",
      `{"__proto__":{"mouth":${JSON.stringify(mouth)}},`,
    );

    expectRejected(parse(text));
  });

  it("follows JSON.parse last-value semantics for duplicate keys", () => {
    const duplicateState = P2_TEXT.replace(
      '"upperBody":{"state":"observed"',
      '"upperBody":{"state":"failed","state":"observed"',
    );
    expect(expectV2(parse(duplicateState)).upperBody.state).toBe("observed");

    const duplicateBody = P2_TEXT.replace(
      '"upperBody":{',
      '"upperBody":{"state":"failed"},"upperBody":{',
    );
    expect(expectV2(parse(duplicateBody)).upperBody.state).toBe("observed");

    const lastInvalid = P2_TEXT.replace(
      '"ageMs":120',
      '"ageMs":120,"ageMs":401',
    );
    expectRejected(parse(lastInvalid));

    const lastValidVersion = P2_TEXT.replace(
      '"schemaVersion":2',
      '"schemaVersion":1,"schemaVersion":2',
    );
    expect(parse(lastValidVersion).ok).toBe(true);
  });
});

describe("parsePublicMotionFrameText: UTF-8 size limit", () => {
  it("exposes a 2048-byte limit", () => {
    expect(PUBLIC_MOTION_FRAME_MAX_BYTES).toBe(2048);
  });

  it("accepts exactly 2048 ASCII bytes and rejects 2049", () => {
    const exact = padToBytes(P2_TEXT, 2048);
    const over = padToBytes(P2_TEXT, 2049);

    expect(exact.length).toBe(2048);
    expect(parse(exact).ok).toBe(true);
    expectRejected(parse(over), "too_large");
  });

  /** v1 frame text with an unknown `pad` string, sized to `bytes` bytes. */
  const v1WithPad = (
    char: string,
    charBytes: number,
    bytes: number,
  ): string => {
    const base = P1_TEXT.replace("{", '{"pad":"",');
    const remaining = bytes - utf8Length(base);
    const count = Math.floor(remaining / charBytes);
    const text = base.replace(
      '"pad":""',
      `"pad":"${char.repeat(count)}${" ".repeat(remaining - count * charBytes)}"`,
    );

    expect(utf8Length(text)).toBe(bytes);
    return text;
  };

  it.each([
    ["two-byte é", "é", 2],
    ["three-byte あ", "あ", 3],
    ["surrogate pair 😀", "\u{1F600}", 4],
  ])(
    "counts %s by UTF-8 bytes, not string length",
    (_name, char, charBytes) => {
      const exact = v1WithPad(char, charBytes, 2048);
      const over = v1WithPad(char, charBytes, 2049);

      expect(exact.length).toBeLessThan(2048);
      expect(over.length).toBeLessThan(2048);

      const accepted = parse(exact);
      expect(accepted.ok && accepted.version).toBe(1);
      expect(JSON.stringify(accepted.ok && accepted.frame)).not.toContain(
        "pad",
      );
      expectRejected(parse(over), "too_large");
    },
  );

  it("counts unpaired surrogates as three bytes (U+FFFD)", () => {
    const loneHigh = "\ud83d";
    const loneLow = "\ude00";

    expect(utf8Length(loneHigh)).toBe(3);
    expect(utf8Length(loneLow)).toBe(3);

    for (const lone of [loneHigh, loneLow]) {
      const base = P1_TEXT.replace("{", '{"pad":"",');
      const fill = 2048 - utf8Length(base);
      // `fill - 3` ASCII bytes plus one lone surrogate = exactly 2048 bytes.
      const exact = base.replace(
        '"pad":""',
        `"pad":"${"a".repeat(fill - 3)}${lone}"`,
      );
      const over = base.replace(
        '"pad":""',
        `"pad":"${"a".repeat(fill - 2)}${lone}"`,
      );

      expect(utf8Length(exact)).toBe(2048);
      expect(utf8Length(over)).toBe(2049);
      expect(parse(exact).ok).toBe(true);
      expectRejected(parse(over), "too_large");
    }

    // A high surrogate at the very end of the text is also unpaired.
    const trailing = padToBytes(P1_TEXT, 2045) + loneHigh;
    expect(utf8Length(trailing)).toBe(2048);
    expectRejected(parse(trailing), "invalid_json");
    expectRejected(parse(padToBytes(P1_TEXT, 2046) + loneHigh), "too_large");
  });

  it("matches TextEncoder byte accounting on mixed text at the boundary", () => {
    const pieces = [
      "a",
      "é",
      "あ",
      "\u{1F600}",
      "\ud83d",
      "\ude00",
      "߿",
      "ࠀ",
      "￿",
    ];
    let state = 12345;
    const next = () => {
      state = (state * 1103515245 + 12345) % 2147483648;
      return state;
    };

    for (let trial = 0; trial < 300; trial += 1) {
      let pad = "";

      while (
        utf8Length(P1_TEXT) + utf8Length(pad) + 10 <
        2040 + (next() % 20)
      ) {
        pad += pieces[next() % pieces.length];
      }

      const text = P1_TEXT.replace("{", `{"pad":"${pad}",`);
      const bytes = utf8Length(text);
      const result = parse(text);

      if (bytes > 2048) {
        expectRejected(result, "too_large");
      } else {
        expect(result.ok || result.reason !== "too_large").toBe(true);
      }
    }
  });

  it("rejects oversized text before JSON parsing", () => {
    const parseSpy = vi.spyOn(JSON, "parse");

    try {
      expectRejected(parse(padToBytes(P2_TEXT, 2049)), "too_large");
      expectRejected(parse("x".repeat(10_000_000)), "too_large");
      expectRejected(parse("あ".repeat(700)), "too_large");
      expect(parseSpy).not.toHaveBeenCalled();
    } finally {
      parseSpy.mockRestore();
    }
  });
});

describe("parsePublicMotionFrameText: resource and privacy bounds", () => {
  // The longest JSON serialization of a finite double is 25 characters.
  const LONGEST = -0.0000012345678901234567;

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("uses a 25-character worst-case number", () => {
    expect(JSON.stringify(LONGEST)).toHaveLength(25);

    const view = new DataView(new ArrayBuffer(8));
    let seed = 0x9e3779b97f4a7c15n;
    let longest = 0;

    for (let index = 0; index < 200_000; index += 1) {
      seed =
        (seed * 6364136223846793005n + 1442695040888963407n) &
        0xffffffffffffffffn;
      view.setBigUint64(0, seed);
      const value = view.getFloat64(0);

      if (Number.isFinite(value)) {
        longest = Math.max(longest, JSON.stringify(value).length);
      }
    }

    expect(longest).toBeLessThanOrEqual(25);
  });

  it("keeps the worst-case canonical projection within 1229 bytes", () => {
    const n = LONGEST;
    const v3 = { x: n, y: n, z: n };
    const worst = {
      schemaVersion: 2,
      timestampMs: n,
      source: "native",
      tracking: { status: "not_started", confidence: n },
      face: { position: v3, rotation: { pitch: n, yaw: n, roll: n } },
      eyes: { leftOpen: n, rightOpen: n, gaze: { x: n, y: n } },
      mouth: { open: n, smile: n },
      upperBody: {
        state: "observed",
        observationId: Number.MAX_SAFE_INTEGER,
        ageMs: PUBLIC_MAX_OBSERVATION_AGE_MS,
        parts: {
          shoulderLine: v3,
          leftUpperArm: v3,
          leftForearm: v3,
          rightUpperArm: v3,
          rightForearm: v3,
        },
      },
    };

    // Construction bound: not a valid frame (tiny directions fail V-DIR), but
    // every field is at its maximum serialized width.
    expect(utf8Length(JSON.stringify(worst))).toBe(1229);

    const { upperBody: _omit, ...v1Worst } = { ...worst, schemaVersion: 1 };
    expect(utf8Length(JSON.stringify(v1Worst))).toBeLessThanOrEqual(1229);
  });

  it("keeps serialized output of accepted maximal frames within 1229 bytes", () => {
    const n = LONGEST;
    const v3 = { x: n, y: n, z: n };
    const longDirection = unit(
      0.5773502691896258,
      -0.5773502691896258,
      0.5773502691896258,
    );
    const longShoulder = unit(
      0.5773502691896258,
      0.5773502691896258,
      -0.5773502691896258,
    );
    const faceFields = {
      timestampMs: n,
      source: "native",
      tracking: { status: "not_started", confidence: n },
      face: { position: v3, rotation: { pitch: n, yaw: n, roll: n } },
      eyes: { leftOpen: n, rightOpen: n, gaze: { x: n, y: n } },
      mouth: { open: n, smile: n },
    };
    const v1Input = {
      schemaVersion: 1,
      ...faceFields,
      unknown: "x".repeat(1200),
    };
    const v2Input = {
      schemaVersion: 2,
      ...faceFields,
      upperBody: {
        state: "observed",
        observationId: Number.MAX_SAFE_INTEGER,
        ageMs: 400,
        parts: {
          shoulderLine: longShoulder,
          leftUpperArm: longDirection,
          leftForearm: longDirection,
          rightUpperArm: longDirection,
          rightForearm: longDirection,
        },
      },
    };

    for (const input of [v1Input, v2Input]) {
      const text = JSON.stringify(input);
      expect(utf8Length(text)).toBeLessThanOrEqual(2048);

      const result = parse(text);
      expect(result.ok).toBe(true);
      expect(
        utf8Length(JSON.stringify(result.ok && result.frame)),
      ).toBeLessThanOrEqual(1229);
    }
  });

  it("returns only bounded, fixed, non-sensitive failure reasons", () => {
    const secret = "synthetic-sensitive-marker";
    const inputs: unknown[] = [
      42,
      `{"${secret}":`,
      `{"schemaVersion":"${secret}"}`,
      JSON.stringify({ ...p2(), [secret]: secret }),
      JSON.stringify({ ...p2(), upperBody: { state: secret } }),
      `${secret}`.repeat(200),
    ];

    for (const input of inputs) {
      const result = parse(input);

      expect(result.ok).toBe(false);

      if (!result.ok) {
        expect(Object.keys(result)).toEqual(["ok", "reason"]);
        expect(FAILURE_REASONS).toContain(result.reason);
        expect(JSON.stringify(result)).not.toContain(secret);
      }
    }
  });

  it("does not log raw input or rejected payloads", () => {
    const spies = (
      ["log", "info", "warn", "error", "debug", "trace"] as const
    ).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => undefined),
    );

    parse(P1_TEXT);
    parse(P2_TEXT);
    parse("{not-json");
    parse(padToBytes(P2_TEXT, 4096));
    parseObject({ ...p2(), landmarks: [1] });

    for (const spy of spies) {
      expect(spy).not.toHaveBeenCalled();
    }
  });
});
