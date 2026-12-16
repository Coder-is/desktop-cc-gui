/** What one edit-class tool call did to one file, in an engine-neutral shape
 *  the turn-changes card and panel can diff and revert (see ./apply.ts).
 *
 *  Sources, best first:
 *  - Claude Edit / Write / MultiEdit results (`tool_use_result`, kept by the
 *    host only for these tools — engine/mod.rs `claude_edit_result`):
 *    `structuredPatch` line hunks with their real line numbers, or a create
 *    with the whole new file.
 *  - Codex app-server file changes (engine/codex_app.rs, one row per file):
 *    `{ path, kind, diff }` — a unified diff for updates, the content for
 *    adds and deletes.
 *  - Generic edit arguments (every other engine): old/new strings,
 *    Antigravity's Target/Replacement, a whole-file `content`, or a unified
 *    `patch`.
 *  An engine that only names the file (Antigravity's live stream reports the
 *  path alone) yields an `unknown` op: the file is listed, nothing more. */

import type { Message } from "@/lib/ipc";
import { isEditToolLabel } from "../components/agent-task-steps";

/** One contiguous change of a line diff: the lines it covers before (context
 *  + removed) and after (context + added). `oldStart` / `newStart` are the
 *  1-based numbers the diff recorded; for an empty side they name the line
 *  before the gap, as unified diffs do (0 = start of file). */
export interface LineHunk {
  oldStart?: number;
  newStart?: number;
  oldLines: string[];
  newLines: string[];
  /** Lines the hunk adds / removes (its `+` / `-` lines). */
  added: number;
  removed: number;
}

export type EditOp =
  /** Line hunks. `exact` is false when the diff also changed whether the file
   *  ends with a newline ("\ No newline at end of file"), which the hunks
   *  alone cannot redo or revert. `fallback`: the same edit as exact string
   *  replacements, tried when the hunks do not match — Claude Code's
   *  `structuredPatch` shows every tab as two spaces (seen on Go files), while
   *  the call's own old/new strings keep the real text. */
  | { kind: "hunks"; hunks: LineHunk[]; exact: boolean; fallback?: EditOp[] }
  /** Search and replace without positions; `all` = every occurrence. */
  | { kind: "replace"; oldText: string; newText: string; all: boolean }
  /** The file was created with this content. */
  | { kind: "create"; content: string }
  /** The file was deleted; `content` is what it held, when reported. */
  | { kind: "delete"; content: string | null }
  /** The whole file was written; what it held before is not known. */
  | { kind: "write"; content: string }
  /** The engine only named the file. */
  | { kind: "unknown" };

export interface FileEdit {
  /** As the engine reported it: absolute, or relative to the workspace. */
  path: string;
  op: EditOp;
}

/** Line endings inside recorded text are compared against file content read
 *  as LF (see ./io.ts), so every recorded string is LF too. */
