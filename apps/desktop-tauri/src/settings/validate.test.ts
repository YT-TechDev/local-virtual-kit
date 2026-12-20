import { describe, expect, it } from "vitest";
import fixture from "../../fixtures/settings/default-settings.v1.json";
import {
  DEFAULT_SETTINGS,
  SETTINGS_SCHEMA_VERSION,
  formatResolution,
} from "./types";
import { parseSettings } from "./validate";

const clone = () => JSON.parse(JSON.stringify(DEFAULT_SETTINGS));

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

describe("formatResolution", () => {
  it("formats identifiers for display only", () => {
    expect(formatResolution("1920x1080")).toBe("1920\u00d71080");
  });
});
