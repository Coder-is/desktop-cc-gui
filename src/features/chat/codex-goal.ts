import { create } from "zustand";
import { parseAppCommand } from "@/components/application/ai-chat/app-commands";
import i18n from "@/lib/i18n";
import { ipc, type CodexGoal, type CodexGoalRun, type EngineInfo } from "@/lib/ipc";
import type { ComposerPermission } from "@/components/application/ai-chat/permission-menu";
import { effectivePermission } from "./store/permissions";
import { sessionKey, type ActiveSession } from "./store/persistence";

/**
 * Codex goals by conversation: an objective Codex keeps working on, turn after
 * turn, until it is met. One run of the app covers all of those turns. The
 * backend remembers the last known state and reports every change; this store
 * only follows it.
 */
interface CodexGoalsState {
  byKey: Record<string, CodexGoal>;
  /** The last run that worked on the goal. An active goal whose run is over
   *  was cut off: the app quit, or Codex died. */
  runs: Record<string, { id: string; over: boolean }>;
  /** The open goal forms, with what is typed into them. */
  forms: Record<string, GoalDraft>;
}

export interface GoalDraft {
  objective: string;
  limit: string;
  /** The field to start in; null once the form has the keyboard. */
  focus: "objective" | "limit" | null;
}

export const useCodexGoals = create<CodexGoalsState>(() => ({ byKey: {}, runs: {}, forms: {} }));

/** What Codex takes at most, counted like it counts. The backend checks too. */
export const MAX_GOAL_CHARS = 4000;

export const goalText = (objective: string) => `/goal ${objective}`;

// ==================== following the backend ====================

/** Conversations that reported while the list was being fetched: newer than it. */
let reportedDuringLoad: Set<string> | null = null;

export async function loadCodexGoals(): Promise<void> {
  const reported = new Set<string>();
  reportedDuringLoad = reported;
  try {
    const listed = await ipc.codexGoals();
    useCodexGoals.setState((state) => {
      const byKey = { ...state.byKey };
      const runs = { ...state.runs };
      for (const { sessionId, runId, ...goal } of listed) {
        const key = sessionKey("codex", sessionId, "");
        if (reported.has(key)) continue;
        byKey[key] = goal;
        if (runId) runs[key] = { id: runId, over: false };
      }
      return { byKey, runs };
    });
  } catch (error) {
    // The goals themselves are safe with Codex; the next run reports its own.
    console.warn("[codex-goal] list unavailable:", error);
  } finally {
    if (reportedDuringLoad === reported) reportedDuringLoad = null;
  }
}

/** A `goal` engine event. Returns the conversation whose goal just finished a
 *  round and goes on: the moment to hand over what the user typed meanwhile. */
export function applyCodexGoal(event: {
  runId: string;
  engine: string;
  sessionId: string | null;
  data: unknown;
}): string | null {
  if (!event.sessionId) return null;
  const key = sessionKey(event.engine, event.sessionId, "");
  const goal = (event.data as { goal?: CodexGoal | null } | null)?.goal ?? null;
  reportedDuringLoad?.add(key);
  const before = useCodexGoals.getState().byKey[key];
  useCodexGoals.setState((state) => {
    const byKey = { ...state.byKey };
    if (goal) byKey[key] = goal;
    else delete byKey[key];
    const working = event.runId !== "" && goal?.status === "active";
    return {
      byKey,
      runs: working ? { ...state.runs, [key]: { id: event.runId, over: false } } : state.runs,
    };
  });
  const same = before && goal && before.createdAt === goal.createdAt;
  return same && goal.status === "active" && goal.rounds > before.rounds ? key : null;
}

/** A run is over, however it went. */
export function goalRunEnded(runId: string) {
  useCodexGoals.setState((state) => {
    const key = Object.keys(state.runs).find((key) => state.runs[key].id === runId);
    if (!key || state.runs[key].over) return state;
    return { runs: { ...state.runs, [key]: { id: runId, over: true } } };
  });
}

/** Codex is at it, or finishing the round it was paused in. A goal that is met
 *  is not: what its run still does is say so. */
export function goalInProgress(key: string, state = useCodexGoals.getState()): boolean {
  const goal = state.byKey[key];
  return goal !== undefined && goal.status !== "complete" && state.runs[key]?.over === false;
}

/** The last thing that ran in this conversation was its goal. */
export function goalRanLast(key: string, settledRunIds: readonly string[] | undefined): boolean {
  const { byKey, runs } = useCodexGoals.getState();
  return key in byKey && key in runs && runs[key].id === settledRunIds?.at(-1);
}

/** Whether the conversation goes on by itself is up to its goal: that ran last,
 *  or it is unfinished and nothing has run here since the app started. */
export function goalDecidesNext(key: string, settledRunIds: readonly string[] | undefined): boolean {
  const goal = useCodexGoals.getState().byKey[key];
  if (!goal) return false;
  return settledRunIds?.length ? goalRanLast(key, settledRunIds) : goal.status !== "complete";
}

/** What the strip says about a goal. */
export type GoalState =
  | "running"
  | "pausing"
  | "cutOff"
  | "paused"
  | "pausedByMessage"
  | "pausedIdle"
  | "failed"
  | "stuck"
  | "usageLimited"
  | "budgetLimited"
  | "complete";

