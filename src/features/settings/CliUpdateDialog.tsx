import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router-dom";
import X from "lucide-react/dist/esm/icons/x";
import { Button } from "@/components/base/buttons/button";
import { ModalShell } from "@/components/dialogs";
import type { CliUpdatePlan } from "@/lib/ipc";
import type { EngineId } from "./providers";
import type { CliDownloadProgress, CliUpdateFlow, CliUpdateFlowState } from "./useCliUpdateFlow";

/**
 * The CLI install / update dialog. A one-click run shows its progress on the
 * button that started it; this dialog only comes up when there is something
 * to read: the run could not start or failed (reason, plan, log, 重试), or the
 * CLI's official installer was typed into the built-in terminal. A retry
 * started here keeps the dialog up with the live log. Closing it never stops
 * a run. All state lives in useCliUpdateFlow; this component is pure
 * rendering.
 */
export function CliUpdateDialog({ engine, flow }: { engine: EngineId; flow: CliUpdateFlow }) {
  const { t } = useTranslation();
  const { state } = flow;

  if (!state.visible) return null;

  return (
    <ModalShell
      onClose={flow.close}
      label={t("settings.cliUpdateTitle")}
      className="max-h-[calc(100vh-48px)] w-[560px] max-w-[calc(100vw-32px)] overflow-y-auto p-6"
    >
      <DialogHeader onClose={flow.close} />
      <p className="mt-1.5 text-body-2-regular text-text-secondary">{t(describe(state))}</p>

      <div className="mt-4 flex flex-col gap-3">
        {state.status === "planning" && (
          <p className="text-body-2-regular text-text-secondary">
            {t("settings.cliUpdatePlanning")}
          </p>
        )}
        {state.plan && <PlanSummary engine={engine} plan={state.plan} />}
        <LiveLog state={state} />
        <StatusNotice state={state} />
      </div>

      <DialogFooter state={state} flow={flow} />
    </ModalShell>
  );
}

function describe(state: CliUpdateFlowState): string {
  if (state.status === "error") return "settings.cliUpdateFailedDesc";
  if (state.status === "terminal") return "settings.cliUpdateTerminalDesc";
  return "settings.cliUpdateRunningDesc";
}

function DialogHeader({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  return (
    <div className="flex items-start justify-between gap-4">
      <p className="text-title-3-medium text-text-primary">{t("settings.cliUpdateTitle")}</p>
      <button
        type="button"
        aria-label={t("settings.cliUpdateClose")}
        onClick={onClose}
        className="flex size-7 shrink-0 items-center justify-center rounded-lg text-foreground-icon-secondary hover:bg-background-secondary-hover hover:text-foreground-icon-primary"
      >
        <X className="size-4" aria-hidden />
      </button>
    </div>
  );
}

/** Engine/action/kind/platform pills plus blockers and the exact commands. */
function PlanSummary({ engine, plan }: { engine: EngineId; plan: CliUpdatePlan }) {
  const { t } = useTranslation();
  return (
    <>
      <div className="flex flex-wrap items-center gap-1.5">
        <PlanPill label={t("settings.cliUpdateEngine", { engine: t(`settings.engines.${engine}`) })} />
        <PlanPill
          label={
            plan.action === "update"
              ? t("settings.cliUpdateActionUpdate")
              : t("settings.cliUpdateActionInstall")
          }
        />
        <PlanPill
          label={t("settings.cliUpdateKind", {
            kind: plan.download ? t("settings.cliUpdateKindDownload") : plan.kind,
          })}
        />
        <PlanPill label={t("settings.cliUpdatePlatform", { platform: plan.platform })} />
      </div>

      {plan.blockers.length > 0 && (
        <div className="flex flex-col gap-1">
          {plan.blockers.map((blocker) => (
            <p key={blocker} className="text-body-2-regular text-text-error-primary">
              {blocker}
            </p>
          ))}
        </div>
      )}

      {plan.download ? (
        <>
          <p className="text-body-2-regular text-text-secondary">
            {t("settings.cliUpdateDownloadHint")}
          </p>
          <PlanCommand
            label={t("settings.cliUpdateDownloadSources")}
            command={plan.download.sources.join(" → ")}
          />
          <PlanCommand
            label={t("settings.cliUpdateDownloadDir")}
            command={plan.download.installDir}
          />
        </>
      ) : plan.terminalCommand ? (
        <>
          <p className="text-body-2-regular text-text-secondary">
            {t("settings.cliUpdateTerminalHint")}
          </p>
          <PlanCommand
            label={t("settings.cliUpdateTerminalCommand")}
            command={plan.terminalCommand}
          />
        </>
      ) : (
        plan.command.length > 0 && (
          <PlanCommand
            label={t("settings.cliUpdatePlanCommand")}
            command={plan.command.join(" ")}
          />
        )
      )}
      {plan.manualCommand && (
        <PlanCommand
          label={t("settings.cliUpdateManualCommand")}
          command={plan.manualCommand}
        />
      )}
    </>
  );
}

/** Live installer output, pinned to the newest line while it streams. */
function LiveLog({ state }: { state: CliUpdateFlowState }) {
  const { t } = useTranslation();
  const logRef = useRef<HTMLPreElement>(null);

  // Keep the log pinned to the newest line.
  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [state.logs]);

  // Terminal installs print in their terminal tab, not here; a run that
  // never started has nothing to show.
  const showLog =
    !state.plan?.terminalCommand &&
    (state.status === "running" || (state.status === "error" && state.runId !== null));
  if (!showLog) return null;

  return (
    <div className="flex flex-col gap-1">
      {state.progress && <DownloadProgress progress={state.progress} />}
      <p className="text-body-2-medium text-text-secondary">
        {t("settings.cliUpdateLiveLog")}
      </p>
      <pre
        ref={logRef}
        className="max-h-56 overflow-y-auto rounded-lg bg-background-secondary-default p-2 font-mono text-xs whitespace-pre-wrap break-all text-text-primary"
      >
        {state.logs.length > 0
          ? state.logs.map((line) => `[${line.stream}] ${line.text}`).join("\n")
          : t("settings.cliUpdateWaitingOutput")}
      </pre>
    </div>
  );
}

