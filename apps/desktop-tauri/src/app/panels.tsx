import {
  Activity,
  Box,
  Camera,
  Cpu,
  Info,
  PersonStanding,
  Radio,
  ScanFace,
  Sparkles,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "../components/ui/button";
import {
  isNativeEngaged,
  type NativeSessionStatus,
} from "../runtime/nativeSession";
import { obsOutputState } from "../runtime/obsOutput";
import {
  canChangeSource,
  isSourceAvailable,
  RUNTIME_SOURCES,
  sourceSignals,
  type RuntimeSource,
} from "../runtime/runtimeSource";
import { useNativeCounters } from "../runtime/useNativeSession";
import {
  OUTPUT_BACKGROUNDS,
  OUTPUT_RESOLUTIONS,
  STAGE_BACKGROUNDS,
  TRACKING_MODES,
  formatResolution,
} from "../settings/types";
import { useFps } from "../simulation/fpsStore";
import { withTrackingMode } from "../simulation/simulation";
import { Field, Panel, Select, Toggle } from "./controls";
import {
  containmentKey,
  faceTrackingKey,
  nativeCleanupHintKey,
  nativeFramesKey,
  nativeIssueKey,
  nativeStatusKey,
  obsOutputKey,
  isCameraSource,
  sourceInputKey,
  sourceLabelKey,
  sourceTrackingKey,
  upperBodyKey,
} from "./status";
import { useStudio } from "./studioContext";

const SOURCE_CARDS = {
  simulation: { icon: Sparkles, desc: "sourceSimulationDesc" },
  nativeDummy: { icon: Cpu, desc: "sourceNativeDummyDesc" },
  nativeCamera: { icon: Camera, desc: "sourceNativeCameraDesc" },
  nativeCameraUpperBody: {
    icon: PersonStanding,
    desc: "sourceNativeCameraUpperBodyDesc",
  },
} as const satisfies Record<RuntimeSource, unknown>;

export function SourceCards() {
  const { t } = useTranslation();
  const { source, selectSource, simulation, nativeStatus } = useStudio();
  const locked = !canChangeSource(simulation, nativeStatus);
  return (
    <div className="mode-list">
      {RUNTIME_SOURCES.map((option) => {
        const chosen = source === option;
        const { icon: Icon, desc } = SOURCE_CARDS[option];
        return (
          <button
            type="button"
            key={option}
            className={"mode-card " + (chosen ? "chosen" : "")}
            disabled={locked || !isSourceAvailable(option, nativeStatus)}
            onClick={() => selectSource(option)}
            aria-pressed={chosen}
          >
            <span className="mode-icon">
              <Icon size={21} />
            </span>
            <span className="mode-text">
              <strong>{t(sourceLabelKey(option))}</strong>
              <small>{t(desc)}</small>
            </span>
            <span className="radio-ring">{chosen && <span />}</span>
          </button>
        );
      })}
      {locked && <p className="muted small">{t("sourceLocked")}</p>}
      {!nativeStatus.available && (
        <p className="muted small">{t("sourceDesktopOnly")}</p>
      )}
      {nativeStatus.cameraSupported === false && (
        <p className="muted small">{t("sourceCameraWindowsOnly")}</p>
      )}
      {nativeStatus.cameraSupported === true &&
        nativeStatus.upperBodyEnabled === false && (
          <p className="muted small">{t("sourceUpperBodyOptIn")}</p>
        )}
    </div>
  );
}

export function ModeCards() {
  const { t } = useTranslation();
  const { settings, updateSettings, simulation, nativeStatus, source } =
    useStudio();
  // The mode is fixed while either source has an active session.
  const locked = simulation.running || isNativeEngaged(nativeStatus);
  return (
    <div className="mode-list">
      {TRACKING_MODES.map((mode) => {
        const chosen = settings.tracking.mode === mode;
        return (
          <button
            type="button"
            key={mode}
            className={"mode-card " + (chosen ? "chosen" : "")}
            disabled={locked}
            onClick={() =>
              updateSettings((s) =>
                withTrackingMode(s, mode, { running: locked }),
              )
            }
            aria-pressed={chosen}
          >
            <span className="mode-icon">
              {mode === "face" ? (
                <ScanFace size={21} />
              ) : (
                <PersonStanding size={23} />
              )}
            </span>
            <span className="mode-text">
              <strong>{t(mode)}</strong>
              {mode === "faceUpperBody" && (
                <span className="experimental">{t("experimental")}</span>
              )}
              <small>{t(mode === "face" ? "faceDesc" : "upperDesc")}</small>
            </span>
            <span className="radio-ring">{chosen && <span />}</span>
          </button>
        );
      })}
      {locked && <p className="muted small">{t("stopFirst")}</p>}
      {source !== "simulation" && (
        <p className="muted small">{t("modeSimulationOnly")}</p>
      )}
    </div>
  );
}

export function MotionSliders() {
  const { t } = useTranslation();
  const { settings, updateSettings, source } = useStudio();
  return (
    <>
      {(["smoothing", "amplitude"] as const).map((key) => (
        <div className="slider-row" key={key}>
          <label htmlFor={key}>
            {t(key === "smoothing" ? "smoothing" : "sensitivity")}
            <span>{settings.tracking[key]}%</span>
          </label>
          <input
            id={key}
            type="range"
            min="0"
            max="100"
            step="1"
            value={settings.tracking[key]}
            onChange={(event) => {
              const value = Number(event.target.value);
              updateSettings((s) => ({
                ...s,
                tracking: { ...s.tracking, [key]: value },
              }));
            }}
          />
        </div>
      ))}
      {source !== "simulation" && (
        <p className="muted small">{t("amplitudeSimulationOnly")}</p>
      )}
    </>
  );
}

export function AvatarControls() {
  const { t } = useTranslation();
  const { settings, updateSettings } = useStudio();
  const setAvatar = (patch: Partial<typeof settings.avatar>) =>
    updateSettings((s) => ({ ...s, avatar: { ...s.avatar, ...patch } }));
  return (
    <>
      <Field label={t("color")}>
        <input
          type="color"
          aria-label={t("color")}
          value={settings.avatar.color}
          onChange={(event) =>
            setAvatar({ color: event.target.value.toLowerCase() })
          }
        />
      </Field>
      <Field label={t("grid")}>
        <Toggle
          label={t("grid")}
          value={settings.avatar.grid}
          onChange={(grid) => setAvatar({ grid })}
        />
      </Field>
      <Field label={t("sceneBackground")}>
        <Select
          label={t("sceneBackground")}
          value={settings.avatar.stage}
          onChange={(stage) => setAvatar({ stage })}
          options={STAGE_BACKGROUNDS.map((stage) => [stage, t(stage)] as const)}
        />
      </Field>
    </>
  );
}

export function OutputControls() {
  const { t } = useTranslation();
  const { settings, updateSettings } = useStudio();
  const setOutput = (patch: Partial<typeof settings.output>) =>
    updateSettings((s) => ({ ...s, output: { ...s.output, ...patch } }));
  return (
    <>
      <Field label={t("resolution")}>
        <Select
          label={t("resolution")}
          value={settings.output.resolution}
          onChange={(resolution) => setOutput({ resolution })}
          options={OUTPUT_RESOLUTIONS.map(
            (r) => [r, formatResolution(r)] as const,
          )}
        />
      </Field>
      <Field label={t("background")}>
        <Select
          label={t("background")}
          value={settings.output.background}
          onChange={(background) => setOutput({ background })}
          options={OUTPUT_BACKGROUNDS.map((b) => [b, t(b)] as const)}
        />
      </Field>
      <p className="notice">
        <Info size={16} />
        {t("outputPreviewOnly")}
      </p>
    </>
  );
}

/** What is wrong with the native session, and an unconfirmed end if any. */
export function NativeIssues({ status }: { status: NativeSessionStatus }) {
  const { t } = useTranslation();
  return [nativeIssueKey(status), nativeCleanupHintKey(status)].map(
    (key) =>
      key && (
        <p className="notice warning" role="status" key={key}>
          <Info size={16} />
          {t(key)}
        </p>
      ),
  );
}

export function SessionPanel() {
  const { source } = useStudio();
  return source === "simulation" ? (
    <SimulationSessionPanel />
  ) : (
    <NativeSessionPanel />
  );
}

function SimulationSessionPanel() {
  const { t } = useTranslation();
  const { settings, simulation, fpsStore } = useStudio();
  const fps = useFps(fpsStore);
  const running = simulation.running;
  return (
    <Panel title={t("status")} icon={Activity}>
      <div className="session-state">
        <span className={"state-icon " + (running ? "is-running" : "")}>
          <Radio size={19} />
        </span>
        <div>
          <strong>{t(running ? "running" : "idle")}</strong>
          <p className="small muted">{t("sourceSimulation")}</p>
        </div>
      </div>
      <dl className="data-list">
        <div>
          <dt>{t("active")}</dt>
          <dd>{running ? t(settings.tracking.mode) : t("none")}</dd>
        </div>
        <div>
          <dt>{t("input")}</dt>
          <dd>{t("dummy")}</dd>
        </div>
        <div>
          <dt>{t("fps")}</dt>
          <dd className="mono">{fps || "—"}</dd>
        </div>
      </dl>
    </Panel>
  );
}

function NativeSessionPanel() {
  const { t } = useTranslation();
  const { native, sourceStatus, source, fpsStore } = useStudio();
  const counters = useNativeCounters(native);
  const fps = useFps(fpsStore);
  const issue = nativeIssueKey(sourceStatus);
  const engaged = isNativeEngaged(sourceStatus);
  // Of the session itself: the preferences may differ by now.
  const capture =
    engaged && sourceStatus.busy !== "start"
      ? sourceStatus.requestedCapture
      : null;
  const camera = isCameraSource(source);
  const tracking = sourceTrackingKey(source);
  const Icon =
    source === "nativeCameraUpperBody" ? PersonStanding : camera ? Camera : Cpu;
  // The counters belong to the latest session, which this source may not own.
  const { framesAccepted, framesRejected } =
    sourceStatus.sessionId === null
      ? { framesAccepted: 0, framesRejected: 0 }
      : counters;
  return (
    <Panel title={t("status")} icon={Activity}>
      <div className="session-state">
        <span
          className={
            "state-icon " + (sourceStatus.receiving ? "is-running" : "")
          }
        >
          <Icon size={19} />
        </span>
        <div>
          <strong>{t(nativeStatusKey(sourceStatus))}</strong>
          <p className="small muted">{t(sourceLabelKey(source))}</p>
        </div>
      </div>
      <dl className="data-list">
        <div>
          <dt>{t("active")}</dt>
          <dd>
            {sourceStatus.uncertain
              ? t("nativeChecking")
              : t(engaged && tracking ? tracking : "none")}
          </dd>
        </div>
        <div>
          <dt>{t("input")}</dt>
          <dd>{t(sourceInputKey(source))}</dd>
        </div>
        {camera && (
          <div>
            <dt>{t("requestedCapture")}</dt>
            <dd>
              {sourceStatus.uncertain
                ? t("nativeChecking")
                : capture
                  ? t("requestedCaptureValue", { ...capture })
                  : "—"}
            </dd>
          </div>
        )}
        <div>
          <dt>{t("nativeFrames")}</dt>
          <dd>{t(nativeFramesKey(sourceStatus))}</dd>
        </div>
        {camera && (
          <div>
            <dt>{t("faceTracking")}</dt>
            <dd>{t(faceTrackingKey(sourceStatus))}</dd>
          </div>
        )}
        {source === "nativeCameraUpperBody" && (
          <div>
            <dt>{t("upperBodyTracking")}</dt>
            <dd>{t(upperBodyKey(source, sourceStatus))}</dd>
          </div>
        )}
        <div>
          <dt>{t("nativeAccepted")}</dt>
          <dd className="mono">{framesAccepted}</dd>
        </div>
        <div>
          <dt>{t("nativeRejected")}</dt>
          <dd className="mono">{framesRejected}</dd>
        </div>
        <div>
          <dt>{t("nativeContainment")}</dt>
          <dd>
            {sourceStatus.containment
              ? t(containmentKey(sourceStatus.containment))
              : "—"}
          </dd>
        </div>
        <div>
          <dt>{t("obs")}</dt>
          <dd>{t(obsOutputKey(obsOutputState(sourceStatus)))}</dd>
        </div>
        {sourceStatus.exitCode !== null && (
          <div>
            <dt>{t("nativeExitCode")}</dt>
            <dd className="mono">{sourceStatus.exitCode}</dd>
          </div>
        )}
        <div>
          <dt>{t("fps")}</dt>
          <dd className="mono">{fps || "—"}</dd>
        </div>
      </dl>
      <NativeIssues status={sourceStatus} />
      {camera && sourceStatus.receiving && !issue && (
        <p className="notice">
          <Info size={16} />
          {t("faceTrackingHint")}
        </p>
      )}
    </Panel>
  );
}

export function SignalsPanel() {
  const { t } = useTranslation();
  const { settings, simulation, source, sourceStatus } = useStudio();
  const native = source !== "simulation";
  const signals = sourceSignals(
    source,
    simulation,
    sourceStatus,
    settings.tracking.mode,
  );
  return (
    <Panel title={t(native ? "nativeSignals" : "signal")} icon={Activity}>
      {(["head", "expression", "arms"] as const).map((key) => {
        const active = signals[key];
        return (
          <div className="signal-row" key={key}>
            <span>{t(key)}</span>
            <span className={active ? "signal-on" : "muted"}>
              <span className={"dot " + (active ? "green" : "")} />
              {native && key === "arms"
                ? t(upperBodyKey(source, sourceStatus))
                : native
                  ? t(
                      !active
                        ? "notActive"
                        : isCameraSource(source)
                          ? "faceTracked"
                          : "nativeReceiving",
                    )
                  : t(active ? "running" : "notActive")}
            </span>
          </div>
        );
      })}
    </Panel>
  );
}

export function ModelSummary({ withSource }: { withSource: boolean }) {
  const { t } = useTranslation();
  const { source } = useStudio();
  return (
    <div className="model-row">
      <div className="model-icon">
        <Box size={22} />
      </div>
      {withSource ? (
        <div>
          <strong>{t("builtIn")}</strong>
          <small>{t(sourceInputKey(source))}</small>
        </div>
      ) : (
        <strong>{t("builtIn")}</strong>
      )}
    </div>
  );
}

export function ModelImportUnavailable() {
  const { t } = useTranslation();
  return (
    <Button variant="outline" disabled>
      <Box size={15} />
      {t("modelImport")} · {t("unavailable")}
    </Button>
  );
}