export function goalState(goal: CodexGoal, inProgress: boolean): GoalState {
  switch (goal.status) {
    case "active":
      return inProgress ? "running" : "cutOff";
    case "blocked":
      return goal.pausedBy === "failed" ? "failed" : "stuck";
    case "usageLimited":
    case "budgetLimited":
    case "complete":
      return goal.status;
    default:
      if (inProgress) return "pausing";
      switch (goal.pausedBy) {
        case "message":
          return "pausedByMessage";
        case "idle":
          return "pausedIdle";
        case "failed":
          return "failed";
        default:
          return "paused";
      }
  }
}

// ==================== the form ====================

export function openGoalForm(key: string, focus: GoalDraft["focus"] = "objective") {
  useCodexGoals.setState((state) => {
    const goal = state.byKey[key];
    const typed = state.forms[key] ?? {
      // A goal that is met is no draft for the next one.
      objective: goal && goal.status !== "complete" ? goal.objective : "",
      limit: goal && goal.status !== "complete" && goal.tokenBudget ? String(goal.tokenBudget) : "",
    };
    return { forms: { ...state.forms, [key]: { ...typed, focus } } };
  });
}

export function writeGoalForm(key: string, typed: Partial<GoalDraft>) {
  useCodexGoals.setState((state) =>
    state.forms[key]
      ? { forms: { ...state.forms, [key]: { ...state.forms[key], ...typed } } }
      : state,
  );
}

export function closeGoalForm(key: string) {
  useCodexGoals.setState((state) => {
    if (!(key in state.forms)) return state;
    const { [key]: _closed, ...forms } = state.forms;
    return { forms };
  });
}

/** A new conversation got its id: what is typed into its form goes along. */
export function moveGoalForm(fromKey: string, toKey: string) {
  useCodexGoals.setState((state) => {
    const { [fromKey]: typed, ...forms } = state.forms;
    return typed ? { forms: { ...forms, [toKey]: typed } } : state;
  });
}

/** "200000", "200k" or "1.5m". Null = no limit, undefined = not a number. */
export function parseTokenLimit(text: string): number | null | undefined {
  const compact = text.replace(/[\s,]/g, "");
  if (!compact) return null;
  const match = /^(\d+(?:\.\d+)?)([km]?)$/i.exec(compact);
  if (!match) return undefined;
  const scale = { k: 1_000, m: 1_000_000 }[match[2].toLowerCase()] ?? 1;
  const limit = Math.round(Number(match[1]) * scale);
  return limit > 0 && Number.isSafeInteger(limit) ? limit : undefined;
}

// ==================== `/goal …` ====================

export type GoalCommand = CodexGoalRun | { action: "pause" | "clear" | "form" };

/** What `/goal …` asks for in this conversation, read as Codex's own command
 *  reads it. Null for any other text, and in other engines' conversations. */
export function parseGoalCommand(
  text: string,
  session: { engine: string; workspacePath: string },
): GoalCommand | null {
  const parsed = parseAppCommand(text, session.workspacePath, session.engine);
  if (parsed?.command !== "goal") return null;
  const word = parsed.arg.toLowerCase();
  switch (word) {
    case "":
    case "edit":
      return { action: "form" };
    case "resume":
    case "pause":
    case "clear":
      return { action: word };
    default:
      return { action: "start", objective: parsed.arg };
  }
}

/** The goal run a text asks for. */
export function goalRunOf(
  text: string,
  session: { engine: string; workspacePath: string },
): CodexGoalRun | null {
  const command = parseGoalCommand(text, session);
  return command?.action === "start" || command?.action === "resume" ? command : null;
}

/** Why a goal cannot start or go on as things are; null when it can. Asked
 *  before the draft is cleared. */
export function goalRefusal(
  run: CodexGoalRun,
  session: ActiveSession,
  context: { images: number; engines: EngineInfo[]; permission: ComposerPermission },
): string | null {
  if (context.images > 0) return i18n.t("chat.goal.noImages");
  if (
    // The run of a goal in progress keeps the permission it was started with.
    !goalInProgress(sessionKey(session.engine, session.sessionId, session.workspacePath)) &&
    effectivePermission(context.engines, session.engine, context.permission) === "plan"
  ) {
    return i18n.t("chat.goal.noPlanMode");
  }
  if (run.action === "start" && [...run.objective].length > MAX_GOAL_CHARS) {
    return i18n.t("chat.goal.tooLong", { max: MAX_GOAL_CHARS });
  }
  return null;
}

const ERRORS = [
  ["CCGUI_GOAL_UNSUPPORTED", "chat.goal.errorUnsupported"],
  ["CCGUI_GOAL_GONE", "chat.goal.errorGone"],
  ["CCGUI_GOAL_LIMIT_REACHED", "chat.goal.errorLimit"],
  ["CCGUI_GOAL_STALLED", "chat.goal.errorStalled"],
  // A run of the conversation is being launched, or a change is being saved.
  ["native session ", "chat.goal.errorBusy"],
] as const;

/** The backend's goal errors in the user's words, whatever Codex's own log has
 *  appended to them; undefined for any other error. */
export function goalErrorText(message: string): string | undefined {
  const known = ERRORS.find(([code]) => message.startsWith(code));
  return known && i18n.t(known[1]);
}
