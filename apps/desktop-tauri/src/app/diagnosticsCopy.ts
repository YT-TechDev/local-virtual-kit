/**
 * Copying the diagnostic text, only when the user asks for it, with the
 * clipboard that the webview offers to any page. There is no other way to the
 * clipboard: without this one the text stays on the page, to be selected.
 */

/** `copied` only once the clipboard has confirmed it. */
export type CopyResult = "pending" | "copied" | "failed" | "unavailable";

/** What came of copying exactly `text`; it says nothing about another one. */
export interface CopyFeedback {
  readonly text: string;
  readonly result: CopyResult;
}

export type WriteText = (text: string) => Promise<void>;

/** The clipboard of the webview; null where it has none. */
export function webviewClipboard(): WriteText | null {
  // Missing outside secure contexts, whatever the types say.
  const clipboard = navigator.clipboard as Clipboard | undefined;
  return typeof clipboard?.writeText === "function"
    ? (text) => clipboard.writeText(text)
    : null;
}

export interface DiagnosticsCopy {
  getFeedback(): CopyFeedback | null;
  subscribe(listener: () => void): () => void;
  /** Says which text is on the page. Feedback about another one is over. */
  show(text: string): void;
  /** Copies `text`; to be called directly from the user's action. */
  copy(text: string): Promise<void>;
}

export function createDiagnosticsCopy(
  clipboard: () => WriteText | null = webviewClipboard,
): DiagnosticsCopy {
  let feedback: CopyFeedback | null = null;
  const listeners = new Set<() => void>();
  const setFeedback = (next: CopyFeedback | null) => {
    if (next === feedback) return;
    feedback = next;
    listeners.forEach((listener) => listener());
  };
  return {
    getFeedback: () => feedback,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    show(text) {
      if (feedback && feedback.text !== text) setFeedback(null);
    },
    async copy(text) {
      const write = clipboard();
      if (!write) {
        setFeedback({ text, result: "unavailable" });
        return;
      }
      const attempt: CopyFeedback = { text, result: "pending" };
      setFeedback(attempt);
      let result: CopyResult = "copied";
      try {
        await write(text);
      } catch {
        // The reason may name anything; the result is enough.
        result = "failed";
      }
      // Too late if the text has changed or was copied again meanwhile.
      if (feedback === attempt) setFeedback({ text, result });
    },
  };
}
