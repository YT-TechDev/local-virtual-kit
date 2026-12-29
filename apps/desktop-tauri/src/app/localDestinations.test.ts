import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createI18n } from "../i18n/i18n";
import { en } from "../i18n/resources/en";
import { ja } from "../i18n/resources/ja";
import { createPreviewOpening, PREVIEW_URLS } from "../runtime/localPreview";
import { OBS_MOTION_ENDPOINT } from "../runtime/obsOutput";
import { createDiagnosticsCopy, type WriteText } from "./diagnosticsCopy";
import { MotionEndpoint, PreviewPage } from "./localDestinations";

/** The click handlers of the buttons of the latest rendering, by their name. */
const buttons = vi.hoisted(() => new Map<string, () => void>());

vi.mock("../components/ui/button", async (importOriginal) => {
  const { Button } =
    await importOriginal<typeof import("../components/ui/button")>();
  return {
    Button(props: ComponentProps<typeof Button>) {
      const { "aria-label": name, onClick } = props;
      if (name && onClick) buttons.set(name, onClick as unknown as () => void);
      return createElement(Button, props);
    },
  };
});

const text = (html: string) =>
  html
    .replaceAll("&#x27;", "'")
    .replaceAll("&quot;", '"')
    .replaceAll("&amp;", "&");
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

/** All three destinations, with a given clipboard and a given system. */
function setup({
  write = async () => {},
  openPreview = async () => {},
  language = "en" as "en" | "ja",
  desktop = true,
}: {
  write?: WriteText | null;
  openPreview?: () => Promise<void>;
  language?: "en" | "ja";
  desktop?: boolean;
} = {}) {
  const copy = createDiagnosticsCopy(() => write);
  const opened = vi.fn(openPreview);
  const setupPage = desktop ? createPreviewOpening("setup", opened) : null;
  const obsPage = desktop ? createPreviewOpening("obs", opened) : null;
  const i18n = createI18n(language, false);
  /** The part of the page about each destination, as it is now. */
  const render = () => {
    buttons.clear();
    const part = (element: ReturnType<typeof createElement>) =>
      text(
        renderToStaticMarkup(createElement(I18nextProvider, { i18n }, element)),
      );
    return {
      setup: part(
        createElement(PreviewPage, {
          destination: "setup",
          copy,
          opening: setupPage,
        }),
      ),
      obs: part(
        createElement(PreviewPage, {
          destination: "obs",
          copy,
          opening: obsPage,
        }),
      ),
      endpoint: part(createElement(MotionEndpoint, { copy })),
    };
  };
  const click = (name: string) => {
    render();
    const handler = buttons.get(name);
    if (!handler) throw new Error(`no button "${name}"`);
    handler();
  };
  return { render, click, opened };
}

const buttonTags = (html: string) => html.match(/<button[^>]*>/g) ?? [];
const statuses = (html: string) =>
  [...html.matchAll(/<p[^>]*role="status"[^>]*>(.*?)<\/p>/g)]
    .map(([, message]) => message)
    .filter((message) => message !== "");

