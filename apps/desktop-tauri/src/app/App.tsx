import {
  CircleHelp,
  PanelLeft,
  Play,
  Settings2,
  Shield,
  Square,
  TriangleAlert,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { DEFAULT_ZOOM } from "../avatar/types";
import { Button } from "../components/ui/button";
import { useLanguagePreference } from "../i18n/useLanguagePreference";
import { createNativeRuntimeClient } from "../runtime/nativeRuntime";
import {
  canStartNative,
  canStopNative,
  createNativeSession,
  isNativeEngaged,
} from "../runtime/nativeSession";
import { DEFAULT_OBS_OUTPUT, selectObsOutput } from "../runtime/obsOutput";
import {
  DEFAULT_RUNTIME_SOURCE,
  canStartSimulation,
  effectiveRuntimeSource,
  nativeStatusForSource,
  selectRuntimeSource,
  sourceRoute,
  type RuntimeSource,
} from "../runtime/runtimeSource";
import { useNativeStatus } from "../runtime/useNativeSession";
import type { SettingsAdapter, SettingsErrorCode } from "../settings/adapter";
import {
  NO_CAMERA_DRAFT,
  cameraWithText,
  draftAfterLeaving,
  draftWithText,
  isCameraDraftValid,
} from "../settings/cameraInput";
import type { InitialSettings } from "../settings/persistence";
import type { CameraField } from "../settings/types";
import { useSettings } from "../settings/useSettings";
import { createFpsStore } from "../simulation/fpsStore";
import {
  INITIAL_SIMULATION,
  simulationReducer,
} from "../simulation/simulation";
import { useThemePreference } from "../theme/useThemePreference";
import {
  PAGE_DESCRIPTIONS,
  WORKSPACE_PAGES,
  type Category,
  type Page,
} from "./navigation";
import { SettingsPage } from "./SettingsPage";
import {
  errorMessageKey,
  isCameraSource,
  loadIssueMessageKey,
  nativeStatusKey,
  nativeTone,
  persistenceStatus,
  sourceLabelKey,
  TONE_DOT_CLASS,
} from "./status";
import {
  StudioContext,
  type StudioContextValue,
  type ViewState,
} from "./studioContext";
import { useCloseCoordinator } from "./useCloseCoordinator";
import { Workspace } from "./Workspace";

function ResetDialog({
  busy,
  locked,
  onCancel,
  onConfirm,
}: {
  busy: boolean;
  /** A reset changes the tracking mode, which a session fixes. */
  locked: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useTranslation();
  const cancelRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    cancelRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) onCancel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onCancel]);
  return (
    <div className="modal-overlay">
      <section
        role="dialog"
        aria-modal="true"
        aria-label={t("reset")}
        className="modal"
      >
        <h2>{t("reset")}</h2>
        <p>{t("resetConfirm")}</p>
        <div className="flex justify-end gap-2">
          <Button
            ref={cancelRef}
            variant="outline"
            disabled={busy}
            onClick={onCancel}
          >
            {t("cancel")}
          </Button>
          <Button disabled={busy || locked} onClick={onConfirm}>
            {t("confirm")}
          </Button>
        </div>
      </section>
    </div>
  );
}

/** Shown when the latest settings could not be saved while closing. */
function CloseFailedDialog({
  code,
  busy,
  onKeepOpen,
  onCloseAnyway,
}: {
  code: SettingsErrorCode;
  busy: boolean;
  onKeepOpen: () => void;
  onCloseAnyway: () => void;
}) {
  const { t } = useTranslation();
  const keepRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    keepRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) onKeepOpen();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onKeepOpen]);
  return (
    <div className="modal-overlay">
      <section
        role="alertdialog"
        aria-modal="true"
        aria-label={t("closeFailedTitle")}
        className="modal"
      >
        <h2>{t("closeFailedTitle")}</h2>
        <p>
          {t("closeFailedBody")} {t(errorMessageKey(code))}
        </p>
        <div className="flex justify-end gap-2">
          <Button
            ref={keepRef}
            variant="outline"
            disabled={busy}
            onClick={onKeepOpen}
          >
            {t("keepOpen")}
          </Button>
          <Button variant="destructive" disabled={busy} onClick={onCloseAnyway}>
            {t("closeWithoutSaving")}
          </Button>
        </div>
      </section>
    </div>
  );
}

/**
 * Shown when the backend could not confirm while closing that Native Core or
 * the OBS output ended. The window stays open; it is never reported as closed.
 */
