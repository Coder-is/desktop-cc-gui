import { createContext, useContext } from "react";
import type { TurnEdits } from "./turns";

/** The timeline's turns, handed to the turn-changes cards. A card needs
 *  every turn (a later turn may have touched its files), but rows must not
 *  re-render on each stream flush, so the rows only get their own turn and
 *  the full list comes through here (memoized on `signature`). */
export interface TurnEditsContextValue {
  turns: TurnEdits[];
  signature: string;
  sessionKey: string;
  workspacePath: string;
  /** The session is running a turn: undo / redo wait. */
  streaming: boolean;
}

export const TurnEditsContext = createContext<TurnEditsContextValue | null>(null);

export function useTurnEditsContext(): TurnEditsContextValue | null {
  return useContext(TurnEditsContext);
}
