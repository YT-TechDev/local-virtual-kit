import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { describe, expect, it } from "vitest";
import { createI18n } from "../i18n/i18n";
import { en } from "../i18n/resources/en";
import { ja } from "../i18n/resources/ja";
import {
  cameraSnapshot,
  idleSnapshot,
} from "../runtime/clockedSession.testkit";
import { createNativeRuntimeClient } from "../runtime/nativeRuntime";
import {
  createNativeSession,
  type NativeSessionStatus,
} from "../runtime/nativeSession";
import type { CameraDraft } from "../settings/cameraInput";
import { DEFAULT_SETTINGS, type CameraSettings } from "../settings/types";
import { CameraPanel } from "./CameraPanel";
import { StudioContext, type StudioContextValue } from "./studioContext";

const escaped = (text: string) =>
  renderToStaticMarkup(createElement("i", null, text)).slice(3, -4);

function render(
  patch: Partial<NativeSessionStatus> = {},
  {
    camera = DEFAULT_SETTINGS.camera as CameraSettings,
    draft = {} as CameraDraft,
    language = "en" as "en" | "ja",
  } = {},
) {
  const native = createNativeSession(null);
  const text = language === "en" ? en : ja;
  const context = {
    settings: { ...DEFAULT_SETTINGS, camera },
    cameraDraft: draft,
    editCamera: () => {},
    leaveCameraField: () => {},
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
        createElement(CameraPanel),
      ),
    ),
  );
  const inputs = html.match(/<input[^>]*>/g) ?? [];
  return {
    html,
    inputs,
    values: inputs.map((input) => /value="([^"]*)"/.exec(input)?.[1]),
    locked: inputs.map((input) => input.includes('disabled=""')),
    invalid: inputs.map((input) => input.includes('aria-invalid="true"')),
    shows: (...keys: (keyof typeof en)[]) =>
      keys.every((key) => html.includes(escaped(text[key]))),
  };
}

describe("Camera settings", () => {
  it.each(["en", "ja"] as const)(
    "shows the requested values, and says that they are requests (%s)",
    (language) => {
      const panel = render({}, { language });
      expect(panel.values).toEqual(["0", "640", "480", "60"]);
      expect(panel.locked).toEqual([false, false, false, false]);
      expect(panel.invalid).toEqual([false, false, false, false]);
      expect(
        panel.shows(
          "cameraDesc",
          "cameraIndex",
          "cameraWidth",
          "cameraHeight",
          "cameraFps",
          "cameraFpsDesc",
        ),
      ).toBe(true);
      // Nothing to press: no search, no preview, no test of a camera.
      expect(panel.html).not.toMatch(/<button|<video|<canvas/);
    },
  );

  it("keeps an invalid text and gives the range for it", () => {
    const panel = render({}, { draft: { width: "7681", fps: "0.5" } });
    expect(panel.values).toEqual(["0", "7681", "480", "0.5"]);
    expect(panel.invalid).toEqual([false, true, false, true]);
    expect(panel.html).toContain("Enter a whole number from 1 to 7680.");
    expect(panel.html).toContain("Enter a number from 1 to 240.");
  });

  it.each<[string, Partial<NativeSessionStatus>, keyof typeof en]>([
    ["starting", { phase: "starting" }, "cameraLocked"],
    ["running", { phase: "running" }, "cameraLocked"],
    ["stopping", { phase: "stopping" }, "cameraLocked"],
    ["asked to start", { busy: "start" }, "cameraLockedChecking"],
    ["asked to stop", { busy: "stop" }, "cameraLockedChecking"],
    ["not known", { uncertain: true }, "cameraLockedChecking"],
    [
      "not confirmed ended",
      { phase: "error", cleanupPending: true },
      "nativeCleanupPending",
    ],
  ])("cannot be changed while the session is %s", (_, patch, reason) => {
    const panel = render(patch);
    expect(panel.locked).toEqual([true, true, true, true]);
    expect(panel.shows(reason)).toBe(true);
  });

  describe("for a size that the helpers refuse", () => {
    const LARGE = { index: 0, width: 7680, height: 4320, fps: 30 };

    it.each([
      ["en", "This is the requested size; the camera may deliver another one."],
      ["ja", "カメラが実際に出力するサイズは異なることがあります。"],
    ] as const)(
      "advises, and tells request from delivery (%s)",
      (language, note) => {
        const panel = render({}, { camera: LARGE, language });
        expect(panel.html).toContain("7680×4320");
        expect(panel.html).toContain("32 MiB");
        expect(panel.html).toContain(note);
        // Not an error, and nothing is changed or locked.
        expect(panel.values).toEqual(["0", "7680", "4320", "30"]);
        expect(panel.invalid).toEqual([false, false, false, false]);
        expect(panel.locked).toEqual([false, false, false, false]);
      },
    );

    it("says nothing at the limit, or about a text that is not valid", () => {
      const limit = { ...LARGE, width: 3315, height: 3374 };
      expect(render({}, { camera: limit }).html).not.toContain("MiB");
      const draft = { width: "7681" };
      expect(render({}, { camera: LARGE, draft }).html).not.toContain("MiB");
    });

    it("leaves the start and its arguments as they were", async () => {
      const calls: unknown[] = [];
      const session = createNativeSession(
        createNativeRuntimeClient(async (command, args) => {
          calls.push([command, args]);
          return command === "native_runtime_start"
            ? cameraSnapshot({ requestedCapture: LARGE })
            : idleSnapshot();
        }),
      );
      await session.refresh();
      await session.start("camera", false, LARGE);
      expect(calls[1]).toEqual([
        "native_runtime_start",
        { route: "camera", obsOutput: false, camera: LARGE },
      ]);
      expect(session.getStatus()).toMatchObject({
        phase: "running",
        requestedCapture: LARGE,
      });
    });
  });

  it("can be changed again after a session", () => {
    for (const patch of [
      { phase: "stopped" },
      { phase: "error", error: "unexpectedExit" },
    ] as const) {
      const panel = render(patch);
      expect(panel.locked).toEqual([false, false, false, false]);
      expect(panel.shows("cameraLocked")).toBe(false);
    }
  });
});
