import { describe, expect, it } from "vitest";
import type { AccountUsageRow } from "@/lib/ipc";
import {
  addDays,
  averageSpeed,
  cacheHitRate,
  dailyValues,
  enginesWithData,
  filterRows,
  folderName,
  groupByModel,
  groupByProject,
  heatmapWeeks,
  initials,
  modelsWithData,
  money,
  monthLabels,
  outputSpeed,
  peakHour,
  perMillion,
  quotaUsage,
  rangeStart,
  summarize,
  totalsOf,
  untilQuotaReset,
  usageInsights,
  weeklyTotals,
} from "./account-usage";
import { responseTime } from "./useUsageFormat";

function row(bucket: string, engine: string, model: string, tokens: number, cost: number | null = null): AccountUsageRow {
  return {
    bucket,
    engine,
    model,
    project: null,
    sessions: 1,
    requests: 1,
    input: tokens,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
    cost,
  };
}

describe("addDays", () => {
  it("crosses month and year boundaries", () => {
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
  });
});

describe("filters", () => {
  const rows = [
    row("2026-11-22", "claude", "claude-opus-5-5", 300, 1),
    row("2026-11-20", "claude", "claude-sonnet-5-5", 100),
    row("2026-11-10", "codex", "gpt-6.2", 500, 2),
    { ...row("2026-11-22", "pi", "deepseek-v4", 0), requests: 0 },
  ];

  it("maps each range to its first day; all history has none", () => {
    expect(rangeStart("today", "2026-11-22")).toBe("2026-11-22");
    expect(rangeStart("7d", "2026-11-22")).toBe("2026-11-16");
    expect(rangeStart("30d", "2026-11-22")).toBe("2026-10-24");
    expect(rangeStart("all", "2026-11-22")).toBeNull();
  });

  it("narrows by engine, model and first day together", () => {
    expect(filterRows(rows, { engine: "claude", model: null, fromDay: null })).toHaveLength(2);
    expect(filterRows(rows, { engine: null, model: "gpt-6.2", fromDay: null })).toHaveLength(1);
    expect(filterRows(rows, { engine: null, model: null, fromDay: "2026-11-16" })).toHaveLength(3);
    expect(filterRows(rows, { engine: "claude", model: "claude-opus-5-5", fromDay: "2026-11-21" })).toHaveLength(1);
    expect(filterRows(rows, { engine: "codex", model: "claude-opus-5-5", fromDay: null })).toHaveLength(0);
  });

  it("offers only engines and models that served requests", () => {
    expect(enginesWithData(rows)).toEqual(["claude", "codex"]);
    expect(enginesWithData([...rows, row("2026-11-22", "kimi", "k2", 1)])).toEqual(["claude", "codex", "kimi"]);
    expect(modelsWithData(rows)).toEqual(["gpt-6.2", "claude-opus-5-5", "claude-sonnet-5-5"]);
  });
});

