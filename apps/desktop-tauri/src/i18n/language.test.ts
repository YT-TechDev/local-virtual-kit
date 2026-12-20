import { describe, expect, it } from "vitest";
import { matchSupportedLanguage, resolveLanguage } from "./language";

describe("resolveLanguage", () => {
  it("uses an explicit preference regardless of the system locale", () => {
    expect(resolveLanguage("en", ["ja-JP"])).toBe("en");
    expect(resolveLanguage("ja", ["en-US"])).toBe("ja");
  });

  it("follows the primary system locale in System mode", () => {
    expect(resolveLanguage("system", ["ja-JP", "en-US"])).toBe("ja");
    expect(resolveLanguage("system", ["ja"])).toBe("ja");
    expect(resolveLanguage("system", ["en-GB"])).toBe("en");
    expect(resolveLanguage("system", ["JA_jp"])).toBe("ja");
  });

  it("falls back to English for unsupported or missing locales", () => {
    expect(resolveLanguage("system", ["fr-FR", "ja-JP"])).toBe("en");
    expect(resolveLanguage("system", ["zh-Hans-CN"])).toBe("en");
    expect(resolveLanguage("system", [])).toBe("en");
    expect(resolveLanguage("system", [""])).toBe("en");
  });

  it("matches only bundled languages", () => {
    expect(matchSupportedLanguage("jav")).toBeNull();
    expect(matchSupportedLanguage(undefined)).toBeNull();
  });
});
