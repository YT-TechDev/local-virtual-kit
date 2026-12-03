import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import * as entry from "../index";
import {
  createDummyMotionFrame,
  createDummyMotionFrameV2,
  createNeutralMotionFrame,
  isMotionFrame,
  isMotionFrameV2,
  isNativeMotionFrame,
  MOTION_FRAME_SCHEMA_VERSION,
  parseNativeMotionFrameJson,
  parsePublicMotionFrameText,
  projectMotionFrameV1,
  PUBLIC_MAX_OBSERVATION_AGE_MS,
  PUBLIC_MOTION_FRAME_MAX_BYTES,
} from "../index";
import type {
  AnyMotionFrame,
  Direction3,
  MotionFrame,
  MotionFrameV2,
  PublicMotionFrameParseResult,
  UpperBodyParts,
  UpperBodyRegion,
  UpperBodyState,
} from "../index";

// All values in this file are synthetic.

const V1_KEYS = [
  "schemaVersion",
  "timestampMs",
  "source",
  "tracking",
  "face",
  "eyes",
  "mouth",
];

const v1Native = (): MotionFrame => ({
  schemaVersion: 1,
  timestampMs: 1000,
  source: "native",
  tracking: { status: "tracking", confidence: 0.9 },
  face: {
    position: { x: 0.1, y: -0.2, z: 0.3 },
    rotation: { pitch: 0.4, yaw: -0.5, roll: 0.6 },
  },
  eyes: { leftOpen: 0.7, rightOpen: 0.8, gaze: { x: -0.1, y: 0.2 } },
  mouth: { open: 0.3, smile: 0.4 },
});

const v2Native = (): MotionFrameV2 => ({
  ...v1Native(),
  schemaVersion: 2,
  upperBody: { state: "unavailable" },
});

describe("v1 API compatibility", () => {
  it("keeps MOTION_FRAME_SCHEMA_VERSION at 1", () => {
    expect(MOTION_FRAME_SCHEMA_VERSION).toBe(1);
  });

  it("keeps neutral and dummy frames on v1 with exactly the v1 keys", () => {
    for (const frame of [
      createNeutralMotionFrame(0),
      createDummyMotionFrame(1234),
    ]) {
      expect(frame.schemaVersion).toBe(1);
      expect(frame.source).toBe("dummy");
      expect(Object.keys(frame)).toEqual(V1_KEYS);
      expect(frame).not.toHaveProperty("upperBody");
      expect(isMotionFrame(frame)).toBe(true);
      expect(isMotionFrameV2(frame)).toBe(false);
    }
  });

  it("keeps createDummyMotionFrame output unchanged for a fixed timestamp", () => {
    const seconds = 2.5;
    const frame = createDummyMotionFrame(2500);

    expect(frame.face.position.x).toBe(Math.sin(seconds * 0.8) * 0.05);
    expect(frame.face.rotation.yaw).toBe(Math.sin(seconds * 0.9) * 0.18);
    expect(frame.tracking).toEqual({ status: "tracking", confidence: 1 });
  });

  it("keeps lenient v1 unknown-property acceptance and returns the parsed object", () => {
    const input = { ...v1Native(), extra: { nested: true } };
    (input.face as unknown as Record<string, unknown>).landmarks = [1, 2, 3];
    const parseSpy = vi.spyOn(JSON, "parse");

    try {
      const result = parseNativeMotionFrameJson(JSON.stringify(input));
      const parsed = parseSpy.mock.results[0]?.value;

      expect(isMotionFrame(input)).toBe(true);
      expect(isNativeMotionFrame(input)).toBe(true);
      expect(result).toBe(parsed);
      expect(result).toEqual(input);
      expect(result).toHaveProperty("extra");
      expect(result?.face).toHaveProperty("landmarks");
    } finally {
      parseSpy.mockRestore();
    }
  });

  it("keeps v1 numeric leniency: finite out-of-range values are accepted", () => {
    const frame = v1Native();
    frame.tracking.confidence = 7;
    frame.mouth.open = -3;
    frame.face.position.x = 1e9;

    expect(isNativeMotionFrame(frame)).toBe(true);
    expect(parseNativeMotionFrameJson(JSON.stringify(frame))).toEqual(frame);

    const result = parsePublicMotionFrameText(JSON.stringify(frame));
    expect(result.ok && result.frame).toEqual(frame);
  });

  it("does not retrofit the size limit into the legacy parser", () => {
    const text = JSON.stringify({ ...v1Native(), pad: "x".repeat(4000) });

    expect(new TextEncoder().encode(text).length).toBeGreaterThan(
      PUBLIC_MOTION_FRAME_MAX_BYTES,
    );
    expect(parseNativeMotionFrameJson(text)).not.toBeNull();
    expect(parsePublicMotionFrameText(text)).toEqual({
      ok: false,
      reason: "too_large",
    });
  });

  it("keeps the legacy v1 API v1-only: v2 frames and text are rejected", () => {
    const v2 = v2Native();
    const v2Dummy = createDummyMotionFrameV2(1000, {
      observationId: 1,
      ageMs: 0,
    });

    expect(isMotionFrame(v2)).toBe(false);
    expect(isNativeMotionFrame(v2)).toBe(false);
    expect(parseNativeMotionFrameJson(JSON.stringify(v2))).toBeNull();
    expect(isMotionFrame(v2Dummy)).toBe(false);
    expect(
      parseNativeMotionFrameJson(
        JSON.stringify({ ...v2Dummy, source: "native" }),
      ),
    ).toBeNull();
  });
});

