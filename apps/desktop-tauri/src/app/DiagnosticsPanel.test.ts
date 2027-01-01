import { createElement, type ButtonHTMLAttributes } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createI18n } from "../i18n/i18n";
import { en } from "../i18n/resources/en";
import { ja } from "../i18n/resources/ja";
import {
  cameraSnapshot,
  clockedSession,
  clockedSessionWith,
  HELPER_CASES,
  helperRecord,
  idleSnapshot,
  ipcDown,
  POSE_RECOVERIES,
  poseRecovery,
  poseReport,
  upperBodySnapshot,
} from "../runtime/clockedSession.testkit";
import {
  MAX_HELPER_RECORDS,
  NATIVE_FRAME_STALE_MS,
  type HelperRecord,
} from "../runtime/nativeRuntime";
import {
  createNativeSession,
  type NativeSession,
} from "../runtime/nativeSession";
import { DEFAULT_SETTINGS } from "../settings/types";
import { DiagnosticsPanel } from "./DiagnosticsPanel";
import { diagnosticsText } from "./diagnosticsText";
import { StudioContext, type StudioContextValue } from "./studioContext";

// There is no DOM here: the buttons are kept, to be pressed by the test.
const { rendered } = vi.hoisted(() => ({
  rendered: [] as { disabled?: boolean; onClick?: unknown }[],
}));
vi.mock("../components/ui/button", () => ({
  Button: ({
    disabled,
    onClick,
    children,
  }: ButtonHTMLAttributes<HTMLButtonElement>) => {
    rendered.push({ disabled, onClick });
    return createElement("button", { disabled }, children);
  },
}));

const escaped = (text: string) =>
  renderToStaticMarkup(createElement("i", null, text)).slice(3, -4);
const unescaped = (html: string) =>
  html
    .replaceAll("&quot;", '"')
    .replaceAll("&#x27;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");

/** The page over a session, as it is at this moment. */
function show(
  native: NativeSession,
  patch: Partial<StudioContextValue> = {},
  language: "en" | "ja" = "en",
) {
  const context = {
    settings: DEFAULT_SETTINGS,
    persistence: { kind: "saved" },
    loadIssue: null,
    adapterKind: "tauri",
    native,
    nativeStatus: native.getStatus(),
    ...patch,
  } as Partial<StudioContextValue> as StudioContextValue;
  rendered.length = 0;
  const html = renderToStaticMarkup(
    createElement(
      I18nextProvider,
      { i18n: createI18n(language, false) },
      createElement(
        StudioContext.Provider,
        { value: context },
        createElement(DiagnosticsPanel),
      ),
    ),
  );
  const [refresh, copy] = rendered as {
    disabled: boolean;
    onClick: () => void;
  }[];
  const text = language === "en" ? en : ja;
  return {
    html,
    refresh,
    copy,
    /** The values of the summary by their label. */
    rows: Object.fromEntries(
      [...html.matchAll(/<dt>(.*?)<\/dt><dd>(.*?)<\/dd>/g)].map(
        ([, label, value]) => [
          unescaped(label),
          unescaped(value.replace(/<[^>]*>/g, "")),
        ],
      ),
    ),
    preview: unescaped(/<textarea[^>]*>([^<]*)</.exec(html)![1]),
    expected: diagnosticsText({
      version: __APP_VERSION__,
      adapterKind: context.adapterKind,
      status: context.nativeStatus,
      counters: native.getCounters(),
      persistence: context.persistence,
      loadIssue: context.loadIssue && context.loadIssue.code,
    }),
    shows: (...keys: (keyof typeof en)[]) =>
      keys.every((key) => html.includes(escaped(text[key]))),
  };
}

const OUTPUT = {
  phase: "listening",
  generation: 1,
  clients: 2,
  framesPublished: 7,
  acceptFailing: false,
} as const;

