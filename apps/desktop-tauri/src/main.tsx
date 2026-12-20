import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { App } from "./app/App";
import { createI18n } from "./i18n/i18n";
import { getSystemLocales, resolveLanguage } from "./i18n/language";
import { loadInitialSettings } from "./settings/persistence";
import { selectSettingsAdapter } from "./settings/selectAdapter";
import { applyTheme, resolveTheme, systemPrefersDark } from "./theme/theme";
import "./styles.css";

// Settings are loaded before the first render so the saved language and theme
// apply immediately, without a flash of defaults.
async function bootstrap() {
  const adapter = selectSettingsAdapter();
  const initial = await loadInitialSettings(adapter);
  const language = resolveLanguage(
    initial.settings.language,
    getSystemLocales(),
  );
  const i18n = createI18n(language);
  document.documentElement.lang = language;
  applyTheme(resolveTheme(initial.settings.theme, systemPrefersDark()));

  const root = document.getElementById("root");
  if (!root) throw new Error("missing #root element");
  createRoot(root).render(
    <StrictMode>
      <I18nextProvider i18n={i18n}>
        <App adapter={adapter} initial={initial} />
      </I18nextProvider>
    </StrictMode>,
  );
}

void bootstrap();