describe("projectMotionFrameV1", () => {
  it("returns a new canonical frame without unknown properties at any level", () => {
    const input = v1Native() as MotionFrame & Record<string, unknown>;
    input.extra = 1;
    (input.tracking as unknown as Record<string, unknown>).raw = [1];
    (input.face.position as unknown as Record<string, unknown>).w = 1;
    (input.eyes.gaze as unknown as Record<string, unknown>).z = 1;

    const projected = projectMotionFrameV1(input);

    expect(projected).toEqual(v1Native());
    expect(projected).not.toBe(input);
    expect(projected.face).not.toBe(input.face);
    expect(projected.eyes.gaze).not.toBe(input.eyes.gaze);
    expect(Object.keys(projected)).toEqual(V1_KEYS);
  });

  it("throws a fixed TypeError for values that are not valid v1 frames", () => {
    for (const value of [
      v2Native(),
      null,
      {},
      { ...v1Native(), mouth: undefined },
    ]) {
      expect(() => projectMotionFrameV1(value as MotionFrame)).toThrow(
        new TypeError("projectMotionFrameV1 requires a valid v1 MotionFrame"),
      );
    }
  });
});

describe("createDummyMotionFrameV2", () => {
  it("returns a valid v2 dummy frame with unobserved body by default", () => {
    const frame = createDummyMotionFrameV2(1000);

    expect(frame.schemaVersion).toBe(2);
    expect(frame.source).toBe("dummy");
    expect(frame.upperBody).toEqual({ state: "unobserved" });
    expect(isMotionFrameV2(frame)).toBe(true);
  });

  it("uses the v1 dummy Face fields for the same timestamp", () => {
    const v1 = createDummyMotionFrame(4321);
    const v2 = createDummyMotionFrameV2(4321);
    const { upperBody: _omit, schemaVersion, ...face } = v2;
    const { schemaVersion: v1Version, ...v1Face } = v1;

    expect(schemaVersion).toBe(2);
    expect(v1Version).toBe(1);
    expect(face).toEqual(v1Face);
  });

  it("is deterministic for explicit inputs", () => {
    const observation = { observationId: 11, ageMs: 33 };

    expect(createDummyMotionFrameV2(5000, observation)).toEqual(
      createDummyMotionFrameV2(5000, observation),
    );
    expect(createDummyMotionFrameV2(5000)).toEqual(
      createDummyMotionFrameV2(5000),
    );
  });

  it("uses only the explicit observation identity and age", () => {
    const frame = createDummyMotionFrameV2(2000, {
      observationId: 3,
      ageMs: 400,
    });

    expect(frame.upperBody.state).toBe("observed");
    expect(frame.upperBody).toMatchObject({ observationId: 3, ageMs: 400 });
  });

  it("satisfies the public schema and direction invariants across time", () => {
    for (let timestampMs = 0; timestampMs <= 120_000; timestampMs += 137) {
      const frame = createDummyMotionFrameV2(timestampMs, {
        observationId: 1 + timestampMs,
        ageMs: timestampMs % 401,
      });
      const text = JSON.stringify(frame);
      const result = parsePublicMotionFrameText(text);

      expect(isMotionFrameV2(frame)).toBe(true);
      expect(result.ok && result.version).toBe(2);
      expect(result.ok && result.frame).toEqual(frame);

      if (frame.upperBody.state !== "observed") {
        throw new Error("expected observed");
      }

      expect(frame.upperBody.parts.shoulderLine.x).toBeGreaterThan(0);

      for (const direction of Object.values(frame.upperBody.parts)) {
        const norm = Math.hypot(direction.x, direction.y, direction.z);
        expect(Math.abs(norm - 1)).toBeLessThan(1e-9);
      }
    }
  });

  it("rejects invalid explicit observation inputs without repairing them", () => {
    for (const observation of [
      { observationId: 0, ageMs: 0 },
      { observationId: 1.5, ageMs: 0 },
      { observationId: Number.MAX_SAFE_INTEGER + 1, ageMs: 0 },
      { observationId: 1, ageMs: -1 },
      { observationId: 1, ageMs: PUBLIC_MAX_OBSERVATION_AGE_MS + 1 },
      { observationId: 1, ageMs: 0.5 },
    ]) {
      expect(() => createDummyMotionFrameV2(0, observation)).toThrow(
        RangeError,
      );
    }
  });
});

