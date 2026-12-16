/** A turn's changes rebuilt from the files as they are now: every later turn
 *  that touched a file is peeled off first (or skipped when it is not in the
 *  file — undone), then the turn itself, giving the file before and after the
 *  turn for an exact diff. The same records, applied strictly to the file as
 *  it is now, decide whether the turn can be undone or redone. */

import { applyOps, type Content } from "./apply";
import { collapseUnchanged, diffContents, recordRows, type DiffItem, type DiffRow } from "./line-diff";
import type { EditOp } from "./ops";
import { opStats, type TurnEdits, type TurnFile } from "./turns";

export interface FileSnapshot {
  /** LF text; null when the file does not exist. */
  content: Content;
  /** The file could not be read in full (too large, binary, outside the
   *  allowed roots, read error): only the records can be shown. */
  unreadable?: boolean;
}

export type FileState =
  /** The turn's changes are in the file. */
  | "applied"
  /** The file holds the turn's "before" (the turn was undone). */
  | "undone"
  /** Neither fits: the file changed since, or the engine did not record
   *  enough to tell. */
  | "unknown";

export interface FileChangeView {
  path: string;
  key: string;
  /** Diff items to render (rebuilt diff, or the records as a fallback). */
  items: DiffItem[];
  /** True when `items` is the rebuilt before/after diff of the whole file. */
  rebuilt: boolean;
  added: number | null;
  removed: number | null;
  created: boolean;
  deleted: boolean;
  state: FileState;
  /** Strict application to the current file succeeds (undo / redo). */
  canUndo: boolean;
  canRedo: boolean;
  /** Only the file path is known (the engine did not say what changed). */
  pathOnly: boolean;
}

export interface TurnChangesView {
  files: FileChangeView[];
  added: number;
  removed: number;
  /** All files applied and revertible → undo; all undone and redoable →
   *  redo; anything else → neither. */
  state: "applied" | "undone" | "mixed";
  canUndo: boolean;
  canRedo: boolean;
}

const LOOSE = { strict: false } as const;
const STRICT = { strict: true } as const;

/** The file's content right after `chain[target]` (or right before it, when
 *  that turn is not in the file), peeling later turns off `current`. */
export function rebuildTurnFile(
  current: Content,
  chain: readonly (readonly EditOp[])[],
  target: number,
): { before: Content; after: Content; applied: boolean } | null {
  let content = current;
  for (let i = chain.length - 1; i > target; i--) {
    const ops = chain[i];
    // A later whole-file write or an unrecorded change hides what came before.
    if (ops.some((op) => op.kind === "write" || op.kind === "unknown")) return null;
    const back = applyOps(content, ops, "reverse", LOOSE);
    if (back.ok) {
      content = back.content;
      continue;
    }
    // Not in the file (undone): nothing to peel.
    if (applyOps(content, ops, "forward", LOOSE).ok) continue;
    return null;
  }
  const ops = chain[target];
  const back = applyOps(content, ops, "reverse", LOOSE);
  if (back.ok) return { before: back.content, after: content, applied: true };
  const forward = applyOps(content, ops, "forward", LOOSE);
  if (forward.ok) return { before: content, after: forward.content, applied: false };
  return null;
}

/** The records themselves as diff rows (what the engine said it changed). */
function recordItems(ops: readonly EditOp[]): DiffItem[] {
  const items: DiffItem[] = [];
  for (const op of ops) {
    let rows: DiffRow[] = [];
    switch (op.kind) {
      case "hunks":
        for (const h of op.hunks) {
          const hunkRows = recordRows(h.oldLines, h.newLines, h.oldStart || 1, h.newStart || 1);
          if (hunkRows.length) items.push({ kind: "rows", rows: hunkRows });
        }
        continue;
      case "replace":
        rows = recordRows(op.oldText.split("\n"), op.newText.split("\n"));
        break;
      case "create":
      case "write":
        rows = diffContents(null, op.content).rows;
        break;
      case "delete":
        rows = op.content === null ? [] : diffContents(op.content, null).rows;
        break;
      case "unknown":
        break;
    }
    if (rows.length) items.push({ kind: "rows", rows });
  }
  return items;
}

/** One file of a turn: the rebuilt diff when the chain allows it, the
 *  records otherwise; plus whether strict undo / redo apply right now. */
