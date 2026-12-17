import type { TFunction } from "i18next";
import type { ProcessItem, TimelineRow } from "../components/timeline-rows";
import { toolTypeKey } from "../components/tool-type";
import { commandOfCall, toolOutcome } from "./tool-outcome";

/**
 * What one run of thinking / tool steps did — the facts on its folded line.
 *
 * The line keeps its existing label (「思考 N 次 工具调用 M 次」: the steps)
 * and only adds what is shown nowhere else: how many calls ran a shell
 * command, and how many failed. Files changed and time taken are not
 * repeated here — the turn's 「已编辑 N 个文件」 card and the reply's 「耗时」
 * meta already carry them.
 */
export interface ProcessStats {
  thinking: number;
  /** Tool calls (the 「工具调用 N 次」 steps). */
  tools: number;
  /** Tool calls that ran a shell command. */
  commands: number;
  failures: number;
}

export type ProcessSummarySegment = { text: string; tone?: "error" };

/** A shell command: the call's arguments name one and the call is a shell
 *  tool — or the row is labelled by the command itself, as Codex rows are. */
export function isCommandCall(call: Pick<ProcessItem, "text" | "args">): boolean {
  const command = commandOfCall(call.args);
  if (command === null) return false;
  return call.text.trim() === command || toolTypeKey(call.text) === "toolTypeShell";
}

export function processStats(items: readonly ProcessItem[]): ProcessStats {
  let thinking = 0;
  let tools = 0;
  let commands = 0;
  let failures = 0;
  for (const item of items) {
    if (item.type === "thinking") {
      thinking++;
      continue;
    }
    tools++;
    if (isCommandCall(item)) commands++;
    if (toolOutcome(item).failed) failures++;
  }
  return { thinking, tools, commands, failures };
}

/** The process line's leading label: a lone thinking block is titled by the
 *  header itself; mixed runs read 「思考 N 次 工具调用 M 次」. */
export function processSummaryLabel(
  t: TFunction,
  stats: Pick<ProcessStats, "thinking" | "tools">,
  singleThinking: boolean,
): string {
  const { thinking, tools } = stats;
  return singleThinking
    ? t("chat.thinkingProcess")
    : thinking > 0 && tools > 0
      ? t("chat.processSummary", { thinking, tools })
      : thinking > 0
        ? t("chat.thinkingCount", { count: thinking })
        : t("chat.toolCalls", { count: tools });
}

/** The whole folded line as segments joined by 「 · 」: the label, then only
 *  the facts that are there (never 「0 个失败」). Failures carry the error tone. */
export function processSummarySegments(
  t: TFunction,
  stats: ProcessStats,
  singleThinking: boolean,
): ProcessSummarySegment[] {
  const segments: ProcessSummarySegment[] = [{ text: processSummaryLabel(t, stats, singleThinking) }];
  if (stats.commands > 0) segments.push({ text: t("sessionKit.commands", { count: stats.commands }) });
  if (stats.failures > 0) {
    segments.push({ text: t("sessionKit.failures", { count: stats.failures }), tone: "error" });
  }
  return segments;
}

/** Tool steps and failures of one timeline row, cached per row object (rows
 *  keep their identity until their items change). */
const rowCounts = new WeakMap<TimelineRow, { steps: number; failures: number }>();
const NONE = { steps: 0, failures: 0 };

export function rowStepCounts(row: TimelineRow): { steps: number; failures: number } {
  if (row.kind !== "process") return NONE;
  let counts = rowCounts.get(row);
  if (!counts) {
    let steps = 0;
    let failures = 0;
    for (const item of row.items) {
      if (item.type !== "tool") continue;
      steps++;
      if (toolOutcome(item).failed) failures++;
    }
    counts = { steps, failures };
    rowCounts.set(row, counts);
  }
  return counts;
}
