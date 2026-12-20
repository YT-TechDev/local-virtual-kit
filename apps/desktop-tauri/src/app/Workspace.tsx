import { Info, Radio, SlidersHorizontal } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "../components/ui/button";
import { Panel } from "./controls";
import type { WorkspacePage } from "./navigation";
import {
  AvatarControls,
  ModeCards,
  ModelImportUnavailable,
  ModelSummary,
  MotionSliders,
  OutputControls,
  SessionPanel,
  SignalsPanel,
} from "./panels";
import { PreviewPanel } from "./PreviewPanel";
import { useStudio } from "./studioContext";

/**
 * Studio, Tracking, Avatar and OBS Output share this layout. The preview stays
 * at the same position in the tree for all four pages, so switching between
 * them keeps the existing WebGL renderer instead of creating a new one.
 */
export function Workspace({ page }: { page: WorkspacePage }) {
  const { t } = useTranslation();
  const { navigate } = useStudio();
  const showSession = page === "studio" || page === "tracking";

  return (
    <div className="studio-layout">
      <div className="studio-left">
        <PreviewPanel output={page === "obs"} />
        <div className="notice">
          <Info size={17} />
          {t(page === "obs" ? "obsStatus" : "mockNotice")}
        </div>
        {showSession && (
          <div className="lower-panels">
            <SessionPanel />
            <SignalsPanel />
          </div>
        )}
      </div>
      <aside className="inspector">
        {page === "studio" && (
          <>
            <div className="inspector-heading">
              <SlidersHorizontal size={16} />
              {t("inspector")}
            </div>
            <Panel title={t("mode")}>
              <ModeCards />
            </Panel>
            <Panel title={t("motion")}>
              <MotionSliders />
            </Panel>
            <Panel title={t("model")}>
              <ModelSummary withSource />
              <Button
                variant="outline"
                className="w-full"
                onClick={() => navigate("avatar")}
              >
                {t("avatarView")}
              </Button>
            </Panel>
            <Panel title={t("input")}>
              <div className="flex gap-2 items-center">
                <Radio size={16} />
                <strong>{t("dummy")}</strong>
              </div>
              <p className="muted small">{t("noCamera")}</p>
            </Panel>
          </>
        )}
        {page === "tracking" && (
          <>
            <Panel title={t("mode")}>
              <ModeCards />
            </Panel>
            <Panel title={t("motion")}>
              <MotionSliders />
            </Panel>
            <Panel title={t("input")}>
              <p>{t("dummy")}</p>
              <p className="muted small">{t("noCamera")}</p>
            </Panel>
          </>
        )}
        {page === "avatar" && (
          <>
            <Panel title={t("model")}>
              <ModelSummary withSource={false} />
              <ModelImportUnavailable />
            </Panel>
            <Panel title={t("avatarView")}>
              <AvatarControls />
            </Panel>
          </>
        )}
        {page === "obs" && (
          <Panel title={t("output")}>
            <OutputControls />
          </Panel>
        )}
      </aside>
    </div>
  );
}
