import { useEffect, useState } from "react";
import { AnimatePresence, m } from "motion/react";
import { useTranslation } from "react-i18next";
import CircleCheck from "lucide-react/dist/esm/icons/circle-check";
import Download from "lucide-react/dist/esm/icons/download";
import X from "lucide-react/dist/esm/icons/x";
import { CLI_DISPLAY_NAMES } from "@/components/foundations/icons/engine-brands";
import { CliRunProgressBar, cliRunProgressText } from "./CliRunProgress";
import {
  dismissCliRunNotice,
  openCliRunDetails,
  useCliRunDetailsAvailable,
  useCliRunNotices,
  type CliRunNotice,
} from "./cliRunActivity";
import {
  cliProgressPercent,
  cliShortVersion,
  useCliRunProgress,
  useCliVersionStatuses,
} from "./useCliVersionStatus";

/** How long the "updated to x.y.z" card stays before it goes by itself. */
export const CLI_RUN_NOTICE_MS = 6000;

/**
 * One-click CLI installs at a glance, wherever the user is: a card per
 * install / update in progress (the CLI, a bar, the downloaded amount, 详情
 * for the plan and live log, and a hide button — the run goes on either
 * way), then "已更新到 x.y.z" for a few seconds when it succeeds. Failures
 * bring up the run's dialog instead (useCliUpdateFlow), so no card for them.
 * The run itself never depends on a page staying open: the root host owns
 * it, and every entry point reads the same version store.
 */
export function CliRunToasts() {
  const statuses = useCliVersionStatuses();
  const notices = useCliRunNotices();
  const running = [...statuses].filter(([, entry]) => entry.updating).map(([engine]) => engine);
  const runningKey = running.join(",");
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set());

  // A hide lasts for that run: once the engine stops running, forget it.
  useEffect(() => {
    const active = new Set(runningKey ? runningKey.split(",") : []);
    setHidden((current) => {
      const kept = [...current].filter((engine) => active.has(engine));
      return kept.length === current.size ? current : new Set(kept);
    });
  }, [runningKey]);

  return (
    <AnimatePresence initial={false}>
      {running
        .filter((engine) => !hidden.has(engine))
        .map((engine) => (
          <RunningCard
            key={`run:${engine}`}
            engine={engine}
            install={statuses.get(engine)?.status?.installed === false}
            terminal={statuses.get(engine)?.terminal === true}
            onHide={() => setHidden((current) => new Set(current).add(engine))}
          />
        ))}
      {notices
        .filter((notice) => !running.includes(notice.engine))
        .map((notice) => (
          <DoneCard key={`done:${notice.id}`} notice={notice} />
        ))}
    </AnimatePresence>
  );
}

const CARD_MOTION = {
  initial: { opacity: 0, y: 16 },
  animate: { opacity: 1, y: 0 },
  exit: { opacity: 0, y: 16 },
  transition: { duration: 0.18 },
} as const;

const CARD_CLASS =
  "flex w-full flex-col gap-2.5 rounded-2xl border border-separator-border bg-background-primary-default p-4 shadow-xl";

function displayName(engine: string): string {
  return CLI_DISPLAY_NAMES[engine] ?? engine;
}

function CloseButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      title={label}
      className="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-foreground-icon-secondary transition-colors hover:bg-background-secondary-hover hover:text-foreground-icon-primary"
    >
      <X className="size-4" aria-hidden />
    </button>
  );
}

function RunningCard({
  engine,
  install,
  terminal,
  onHide,
}: {
  engine: string;
  install: boolean;
  terminal: boolean;
  onHide: () => void;
}) {
  const { t } = useTranslation();
  const progress = useCliRunProgress(engine);
  const canOpen = useCliRunDetailsAvailable(engine);
  const name = displayName(engine);
  const detail = terminal
    ? t("settings.cliRunInTerminal")
    : cliProgressPercent(progress) === 100
      ? t("settings.cliRunFinishing")
      : (cliRunProgressText(t, progress) ?? t("settings.cliRunPreparing"));
  return (
    <m.div {...CARD_MOTION} role="status" aria-live="polite" className={CARD_CLASS}>
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <Download className="size-[18px] shrink-0 text-foreground-icon-secondary" aria-hidden />
          <p className="truncate text-body-medium text-text-primary">
            {t(install ? "settings.cliRunInstalling" : "settings.cliRunUpdating", { name })}
          </p>
        </div>
        <CloseButton label={t("settings.cliRunHide")} onClick={onHide} />
      </div>
      <CliRunProgressBar progress={terminal ? null : progress} />
      <div className="flex items-center justify-between gap-3">
        <p className="min-w-0 truncate text-caption-1-regular text-text-secondary tabular-nums">
          {detail}
        </p>
        {canOpen && (
          <button
            type="button"
            onClick={() => openCliRunDetails(engine)}
            className="shrink-0 cursor-pointer text-caption-1-medium text-text-brand-secondary hover:underline"
          >
            {t("settings.cliRunDetails")}
          </button>
        )}
      </div>
      <p className="text-caption-1-regular text-text-tertiary">{t("settings.cliRunBackgroundHint")}</p>
    </m.div>
  );
}

function DoneCard({ notice }: { notice: CliRunNotice }) {
  const { t } = useTranslation();
  const { id } = notice;
  useEffect(() => {
    const timer = setTimeout(() => dismissCliRunNotice(id), CLI_RUN_NOTICE_MS);
    return () => clearTimeout(timer);
  }, [id]);
  const name = displayName(notice.engine);
  const message = notice.version
    ? t(notice.install ? "settings.cliRunInstalledVersion" : "settings.cliRunUpdatedVersion", {
        name,
        version: cliShortVersion(notice.version),
      })
    : t(notice.install ? "settings.cliRunInstalled" : "settings.cliRunUpdated", { name });
  return (
    <m.div {...CARD_MOTION} role="status" aria-live="polite" className={CARD_CLASS}>
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <CircleCheck className="size-[18px] shrink-0 text-state-success-text" aria-hidden />
          <p className="text-body-medium text-text-primary">{message}</p>
        </div>
        <CloseButton label={t("settings.cliUpdateClose")} onClick={() => dismissCliRunNotice(id)} />
      </div>
    </m.div>
  );
}
