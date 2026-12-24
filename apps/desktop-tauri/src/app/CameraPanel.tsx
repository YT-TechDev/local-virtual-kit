import { Camera, Info, TriangleAlert } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  CAMERA_FIELDS,
  cameraText,
  oversizedCapture,
  parseCameraText,
} from "../settings/cameraInput";
import { CAMERA_BOUNDS, type CameraField } from "../settings/types";
import { Field, Panel, TextInput } from "./controls";
import { cameraLockKey } from "./status";
import { useStudio } from "./studioContext";

const FIELD_KEYS = {
  index: { label: "cameraIndex", desc: "cameraIndexDesc" },
  width: { label: "cameraWidth", desc: "cameraPixels" },
  height: { label: "cameraHeight", desc: "cameraPixels" },
  fps: { label: "cameraFps", desc: "cameraFpsDesc" },
} as const satisfies Record<CameraField, unknown>;

/**
 * What the next camera session requests from the camera. These are only
 * preferences: nothing here looks for a camera, opens one or starts a process,
 * and a session that exists keeps the values it was started with.
 */
export function CameraPanel() {
  const { t } = useTranslation();
  const { settings, cameraDraft, editCamera, leaveCameraField, nativeStatus } =
    useStudio();
  const lockKey = cameraLockKey(nativeStatus);
  const oversized = oversizedCapture(settings.camera, cameraDraft);
  return (
    <Panel title={t("camera")} icon={Camera}>
      <p className="notice">
        <Info size={16} />
        {t("cameraDesc")}
      </p>
      {CAMERA_FIELDS.map((field) => {
        const { label, desc } = FIELD_KEYS[field];
        const { min, max, integer } = CAMERA_BOUNDS[field];
        const text = cameraText(settings.camera, cameraDraft, field);
        const invalid = parseCameraText(field, text) === null;
        return (
          <Field key={field} label={t(label)} desc={t(desc)}>
            <TextInput
              label={t(label)}
              value={text}
              inputMode={integer ? "numeric" : "decimal"}
              onChange={(next) => editCamera(field, next)}
              onBlur={() => leaveCameraField(field)}
              error={
                invalid
                  ? t(
                      integer ? "cameraInvalidInteger" : "cameraInvalidNumber",
                      {
                        min,
                        max,
                      },
                    )
                  : null
              }
              disabled={lockKey !== null}
            />
          </Field>
        );
      })}
      <div role="status">
        {oversized && (
          <p className="notice warning">
            <TriangleAlert size={16} />
            {t("cameraSizeAdvisory", oversized)}
          </p>
        )}
      </div>
      {lockKey && (
        <p className="muted small" role="status">
          {t(lockKey)}
        </p>
      )}
      {nativeStatus.cameraSupported === false && (
        <p className="muted small">{t("sourceCameraWindowsOnly")}</p>
      )}
    </Panel>
  );
}
