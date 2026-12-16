/** The loaded session split into turns (a user message up to the next one),
 *  each with the files its edit-class tool calls changed. Turn boundaries
 *  follow the timeline exactly (timeline-rows.ts `buildRows`): a turn's card
 *  hangs on the same final assistant segment that carries its footer. */

import { AGENT_STATUS_ROLE, type Message } from "@/lib/ipc";
import { isCompactCommandRow, isResumeNudgeRow } from "../internal-rows";
import { isPlaceholderMessage } from "../components/timeline-rows";
import { editsOfMessage, type EditOp } from "./ops";
import { recordRows } from "./line-diff";

export interface TurnFile {
  /** The path as the first edit in the turn spelled it. */
  path: string;
  /** Comparison key: absolute, forward slashes, case-folded on Windows. */
  key: string;
  ops: EditOp[];
  /** Lines added / removed, summed over the recorded edits (exact per edit;
   *  the panel's rebuilt diff merges edits that touched the same lines).
   *  Null when the engine did not say what changed. */
  added: number | null;
  removed: number | null;
}

export interface TurnEdits {
  /** Identity within the loaded session: the seq of the user message that
   *  opened the turn ("start" for edits before any user message). */
  key: string;
  /** The user message that opened the turn (prompt text and time). */
  userText: string;
  userTs: string | null;
  /** The turn's final assistant segment (the row that shows the card). */
  finalSeq: number | null;
  files: TurnFile[];
  added: number;
  removed: number;
  /** Seqs of the edit tool rows, for change detection. */
  editSeqs: number[];
  /** Bumped by the builder each time this turn's content changes (an edit
   *  row's result arrived, history reloaded): part of the signature. */
  rev: number;
}

const WINDOWS_ABSOLUTE = /^(?:[a-zA-Z]:[\\/]|\\\\)/;

export function isAbsolutePath(path: string): boolean {
  return path.startsWith("/") || WINDOWS_ABSOLUTE.test(path);
}

/** Absolute path of an edit target (relative ones are under the workspace). */
export function resolvePath(path: string, workspacePath: string): string {
  if (isAbsolutePath(path) || !workspacePath) return path;
  const sep = workspacePath.includes("\\") ? "\\" : "/";
  const base = workspacePath.replace(/[\\/]+$/, "");
  return `${base}${sep}${path.replace(/^\.[\\/]/, "").replace(/[\\/]/g, sep)}`;
}

export function pathKey(path: string, workspacePath: string): string {
  const absolute = resolvePath(path, workspacePath).replace(/\\/g, "/");
  return WINDOWS_ABSOLUTE.test(resolvePath(path, workspacePath)) ? absolute.toLowerCase() : absolute;
}

/** Path shown in the card / panel: relative to the workspace when inside it. */
export function displayPath(path: string, workspacePath: string): string {
  const absolute = resolvePath(path, workspacePath);
  if (!workspacePath) return absolute;
  const base = workspacePath.replace(/[\\/]+$/, "");
  const windows = WINDOWS_ABSOLUTE.test(base);
  const norm = (p: string) => (windows ? p.replace(/\\/g, "/").toLowerCase() : p);
  const prefix = norm(base) + "/";
  if (norm(absolute).startsWith(prefix)) return absolute.slice(prefix.length).replace(/\\/g, "/");
  return absolute;
}

function lineCount(text: string): number {
  if (text === "") return 0;
  const lines = text.split("\n");
  return lines[lines.length - 1] === "" ? lines.length - 1 : lines.length;
}

const statsCache = new WeakMap<EditOp, { added: number; removed: number } | null>();

/** Lines one recorded edit adds / removes; null when it does not say.
 *  Cached per op: ops are cached per message, and the timeline regroups
 *  turns on every stream flush. */
export function opStats(op: EditOp): { added: number; removed: number } | null {
  const hit = statsCache.get(op);
  if (hit !== undefined) return hit;
  const stats = computeOpStats(op);
  statsCache.set(op, stats);
  return stats;
}