function NativeCleanupDialog({
  busy,
  onKeepOpen,
  onRetry,
}: {
  busy: boolean;
  onKeepOpen: () => void;
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  const retryRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    retryRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) onKeepOpen();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onKeepOpen]);
  return (
    <div className="modal-overlay">
      <section
        role="alertdialog"
        aria-modal="true"
        aria-label={t("nativeCleanupTitle")}
        className="modal"
      >
        <h2>{t("nativeCleanupTitle")}</h2>
        <p>{t("nativeCleanupBody")}</p>
        <div className="flex justify-end gap-2">
          <Button variant="outline" disabled={busy} onClick={onKeepOpen}>
            {t("keepOpen")}
          </Button>
          <Button ref={retryRef} disabled={busy} onClick={onRetry}>
            {t("tryAgain")}
          </Button>
        </div>
      </section>
    </div>
  );
}

export function App({
  adapter,
  initial,
}: {
  adapter: SettingsAdapter;
  initial: InitialSettings;
}) {
  const { t } = useTranslation();
  const { settings, persistence, update, reset, flush } = useSettings(
    adapter,
    initial,
  );
  const closeGuard = useCloseCoordinator(adapter.kind === "tauri", flush);
  const [page, setPage] = useState<Page>("studio");
  const [category, setCategory] = useState<Category>("general");
  const [simulation, dispatchSimulation] = useReducer(
    simulationReducer,
    INITIAL_SIMULATION,
  );
  // Native Core can be started only from the desktop app; the browser
  // preview never pretends to launch it.
  const [native] = useState(() =>
    createNativeSession(
      adapter.kind === "tauri" ? createNativeRuntimeClient() : null,
    ),
  );
  useEffect(() => native.attach(), [native]);
  const nativeStatus = useNativeStatus(native);
  const [selectedSource, setSource] = useState<RuntimeSource>(
    DEFAULT_RUNTIME_SOURCE,
  );
  const source = effectiveRuntimeSource(selectedSource, nativeStatus);
  // A Native Core session confirmed by the backend (for example found after
  // the webview was reloaded) becomes the selection, so its outcome stays
  // visible after Stop. A merely uncertain state is not adopted.
  if (
    source !== "nativeUnknown" &&
    source !== selectedSource &&
    !nativeStatus.uncertain
  ) {
    setSource(source);
  }
  const sourceStatus = useMemo(
    () => nativeStatusForSource(source, nativeStatus),
    [source, nativeStatus],
  );
  // For the next session only; Rust decides and reports what really happens.
  const [obsOutput, setObsOutput] = useState(DEFAULT_OBS_OUTPUT);
  const [cameraDraft, setCameraDraft] = useState(NO_CAMERA_DRAFT);
  const [view, setView] = useState<ViewState>({ angle: 0, zoom: DEFAULT_ZOOM });
  const [fpsStore] = useState(createFpsStore);
  const [mobileNav, setMobileNav] = useState(false);
  const [resetOpen, setResetOpen] = useState(false);
  const [resetting, setResetting] = useState(false);

  useThemePreference(settings.theme);
  useLanguagePreference(settings.language);

  const navigate = useCallback(
    (next: Page, nextCategory?: Category) => {
      if (nextCategory) setCategory(nextCategory);
      setPage(next);
      setMobileNav(false);
      fpsStore.set(0);
    },
    [fpsStore],
  );
  const selectSource = useCallback(
    (next: RuntimeSource) =>
      setSource((current) =>
        selectRuntimeSource(current, next, simulation, nativeStatus),
      ),
    [simulation, nativeStatus],
  );
  const changeObsOutput = useCallback(
    (next: boolean) =>
      setObsOutput((current) =>
        selectObsOutput(current, next, source, nativeStatus),
      ),
    [source, nativeStatus],
  );
  const editCamera = useCallback(
    (field: CameraField, text: string) => {
      // The state now, which may be newer than the one on the screen.
      if (isNativeEngaged(native.getStatus())) return;
      update((s) => {
        const camera = cameraWithText(s.camera, field, text);
        return camera === s.camera ? s : { ...s, camera };
      });
      setCameraDraft((draft) => draftWithText(draft, field, text));
    },
    [native, update],
  );
  const leaveCameraField = useCallback(
    (field: CameraField) =>
      setCameraDraft((draft) => draftAfterLeaving(draft, field)),
    [],
  );
  const requestReset = useCallback(() => setResetOpen(true), []);
  const closeReset = useCallback(() => setResetOpen(false), []);
  const confirmReset = useCallback(async () => {
    setResetting(true);
    if (await reset()) setCameraDraft(NO_CAMERA_DRAFT);
    setResetting(false);
    setResetOpen(false);
  }, [reset]);

  const context = useMemo<StudioContextValue>(
    () => ({
      settings,
      updateSettings: update,
      persistence,
      loadIssue: initial.loadIssue,
      adapterKind: adapter.kind,
      settingsWritable: initial.writable,
      cameraDraft,
      editCamera,
      leaveCameraField,
      simulation,
      dispatchSimulation,
      source,
      selectSource,
      native,
      nativeStatus,
      sourceStatus,
      obsOutput,
      selectObsOutput: changeObsOutput,
      fpsStore,
      view,
      setView,
      navigate,
      requestReset,
    }),
    [
      settings,
      update,
      persistence,
      initial,
      adapter.kind,
      cameraDraft,
      editCamera,
      leaveCameraField,
      simulation,
      source,
      selectSource,
      native,
      nativeStatus,
      sourceStatus,
      obsOutput,
      changeObsOutput,
      fpsStore,
      view,
      navigate,
      requestReset,
    ],
  );

  const running = simulation.running;
  const nativeSelected = source !== "simulation";
  const route = sourceRoute(source);
  // In native mode the button stops a live session, retries an unconfirmed
  // end, or ends a session whose state is uncertain; otherwise it starts a
  // new session.
  const nativeStopAction =
    canStopNative(nativeStatus) || nativeStatus.busy === "stop";
  // A camera is never started with values other than the ones on the screen.
  const cameraInputInvalid =
    isCameraSource(source) &&
    !nativeStopAction &&
    !isCameraDraftValid(cameraDraft);
  const sourceKey = sourceLabelKey(source);
  const status = persistenceStatus(persistence, adapter.kind);
  // Until something is saved, an unusable settings file stays visible here.
  const statusKey =
    initial.loadIssue && persistence.kind === "defaults"
      ? loadIssueMessageKey(initial.loadIssue.code)
      : status.key;
  const statusDot =
    initial.loadIssue && persistence.kind === "defaults"
      ? "dot warning"
      : TONE_DOT_CLASS[status.tone];
  const description =
    page === "settings" && adapter.kind === "browserMock"
      ? "settingsDescBrowser"
      : PAGE_DESCRIPTIONS[page];

  return (
    <StudioContext.Provider value={context}>
      <div className="shell">
        <aside className={"sidebar " + (mobileNav ? "mobile-open" : "")}>
          <div className="brand">
            <div className="logo" aria-hidden="true">
              <span />
              <span />
              <span />
            </div>
            <div>
              <strong>LVK Studio</strong>
              <small>Local Virtual Kit</small>
            </div>
          </div>
          <nav className="nav-group" aria-label={t("workspace")}>
            <span className="nav-label">{t("workspace")}</span>
            {WORKSPACE_PAGES.map(([id, Icon]) => (
              <button
                type="button"
                key={id}
                className={"nav-item " + (page === id ? "selected" : "")}
                onClick={() => navigate(id)}
                aria-current={page === id ? "page" : undefined}
              >
                <Icon size={18} />
                <span>{t(id)}</span>
              </button>
            ))}
          </nav>
          <div className="nav-group">
            <span className="nav-label">{t("preferences")}</span>
            <button
              type="button"
              className={"nav-item " + (page === "settings" ? "selected" : "")}
              onClick={() => navigate("settings")}
              aria-current={page === "settings" ? "page" : undefined}
            >
              <Settings2 size={18} />
              {t("settings")}
            </button>
          </div>
          <div className="sidebar-bottom">
            <div className="local-status">
              <Shield size={17} />
              <div>
                <strong>{t(sourceKey)}</strong>
                <small>{t("offline")}</small>
              </div>
            </div>
            <button
              type="button"
              className="nav-item"
              onClick={() => navigate("settings", "about")}
            >
              <CircleHelp size={17} />
              {t("about")}
            </button>
            <div className="version">
              <span>LVK</span>
              <span>{t("versionTag", { version: __APP_VERSION__ })}</span>
            </div>
          </div>
        </aside>
        <main className="main">
          <header className="topbar">
            <div className="breadcrumbs">
              <button
                type="button"
                className="mobile-menu"
                aria-label={t("menu")}
                aria-expanded={mobileNav}
                onClick={() => setMobileNav((open) => !open)}
              >
                <PanelLeft size={20} />
              </button>
              <span className="crumb-root">LVK Studio</span>
              <span className="slash">/</span>
              <strong>{t(page)}</strong>
              <span className="prototype-tag">{t("previewBuild")}</span>
            </div>
            <div className="top-actions">
              {nativeSelected ? (
                <>
                  <span className="status-inline">
                    <span
                      className={TONE_DOT_CLASS[nativeTone(sourceStatus)]}
                    />
                    {t(nativeStatusKey(sourceStatus))}
                  </span>
                  <Button
                    variant={nativeStopAction ? "destructive" : "default"}
                    disabled={
                      nativeStatus.busy !== null ||
                      (!nativeStopAction &&
                        (route === null ||
                          cameraInputInvalid ||
                          !canStartNative(nativeStatus, route)))
                    }
                    onClick={() => {
                      if (nativeStopAction) void native.stop();
                      else if (route !== null) {
                        void native.start(route, obsOutput, settings.camera);
                      }
                    }}
                  >
                    {nativeStopAction ? (
                      <Square size={14} fill="currentColor" />
                    ) : (
                      <Play size={15} fill="currentColor" />
                    )}
                    {nativeStopAction
                      ? t("nativeStop")
                      : t(
                          isCameraSource(source)
                            ? "nativeCameraStart"
                            : "nativeStart",
                        )}
                  </Button>
                </>
              ) : (
                <>
                  <span className="status-inline">
                    <span className={"dot " + (running ? "green" : "")} />
                    {t(running ? "running" : "idle")}
                  </span>
                  <Button
                    variant={running ? "destructive" : "default"}
                    disabled={
                      !running && !canStartSimulation(simulation, nativeStatus)
                    }
                    onClick={() =>
                      dispatchSimulation({ type: running ? "stop" : "start" })
                    }
                  >
                    {running ? (
                      <Square size={14} fill="currentColor" />
                    ) : (
                      <Play size={15} fill="currentColor" />
                    )}
                    {t(running ? "stop" : "start")}
                  </Button>
                </>
              )}
            </div>
          </header>
          {cameraInputInvalid && (
            <div className="notice warning start-blocked" role="status">
              <TriangleAlert size={16} />
              <span>{t("cameraInputBlocksStart")}</span>
              {!(page === "settings" && category === "camera") && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => navigate("settings", "camera")}
                >
                  {t("cameraOpenSettings")}
                </Button>
              )}
            </div>
          )}
          <div className="main-scroll">
            <div className="page-heading">
              <div>
                <h1>{t(page === "settings" ? "settingsTitle" : page)}</h1>
                <p>{t(description)}</p>
              </div>
              {page === "studio" && (
                <span className="local-chip">
                  <Shield size={15} />
                  {t(sourceKey)}
                </span>
              )}
            </div>
            {page === "settings" ? (
              <SettingsPage category={category} onCategory={setCategory} />
            ) : (
              <Workspace page={page} />
            )}
          </div>
          <footer className="statusbar">
            <div title={status.detailKey ? t(status.detailKey) : undefined}>
              <span className={statusDot} />
              {t(statusKey)}
              <span className="footer-divider" />
              Native Core:{" "}
              {t(
                nativeStatus.available
                  ? nativeStatusKey(nativeStatus)
                  : "notConnected",
              )}
            </div>
            <div>
              <span>{t(sourceKey)}</span>
              <span className="footer-divider" />
              <span>
                {t(
                  adapter.kind === "tauri" ? "runtimeTauri" : "runtimeBrowser",
                )}
              </span>
            </div>
          </footer>
        </main>
        {resetOpen && (
          <ResetDialog
            busy={resetting}
            locked={running || isNativeEngaged(nativeStatus)}
            onCancel={closeReset}
            onConfirm={() => void confirmReset()}
          />
        )}
        {closeGuard.failure && (
          <CloseFailedDialog
            code={closeGuard.failure}
            busy={closeGuard.busy}
            onKeepOpen={closeGuard.keepOpen}
            onCloseAnyway={closeGuard.closeWithoutSaving}
          />
        )}
        {closeGuard.cleanupUnconfirmed && (
          <NativeCleanupDialog
            busy={closeGuard.busy}
            onKeepOpen={closeGuard.keepOpen}
            onRetry={closeGuard.retryClose}
          />
        )}
      </div>
    </StudioContext.Provider>
  );
}
