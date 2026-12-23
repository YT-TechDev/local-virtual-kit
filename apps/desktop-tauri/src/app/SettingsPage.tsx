import { Camera, Globe, Info, SunMoon, TriangleAlert } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "../components/ui/button";
import { engagedRoute, isNativeEngaged } from "../runtime/nativeSession";
import { obsOutputState } from "../runtime/obsOutput";
import { routeSource } from "../runtime/runtimeSource";
import { PREVIEW_FPS_VALUES, THEME_PREFERENCES } from "../settings/types";
import { Field, Panel, Select } from "./controls";
import { SETTINGS_CATEGORIES, type Category } from "./navigation";
import {
  AvatarControls,
  ModeCards,
  MotionSliders,
  OutputControls,
} from "./panels";
import {
  containmentKey,
  loadIssueMessageKey,
  nativeIssueKey,
  nativeStatusKey,
  obsOutputKey,
  persistenceStatus,
  sourceLabelKey,
} from "./status";
import { useStudio } from "./studioContext";

function NativeCoreSummary() {
  const { t } = useTranslation();
  const { nativeStatus } = useStudio();
  if (!nativeStatus.available) {
    return <span className="muted">{t("sourceDesktopOnly")}</span>;
  }
  const issue = nativeIssueKey(nativeStatus);
  // The latest session's route, unless another one may be running by now.
  const route = isNativeEngaged(nativeStatus)
    ? engagedRoute(nativeStatus)
    : nativeStatus.route;
  return (
    <span>
      {t(nativeStatusKey(nativeStatus))}
      {route && (
        <span className="muted small block">
          {t(sourceLabelKey(routeSource(route)))}
        </span>
      )}
      {nativeStatus.containment && (
        <span className="muted small block">
          {t(containmentKey(nativeStatus.containment))}
        </span>
      )}
      {issue && <span className="muted small block">{t(issue)}</span>}
    </span>
  );
}

function PersistenceSummary() {
  const { t } = useTranslation();
  const { persistence, adapterKind } = useStudio();
  const status = persistenceStatus(persistence, adapterKind);
  return (
    <span>
      {t(status.key)}
      {status.detailKey && (
        <span className="muted small block">{t(status.detailKey)}</span>
      )}
    </span>
  );
}

function LoadIssueNotice() {
  const { t } = useTranslation();
  const { loadIssue } = useStudio();
  if (!loadIssue) return null;
  return (
    <p className="notice warning" role="status">
      <TriangleAlert size={16} />
      <span>
        {t(loadIssueMessageKey(loadIssue.code))}
        {loadIssue.preservedAs ? (
          <> {t("loadIssuePreserved", { file: loadIssue.preservedAs })}</>
        ) : (
          loadIssue.code !== "readFailed" && <> {t("loadIssueNotPreserved")}</>
        )}
      </span>
    </p>
  );
}