describe("local destinations", () => {
  beforeEach(() => buttons.clear());

  it.each([
    ["en", en],
    ["ja", ja],
  ] as const)("offer the actions of each one (%s)", (language, words) => {
    const parts = setup({ language }).render();
    expect([...buttons.keys()]).toEqual([
      words.copySetupUrl,
      words.openSetupUrl,
      words.copyObsUrl,
      words.openObsUrl,
      words.copyMotionEndpoint,
    ]);
    expect(new Set(buttons.keys()).size).toBe(5);
    expect(buttonTags(parts.setup)).toHaveLength(2);
    expect(buttonTags(parts.obs)).toHaveLength(2);
    // The motion endpoint can only be copied.
    expect(buttonTags(parts.endpoint)).toHaveLength(1);
    expect(parts.endpoint).not.toContain(words.openAddress);
    // What is read on a button is part of its accessible name.
    for (const name of [words.copySetupUrl, words.copyObsUrl]) {
      expect(name).toContain(words.copyAddress);
    }
    expect(words.copyMotionEndpoint).toContain(words.copyAddress);
    for (const name of [words.openSetupUrl, words.openObsUrl]) {
      expect(name).toContain(words.openAddress);
    }
  });

  it("have native buttons, reachable and usable with the keyboard", () => {
    const parts = setup().render();
    for (const tag of Object.values(parts).flatMap(buttonTags)) {
      expect(tag).toContain('type="button"');
      expect(tag).toMatch(/aria-label="[^"]+"/);
      expect(tag).not.toMatch(/ disabled=|tabindex/i);
    }
    // Icons add nothing to the names.
    for (const [icon] of Object.values(parts)
      .join("")
      .matchAll(/<svg[^>]*>/g)) {
      expect(icon).toContain('aria-hidden="true"');
    }
  });

  it("do nothing by themselves", () => {
    const write = vi.fn<WriteText>(async () => {});
    const page = setup({ write });
    expect(Object.values(page.render()).flatMap(statuses)).toEqual([]);
    expect(write).not.toHaveBeenCalled();
    expect(page.opened).not.toHaveBeenCalled();
  });

  it("are copied exactly, with feedback only where it is true", async () => {
    const written: string[] = [];
    const page = setup({ write: async (value) => void written.push(value) });
    for (const [part, name, address] of [
      ["setup", en.copySetupUrl, PREVIEW_URLS.setup],
      ["obs", en.copyObsUrl, PREVIEW_URLS.obs],
      ["endpoint", en.copyMotionEndpoint, OBS_MOTION_ENDPOINT],
    ] as const) {
      page.click(name);
      await settled();
      expect(written.at(-1)).toBe(address);
      const parts = page.render();
      expect(parts[part]).toContain(
        `<code class="copy-text">${address}</code>`,
      );
      // The clipboard no longer holds what was copied before.
      for (const [each, html] of Object.entries(parts)) {
        expect(statuses(html)).toEqual(each === part ? [en.copyDone] : []);
      }
    }
    expect(written).toHaveLength(3);
    expect(page.opened).not.toHaveBeenCalled();
  });

  it.each([
    ["en", en],
    ["ja", ja],
  ] as const)(
    "stay selectable when they cannot be copied (%s)",
    async (language, words) => {
      for (const [write, message] of [
        [null, words.copyUnavailable],
        [
          async () => {
            throw new Error("denied for /home/someone");
          },
          words.copyFailed,
        ],
      ] as const) {
        const page = setup({ write, language });
        page.click(words.copyMotionEndpoint);
        await settled();
        const { endpoint } = page.render();
        expect(statuses(endpoint)).toEqual([message]);
        expect(endpoint).toContain(
          `<code class="copy-text">${OBS_MOTION_ENDPOINT}</code>`,
        );
        expect(endpoint).not.toContain("/home/someone");
        // It can be tried again.
        expect(buttonTags(endpoint)[0]).not.toContain(" disabled=");
      }
    },
  );

  it("show the outcome of the latest copy when two overlap", async () => {
    const pending: { resolve: () => void; reject: (e: Error) => void }[] = [];
    const page = setup({
      write: () =>
        new Promise((resolve, reject) => pending.push({ resolve, reject })),
    });
    page.click(en.copySetupUrl);
    page.click(en.copyObsUrl);
    pending[0].resolve();
    await settled();
    expect(statuses(page.render().setup)).toEqual([]);
    expect(statuses(page.render().obs)).toEqual([en.copyPending]);
    pending[1].reject(new Error("denied"));
    await settled();
    expect(statuses(page.render().setup)).toEqual([]);
    expect(statuses(page.render().obs)).toEqual([en.copyFailed]);
  });

  it.each([
    ["en", en],
    ["ja", ja],
  ] as const)(
    "open the page that the button names (%s)",
    async (language, words) => {
      const page = setup({ language });
      page.click(words.openObsUrl);
      expect(statuses(page.render().obs)).toEqual([words.openPending]);
      await settled();
      expect(page.opened.mock.calls).toEqual([["obs"]]);
      expect(statuses(page.render().obs)).toEqual([words.openRequested]);
      expect(statuses(page.render().setup)).toEqual([]);

      const failing = setup({
        language,
        openPreview: async () => {
          throw { code: "launchFailed", detail: "/home/someone" };
        },
      });
      failing.click(words.openSetupUrl);
      await settled();
      const { setup: html } = failing.render();
      expect(failing.opened.mock.calls).toEqual([["setup"]]);
      expect(statuses(html)).toEqual([words.openFailed]);
      expect(html).not.toMatch(/someone|launchFailed/);
      expect(html).toContain(
        `<code class="copy-text">${PREVIEW_URLS.setup}</code>`,
      );
    },
  );

  it("can be copied but not opened outside the desktop app", async () => {
    const page = setup({ desktop: false });
    const parts = page.render();
    for (const html of [parts.setup, parts.obs]) {
      const [copyTag, openTag] = buttonTags(html);
      expect(copyTag).not.toContain(" disabled=");
      expect(openTag).toContain(" disabled=");
    }
    page.click(en.copySetupUrl);
    await settled();
    expect(statuses(page.render().setup)).toEqual([en.copyDone]);
  });
});
