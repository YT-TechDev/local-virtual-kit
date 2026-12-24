import { describe, expect, it } from "vitest";
import fixtureV1 from "../../fixtures/settings/default-settings.v1.json";
import fixture from "../../fixtures/settings/default-settings.v2.json";
import vectors from "../../fixtures/settings/settings-vectors.json";
import {
  DEFAULT_CALIBRATION,
  DEFAULT_SETTINGS,
  SETTINGS_SCHEMA_VERSION,
  formatResolution,
} from "./types";
import { parseSettings } from "./validate";

const clone = () => JSON.parse(JSON.stringify(DEFAULT_SETTINGS));

type Vector = {
  readonly name: string;
  readonly set?: Readonly<Record<string, unknown>>;
  readonly remove?: readonly string[];
};
type Json = Record<string, unknown>;

/** The settings of a shared vector: a copy of `base` with its patch. */
function patched(base: unknown, { set = {}, remove = [] }: Vector): Json {
  const copy = JSON.parse(JSON.stringify(base)) as Json;
  const at = (path: string): [Json, string] => {
    const keys = path.split(".");
    const last = keys.pop()!;
    return [keys.reduce((node, key) => node[key] as Json, copy), last];
  };
  for (const [path, value] of Object.entries(set)) {
    const [node, key] = at(path);
    node[key] = value;
  }
  for (const path of remove) {
    const [node, key] = at(path);
    delete node[key];
  }
  return copy;
}

describe("settings defaults", () => {
  it("match the fixture shared with the Rust model", () => {
    expect({
      schemaVersion: SETTINGS_SCHEMA_VERSION,
      settings: DEFAULT_SETTINGS,
    }).toEqual(fixture);
  });

  it("are valid, deterministic and immutable", () => {
    expect(parseSettings(DEFAULT_SETTINGS)).toEqual(DEFAULT_SETTINGS);
    expect(DEFAULT_SETTINGS.tracking.mode).toBe("face");
    expect(Object.isFrozen(DEFAULT_SETTINGS)).toBe(true);
    expect(Object.isFrozen(DEFAULT_SETTINGS.tracking)).toBe(true);
    expect(Object.isFrozen(DEFAULT_SETTINGS.camera)).toBe(true);
    for (const part of [
      DEFAULT_CALIBRATION,
      ...Object.values(DEFAULT_CALIBRATION),
    ]) {
      expect(Object.isFrozen(part)).toBe(true);
    }
  });

  it("keep every version 1 default", () => {
    expect(DEFAULT_SETTINGS).toMatchObject(fixtureV1.settings);
  });

  it("contain no runtime session state", () => {
    expect(JSON.stringify(DEFAULT_SETTINGS)).not.toMatch(
      /running|session|active/i,
    );
  });
});

describe("parseSettings", () => {
  it("accepts boundaries and normalizes color case", () => {
    const value = clone();
    value.tracking.smoothing = 0;
    value.tracking.amplitude = 100;
    value.avatar.color = "#AABBCC";
    value.tracking.mode = "faceUpperBody";
    expect(parseSettings(value)).toMatchObject({
      tracking: { smoothing: 0, amplitude: 100, mode: "faceUpperBody" },
      avatar: { color: "#aabbcc" },
    });
  });

  const invalid: [string, (v: ReturnType<typeof clone>) => void][] = [
    ["smoothing > 100", (v) => (v.tracking.smoothing = 101)],
    ["negative", (v) => (v.tracking.amplitude = -1)],
    ["fractional", (v) => (v.tracking.smoothing = 10.5)],
    ["string number", (v) => (v.tracking.amplitude = "50")],
    ["fps 45", (v) => (v.performance.previewFps = 45)],
    ["short color", (v) => (v.avatar.color = "#abc")],
    ["unknown language", (v) => (v.language = "de")],
    ["unknown mode", (v) => (v.tracking.mode = "fullBody")],
    ["display resolution", (v) => (v.output.resolution = "1920\u00d71080")],
    ["unknown field", (v) => (v.running = true)],
    ["unknown nested field", (v) => (v.tracking.session = "x")],
    ["missing field", (v) => delete v.theme],
  ];
  it.each(invalid)("rejects %s", (_name, mutate) => {
    const value = clone();
    mutate(value);
    expect(parseSettings(value)).toBeNull();
  });

  it("rejects non-objects", () => {
    expect(parseSettings(null)).toBeNull();
    expect(parseSettings([])).toBeNull();
    expect(parseSettings("settings")).toBeNull();
  });
});

// The Rust model is checked against the same file: what it saves is accepted
// here, and what it rejects is never sent or shown.
describe("shared settings vectors", () => {
  it.each(vectors.v2.valid as Vector[])("accepts $name", (vector) => {
    const settings = patched(fixture.settings, vector);
    expect(parseSettings(settings)).toEqual(settings);
  });

  it.each(vectors.v2.invalid as Vector[])("rejects $name", (vector) => {
    expect(parseSettings(patched(fixture.settings, vector))).toBeNull();
  });

  it.each(vectors.v1.migrates as Vector[])(
    "accepts the migrated version 1 document: $name",
    (vector) => {
      const migrated = patched(fixture.settings, vector);
      expect(parseSettings(migrated)).toMatchObject({
        camera: DEFAULT_SETTINGS.camera,
        calibration: DEFAULT_CALIBRATION,
      });
      // Only the backend reads version 1.
      expect(parseSettings(patched(fixtureV1.settings, vector))).toBeNull();
    },
  );

  // JSON has no such numbers, but a caller in the webview may.
  it.each([NaN, Infinity, -Infinity])("rejects %s everywhere", (value) => {
    for (const path of [
      "camera.index",
      "camera.width",
      "camera.height",
      "camera.fps",
      "calibration.center.x",
      "calibration.sensitivity.y",
      "calibration.deadzone.z",
    ]) {
      const settings = clone();
      const keys = path.split(".");
      const last = keys.pop()!;
      keys.reduce((node, key) => node[key], settings)[last] = value;
      expect(parseSettings(settings), path).toBeNull();
    }
  });
});

describe("formatResolution", () => {
  it("formats identifiers for display only", () => {
    expect(formatResolution("1920x1080")).toBe("1920\u00d71080");
  });
});
