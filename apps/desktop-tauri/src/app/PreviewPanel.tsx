import { Box, Maximize, RotateCcw } from "lucide-react";
import { useMemo, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { AvatarPreview } from "../avatar/AvatarPreview";
import {
  DEFAULT_ZOOM,
  FIT_ZOOM,
  SIDE_ANGLE,
  type AvatarDriver,
} from "../avatar/types";
import { Button } from "../components/ui/button";
import { sourceSignals } from "../runtime/runtimeSource";
import { formatResolution } from "../settings/types";
import {
  nativeLiveKey,
  nativeStatusKey,
  sourceInputKey,
  sourceLabelKey,
} from "./status";
import { useStudio } from "./studioContext";

export function PreviewPanel({ output }: { output: boolean }) {
  const { t } = useTranslation();
  const {
    settings,
    simulation,
    source,
    native,
    sourceStatus,
    view,
    setView,
    fpsStore,
  } = useStudio();
  const running = simulation.running;
  const nativeSelected = source !== "simulation";
  const driver = useMemo<AvatarDriver>(
    () =>
      nativeSelected
        ? {
            kind: "native",
            readFrame: native.latestFrame,
            readUpperBody: native.latestUpperBody,
          }
        : { kind: "simulation", running },
    [nativeSelected, native, running],
  );
  // With the camera, only a tracked face or upper body is live; the avatar is
  // otherwise neutral although frames arrive.
  const signals = sourceSignals(
    source,
    simulation,
    sourceStatus,
    settings.tracking.mode,
  );
  const live = nativeSelected ? signals.head || signals.arms : running;
  const badge = !nativeSelected
    ? running
      ? "live"
      : "idle"
    : !sourceStatus.receiving
      ? nativeStatusKey(sourceStatus)
      : nativeLiveKey(source, sourceStatus, signals);
  const { resolution, background } = settings.output;
  const viewportClass = output
    ? background === "transparent"
      ? "checker"
      : "solid"
    : settings.avatar.stage;
  const outputFrame: CSSProperties | undefined = output
    ? {
        aspectRatio: resolution === "1080x1080" ? "1" : "16/9",
        maxHeight: "100%",
        width: "auto",
        height: "100%",
        maxWidth: "100%",
      }
    : undefined;

  return (
    <section className="preview-panel">
      <div className="preview-header">
        <div className="flex items-center gap-2">
          <Box size={17} />
          <h2>{t(output ? "output" : "preview")}</h2>
        </div>
        <span className="subtle-badge">
          <span className={"dot " + (live ? "green" : "")} />
          {t(badge)}
        </span>
      </div>
      <div className={"viewport " + viewportClass}>
        <div className="viewport-top">
          <span className="viewport-label">
            <Box size={14} />
            {t("builtIn")}
          </span>
          <span className="viewport-label">
            {output ? formatResolution(resolution) : t("previewTag")}
          </span>
        </div>
        <div className="canvas-wrap" style={outputFrame}>
          <AvatarPreview
            settings={settings}
            driver={driver}
            angle={view.angle}
            zoom={view.zoom}
            output={output}
            onFps={fpsStore.set}
          />
        </div>
        <div className="axis" aria-hidden="true">
          <span className="axis-y">Y</span>
          <span className="axis-x">X</span>
          <span className="axis-z">Z</span>
        </div>
        <div className="viewport-bottom">
          <span>{t(sourceInputKey(source))}</span>
          <span>{t(sourceLabelKey(source))}</span>
        </div>
      </div>
      <div className="preview-toolbar">
        <div className="segmented">
          <button
            type="button"
            className={view.angle === 0 ? "active" : ""}
            aria-pressed={view.angle === 0}
            onClick={() => setView((v) => ({ ...v, angle: 0 }))}
          >
            {t("front")}
          </button>
          <button
            type="button"
            className={view.angle !== 0 ? "active" : ""}
            aria-pressed={view.angle !== 0}
            onClick={() => setView((v) => ({ ...v, angle: SIDE_ANGLE }))}
          >
            {t("side")}
          </button>
        </div>
        <div className="flex items-center gap-2">
          <Button
            variant="ghost"
            size="icon"
            title={t("fit")}
            aria-label={t("fit")}
            onClick={() =>
              setView((v) => ({
                ...v,
                zoom: v.zoom === DEFAULT_ZOOM ? FIT_ZOOM : DEFAULT_ZOOM,
              }))
            }
          >
            <Maximize size={16} />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            title={t("resetView")}
            aria-label={t("resetView")}
            onClick={() => setView(() => ({ angle: 0, zoom: DEFAULT_ZOOM }))}
          >
            <RotateCcw size={16} />
          </Button>
        </div>
      </div>
    </section>
  );
}