describe("totals", () => {
  it("adds every token kind, counts unpriced requests and keeps the cost of the priced ones", () => {
    const rows: AccountUsageRow[] = [
      { ...row("2026-11-22", "claude", "opus", 100, 0.5), output: 50, cacheRead: 300, cacheWrite: 100, requests: 3 },
      { ...row("2026-11-22", "codex", "x", 20), reasoning: 5, output: 10, requests: 2 },
    ];
    const totals = totalsOf(rows);
    expect(totals).toMatchObject({ requests: 5, tokens: 580, input: 120, output: 60, cacheRead: 300, cacheWrite: 100, reasoning: 5 });
    expect(totals.cost).toBe(0.5);
    expect(totals.unpricedRequests).toBe(2);
    // read / (input + read + write) = 300 / 520
    expect(cacheHitRate(totals)).toBeCloseTo(300 / 520);
  });

  it("reports an unknown cost as null rather than $0, and no cache rate without prompts", () => {
    expect(totalsOf([row("2026-11-22", "codex", "x", 10, null)]).cost).toBeNull();
    expect(totalsOf([]).cost).toBeNull();
    expect(cacheHitRate(totalsOf([]))).toBeNull();
  });

  it("averages speed over the timed requests only", () => {
    const rows: AccountUsageRow[] = [
      { ...row("2026-11-22", "claude", "opus", 1), output: 900, timedRequests: 2, timedOutput: 600, timedMs: 10_000 },
      { ...row("2026-11-22", "claude", "opus", 1), output: 40, timedRequests: 1, timedOutput: 200, timedMs: 2_000 },
      // Rows from a query without timing count as untimed.
      { ...row("2026-11-21", "codex", "gpt", 1), output: 5000 },
    ];
    const totals = totalsOf(rows);
    expect(totals.timedRequests).toBe(3);
    expect(averageSpeed(totals)).toBeCloseTo((800 * 1000) / 12_000);
    expect(averageSpeed(totalsOf([row("2026-11-22", "claude", "opus", 1)]))).toBeNull();
  });

  it("shows a response's speed only from 1 s and 50 output tokens on", () => {
    expect(outputSpeed(200, 4_000)).toBe(50);
    expect(outputSpeed(50, 1_000)).toBe(50);
    expect(outputSpeed(500, 999)).toBeNull();
    expect(outputSpeed(49, 9_000)).toBeNull();
    // Scanned before durations were kept.
    expect(outputSpeed(500, null)).toBeNull();
    expect(outputSpeed(500, undefined)).toBeNull();
  });
});

describe("summarize", () => {
  const today = "2026-11-22";
  it("finds the peak day", () => {
    const rows = [
      { ...row("2026-11-22", "claude", "opus", 100, 0.5), output: 50, cacheRead: 25, cacheWrite: 5 },
      row("2026-11-22", "codex", "gpt", 20, null),
      row("2026-11-20", "claude", "opus", 1000, 2),
    ];
    expect(summarize(rows, today).peak).toEqual({ day: "2026-11-20", tokens: 1000 });
  });

  it("counts streaks; the current one may end yesterday before today's first use", () => {
    const days = ["2026-11-01", "2026-11-02", "2026-11-03", "2026-11-19", "2026-11-20", "2026-11-21"];
    const s = summarize(days.map((d) => row(d, "claude", "opus", 1)), today);
    expect(s.longestStreak).toBe(3);
    expect(s.currentStreak).toBe(3);
    expect(s.activeDays).toBe(6);
    expect(summarize([row("2026-11-20", "claude", "opus", 1)], today).currentStreak).toBe(0);
  });
});

describe("heatmap", () => {
  it("ends with the week holding today, Sunday-first, future days blank", () => {
    // 2026-11-22 is a Sunday.
    const grid = heatmapWeeks(new Map([["2026-11-22", 10]]), "2026-11-22", 2);
    expect(grid).toHaveLength(2);
    expect(grid[0][0].day).toBe("2026-11-15");
    expect(grid[1][0]).toMatchObject({ day: "2026-11-22", value: 10, level: 4, future: false });
    expect(grid[1][1]).toMatchObject({ day: "2026-11-23", future: true, level: 0 });
  });

  it("levels days by quartile of active volume", () => {
    const daily = new Map([
      ["2026-11-15", 1],
      ["2026-11-16", 2],
      ["2026-11-17", 3],
      ["2026-11-18", 100],
    ]);
    const levels = heatmapWeeks(daily, "2026-11-21", 1)[0].map((c) => c.level);
    expect(levels).toEqual([1, 2, 3, 4, 0, 0, 0]);
  });

  it("sums weeks and labels a column where a new month starts", () => {
    const grid = heatmapWeeks(new Map([["2026-11-02", 5], ["2026-11-03", 7]]), "2026-11-08", 2);
    expect(weeklyTotals(grid).map((w) => w.value)).toEqual([12, 0]);
    expect(monthLabels(grid)).toEqual([11, null]);
  });

  it("reads each day by the chosen metric", () => {
    const rows = [
      { ...row("2026-11-20", "claude", "opus", 100, 0.5), requests: 3, output: 20 },
      { ...row("2026-11-20", "codex", "gpt", 10, null), requests: 1 },
      { ...row("2026-11-21", "claude", "opus", 1, 2), requests: 9 },
    ];
    expect([...dailyValues(rows, "tokens")]).toEqual([["2026-11-20", 130], ["2026-11-21", 1]]);
    expect([...dailyValues(rows, "requests")]).toEqual([["2026-11-20", 4], ["2026-11-21", 9]]);
    expect([...dailyValues(rows, "cost")]).toEqual([["2026-11-20", 0.5], ["2026-11-21", 2]]);
    // The busiest day differs by metric: the grid levels follow it.
    const byRequests = heatmapWeeks(dailyValues(rows, "requests"), "2026-11-21", 1)[0];
    const byTokens = heatmapWeeks(dailyValues(rows, "tokens"), "2026-11-21", 1)[0];
    expect(byRequests.find((c) => c.day === "2026-11-21")?.level).toBe(4);
    expect(byTokens.find((c) => c.day === "2026-11-20")?.level).toBe(4);
  });
});

