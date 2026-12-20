import { describe, expect, it } from "vitest";
import { en } from "../i18n/resources/en";
import { BACKEND_ERROR_CODES, LOAD_ISSUE_CODES } from "../settings/adapter";
import {
  errorMessageKey,
  loadIssueMessageKey,
  persistenceStatus,
} from "./status";

describe("persistence status", () => {
  it("describes the desktop states truthfully", () => {
    expect(persistenceStatus({ kind: "saved" }, "tauri")).toMatchObject({
      key: "saved",
      tone: "ok",
    });
    expect(persistenceStatus({ kind: "saving" }, "tauri")).toMatchObject({
      key: "saving",
    });
    expect(persistenceStatus({ kind: "defaults" }, "tauri")).toMatchObject({
      key: "defaultsInUse",
    });
    expect(
      persistenceStatus({ kind: "error", code: "writeFailed" }, "tauri"),
    ).toEqual({
      key: "saveFailed",
      tone: "warning",
      detailKey: "errorWriteFailed",
    });
    expect(
      persistenceStatus({ kind: "disabled", code: "ipcFailed" }, "tauri"),
    ).toMatchObject({
      key: "saveDisabled",
      tone: "warning",
    });
  });

  it("never reports the browser mock as saved", () => {
    expect(persistenceStatus({ kind: "saved" }, "browserMock").key).toBe(
      "memoryOnly",
    );
    expect(
      persistenceStatus(
        { kind: "error", code: "invalidSettings" },
        "browserMock",
      ).key,
    ).toBe("saveFailed");
  });

  it("has a translation for every machine-readable code", () => {
    for (const code of [
      ...BACKEND_ERROR_CODES,
      "ipcFailed",
      "invalidResponse",
    ] as const) {
      expect(en[errorMessageKey(code)]).toBeTruthy();
    }
    for (const code of LOAD_ISSUE_CODES) {
      expect(en[loadIssueMessageKey(code)]).toBeTruthy();
    }
  });
});
