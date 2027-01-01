import { ClipboardCopy, Info, RefreshCw } from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { Button } from "../components/ui/button";
import {
  POSE_TIMINGS,
  isCameraRoute,
  poseRecoveryFailureRole,
  type HelperRecord,
  type HelperSessionDiagnostics,
  type NativeRoute,
  type PoseDiagnostics,
  type PoseRecovery,
} from "../runtime/nativeRuntime";
import {
  canRefreshNative,
  hasNativeReport,
  nativeReportBasis,
  type NativeRefreshOutcome,
  type NativeSession,
  type NativeSessionStatus,
} from "../runtime/nativeSession";
import { obsOutputState } from "../runtime/obsOutput";
import { routeSource } from "../runtime/runtimeSource";
import { Field, Panel } from "./controls";
import { createDiagnosticsCopy } from "./diagnosticsCopy";
import { diagnosticsText } from "./diagnosticsText";
import { NativeIssues } from "./panels";
import {
  containmentKey,
  copyResultKey,
  faceTrackingKey,
  helperAttributionKey,
  helperCleanupKey,
  helperFailureKey,
  nativeFramesKey,
  nativePhaseKey,
  obsOutputKey,
  persistenceStatus,
  poseFailureKey,
  poseLaneKey,
  poseRecoveryFailureRoleKey,
  poseRecoveryStateKey,
  poseTimingKey,
  refreshOutcomeKey,
  reportBasisKey,
  sourceLabelKey,
  upperBodyKey,
} from "./status";
import { useStudio } from "./studioContext";

/**
 * The counts, the Pose report and what the avatar read as of the latest change
 * or refresh of the status. They change with every poll, and a text that did
 * so could be neither selected nor compared with what was copied.
 */
function useCountersOfStatus(
  native: NativeSession,
  status: NativeSessionStatus,
) {
  const counts = useCallback(
    () => ({
      counters: native.getCounters(),
      upperBodyReads: native.upperBodyReads(),
    }),
    [native],
  );
  const [taken, setTaken] = useState(() => ({ status, ...counts() }));
  if (taken.status !== status) {
    setTaken({ status, ...counts() });
  }
  const retake = useCallback(
    () => setTaken({ status: native.getStatus(), ...counts() }),
    [native, counts],
  );
  return [taken, retake] as const;
}

function RefreshStatus({ onSettled }: { onSettled: () => void }) {
  const { t, i18n } = useTranslation();
  const { native, nativeStatus } = useStudio();
  const [pending, setPending] = useState(false);
  const [latest, setLatest] = useState<{
    readonly outcome: NativeRefreshOutcome;
    readonly at: Date;
  } | null>(null);

  const refresh = async () => {
    setPending(true);
    setLatest(null);
    // Decided by the session as it is now, not as it was rendered.
    const outcome = await native.refresh();
    onSettled();
    setLatest({ outcome, at: new Date() });
    setPending(false);
  };

  const offered = canRefreshNative(nativeStatus);
  return (
    <>
      <Field label={t("refreshStatus")} desc={t("refreshStatusDesc")}>
        <Button
          variant="outline"
          size="sm"
          disabled={pending || !offered}
          onClick={() => void refresh()}
        >
          <RefreshCw size={14} />
          {t("refreshStatus")}
        </Button>
      </Field>
      <p className="muted small" role="status">
        {pending
          ? t("refreshPending")
          : latest
            ? t(refreshOutcomeKey(latest.outcome), {
                time: latest.at.toLocaleTimeString(i18n.language),
              })
            : !offered &&
              t(nativeStatus.available ? "refreshBusy" : "sourceDesktopOnly")}
      </p>
    </>
  );
}

type Row = readonly [label: string, value: ReactNode];

