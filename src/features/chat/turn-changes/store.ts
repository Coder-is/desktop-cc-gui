/** Turn-changes state shared by the timeline cards and the side panel: which
 *  turn the panel shows, the rebuilt views (cached briefly, recomputed after
 *  an undo / redo / refresh), and the undo / redo actions. */

import { useEffect, useState } from "react";
import { create } from "zustand";
import { errorText } from "@/lib/errors";
import { requestPanelTab } from "../use-layout-panels";
import { readTurnFiles, writeTurnFiles } from "./io";
import { planTurnWrite, viewTurn, type TurnChangesView } from "./reconstruct";
import { displayPath, type TurnEdits } from "./turns";

export const TURN_CHANGES_PANEL_TAB = "turn-changes";
/** Wide enough for a readable unified diff when the panel opens from a card. */
export const TURN_CHANGES_PANEL_MIN_WIDTH = 560;

export type TurnNotice =
  | { kind: "undone" | "redone" }
  /** Nothing was written: these files no longer match the turn's records. */
  | { kind: "blocked"; dir: "reverse" | "forward"; files: string[] }
  /** A write failed; the files already written were restored. */
  | { kind: "failed"; message: string };

interface Selection {
  turnKey: string;
  /** File to scroll to; `nonce` re-triggers the scroll for the same file. */
  fileKey?: string;
  nonce: number;
}

interface TurnChangesStore {
  /** Panel selection per session key. */
  selection: Record<string, Selection | undefined>;
  /** Bumped by undo / redo / refresh: every cached view is stale. */
  revision: number;
  /** `${sessionKey}|${turnKey}` → the action in flight. */
  pending: Record<string, "reverse" | "forward" | undefined>;
  notice: Record<string, TurnNotice | undefined>;
  open: (sessionKey: string, turnKey: string, fileKey?: string) => void;
  select: (sessionKey: string, turnKey: string) => void;
  refresh: () => void;
  clearNotice: (id: string) => void;
  run: (args: {
    sessionKey: string;
    workspacePath: string;
    turn: TurnEdits;
    dir: "reverse" | "forward";
  }) => Promise<void>;
}

export const turnActionId = (sessionKey: string, turnKey: string) => `${sessionKey}|${turnKey}`;

let nonce = 0;

export const useTurnChangesStore = create<TurnChangesStore>((set, get) => ({
  selection: {},
  revision: 0,
  pending: {},
  notice: {},
  open: (sessionKey, turnKey, fileKey) => {
    set((s) => ({ selection: { ...s.selection, [sessionKey]: { turnKey, fileKey, nonce: ++nonce } } }));
    requestPanelTab(TURN_CHANGES_PANEL_TAB, { minWidth: TURN_CHANGES_PANEL_MIN_WIDTH });
  },
  select: (sessionKey, turnKey) =>
    set((s) => ({ selection: { ...s.selection, [sessionKey]: { turnKey, nonce: ++nonce } } })),
  refresh: () => set((s) => ({ revision: s.revision + 1 })),
  clearNotice: (id) =>
    set((s) => {
      if (!s.notice[id]) return s;
      const notice = { ...s.notice };
      delete notice[id];
      return { notice };
    }),
  run: async ({ sessionKey, workspacePath, turn, dir }) => {
    const id = turnActionId(sessionKey, turn.key);
    if (get().pending[id]) return;
    set((s) => ({ pending: { ...s.pending, [id]: dir }, notice: { ...s.notice, [id]: undefined } }));
    let notice: TurnNotice;
    try {
      // Read again right before writing (a prompted read: this is the user's
      // action), so nothing is decided on a stale view.
      const read = await readTurnFiles(turn.files, workspacePath, { prompt: true });
      const plan = planTurnWrite(turn, read.snapshots, dir);
      if (!plan.ok) {
        notice = { kind: "blocked", dir, files: plan.blocked.map((f) => displayPath(f.path, workspacePath)) };
      } else {
        await writeTurnFiles(plan.writes, read, workspacePath);
        notice = { kind: dir === "reverse" ? "undone" : "redone" };
      }
    } catch (err) {
      notice = { kind: "failed", message: errorText(err) };
    }
    set((s) => ({
      pending: { ...s.pending, [id]: undefined },
      notice: { ...s.notice, [id]: notice },
      revision: s.revision + 1,
    }));
    // Status badges and the changes panel follow the files.
    void import("@/features/git/store")
      .then((m) => m.useGitStore.getState().refresh(workspacePath, "replace"))
      .catch(() => undefined);
  },
}));