describe("groups", () => {
  const rows: AccountUsageRow[] = [
    { ...row("2026-11-22", "claude", "claude-opus-5-5", 300, 1), project: "D:\\work\\ccpl", cacheRead: 600, requests: 2 },
    { ...row("2026-11-21", "claude", "claude-opus-5-5", 100, 0.5), project: "/home/me/api", requests: 1 },
    { ...row("2026-11-22", "pi", "claude-opus-5-5", 50, null), project: "/home/me/api" },
    { ...row("2026-11-22", "codex", "gpt-6.2", 2000, null), project: null, requests: 4 },
    { ...row("2026-11-22", "codex", "gpt-6.2", 0, null), requests: 0 },
  ];

  it("folds days and projects into engine × model rows, most tokens first", () => {
    const models = groupByModel(rows);
    expect(models.map((g) => [g.engine, g.model, g.requests, g.tokens, g.cost])).toEqual([
      ["codex", "gpt-6.2", 4, 2000, null],
      ["claude", "claude-opus-5-5", 3, 1000, 1.5],
      ["pi", "claude-opus-5-5", 1, 50, null],
    ]);
    expect(cacheHitRate(models[1])).toBeCloseTo(600 / 1000);
  });

  it("folds models into project rows; logs without a project stay one row", () => {
    const projects = groupByProject(rows);
    expect(projects.map((g) => [g.project, g.requests, g.tokens, g.cost])).toEqual([
      [null, 4, 2000, null],
      ["D:\\work\\ccpl", 2, 900, 1],
      ["/home/me/api", 2, 150, 0.5],
    ]);
  });
});

describe("formatting", () => {
  it("keeps four decimals only for small per-request amounts", () => {
    expect(money(null)).toBe("—");
    expect(money(12.345)).toBe("$12.35");
    expect(money(0.084, true)).toBe("$0.0840");
    expect(money(1.5, true)).toBe("$1.50");
  });

  it("shows unit prices per million tokens", () => {
    expect(perMillion(0.000005)).toBe("$5.00");
    expect(perMillion(5e-7)).toBe("$0.50");
    // Not rounded to cents: these are the vendors' printed prices.
    expect(perMillion(7.5e-8)).toBe("$0.075");
    expect(perMillion(1.25e-7)).toBe("$0.125");
    expect(perMillion(3.6e-9)).toBe("$0.0036");
    expect(perMillion(1e-11)).toBe("$0.000010");
    expect(perMillion(0)).toBe("$0.00");
    expect(perMillion(null)).toBe("—");
  });

  it("writes today's responses as a clock time and older ones with their date", () => {
    const now = new Date(2026, 11, 17, 15, 0, 0);
    expect(responseTime(new Date(2026, 11, 17, 14, 58, 6).getTime(), now)).toBe("14:58:06");
    expect(responseTime(new Date(2026, 11, 15, 9, 5, 0).getTime(), now)).toBe("12-15 09:05");
    expect(responseTime(new Date(2025, 0, 2, 9, 5, 0).getTime(), now)).toBe("2025-01-02 09:05");
  });
});

