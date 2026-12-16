/** Redo (forward) or revert (reverse) recorded edits on a file's current
 *  content, checking that what the edit recorded is really there. Nothing is
 *  guessed: a hunk whose lines are not found, or found in more than one
 *  equally likely place, fails the whole application.
 *
 *  Content is LF text (./io.ts normalizes on read); `null` = the file does
 *  not exist. */

import type { EditOp, LineHunk } from "./ops";

export type Content = string | null;

export type ApplyFailure =
  /** The recorded text is not in the file (it changed afterwards). */
  | "mismatch"
  /** The recorded text appears in several places. */
  | "ambiguous"
  /** The record cannot be applied exactly (no position, newline-at-end
   *  change, replace-all, whole-file write without the old content). */
  | "inexact"
  /** The engine did not record what changed. */
  | "unknown";

export type ApplyResult = { ok: true; content: Content } | { ok: false; reason: ApplyFailure };

export interface ApplyOptions {
  /** Undo / redo: refuse records that cannot be applied exactly. Display
   *  reconstruction (strict: false) accepts them, since a wrong newline at
   *  the end of a file does not change what the diff shows. */
  strict: boolean;
}

const fail = (reason: ApplyFailure): ApplyResult => ({ ok: false, reason });
const ok = (content: Content): ApplyResult => ({ ok: true, content });

interface Lines {
  lines: string[];
  /** Whether the text ended with a newline (the line array does not carry
   *  the empty string `split` leaves after it). */
  trailingNewline: boolean;
}

function toLines(text: string): Lines {
  if (text === "") return { lines: [], trailingNewline: false };
  const lines = text.split("\n");
  const trailingNewline = lines[lines.length - 1] === "";
  if (trailingNewline) lines.pop();
  return { lines, trailingNewline };
}

function fromLines({ lines, trailingNewline }: Lines): string {
  if (lines.length === 0) return "";
  return lines.join("\n") + (trailingNewline ? "\n" : "");
}

function blockAt(lines: readonly string[], block: readonly string[], at: number): boolean {
  if (at < 0 || at + block.length > lines.length) return false;
  for (let i = 0; i < block.length; i++) {
    if (lines[at + i] !== block[i]) return false;
  }
  return true;
}

/** Where `block` sits in `lines`: at `hint` when it matches there, else the
 *  match nearest to `hint` (or the only match when there is no hint). */
function locate(
  lines: readonly string[],
  block: readonly string[],
  hint: number | undefined,
): number | ApplyFailure {
  if (hint !== undefined && blockAt(lines, block, hint)) return hint;
  const matches: number[] = [];
  for (let at = 0; at + block.length <= lines.length; at++) {
    if (blockAt(lines, block, at)) matches.push(at);
  }
  if (matches.length === 0) return "mismatch";
  if (matches.length === 1) return matches[0];
  if (hint === undefined) return "ambiguous";
  matches.sort((a, b) => Math.abs(a - hint) - Math.abs(b - hint));
  if (Math.abs(matches[0] - hint) === Math.abs(matches[1] - hint)) return "ambiguous";
  return matches[0];
}

/** 0-based index a hunk side starts at, from its recorded 1-based number
 *  (an empty side names the line before the gap). */
function startIndex(start: number | undefined, sideLength: number): number | undefined {
  if (start === undefined) return undefined;
  return sideLength === 0 ? start : start - 1;
}