/** Views are cached this long; a card scrolled back into view after that
 *  reads the files again (they may have been edited outside the app). */
const VIEW_TTL_MS = 15_000;
const VIEW_CACHE_LIMIT = 64;

/** Re-read one turn's files now (the panel's refresh button): drops the
 *  cached views, then settles once the new read for that turn is done. */
export async function refreshTurnView(args: {
  sessionKey: string;
  workspacePath: string;
  turns: readonly TurnEdits[];
  turn: TurnEdits;
  signature: string;
}): Promise<TurnChangesView> {
  useTurnChangesStore.getState().refresh();
  const { revision } = useTurnChangesStore.getState();
  const key = `${args.sessionKey}|${args.turn.key}|${args.signature}|${revision}`;
  return cachedView(key, async () => {
    const read = await readTurnFiles(args.turn.files, args.workspacePath, { prompt: false });
    return viewTurn(args.turns, args.turn, read.snapshots);
  }).promise;
}

interface CachedView {
  at: number;
  promise: Promise<TurnChangesView>;
  value?: TurnChangesView;
}

const viewCache = new Map<string, CachedView>();

/** Changes whenever any turn's edits change (a later turn may have touched
 *  this turn's files), including a result arriving on an existing row. */
export function turnsSignature(turns: readonly TurnEdits[]): string {
  return turns.map((t) => `${t.key}.${t.rev}:${t.editSeqs.join(",")}`).join("|");
}

function cachedView(
  key: string,
  compute: () => Promise<TurnChangesView>,
): CachedView {
  const now = Date.now();
  const hit = viewCache.get(key);
  if (hit && now - hit.at < VIEW_TTL_MS) return hit;
  const entry: CachedView = { at: now, promise: compute() };
  entry.promise.then(
    (value) => {
      entry.value = value;
    },
    () => viewCache.delete(key),
  );
  viewCache.set(key, entry);
  if (viewCache.size > VIEW_CACHE_LIMIT) {
    const oldest = viewCache.keys().next().value;
    if (oldest !== undefined) viewCache.delete(oldest);
  }
  return entry;
}

/** The rebuilt view of one turn from the files as they are now. `null` while
 *  reading (callers show the recorded numbers meanwhile). */
export function useTurnView(
  sessionKey: string,
  workspacePath: string,
  turns: readonly TurnEdits[],
  turn: TurnEdits | null,
  signature: string,
): TurnChangesView | null {
  const revision = useTurnChangesStore((s) => s.revision);
  const turnId = turn ? `${sessionKey}|${turn.key}` : "";
  const key = turn ? `${turnId}|${signature}|${revision}` : "";
  const [state, setState] = useState<{ turnId: string; key: string; view: TurnChangesView } | null>(() => {
    const hit = key ? viewCache.get(key) : undefined;
    return hit?.value ? { turnId, key, view: hit.value } : null;
  });
  useEffect(() => {
    if (!turn || !key) return;
    let cancelled = false;
    const entry = cachedView(key, async () => {
      const read = await readTurnFiles(turn.files, workspacePath, { prompt: false });
      return viewTurn(turns, turn, read.snapshots);
    });
    if (entry.value) {
      setState({ turnId, key, view: entry.value });
      return;
    }
    entry.promise.then(
      (view) => {
        if (!cancelled) setState({ turnId, key, view });
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
    // `turns` / `turn` are covered by `key` (signature + turn key).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, workspacePath]);
  // While the same turn recomputes (after an undo, a refresh, a later turn),
  // keep showing the last view instead of flashing back to the records.
  return state && state.turnId === turnId ? state.view : null;
}

/** Test hook. */
export function resetTurnChangesCacheForTests() {
  viewCache.clear();
}