describe("initials", () => {
  it("takes two letters from one word or one from each of two", () => {
    expect(initials("Coder")).toBe("CO");
    expect(initials("li ming")).toBe("LM");
    expect(initials("张三")).toBe("张三");
    expect(initials("  ")).toBe("");
  });

  it("keeps one full-width character on the compact badge, where two would wrap", () => {
    expect(initials("马自强", true)).toBe("马");
    expect(initials("김민수", true)).toBe("김");
    expect(initials("さくら", true)).toBe("さ");
    expect(initials("Coder", true)).toBe("CO");
    expect(initials("li ming", true)).toBe("LM");
  });
});

describe("quota reset and usage", () => {
  it("counts down to the next 00:00 Beijing time", () => {
    // 2026-11-22 15:00 UTC = 23:00 Beijing → 1 hour left.
    expect(untilQuotaReset(new Date(Date.UTC(2026, 10, 22, 15, 0)))).toEqual({ hours: 1, minutes: 0 });
    // 16:00 UTC is Beijing midnight exactly → a full day ahead.
    expect(untilQuotaReset(new Date(Date.UTC(2026, 10, 22, 16, 0)))).toEqual({ hours: 24, minutes: 0 });
    // 15:59:30 UTC → rounds up to one minute, never "0 minutes".
    expect(untilQuotaReset(new Date(Date.UTC(2026, 10, 22, 15, 59, 30)))).toEqual({ hours: 0, minutes: 1 });
  });

  it("turns amber from 80% and red at the limit; the bar never overflows", () => {
    expect(quotaUsage(1, 5)).toEqual({ ratio: 0.2, percent: 20, tone: "normal" });
    expect(quotaUsage(4, 5).tone).toBe("warning");
    expect(quotaUsage(6, 5)).toEqual({ ratio: 1, percent: 120, tone: "exceeded" });
    expect(quotaUsage(1, 0)).toEqual({ ratio: 0, percent: 0, tone: "normal" });
  });
});

describe("insights", () => {
  it("finds the top CLI, model and project with their shares", () => {
    const rows = [
      { ...row("2026-11-20", "claude", "claude-opus-5-5", 600), project: "D:\\work\\ccpl", cacheRead: 300, cacheWrite: 100 },
      { ...row("2026-11-21", "codex", "gpt-6.2", 400), project: "/home/me/api" },
    ];
    // tokens: claude 600+300+100 = 1000, codex 400 → total 1400.
    const insights = usageInsights(rows);
    expect(insights.topEngine).toEqual({ engine: "claude", share: 1000 / 1400 });
    expect(insights.topModel).toEqual({ engine: "claude", model: "claude-opus-5-5", share: 1000 / 1400 });
    expect(insights.topProject?.path).toBe("D:\\work\\ccpl");
    expect(folderName("D:\\work\\ccpl")).toBe("ccpl");
    expect(folderName("/home/me/api/")).toBe("api");
  });

  it("has nothing to say without usage", () => {
    expect(usageInsights([])).toEqual({ topEngine: null, topModel: null, topProject: null });
    expect(peakHour([])).toBeNull();
  });

  it("picks the hour with the most requests across days", () => {
    const hourly = [
      { ...row("2026-11-20T09", "claude", "m", 1), requests: 3 },
      { ...row("2026-11-21T21", "claude", "m", 1), requests: 2 },
      { ...row("2026-11-22T21", "codex", "m", 1), requests: 2 },
    ];
    expect(peakHour(hourly)).toBe(21);
  });
});