describe("Diagnostics settings", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("sums up a running session without sending anything", async () => {
    const env = await clockedSessionWith(cameraSnapshot({ obsOutput: OUTPUT }));
    const page = show(env.session);
    expect(page.rows).toMatchObject({
      Version: expect.stringMatching(/\d+\.\d+\.\d+/),
      "Native Core": "Can be started here (build is checked at the start)",
      "Camera sources": "Offered here, not tested",
      "Upper-body opt-in": "Enabled",
      "Reported state": "Current",
      "Session state": en.nativeRunning,
      "Source of the session": en.sourceNativeCamera,
      "Operation in progress": en.none,
      MotionFrames: "Receiving",
      "Accepted frames": "5",
      "Session error code": en.none,
      [en.obsState]: en.obsListening,
      [en.obsClients]: "2",
      [en.obsFramesPublished]: "7",
      "Settings error code": en.none,
    });
    expect(page.rows[en.requestedCapture]).toContain("640");
    // Nothing is copied or asked for by looking at the page.
    expect(env.sent("snapshot")).toBe(1);
  });

  it.each([
    ["en", en],
    ["ja", ja],
  ] as const)(
    "shows the Pose report of an upper-body session (%s)",
    async (language, texts) => {
      const env = await clockedSessionWith(
        upperBodySnapshot(1, 300, { poseDiagnostics: poseReport("failed") }),
      );
      const page = show(env.session, {}, language);
      expect(page.shows("poseDiagnostics", "poseNote")).toBe(true);
      expect(page.rows).toMatchObject({
        [texts.poseLane]: texts.poseLaneFailed,
        [texts.poseFailure]: texts.poseFailureResultTimeout,
        [texts.poseInference]: texts.poseNotMeasured,
        [texts.poseExchanges]: texts.poseExchangesValue
          .replace("{{dispatched}}", "7")
          .replace("{{completed}}", "8"),
        [texts.poseCaptureSubmit]: texts.poseTimingValue
          .replace("{{last}}", "0")
          .replace("{{mean}}", "0")
          .replace("{{max}}", "0"),
        [texts.poseObservationAge]: texts.poseTimingValue
          .replace("{{last}}", "—")
          .replace("{{mean}}", "150")
          .replace("{{max}}", "250"),
      });
      // Every value of the report is on the page, under a label of its own.
      const labels = Object.keys(page.rows).filter((label) =>
        Object.entries(texts).some(
          ([key, text]) => /^pose(?!Recovery)/.test(key) && text === label,
        ),
      );
      expect(labels).toHaveLength(20);
      expect(page.html).not.toContain("{{");
      expect(page.preview).toBe(page.expected);
      expect(page.preview).toContain("pose.failureReason: resultTimeout");
    },
  );

  it("does not claim a Pose state that was not reported", async () => {
    const env = await clockedSessionWith(upperBodySnapshot(1, 300));
    const waiting = show(env.session);
    expect(waiting.rows[en.poseReport]).toBe(en.poseReportNone);
    expect(waiting.rows).not.toHaveProperty([en.poseLane]);

    await env.poll(
      upperBodySnapshot(2, 300, { poseDiagnostics: poseReport("running") }),
    );
    expect(show(env.session).rows).toMatchObject({
      [en.poseReport]: "Received; 412 ms old",
      [en.poseLane]: en.poseLaneAvailable,
      [en.poseFailure]: en.none,
      [en.poseResults]: "40 observed, 5 partial, 3 without a body",
    });
    env.advance(NATIVE_FRAME_STALE_MS + 1);
    expect(show(env.session).rows[en.poseLane]).toBe(
      `Last reported: ${en.poseLaneAvailable}`,
    );

    // The Face-only route has no such section.
    const face = await clockedSessionWith(cameraSnapshot());
    expect(show(face.session).shows("poseDiagnostics")).toBe(false);
  });

  it.each([
    ["en", en],
    ["ja", ja],
  ] as const)(
    "shows how far a Pose recovery is (%s)",
    async (language, texts) => {
      const env = await clockedSessionWith(upperBodySnapshot(1, 300));
      const shown = async (name: Parameters<typeof poseRecovery>[0]) => {
        await env.poll(
          upperBodySnapshot(1, 300, { poseRecovery: poseRecovery(name) }),
        );
        const page = show(env.session, {}, language);
        expect(page.shows("poseRecovery", "poseRecoveryNote")).toBe(true);
        expect(page.html).not.toMatch(/{{|undefined|null|NaN/);
        expect(page.preview).toBe(page.expected);
        return page.rows;
      };
      const reason = (
        role: string,
        failure: string = texts.poseFailureResultTimeout,
      ) => role.replace("{{reason}}", failure);

      expect(await shown("recovered")).toMatchObject({
        [texts.poseRecoveryState]: texts.poseRecoveryRecovered,
        [texts.poseRecoveryAttempts]: texts.poseRecoveryAttemptsValue
          .replace("{{attempt}}", "2")
          .replace("{{limit}}", "3"),
        [texts.poseRecoveryFailure]: reason(texts.poseRecoveryTrigger),
        [texts.poseRecoveryTimeouts]: "6",
        [texts.poseRecoveryReplacements]: texts.poseRecoveryReplacementsValue
          .replace("{{launched}}", "5")
          .replace("{{recovered}}", "4"),
        [texts.poseRecoveryResets]: "1",
      });
      for (const [name, state, failure] of [
        ["initial", texts.poseRecoveryIdle, texts.none],
        ["backoff", texts.poseRecoveryBackoff, null],
        ["starting", texts.poseRecoveryStarting, null],
        ["reset", texts.poseRecoveryIdle, null],
        [
          "exhausted",
          texts.poseRecoveryExhausted,
          reason(texts.poseRecoveryAfterLastAttempt),
        ],
        [
          "unrecoverable, later failure",
          texts.poseRecoveryUnrecoverable,
          reason(texts.poseRecoveryLaterFailure, texts.poseFailureReadyTimeout),
        ],
        [
          "unrecoverable, result timeout",
          texts.poseRecoveryUnrecoverable,
          reason(texts.poseRecoveryRoleNotReported),
        ],
      ] as const) {
        expect(await shown(name), name).toMatchObject({
          [texts.poseRecoveryState]: state,
          [texts.poseRecoveryFailure]:
            failure ?? reason(texts.poseRecoveryTrigger),
        });
      }
      // Each state and each role of the failure reads differently.
      const pages: Record<string, string>[] = [];
      for (const recovery of POSE_RECOVERIES) {
        await env.poll(upperBodySnapshot(1, 300, { poseRecovery: recovery }));
        pages.push(show(env.session, {}, language).rows);
      }
      const distinct = (label: string) =>
        new Set(pages.map((rows) => rows[label])).size;
      expect(distinct(texts.poseRecoveryState)).toBe(6);
      expect(distinct(texts.poseRecoveryFailure)).toBe(5);
    },
  );

  it("claims no Pose recovery that was not reported", async () => {
    // A Pose half that runs again, or has failed, is no evidence of one.
    for (const name of ["running", "failed"] as const) {
      const env = await clockedSessionWith(
        upperBodySnapshot(1, 300, { poseDiagnostics: poseReport(name) }),
      );
      const { rows } = show(env.session);
      expect(rows[en.poseRecoveryReport]).toBe(en.poseRecoveryReportNone);
      expect(rows).not.toHaveProperty([en.poseRecoveryState]);
      expect(rows).not.toHaveProperty([en.poseRecoveryAttempts]);
    }

    // It is shown as it arrives, also without a Pose report.
    const env = await clockedSessionWith(
      upperBodySnapshot(1, 300, { poseRecovery: poseRecovery("starting") }),
    );
    expect(show(env.session).rows).toMatchObject({
      [en.poseReport]: en.poseReportNone,
      [en.poseRecoveryState]: en.poseRecoveryStarting,
    });
    env.advance(NATIVE_FRAME_STALE_MS + 1);
    expect(show(env.session).rows[en.poseRecoveryState]).toBe(
      `Last reported: ${en.poseRecoveryStarting}`,
    );

    // The Face-only route has no such section.
    const face = await clockedSessionWith(cameraSnapshot());
    expect(show(face.session).shows("poseRecovery")).toBe(false);
  });

  it.each([
    ["en", en],
    ["ja", ja],
  ] as const)(
    "shows the helper records of a session (%s)",
    async (language, texts) => {
      const records = [
        helperRecord("session failed (category=result-timeout)"),
        helperRecord(
          "failure timing (generation=2, exchanges=0, ageMs=0, writeMs=0, maxGapMs=0, overshootMs=0, lastWaitMs=na, maxWaitMs=na, slowWaits=0, lastInferenceMs=na, maxInferenceMs=na)",
        ),
        helperRecord(
          "recovery gen1-cleanup (disposition=deferred-registry-transfer)",
        ),
        helperRecord("recovery succeeded"),
        helperRecord("recovery failed (category=none)"),
      ];
      const env = await clockedSessionWith(
        cameraSnapshot({
          helperSessionDiagnostics: { helper: "face", records },
        }),
      );
      const page = show(env.session, {}, language);
      expect(page.shows("helperDiagnostics", "helperNote")).toBe(true);
      const label = (number: number) =>
        texts.helperRecord.replace("{{number}}", String(number));
      expect(page.rows).toMatchObject({
        [texts.helperReport]: texts.helperReportCount.replace(
          "{{records}}",
          "5",
        ),
        [texts.helperAttribution]: texts.helperAttributionFace,
        [label(1)]: texts.helperSessionFailed.replace(
          "{{reason}}",
          texts.poseFailureResultTimeout,
        ),
        // A measured zero, and a value that was not available.
        [label(2)]: texts.helperFailureTiming
          .replace("{{generation}}", "2")
          .replace(
            /{{(exchanges|ageMs|writeMs|maxGapMs|overshootMs|slowWaits)}}/g,
            "0",
          )
          .replace(
            /{{(lastWait|maxWait|lastInference|maxInference)}}/g,
            texts.helperNotAvailable,
          ),
        [label(3)]: texts.helperRecoveryCleanup.replace(
          "{{result}}",
          texts.helperCleanupDeferred,
        ),
        [label(4)]: texts.helperRecoverySucceeded,
        [label(5)]: texts.helperRecoveryFailed.replace(
          "{{reason}}",
          texts.helperFailureNone,
        ),
      });
      expect(page.html).not.toContain("{{");
      expect(page.preview).toBe(page.expected);
      expect(page.preview).toContain(
        "helperSession.record1: sessionFailed, category resultTimeout\n",
      );
    },
  );

  it.each([
    ["en", en],
    ["ja", ja],
  ] as const)(
    "has a text of its own for each helper record (%s)",
    async (language, texts) => {
      const env = await clockedSessionWith(cameraSnapshot());
      const shown = new Set<string>();
      const cases = HELPER_CASES.map(({ record }) => record);
      const show20 = async (records: readonly HelperRecord[]) => {
        await env.poll(
          upperBodySnapshot(1, 300, {
            sessionId: 2,
            helperSessionDiagnostics: { helper: "unknown", records },
          }),
        );
        const { rows, html } = show(env.session, {}, language);
        expect(html).not.toMatch(/{{|undefined|null|NaN/);
        expect(rows[texts.helperAttribution]).toBe(
          texts.helperAttributionUnknown,
        );
        records.forEach((_, index) =>
          shown.add(
            rows[texts.helperRecord.replace("{{number}}", String(index + 1))],
          ),
        );
      };
      await show20(cases.slice(0, MAX_HELPER_RECORDS));
      await show20(cases.slice(MAX_HELPER_RECORDS));
      expect(shown.size).toBe(cases.length);
    },
  );

  it("claims no helper record that was not received", async () => {
    const env = await clockedSessionWith(cameraSnapshot());
    expect(show(env.session).rows[en.helperReport]).toBe(en.helperReportNone);
    expect(show(env.session).rows).not.toHaveProperty([en.helperAttribution]);

    await env.poll(
      cameraSnapshot({
        helperSessionDiagnostics: {
          helper: "face",
          records: [helperRecord("session failed (category=child-exit)")],
        },
      }),
    );
    env.advance(NATIVE_FRAME_STALE_MS + 1);
    expect(show(env.session).rows["Helper record 1"]).toBe(
      `Last reported: Helper session failed: ${en.poseFailureChildExit}`,
    );

    // The dummy source has no helper, and so no such section.
    const dummy = await clockedSessionWith(
      cameraSnapshot({ route: "dummy", requestedCapture: null }),
    );
    expect(show(dummy.session).shows("helperDiagnostics")).toBe(false);
  });

  it.each(["en", "ja"] as const)(
    "shows exactly the text that is copied (%s)",
    async (language) => {
      const written: string[] = [];
      vi.stubGlobal("navigator", {
        clipboard: { writeText: async (text: string) => written.push(text) },
      });
      const env = await clockedSessionWith(
        cameraSnapshot({ obsOutput: OUTPUT }),
      );
      const patch = {
        persistence: { kind: "error", code: "writeFailed" },
        loadIssue: {
          code: "malformed",
          preservedAs: "settings.invalid-1.json",
          detail: "/home/someone/settings.json",
        },
      } as const;
      const page = show(env.session, patch, language);
      expect(page.preview).toBe(page.expected);
      expect(page.html).toMatch(/<textarea[^>]*readOnly=""/);
      expect(page.html).not.toMatch(/settings\.invalid|someone/);
      expect(written).toEqual([]);
      page.copy.onClick();
      expect(written).toEqual([page.preview]);
      expect(page.shows("diagPreview", "diagPreviewDesc", "copyDiagnostics"))
        // Unchanged by the language of the page.
        .toBe(true);
      expect(page.preview).toMatch(/^LVK Studio diagnostics\napp\.version: /);
    },
  );

  it("shows the last report as such once an answer is overdue", async () => {
    const env = await clockedSessionWith(cameraSnapshot({ obsOutput: OUTPUT }));
    env.advance(NATIVE_FRAME_STALE_MS + 1);
    const { rows, preview, expected } = show(env.session);
    expect(preview).toBe(expected);
    expect(rows).toMatchObject({
      "Reported state": en.diagReportOutdated,
      "Session state": `Last reported: ${en.nativeRunning}`,
      MotionFrames: "No current frames",
      "Accepted frames": "Last reported: 5",
      [en.obsState]: `Last reported: ${en.obsListening}`,
      [en.obsClients]: "Last reported: 2",
    });
  });

  it.each([
    ["en", en],
    ["ja", ja],
  ] as const)(
    "does not say that an unconfirmed session has ended (%s)",
    async (language, texts) => {
      const written: string[] = [];
      vi.stubGlobal("navigator", {
        clipboard: { writeText: async (text: string) => written.push(text) },
      });
      const unresolved = {
        phase: "error",
        error: "terminationUnconfirmed",
        frame: null,
        frameAgeMs: null,
      } as const;
      const env = await clockedSessionWith(
        cameraSnapshot({ ...unresolved, cleanupPending: true }),
      );
      const page = show(env.session, {}, language);
      expect(page.rows[texts.nativeFrames]).toBe(texts.nativeNotReceiving);
      expect(page.rows[texts.diagCleanup]).toBe(texts.diagYes);
      expect(page.shows("nativeFramesNone")).toBe(false);
      page.copy.onClick();
      expect(written).toEqual([page.preview]);
      expect(page.preview).toContain("runtime.cleanupUnconfirmed: yes");
      expect(page.preview).not.toContain("frames.reception: notRunning");

      await env.poll(cameraSnapshot(unresolved));
      expect(show(env.session, {}, language).shows("nativeFramesNone")).toBe(
        true,
      );
    },
  );

  it("shows no summary of a state that was never reported", () => {
    const env = clockedSession();
    const { rows } = show(env.session);
    for (const label of [
      "Reported state",
      "Session state",
      "Camera sources",
      "Upper-body opt-in",
      "Accepted frames",
      en.obsState,
    ]) {
      expect(rows[label], label).toBe(en.diagReportUnknown);
    }
    expect(rows["Operation in progress"]).toBe(en.diagOperationUnsettled);
  });

  it("refreshes only when it is told to, and only while it may", async () => {
    const env = await clockedSessionWith(idleSnapshot());
    const page = show(env.session);
    expect(page.refresh.disabled).toBe(false);
    expect(env.sent("snapshot")).toBe(1);
    page.refresh.onClick();
    page.refresh.onClick();
    expect(env.open("snapshot")).toHaveLength(1);
    await env.answer("snapshot", idleSnapshot());

    void env.session.start("dummy");
    const starting = show(env.session);
    expect(starting.refresh.disabled).toBe(true);
    expect(starting.shows("refreshBusy")).toBe(true);
    // An outdated page asks nothing either.
    page.refresh.onClick();
    expect(env.open("snapshot")).toHaveLength(0);
    await env.answer("start", ipcDown());
    // Whether it runs is not known: then asking is what helps.
    expect(show(env.session).refresh.disabled).toBe(false);
  });

  it("claims neither a backend nor a refresh in the browser", () => {
    const session = createNativeSession(null);
    const page = show(session, { adapterKind: "browserMock" });
    expect(page.refresh.disabled).toBe(true);
    expect(page.shows("sourceDesktopOnly", "storageBrowser")).toBe(true);
    expect(page.rows).not.toHaveProperty("Session state");
    expect(page.rows).not.toHaveProperty([en.obsState]);
    expect(page.preview).toBe(page.expected);
    expect(page.preview).toContain("app.environment: browserPreview");
  });
});
