import { Info, Monitor } from "lucide-react";
import { useTranslation } from "react-i18next";
import { isNativeEngaged } from "../runtime/nativeSession";
import {
  canChangeObsOutput,
  OBS_BROWSER_SOURCE_URL,
  OBS_MOTION_ENDPOINT,
  OBS_SETUP_URL,
  obsOutputState,
  WEB_PREVIEW_COMMAND,
} from "../runtime/obsOutput";
import { useNativeCounters } from "../runtime/useNativeSession";
import { Field, Panel, Toggle } from "./controls";
import { NativeIssues } from "./panels";
import { obsOutputKey, obsOutputTone, TONE_DOT_CLASS } from "./status";
import { useStudio } from "./studioContext";

/** Text to copy by hand; nothing here opens an address. */
function CopyText({ children }: { children: string }) {
  return <code className="copy-text">{children}</code>;
}

/** Why the choice for the next session cannot change now, if it cannot. */
function useLockReason() {
  const { source, nativeStatus } = useStudio();
  if (!nativeStatus.available) return "sourceDesktopOnly" as const;
  if (isNativeEngaged(nativeStatus)) return "obsLocked" as const;
  if (source === "simulation") return "obsNeedsNative" as const;
  return null;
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
      <Panel title={t("obsSetup")}>
        <ol className="steps">
          <li>{t("obsStepStart")}</li>
          <li>
            {t("obsStepPreview")}
            <CopyText>{WEB_PREVIEW_COMMAND}</CopyText>
          </li>
          <li>
            {t("obsStepSetup")}
            <CopyText>{OBS_SETUP_URL}</CopyText>
          </li>
          <li>
            {t("obsStepSource")}
            <CopyText>{OBS_BROWSER_SOURCE_URL}</CopyText>
          </li>
        </ol>
        <div className="small">
          <span className="muted">{t("obsEndpoint")}</span>
          <CopyText>{OBS_MOTION_ENDPOINT}</CopyText>
        </div>
        <p className="notice">
          <Info size={16} />
          {t("obsPrivacy")}
        </p>
      </Panel>
    </>
  );
}
