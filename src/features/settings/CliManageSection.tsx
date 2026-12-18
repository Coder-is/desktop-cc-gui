import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import ArrowUpCircle from "lucide-react/dist/esm/icons/circle-arrow-up";
import BookOpen from "lucide-react/dist/esm/icons/book-open";
import Check from "lucide-react/dist/esm/icons/check";
import ChevronRight from "lucide-react/dist/esm/icons/chevron-right";
import Copy from "lucide-react/dist/esm/icons/copy";
import Download from "lucide-react/dist/esm/icons/download";
import FolderOpen from "lucide-react/dist/esm/icons/folder-open";
import Loader2 from "lucide-react/dist/esm/icons/loader-2";
import RefreshCw from "lucide-react/dist/esm/icons/refresh-cw";
import TriangleAlert from "lucide-react/dist/esm/icons/triangle-alert";
import X from "lucide-react/dist/esm/icons/x";
import { ActionFeedbackIcon, useRunningFeedback } from "@/components/base/action-feedback";
import { Button } from "@/components/base/buttons/button";
import { Switch } from "@/components/base/switch/switch";
import { Collapsible } from "@/components/application/collapsible/collapsible";
import { SettingsCard } from "@/components/application/settings/settings-rows";
import { ConfirmDialog } from "@/components/dialogs";
import { EngineIcon } from "@/components/foundations/icons/engine-icon";
import { CLI_DISPLAY_NAMES } from "@/components/foundations/icons/engine-brands";
import { useChatStore } from "@/features/chat/store";
import { useCopied } from "@/hooks/use-copied";
import { errorText } from "@/lib/errors";
import { orderByStoredKeys, useCliNavOrder } from "@/lib/cli-nav-order";
import {
  ipc,
  type CliInstallReport,
  type CliInstallation,
  type CliVersionStatus,
  type EngineInfo,
} from "@/lib/ipc";
import { isWeb, openExternal } from "@/lib/platform";
import { cx } from "@/utils/cx";
import { requestCliLifecycle } from "./CliLifecycleDialogHost";
import {
  batchUpgradeEngines,
  checkAllClis,
  dismissUpgradeSummary,
  upgradeAllClis,
  useCliOverview,
  watchOverviewRuns,
  type OverviewEntry,
  type UpgradeBatch,
  type UpgradeOutcome,
} from "./cliOverview";
import { ENGINE_DOCS_URLS, ENGINE_IDS, notifyCliConfigChanged, type EngineId } from "./providers";
import {
  cliProgressMegabytes,
  cliProgressPercent,
  cliShortVersion as shortVersion,
  useCliRunProgress,
  useCliVersionStatuses,
} from "./useCliVersionStatus";

/**
 * 设置 → CLI 管理 → 全部 CLI: one row per CLI with the copy the app runs, its
 * source, version and the one-click download / upgrade; every other copy
 * found on the machine folds out under 「另有 N 处安装」 with its version,
 * whether it runs, and how to remove it (never done by the app). The page
 * header carries 上次检查, 检查更新 and 全部升级.
 *
 * Probing (`--version` of every copy) happens when the page opens and on
 * 检查更新 only (cliOverview.ts). Downloads and upgrades go through the same
 * one-click flow as the CLI pages' headers (requestCliLifecycle), so the
 * row's button shows the progress; when the update would land beside the
 * copy in use instead of replacing it, the page says so first.
 */

/** Settings page key (`?page=cliManage`). */
export const CLI_MANAGE_PAGE = "cliManage";

/** Longest the enable switch waits for the engine list after a toggle. */
const TOGGLE_SETTLE_MS = 5000;

/** Engines in the user's CLI order (the rail's drag order). */
function useCliOrder(): EngineId[] {
  const stored = useCliNavOrder();
  return useMemo(
    () =>
      orderByStoredKeys(
        ENGINE_IDS.map((engine) => ({ key: `cli:${engine}`, engine })),
        stored,
      ).map((item) => item.engine),
    [stored],
  );
}