function applyHunks(
  content: Content,
  hunks: readonly LineHunk[],
  exact: boolean,
  dir: "forward" | "reverse",
  opts: ApplyOptions,
): ApplyResult {
  if (content === null) return fail("mismatch");
  if (opts.strict && !exact) return fail("inexact");
  const text = toLines(content);
  const lines = text.lines;
  // Bottom-up: a splice only moves the lines below it, so the recorded
  // positions of the hunks above stay valid.
  const from = (h: LineHunk) => (dir === "forward" ? h.oldLines : h.newLines);
  const to = (h: LineHunk) => (dir === "forward" ? h.newLines : h.oldLines);
  const hintOf = (h: LineHunk) =>
    startIndex(dir === "forward" ? h.oldStart : h.newStart, from(h).length);
  const ordered = hunks
    .map((h, i) => ({ h, i, hint: hintOf(h) }))
    .sort((a, b) => (b.hint ?? -1) - (a.hint ?? -1) || b.i - a.i);
  for (const { h, hint } of ordered) {
    const block = from(h);
    let at: number;
    if (block.length === 0) {
      // Nothing to look for: only the recorded position says where. That is
      // fine for showing a diff, not for writing a file.
      if (opts.strict || hint === undefined || hint > lines.length) return fail("inexact");
      at = hint;
    } else {
      const found = locate(lines, block, hint);
      if (typeof found === "string") return fail(found);
      at = found;
    }
    lines.splice(at, block.length, ...to(h));
  }
  return ok(fromLines(text));
}

function countOccurrences(haystack: string, needle: string): number {
  if (needle === "") return 0;
  let count = 0;
  for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + needle.length)) {
    count++;
    if (count > 1) return count;
  }
  return count;
}

function applyReplace(
  content: Content,
  op: Extract<EditOp, { kind: "replace" }>,
  dir: "forward" | "reverse",
  opts: ApplyOptions,
): ApplyResult {
  if (content === null) return fail("mismatch");
  const find = dir === "forward" ? op.oldText : op.newText;
  const put = dir === "forward" ? op.newText : op.oldText;
  if (op.all) {
    // Backward there is no telling which occurrences the edit made; forward
    // it is repeatable but cannot check it meets the same file, so undo /
    // redo stay off for it either way.
    if (dir === "reverse" || opts.strict || find === "") return fail("inexact");
    if (!content.includes(find)) return fail("mismatch");
    return ok(content.split(find).join(put));
  }
  // An empty side cannot be found again.
  if (find === "") return fail("inexact");
  const count = countOccurrences(content, find);
  if (count === 0) return fail("mismatch");
  if (count > 1) return fail("ambiguous");
  const at = content.indexOf(find);
  return ok(content.slice(0, at) + put + content.slice(at + find.length));
}

/** Apply one recorded edit forward (redo) or backward (revert). */
export function applyOp(
  content: Content,
  op: EditOp,
  dir: "forward" | "reverse",
  opts: ApplyOptions,
): ApplyResult {
  switch (op.kind) {
    case "unknown":
      return fail("unknown");
    case "hunks": {
      const result = applyHunks(content, op.hunks, op.exact, dir, opts);
      if (result.ok || !op.fallback) return result;
      const exact = applyOps(content, op.fallback, dir, opts);
      return exact.ok ? exact : result;
    }
    case "replace":
      return applyReplace(content, op, dir, opts);
    case "create":
      if (dir === "forward") return content === null ? ok(op.content) : fail("mismatch");
      return content === op.content ? ok(null) : fail("mismatch");
    case "delete":
      if (dir === "forward") {
        if (content === null) return fail("mismatch");
        if (op.content === null) return opts.strict ? fail("inexact") : ok(null);
        return content === op.content ? ok(null) : fail("mismatch");
      }
      if (content !== null) return fail("mismatch");
      return op.content === null ? fail("inexact") : ok(op.content);
    case "write":
      // Forward is "the file now holds this", which cannot check what it
      // overwrites (so never for undo / redo); there is no way back.
      if (dir === "reverse" || opts.strict) return fail("inexact");
      return content === op.content ? fail("mismatch") : ok(op.content);
  }
}

/** Apply one turn's edits to a file in order (forward) or in reverse order
 *  (backward); the first failure stops it. */
export function applyOps(
  content: Content,
  ops: readonly EditOp[],
  dir: "forward" | "reverse",
  opts: ApplyOptions,
): ApplyResult {
  let current: Content = content;
  const ordered = dir === "forward" ? ops : [...ops].reverse();
  for (const op of ordered) {
    const result = applyOp(current, op, dir, opts);
    if (!result.ok) return result;
    current = result.content;
  }
  return ok(current);
}
