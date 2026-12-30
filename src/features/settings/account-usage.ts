/** Pure aggregation for 设置 → 账号's usage panel. Input rows come from
 *  `account_usage_query` (local day × CLI × model × project groups built from
 *  each CLI's own logs); everything here is display math over them. */

import type { AccountUsageRow } from "@/lib/ipc";

/** Local `YYYY-MM-DD` for a date. */
export function localDay(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/** Shift a local `YYYY-MM-DD` by whole days (DST-safe: noon anchor). */
export function addDays(day: string, delta: number): string {
  const [y, m, d] = day.split("-").map(Number);
  const date = new Date(y, m - 1, d, 12);
  date.setDate(date.getDate() + delta);
  return localDay(date);
}

/** Every token the model processed: uncached input, output, cache traffic
 *  (cache reads included). The 总 Tokens card says so in its hint. */
export function rowTokens(row: AccountUsageRow): number {
  return row.input + row.output + row.cacheRead + row.cacheWrite;
}

// ── filters ─────────────────────────────────────────────────────────────────

export type UsageRange = "today" | "7d" | "30d" | "all";
export const USAGE_RANGES: readonly UsageRange[] = ["today", "7d", "30d", "all"];

/** First local day a range covers; null = all history. */
export function rangeStart(range: UsageRange, today: string): string | null {
  if (range === "today") return today;
  if (range === "7d") return addDays(today, -6);
  if (range === "30d") return addDays(today, -29);
  return null;
}

export interface UsageFilter {
  /** Engine id; null = every engine. */
  engine: string | null;
  /** Model id; null = every model. */
  model: string | null;
  /** First local day included; null = all history. */
  fromDay: string | null;
}

export function filterRows(rows: AccountUsageRow[], filter: UsageFilter): AccountUsageRow[] {
  return rows.filter(
    (row) =>
      (filter.engine == null || row.engine === filter.engine) &&
      (filter.model == null || row.model === filter.model) &&
      (filter.fromDay == null || row.bucket.slice(0, 10) >= filter.fromDay),
  );
}

/** Engines the history knows, the reading layer's order first. */
const ENGINE_ORDER = ["claude", "codex", "pi", "omp"];

/** Engines with any request in `rows`, in a stable order (so the filter's
 *  icons do not jump when the range changes). */
export function enginesWithData(rows: AccountUsageRow[]): string[] {
  const seen = new Set(rows.filter((row) => row.requests > 0).map((row) => row.engine));
  const known = ENGINE_ORDER.filter((id) => seen.has(id));
  const other = [...seen].filter((id) => !ENGINE_ORDER.includes(id)).sort();
  return [...known, ...other];
}

/** Models with any request in `rows`, most tokens first. */
export function modelsWithData(rows: AccountUsageRow[]): string[] {
  const tokens = new Map<string, number>();
  for (const row of rows) {
    if (row.requests > 0) tokens.set(row.model, (tokens.get(row.model) ?? 0) + rowTokens(row));
  }
  return [...tokens.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([model]) => model);
}

// ── totals ──────────────────────────────────────────────────────────────────

export interface UsageTotals {
  requests: number;
  tokens: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  /** Estimated USD over the rows with a known price; null when none has one. */
  cost: number | null;
  /** Requests of models without a known price (not in `cost`). */
  unpricedRequests: number;
  /** Requests with a known speed, their output tokens and duration (ms). */
  timedRequests: number;
  timedOutput: number;
  timedMs: number;
}

function addCost(sum: number | null, cost: number | null | undefined): number | null {
  return cost == null ? sum : (sum ?? 0) + cost;
}

export function totalsOf(rows: AccountUsageRow[]): UsageTotals {
  const totals: UsageTotals = {
    requests: 0,
    tokens: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
    cost: null,
    unpricedRequests: 0,
    timedRequests: 0,
    timedOutput: 0,
    timedMs: 0,
  };
  for (const row of rows) {
    totals.requests += row.requests;
    totals.tokens += rowTokens(row);
    totals.input += row.input;
    totals.output += row.output;
    totals.cacheRead += row.cacheRead;
    totals.cacheWrite += row.cacheWrite;
    totals.reasoning += row.reasoning;
    totals.cost = addCost(totals.cost, row.cost);
    if (row.cost == null) totals.unpricedRequests += row.requests;
    totals.timedRequests += row.timedRequests ?? 0;
    totals.timedOutput += row.timedOutput ?? 0;
    totals.timedMs += row.timedMs ?? 0;
  }
  return totals;
}

/** Share of prompt tokens served from cache: read / (input + read + write). */
export function cacheHitRate(t: { input: number; cacheRead: number; cacheWrite: number }): number | null {
  const prompt = t.input + t.cacheRead + t.cacheWrite;
  return prompt > 0 ? t.cacheRead / prompt : null;
}

/** Output tokens per second over the timed requests; null without any. */
export function averageSpeed(t: { timedOutput: number; timedMs: number }): number | null {
  return t.timedMs > 0 ? (t.timedOutput * 1000) / t.timedMs : null;
}

/** A response's speed is shown only when it took at least this long and
 *  wrote at least this many tokens; below that latency dominates the figure.
 *  The average speed uses the same rule (src-tauri usage_stats/timing.rs). */
export const SPEED_MIN_DURATION_MS = 1_000;
export const SPEED_MIN_OUTPUT = 50;

/** Output tokens per second of one response, or null under the rule above
 *  (and for records without a duration). */
export function outputSpeed(output: number, durationMs: number | null | undefined): number | null {
  if (durationMs == null || durationMs < SPEED_MIN_DURATION_MS || output < SPEED_MIN_OUTPUT) return null;
  return (output * 1000) / durationMs;
}

// ── history (streaks, peak) ─────────────────────────────────────────────────

export interface UsageSummary {
  peak: { day: string; tokens: number } | null;
  longestStreak: number;
  /** Consecutive active days ending today (or yesterday, before today's first use). */
  currentStreak: number;
  activeDays: number;
}

export function summarize(rows: AccountUsageRow[], today: string): UsageSummary {
  const daily = dailyValues(rows, "tokens");
  let peak: UsageSummary["peak"] = null;
  for (const [day, tokens] of daily) {
    if (tokens > 0 && (!peak || tokens > peak.tokens)) peak = { day, tokens };
  }
  const active = [...daily.keys()].filter((day) => (daily.get(day) ?? 0) > 0).sort();
  let longestStreak = 0;
  let run = 0;
  let previous = "";
  for (const day of active) {
    run = previous && addDays(previous, 1) === day ? run + 1 : 1;
    longestStreak = Math.max(longestStreak, run);
    previous = day;
  }
  const activeOn = (day: string) => (daily.get(day) ?? 0) > 0;
  let cursor = activeOn(today) ? today : addDays(today, -1);
  let currentStreak = 0;
  while (activeOn(cursor)) {
    currentStreak += 1;
    cursor = addDays(cursor, -1);
  }
  return { peak, longestStreak, currentStreak, activeDays: active.length };
}

// ── heatmap ─────────────────────────────────────────────────────────────────

export type HeatMetric = "tokens" | "requests" | "cost";
export const HEAT_METRICS: readonly HeatMetric[] = ["tokens", "requests", "cost"];

/** Per local day value of `metric`; cost sums known prices only. */
export function dailyValues(rows: AccountUsageRow[], metric: HeatMetric): Map<string, number> {
  const daily = new Map<string, number>();
  for (const row of rows) {
    const day = row.bucket.slice(0, 10);
    const value = metric === "tokens" ? rowTokens(row) : metric === "requests" ? row.requests : (row.cost ?? 0);
    daily.set(day, (daily.get(day) ?? 0) + value);
  }
  return daily;
}

export interface HeatCell {
  day: string;
  /** The metric's value on this day. */
  value: number;
  /** 0 = none, 1–4 = quartile of the active days' volume. */
  level: 0 | 1 | 2 | 3 | 4;
  /** Day after `today` (the grid's last column runs to Saturday). */
  future: boolean;
}

/** Quartile thresholds over the non-zero values. */
function levelOf(value: number, sorted: number[]): HeatCell["level"] {
  if (value <= 0 || sorted.length === 0) return 0;
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
  if (value >= at(0.75)) return 4;
  if (value >= at(0.5)) return 3;
  if (value >= at(0.25)) return 2;
  return 1;
}

/** GitHub-style grid: `weeks` columns of Sunday→Saturday, ending with the
 *  week that contains `today`. */
export function heatmapWeeks(daily: Map<string, number>, today: string, weeks = 53): HeatCell[][] {
  const [y, m, d] = today.split("-").map(Number);
  const weekday = new Date(y, m - 1, d, 12).getDay();
  const start = addDays(today, -weekday - (weeks - 1) * 7);
  const values: number[] = [];
  for (let i = 0; i < weeks * 7; i += 1) {
    const day = addDays(start, i);
    if (day <= today && (daily.get(day) ?? 0) > 0) values.push(daily.get(day)!);
  }
  values.sort((a, b) => a - b);
  const grid: HeatCell[][] = [];
  for (let w = 0; w < weeks; w += 1) {
    const column: HeatCell[] = [];
    for (let i = 0; i < 7; i += 1) {
      const day = addDays(start, w * 7 + i);
      const future = day > today;
      const value = future ? 0 : (daily.get(day) ?? 0);
      column.push({ day, value, level: future ? 0 : levelOf(value, values), future });
    }
    grid.push(column);
  }
  return grid;
}

/** Per-week totals for the same columns, levelled against each other. */
export function weeklyTotals(grid: HeatCell[][]): { start: string; value: number; level: HeatCell["level"] }[] {
  const totals = grid.map((column) => ({
    start: column[0].day,
    value: column.reduce((sum, cell) => sum + cell.value, 0),
  }));
  const sorted = totals.map((t) => t.value).filter((v) => v > 0).sort((a, b) => a - b);
  return totals.map((t) => ({ ...t, level: levelOf(t.value, sorted) }));
}

/** Month label per column: the month's number where a new month starts. */
export function monthLabels(grid: HeatCell[][]): (number | null)[] {
  let previous = -1;
  return grid.map((column) => {
    const month = Number(column[0].day.slice(5, 7));
    if (month === previous) return null;
    previous = month;
    return month;
  });
}

// ── per model / per project ─────────────────────────────────────────────────

export interface GroupUsage {
  requests: number;
  tokens: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** Sum of known costs; null when no row of the group has a price. */
  cost: number | null;
}

export interface ModelGroup extends GroupUsage {
  engine: string;
  model: string;
}

export interface ProjectGroup extends GroupUsage {
  /** Session working directory; null when the logs carry none. */
  project: string | null;
}

function emptyGroup(): GroupUsage {
  return { requests: 0, tokens: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: null };
}

function addRow(group: GroupUsage, row: AccountUsageRow) {
  group.requests += row.requests;
  group.tokens += rowTokens(row);
  group.input += row.input;
  group.output += row.output;
  group.cacheRead += row.cacheRead;
  group.cacheWrite += row.cacheWrite;
  group.cost = addCost(group.cost, row.cost);
}

/** Engine × model groups, most tokens first. */
export function groupByModel(rows: AccountUsageRow[]): ModelGroup[] {
  const groups = new Map<string, ModelGroup>();
  for (const row of rows) {
    const key = `${row.engine}\u0000${row.model}`;
    let group = groups.get(key);
    if (!group) {
      group = { ...emptyGroup(), engine: row.engine, model: row.model };
      groups.set(key, group);
    }
    addRow(group, row);
  }
  return [...groups.values()].filter((g) => g.requests > 0).sort((a, b) => b.tokens - a.tokens);
}

/** Project (session cwd) groups, most tokens first. */
export function groupByProject(rows: AccountUsageRow[]): ProjectGroup[] {
  const groups = new Map<string, ProjectGroup>();
  for (const row of rows) {
    const project = row.project ?? null;
    const key = project ?? "\u0000";
    let group = groups.get(key);
    if (!group) {
      group = { ...emptyGroup(), project };
      groups.set(key, group);
    }
    addRow(group, row);
  }
  return [...groups.values()].filter((g) => g.requests > 0).sort((a, b) => b.tokens - a.tokens);
}

// ── formatting ──────────────────────────────────────────────────────────────

/** `$1.23`; small per-request amounts keep four decimals (`$0.0840`). */
export function money(cost: number | null | undefined, fine = false): string {
  if (cost == null) return "—";
  return `$${cost.toFixed(fine && Math.abs(cost) < 1 ? 4 : 2)}`;
}

const unitPrice = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4, useGrouping: false });

