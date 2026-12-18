import { useCallback, useEffect, useRef, useState } from "react";
import { listenCliUpdateProgress, type CliUpdateProgress } from "@/lib/events";
import { ipc, type CliUpdatePlan } from "@/lib/ipc";
import { launchCliInstallInTerminal } from "./cliInstallTerminal";
import type { EngineId } from "./providers";
import {
  claimCliRun,
  releaseCliRun,
  setCliRunProgress,
  useCliVersionStatus,
  type CliDownloadProgress,
} from "./useCliVersionStatus";

export type { CliDownloadProgress } from "./useCliVersionStatus";

/**
 * One-click CLI install/update: a click plans and runs right away —
 * idle → planning → running → idle — with the progress on the button that was
 * clicked (the shared version store carries `updating` and the download
 * bytes to every entry point). The dialog only comes up when there is
 * something to read: the run could not start or failed (error, with the plan,
 * the log and a retry), or the CLI's official installer was handed to the
 * built-in terminal (terminal). A retry started from that dialog keeps it
 * open with the live log; closing it never stops a run.
 *
 * Official installer scripts (`plan.terminalCommand`) are never run by the
 * app: the line is typed into the built-in terminal (launching → terminal),
 * and the version store follows that tab to completion.
 *
 * The progress listener only exists while a run is active, and is in place
 * before the backend starts, so idle pages pay nothing and no early line is
 * lost.
 */

export type CliUpdateFlowStatus =
  | "idle"
  | "planning"
  /** Opening the terminal tab (up to ~7s). */
  | "launching"
  | "running"
  | "terminal"
  | "error";

/** Why a terminal launch did not start (rendered from i18n by the dialog). */
export type CliUpdateNotice = "no-workspace" | "terminal-unavailable";

export interface CliUpdateLogLine {
  stream: "stdout" | "stderr";
  text: string;
}

/** Older lines are dropped so a chatty installer can't grow memory. */
const MAX_LOG_LINES = 200;

export interface CliUpdateFlowState {
  status: CliUpdateFlowStatus;
  /** The dialog is up: the run failed or could not start, the installer went
   *  to the terminal, or a retry was started from the dialog. */
  visible: boolean;
  plan: CliUpdatePlan | null;
  error: string | null;
  notice: CliUpdateNotice | null;
  runId: string | null;
  logs: CliUpdateLogLine[];
  /** Bytes downloaded by the app's own install (kind "download"); null until
   *  the download starts and for every other kind. */
  progress: CliDownloadProgress | null;
}

const IDLE: CliUpdateFlowState = {
  status: "idle",
  visible: false,
  plan: null,
  error: null,
  notice: null,
  runId: null,
  logs: [],
  progress: null,
};

