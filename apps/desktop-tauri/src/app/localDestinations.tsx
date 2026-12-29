import { ClipboardCopy, ExternalLink } from "lucide-react";
import { useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "../components/ui/button";
import {
  PREVIEW_URLS,
  type PreviewDestination,
  type PreviewOpening,
} from "../runtime/localPreview";
import { OBS_MOTION_ENDPOINT } from "../runtime/obsOutput";
import type { DiagnosticsCopy } from "./diagnosticsCopy";
import { copyResultKey, openResultKey } from "./status";

/** Text to copy by hand, whether or not the buttons next to it work. */
export function CopyText({ children }: { children: string }) {
  return <code className="copy-text">{children}</code>;
}

function CopyButton({
  text,
  label,
  copy,
}: {
  text: string;
  label: string;
  copy: DiagnosticsCopy;
}) {
  const { t } = useTranslation();
  return (
    <Button
      variant="outline"
      size="sm"
      aria-label={label}
      onClick={() => void copy.copy(text)}
    >
      <ClipboardCopy size={14} />
      {t("copyAddress")}
    </Button>
  );
}

/** What came of copying `text`. It is over once another text was copied. */
function CopyStatus({ text, copy }: { text: string; copy: DiagnosticsCopy }) {
  const { t } = useTranslation();
  const feedback = useSyncExternalStore(
    copy.subscribe,
    copy.getFeedback,
    copy.getFeedback,
  );
  return (
    <p className="copy-status muted small" role="status">
      {feedback?.text === text && t(copyResultKey(feedback.result))}
    </p>
  );
}

const nothing = () => () => {};
const noResult = () => null;

const PAGE_LABELS = {
  setup: { copy: "copySetupUrl", open: "openSetupUrl" },
  obs: { copy: "copyObsUrl", open: "openObsUrl" },
} as const satisfies Record<PreviewDestination, unknown>;

/** The address of a Web Preview page, to be copied or opened. */
export function PreviewPage({
  destination,
  copy,
  opening,
}: {
  destination: PreviewDestination;
  copy: DiagnosticsCopy;
  /** Null outside the desktop app, which alone can open the page. */
  opening: PreviewOpening | null;
}) {
  const { t } = useTranslation();
  const result = useSyncExternalStore(
    opening?.subscribe ?? nothing,
    opening?.getResult ?? noResult,
    opening?.getResult ?? noResult,
  );
  const url = PREVIEW_URLS[destination];
  const labels = PAGE_LABELS[destination];
  return (
    <>
      <CopyText>{url}</CopyText>
      <div className="copy-actions">
        <CopyButton text={url} label={t(labels.copy)} copy={copy} />
        <Button
          variant="outline"
          size="sm"
          aria-label={t(labels.open)}
          disabled={!opening}
          onClick={() => void opening?.open()}
        >
          <ExternalLink size={14} />
          {t("openAddress")}
        </Button>
      </div>
      <CopyStatus text={url} copy={copy} />
      <p className="copy-status muted small" role="status">
        {result && t(openResultKey(result))}
      </p>
    </>
  );
}

/** The address of the motion data. It is no page, so it can only be copied. */
export function MotionEndpoint({ copy }: { copy: DiagnosticsCopy }) {
  const { t } = useTranslation();
  return (
    <>
      <CopyText>{OBS_MOTION_ENDPOINT}</CopyText>
      <div className="copy-actions">
        <CopyButton
          text={OBS_MOTION_ENDPOINT}
          label={t("copyMotionEndpoint")}
          copy={copy}
        />
      </div>
      <CopyStatus text={OBS_MOTION_ENDPOINT} copy={copy} />
    </>
  );
}