function engineInfoMap(engines: readonly EngineInfo[]): Map<string, EngineInfo> {
  return new Map(engines.map((engine) => [engine.id, engine]));
}

/** Numeric x.y.z of a `--version` line ("codex-cli 0.171.0" → [0,171,0]). */
export function versionTuple(text: string | null | undefined): number[] | null {
  const match = text?.match(/(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  if (!match) return null;
  return [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)];
}

function compareVersions(a: number[], b: number[]): number {
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] - b[index];
  }
  return 0;
}

function hhmm(at: number): string {
  const date = new Date(at);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** An update that would not replace the copy in use, worth a word first. */
function elsewhere(report: CliInstallReport | null | undefined) {
  const target = report?.updateTarget;
  return target && !target.inPlace && target.dir ? target : null;
}

// ---- header ---------------------------------------------------------------

export function CliManageHeaderActions() {
  const { t } = useTranslation();
  const order = useCliOrder();
  const overview = useCliOverview();
  const statuses = useCliVersionStatuses();
  const engines = useChatStore((s) => s.engines);
  const checkFeedback = useRunningFeedback(overview.checking);
  const [confirming, setConfirming] = useState<EngineId[] | null>(null);
  const infos = useMemo(() => engineInfoMap(engines), [engines]);
  const targets = useMemo(
    () => batchUpgradeEngines(order, statuses, (engine) => infos.get(engine)?.enabled === true),
    [order, statuses, infos],
  );
  const batch = overview.batch;
  const batchRunning = batch !== null && !batch.done;

  const startAll = () => {
    const caveats = targets.filter((engine) => elsewhere(overview.entries[engine]?.report));
    if (caveats.length > 0) setConfirming(caveats);
    else void upgradeAllClis(targets);
  };

  return (
    <div className="flex min-w-0 shrink-0 items-center gap-2">
      {overview.checkedAt !== null && (
        <span className="hidden whitespace-nowrap text-body-2-regular text-text-tertiary sm:inline">
          {t("cliManage.lastChecked", { time: hhmm(overview.checkedAt) })}
        </span>
      )}
      {!isWeb && (
        <Button
          size="small"
          variant="secondary"
          title={t("cliManage.upgradeAllHint")}
          disabled={batchRunning || overview.checking || targets.length === 0}
          aria-busy={batchRunning || undefined}
          onClick={startAll}
        >
          <span className="inline-flex items-center gap-1.5">
            {batchRunning ? (
              <Loader2 className="size-3.5 animate-spin" aria-hidden />
            ) : (
              <ArrowUpCircle className="size-3.5" aria-hidden />
            )}
            {batchRunning
              ? t("cliManage.upgradeAllRunning", {
                  // 1-based position of the CLI running now.
                  done: Math.min(Object.keys(batch.results).length + 1, batch.engines.length),
                  total: batch.engines.length,
                })
              : targets.length > 0
                ? t("cliManage.upgradeAll", { count: targets.length })
                : t("cliManage.upgradeAllNone")}
          </span>
        </Button>
      )}
      <Button
        size="small"
        variant="secondary"
        disabled={overview.checking}
        onClick={() => void checkAllClis(order, { force: true })}
      >
        <span className="inline-flex items-center gap-1.5">
          <ActionFeedbackIcon icon={RefreshCw} feedback={checkFeedback} spin iconClassName="size-3.5" />
          {t("cliManage.checkUpdates")}
        </span>
      </Button>
      {confirming && (
        <ConfirmDialog
          message={t("cliManage.confirmAllTitle", { count: confirming.length })}
          confirmLabel={t("cliManage.confirmUpgradeAll")}
          onCancel={() => setConfirming(null)}
          onConfirm={() => {
            setConfirming(null);
            void upgradeAllClis(targets);
          }}
        >
          <ul className="mt-3 flex flex-col gap-3">
            {confirming.map((engine) => (
              <li key={engine} className="flex flex-col gap-1">
                <span className="text-body-2-medium text-text-primary">
                  {CLI_DISPLAY_NAMES[engine]}
                </span>
                <ElsewhereDetails report={overview.entries[engine]?.report ?? null} />
              </li>
            ))}
          </ul>
        </ConfirmDialog>
      )}
    </div>
  );
}

/** Where the update goes, the copy in use, and what the command line runs
 *  afterwards. */
function ElsewhereDetails({ report }: { report: CliInstallReport | null }) {
  const { t } = useTranslation();
  const target = elsewhere(report);
  if (!report || !target) return null;
  const outcome =
    target.takesEffect === true
      ? "cliManage.confirmSwitches"
      : target.takesEffect === false
        ? "cliManage.confirmStays"
        : "cliManage.confirmUnknown";
  return (
    <div className="flex flex-col gap-1 text-body-2-regular text-text-secondary">
      <p className="break-all">
        {t("cliManage.confirmTarget", { dir: target.dir })}
      </p>
      {report.activePath && (
        <p className="break-all">{t("cliManage.confirmActive", { path: report.activePath })}</p>
      )}
      <p className={target.takesEffect === false ? "text-text-warning-primary" : undefined}>
        {t(outcome)}
      </p>
    </div>
  );
}

// ---- page -------------------------------------------------------------------

export function CliManageSection() {
  const { t } = useTranslation();
  const order = useCliOrder();
  const overview = useCliOverview();
  const statuses = useCliVersionStatuses();
  const engines = useChatStore((s) => s.engines);
  const infos = useMemo(() => engineInfoMap(engines), [engines]);
  const [confirming, setConfirming] = useState<EngineId | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  /** Switch state while a toggle is saving and until the engine list says
   *  the same (the chat store re-reads it after the change event). */
  const [pendingEnabled, setPendingEnabled] = useState<Partial<Record<EngineId, boolean>>>({});

  // Opening the page probes every CLI (a check from the last few minutes is
  // reused); the order is the one from the first render on purpose.
  useEffect(() => {
    void checkAllClis(order);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // While the page is open, a finished install / update re-checks its CLI.
  useEffect(() => watchOverviewRuns(), []);
  // Drop optimistic switch states the engine list has caught up with.
  useEffect(() => {
    setPendingEnabled((pending) => {
      const next = { ...pending };
      let changed = false;
      for (const [engine, value] of Object.entries(pending)) {
        if (infos.get(engine)?.enabled === value) {
          delete next[engine as EngineId];
          changed = true;
        }
      }
      return changed ? next : pending;
    });
  }, [infos]);

  const toggle = async (engine: EngineId, on: boolean) => {
    const settle = () =>
      setPendingEnabled((pending) => {
        if (!(engine in pending)) return pending;
        const next = { ...pending };
        delete next[engine];
        return next;
      });
    setPendingEnabled((pending) => ({ ...pending, [engine]: on }));
    try {
      await ipc.setEngineEnabled(engine, on);
      notifyCliConfigChanged();
      // The engine list normally catches up first (effect above); if its
      // re-read fails, stop holding the switch anyway.
      setTimeout(settle, TOGGLE_SETTLE_MS);
    } catch (e) {
      settle();
      setNotice(
        t("cliManage.toggleFailed", { name: CLI_DISPLAY_NAMES[engine], error: errorText(e) }),
      );
    }
  };

  const upgrade = (engine: EngineId) => {
    if (elsewhere(overview.entries[engine]?.report)) setConfirming(engine);
    else requestCliLifecycle(engine);
  };

  const reveal = (path: string) => {
    ipc.revealInFileManager(path).catch((e: unknown) => {
      setNotice(t("cliManage.revealFailed", { error: errorText(e) }));
    });
  };

  return (
    <div className="flex w-full flex-col gap-3">
      {isWeb && (
        <p className="px-1 text-body-2-regular text-text-secondary">{t("cliManage.webReadOnly")}</p>
      )}
      {overview.batch?.done && <BatchSummary batch={overview.batch} />}
      {notice && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-2lg px-3 py-2 text-body-2-regular text-text-error-primary"
        >
          <span className="min-w-0 flex-1 break-words">{notice}</span>
          <button
            type="button"
            className="shrink-0 cursor-pointer text-foreground-icon-secondary hover:text-text-primary"
            aria-label={t("cliManage.summaryDismiss")}
            title={t("cliManage.summaryDismiss")}
            onClick={() => setNotice(null)}
          >
            <X className="size-4" aria-hidden />
          </button>
        </div>
      )}
      <div
        aria-hidden
        className="flex items-center gap-3 px-3 pr-3 text-caption-1-regular text-text-tertiary"
      >
        <span className="min-w-0 flex-1 pl-10">{t("cliManage.columnCli")}</span>
        <span className="w-[120px] shrink-0 text-right">{t("cliManage.columnVersion")}</span>
        {!isWeb && <span className="w-[152px] shrink-0" />}
        <span className="w-10 shrink-0 text-center">{t("cliManage.columnEnabled")}</span>
      </div>
      <SettingsCard>
        {order.map((engine) => {
          const info = infos.get(engine);
          const pending = pendingEnabled[engine];
          return (
            <CliManageRow
              key={engine}
              engine={engine}
              entry={overview.entries[engine]}
              status={statuses.get(engine)?.status ?? overview.entries[engine]?.report?.status ?? null}
              updating={statuses.get(engine)?.updating === true}
              batch={overview.batch}
              enabled={pending ?? info?.enabled ?? null}
              toggleBusy={pending !== undefined}
              onToggle={(on) => void toggle(engine, on)}
              onUpgrade={() => upgrade(engine)}
              onReveal={reveal}
            />
          );
        })}
      </SettingsCard>
      {confirming && (
        <ConfirmDialog
          message={t("cliManage.confirmTitle", { name: CLI_DISPLAY_NAMES[confirming] })}
          confirmLabel={t("cliManage.confirmUpgrade")}
          onCancel={() => setConfirming(null)}
          onConfirm={() => {
            const engine = confirming;
            setConfirming(null);
            requestCliLifecycle(engine);
          }}
        >
          <div className="mt-3">
            <ElsewhereDetails report={overview.entries[confirming]?.report ?? null} />
          </div>
        </ConfirmDialog>
      )}
    </div>
  );
}

function BatchSummary({ batch }: { batch: UpgradeBatch }) {
  const { t } = useTranslation();
  const named = (outcome: UpgradeOutcome) => {
    const engines = batch.engines.filter((engine) => batch.results[engine] === outcome);
    return {
      count: engines.length,
      names: engines.map((engine) => CLI_DISPLAY_NAMES[engine]).join(t("cliManage.listSeparator")),
    };
  };
  const failed = named("failed");
  const skipped = named("skipped");
  const stale = named("stale");
  const trouble = failed.count + skipped.count + stale.count > 0;
  return (
    <div
      role={trouble ? "alert" : "status"}
      className="flex items-start gap-2 rounded-2xl border border-separator-border bg-background-primary-default px-3 py-2.5"
    >
      {trouble ? (
        <TriangleAlert className="mt-0.5 size-4 shrink-0 text-text-warning-primary" aria-hidden />
      ) : (
        <Check className="mt-0.5 size-4 shrink-0 text-state-success-text" aria-hidden />
      )}
      <div className="flex min-w-0 flex-1 flex-col gap-0.5 text-body-2-regular">
        <p className="text-text-primary">
          {t("cliManage.summaryOk", { count: named("ok").count })}
        </p>
        {failed.count > 0 && (
          <p className="text-text-warning-primary">
            {t("cliManage.summaryFailed", failed)}
            <span className="text-text-secondary">{t("cliManage.summaryFailedHint")}</span>
          </p>
        )}
        {stale.count > 0 && (
          <p className="text-text-warning-primary">{t("cliManage.summaryStale", stale)}</p>
        )}
        {skipped.count > 0 && (
          <p className="text-text-secondary">{t("cliManage.summarySkipped", skipped)}</p>
        )}
      </div>
      <button
        type="button"
        className="shrink-0 cursor-pointer text-foreground-icon-secondary hover:text-text-primary"
        aria-label={t("cliManage.summaryDismiss")}
        title={t("cliManage.summaryDismiss")}
        onClick={dismissUpgradeSummary}
      >
        <X className="size-4" aria-hidden />
      </button>
    </div>
  );
}

// ---- one CLI ----------------------------------------------------------------

const SOURCE_LABEL: Record<CliInstallation["source"], string> = {
  npm: "cliManage.sourceNpm",
  native: "cliManage.sourceNative",
  download: "cliManage.sourceDownload",
  custom: "cliManage.sourceCustom",
};

function Tag({ children, tone = "neutral" }: { children: ReactNode; tone?: "neutral" | "accent" }) {
  return (
    <span
      className={cx(
        "inline-flex shrink-0 items-center rounded-md px-1.5 py-0.5 text-[11px] font-medium leading-none",
        tone === "accent"
          ? "bg-button-ghost-background text-button-ghost-foreground"
          : "bg-background-tertiary-default text-text-secondary",
      )}
    >
      {children}
    </span>
  );
}

function CliManageRow({
  engine,
  entry,
  status,
  updating,
  batch,
  enabled,
  toggleBusy,
  onToggle,
  onUpgrade,
  onReveal,
}: {
  engine: EngineId;
  entry: OverviewEntry | undefined;
  status: CliVersionStatus | null;
  updating: boolean;
  batch: UpgradeBatch | null;
  /** Null until the engine list is known. */
  enabled: boolean | null;
  toggleBusy: boolean;
  onToggle: (on: boolean) => void;
  onUpgrade: () => void;
  onReveal: (path: string) => void;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const report = entry?.report ?? null;
  const name = CLI_DISPLAY_NAMES[engine];
  const installs = report?.installs ?? [];
  const others = installs.filter((install) => !install.active).length;
  const showList = installs.length > (report?.activePath ? 1 : 0);
  const disabled = enabled === false;
  const queued =
    batch !== null &&
    !batch.done &&
    batch.engines.includes(engine) &&
    batch.current !== engine &&
    batch.results[engine] === undefined;

  return (
    <div className="flex w-full flex-col border-b border-separator-border py-3 pr-3 last:border-b-0">
      <div className="flex min-w-0 items-center gap-3">
        <span className={cx("flex shrink-0", disabled && "opacity-50 grayscale")}>
          <EngineIcon engine={engine} size={28} />
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="flex min-w-0 items-center gap-1.5">
            <span
              className={cx(
                "truncate text-body-medium",
                disabled ? "text-text-tertiary" : "text-text-primary",
              )}
            >
              {name}
            </span>
            {report?.activeSource && <Tag>{t(SOURCE_LABEL[report.activeSource])}</Tag>}
            {disabled && <Tag>{t("cliManage.disabled")}</Tag>}
          </div>
          <div className="flex min-w-0 items-center gap-2">
            <PathLine entry={entry} report={report} />
            {showList && (
              <button
                type="button"
                aria-expanded={expanded}
                onClick={() => setExpanded((open) => !open)}
                title={report?.conflict ? t("cliManage.conflictTitle") : undefined}
                className={cx(
                  "inline-flex shrink-0 cursor-pointer items-center gap-0.5 rounded-md text-body-2-medium text-text-warning-primary",
                  "outline-none focus-visible:ring-2 focus-visible:ring-border-focus-ring",
                )}
              >
                {/* Versions differ or some copy does not run: say so up front. */}
                {report?.conflict && <TriangleAlert className="mr-0.5 size-3.5" aria-hidden />}
                {report?.activePath
                  ? t("cliManage.otherInstalls", { count: others })
                  : t("cliManage.foundInstalls", { count: installs.length })}
                <ChevronRight
                  className={cx(
                    "size-3.5 transition-transform duration-150 ease",
                    expanded && "rotate-90",
                  )}
                  aria-hidden
                />
              </button>
            )}
          </div>
        </div>
        <VersionCell entry={entry} status={status} />
        {!isWeb && (
          <div className="flex w-[152px] shrink-0 justify-end">
            <RowAction
              engine={engine}
              status={status}
              updating={updating}
              queued={queued}
              onUpgrade={onUpgrade}
            />
          </div>
        )}
        <div className="flex w-10 shrink-0 justify-center">
          <Switch
            size="sm"
            aria-label={t("cliManage.enableLabel", { name })}
            isSelected={enabled === true}
            isDisabled={enabled === null || toggleBusy}
            onChange={onToggle}
          />
        </div>
      </div>
      {showList && report && (
        <Collapsible open={expanded} seconds={0.2}>
          <InstallList report={report} onReveal={onReveal} />
        </Collapsible>
      )}
    </div>
  );
}

function PathLine({ entry, report }: { entry: OverviewEntry | undefined; report: CliInstallReport | null }) {
  const { t } = useTranslation();
  if (report?.activePath) {
    return (
      <span
        className="min-w-0 truncate font-mono text-caption-1-regular text-text-secondary"
        title={report.activePath}
      >
        {report.activePath}
      </span>
    );
  }
  if (!report && entry?.error) {
    return (
      <span className="truncate text-caption-1-regular text-text-error-primary" title={entry.error}>
        {t("cliManage.checkFailed")}
      </span>
    );
  }
  if (!report) {
    return (
      <span className="truncate text-caption-1-regular text-text-tertiary">
        {entry?.loading ? t("cliManage.checking") : "—"}
      </span>
    );
  }
  return (
    <span className="truncate text-caption-1-regular text-text-tertiary">
      {t("cliManage.notFound")}
    </span>
  );
}

function VersionCell({ entry, status }: { entry: OverviewEntry | undefined; status: CliVersionStatus | null }) {
  const { t } = useTranslation();
  let main: ReactNode;
  if (!status) {
    main = (
      <span className="text-text-tertiary" title={entry?.error ?? undefined}>
        {entry?.error && !entry.loading ? t("cliManage.checkFailed") : t("cliManage.checking")}
      </span>
    );
  } else if (!status.installed) {
    main = <span className="text-text-tertiary">{t("cliManage.notInstalled")}</span>;
  } else if (status.localVersion) {
    main = (
      <span className="font-mono tabular-nums text-text-primary" title={status.localVersion}>
        {shortVersion(status.localVersion)}
      </span>
    );
  } else {
    main = <span className="text-text-tertiary">{t("cliManage.versionUnknown")}</span>;
  }
  return (
    <div className="flex w-[120px] shrink-0 flex-col items-end gap-0.5 text-body-2-regular">
      {main}
      {status?.installed && status.updateAvailable && status.latestVersion && (
        <span className="max-w-full truncate text-caption-1-regular text-text-warning-primary">
          {t("cliManage.newVersion", { version: status.latestVersion })}
        </span>
      )}
    </div>
  );
}

/** Download / upgrade through the one-click flow; while it runs the same
 *  button shows the progress (with a fill when the download size is known,
 *  the megabytes fetched so far when it is not).
 *  Base `Button` + a positioned fill layer, so the button keeps the shared
 *  sizes and focus ring. */
function RowAction({
  engine,
  status,
  updating,
  queued,
  onUpgrade,
}: {
  engine: EngineId;
  status: CliVersionStatus | null;
  updating: boolean;
  queued: boolean;
  onUpgrade: () => void;
}) {
  const { t } = useTranslation();
  const progress = useCliRunProgress(engine);
  const percent = cliProgressPercent(progress);
  const megabytes = cliProgressMegabytes(progress);
  if (!status) return null;
  const install = !status.installed;
  if (updating) {
    const label =
      percent !== null
        ? t(install ? "settings.cliDownloadingPercent" : "settings.cliUpdatingPercent", { percent })
        : megabytes !== null
          ? t(install ? "settings.cliDownloadingMb" : "settings.cliUpdatingMb", { mb: megabytes })
          : t(install ? "settings.cliDownloading" : "settings.cliUpdating");
    // A run in flight ignores clicks but keeps its progress readable (the
    // header's segment does the same), so no disabled gray-out.
    return (
      <Button size="small" variant="secondary" className="relative max-w-full cursor-default" aria-busy>
        {percent !== null && (
          <span
            aria-hidden
            className="pointer-events-none absolute inset-y-0 left-0 bg-button-ghost-background transition-[width] duration-150 ease-out"
            style={{ width: `${percent}%` }}
          />
        )}
        <span className="relative tabular-nums">{label}</span>
      </Button>
    );
  }
  if (queued) {
    return (
      <Button size="small" variant="secondary" disabled>
        {t("cliManage.queued")}
      </Button>
    );
  }
  if (status.updateKind !== null && install) {
    return (
      <Button
        size="small"
        variant="secondary"
        className="max-w-full"
        leadingIcon={Download}
        onClick={() => requestCliLifecycle(engine)}
      >
        {status.latestVersion
          ? t("settings.cliDownloadVersion", { version: status.latestVersion })
          : t("settings.cliDownload")}
      </Button>
    );
  }
  if (status.updateKind !== null && status.updateAvailable) {
    return (
      <Button size="small" variant="secondary" className="max-w-full" leadingIcon={ArrowUpCircle} onClick={onUpgrade}>
        {t("cliManage.upgrade")}
      </Button>
    );
  }
  if (install) {
    return (
      <Button
        size="small"
        variant="ghost"
        className="max-w-full"
        leadingIcon={BookOpen}
        onClick={() => openExternal(ENGINE_DOCS_URLS[engine])}
      >
        {t("cliManage.installGuide")}
      </Button>
    );
  }
  return null;
}

// ---- every copy -------------------------------------------------------------

/** What to do about the copies, in one line; null when nothing needs doing. */
function adviceFor(report: CliInstallReport): { key: string; params: Record<string, string> } | null {
  if (!report.conflict) return null;
  const active = report.installs.find((install) => install.active);
  const name = CLI_DISPLAY_NAMES[report.engine] ?? report.engine;
  const others = report.installs.filter((install) => !install.active);
  if (active && active.runnable === false && others.some((install) => install.runnable === true)) {
    return { key: "cliManage.adviceActiveBroken", params: { name } };
  }
  const activeVersion = versionTuple(active?.version);
  const newest = others
    .filter((install) => install.version)
    .sort((a, b) => compareVersions(versionTuple(b.version) ?? [0, 0, 0], versionTuple(a.version) ?? [0, 0, 0]))[0];
  const newestVersion = versionTuple(newest?.version);
  if (activeVersion && newest?.version && newestVersion && compareVersions(newestVersion, activeVersion) > 0) {
    return {
      key: "cliManage.adviceActiveOlder",
      params: {
        name,
        active: shortVersion(active?.version ?? ""),
        newest: shortVersion(newest.version),
      },
    };
  }
  // One other copy reads「另一处」, several「另外 N 处」— not 「其他几处」 for a single one.
  // The count rides in `n`, not `count`, so i18next does not look for plural keys.
  return others.length === 1
    ? { key: "cliManage.adviceOtherOlder", params: {} }
    : { key: "cliManage.adviceOthersOlder", params: { n: String(others.length) } };
}

function InstallList({
  report,
  onReveal,
}: {
  report: CliInstallReport;
  onReveal: (path: string) => void;
}) {
  const { t } = useTranslation();
  const advice = adviceFor(report);
  return (
    <div className="mt-3 ml-10 flex flex-col gap-2 rounded-2lg bg-background-secondary-default px-3 py-2.5">
      {advice && (
        <p className="text-body-2-regular text-text-warning-primary">{t(advice.key, advice.params)}</p>
      )}
      <ul className="flex flex-col">
        {report.installs.map((install) => (
          <InstallItem key={install.path} install={install} onReveal={onReveal} />
        ))}
      </ul>
      <p className="text-caption-1-regular text-text-tertiary">{t("cliManage.noAutoRemove")}</p>
    </div>
  );
}

function RunState({ install }: { install: CliInstallation }) {
  const { t } = useTranslation();
  if (install.runnable === null) {
    return (
      <span className="shrink-0 text-caption-1-regular text-text-tertiary" title={t("cliManage.notProbedHint")}>
        {t("cliManage.notProbed")}
      </span>
    );
  }
  if (install.runnable) {
    return <span className="shrink-0 text-caption-1-regular text-state-success-text">{t("cliManage.runnable")}</span>;
  }
  const reason =
    install.failure === "spawn"
      ? t("cliManage.failureSpawn")
      : install.failure === "timeout"
        ? t("cliManage.failureTimeout")
        : t("cliManage.failureExit");
  return (
    <span
      className="shrink-0 text-caption-1-regular text-text-error-primary"
      title={install.detail ? `${reason}: ${install.detail}` : reason}
    >
      {t("cliManage.notRunnable")}
    </span>
  );
}

function InstallItem({
  install,
  onReveal,
}: {
  install: CliInstallation;
  onReveal: (path: string) => void;
}) {
  const { t } = useTranslation();
  const adviceKey = install.active
    ? null
    : install.uninstallCommand
      ? "cliManage.adviceCommand"
      : install.source === "download"
        ? "cliManage.adviceAppCopy"
        : "cliManage.adviceManual";
  return (
    <li
      data-install-path={install.path}
      className="flex flex-col gap-1 border-b border-separator-border py-2 first:pt-0.5 last:border-b-0 last:pb-0.5"
    >
      <div className="flex min-w-0 items-center gap-2">
        <span
          className="min-w-0 flex-1 truncate font-mono text-caption-1-regular text-text-primary"
          title={install.path}
        >
          {install.path}
        </span>
        <Tag>{t(SOURCE_LABEL[install.source])}</Tag>
        {install.active && <Tag tone="accent">{t("cliManage.activeInUse")}</Tag>}
        <span
          className="shrink-0 font-mono text-caption-1-regular tabular-nums text-text-secondary"
          title={install.version ?? undefined}
        >
          {install.version ? shortVersion(install.version) : "—"}
        </span>
        <RunState install={install} />
        {!isWeb && (
          <Button
            iconOnly
            size="xs"
            variant="ghost"
            leadingIcon={FolderOpen}
            aria-label={t("cliManage.reveal")}
            title={t("cliManage.reveal")}
            onClick={() => onReveal(install.path)}
          />
        )}
      </div>
      {!install.onSearchPath && (
        <p className="text-caption-1-regular text-text-tertiary">{t("cliManage.offSearchPath")}</p>
      )}
      {adviceKey && (
        <div className="flex min-w-0 flex-col gap-1">
          <p className="text-caption-1-regular text-text-secondary">{t(adviceKey)}</p>
          {install.uninstallCommand && <CommandLine command={install.uninstallCommand} />}
        </div>
      )}
    </li>
  );
}

function CommandLine({ command }: { command: string }) {
  const { t } = useTranslation();
  const { copied, copy } = useCopied();
  const label = copied ? t("cliManage.copied") : t("cliManage.copyCommand");
  return (
    <div className="flex min-w-0 items-center gap-1 rounded-lg bg-background-tertiary-default py-1 pr-1 pl-2">
      <code
        className="min-w-0 flex-1 truncate font-mono text-caption-1-regular text-text-primary"
        title={command}
      >
        {command}
      </code>
      <Button iconOnly size="xs" variant="ghost" aria-label={label} title={label} onClick={() => copy(command)}>
        {copied ? <Check className="size-3.5" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
      </Button>
    </div>
  );
}