export function viewTurnFile(
  file: TurnFile,
  snapshot: FileSnapshot,
  chain: readonly (readonly EditOp[])[],
  target: number,
): FileChangeView {
  const ops = file.ops;
  const pathOnly = ops.every((op) => op.kind === "unknown");
  const created = ops[0]?.kind === "create";
  const deleted = ops[ops.length - 1]?.kind === "delete";
  const base = {
    path: file.path,
    key: file.key,
    created,
    deleted,
    pathOnly,
  };
  if (snapshot.unreadable) {
    return {
      ...base,
      items: recordItems(ops),
      rebuilt: false,
      added: file.added,
      removed: file.removed,
      state: "unknown",
      canUndo: false,
      canRedo: false,
    };
  }
  const canUndo = applyOps(snapshot.content, ops, "reverse", STRICT).ok;
  const canRedo = !canUndo && applyOps(snapshot.content, ops, "forward", STRICT).ok;
  const rebuilt = pathOnly ? null : rebuildTurnFile(snapshot.content, chain, target);
  if (!rebuilt) {
    return {
      ...base,
      items: recordItems(ops),
      rebuilt: false,
      added: file.added,
      removed: file.removed,
      state: canUndo ? "applied" : canRedo ? "undone" : "unknown",
      canUndo,
      canRedo,
    };
  }
  const diff = diffContents(rebuilt.before, rebuilt.after);
  return {
    ...base,
    items: collapseUnchanged(diff.rows),
    rebuilt: true,
    added: diff.added,
    removed: diff.removed,
    state: canUndo ? "applied" : canRedo ? "undone" : rebuilt.applied ? "applied" : "undone",
    canUndo,
    canRedo,
  };
}

/** Every turn's ops for each file key, oldest first, plus where `turn` sits
 *  in each file's chain. */
export function chainsFor(
  turns: readonly TurnEdits[],
  turn: TurnEdits,
): Map<string, { chain: EditOp[][]; target: number }> {
  const chains = new Map<string, { chain: EditOp[][]; target: number }>();
  for (const file of turn.files) chains.set(file.key, { chain: [], target: -1 });
  for (const t of turns) {
    for (const f of t.files) {
      const entry = chains.get(f.key);
      if (!entry) continue;
      if (t === turn || t.key === turn.key) entry.target = entry.chain.length;
      entry.chain.push(f.ops);
    }
  }
  return chains;
}

export function viewTurn(
  turns: readonly TurnEdits[],
  turn: TurnEdits,
  snapshots: ReadonlyMap<string, FileSnapshot>,
): TurnChangesView {
  const chains = chainsFor(turns, turn);
  const files = turn.files.map((file) => {
    const entry = chains.get(file.key);
    const snapshot = snapshots.get(file.key) ?? { content: null, unreadable: true };
    if (!entry || entry.target < 0) {
      return viewTurnFile(file, snapshot, [file.ops], 0);
    }
    return viewTurnFile(file, snapshot, entry.chain, entry.target);
  });
  const canUndo = files.length > 0 && files.every((f) => f.canUndo);
  const canRedo = files.length > 0 && files.every((f) => f.canRedo);
  const state = canUndo
    ? "applied"
    : canRedo
      ? "undone"
      : files.every((f) => f.state === "applied")
        ? "applied"
        : files.every((f) => f.state === "undone")
          ? "undone"
          : "mixed";
  return {
    files,
    added: files.reduce((n, f) => n + (f.added ?? 0), 0),
    removed: files.reduce((n, f) => n + (f.removed ?? 0), 0),
    state,
    canUndo,
    canRedo,
  };
}

/** New content for every file of the turn, undoing (reverse) or redoing
 *  (forward) it on the files as they are now. All or nothing: the files that
 *  cannot take it are listed instead. */
export function planTurnWrite(
  turn: TurnEdits,
  snapshots: ReadonlyMap<string, FileSnapshot>,
  dir: "reverse" | "forward",
): { ok: true; writes: { file: TurnFile; content: Content }[] } | { ok: false; blocked: TurnFile[] } {
  const writes: { file: TurnFile; content: Content }[] = [];
  const blocked: TurnFile[] = [];
  for (const file of turn.files) {
    const snapshot = snapshots.get(file.key);
    if (!snapshot || snapshot.unreadable) {
      blocked.push(file);
      continue;
    }
    const result = applyOps(snapshot.content, file.ops, dir, STRICT);
    if (result.ok) writes.push({ file, content: result.content });
    else blocked.push(file);
  }
  return blocked.length > 0 ? { ok: false, blocked } : { ok: true, writes };
}

export { opStats };