export interface CliUpdateFlow {
  state: CliUpdateFlowState;
  /** Plan and run the install / update now. `fromDialog`: a retry from the
   *  open dialog, which then stays up with the live log. Resolves false when
   *  a run of this CLI is already going (from any entry point). */
  begin: (options?: { fromDialog?: boolean }) => Promise<boolean>;
  /** Hide the dialog. A run in progress keeps going. */
  close: () => void;
  /** Bring the dialog up over a run in progress (the run card's 详情), with
   *  its plan and live log; no-op when nothing is running. */
  show: () => void;
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function useCliUpdateFlow(
  engine: EngineId,
  callbacks?: { onSuccess?: () => void; onError?: (message: string) => void },
): CliUpdateFlow {
  const { update, watchTerminal } = useCliVersionStatus(engine);
  const [state, setState] = useState<CliUpdateFlowState>(IDLE);
  const callbacksRef = useRef(callbacks);
  /** Bumped by begin/close: a step that settles after the dialog was closed
   *  must not bring it back. */
  const generationRef = useRef(0);
  useEffect(() => {
    callbacksRef.current = callbacks;
  });

  const run = useCallback(
    async (plan: CliUpdatePlan, visible: boolean, generation: number) => {
      const terminalCommand = plan.terminalCommand;
      if (terminalCommand) {
        // `cur.visible`: 详情 was opened while the run was still planning.
        setState((cur) => ({ ...IDLE, status: "launching", visible: visible || cur.visible, plan }));
        const launch = await launchCliInstallInTerminal(terminalCommand);
        // The installer runs in its tab either way: follow it to completion
        // even if the dialog was closed meanwhile.
        if (launch.ok) watchTerminal(launch.terminalId);
        else releaseCliRun(engine);
        if (generation !== generationRef.current) {
          setState(IDLE);
          return;
        }
        setState((cur) =>
          launch.ok
            ? { ...cur, status: "terminal", visible: true }
            : { ...cur, status: "error", visible: true, notice: launch.reason },
        );
        return;
      }

      const runId = `${engine}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      setState((cur) => ({ ...IDLE, status: "running", visible: visible || cur.visible, plan, runId }));
      const onEvents = (events: CliUpdateProgress[]) => {
        const lines: CliUpdateLogLine[] = [];
        let progress: CliDownloadProgress | null = null;
        for (const event of events) {
          if (event.runId !== runId) continue;
          if (event.phase === "stdout" || event.phase === "stderr") {
            lines.push({ stream: event.phase, text: event.line ?? "" });
          } else if (event.phase === "progress" && typeof event.done === "number") {
            progress = {
              done: event.done,
              total: typeof event.total === "number" ? event.total : null,
            };
          }
        }
        if (progress) setCliRunProgress(engine, progress);
        if (lines.length === 0 && !progress) return;
        setState((cur) => {
          if (cur.runId !== runId) return cur;
          let logs = lines.length > 0 ? [...cur.logs, ...lines] : cur.logs;
          if (logs.length > MAX_LOG_LINES) logs = logs.slice(-MAX_LOG_LINES);
          return { ...cur, logs, progress: progress ?? cur.progress };
        });
      };
      let unlisten: (() => void) | null = null;
      try {
        unlisten = await listenCliUpdateProgress(onEvents);
      } catch {
        // No event bridge: the run still completes, just without a live log.
      }
      try {
        await update(runId);
      } catch (e) {
        const message = errorText(e);
        setState((cur) =>
          cur.runId === runId ? { ...cur, status: "error", visible: true, error: message } : cur,
        );
        callbacksRef.current?.onError?.(message);
        return;
      } finally {
        unlisten?.();
      }
      setState((cur) => (cur.runId === runId ? IDLE : cur));
      callbacksRef.current?.onSuccess?.();
    },
    [engine, update, watchTerminal],
  );

  const begin = useCallback(
    async (options?: { fromDialog?: boolean }): Promise<boolean> => {
      if (!claimCliRun(engine)) return false;
      generationRef.current += 1;
      const generation = generationRef.current;
      const visible = options?.fromDialog === true;
      setState({ ...IDLE, status: "planning", visible });
      let plan: CliUpdatePlan;
      try {
        plan = await ipc.cliUpdatePlan(engine);
      } catch (e) {
        const message = errorText(e);
        releaseCliRun(engine, message);
        setState({ ...IDLE, status: "error", visible: true, error: message });
        callbacksRef.current?.onError?.(message);
        return true;
      }
      if (!plan.canRun) {
        releaseCliRun(engine);
        setState({ ...IDLE, status: "error", visible: true, plan });
        callbacksRef.current?.onError?.(plan.blockers.join("\n"));
        return true;
      }
      // Closed while planning: the run goes on without the dialog.
      await run(plan, visible && generation === generationRef.current, generation);
      return true;
    },
    [engine, run],
  );

  const close = useCallback(() => {
    generationRef.current += 1;
    setState((cur) =>
      cur.status === "planning" || cur.status === "launching" || cur.status === "running"
        ? { ...cur, visible: false }
        : IDLE,
    );
  }, []);

  const show = useCallback(() => {
    setState((cur) =>
      cur.status === "planning" || cur.status === "launching" || cur.status === "running"
        ? { ...cur, visible: true }
        : cur,
    );
  }, []);

  return { state, begin, close, show };
}
