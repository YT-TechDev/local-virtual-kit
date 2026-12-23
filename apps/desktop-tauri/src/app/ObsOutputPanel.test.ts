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
  OBS_BROWSER_SOURCE_URL,
  OBS_MOTION_ENDPOINT,
  OBS_SETUP_URL,
  WEB_PREVIEW_COMMAND,
} from "../runtime/obsOutput";
import {
  nativeStatusForSource,
  type ShownSource,
} from "../runtime/runtimeSource";
import { ObsOutputPanel } from "./ObsOutputPanel";
import { StudioContext, type StudioContextValue } from "./studioContext";

const escaped = (text: string) =>
  renderToStaticMarkup(createElement("i", null, text)).slice(3, -4);

/** The panel as the OBS Output page shows it, for one state of the Studio. */
function render(
  source: ShownSource,
  patch: Partial<NativeSessionStatus> = {},
  { obsOutput = false, language = "en" as "en" | "ja" } = {},
) {
  const native = createNativeSession(null);
  const nativeStatus = { ...native.getStatus(), available: true, ...patch };
  const context = {
    source,
    native,
    nativeStatus,
    sourceStatus: nativeStatusForSource(source, nativeStatus),
    obsOutput,
    selectObsOutput: () => {},
  } as Partial<StudioContextValue> as StudioContextValue;
  const html = renderToStaticMarkup(
    createElement(
      I18nextProvider,
      { i18n: createI18n(language, false) },
      createElement(
        StudioContext.Provider,
        { value: context },
        createElement(ObsOutputPanel),
      ),
    ),
  );
  const toggle = /<button[^>]*role="switch"[^>]*>/.exec(html)?.[0] ?? "";
  return {
    html,
    on: toggle.includes('aria-checked="true"'),
    locked: toggle.includes("disabled"),
    shows: (...keys: (keyof typeof en)[]) =>
      keys.every((key) =>
        html.includes(escaped((language === "en" ? en : ja)[key])),
      ),
  };
}

describe("OBS Output panel", () => {
  it("offers the choice for the next session, off by default", () => {
    const panel = render("nativeDummy");
    expect(panel).toMatchObject({ on: false, locked: false });
    expect(panel.shows("obsEnable", "obsEnableDesc", "obsOff")).toBe(true);
    expect(render("nativeDummy", {}, { obsOutput: true }).on).toBe(true);
    // The choice alone changes nothing about the output.
    expect(render("nativeDummy", {}, { obsOutput: true }).shows("obsOff")).toBe(
      true,
    );
  });

  it("says why the choice is not available", () => {
    const simulated = render(
      "simulation",
      { phase: "error", error: "obsPortInUse", obsPhase: "failed" },
      { obsOutput: true },
    );
    expect(simulated).toMatchObject({ on: false, locked: true });
    expect(simulated.shows("obsNeedsNative", "obsOff")).toBe(true);
    expect(simulated.shows("nativeErrorObsPortInUse")).toBe(false);

    const running = render(
      "nativeDummy",
      { phase: "running", obsPhase: "listening", obsClients: 2 },
      { obsOutput: true },
    );
    expect(running).toMatchObject({ on: true, locked: true });
    expect(running.shows("obsLocked", "obsListening")).toBe(true);
    expect(running.html).toContain('<dd class="mono">2</dd>');

    const browser = render("nativeDummy", { available: false });
    expect(browser.locked).toBe(true);
    expect(browser.shows("sourceDesktopOnly", "obsOff")).toBe(true);
  });

  it.each(["en", "ja"] as const)(
    "shows each problem of the output (%s)",
    (language) => {
      const show = (patch: Partial<NativeSessionStatus>) =>
        render("nativeDummy", { sessionId: 1, ...patch }, { language });
      const error = { phase: "error" } as const;
      expect(
        show({ ...error, error: "obsPortInUse", obsPhase: "failed" }).shows(
          "nativeErrorObsPortInUse",
          "obsFailed",
        ),
      ).toBe(true);
      expect(
        show({
          ...error,
          error: "obsCleanupUnresolved",
          obsPhase: "cleanupUnresolved",
          cleanupPending: true,
        }).shows("nativeErrorObsCleanupUnresolved", "obsUnconfirmed"),
      ).toBe(true);
      // An unconfirmed end is not hidden behind the failure before it.
      expect(
        show({
          ...error,
          error: "unexpectedExit",
          obsPhase: "cleanupUnresolved",
          cleanupPending: true,
        }).shows(
          "nativeErrorUnexpectedExit",
          "nativeCleanupPending",
          "obsUnconfirmed",
        ),
      ).toBe(true);
      expect(
        show({ phase: "running", obsPhase: "failed" }).shows("obsEnded"),
      ).toBe(true);
      expect(
        show({
          phase: "running",
          obsPhase: "listening",
          obsAcceptFailing: true,
        }).shows("obsAcceptFailing", "obsListening"),
      ).toBe(true);
      const lost = show({
        phase: "running",
        obsPhase: "listening",
        uncertain: true,
        ipcError: "ipcFailed",
      });
      expect(lost.shows("nativeChecking", "nativeUncertain")).toBe(true);
      expect(lost.html).not.toContain("dot green");
    },
  );

  it("shows the fixed addresses as text, without a link", () => {
    for (const language of ["en", "ja"] as const) {
      const panel = render("simulation", {}, { language });
      for (const text of [
        WEB_PREVIEW_COMMAND,
        OBS_SETUP_URL,
        OBS_BROWSER_SOURCE_URL,
        OBS_MOTION_ENDPOINT,
      ]) {
        expect(panel.html).toContain(
          `<code class="copy-text">${escaped(text)}</code>`,
        );
      }
      expect(panel.html).not.toMatch(/<a\b|href=/);
      expect(
        panel.shows(
          "obsStepStart",
          "obsStepPreview",
          "obsStepSetup",
          "obsStepSource",
          "obsPrivacy",
        ),
      ).toBe(true);
    }
  });
});
