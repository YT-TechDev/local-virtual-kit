import type { TranslationKey } from "../i18n/resources/en";
import type {
  LoadIssueCode,
  SettingsAdapterKind,
  SettingsErrorCode,
} from "../settings/adapter";
import type { PersistenceState } from "../settings/persistence";

export type StatusTone = "ok" | "neutral" | "warning";

const ERROR_KEYS = {
  configDirUnavailable: "errorConfigDirUnavailable",
  invalidSettings: "errorInvalidSettings",
  writeFailed: "errorWriteFailed",
  recoveryFailed: "errorRecoveryFailed",
  ipcFailed: "errorIpcFailed",
  invalidResponse: "errorInvalidResponse",
} as const satisfies Record<SettingsErrorCode, TranslationKey>;

const LOAD_ISSUE_KEYS = {
  malformed: "loadIssueMalformed",
  unsupportedVersion: "loadIssueUnsupportedVersion",
  invalid: "loadIssueInvalid",
  readFailed: "loadIssueReadFailed",
} as const satisfies Record<LoadIssueCode, TranslationKey>;

export type ErrorMessageKey = (typeof ERROR_KEYS)[SettingsErrorCode];
export type LoadIssueMessageKey = (typeof LOAD_ISSUE_KEYS)[LoadIssueCode];
export type PersistenceStatusKey = Extract<
  TranslationKey,
  | "saveDisabled"
  | "saveFailed"
  | "memoryOnly"
  | "saved"
  | "saving"
  | "defaultsInUse"
>;

export function errorMessageKey(code: SettingsErrorCode): ErrorMessageKey {
  return ERROR_KEYS[code];
}

export function loadIssueMessageKey(code: LoadIssueCode): LoadIssueMessageKey {
  return LOAD_ISSUE_KEYS[code];
}

/** Truthful, translated description of where settings currently stand. */
export function persistenceStatus(
  state: PersistenceState,
  adapterKind: SettingsAdapterKind,
): {
  key: PersistenceStatusKey;
  tone: StatusTone;
  detailKey: ErrorMessageKey | null;
} {
  if (state.kind === "disabled") {
    return {
      key: "saveDisabled",
      tone: "warning",
      detailKey: errorMessageKey(state.code),
    };
  }
  if (state.kind === "error") {
    return {
      key: "saveFailed",
      tone: "warning",
      detailKey: errorMessageKey(state.code),
    };
  }
  if (adapterKind === "browserMock") {
    return { key: "memoryOnly", tone: "neutral", detailKey: null };
  }
  switch (state.kind) {
    case "saved":
      return { key: "saved", tone: "ok", detailKey: null };
    case "saving":
      return { key: "saving", tone: "neutral", detailKey: null };
    case "defaults":
      return { key: "defaultsInUse", tone: "neutral", detailKey: null };
  }
}

export const TONE_DOT_CLASS: Record<StatusTone, string> = {
  ok: "dot green",
  neutral: "dot",
  warning: "dot warning",
};
