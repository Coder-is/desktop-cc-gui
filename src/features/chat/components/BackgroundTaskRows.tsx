import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/base/buttons/button";
import { ipc } from "@/lib/ipc";
import { errorText } from "@/lib/errors";
import type { ListedBackgroundTask } from "../background-tasks";
import { BreathingDot } from "./RunStatusStrip";

/** Whole seconds: the row is a glance, not a stopwatch. */
function elapsedText(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  if (minutes < 1) return `${seconds}s`;
  if (minutes < 60) return `${minutes}m${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h${minutes % 60}m`;
}

/** Re-render once a second while mounted: the rows exist only while the panel
 *  is open. */
function useNow(): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

/** What still runs beside the conversation, each with its own stop button.
 *  A row leaves when the engine reports the task gone, not when the button is
 *  pressed. */
export function BackgroundTaskRows({ tasks }: { tasks: ListedBackgroundTask[] }) {
  const { t } = useTranslation();
  const now = useNow();
  const [stopping, setStopping] = useState<Record<string, boolean>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});

  const stop = async (task: ListedBackgroundTask) => {
    setStopping((all) => ({ ...all, [task.key]: true }));
    setErrors(({ [task.key]: _retried, ...rest }) => rest);
    try {
      await ipc.stopBackgroundTask(task.runId, task.id);
    } catch (error) {
      setErrors((all) => ({ ...all, [task.key]: errorText(error) }));
    } finally {
      setStopping(({ [task.key]: _settled, ...rest }) => rest);
    }
  };

  return (
    <ul className="flex flex-col gap-0.5 p-1" data-testid="run-status-background">
      {tasks.map((task) => {
        const name = task.title || task.command || t("chat.backgroundUnnamed");
        const error = errors[task.key];
        return (
          <li key={task.key} className="rounded px-2 py-1">
            <div className="grid grid-cols-[14px_minmax(0,1fr)_auto_auto] items-center gap-2">
              <span className="grid size-3.5 place-items-center">
                <BreathingDot />
              </span>
              <div className="flex min-w-0 items-baseline gap-1.5" title={task.command ?? name}>
                {task.kind === "agent" && (
                  <span className="shrink-0 rounded border border-border-button-default bg-background-tertiary-default px-1.5 py-0.5 text-caption-2-medium text-text-secondary">
                    {t("chat.subagentPill")}
                  </span>
                )}
                <span className="max-w-full shrink-0 truncate text-caption-1-medium text-text-primary">
                  {name}
                </span>
                {task.title && task.command && (
                  <code className="min-w-0 truncate font-mono text-caption-1-regular text-text-tertiary">
                    {task.command}
                  </code>
                )}
              </div>
              <span className="text-caption-1-regular text-text-tertiary tabular-nums">
                {elapsedText(now - task.startedAt)}
              </span>
              <Button
                variant="secondary"
                size="xs"
                disabled={stopping[task.key]}
                aria-label={t("chat.backgroundStopNamed", { name })}
                onClick={() => void stop(task)}
              >
                {stopping[task.key] ? t("chat.backgroundStopping") : t("chat.backgroundStop")}
              </Button>
            </div>
            {error && (
              <p role="alert" className="pt-1 pl-[22px] text-caption-1-regular text-text-error-primary">
                {t("chat.backgroundStopFailed", { error })}
              </p>
            )}
          </li>
        );
      })}
    </ul>
  );
}
