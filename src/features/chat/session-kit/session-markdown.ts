import type { TFunction } from "i18next";
import type { Message } from "@/lib/ipc";
import { engineName } from "../store/engine-handoff";
import { modelDisplayName } from "../model-display-name";
import { stripAgentBlock } from "../components/agent-block";
import { buildRows, type ProcessItem } from "../components/timeline-rows";
import { formatDuration } from "../components/format-duration";
import { redactImageData, toolImages } from "../components/tool-images";
import { editsOfMessage } from "../turn-changes/ops";
import { opStats } from "../turn-changes/turns";
import { processStats, processSummarySegments } from "./process-stats";
import { commandOfCall, toolOutcome } from "./tool-outcome";
import { toolResultText } from "./tool-result-text";

/**
 * A session as Markdown: 「导出为 Markdown」 writes it with every thinking run
 * and tool call folded into `<details>`; 「复制整段对话」 copies the same
 * document with only the questions and answers.
 *
 * It walks the rows the timeline renders (`buildRows`): placeholder segments,
 * hidden status rows and the post-compaction nudge drop out the same way, a
 * process group here is exactly one folded group there, and its `<summary>`
 * is that group's folded line. Cards the app draws over the conversation
 * (grants, question and plan dialogs) are app UI, not conversation, and stay
 * out. Pictures become placeholders — no base64 reaches the document.
 */

export interface SessionMarkdownSource {
  title: string;
  engine: string;
  sessionId: string;
  workspacePath: string;
  /** The model this app recorded for the session; used only when no reply
   *  names its own. */
  model?: string | null;
  /** Epoch ms of the session's first / last activity (session list). */
  createdAt?: number | null;
  updatedAt?: number | null;
  messages: readonly Message[];
}

export interface SessionMarkdownOptions {
  /** true: thinking and tool calls folded into `<details>`; false: only the
   *  user's messages and the replies' text. */
  process: boolean;
  /** Older history was left out (the loader stopped at its cap). */
  truncated?: boolean;
}

/** Result lines a tool call keeps in the export, and how wide each may be. */
export const MD_RESULT_LINES = 6;
const MD_RESULT_LINE_CHARS = 300;
/** One-line name / argument width. */
const MD_ARG_CHARS = 160;
/** Mirrors engine-handoff: internal contributions ride after this marker. */
const INTERNAL_MARKER = "\n\n[CCGUI internal ";

const MD_DATA_IMAGE = /!\[([^\]\n]*)\]\(\s*<?data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]*>?\s*\)/gi;
const DATA_IMAGE = /data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi;

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const chars = Array.from(text);
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : text;
}

function oneLine(text: string, max: number): string {
  return clip(text.replace(/\s+/g, " ").trim(), max);
}

