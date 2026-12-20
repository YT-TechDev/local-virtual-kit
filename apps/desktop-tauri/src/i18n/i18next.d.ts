import "i18next";
import type { en } from "./resources/en";

// Typed translation keys: t("unknownKey") is a compile-time error.
declare module "i18next" {
  interface CustomTypeOptions {
    defaultNS: "translation";
    resources: { translation: typeof en };
  }
}
