import { afterEach, describe, expect, it, vi } from "vitest";
import { createDiagnosticsCopy, webviewClipboard } from "./diagnosticsCopy";

/** A clipboard whose writes settle only when the test says so. */
function controlledClipboard() {
  const writes: {
    text: string;
    resolve: () => void;
    reject: (error: unknown) => void;
  }[] = [];
  const copy = createDiagnosticsCopy(
    () => (text) =>
      new Promise((resolve, reject) => writes.push({ text, resolve, reject })),
  );
  const settle = async (index: number, error?: unknown) => {
    if (error === undefined) writes[index].resolve();
    else writes[index].reject(error);
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  return { copy, writes, settle };
}

describe("copying the diagnostic text", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("copies nothing by itself", () => {
    const { copy, writes } = controlledClipboard();
    copy.show("A");
    copy.show("B");
    expect(writes).toEqual([]);
    expect(copy.getFeedback()).toBeNull();
  });

  it("succeeds only once the clipboard has confirmed it", async () => {
    const { copy, writes, settle } = controlledClipboard();
    const results: unknown[] = [];
    copy.subscribe(() => results.push(copy.getFeedback()?.result));
    copy.show("A");
    void copy.copy("A");
    expect(writes.map(({ text }) => text)).toEqual(["A"]);
    expect(copy.getFeedback()).toEqual({ text: "A", result: "pending" });
    await settle(0);
    expect(copy.getFeedback()).toEqual({ text: "A", result: "copied" });
    expect(results).toEqual(["pending", "copied"]);
    // The same text on the page again: still true.
    copy.show("A");
    expect(copy.getFeedback()?.result).toBe("copied");
  });

  it("reports a failure without its reason, and can be tried again", async () => {
    const { copy, settle } = controlledClipboard();
    void copy.copy("A");
    await settle(0, new Error("denied for /home/someone"));
    expect(copy.getFeedback()).toEqual({ text: "A", result: "failed" });
    void copy.copy("A");
    expect(copy.getFeedback()?.result).toBe("pending");
    await settle(1);
    expect(copy.getFeedback()?.result).toBe("copied");

    const throwing = createDiagnosticsCopy(() => () => {
      throw new Error("not focused");
    });
    await throwing.copy("A");
    expect(throwing.getFeedback()).toEqual({ text: "A", result: "failed" });
  });

  it("says so where there is no clipboard", async () => {
    const copy = createDiagnosticsCopy(() => null);
    await copy.copy("A");
    expect(copy.getFeedback()).toEqual({ text: "A", result: "unavailable" });
  });

  it.each(["copied", "failed"])(
    "ends the feedback %s for good when the text changes",
    async (result) => {
      const { copy, settle } = controlledClipboard();
      void copy.copy("A");
      await settle(0, result === "failed" ? new Error("denied") : undefined);
      expect(copy.getFeedback()?.result).toBe(result);
      copy.show("B");
      expect(copy.getFeedback()).toBeNull();
      copy.show("A");
      expect(copy.getFeedback()).toBeNull();
    },
  );

  it.each([undefined, new Error("denied")])(
    "ignores a completion that comes after the text has changed (%s)",
    async (error) => {
      const { copy, settle } = controlledClipboard();
      copy.show("A");
      void copy.copy("A");
      copy.show("B");
      expect(copy.getFeedback()).toBeNull();
      await settle(0, error);
      expect(copy.getFeedback()).toBeNull();
      // Nor does it count for the same text once more.
      copy.show("A");
      expect(copy.getFeedback()).toBeNull();
    },
  );

  it("reports only the latest attempt", async () => {
    const { copy, settle } = controlledClipboard();
    void copy.copy("A");
    copy.show("B");
    void copy.copy("B");
    await settle(0);
    expect(copy.getFeedback()).toEqual({ text: "B", result: "pending" });
    await settle(1, new Error("denied"));
    expect(copy.getFeedback()).toEqual({ text: "B", result: "failed" });
  });

  it("uses the clipboard of the webview, if there is one", async () => {
    for (const navigator of [{}, { clipboard: undefined }, { clipboard: {} }]) {
      vi.stubGlobal("navigator", navigator);
      expect(webviewClipboard()).toBeNull();
    }
    const written: string[] = [];
    const clipboard = {
      async writeText(this: unknown, text: string) {
        expect(this).toBe(clipboard);
        written.push(text);
      },
    };
    vi.stubGlobal("navigator", { clipboard });
    const copy = createDiagnosticsCopy();
    await copy.copy("A");
    expect(written).toEqual(["A"]);
    expect(copy.getFeedback()?.result).toBe("copied");
  });
});
