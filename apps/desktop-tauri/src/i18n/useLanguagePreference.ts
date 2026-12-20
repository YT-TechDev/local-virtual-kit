import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import type { LanguagePreference } from "../settings/types";
import { getSystemLocales, resolveLanguage } from "./language";

/** Applies the language preference immediately, without a restart. */
export function useLanguagePreference(preference: LanguagePreference): void {
  const { i18n } = useTranslation();
  useEffect(() => {
    const apply = () => {
      const language = resolveLanguage(preference, getSystemLocales());
      if (i18n.language !== language) void i18n.changeLanguage(language);
      document.documentElement.lang = language;
    };
    apply();
    if (preference !== "system") return;
    window.addEventListener("languagechange", apply);
    return () => window.removeEventListener("languagechange", apply);
  }, [preference, i18n]);
}
