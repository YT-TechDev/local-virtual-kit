import i18next, { type i18n as I18n } from "i18next";
import { initReactI18next } from "react-i18next";
import { en } from "./resources/en";
import { ja } from "./resources/ja";
import {
  FALLBACK_LANGUAGE,
  SUPPORTED_LANGUAGES,
  type SupportedLanguage,
} from "./language";

export const resources = {
  en: { translation: en },
  ja: { translation: ja },
} as const;

/**
 * Creates the i18next instance with bundled resources only (no backend, no
 * language detector, no network). Initialization is synchronous.
 */
export function createI18n(
  language: SupportedLanguage,
  withReact = true,
): I18n {
  const instance = i18next.createInstance();
  if (withReact) instance.use(initReactI18next);
  void instance.init({
    resources,
    lng: language,
    fallbackLng: FALLBACK_LANGUAGE,
    supportedLngs: [...SUPPORTED_LANGUAGES],
    initAsync: false,
    interpolation: { escapeValue: false },
    returnNull: false,
  });
  return instance;
}
