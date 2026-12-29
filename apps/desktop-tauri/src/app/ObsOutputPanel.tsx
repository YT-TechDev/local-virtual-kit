import { Info, Monitor } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import {
  createOpenPreview,
  createPreviewOpening,
} from "../runtime/localPreview";
import { isNativeEngaged } from "../runtime/nativeSession";
import {
  canChangeObsOutput,
  obsOutputState,
  WEB_PREVIEW_COMMAND,
} from "../runtime/obsOutput";
import { useNativeCounters } from "../runtime/useNativeSession";
import { Field, Panel, Toggle } from "./controls";
import { createDiagnosticsCopy } from "./diagnosticsCopy";
import { CopyText, MotionEndpoint, PreviewPage } from "./localDestinations";
import { NativeIssues } from "./panels";
import { obsOutputKey, obsOutputTone, TONE_DOT_CLASS } from "./status";
import { useStudio } from "./studioContext";

/** Why the choice for the next session cannot change now, if it cannot. */
function useLockReason() {
  const { source, nativeStatus } = useStudio();
  if (!nativeStatus.available) return "sourceDesktopOnly" as const;
  if (isNativeEngaged(nativeStatus)) return "obsLocked" as const;
  if (source === "simulation") return "obsNeedsNative" as const;
  return null;
}

/** How to use the output from OBS. The buttons act only when pressed. */
function ObsSetupPanel() {
  const { t } = useTranslation();
  const { adapterKind } = useStudio();
  // One for all addresses: the clipboard holds only the latest text.
  const [copy] = useState(() => createDiagnosticsCopy());
  // Only the desktop app can ask the system; a plain browser gets no fallback.
  const [openings] = useState(() => {
    if (adapterKind !== "tauri") return null;
    const openPreview = createOpenPreview();
    return {
      setup: createPreviewOpening("setup", openPreview),
      obs: createPreviewOpening("obs", openPreview),
    };
  });
  return (
    <Panel title={t("obsSetup")}>
      <ol className="steps">
        <li>{t("obsStepStart")}</li>
        <li>
          {t("obsStepPreview")}
          <CopyText>{WEB_PREVIEW_COMMAND}</CopyText>
        </li>
        <li>
          {t("obsStepSetup")}
          <PreviewPage
            destination="setup"
            copy={copy}
            opening={openings?.setup ?? null}
          />
        </li>
        <li>
          {t("obsStepSource")}
          <PreviewPage
            destination="obs"
            copy={copy}
            opening={openings?.obs ?? null}
          />
        </li>
      </ol>
      <p className="muted small">
        {t(openings ? "openNote" : "openDesktopOnly")}
      </p>
      <div className="small">
        <span className="muted">{t("obsEndpoint")}</span>
        <MotionEndpoint copy={copy} />
      </div>
      <p className="notice">
        <Info size={16} />
        {t("obsPrivacy")}
      </p>
    </Panel>
  );
}

/**
 * The OBS output of Native Core sessions: the choice for the next one, what
 * the backend reports about the current one, and how to use it from OBS.
 */
export function ObsOutputPanel() {
  const { t } = useTranslation();
  const {
    source,
    native,
    nativeStatus,
    sourceStatus,
    obsOutput,
    selectObsOutput,
  } = useStudio();
  const { obsFramesPublished } = useNativeCounters(native);
  // The simulation never has an output; an earlier session's is not shown.
  const simulated = source === "simulation";
  const state = simulated ? "disabled" : obsOutputState(sourceStatus);
  const listening = state === "listening";
  const lockReason = useLockReason();
  return (
    <>
      <Panel title={t("obs")} icon={Monitor}>
        <Field label={t("obsEnable")} desc={t("obsEnableDesc")}>
          <Toggle
            label={t("obsEnable")}
            value={obsOutput && !simulated}
            disabled={!canChangeObsOutput(source, nativeStatus)}
            onChange={selectObsOutput}
          />
        </Field>
        {lockReason && <p className="muted small">{t(lockReason)}</p>}
        <dl className="data-list">
          <div>
            <dt>{t("obsState")}</dt>
            <dd role="status">
              <span className={TONE_DOT_CLASS[obsOutputTone(state)]} />{" "}
              {t(obsOutputKey(state))}
            </dd>
          </div>
          <div>
            <dt>{t("obsClients")}</dt>
            <dd className="mono">
              {listening ? sourceStatus.obsClients : "—"}
            </dd>
          </div>
          <div>
            <dt>{t("obsFramesPublished")}</dt>
            <dd className="mono">{listening ? obsFramesPublished : "—"}</dd>
          </div>
        </dl>
        {!simulated && <NativeIssues status={sourceStatus} />}
      </Panel>
      <ObsSetupPanel />
    </>
  );
}
