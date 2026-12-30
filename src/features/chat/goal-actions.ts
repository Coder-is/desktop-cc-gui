import { ipc, type CodexGoal, type CodexGoalChange, type CodexGoalRun } from "@/lib/ipc";
import {
  goalErrorText,
  goalInProgress,
  goalRefusal,
  goalText,
  openGoalForm,
  useCodexGoals,
  type GoalCommand,
} from "./codex-goal";
import { GOAL_RESUME_TEXT } from "./internal-rows";
import { sessionKey, useChatStore, type ActiveSession } from "./store";
import { insertUserRow } from "./store/session-utils";
import { dismissUnfinishedTurn, useUnfinishedTurns } from "./unfinished-turns";

/**
 * What the user does about a conversation's goal: with the strip above the
 * composer, its form, or a typed `/goal …`. What goes wrong shows as the
 * conversation's error.
 */

const GONE = "CCGUI_GOAL_GONE";

const keyOf = (session: ActiveSession) =>
  sessionKey(session.engine, session.sessionId, session.workspacePath);

function report(session: ActiveSession, error: string) {
  useChatStore.getState().setSessionError(keyOf(session), goalErrorText(error) ?? error);
}

/** Have the backend change the goal. Null = done, otherwise its error. */
async function change(session: ActiveSession, wanted: CodexGoalChange): Promise<string | null> {
  if (!session.sessionId) return GONE;
  try {
    await ipc.changeCodexGoal(session.sessionId, wanted);
    return null;
  } catch (error) {
    return String(error);
  }
}

/** Send it, or line it up behind the turn in progress. */
function launch(session: ActiveSession, goal: CodexGoalRun) {
  const { streamingByKey, queueMessage, send } = useChatStore.getState();
  const text = goal.action === "start" ? goalText(goal.objective) : GOAL_RESUME_TEXT;
  if (streamingByKey[keyOf(session)]) queueMessage(text, [], { goal }, session);
  else void send(text, [], { goal }, session);
}

/** Whether a goal can start or go on as things are. If not, the conversation
 *  says why. */
function allowed(goal: CodexGoalRun, session: ActiveSession, images: number): boolean {
  const { engines, permission } = useChatStore.getState();
  const refusal = goalRefusal(goal, session, { images, engines, permission });
  if (refusal) report(session, refusal);
  return !refusal;
}

/** Work on this from now on, or once the turn in progress has ended. False =
 *  not possible right now. */
export function startGoal(
  session: ActiveSession,
  objective: string,
  tokenBudget: number | null,
): boolean {
  const goal: CodexGoalRun = { action: "start", objective, tokenBudget };
  if (!allowed(goal, session, 0)) return false;
  launch(session, goal);
  return true;
}

/** Change what the goal is, or where it stops. False = it is as it was. */
export async function editGoal(
  session: ActiveSession,
  goal: CodexGoal,
  objective: string,
  tokenBudget: number | null,
): Promise<boolean> {
  const renamed = objective !== goal.objective;
  if (!renamed && tokenBudget === goal.tokenBudget) return true;
  const error = await change(session, {
    action: "edit",
    objective: renamed ? objective : null,
    tokenBudget,
  });
  if (error) {
    report(session, error);
    return false;
  }
  // Codex notes a new objective in the conversation, where a reload finds it.
  if (renamed) insertUserRow(useChatStore.setState, keyOf(session), goalText(objective));
  return true;
}

/** The round in progress ends as usual; no other one follows. */
export async function pauseGoal(session: ActiveSession) {
  const error = await change(session, { action: "pause" });
  // Gone = the run has just ended, and nothing goes on without one.
  if (error && !error.startsWith(GONE)) report(session, error);
}

/** Go on with the goal, or line that up behind the turn in progress. */
export async function continueGoal(session: ActiveSession) {
  const key = keyOf(session);
  if (goalInProgress(key)) {
    if (useCodexGoals.getState().byKey[key].status === "active") return;
    // Paused, but still in its last round: take the pause back.
    const error = await change(session, { action: "resume" });
    if (!error) {
      insertUserRow(useChatStore.setState, key, GOAL_RESUME_TEXT);
      return;
    }
    if (!error.startsWith(GONE)) {
      report(session, error);
      return;
    }
    // Too late, that round is over: it takes a new run.
  }
  launch(session, { action: "resume" });
}

/** Drop the goal. A round in progress ends as usual. */
export async function clearGoal(session: ActiveSession): Promise<boolean> {
  const key = keyOf(session);
  const cutOff = useCodexGoals.getState().byKey[key]?.status === "active" && !goalInProgress(key);
  const error = await change(session, { action: "clear" });
  if (error) {
    report(session, error);
    return false;
  }
  // The turn the app quit in was the goal's: nothing left to go on with.
  const turn = useUnfinishedTurns.getState().byKey[key];
  if (cutOff && turn) dismissUnfinishedTurn(turn);
  return true;
}

/** Do what a typed `/goal …` asks for. False = refused, so the text stays in
 *  the composer. */
export function runGoalCommand(
  command: GoalCommand,
  session: ActiveSession,
  images: number,
): boolean {
  const key = keyOf(session);
  const goal = useCodexGoals.getState().byKey[key];
  if (
    (command.action === "start" || command.action === "resume") &&
    !allowed(command, session, images)
  ) {
    return false;
  }
  switch (command.action) {
    case "form":
      openGoalForm(key);
      break;
    case "start":
      if (goal && goalInProgress(key)) void redirectGoal(session, goal, command.objective);
      else launch(session, command);
      break;
    case "resume":
      void continueGoal(session);
      break;
    case "pause":
      if (!goal) report(session, GONE);
      else if (goalInProgress(key) && goal.status === "active") void pauseGoal(session);
      break;
    case "clear":
      // One set in a terminal is dropped too, though the app never saw it.
      void clearGoal(session).then((cleared) => {
        if (cleared && !goal) report(session, GONE);
      });
      break;
  }
  return true;
}

/** A new objective for the goal in progress: the same run goes on with it. */
async function redirectGoal(session: ActiveSession, goal: CodexGoal, objective: string) {
  const changed = await editGoal(session, goal, objective, goal.tokenBudget);
  if (changed && goal.status !== "active") await continueGoal(session);
}