/** What happened: the installer went to the terminal, or why the run failed. */
function StatusNotice({ state }: { state: CliUpdateFlowState }) {
  const { t } = useTranslation();
  if (state.status === "terminal") {
    return (
      <p role="status" className="text-body-2-medium text-text-primary">
        {t("settings.cliUpdateInTerminal")}
      </p>
    );
  }
  if (state.status === "error" && state.notice) {
    return (
      <p role="alert" className="text-body-2-regular text-text-error-primary">
        {t(
          state.notice === "no-workspace"
            ? "settings.cliUpdateNoWorkspace"
            : "settings.cliUpdateTerminalUnavailable",
        )}
      </p>
    );
  }
  if (state.status === "error" && state.error) {
    return (
      <p role="alert" className="text-body-2-regular text-text-error-primary">
        {state.error}
      </p>
    );
  }
  return null;
}

function DialogFooter({ state, flow }: { state: CliUpdateFlowState; flow: CliUpdateFlow }) {
  const { t } = useTranslation();
  const closeButton = (
    <Button variant="secondary" size="small" onClick={flow.close}>
      {t("settings.cliUpdateClose")}
    </Button>
  );
  if (state.status === "terminal") {
    return (
      <div className="mt-5 flex justify-end gap-2">
        {closeButton}
        <GoToTerminalButton onDone={flow.close} />
      </div>
    );
  }
  if (state.status === "error") {
    return (
      <div className="mt-5 flex justify-end gap-2">
        {closeButton}
        <Button size="small" autoFocus onClick={() => void flow.begin({ fromDialog: true })}>
          {t("settings.cliUpdateRetry")}
        </Button>
      </div>
    );
  }
  return (
    <div className="mt-5 flex justify-end gap-2">
      {closeButton}
      <Button size="small" disabled>
        {t("settings.cliUpdateRunning")}
      </Button>
    </div>
  );
}

/** Leave Settings for the chat view, where the terminal dock running the
 * installer is visible. Its own component so the router hook is only used
 * once a terminal run exists. */
function GoToTerminalButton({ onDone }: { onDone: () => void }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  return (
    <Button
      size="small"
      autoFocus
      onClick={() => {
        onDone();
        navigate("/");
      }}
    >
      {t("settings.cliUpdateGoToTerminal")}
    </Button>
  );
}

/** Megabytes with one decimal, for the download progress line. */
function megabytes(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(1);
}

/** The app's own download: a bar plus "已下载 x / y MB（z%）". Without a
 *  reported size the bar stays empty and only the downloaded amount shows. */
function DownloadProgress({ progress }: { progress: CliDownloadProgress }) {
  const { t } = useTranslation();
  const ratio =
    progress.total && progress.total > 0 ? Math.min(1, progress.done / progress.total) : null;
  const percent = ratio === null ? null : Math.floor(ratio * 100);
  return (
    <div className="mb-2 flex flex-col gap-1.5">
      <div
        role="progressbar"
        aria-label={t("settings.cliUpdateDownloadProgressLabel")}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent ?? undefined}
        className="h-1.5 w-full overflow-hidden rounded-full bg-background-tertiary-default"
      >
        <div
          className="h-full rounded-full bg-button-primary transition-[width] duration-150 ease-out"
          style={{ width: `${(ratio ?? 0) * 100}%` }}
        />
      </div>
      <p className="text-caption-1-regular text-text-secondary tabular-nums">
        {percent === null || progress.total === null
          ? t("settings.cliUpdateDownloadProgressUnknown", { done: megabytes(progress.done) })
          : t("settings.cliUpdateDownloadProgress", {
              done: megabytes(progress.done),
              total: megabytes(progress.total),
              percent,
            })}
      </p>
    </div>
  );
}

function PlanPill({ label }: { label: string }) {
  return (
    <span className="rounded-full bg-background-tertiary-default px-2 py-0.5 text-caption-1-medium text-text-secondary">
      {label}
    </span>
  );
}

function PlanCommand({ label, command }: { label: string; command: string }) {
  return (
    <div className="flex flex-col gap-1">
      <p className="text-body-2-medium text-text-secondary">{label}</p>
      <pre className="rounded-lg bg-background-secondary-default p-2 font-mono text-xs whitespace-pre-wrap break-all text-text-primary">
        {command}
      </pre>
    </div>
  );
}