function Rows({ title, rows }: { title: string; rows: readonly Row[] }) {
  return (
    <>
      <h3>{title}</h3>
      <dl className="data-list">
        {rows.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </>
  );
}

const Code = ({ children }: { children: string }) => (
  <span className="mono">{children}</span>
);

/** The helper records of a camera session, or that there are none. */
function HelperRows({
  session,
  reported,
}: {
  session: HelperSessionDiagnostics | null;
  reported: (value: string) => string;
}) {
  const { t } = useTranslation();
  const ms = (value: number | null) =>
    value === null ? t("helperNotAvailable") : `${value} ms`;
  const describe = (record: HelperRecord): string => {
    switch (record.event) {
      case "sessionFailed":
        return t("helperSessionFailed", {
          reason: t(helperFailureKey(record.category)),
        });
      case "recoveryCleanup":
        return t("helperRecoveryCleanup", {
          result: t(helperCleanupKey(record.disposition)),
        });
      case "recoverySucceeded":
        return t("helperRecoverySucceeded");
      case "recoveryFailed":
        return t("helperRecoveryFailed", {
          reason: t(helperFailureKey(record.category)),
        });
      case "failureTiming":
        return t("helperFailureTiming", {
          ...record,
          lastWait: ms(record.lastWaitMs),
          maxWait: ms(record.maxWaitMs),
          lastInference: ms(record.lastInferenceMs),
          maxInference: ms(record.maxInferenceMs),
        });
    }
  };
  const rows: (readonly [label: string, value: string])[] =
    session === null || session.records.length === 0
      ? [[t("helperReport"), t("helperReportNone")]]
      : [
          [
            t("helperReport"),
            t("helperReportCount", { records: session.records.length }),
          ],
          [t("helperAttribution"), t(helperAttributionKey(session.helper))],
          ...session.records.map(
            (record, index) =>
              [
                t("helperRecord", { number: index + 1 }),
                describe(record),
              ] as const,
          ),
        ];
  return (
    <div className="helper-records">
      <Rows
        title={t("helperDiagnostics")}
        rows={rows.map(([label, value]) => [label, reported(value)])}
      />
      <p className="muted small">{t("helperNote")}</p>
    </div>
  );
}

/** The Pose report of an upper-body session, or that there is none. */
function PoseRows({
  pose,
  reported,
}: {
  pose: PoseDiagnostics | null;
  reported: (value: string) => string;
}) {
  const { t } = useTranslation();
  const rows: (readonly [label: string, value: string])[] = [];
  if (pose === null) {
    rows.push([t("poseReport"), t("poseReportNone")]);
  } else {
    const { counts, timings } = pose;
    rows.push(
      [t("poseReport"), t("poseReportAge", { ms: pose.ageMs })],
      [t("poseLane"), t(poseLaneKey(pose.lane))],
      [
        t("poseFailure"),
        pose.failureReason === null
          ? t("none")
          : t(poseFailureKey(pose.failureReason)),
      ],
      [t("poseResults"), t("poseResultsValue", { ...counts })],
      [t("poseExpired"), t("poseExpiredValue", { ...counts })],
      [t("poseTimeliness"), t("poseTimelinessValue", { ...counts })],
      [t("poseExchanges"), t("poseExchangesValue", { ...counts })],
      [t("poseOffers"), t("poseOffersValue", { ...counts })],
      [t("poseSkipped"), t("poseSkippedValue", { ...counts })],
      [t("poseContention"), String(counts.snapshotContention)],
      [t("poseOutputFrames"), String(counts.frames)],
    );
    for (const name of POSE_TIMINGS) {
      const timing = timings[name];
      rows.push([
        t(poseTimingKey(name)),
        timing === null
          ? t("poseNotMeasured")
          : t("poseTimingValue", {
              last: timing.lastMs ?? "—",
              mean: timing.meanMs,
              max: timing.maxMs,
            }),
      ]);
    }
  }
  return (
    <>
      <Rows
        title={t("poseDiagnostics")}
        rows={rows.map(([label, value]) => [label, reported(value)])}
      />
      <p className="muted small">{t("poseNote")}</p>
    </>
  );
}

/** The Pose recovery of an upper-body session, or that none was reported. */
function PoseRecoveryRows({
  recovery,
  reported,
}: {
  recovery: PoseRecovery | null;
  reported: (value: string) => string;
}) {
  const { t } = useTranslation();
  const rows: (readonly [label: string, value: string])[] = [];
  if (recovery === null) {
    rows.push([t("poseRecoveryReport"), t("poseRecoveryReportNone")]);
  } else {
    const { failure } = recovery;
    const role = poseRecoveryFailureRole(recovery);
    rows.push(
      [t("poseRecoveryState"), t(poseRecoveryStateKey(recovery.state))],
      [
        t("poseRecoveryAttempts"),
        t("poseRecoveryAttemptsValue", { ...recovery }),
      ],
      [
        t("poseRecoveryFailure"),
        failure === null || role === null
          ? t("none")
          : t(poseRecoveryFailureRoleKey(role), {
              reason: t(poseFailureKey(failure)),
            }),
      ],
      [t("poseRecoveryTimeouts"), String(recovery.timeouts)],
      [
        t("poseRecoveryReplacements"),
        t("poseRecoveryReplacementsValue", { ...recovery }),
      ],
      [t("poseRecoveryResets"), String(recovery.resets)],
    );
  }
  return (
    <>
      <Rows
        title={t("poseRecovery")}
        rows={rows.map(([label, value]) => [label, reported(value)])}
      />
      <p className="muted small">{t("poseRecoveryNote")}</p>
    </>
  );
}

/** The diagnostic text as it is copied, and the button that copies it. */
function DiagnosticsPreview({ text }: { text: string }) {
  const { t } = useTranslation();
  const [copy] = useState(() => createDiagnosticsCopy());
  const feedback = useSyncExternalStore(
    copy.subscribe,
    copy.getFeedback,
    copy.getFeedback,
  );
  useEffect(() => copy.show(text), [copy, text]);
  const descriptionId = useId();
  return (
    <Panel title={t("diagPreview")}>
      <p className="muted small" id={descriptionId}>
        {t("diagPreviewDesc")}
      </p>
      <textarea
        className="diagnostics-text"
        aria-label={t("diagPreview")}
        aria-describedby={descriptionId}
        readOnly
        spellCheck={false}
        rows={text.split("\n").length}
        value={text}
      />
      <Button variant="outline" onClick={() => void copy.copy(text)}>
        <ClipboardCopy size={15} />
        {t("copyDiagnostics")}
      </Button>
      <p className="muted small" role="status">
        {feedback?.text === text && t(copyResultKey(feedback.result))}
      </p>
    </Panel>
  );
}

/**
 * What LVK Studio knows about itself, from the state it already has: opening
 * this page asks, starts and collects nothing. The summary is translated; the
 * text below it says the same in fixed words.
 */
export function DiagnosticsPanel() {
  const { t } = useTranslation();
  const { native, nativeStatus, persistence, adapterKind, loadIssue } =
    useStudio();
  const [{ counters, upperBodyReads }, retakeCounters] = useCountersOfStatus(
    native,
    nativeStatus,
  );
  const status = nativeStatus;
  const basis = nativeReportBasis(status);
  const known = hasNativeReport(status);
  const unknown = t("diagReportUnknown");

  /** What the backend reported, never as current if it may not be. */
  const reported = (value: string) =>
    !known
      ? unknown
      : basis === "current"
        ? value
        : t("diagLastReported", { value });
  const yesNo = (value: boolean) => t(value ? "diagYes" : "diagNo");
  const routeName = (route: NativeRoute | null) =>
    route === null ? t("none") : t(sourceLabelKey(routeSource(route)));
  const sessionCount = (value: number) =>
    reported(status.sessionId === null ? t("none") : String(value));
  const obsCount = (value: number) =>
    reported(status.obsPhase === "listening" ? String(value) : t("none"));

  const operation =
    status.busy === "start"
      ? "diagOperationStart"
      : status.busy === "stop"
        ? "diagOperationStop"
        : status.operationPending
          ? "diagOperationBackend"
          : status.uncertain
            ? "diagOperationUnsettled"
            : "none";
  const capture = status.requestedCapture;
  const saved = persistenceStatus(persistence, adapterKind);
  const settingsError =
    persistence.kind === "error" || persistence.kind === "disabled"
      ? persistence.code
      : null;

  const nativeRows: Row[] = [
    [t("diagAvailability"), t("diagAvailable")],
    [
      t("diagCameraSources"),
      status.cameraSupported === null
        ? unknown
        : t(status.cameraSupported ? "diagOffered" : "diagNotOffered"),
    ],
    [
      t("diagUpperBodyOptIn"),
      status.upperBodyEnabled === null
        ? unknown
        : t(status.upperBodyEnabled ? "diagEnabled" : "diagDisabled"),
    ],
    [t("diagReport"), t(reportBasisKey(known ? basis : "unknown"))],
    [t("diagPhase"), reported(t(nativePhaseKey(status.phase)))],
    [t("diagRoute"), reported(routeName(status.route))],
    ...(status.requestedRoute === null
      ? []
      : [[t("diagRequestedRoute"), routeName(status.requestedRoute)] as const]),
    [t("diagOperation"), t(operation)],
    [
      t("nativeContainment"),
      reported(
        status.containment ? t(containmentKey(status.containment)) : t("none"),
      ),
    ],
    [t("diagError"), <Code>{reported(status.error ?? t("none"))}</Code>],
    [
      t("nativeExitCode"),
      <Code>
        {reported(
          status.exitCode === null ? t("none") : String(status.exitCode),
        )}
      </Code>,
    ],
    [t("diagIpcError"), <Code>{status.ipcError ?? t("none")}</Code>],
    [t("diagCleanup"), reported(yesNo(status.cleanupPending))],
    [t("diagClosing"), reported(yesNo(status.shuttingDown))],
  ];
  const trackingRows: Row[] = [
    [t("nativeFrames"), t(nativeFramesKey(status))],
    [
      t("faceTracking"),
      // The dummy camera has no face to track.
      status.receiving && !isCameraRoute(status.route)
        ? t("sourceNativeDummy")
        : t(faceTrackingKey(status)),
    ],
    [
      t("upperBodyTracking"),
      status.upperBody === null && basis === "unknown"
        ? unknown
        : status.route === null
          ? t("none")
          : t(upperBodyKey(routeSource(status.route), status)),
    ],
    [t("nativeAccepted"), sessionCount(counters.framesAccepted)],
    [t("nativeRejected"), sessionCount(counters.framesRejected)],
    [
      t("requestedCapture"),
      reported(
        capture ? t("requestedCaptureValue", { ...capture }) : t("none"),
      ),
    ],
  ];
  const obsState = obsOutputState(status);
  const obsRows: Row[] = [
    [
      t("obsState"),
      obsState === "confirming"
        ? reported(t(obsOutputKey(status.obsPhase)))
        : t(obsOutputKey(obsState)),
    ],
    [t("obsClients"), obsCount(status.obsClients)],
    [t("obsFramesPublished"), obsCount(counters.obsFramesPublished)],
  ];

  return (
    <>
      <Panel title={t("diagnostics")}>
        <p className="notice">
          <Info size={16} />
          {t("diagnosticDesc")}
        </p>
        <RefreshStatus onSettled={retakeCounters} />
        {status.available && <NativeIssues status={status} />}
        <Rows
          title={t("about")}
          rows={[
            [t("version"), t("versionTag", { version: __APP_VERSION__ })],
            [
              t("runtime"),
              t(adapterKind === "tauri" ? "runtimeTauri" : "runtimeBrowser"),
            ],
            ...(status.available
              ? []
              : [[t("diagAvailability"), t("sourceDesktopOnly")] as const]),
          ]}
        />
        {status.available && (
          <>
            <Rows title="Native Core" rows={nativeRows} />
            <Rows title={t("tracking")} rows={trackingRows} />
            {isCameraRoute(status.route) && (
              <HelperRows session={status.helperSession} reported={reported} />
            )}
            {status.route === "cameraUpperBody" && (
              <>
                <PoseRows pose={counters.pose} reported={reported} />
                <PoseRecoveryRows
                  recovery={status.poseRecovery}
                  reported={reported}
                />
              </>
            )}
            <Rows title={t("obs")} rows={obsRows} />
            <p className="muted small">{t("diagCountsNote")}</p>
          </>
        )}
        <Rows
          title={t("local")}
          rows={[
            [
              t("settingsStorage"),
              t(adapterKind === "tauri" ? "storageTauri" : "storageBrowser"),
            ],
            [t("local"), t(saved.key)],
            [t("diagSettingsError"), <Code>{settingsError ?? t("none")}</Code>],
            [
              t("diagLoadIssue"),
              <Code>{loadIssue ? loadIssue.code : t("none")}</Code>,
            ],
          ]}
        />
        {saved.detailKey && <p className="muted small">{t(saved.detailKey)}</p>}
      </Panel>
      <DiagnosticsPreview
        text={diagnosticsText({
          version: __APP_VERSION__,
          adapterKind,
          status,
          counters,
          upperBodyReads,
          persistence,
          loadIssue: loadIssue && loadIssue.code,
        })}
      />
    </>
  );
}
