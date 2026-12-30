import { create } from "zustand";
import { ipc, type BackgroundTask, type BackgroundWork } from "@/lib/ipc";
import { sessionKey } from "./store/persistence";

/**
 * Work an engine keeps running beside the conversation: commands and agents
 * started in the background. The backend reports full snapshots per run, so
 * this store only ever replaces them.
 *
 * Kept apart from `SessionState` on purpose: a list outlives the turn that
 * started it (a parked Claude run), and its updates must neither count as the
 * session running nor be dropped with a settled run's late events.
 */
interface BackgroundTasksState {
  /** Runs with at least one task; a run without any has no entry. */
  byRun: Record<string, BackgroundWork>;
}

export const useBackgroundTasks = create<BackgroundTasksState>(() => ({ byRun: {} }));

/** Runs that reported while a snapshot was being fetched: newer than it. */
let reportedDuringLoad: Set<string> | null = null;

function replaceRun(work: BackgroundWork) {
  useBackgroundTasks.setState((state) => {
    if (work.tasks.length === 0) {
      if (!(work.runId in state.byRun)) return state;
      const { [work.runId]: _ended, ...rest } = state.byRun;
      return { byRun: rest };
    }
    return { byRun: { ...state.byRun, [work.runId]: work } };
  });
}

/** A `background_tasks` engine event. */
export function applyBackgroundTasks(event: {
  runId: string;
  engine: string;
  sessionId: string | null;
  data: unknown;
}) {
  const tasks = (event.data as { tasks?: unknown } | null)?.tasks;
  if (!Array.isArray(tasks)) return;
  reportedDuringLoad?.add(event.runId);
  replaceRun({
    runId: event.runId,
    engine: event.engine,
    sessionId: event.sessionId,
    tasks: tasks as BackgroundTask[],
  });
}

/** Lists that were already running when this UI started (a reload, a phone
 *  that connects later): their events are gone. */
export async function loadBackgroundTasks(): Promise<void> {
  const reported = new Set<string>();
  reportedDuringLoad = reported;
  try {
    for (const work of await ipc.backgroundTasks()) {
      if (!reported.has(work.runId)) replaceRun(work);
    }
  } catch (error) {
    // Only the list is missing; the next change of any run brings its own.
    console.warn("[background-tasks] snapshot unavailable:", error);
  } finally {
    if (reportedDuringLoad === reported) reportedDuringLoad = null;
  }
}

export interface ListedBackgroundTask extends BackgroundTask {
  runId: string;
  /** Unique across runs: ids are only unique within one engine process. */
  key: string;
}

/** The tasks of one conversation, oldest first. */
export function backgroundTasksOf(
  byRun: Record<string, BackgroundWork>,
  key: string,
): ListedBackgroundTask[] {
  const listed: ListedBackgroundTask[] = [];
  for (const work of Object.values(byRun)) {
    if (!work.sessionId || sessionKey(work.engine, work.sessionId, "") !== key) continue;
    for (const task of work.tasks) {
      listed.push({ ...task, runId: work.runId, key: `${work.runId}/${task.id}` });
    }
  }
  return listed.sort((a, b) => a.startedAt - b.startedAt);
}
