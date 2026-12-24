import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { describe, expect, it } from "vitest";
import { createI18n } from "../i18n/i18n";
import { en } from "../i18n/resources/en";
import { ja } from "../i18n/resources/ja";
import {
  createNativeSession,
  type NativeSessionStatus,
} from "../runtime/nativeSession";
import {
  DEFAULT_CALIBRATION,
  DEFAULT_SETTINGS,
  type CalibrationSettings,
} from "../settings/types";
import { CalibrationPanel } from "./CalibrationPanel";
import { StudioContext, type StudioContextValue } from "./studioContext";

const escaped = (text: string) =>
  renderToStaticMarkup(createElement("i", null, text)).slice(3, -4);

const TRACKED: Partial<NativeSessionStatus> = {
  phase: "running",
  route: "camera",
  sessionId: 1,
  receiving: true,
  tracking: "tracking",
};

function render(
  patch: Partial<NativeSessionStatus> = {},
  {
    calibration = DEFAULT_CALIBRATION,
    language = "en",
  }: { calibration?: CalibrationSettings; language?: "en" | "ja" } = {},
) {
  const native = createNativeSession(null);
  const text = language === "en" ? en : ja;
  const context = {
    settings: { ...DEFAULT_SETTINGS, calibration },
    updateSettings: () => {},
    native,
    nativeStatus: { ...native.getStatus(), available: true, ...patch },
  } as Partial<StudioContextValue> as StudioContextValue;
  const html = renderToStaticMarkup(
    createElement(
      I18nextProvider,
      { i18n: createI18n(language, false) },
      createElement(
        StudioContext.Provider,
        { value: context },
        createElement(CalibrationPanel),
      ),
    ),
  );
  const buttons = html.match(/<button[^>]*>/g) ?? [];
  const disabled = buttons.map((button) => button.includes('disabled=""'));
  return {
    html,
    captureDisabled: disabled[0],
    resetDisabled: disabled[1],
    sliders: (html.match(/<input[^>]*type="range"[^>]*>/g) ?? []).map((input) =>
      ["min", "max", "value"].map((name) =>
        Number(new RegExp(` ${name}="([^"]*)"`).exec(input)?.[1]),
      ),
    ),
    shows: (...keys: (keyof typeof en)[]) =>
      keys.every((key) => html.includes(escaped(text[key]))),
  };
}

describe("Calibration settings", () => {
  it("offers the bounded values of each axis", () => {
    const panel = render();
    expect(panel.sliders).toEqual([
      [0, 8, 3.2],
      [0, 8, 2.4],
      [0, 8, 0.9],
      [0, 0.45, 0],
      [0, 0.45, 0],
      [0, 0.45, 0],
    ]);
    expect(panel.html.match(/<dd class="mono">0\.000<\/dd>/g)).toHaveLength(3);
  });

  it.each(["en", "ja"] as const)(
    "says what it does not affect (%s)",
    (language) => {
      expect(
        render({}, { language }).shows(
          "calibrationDesc",
          "calibrationScope",
          "neutralDesc",
          "neutralNoCameraSession",
        ),
      ).toBe(true);
    },
  );

  it.each<[Partial<NativeSessionStatus>, keyof typeof en]>([
    [{ available: false }, "sourceDesktopOnly"],
    [{}, "neutralNoCameraSession"],
    [{ ...TRACKED, route: "dummy" }, "neutralNoCameraSession"],
    [{ ...TRACKED, phase: "stopped" }, "neutralNoCameraSession"],
    [{ ...TRACKED, busy: "stop" }, "neutralUnknown"],
    [{ ...TRACKED, uncertain: true }, "neutralUnknown"],
    [{ ...TRACKED, receiving: false, tracking: null }, "neutralNoFrame"],
    [{ ...TRACKED, tracking: "lost" }, "neutralNoFace"],
  ])("gives the reason when no position can be taken: %j", (patch, reason) => {
    const panel = render(patch);
    expect(panel.captureDisabled).toBe(true);
    expect(panel.shows(reason)).toBe(true);
  });

  it("offers the position of a face that a camera session tracks", () => {
    expect(render(TRACKED).captureDisabled).toBe(false);
    expect(
      render({ ...TRACKED, route: "cameraUpperBody" }).captureDisabled,
    ).toBe(false);
  });

  it("offers the reset only when there is something to reset", () => {
    expect(render().resetDisabled).toBe(true);
    const calibration = {
      ...DEFAULT_CALIBRATION,
      center: { x: 0.25, y: -0.0001, z: 0 },
    };
    // Without a session as well.
    const panel = render({}, { calibration });
    expect(panel.resetDisabled).toBe(false);
    expect(panel.html).toContain('<dd class="mono">0.250</dd>');
    expect(panel.html).not.toContain("-0.000");
  });
});
