import { create } from "zustand";
import { sessionKey } from "./store/persistence";

/**
 * What the user may type next, by session key: guessed by the CLI once a turn
 * is over (src-tauri/src/engine/next_prompt.rs). The composer shows it greyed
 * out while its field is empty. Not stored, and never sent by itself.
 */
interface NextPromptState {
  byKey: Record<string, { runId: string; text: string }>;
}

export const useNextPrompts = create<NextPromptState>(() => ({ byKey: {} }));

/** Conversations to keep a guess for; the oldest one makes room. */
const MAX_KEPT = 50;

interface RunEvent {
  runId: string;
  engine: string;
  sessionId: string | null;
  kind: string;
  data: unknown;
}

const keyOf = (event: RunEvent) => sessionKey(event.engine, event.sessionId, "");

/** A `next_prompt` engine event. */
export function applyNextPrompt(event: RunEvent) {
  const text = (event.data as { text?: unknown } | null)?.text;
  if (!event.sessionId || typeof text !== "string" || !text) return;
  const key = keyOf(event);
  useNextPrompts.setState(({ byKey }) => {
    const others = Object.entries(byKey).filter(([other]) => other !== key);
    return {
      byKey: {
        ...Object.fromEntries(others.slice(1 - MAX_KEPT)),
        [key]: { runId: event.runId, text },
      },
    };
  });
}

/** The conversation goes on, or the user does not want this one. */
export function forgetNextPrompt(key: string) {
  useNextPrompts.setState((state) => {
    if (!(key in state.byKey)) return state;
    const { [key]: _gone, ...byKey } = state.byKey;
    return { byKey };
  });
}

/** Any other engine event: a turn started elsewhere (another client, a queued
 *  message, a background task) leaves the guess behind. What the guessing run
 *  itself still reports, such as its exit, does not. */
export function forgetOutdatedPrompt(event: RunEvent) {
  const key = keyOf(event);
  const guess = useNextPrompts.getState().byKey[key];
  if (!guess || (guess.runId === event.runId && event.kind !== "turn_resumed")) return;
  forgetNextPrompt(key);
}
