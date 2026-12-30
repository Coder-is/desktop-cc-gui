import { create } from "zustand";
import { ipc, type UnfinishedTurn } from "@/lib/ipc";
import { sessionKey } from "./store/persistence";

/**
 * Conversations whose turn was cut off when the app last went away (quit, crash,
 * power cut), by session key. The backend writes the running turns down and
 * hands over what the previous run of the app left; from here on an entry only
 * goes away: the conversation went on, or the user does not want to be asked.
 */
interface UnfinishedTurnsState {
  byKey: Record<string, UnfinishedTurn>;
}

export const useUnfinishedTurns = create<UnfinishedTurnsState>(() => ({ byKey: {} }));

const keyOf = (turn: Pick<UnfinishedTurn, "engine" | "sessionId">) =>
  sessionKey(turn.engine, turn.sessionId, "");

/** Conversations that reported while the list was being fetched: it may still
 *  hold one a phone just continued. */
let wentOnDuringLoad: Set<string> | null = null;

export async function loadUnfinishedTurns(): Promise<void> {
  const wentOn = new Set<string>();
  wentOnDuringLoad = wentOn;
  try {
    const byKey: Record<string, UnfinishedTurn> = {};
    for (const turn of await ipc.unfinishedTurns()) {
      const key = keyOf(turn);
      if (!wentOn.has(key)) byKey[key] = turn;
    }
    useUnfinishedTurns.setState({ byKey });
  } catch (error) {
    // Only the reminder is missing; the conversations themselves are all there.
    console.warn("[unfinished-turns] list unavailable:", error);
  } finally {
    if (wentOnDuringLoad === wentOn) wentOnDuringLoad = null;
  }
}

function drop(key: string) {
  useUnfinishedTurns.setState((state) => {
    if (!(key in state.byKey)) return state;
    const { [key]: _gone, ...rest } = state.byKey;
    return { byKey: rest };
  });
}

/** An engine event of this conversation: a new turn runs in it, started here
 *  or from another client. The backend forgets the old one by itself. */
export function conversationWentOn(engine: string, sessionId: string | null) {
  if (!sessionId) return;
  const key = keyOf({ engine, sessionId });
  wentOnDuringLoad?.add(key);
  drop(key);
}

/** The user does not want to be asked about this one again. */
export function dismissUnfinishedTurn(turn: UnfinishedTurn) {
  drop(keyOf(turn));
  ipc.dismissUnfinishedTurn(turn.engine, turn.sessionId).catch((error: unknown) => {
    // It would merely be offered once more after the next start.
    console.warn("[unfinished-turns] dismissal not saved:", error);
  });
}