function longestBacktickRun(text: string): number {
  let longest = 0;
  for (const run of text.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
  return longest;
}

function codeSpan(text: string): string {
  const ticks = "`".repeat(longestBacktickRun(text) + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${ticks}${pad}${text}${pad}${ticks}`;
}

/** A fenced block whose fence outlasts any backtick run inside it. */
function fenced(lines: string[], indent: string): string {
  const fence = "`".repeat(Math.max(3, longestBacktickRun(lines.join("\n")) + 1));
  return [`${fence}text`, ...lines, fence].map((line) => (line ? indent + line : line)).join("\n");
}

/** Inside a `<details>` block, a raw `</details>` in free text would close it
 *  early in renderers that honour HTML. */
function neutralizeDetailsTags(text: string): string {
  return text.replace(/<(\/?)(details|summary)\b/gi, "&lt;$1$2");
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** Local `YYYY-MM-DD HH:mm`. */
export function formatStamp(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** Epoch ms of a row timestamp: RFC3339, or epoch seconds / millis as digits
 *  (the reading the history reader applies). */
function parseTimestamp(ts: string | null | undefined): number | null {
  if (!ts) return null;
  const trimmed = ts.trim();
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    return n < 10_000_000_000 ? n * 1000 : n;
  }
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

function imageLabel(ref: string, t: TFunction): string {
  if (ref.startsWith("data:") || ref.startsWith("ccgui-image:")) return t("sessionKit.mdImage");
  const name = ref.split(/[\\/]/).pop() || ref;
  return t("sessionKit.mdImageNamed", { name });
}

function withoutInlineImages(text: string, t: TFunction): string {
  if (!text.includes("data:image")) return text;
  return text
    .replace(MD_DATA_IMAGE, (_match, alt: string) =>
      alt.trim() ? t("sessionKit.mdImageNamed", { name: alt.trim() }) : t("sessionKit.mdImage"),
    )
    .replace(DATA_IMAGE, () => t("sessionKit.mdImage"));
}

/** What the user wrote, as their bubble shows it: no Bot block, no internal
 *  contribution. */
function userText(message: Message): string {
  const cut = message.text.indexOf(INTERNAL_MARKER);
  const own = cut >= 0 ? message.text.slice(0, cut) : message.text;
  return stripAgentBlock(own).text.trim();
}

/** The one-line 「做了什么」 of a call: the command, the file, the pattern… */
function argSummary(item: ProcessItem): string | null {
  const command = commandOfCall(item.args);
  if (command) return command;
  const args = item.args;
  if (args && typeof args === "object" && !Array.isArray(args)) {
    const record = args as Record<string, unknown>;
    for (const key of ["file_path", "filePath", "notebook_path", "path", "pattern", "query", "url", "description", "prompt"]) {
      const value = record[key];
      if (typeof value === "string" && value.trim()) return value;
    }
  }
  if (item.path) return item.path;
  if (args == null) return null;
  if (typeof args === "string") return args.trim() || null;
  try {
    const json = JSON.stringify(redactImageData(args));
    return json && json !== "{}" && json !== "[]" ? json : null;
  } catch {
    return null;
  }
}

/** 「+3 −1」 for an edit the engine reported in full; null otherwise. */
function editStats(item: ProcessItem): string | null {
  const edits = editsOfMessage({ seq: 0, role: "tool", text: item.text, ts: null, path: item.path, args: item.args, result: item.result });
  let added = 0;
  let removed = 0;
  let known = false;
  for (const edit of edits) {
    const stats = opStats(edit.op);
    if (!stats) continue;
    known = true;
    added += stats.added;
    removed += stats.removed;
  }
  return known ? `+${added} −${removed}` : null;
}

/** The first lines of a call's result. Picture payloads are redacted the way
 *  the timeline's viewer does; a result that is only pictures has no lines
 *  (its placeholders already stand for it). */
function resultLines(result: unknown, hasImages: boolean, t: TFunction): string[] {
  if (result == null) return [];
  const source = hasImages ? redactImageData(result) : result;
  let text = toolResultText(source);
  if (text === null) {
    if (hasImages) return [];
    try {
      text = JSON.stringify(source) ?? "";
    } catch {
      text = String(source);
    }
  }
  const lines = withoutInlineImages(text, t).replace(/\r\n?/g, "\n").replace(/\s+$/, "").split("\n");
  while (lines.length > 0 && !lines[0].trim()) lines.shift();
  if (lines.length === 0) return [];
  const shown = lines.slice(0, MD_RESULT_LINES).map((line) => clip(line.replace(/\s+$/, ""), MD_RESULT_LINE_CHARS));
  if (lines.length > MD_RESULT_LINES) {
    shown.push(t("sessionKit.mdMoreLines", { count: lines.length - MD_RESULT_LINES }));
  }
  return shown;
}

function renderTool(item: ProcessItem, t: TFunction): string {
  const name = oneLine(item.text, MD_ARG_CHARS) || t("chat.toolTypeTool");
  const parts = [codeSpan(name)];
  const arg = argSummary(item);
  if (arg) {
    const summary = oneLine(arg, MD_ARG_CHARS);
    if (summary && summary !== name) parts.push(codeSpan(summary));
  }
  const outcome = toolOutcome(item);
  let preview = true;
  if (outcome.failed) {
    parts.push(`**${t("chat.toolFailed")}**`);
    if (outcome.exitCode !== null) parts.push(t("sessionKit.exitCode", { code: outcome.exitCode }));
    const duration = formatDuration(item.durationMs);
    if (duration) parts.push(duration);
  } else {
    // A successful edit's result is the patch itself; its size says more.
    const stats = editStats(item);
    if (stats) {
      parts.push(stats);
      preview = false;
    }
  }
  const lines = [`- ${parts.join(" · ")}`];
  const images = toolImages(item.result);
  if (images.length > 0) lines.push(`  ${images.map((ref) => imageLabel(ref, t)).join(" ")}`);
  const shown = preview ? resultLines(item.result, images.length > 0, t) : [];
  if (shown.length > 0) lines.push(fenced(shown, "  "));
  return lines.join("\n");
}

function renderThinking(text: string, labelled: boolean, t: TFunction): string {
  const body = neutralizeDetailsTags(text.replace(/\r\n?/g, "\n").trim());
  const quoted = body.split("\n").map((line) => (line.trim() ? `> ${line}` : ">"));
  return (labelled ? [`> **${t("chat.thinkingProcess")}**`, ">", ...quoted] : quoted).join("\n");
}

/** One folded process group: `<details>` with the timeline's own summary. */
function renderProcess(items: ProcessItem[], t: TFunction): string {
  const singleThinking = items.length === 1 && items[0].type === "thinking";
  const summary = processSummarySegments(t, processStats(items), singleThinking)
    .map((segment) => segment.text)
    .join(" · ");
  const blocks: string[] = [];
  let tools: string[] = [];
  const flushTools = () => {
    if (tools.length > 0) blocks.push(tools.join("\n"));
    tools = [];
  };
  for (const item of items) {
    if (item.type === "thinking") {
      flushTools();
      if (item.text.trim()) blocks.push(renderThinking(item.text, !singleThinking, t));
    } else {
      tools.push(renderTool(item, t));
    }
  }
  flushTools();
  const escaped = summary.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  return ["<details>", `<summary>${escaped}</summary>`, "", ...blocks.flatMap((block) => [block, ""]), "</details>"].join("\n");
}

function headerLines(source: SessionMarkdownSource, t: TFunction): string[] {
  const lines = [t("sessionKit.mdEngine", { value: engineName(source.engine) })];
  const models: string[] = [];
  for (const message of source.messages) {
    if (message.role !== "assistant" || !message.model) continue;
    const name = modelDisplayName(message.model);
    if (name && !models.includes(name)) models.push(name);
  }
  if (models.length === 0 && source.model) models.push(modelDisplayName(source.model));
  if (models.length > 0) {
    lines.push(t("sessionKit.mdModel", { value: models.join(t("sessionKit.mdListSeparator")) }));
  }
  if (source.workspacePath) lines.push(t("sessionKit.mdWorkspace", { value: codeSpan(source.workspacePath) }));
  if (source.sessionId) lines.push(t("sessionKit.mdSessionId", { value: codeSpan(source.sessionId) }));
  let first: number | null = null;
  let last: number | null = null;
  for (const message of source.messages) {
    const at = parseTimestamp(message.ts);
    if (at === null) continue;
    first ??= at;
    last = at;
  }
  const start = source.createdAt ?? first;
  const end = source.updatedAt ?? last;
  if (start != null && end != null && formatStamp(start) !== formatStamp(end)) {
    lines.push(t("sessionKit.mdTimeRange", { start: formatStamp(start), end: formatStamp(end) }));
  } else if (start != null || end != null) {
    lines.push(t("sessionKit.mdTimeAt", { time: formatStamp((start ?? end) as number) }));
  }
  return lines.map((line) => `- ${line}`);
}

export function buildSessionMarkdown(
  source: SessionMarkdownSource,
  options: SessionMarkdownOptions,
  t: TFunction,
): string {
  const title = oneLine(source.title, 200) || t("sessionKit.mdUntitled");
  const blocks: string[] = [`# ${title}`, headerLines(source, t).join("\n")];
  if (options.truncated) blocks.push(`*${t("sessionKit.mdTruncated")}*`);
  let turn = 0;
  let replyOpen = false;
  let rendered = 0;
  const openTurn = (ts: string | null) => {
    turn += 1;
    const at = parseTimestamp(ts);
    const heading = t("sessionKit.mdTurn", { index: turn });
    blocks.push(`## ${at === null ? heading : `${heading} · ${formatStamp(at)}`}`);
    replyOpen = false;
  };
  const openReply = () => {
    if (turn === 0) openTurn(null);
    if (!replyOpen) blocks.push(`**${t("sessionKit.mdAssistant")}**`);
    replyOpen = true;
  };
  for (const row of buildRows(source.messages as Message[])) {
    if (row.kind === "curtain") {
      // A compaction, and a goal that goes on, end the reply in front of them;
      // what follows answers anew.
      if (options.process) {
        blocks.push(`*${t(row.goal ? "chat.goal.resumed" : "chat.compactedContext")}*`);
      }
      replyOpen = false;
      continue;
    }
    if (row.kind === "process") {
      if (!options.process) continue;
      openReply();
      blocks.push(renderProcess(row.items, t));
      rendered++;
      continue;
    }
    const message = row.message;
    if (message.role === "user") {
      openTurn(message.ts);
      blocks.push(`**${t("sessionKit.mdUser")}**`);
      const text = withoutInlineImages(userText(message), t);
      const images = (message.images ?? []).map((ref) => imageLabel(ref, t));
      if (text) blocks.push(text);
      if (images.length > 0) blocks.push(images.join(" "));
      if (!text && images.length === 0) blocks.push(`*${t("sessionKit.mdNoText")}*`);
      rendered++;
      continue;
    }
    if (message.role !== "assistant") continue;
    const text = withoutInlineImages(message.text, t).trim();
    if (!text) continue;
    openReply();
    blocks.push(text);
    rendered++;
  }
  if (rendered === 0) blocks.push(`*${t("sessionKit.mdEmpty")}*`);
  return `${blocks.join("\n\n")}\n`;
}

/** 「会话标题-日期.md」: characters a file system refuses become 「_」. */
export function markdownFileName(title: string, at: Date, fallback: string): string {
  const cleaned = Array.from(
    title
      .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]+/g, "_")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/^[.\s_]+|[.\s_]+$/g, ""),
  )
    .slice(0, 60)
    .join("")
    .trim();
  const date = `${at.getFullYear()}-${pad2(at.getMonth() + 1)}-${pad2(at.getDate())}`;
  return `${cleaned || fallback}-${date}.md`;
}