describe("createDummyMotionFrameV2: observation identity (P1-F01)", () => {
  const partsOf = (frame: MotionFrameV2): Required<UpperBodyParts> => {
    if (frame.upperBody.state !== "observed") {
      throw new Error("expected observed");
    }

    return frame.upperBody.parts;
  };

  const partsText = (frame: MotionFrameV2): string =>
    JSON.stringify(partsOf(frame));

  const BOUNDARY_IDS = [
    1,
    2,
    0xffff_ffff,
    0x1_0000_0000,
    0x1_0000_0001,
    Number.MAX_SAFE_INTEGER - 1,
    Number.MAX_SAFE_INTEGER,
  ];

  const sampledIds = (): number[] => {
    const ids = [...BOUNDARY_IDS];
    let seed = 0x2545f491;

    for (let index = 0; index < 500; index += 1) {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      ids.push(1 + Math.floor((seed / 2147483648) * Number.MAX_SAFE_INTEGER));
      ids.push(1 + index);
    }

    return ids;
  };

  it("keeps parts byte-identical for the reported counterexample", () => {
    const first = createDummyMotionFrameV2(1000, {
      observationId: 7,
      ageMs: 0,
    });
    const retained = createDummyMotionFrameV2(1033, {
      observationId: 7,
      ageMs: 33,
    });

    expect(retained.upperBody.state).toBe(first.upperBody.state);
    expect(partsText(retained)).toBe(partsText(first));
    expect(retained.upperBody).toMatchObject({ observationId: 7, ageMs: 33 });
    expect(first.upperBody).toMatchObject({ observationId: 7, ageMs: 0 });
  });

  it("keeps state and parts unchanged across increasing timestamps and ages", () => {
    const sequence = [
      [-5000, 0],
      [0, 1],
      [33, 34],
      [1000, 120],
      [1033, 153],
      [1066, 186],
      [60_000, 399],
      [1e12, 400],
    ] as const;

    for (const observationId of BOUNDARY_IDS) {
      const reference = createDummyMotionFrameV2(sequence[0][0], {
        observationId,
        ageMs: sequence[0][1],
      });

      for (const [timestampMs, ageMs] of sequence) {
        const frame = createDummyMotionFrameV2(timestampMs, {
          observationId,
          ageMs,
        });

        expect(frame.upperBody.state).toBe("observed");
        expect(partsText(frame)).toBe(partsText(reference));
        expect(frame.upperBody).toMatchObject({ observationId, ageMs });
      }
    }
  });

  it("keeps Face fields following createDummyMotionFrame(timestampMs)", () => {
    for (const timestampMs of [0, 1000, 1033, 2500, 60_000, -12.5]) {
      const v1 = createDummyMotionFrame(timestampMs);
      const v2 = createDummyMotionFrameV2(timestampMs, {
        observationId: 7,
        ageMs: 0,
      });

      expect(v2.timestampMs).toBe(v1.timestampMs);
      expect(v2.tracking).toEqual(v1.tracking);
      expect(v2.face).toEqual(v1.face);
      expect(v2.eyes).toEqual(v1.eyes);
      expect(v2.mouth).toEqual(v1.mouth);
    }

    const early = createDummyMotionFrameV2(1000, {
      observationId: 7,
      ageMs: 0,
    });
    const later = createDummyMotionFrameV2(1033, {
      observationId: 7,
      ageMs: 33,
    });
    expect(later.face).not.toEqual(early.face);
  });

  it("lets a new observationId produce a different valid pose", () => {
    const seven = createDummyMotionFrameV2(1000, {
      observationId: 7,
      ageMs: 0,
    });
    const eight = createDummyMotionFrameV2(1000, {
      observationId: 8,
      ageMs: 0,
    });

    expect(isMotionFrameV2(seven)).toBe(true);
    expect(isMotionFrameV2(eight)).toBe(true);
    expect(partsText(eight)).not.toBe(partsText(seven));

    // Ids that share the low 32 bits still differ.
    const low = createDummyMotionFrameV2(0, { observationId: 1, ageMs: 0 });
    const high = createDummyMotionFrameV2(0, {
      observationId: 0x1_0000_0001,
      ageMs: 0,
    });
    expect(partsText(high)).not.toBe(partsText(low));

    const distinct = new Set<string>();
    for (let observationId = 1; observationId <= 200; observationId += 1) {
      distinct.add(
        partsText(createDummyMotionFrameV2(0, { observationId, ageMs: 0 })),
      );
    }
    expect(distinct.size).toBe(200);
  });

  it("accepts identity boundaries including Number.MAX_SAFE_INTEGER", () => {
    for (const observationId of BOUNDARY_IDS) {
      const frame = createDummyMotionFrameV2(1000, {
        observationId,
        ageMs: 400,
      });

      expect(isMotionFrameV2(frame)).toBe(true);
      expect(frame.upperBody).toMatchObject({ observationId, ageMs: 400 });
      expect(
        partsText(
          createDummyMotionFrameV2(9999, { observationId, ageMs: 400 }),
        ),
      ).toBe(partsText(frame));
    }
  });

  it("generates directions that satisfy the public invariants over the id domain", () => {
    for (const observationId of sampledIds()) {
      const frame = createDummyMotionFrameV2(observationId % 100_000, {
        observationId,
        ageMs: observationId % 401,
      });
      const parts = partsOf(frame);

      expect(Object.keys(parts)).toEqual([
        "shoulderLine",
        "leftUpperArm",
        "leftForearm",
        "rightUpperArm",
        "rightForearm",
      ]);
      expect(parts.shoulderLine.x).toBeGreaterThan(0);

      for (const direction of Object.values(parts)) {
        for (const component of [direction.x, direction.y, direction.z]) {
          expect(Number.isFinite(component)).toBe(true);
          expect(Math.abs(component)).toBeLessThanOrEqual(1);
        }

        const norm = Math.hypot(direction.x, direction.y, direction.z);
        expect(Math.abs(norm - 1)).toBeLessThan(1e-9);
      }

      expect(isMotionFrameV2(frame)).toBe(true);

      const result = parsePublicMotionFrameText(JSON.stringify(frame));
      expect(result.ok && result.version).toBe(2);
      expect(result.ok && result.frame).toEqual(frame);
    }
  });
});

