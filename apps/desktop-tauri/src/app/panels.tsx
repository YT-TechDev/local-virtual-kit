import {
  Activity,
  Box,
  Info,
  PersonStanding,
  Radio,
  ScanFace,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "../components/ui/button";
import {
  OUTPUT_BACKGROUNDS,
  OUTPUT_RESOLUTIONS,
  STAGE_BACKGROUNDS,
  TRACKING_MODES,
  formatResolution,
} from "../settings/types";
import { useFps } from "../simulation/fpsStore";
import { activeSignals, withTrackingMode } from "../simulation/simulation";
import { Field, Panel, Select, Toggle } from "./controls";
import { useStudio } from "./studioContext";

export function ModeCards() {
  const { t } = useTranslation();
  const { settings, updateSettings, simulation } = useStudio();
  return (
    <div className="mode-list">
      {TRACKING_MODES.map((mode) => {
        const chosen = settings.tracking.mode === mode;
        return (
          <button
            type="button"
            key={mode}
            className={"mode-card " + (chosen ? "chosen" : "")}
            disabled={simulation.running}
            onClick={() =>
              updateSettings((s) => withTrackingMode(s, mode, simulation))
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
      {simulation.running && <p className="muted small">{t("stopFirst")}</p>}
    </div>
  );
}

export function MotionSliders() {
  const { t } = useTranslation();
  const { settings, updateSettings } = useStudio();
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
        {t("noObs")}
      </p>
    </>
  );
}

export function SessionPanel() {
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
          <p className="small muted">{t("simulation")}</p>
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

export function SignalsPanel() {
  const { t } = useTranslation();
  const { settings, simulation } = useStudio();
  const signals = activeSignals(simulation, settings.tracking.mode);
  return (
    <Panel title={t("signal")} icon={Activity}>
      {(["head", "expression", "arms"] as const).map((key) => {
        const active = signals[key];
        return (
          <div className="signal-row" key={key}>
            <span>{t(key)}</span>
            <span className={active ? "signal-on" : "muted"}>
              <span className={"dot " + (active ? "green" : "")} />
              {t(active ? "running" : "notActive")}
            </span>
          </div>
        );
      })}
    </Panel>
  );
}

export function ModelSummary({ withSource }: { withSource: boolean }) {
  const { t } = useTranslation();
  return (
    <div className="model-row">
      <div className="model-icon">
        <Box size={22} />
      </div>
      {withSource ? (
        <div>
          <strong>{t("builtIn")}</strong>
          <small>{t("dummy")}</small>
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
