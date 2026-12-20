import { useEffect } from "react";
import type { ThemePreference } from "../settings/types";
import {
  applyTheme,
  resolveTheme,
  systemPrefersDark,
  watchSystemTheme,
} from "./theme";

/** Applies the theme preference immediately and follows OS changes in System mode. */
export function useThemePreference(preference: ThemePreference): void {
  useEffect(() => {
    applyTheme(resolveTheme(preference, systemPrefersDark()));
    if (preference !== "system") return;
    return watchSystemTheme((prefersDark) =>
      applyTheme(resolveTheme("system", prefersDark)),
    );
  }, [preference]);
}