function computeOpStats(op: EditOp): { added: number; removed: number } | null {
  switch (op.kind) {
    case "hunks":
      return op.hunks.reduce(
        (acc, h) => ({ added: acc.added + h.added, removed: acc.removed + h.removed }),
        { added: 0, removed: 0 },
      );
    case "replace": {
      const rows = recordRows(op.oldText.split("\n"), op.newText.split("\n"));
      let added = 0;
      let removed = 0;
      for (const row of rows) {
        if (row.type === "add") added++;
        else if (row.type === "del") removed++;
      }
      return { added, removed };
    }
    case "create":
      return { added: lineCount(op.content), removed: 0 };
    case "delete":
      return op.content === null ? null : { added: 0, removed: lineCount(op.content) };
    case "write":
      return { added: lineCount(op.content), removed: 0 };
    case "unknown":
      return null;
  }
}

interface DraftTurn {
  key: string;
  userText: string;
  userTs: string | null;
  finalSeq: number | null;
  edits: Message[];
}

function finishTurn(draft: DraftTurn, workspacePath: string): TurnEdits | null {
  if (draft.edits.length === 0) return null;
  const byKey = new Map<string, TurnFile>();
  for (const message of draft.edits) {
    for (const edit of editsOfMessage(message)) {
      const key = pathKey(edit.path, workspacePath);
      let file = byKey.get(key);
      if (!file) {
        file = { path: edit.path, key, ops: [], added: 0, removed: 0 };
        byKey.set(key, file);
      }
      file.ops.push(edit.op);
      const stats = opStats(edit.op);
      if (stats === null || file.added === null || file.removed === null) {
        file.added = null;
        file.removed = null;
      } else {
        file.added += stats.added;
        file.removed += stats.removed;
      }
    }
  }
  if (byKey.size === 0) return null;
  const files = [...byKey.values()];
  return {
    key: draft.key,
    userText: draft.userText,
    userTs: draft.userTs,
    finalSeq: draft.finalSeq,
    files,
    added: files.reduce((n, f) => n + (f.added ?? 0), 0),
    removed: files.reduce((n, f) => n + (f.removed ?? 0), 0),
    editSeqs: draft.edits.map((m) => m.seq),
    rev: 0,
  };
}

/** Turns of `messages` that edited files, oldest first. */
export function collectTurnEdits(messages: readonly Message[], workspacePath: string): TurnEdits[] {
  const turns: TurnEdits[] = [];
  let draft: DraftTurn = { key: "start", userText: "", userTs: null, finalSeq: null, edits: [] };
  const flush = () => {
    const done = finishTurn(draft, workspacePath);
    if (done) turns.push(done);
  };
  for (const message of messages) {
    if (message.role === AGENT_STATUS_ROLE) continue;
    if (message.role === "user") {
      // The post-compaction nudge never renders, so it does not split the
      // turn either (the timeline folds its reply into the previous turn).
      if (isResumeNudgeRow(message)) continue;
      flush();
      draft = {
        key: String(message.seq),
        userText: isCompactCommandRow(message) ? "" : message.text,
        userTs: message.ts,
        finalSeq: null,
        edits: [],
      };
      continue;
    }
    if (message.role === "assistant") {
      if (!isPlaceholderMessage(message)) draft.finalSeq = message.seq;
      continue;
    }
    if (editsOfMessage(message).length > 0) draft.edits.push(message);
  }
  flush();
  return turns;
}

function sameTurn(a: TurnEdits, b: TurnEdits): boolean {
  return (
    a.key === b.key &&
    a.finalSeq === b.finalSeq &&
    a.userText === b.userText &&
    a.editSeqs.length === b.editSeqs.length &&
    a.editSeqs.every((seq, i) => seq === b.editSeqs[i]) &&
    a.files.length === b.files.length &&
    a.files.every((f, i) => f.ops.length === b.files[i].ops.length && f.ops.every((op, j) => op === b.files[i].ops[j]))
  );
}

/** Per-timeline builder: rebuilt turns that did not change keep their object
 *  identity, so memoized rows holding them skip re-rendering on stream
 *  flushes. */
export function createTurnEditsBuilder() {
  let previous = new Map<string, TurnEdits>();
  return (messages: readonly Message[], workspacePath: string): TurnEdits[] => {
    const next = new Map<string, TurnEdits>();
    const turns = collectTurnEdits(messages, workspacePath).map((turn) => {
      const prior = previous.get(turn.key);
      const kept = prior && sameTurn(prior, turn) ? prior : { ...turn, rev: prior ? prior.rev + 1 : 0 };
      next.set(kept.key, kept);
      return kept;
    });
    previous = next;
    return turns;
  };
}