function CategoryContent({ category }: { category: Category }) {
  const { t } = useTranslation();
  const {
    settings,
    updateSettings,
    simulation,
    nativeStatus,
    persistence,
    adapterKind,
    settingsWritable,
    requestReset,
  } = useStudio();
  const status = persistenceStatus(persistence, adapterKind);

  switch (category) {
    case "general":
      return (
        <Panel title={t("general")} icon={Globe}>
          <Field label={t("language")}>
            <Select
              label={t("language")}
              value={settings.language}
              onChange={(language) =>
                updateSettings((s) => ({ ...s, language }))
              }
              options={[
                ["system", t("system")],
                ["en", t("english")],
                ["ja", t("japanese")],
              ]}
            />
          </Field>
          <Field label={t("local")} desc={t(status.key)}>
            <Button
              variant="outline"
              size="sm"
              // A reset changes the tracking mode, which a session fixes.
              disabled={
                simulation.running ||
                isNativeEngaged(nativeStatus) ||
                !settingsWritable
              }
              onClick={requestReset}
            >
              {t("reset")}
            </Button>
          </Field>
          <LoadIssueNotice />
        </Panel>
      );
    case "appearance":
      return (
        <Panel title={t("appearance")} icon={SunMoon}>
          <Field label={t("theme")}>
            <Select
              label={t("theme")}
              value={settings.theme}
              onChange={(theme) => updateSettings((s) => ({ ...s, theme }))}
              options={THEME_PREFERENCES.map(
                (theme) => [theme, t(theme)] as const,
              )}
            />
          </Field>
        </Panel>
      );
    case "tracking":
      return (
        <>
          <Panel title={t("mode")}>
            <ModeCards />
          </Panel>
          <Panel title={t("motion")}>
            <MotionSliders />
          </Panel>
        </>
      );
    case "avatar":
      return (
        <Panel title={t("avatarView")}>
          <AvatarControls />
          <p className="notice">
            <Info size={16} />
            {t("avatarDesc")}
          </p>
        </Panel>
      );
    case "obs":
      return (
        <Panel title={t("output")}>
          <OutputControls />
        </Panel>
      );
    case "performance":
      return (
        <Panel title={t("performance")}>
          <Field label={t("targetFps")}>
            <Select
              label={t("targetFps")}
              value={String(settings.performance.previewFps)}
              onChange={(value) => {
                const previewFps = PREVIEW_FPS_VALUES.find(
                  (fps) => String(fps) === value,
                );
                if (previewFps)
                  updateSettings((s) => ({
                    ...s,
                    performance: { previewFps },
                  }));
              }}
              options={PREVIEW_FPS_VALUES.map(
                (fps) => [String(fps), t("fpsOption", { value: fps })] as const,
              )}
            />
          </Field>
          <p className="muted small">{t("fpsDesc")}</p>
        </Panel>
      );
    case "diagnostics":
      return (
        <Panel title={t("diagnostics")}>
          <p className="notice">
            <Info size={16} />
            {t("diagnosticDesc")}
          </p>
          <Field label="Native Core">
            <NativeCoreSummary />
          </Field>
          <Field label={t("obs")}>
            <span>{t(obsOutputKey(obsOutputState(nativeStatus)))}</span>
          </Field>
          <Field label={t("settingsStorage")}>
            <span>
              {t(adapterKind === "tauri" ? "storageTauri" : "storageBrowser")}
            </span>
          </Field>
          <Field label={t("local")}>
            <PersistenceSummary />
          </Field>
        </Panel>
      );
    case "about":
      return (
        <Panel title="Local Virtual Kit">
          <Field label={t("version")}>
            <span className="mono">
              {t("versionTag", { version: __APP_VERSION__ })}
            </span>
          </Field>
          <Field label={t("runtime")}>
            <span>
              {t(adapterKind === "tauri" ? "runtimeTauri" : "runtimeBrowser")}
            </span>
          </Field>
          <h3>{t("privacy")}</h3>
          <p className="muted">{t("privacyDesc")}</p>
        </Panel>
      );
    case "camera":
    case "calibration":
      return (
        <Panel title={t(category)}>
          <p className="notice">
            <Info size={16} />
            {t("notImplementedDesc")}
          </p>
          <Field label={t("device")}>
            <span className="muted">{t("deviceDefault")}</span>
          </Field>
          <Button variant="outline" disabled>
            <Camera size={16} />
            {t("unavailable")}
          </Button>
        </Panel>
      );
  }
}

export function SettingsPage({
  category,
  onCategory,
}: {
  category: Category;
  onCategory: (category: Category) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="settings-layout">
      <nav className="settings-nav" aria-label={t("settings")}>
        {SETTINGS_CATEGORIES.map(([id, Icon]) => (
          <button
            type="button"
            key={id}
            className={"nav-item " + (category === id ? "selected" : "")}
            aria-current={category === id ? "page" : undefined}
            onClick={() => onCategory(id)}
          >
            <Icon size={17} />
            {t(id)}
          </button>
        ))}
      </nav>
      <div className="settings-content">
        <CategoryContent category={category} />
      </div>
    </div>
  );
}
