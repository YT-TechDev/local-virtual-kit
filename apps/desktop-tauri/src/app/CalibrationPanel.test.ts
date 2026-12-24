import { createElement, type ButtonHTMLAttributes } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createI18n } from "../i18n/i18n";
import { en } from "../i18n/resources/en";
import { ja } from "../i18n/resources/ja";
import {
  FACE_FRAME,
  cameraSnapshot,
  clockedSessionWith,
  type ClockedSession,
} from "../runtime/clockedSession.testkit";
import { NATIVE_FRAME_STALE_MS } from "../runtime/nativeRuntime";
import {
  createNativeSession,
  type NativeSessionStatus,
} from "../runtime/nativeSession";
import {
  DEFAULT_CALIBRATION,
  DEFAULT_SETTINGS,
  type CalibrationSettings,
  type Settings,
} from "../settings/types";
import { CalibrationPanel } from "./CalibrationPanel";
import { StudioContext, type StudioContextValue } from "./studioContext";

// There is no DOM here: the buttons are kept, to be pressed by the test.
const { rendered } = vi.hoisted(() => ({
  rendered: [] as { disabled?: boolean; onClick?: unknown }[],
}));
vi.mock("../components/ui/button", () => ({
  Button: ({
    disabled,
    onClick,
    children,
  }: ButtonHTMLAttributes<HTMLButtonElement>) => {
    rendered.push({ disabled, onClick });
    return createElement("button", { disabled }, children);
  },
}));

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

describe("the button for the neutral position", () => {
  afterEach(() => vi.restoreAllMocks());

  /** The panel over a session whose clock and answers the test controls. */
  function panelOf(env: ClockedSession) {
    vi.spyOn(performance, "now").mockImplementation(env.now);
    let settings: Settings = DEFAULT_SETTINGS;
    /** The page as it is now; what it offers may be outdated when pressed. */
    const show = () => {
      rendered.length = 0;
      const context = {
        settings,
        updateSettings: (recipe) => void (settings = recipe(settings)),
        native: env.session,
        nativeStatus: env.session.getStatus(),
      } as Partial<StudioContextValue> as StudioContextValue;
      renderToStaticMarkup(
        createElement(
          I18nextProvider,
          { i18n: createI18n("en", false) },
          createElement(
            StudioContext.Provider,
            { value: context },
            createElement(CalibrationPanel),
          ),
        ),
      );
      const [button] = rendered;
      return {
        offered: button.disabled === false,
        press: button.onClick as () => void,
      };
    };
    return { show, settings: () => settings };
  }
  const CENTER = FACE_FRAME.face.position;

  it("follows the freshness of the frame, without another answer", async () => {
    const env = await clockedSessionWith(cameraSnapshot());
    const { show } = panelOf(env);
    env.advance(NATIVE_FRAME_STALE_MS);
    expect(show().offered).toBe(true);
    env.advance(1);
    expect(env.open("snapshot")).toHaveLength(1);
    expect(show().offered).toBe(false);
    // A fresh frame of the same session is enough.
    await env.answer("snapshot", cameraSnapshot({ frame: null }));
    expect(show().offered).toBe(false);
    await env.poll(cameraSnapshot());
    expect(show().offered).toBe(true);
    expect(env.sent("start")).toBe(0);
  });

  it("takes the face of that moment and nothing else", async () => {
    const env = await clockedSessionWith(cameraSnapshot());
    const { show, settings } = panelOf(env);
    show().press();
    expect(settings()).toEqual({
      ...DEFAULT_SETTINGS,
      calibration: { ...DEFAULT_CALIBRATION, center: CENTER },
    });
  });

  it("takes nothing if the frame expired after it was shown", async () => {
    const env = await clockedSessionWith(cameraSnapshot());
    const { show, settings } = panelOf(env);
    const { offered, press } = show();
    expect(offered).toBe(true);
    // Pressed before the timer has run, and before the page has followed.
    env.freeze(NATIVE_FRAME_STALE_MS + 1);
    press();
    expect(settings()).toBe(DEFAULT_SETTINGS);
    env.advance(0);
    press();
    expect(settings()).toBe(DEFAULT_SETTINGS);
    expect(show().offered).toBe(false);
  });

  it("takes nothing if the session changed after it was shown", async () => {
    const env = await clockedSessionWith(cameraSnapshot());
    const { show, settings } = panelOf(env);
    const { press } = show();
    void env.session.stop();
    press();
    expect(show().offered).toBe(false);
    await env.answer("stop", cameraSnapshot({ phase: "stopped" }));
    press();
    expect(show().offered).toBe(false);
    expect(settings()).toBe(DEFAULT_SETTINGS);
  });
});