export function toLf(text: string): string {
  return text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed.startsWith("{")) return null;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  return null;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** Body lines of one hunk (` ` context, `-` removed, `+` added, `\` marker)
 *  into a LineHunk. `counts` (from the header, when known) decide where the
 *  hunk ends, so an empty context line that lost its leading space still
 *  counts as context. Returns the hunk, how many lines it consumed, and
 *  whether a no-newline marker appeared. */
function readHunkBody(
  lines: readonly string[],
  from: number,
  hunk: LineHunk,
  counts: { old: number; new: number } | null,
): { next: number; marker: boolean } {
  let i = from;
  let marker = false;
  const done = () =>
    counts !== null && hunk.oldLines.length >= counts.old && hunk.newLines.length >= counts.new;
  while (i < lines.length && !done()) {
    const raw = lines[i];
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (HUNK_HEADER.test(line)) break;
    if (line.startsWith("\\")) {
      marker = true;
      i++;
      continue;
    }
    const tag = line[0];
    const body = line.slice(1);
    if (tag === "+") {
      hunk.newLines.push(body);
      hunk.added++;
    } else if (tag === "-") {
      hunk.oldLines.push(body);
      hunk.removed++;
    } else if (tag === " " || line === "") {
      // Without header counts an empty line is the end of the diff text.
      if (line === "" && counts === null) break;
      hunk.oldLines.push(tag === " " ? body : "");
      hunk.newLines.push(tag === " " ? body : "");
    } else break;
    i++;
  }
  // A trailing marker right after the last counted line belongs to it.
  if (i < lines.length && lines[i].startsWith("\\")) {
    marker = true;
    i++;
  }
  return { next: i, marker };
}

/** Hunks of a unified diff (file headers and anything before the first
 *  `@@` are skipped). Null when the text holds no hunk. */
export function parseUnifiedDiff(text: string): { hunks: LineHunk[]; exact: boolean } | null {
  const lines = text.split("\n");
  const hunks: LineHunk[] = [];
  let exact = true;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i].endsWith("\r") ? lines[i].slice(0, -1) : lines[i];
    const m = HUNK_HEADER.exec(line);
    if (!m) {
      i++;
      continue;
    }
    const hunk: LineHunk = {
      oldStart: Number(m[1]),
      newStart: Number(m[3]),
      oldLines: [],
      newLines: [],
      added: 0,
      removed: 0,
    };
    const counts = {
      old: m[2] === undefined ? 1 : Number(m[2]),
      new: m[4] === undefined ? 1 : Number(m[4]),
    };
    const { next, marker } = readHunkBody(lines, i + 1, hunk, counts);
    if (marker) exact = false;
    hunks.push(hunk);
    i = next;
  }
  return hunks.length > 0 ? { hunks, exact } : null;
}

/** Claude's `structuredPatch`: `[{ oldStart, oldLines, newStart, newLines,
 *  lines }]` where `lines` are prefixed body lines. Null when malformed. */
export function parseStructuredPatch(patch: unknown): { hunks: LineHunk[]; exact: boolean } | null {
  if (!Array.isArray(patch)) return null;
  const hunks: LineHunk[] = [];
  let exact = true;
  for (const raw of patch) {
    const h = asRecord(raw);
    if (!h || !Array.isArray(h.lines)) return null;
    const lines = h.lines.filter((l): l is string => typeof l === "string");
    const hunk: LineHunk = {
      oldStart: typeof h.oldStart === "number" ? h.oldStart : undefined,
      newStart: typeof h.newStart === "number" ? h.newStart : undefined,
      oldLines: [],
      newLines: [],
      added: 0,
      removed: 0,
    };
    const counts =
      typeof h.oldLines === "number" && typeof h.newLines === "number"
        ? { old: h.oldLines, new: h.newLines }
        : null;
    const { marker } = readHunkBody(lines, 0, hunk, counts);
    if (marker) exact = false;
    hunks.push(hunk);
  }
  return { hunks, exact };
}

/** The new file a unified diff describes when it only adds (a created file
 *  shown as a diff), or the old file when it only removes. */
function wholeSide(
  parsed: { hunks: LineHunk[]; exact: boolean },
  side: "new" | "old",
): string | null {
  const lines: string[] = [];
  for (const h of parsed.hunks) {
    const other = side === "new" ? h.oldLines : h.newLines;
    if (other.length > 0) return null;
    lines.push(...(side === "new" ? h.newLines : h.oldLines));
  }
  // The marker means the file did not end with a newline.
  return lines.join("\n") + (parsed.exact && lines.length > 0 ? "\n" : "");
}

/** Claude Edit / Write / MultiEdit result, as the host forwards it. What the
 *  tool reports is what reached the file: Claude Code may adjust the text it
 *  was given (it adds frontmatter to memory files it writes, normalizes
 *  quotes when matching an Edit), so the result's own content and strings
 *  win over the call's input, which is only the last resort. */
function claudeEdit(result: unknown, args: Record<string, unknown>): FileEdit | null {
  const r = asRecord(result);
  const filePath = r && str(r.filePath);
  if (!r || !filePath) return null;
  if (r.type === "create" && typeof r.content === "string") {
    return { path: filePath, op: { kind: "create", content: toLf(r.content) } };
  }
  const parsed = parseStructuredPatch(r.structuredPatch);
  if (!parsed) return null;
  const op: EditOp = { kind: "hunks", hunks: parsed.hunks, exact: parsed.exact };
  const fallback = claudeFallback(r) ?? claudeFallback(args);
  if (fallback) op.fallback = fallback;
  return { path: filePath, op };
}

/** The exact replacements an Edit (old/new strings) or MultiEdit (`edits`)
 *  made, in order, from the tool result (`oldString` / `newString`) or the
 *  call (`old_string` / `new_string`); undefined when neither spells them
 *  out. */
function claudeFallback(source: Record<string, unknown>): EditOp[] | undefined {
  const all = source.replace_all === true || source.replaceAll === true;
  const single =
    replaceOp(source.oldString, source.newString, all) ?? replaceOp(source.old_string, source.new_string, all);
  if (single) return [single];
  if (!Array.isArray(source.edits)) return undefined;
  const ops: EditOp[] = [];
  for (const raw of source.edits) {
    const e = asRecord(raw);
    const eAll = e?.replace_all === true || e?.replaceAll === true;
    const op = e && (replaceOp(e.old_string, e.new_string, eAll) ?? replaceOp(e.oldString, e.newString, eAll));
    if (!op) return undefined;
    ops.push(op);
  }
  return ops.length > 0 ? ops : undefined;
}

/** Codex app-server file change row: `{ path, kind, diff }`. `kind` is a
 *  tag string or `{ type, move_path }`. */
function codexChange(args: Record<string, unknown>): FileEdit | null {
  const path = str(args.path);
  const diff = str(args.diff);
  if (!path || diff === undefined || !("kind" in args)) return null;
  const kindRecord = asRecord(args.kind);
  const kind = (str(args.kind) ?? (kindRecord && str(kindRecord.type)) ?? "").toLowerCase();
  const moved = kindRecord && (str(kindRecord.move_path) ?? str(kindRecord.movePath));
  const parsed = parseUnifiedDiff(diff);
  if (kind === "add") {
    const content = parsed ? wholeSide(parsed, "new") : toLf(diff);
    return { path, op: content === null ? { kind: "unknown" } : { kind: "create", content } };
  }
  if (kind === "delete") {
    const content = parsed ? wholeSide(parsed, "old") : diff ? toLf(diff) : null;
    return { path, op: { kind: "delete", content } };
  }
  // A rename moves the change to another path; listing it is all we do.
  if (moved || !parsed) return { path, op: { kind: "unknown" } };
  return { path, op: { kind: "hunks", hunks: parsed.hunks, exact: parsed.exact } };
}

/** The path a generic edit call names. */
function argPath(args: Record<string, unknown>): string | undefined {
  return (
    str(args.file_path) ??
    str(args.filePath) ??
    str(args.path) ??
    str(args.Path) ??
    str(args.TargetFile) ??
    str(args.target_file)
  );
}

function replaceOp(
  oldText: unknown,
  newText: unknown,
  all: boolean,
): EditOp | null {
  if (typeof oldText !== "string" || typeof newText !== "string") return null;
  return { kind: "replace", oldText: toLf(oldText), newText: toLf(newText), all };
}

/** Everything else: old/new strings (Claude-style, Pi, OpenCode, Kimi),
 *  MultiEdit-style `edits`, Antigravity's Target/Replacement (every
 *  occurrence), a whole-file `content`, or a unified `patch` / `diff`. */
function genericEdits(path: string, args: Record<string, unknown>): FileEdit[] {
  const ops: EditOp[] = [];
  const all = args.replace_all === true || args.replaceAll === true;
  const single =
    replaceOp(args.old_string ?? args.oldString ?? args.old_str ?? args.oldText, args.new_string ?? args.newString ?? args.new_str ?? args.newText, all) ??
    replaceOp(args.Target, args.Replacement, true);
  if (single) ops.push(single);
  const edits = Array.isArray(args.edits) ? args.edits : Array.isArray(args.Edits) ? args.Edits : null;
  if (edits) {
    for (const raw of edits) {
      const e = asRecord(raw);
      if (!e) continue;
      const op =
        replaceOp(
          e.old_string ?? e.oldString ?? e.oldText,
          e.new_string ?? e.newString ?? e.newText,
          e.replace_all === true || e.replaceAll === true,
        ) ?? replaceOp(e.Target, e.Replacement, true);
      if (op) ops.push(op);
    }
  }
  if (ops.length === 0) {
    const patch = str(args.patch) ?? str(args.diff);
    const parsed = patch !== undefined ? parseUnifiedDiff(patch) : null;
    if (parsed) ops.push({ kind: "hunks", hunks: parsed.hunks, exact: parsed.exact });
    else {
      const content = str(args.content) ?? str(args.Content) ?? str(args.contents);
      if (content !== undefined) ops.push({ kind: "write", content: toLf(content) });
    }
  }
  if (ops.length === 0) ops.push({ kind: "unknown" });
  return ops.map((op) => ({ path, op }));
}

const editsCache = new WeakMap<Message, FileEdit[]>();
const NONE: FileEdit[] = [];

/** Claude Code's own edit tools. The host keeps their structured result
 *  whenever the edit applied (engine/claude.rs `claude_edit_result`) and
 *  drops the result of a failed or denied call, so a row of these tools with
 *  no result did not change the file. */
const CLAUDE_EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit"]);

function resultText(result: unknown): string {
  if (typeof result === "string") return result;
  if (Array.isArray(result)) {
    return result
      .map((part) => (typeof part === "string" ? part : (asRecord(part)?.text as string | undefined) ?? ""))
      .join("\n");
  }
  return "";
}

/** The tool says the edit did not happen: Claude's `<tool_use_error>` text,
 *  an error flag, or a Codex file change that failed or was declined. */
function failedResult(result: unknown): boolean {
  const text = resultText(result);
  if (text && /<tool_use_error>|^\s*(?:error|failed)\b/i.test(text)) return true;
  const r = asRecord(result);
  if (!r) return false;
  if (r.is_error === true || r.isError === true) return true;
  const status = typeof r.status === "string" ? r.status.toLowerCase() : "";
  return ["failed", "declined", "rejected", "error", "cancelled", "canceled"].includes(status);
}

/** The file edits one tool row records, in the order they happened. Empty for
 *  rows that are not edit-class tools, and for edits that did not apply.
 *  Cached per message identity: a row's args/result never change in place (a
 *  result patch replaces the row). */
export function editsOfMessage(message: Message): FileEdit[] {
  if (message.role !== "tool" || !isEditToolLabel(message.text)) return NONE;
  const cached = editsCache.get(message);
  if (cached) return cached;
  const edits = computeEdits(message);
  editsCache.set(message, edits);
  return edits;
}

function computeEdits(message: Message): FileEdit[] {
  const args = asRecord(message.args) ?? {};
  const claude = claudeEdit(message.result, args);
  if (claude) return [claude];
  if (failedResult(message.result)) return NONE;
  if (CLAUDE_EDIT_TOOLS.has(message.text.trim()) && message.result == null) return NONE;
  const codex = codexChange(args);
  if (codex) return [codex];
  const path = message.path ?? argPath(args);
  // Tool rows also record non-file targets (xd:// endpoints, URLs); real
  // file paths never carry a URI scheme (same rule as deriveEditedFiles).
  if (!path || /^[a-z][a-z0-9+.-]*:\/\//i.test(path)) return NONE;
  return genericEdits(path, args);
}