describe("createDummyMotionFrameV2: timestamp domain (P1-F02)", () => {
  const MESSAGE = "createDummyMotionFrameV2 requires a finite timestampMs";

  it("rejects NaN and both infinities with and without an observation", () => {
    for (const timestampMs of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]) {
      expect(() => createDummyMotionFrameV2(timestampMs)).toThrow(
        new RangeError(MESSAGE),
      );
      expect(() =>
        createDummyMotionFrameV2(timestampMs, { observationId: 1, ageMs: 0 }),
      ).toThrow(new RangeError(MESSAGE));
    }
  });

  it("keeps accepting finite timestamps and the default timestamp", () => {
    for (const timestampMs of [
      0,
      -0,
      -1,
      1.5,
      Number.MIN_VALUE,
      Number.MAX_SAFE_INTEGER,
      Number.MAX_VALUE,
      -Number.MAX_VALUE,
    ]) {
      for (const observation of [undefined, { observationId: 3, ageMs: 10 }]) {
        expect(
          isMotionFrameV2(createDummyMotionFrameV2(timestampMs, observation)),
        ).toBe(true);
      }
    }

    expect(isMotionFrameV2(createDummyMotionFrameV2())).toBe(true);
  });

  it("leaves the v1 generators unchanged for non-finite timestamps", () => {
    for (const timestampMs of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]) {
      const dummy = createDummyMotionFrame(timestampMs);
      const neutral = createNeutralMotionFrame(timestampMs);

      expect(dummy.schemaVersion).toBe(1);
      expect(Object.is(dummy.timestampMs, timestampMs)).toBe(true);
      expect(neutral.schemaVersion).toBe(1);
      expect(Object.is(neutral.timestampMs, timestampMs)).toBe(true);
    }
  });
});

