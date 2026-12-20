import { describe, expect, it } from "vitest";
import { createI18n } from "./i18n";
import { en } from "./resources/en";
import { ja } from "./resources/ja";

const placeholders = (text: string) =>
  [...text.matchAll(/\{\{\s*(\w+)\s*\}\}/g)].map((m) => m[1]).sort();

// Source files are read through Vite so the scan needs no Node APIs.
const sources = import.meta.glob(
  ["../**/*.{ts,tsx}", "!../**/*.test.ts", "!../**/*.d.ts"],
  {
    query: "?raw",
    import: "default",
    eager: true,
  },
) as Record<string, string>;

describe("translation resources", () => {
  it("English and Japanese define exactly the same keys", () => {
    expect(Object.keys(ja).sort()).toEqual(Object.keys(en).sort());
  });

  it("has no empty translations", () => {
    for (const [language, table] of Object.entries({ en, ja })) {
      for (const [key, value] of Object.entries(table)) {
        expect(value.trim(), `${language}.${key}`).not.toBe("");
      }
    }
  });

  it("uses the same interpolation placeholders in both languages", () => {
    for (const key of Object.keys(en) as (keyof typeof en)[]) {
      expect(placeholders(ja[key]), key).toEqual(placeholders(en[key]));
    }
  });

  it("every literal key passed to t() exists", () => {
    const used = new Set<string>();
    for (const source of Object.values(sources)) {
      for (const call of source.matchAll(/\bt\(([^()]*?)(?:,|\))/g)) {
        // Key positions only: the whole argument or a ternary branch
        // (`t(cond ? "a" : "b")`), not comparison operands.
        for (const literal of call[1].matchAll(
          /(?:^\s*|[?:]\s*)"([A-Za-z][A-Za-z0-9]*)"/g,
        )) {
          used.add(literal[1]);
        }
      }
    }
    expect(used.size).toBeGreaterThan(50);
    const missing = [...used].filter((key) => !(key in en));
    expect(missing).toEqual([]);
  });
});

describe("i18n instance", () => {
  it("switches language at runtime without creating a new instance", async () => {
    const i18n = createI18n("ja", false);
    expect(i18n.t("studio")).toBe("スタジオ");
    await i18n.changeLanguage("en");
    expect(i18n.t("studio")).toBe("Studio");
    await i18n.changeLanguage("ja");
    expect(i18n.t("obs")).toBe("OBS 出力");
  });

  it("falls back to English for unsupported languages", () => {
    const i18n = createI18n("en", false);
    expect(i18n.t("settings", { lng: "fr" })).toBe("Settings");
  });

  it("interpolates values in both languages", () => {
    const i18n = createI18n("en", false);
    expect(
      i18n.t("loadIssuePreserved", { file: "settings.rejected-1.json" }),
    ).toContain("settings.rejected-1.json");
    expect(i18n.t("fpsOption", { value: 60, lng: "ja" })).toBe("60 FPS");
  });

  it("keeps machine-readable identifiers out of translated text", () => {
    for (const value of [...Object.values(en), ...Object.values(ja)]) {
      expect(value).not.toMatch(
        /settings_(load|save|reset)|faceUpperBody|writeFailed/,
      );
    }
  });
});
