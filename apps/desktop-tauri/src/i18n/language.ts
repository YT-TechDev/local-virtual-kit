import type { LanguagePreference } from "../settings/types";

export const SUPPORTED_LANGUAGES = ["en", "ja"] as const;
export type SupportedLanguage = (typeof SUPPORTED_LANGUAGES)[number];
export const FALLBACK_LANGUAGE: SupportedLanguage = "en";

/** Maps a BCP 47 locale ("ja-JP", "en-US") to a bundled language, or null. */
export function matchSupportedLanguage(
  locale: string | undefined,
): SupportedLanguage | null {
  const primary = locale?.trim().toLowerCase().split(/[-_]/)[0];
  return SUPPORTED_LANGUAGES.find((language) => language === primary) ?? null;
}

/**
 * Resolves the UI language. "system" follows the primary locale reported by
 * the operating system / WebView; unsupported locales fall back to English.
 */
export function resolveLanguage(
  preference: LanguagePreference,
  systemLocales: readonly string[],
): SupportedLanguage {
  if (preference !== "system") return preference;
  return matchSupportedLanguage(systemLocales[0]) ?? FALLBACK_LANGUAGE;
}

/** The WebView's locale list (reflects the OS language in Tauri). */
export function getSystemLocales(): readonly string[] {
  if (typeof navigator === "undefined") return [];
  if (navigator.languages?.length) return navigator.languages;
  return navigator.language ? [navigator.language] : [];
}