/** USD per token → USD per million tokens, to the digits vendors print
 *  ($0.075, not $0.07), so it can be compared with their price pages. */
export function perMillion(price: number | null | undefined): string {
  if (price == null) return "—";
  const value = price * 1_000_000;
  return `$${value < 0.0001 && value > 0 ? value.toPrecision(2) : unitPrice.format(value)}`;
}

// ── insights ────────────────────────────────────────────────────────────────

export interface UsageInsights {
  topEngine: { engine: string; share: number } | null;
  topModel: { engine: string; model: string; share: number } | null;
  /** Session working directory with the most tokens. */
  topProject: { path: string; share: number } | null;
}

function topOf(totals: Map<string, number>, all: number): { key: string; share: number } | null {
  let best: { key: string; tokens: number } | null = null;
  for (const [key, tokens] of totals) if (tokens > 0 && (!best || tokens > best.tokens)) best = { key, tokens };
  return best && all > 0 ? { key: best.key, share: best.tokens / all } : null;
}

export function usageInsights(rows: AccountUsageRow[]): UsageInsights {
  const engines = new Map<string, number>();
  const models = new Map<string, number>();
  const projects = new Map<string, number>();
  let all = 0;
  for (const row of rows) {
    const tokens = rowTokens(row);
    all += tokens;
    engines.set(row.engine, (engines.get(row.engine) ?? 0) + tokens);
    const modelKey = `${row.engine}\u0000${row.model}`;
    models.set(modelKey, (models.get(modelKey) ?? 0) + tokens);
    if (row.project) projects.set(row.project, (projects.get(row.project) ?? 0) + tokens);
  }
  const engine = topOf(engines, all);
  const model = topOf(models, all);
  const project = topOf(projects, all);
  const [modelEngine, modelId] = model ? model.key.split("\u0000") : ["", ""];
  return {
    topEngine: engine && { engine: engine.key, share: engine.share },
    topModel: model && { engine: modelEngine, model: modelId, share: model.share },
    topProject: project && { path: project.key, share: project.share },
  };
}

