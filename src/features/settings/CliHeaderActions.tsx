import ArrowUp from "lucide-react/dist/esm/icons/arrow-up";
import BookOpen from "lucide-react/dist/esm/icons/book-open";
import Download from "lucide-react/dist/esm/icons/download";
import Check from "lucide-react/dist/esm/icons/check";
import RefreshCw from "lucide-react/dist/esm/icons/refresh-cw";
import { useTranslation } from "react-i18next";
import { ActionFeedbackIcon, useRunningFeedback } from "@/components/base/action-feedback";
import { Button } from "@/components/base/buttons/button";
import type { CliVersionStatus } from "@/lib/ipc";
import { openExternal } from "@/lib/platform";
import { cx } from "@/utils/cx";
import { ENGINE_DOCS_URLS, type EngineId } from "./providers";
import { requestCliLifecycle } from "./CliLifecycleDialogHost";
import {
  cliProgressMegabytes,
  cliProgressPercent,
  useCliRunProgress,
  useCliVersionStatus,
} from "./useCliVersionStatus";
import { dismissCliLifecycle, useCliLifecycle } from "./cliLifecycle";
import { useChatStore } from "@/features/chat/store";

/**
 * CLI 管理 page-header cluster: icon-only docs and refresh buttons flanking
 * a single segmented pill — the left segment carries the version status
 * (checking / not installed / local version + ✓ or ↑), the right segment is
 * the one-click download/update button naming the target version (↓ 下载
 * x.y.z / ↑ 更新至 x.y.z). One click starts it; while it runs, the same
 * segment shows 下载中 / 更新中 with the percentage and a fill when the
 * download reports its size, or the megabytes fetched so far when it does
 * not (npm). A failure opens the install dialog with the
 * reason and the log. One piece of information (current → target) reads as
 * one control, and every element shares the small-button 32px height. While
 * that install / update still carries a red dot elsewhere (composer menu,
 * account menu, settings rail), 先不提醒 next to the pill dismisses it — an
 * update until a newer version than this one.
 *
 * Version data comes from the shared store (useCliVersionStatus) — probes run
 * on mount and the refresh button only, so opening settings never blocks on
 * the registry request.
 */
export function CliHeaderActions({ engine }: { engine: EngineId }) {
  const { t } = useTranslation();
  const { status, loading, error, updating, refresh } = useCliVersionStatus(engine);
  const progress = useCliRunProgress(engine);
  const engines = useChatStore((s) => s.engines);
  const lifecycleState = useCliLifecycle(engines)[engine];
  // Store-driven: the probe also runs on mount, and the button should read as
  // busy whenever one is in flight, whoever started it.
  const refreshFeedback = useRunningFeedback(loading || updating);

  return (
    <div className="flex min-w-0 shrink-0 items-center gap-2" title={error ?? undefined}>
      <Button
        iconOnly
        size="small"
        variant="ghost"
        leadingIcon={BookOpen}
        aria-label={t("settings.cliDocs")}
        onClick={() => openExternal(ENGINE_DOCS_URLS[engine])}
      />
      <Button
        iconOnly
        size="small"
        variant="ghost"
        aria-label={t("settings.cliRefresh")}
        disabled={loading || updating}
        onClick={refresh}
      >
        <ActionFeedbackIcon
          icon={RefreshCw}
          feedback={refreshFeedback}
          spin
          iconClassName="size-[18px]"
        />
      </Button>
      <span className="inline-flex h-8 shrink-0 items-stretch overflow-hidden rounded-lg border border-border-button-default bg-background-primary-default shadow-xs">
        <VersionStatusSegment status={status} error={error} />
        <LifecycleButton
          status={status}
          loading={loading}
          updating={updating}
          percent={cliProgressPercent(progress)}
          megabytes={cliProgressMegabytes(progress)}
          onBegin={() => requestCliLifecycle(engine)}
        />
      </span>
      {lifecycleState?.attention && !updating && (
        <Button
          size="small"
          variant="ghost"
          title={
            lifecycleState.kind === "install"
              ? t("settings.cliDismissInstallTitle")
              : t("settings.cliDismissUpdateTitle", { version: lifecycleState.version ?? "" })
          }
          onClick={() => dismissCliLifecycle(engine, lifecycleState)}
        >
          {t("settings.cliDismissAttention")}
        </Button>
      )}
    </div>
  );
}