describe("package entry point", () => {
  it("exports the v1 API and the new v2 API", () => {
    for (const name of [
      "MOTION_FRAME_SCHEMA_VERSION",
      "createNeutralMotionFrame",
      "createDummyMotionFrame",
      "isMotionFrame",
      "isNativeMotionFrame",
      "parseNativeMotionFrameJson",
      "parsePublicMotionFrameText",
      "projectMotionFrameV1",
      "isMotionFrameV2",
      "PUBLIC_MOTION_FRAME_MAX_BYTES",
      "PUBLIC_MAX_OBSERVATION_AGE_MS",
      "createDummyMotionFrameV2",
    ]) {
      expect(entry).toHaveProperty(name);
    }

    expect(PUBLIC_MOTION_FRAME_MAX_BYTES).toBe(2048);
    expect(PUBLIC_MAX_OBSERVATION_AGE_MS).toBe(400);
  });

  it("does not export internal v2 helpers", () => {
    expect(entry).not.toHaveProperty("projectMotionFrameV2");
    expect(entry).not.toHaveProperty("exceedsUtf8ByteLength");
  });
});

describe("framework independence", () => {
  const sourceDir = join(dirname(fileURLToPath(import.meta.url)), "..");
  const productionFiles = readdirSync(sourceDir).filter((name) =>
    /\.(ts|js)$/.test(name),
  );

  it("finds the production source files", () => {
    expect(productionFiles).toEqual(
      expect.arrayContaining([
        "constants.ts",
        "dummy-frame.ts",
        "index.ts",
        "motion-frame-validation.js",
        "motion-frame.ts",
      ]),
    );
  });

  it("imports only package-local modules", () => {
    for (const name of productionFiles) {
      const source = readFileSync(join(sourceDir, name), "utf8");
      const specifiers = [
        ...source.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g),
      ].map((match) => match[1]);

      for (const specifier of specifiers) {
        expect(specifier, `${name} imports ${specifier}`).toMatch(/^\.\//);
      }
    }
  });

  it("does not reference platform, renderer, or Node.js runtime globals", () => {
    const forbidden =
      /\b(TextEncoder|TextDecoder|Buffer|process|require|window|document|navigator|globalThis|WebSocket|fetch|XMLHttpRequest|localStorage|React|THREE|electron)\b/;

    for (const name of productionFiles) {
      const code = readFileSync(join(sourceDir, name), "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/\/\/.*$/gm, "");

      expect(code, name).not.toMatch(forbidden);
    }
  });
});

describe("type-level compatibility", () => {
  it("narrows the parse result by version", () => {
    const result: PublicMotionFrameParseResult = parsePublicMotionFrameText(
      JSON.stringify(
        createDummyMotionFrameV2(1, { observationId: 1, ageMs: 0 }),
      ),
    );

    if (!result.ok) {
      const reason:
        | "not_string"
        | "too_large"
        | "invalid_json"
        | "unsupported_version"
        | "invalid_frame" = result.reason;
      throw new Error(reason);
    }

    if (result.version === 2) {
      const frame: MotionFrameV2 = result.frame;
      const state: UpperBodyState = frame.upperBody.state;
      expect(state).toBe("observed");
    } else {
      const frame: MotionFrame = result.frame;
      // @ts-expect-error v1 frames have no upperBody
      expect(frame.upperBody).toBeUndefined();
      throw new Error("expected v2");
    }
  });

  it("narrows AnyMotionFrame and UpperBodyRegion", () => {
    const frames: AnyMotionFrame[] = [
      v1Native(),
      createDummyMotionFrameV2(1, { observationId: 2, ageMs: 5 }),
    ];
    const states: string[] = [];

    for (const frame of frames) {
      if (frame.schemaVersion === 2) {
        const region: UpperBodyRegion = frame.upperBody;

        if (region.state === "observed") {
          const parts: Required<UpperBodyParts> = region.parts;
          const direction: Direction3 = parts.leftForearm;
          const id: number = region.observationId;
          expect(direction).toBeDefined();
          expect(id).toBe(2);
        } else if (region.state === "partial") {
          const maybe: Direction3 | undefined = region.parts.leftForearm;
          expect(maybe).toBeUndefined();
        } else if (region.state === "no_detection") {
          const age: number = region.ageMs;
          expect(age).toBeGreaterThanOrEqual(0);
        } else {
          // @ts-expect-error state-only regions carry no observationId
          expect(region.observationId).toBeUndefined();
        }

        states.push(region.state);
      } else {
        const v1: MotionFrame = frame;
        states.push(`v1:${v1.tracking.status}`);
      }
    }

    expect(states).toEqual(["v1:tracking", "observed"]);
  });

  it("keeps v1-only code compiling against MotionFrame", () => {
    const frame: MotionFrame = createDummyMotionFrame(0);
    const native: (MotionFrame & { source: "native" }) | null =
      parseNativeMotionFrameJson(
        JSON.stringify({ ...frame, source: "native" }),
      );
    // @ts-expect-error MotionFrame stays a v1-only type
    const notV2: MotionFrame = v2Native();

    expect(native?.schemaVersion).toBe(1);
    expect(notV2.schemaVersion).toBe(2);
  });

  it("requires all five parts for observed regions at the type level", () => {
    const partial: UpperBodyRegion = {
      state: "partial",
      observationId: 1,
      ageMs: 0,
      parts: { shoulderLine: { x: 1, y: 0, z: 0 } },
    };
    // @ts-expect-error observed requires all five parts
    const observed: UpperBodyRegion = { ...partial, state: "observed" };

    expect(isMotionFrameV2({ ...v2Native(), upperBody: partial })).toBe(true);
    expect(isMotionFrameV2({ ...v2Native(), upperBody: observed })).toBe(false);
  });
});