/** Local hour (0–23) with the most requests in hourly rows (`YYYY-MM-DDTHH`). */
export function peakHour(hourRows: AccountUsageRow[]): number | null {
  const byHour = new Array<number>(24).fill(0);
  for (const row of hourRows) {
    const hour = Number(row.bucket.slice(11, 13));
    if (Number.isInteger(hour) && hour >= 0 && hour < 24) byHour[hour] += row.requests;
  }
  const max = Math.max(...byHour);
  return max > 0 ? byHour.indexOf(max) : null;
}

/** Last path segment, for showing a project folder by name. */
export function folderName(path: string): string {
  const parts = path.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

// ── account header helpers ──────────────────────────────────────────────────

/** CJK / Hangul / kana characters are full-width: two of them overflow a
 *  24px badge, so the compact badge shows only the first one. */
const WIDE_SCRIPT = /[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}]/u;

/** Up to two initials for the avatar: "Coder" → "CO", "li ming" → "LM",
 *  "张三" → "张三" (`compact`: "张"). */
export function initials(name: string, compact = false): string {
  const trimmed = name.trim();
  if (!trimmed) return "";
  const first = Array.from(trimmed)[0];
  if (compact && WIDE_SCRIPT.test(first)) return first;
  const words = trimmed.split(/[\s._-]+/).filter(Boolean);
  if (words.length >= 2) return (Array.from(words[0])[0] + Array.from(words[1])[0]).toUpperCase();
  return Array.from(trimmed).slice(0, 2).join("").toUpperCase();
}

