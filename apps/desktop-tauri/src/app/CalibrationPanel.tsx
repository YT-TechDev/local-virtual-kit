import { Focus, Info, RotateCcw } from "lucide-react";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { isDefaultCalibration } from "../avatar/faceCalibration";
import {
  neutralCaptureBlock,
  takeNeutral,
  type NeutralCapture,
} from "../avatar/neutralCapture";
import { Button } from "../components/ui/button";
import type { NativeSessionStatus } from "../runtime/nativeSession";
import {
  AXES,
  CALIBRATION_BOUNDS,
  DEFAULT_CALIBRATION,
  type Axis,
  type CalibrationSettings,
} from "../settings/types";
import { Panel } from "./controls";
import { neutralBlockKey } from "./status";
import { useStudio } from "./studioContext";

const AXIS_KEYS = {
  x: "axisX",
  y: "axisY",
  z: "axisZ",
} as const satisfies Record<Axis, string>;

/** Three decimals, and never "-0.000". */
const formatPosition = (value: number) =>
  (Math.round(value * 1000) / 1000 || 0).toFixed(3);

function AxisSliders({
  part,
  step,
}: {
  part: "sensitivity" | "deadzone";
  step: number;
}) {
  const { t } = useTranslation();
  const { settings, updateSettings } = useStudio();
  const id = useId();
  const { min, max } = CALIBRATION_BOUNDS[part];
  return AXES.map((axis) => (
    <div className="slider-row" key={axis}>
      <label htmlFor={id + axis}>
        {t(AXIS_KEYS[axis])}
        <span>{settings.calibration[part][axis]}</span>
      </label>
      <input
        id={id + axis}
        type="range"
        min={min}
        max={max}
        step={step}
        value={settings.calibration[part][axis]}
        onChange={(event) => {
          const value = Number(event.target.value);
          updateSettings((s) => ({
            ...s,
            calibration: {
              ...s.calibration,
              [part]: { ...s.calibration[part], [axis]: value },
            },
          }));
        }}
      />
    </div>
  ));
}

/**
 * How the avatar follows the face position in LVK Studio. Only these explicit
 * choices are preferences; no frame or other tracking data is kept.
 */
export function CalibrationPanel() {
  const { t } = useTranslation();
  const { settings, updateSettings, native, nativeStatus } = useStudio();
  const [latest, setLatest] = useState<{
    readonly taken: NeutralCapture;
    readonly status: NativeSessionStatus;
  } | null>(null);
  const { calibration } = settings;
  const setCalibration = (patch: Partial<CalibrationSettings>) =>
    updateSettings((s) => ({
      ...s,
      calibration: { ...s.calibration, ...patch },
    }));

  const capture = () => {
    // Read from the session now, not from what was rendered last.
    const status = native.getStatus();
    const taken = takeNeutral(status, native.latestFrame(), performance.now());
    setLatest({ taken, status });
    if (taken.ok) setCalibration({ center: taken.center });
  };

  const block = neutralCaptureBlock(nativeStatus);
  // Why the button is off, or else why its last use was refused, unless the
  // session has changed since.
  const refused =
    latest && !latest.taken.ok && latest.status === nativeStatus
      ? latest.taken.block
      : null;
  const shownBlock = block ?? refused;
  // Not after another change of the center, such as a reset.
  const captured =
    shownBlock === null &&
    latest?.taken.ok === true &&
    latest.taken.center === calibration.center;
  return (
    <>
      <Panel title={t("neutralPosition")} icon={Focus}>
        <p className="notice">
          <Info size={16} />
          {t("calibrationDesc")}
        </p>
        <p className="muted small">{t("neutralDesc")}</p>
        <dl className="data-list">
          {AXES.map((axis) => (
            <div key={axis}>
              <dt>{t(AXIS_KEYS[axis])}</dt>
              <dd className="mono">
                {formatPosition(calibration.center[axis])}
              </dd>
            </div>
          ))}
        </dl>
        <Button variant="outline" disabled={block !== null} onClick={capture}>
          <Focus size={15} />
          {t("neutralCapture")}
        </Button>
        <p className="muted small" role="status">
          {captured && t("neutralCaptured")}
          {shownBlock && t(neutralBlockKey(shownBlock))}
        </p>
      </Panel>
      <Panel title={t("calibrationSensitivity")}>
        <AxisSliders part="sensitivity" step={0.1} />
      </Panel>
      <Panel title={t("calibrationDeadzone")}>
        <p className="muted small">{t("calibrationDeadzoneDesc")}</p>
        <AxisSliders part="deadzone" step={0.01} />
      </Panel>
      <Panel title={t("calibrationReset")}>
        <p className="muted small">{t("calibrationResetDesc")}</p>
        <Button
          variant="outline"
          disabled={isDefaultCalibration(calibration)}
          onClick={() => setCalibration(DEFAULT_CALIBRATION)}
        >
          <RotateCcw size={15} />
          {t("calibrationReset")}
        </Button>
        <p className="notice">
          <Info size={16} />
          {t("calibrationScope")}
        </p>
      </Panel>
    </>
  );
}