/** Left pill segment: probe state — checking / failed / not installed / version. */
function VersionStatusSegment({
  status,
  error,
}: {
  status: CliVersionStatus | null;
  error: string | null;
}) {
  return (
    <span
      className={cx(
        "inline-flex items-center gap-1.5 px-2.5 text-[13px]",
        status === null && error
          ? "bg-background-tertiary-warning text-text-warning-primary"
          : "bg-background-tertiary-default text-text-secondary",
      )}
    >
      <VersionStatusLabel status={status} error={error} />
    </span>
  );
}

function VersionStatusLabel({
  status,
  error,
}: {
  status: CliVersionStatus | null;
  error: string | null;
}) {
  const { t } = useTranslation();
  if (status === null) {
    return <>{error ? t("settings.cliVersionCheckFailed") : t("settings.cliVersionChecking")}</>;
  }
  if (!status.installed) return <>{t("settings.cliVersionNotInstalled")}</>;
  if (!status.localVersion) return null;
  return (
    <>
      <VersionStatusIcon status={status} />
      {t("settings.cliVersionLabel", { version: status.localVersion })}
    </>
  );
}

/** ↑ when an update exists, ✓ when the local version matches the registry. */
function VersionStatusIcon({ status }: { status: CliVersionStatus }) {
  const { t } = useTranslation();
  if (status.updateAvailable) {
    return <ArrowUp className="size-3.5 text-text-warning-primary" aria-hidden />;
  }
  if (status.latestVersion) {
    return (
      <Check
        className="size-3.5 text-state-success-text"
        aria-label={t("settings.cliVersionUpToDate")}
      />
    );
  }
  return null;
}

/** Right pill segment: the one-click download/update button naming the target
 *  version; while a run is going, its progress. */
function LifecycleButton({
  status,
  loading,
  updating,
  percent,
  megabytes,
  onBegin,
}: {
  status: CliVersionStatus | null;
  loading: boolean;
  updating: boolean;
  /** Download percentage of the running install, when its size is known. */
  percent: number | null;
  /** Megabytes fetched so far, when the size is not known (npm). */
  megabytes: string | null;
  onBegin: () => void;
}) {
  // No lifecycle action when the engine has no install channel (an install
  // of it the user made), and no segment while the status is still unknown
  // or nothing needs doing — unless a run is going.
  if (status === null || status.updateKind === null) return null;
  if (!updating && status.installed && !status.updateAvailable) return null;
  const fill = updating && percent !== null;
  return (
    <button
      type="button"
      className={cx(
        "relative inline-flex items-center px-2.5 text-[13px] font-medium",
        "bg-button-primary text-text-white",
        updating ? "cursor-default" : "cursor-pointer",
        "disabled:cursor-not-allowed disabled:text-button-primary-disabled-foreground",
      )}
      // A probe in flight may still change what the button would do; a run
      // in flight ignores clicks but keeps its progress readable.
      disabled={loading && !updating}
      aria-busy={updating || undefined}
      onClick={updating ? undefined : onBegin}
    >
      {fill && (
        <span
          aria-hidden
          className="pointer-events-none absolute inset-y-0 left-0 bg-white/20 transition-[width] duration-150 ease-out"
          style={{ width: `${percent}%` }}
        />
      )}
      <span className="relative inline-flex items-center gap-1 tabular-nums">
        <LifecycleContent
          status={status}
          updating={updating}
          percent={percent}
          megabytes={megabytes}
        />
      </span>
    </button>
  );
}

function LifecycleContent({
  status,
  updating,
  percent,
  megabytes,
}: {
  status: CliVersionStatus;
  updating: boolean;
  percent: number | null;
  megabytes: string | null;
}) {
  const { t } = useTranslation();
  const install = !status.installed;
  if (updating) {
    if (percent !== null) {
      return (
        <>
          {t(install ? "settings.cliDownloadingPercent" : "settings.cliUpdatingPercent", {
            percent,
          })}
        </>
      );
    }
    if (megabytes !== null) {
      return (
        <>{t(install ? "settings.cliDownloadingMb" : "settings.cliUpdatingMb", { mb: megabytes })}</>
      );
    }
    return <>{t(install ? "settings.cliDownloading" : "settings.cliUpdating")}</>;
  }
  if (install) {
    return (
      <>
        <Download className="size-3.5" aria-hidden />
        {status.latestVersion
          ? t("settings.cliDownloadVersion", { version: status.latestVersion })
          : t("settings.cliDownload")}
      </>
    );
  }
  return (
    <>
      <ArrowUp className="size-3.5" aria-hidden />
      {t("settings.cliUpdateTo", { version: status.latestVersion ?? "" })}
    </>
  );
}