/** ccpl daily quotas reset at 00:00 Beijing time (UTC+8, no DST). */
const BEIJING_OFFSET_MS = 8 * 3_600_000;
const DAY_MS = 86_400_000;

/** Time left until the next 00:00 Beijing time, rounded up to the minute. */
export function untilQuotaReset(now: Date): { hours: number; minutes: number } {
  const shifted = now.getTime() + BEIJING_OFFSET_MS;
  const next = (Math.floor(shifted / DAY_MS) + 1) * DAY_MS;
  const minutes = Math.max(1, Math.ceil((next - shifted) / 60_000));
  return { hours: Math.floor(minutes / 60), minutes: minutes % 60 };
}

export type QuotaTone = "normal" | "warning" | "exceeded";

/** Share of the daily limit used: `ratio` is clamped for the bar width,
 *  `percent` is the honest figure (may pass 100). */
export function quotaUsage(spent: number, limit: number): { ratio: number; percent: number; tone: QuotaTone } {
  if (!(limit > 0)) return { ratio: 0, percent: 0, tone: "normal" };
  const raw = Math.max(0, spent) / limit;
  const tone: QuotaTone = raw >= 1 ? "exceeded" : raw >= 0.8 ? "warning" : "normal";
  return { ratio: Math.min(1, raw), percent: Math.round(raw * 100), tone };
}
