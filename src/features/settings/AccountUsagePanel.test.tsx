import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const accountUsageQuery = vi.fn();
const accountUsageEvents = vi.fn();
const accountUsagePrices = vi.fn();
const accountUsageUpdatePrices = vi.fn();
const accountUsageRescan = vi.fn();
vi.mock("@/lib/ipc", () => ({
  ipc: {
    accountUsageQuery: (query: unknown) => accountUsageQuery(query),
    accountUsageEvents: (query: unknown) => accountUsageEvents(query),
    accountUsagePrices: (models: unknown) => accountUsagePrices(models),
    accountUsageUpdatePrices: () => accountUsageUpdatePrices(),
    accountUsageRescan: () => accountUsageRescan(),
  },
}));
/** Host event listeners by name, so a test can fire scan progress. */
const listeners = new Map<string, (event: { payload: unknown }) => void>();
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, cb: (event: { payload: unknown }) => void) => {
    listeners.set(name, cb);
    return () => {
      if (listeners.get(name) === cb) listeners.delete(name);
    };
  }),
}));

// jsdom has no ResizeObserver; PillTabList measures its selection thumb with it.
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
vi.stubGlobal("ResizeObserver", ResizeObserverStub);
// react-aria's listbox escapes item keys with CSS.escape, which jsdom lacks.
if (typeof window.CSS === "undefined" || typeof window.CSS.escape !== "function") {
  const css = (window.CSS ?? {}) as { escape?: (value: string) => string };
  css.escape = (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, (ch) => `\\${ch}`);
  window.CSS = css as typeof CSS;
}

import i18n from "@/lib/i18n";
import type { AccountUsageEvent, AccountUsageRow } from "@/lib/ipc";
import { AccountUsagePanel } from "./AccountUsagePanel";
import { addDays, localDay } from "./account-usage";

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const today = localDay(new Date());
const yesterday = addDays(today, -1);
const older = addDays(today, -10);

function usageRow(partial: Partial<AccountUsageRow> & Pick<AccountUsageRow, "bucket" | "engine" | "model">): AccountUsageRow {
  return {
    project: null,
    sessions: 1,
    requests: 1,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
    cost: null,
    timedRequests: 0,
    timedOutput: 0,
    timedMs: 0,
    ...partial,
  };
}

/** Today: Claude opus (priced, timed) + Codex (unpriced); yesterday: Claude
 *  sonnet; ten days ago: Codex on another model. */
const ROWS: AccountUsageRow[] = [
  usageRow({
    bucket: today, engine: "claude", model: "claude-opus-5-5", project: "D:\\work\\alpha",
    requests: 4, input: 100, output: 800, cacheRead: 3000, cacheWrite: 100, cost: 1.5,
    timedRequests: 2, timedOutput: 600, timedMs: 10_000,
  }),
  usageRow({ bucket: today, engine: "codex", model: "gpt-6.3-astra", project: "/home/me/beta", requests: 2, input: 200, output: 300 }),
  usageRow({ bucket: yesterday, engine: "claude", model: "claude-sonnet-5-5", project: "D:\\work\\alpha", requests: 3, input: 50, output: 100, cacheRead: 500, cost: 0.25 }),
  usageRow({ bucket: older, engine: "codex", model: "gpt-6.2", requests: 1, input: 10 }),
];

function answer(rows: AccountUsageRow[] = ROWS) {
  return { rows, firstDay: older, scannedAt: Date.now(), scanning: false, unknownModels: ["gpt-6.3-astra", "gpt-6.2"] };
}

function event(partial: Partial<AccountUsageEvent>): AccountUsageEvent {
  return {
    tsMs: Date.now() - 60_000,
    engine: "claude",
    model: "claude-opus-5-5",
    project: "D:\\work\\alpha",
    input: 54,
    output: 424,
    cacheRead: 343_000,
    cacheWrite: 0,
    reasoning: 0,
    durationMs: 8_650,
    cost: 0.084,
    ...partial,
  };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  listeners.clear();
  accountUsageQuery.mockReset().mockImplementation(async (query: { bucket: string }) =>
    query.bucket === "hour" ? { ...answer([]), unknownModels: [] } : answer(),
  );
  accountUsageEvents.mockReset().mockResolvedValue({ rows: [], total: 0, offset: 0, limit: 50, scannedAt: null, scanning: false });
  accountUsagePrices.mockReset().mockResolvedValue({
    info: { source: "bundled", snapshotDate: "2026-12-01", updatedAt: null, models: 2000 },
    models: [],
  });
  accountUsageUpdatePrices.mockReset();
  accountUsageRescan.mockReset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function render() {
  await act(async () => root.render(<AccountUsagePanel />));
}

/** react-aria pairs pointerdown + click; dispatch the whole sequence. */
async function press(el: Element) {
  await act(async () => {
    for (const type of ["pointerdown", "mousedown", "mouseup", "click"]) {
      el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true }));
    }
  });
}

/** A toggle button inside the group with this accessible name. */
function inGroup(group: string, text: string): HTMLButtonElement {
  const box = container.querySelector(`[role="group"][aria-label="${group}"]`);
  const button = [...(box?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(
    (b) => b.textContent?.trim() === text || b.getAttribute("aria-label") === text,
  );
  if (!button) throw new Error(`no "${text}" in ${group}`);
  return button;
}

function button(text: string): HTMLButtonElement {
  const found = [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === text);
  if (!found) throw new Error(`button not found: ${text}`);
  return found;
}

const stats = () => [...container.querySelectorAll("[data-usage-stat-value]")].map((el) => el.textContent);
const cellTitle = (day: string) => container.querySelector(`[role="img"] [title^="${day} · "]`)?.getAttribute("title");
const t = (key: string, options?: Record<string, unknown>) => i18n.t(key, options);

describe("AccountUsagePanel summary and filters", () => {
  it("sums the range into cost, requests, tokens (cache reads included) and cache hit rate", async () => {
    await render();
    expect(accountUsageQuery.mock.calls[0][0]).toMatchObject({ bucket: "day", to: today, includeTiming: true });
    // Today: $1.50 priced; 4 + 2 requests; 4000 + 500 tokens; 3000 / (300 + 3000 + 100).
    expect(stats()).toEqual(["$1.50", "6", "4500", "88.2%"]);
    expect(container.textContent).toContain(t("usageStats.unpricedNote", { count: 2 }));
    // The tokens card explains what it counts.
    const hints = [...container.querySelectorAll("button")].map((b) => b.getAttribute("aria-label"));
    expect(hints).toContain(t("usageStats.totalTokensHint"));

    await act(async () => inGroup(t("usageStats.rangeLabel"), t("account.range_all")).click());
    // + yesterday's sonnet and the older Codex request: 3500 / (360 + 3500 + 100).
    expect(stats()).toEqual(["$1.75", "10", "5160", "88.4%"]);
  });

  it("narrows to one engine, then one model; picking another engine clears the model", async () => {
    await render();
    await act(async () => inGroup(t("usageStats.rangeLabel"), t("account.range_all")).click());
    // Only engines with data get an icon pill.
    const pills = [...container.querySelectorAll(`[role="group"][aria-label="${t("usageStats.engineFilter")}"] button`)];
    expect(pills.map((b) => b.getAttribute("aria-label") ?? b.textContent)).toEqual([t("usageStats.allEngines"), "Claude", "Codex"]);

    await act(async () => inGroup(t("usageStats.engineFilter"), "Codex").click());
    expect(stats()).toEqual(["—", "3", "510", "0.0%"]);

    // The model menu offers this engine's models only.
    await press(container.querySelector(`button[aria-label="${t("usageStats.modelFilter")}"]`)!);
    const options = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')];
    expect(options.map((o) => o.textContent?.trim())).toEqual([t("usageStats.allModels"), "gpt-6.3-astra", "gpt-6.2"]);
    await press(options[2]);
    expect(stats()).toEqual(["—", "1", "10", "0.0%"]);

    await act(async () => inGroup(t("usageStats.engineFilter"), t("usageStats.allEngines")).click());
    expect(stats()[1]).toBe("10");
  });

  it("opens 更多指标 with output, average speed and active days; no speed without durations", async () => {
    await render();
    const toggle = button(t("usageStats.moreMetrics"));
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    await act(async () => toggle.click());
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const metric = (label: string) =>
      [...container.querySelectorAll("[data-usage-metric]")].find((el) => el.querySelector("dt")?.textContent === label);
    expect(metric(t("usageStats.outputTokens"))?.querySelector("dd")?.textContent).toBe("1100");
    // 600 timed output tokens over 10 s.
    expect(metric(t("usageStats.avgSpeed"))?.querySelector("dd")?.textContent).toBe(t("usageStats.speedValue", { value: 60 }));
    expect(metric(t("usageStats.avgSpeed"))?.getAttribute("title")).toBe(t("usageStats.avgSpeedHint", { count: 2 }));
    expect(metric(t("usageStats.activeDays"))?.querySelector("dd")?.textContent).toBe(t("account.days", { count: 1 }));

    await act(async () => inGroup(t("usageStats.engineFilter"), "Codex").click());
    expect(metric(t("usageStats.avgSpeed"))).toBeUndefined();
  });
});

describe("AccountUsagePanel heatmap", () => {
  it("switches each day between tokens, requests and cost", async () => {
    await render();
    const days = () => container.querySelector("[data-heat-metric]");
    expect(days()?.getAttribute("data-heat-metric")).toBe("tokens");
    expect(cellTitle(today)).toBe(`${today} · ${t("usageStats.heatTokens", { value: "4500" })}`);

    await act(async () => inGroup(t("usageStats.heatMetric"), t("usageStats.metric_requests")).click());
    expect(days()?.getAttribute("data-heat-metric")).toBe("requests");
    expect(cellTitle(today)).toBe(`${today} · ${t("usageStats.heatRequests", { value: "6" })}`);

    await act(async () => inGroup(t("usageStats.heatMetric"), t("usageStats.metric_cost")).click());
    expect(cellTitle(today)).toBe(`${today} · $1.50`);
    // A day whose usage has no known price is unknown, not $0.00.
    expect(cellTitle(older)).toBe(`${older} · —`);

    // The filters apply to the heatmap too; the range does not (it is a year).
    await act(async () => inGroup(t("usageStats.engineFilter"), "Codex").click());
    expect(cellTitle(today)).toBe(`${today} · —`);
    expect(cellTitle(yesterday)).toBe(`${yesterday} · $0.00`);
  });

  it("sums weeks in the weekly view", async () => {
    await render();
    await act(async () => inGroup(t("usageStats.heatMetric"), t("usageStats.metric_requests")).click());
    await act(async () => inGroup(t("usageStats.heatGranularity"), t("account.weekly")).click());
    const titles = [...container.querySelectorAll('[role="img"] [title]')].map((el) => el.getAttribute("title") ?? "");
    expect(titles).toHaveLength(53);
    const total = titles.reduce((sum, title) => sum + Number(/· (\d+)/.exec(title)?.[1] ?? 0), 0);
    expect(total).toBe(10);
  });
});

describe("AccountUsagePanel tabs", () => {
  it("请求明细 lists responses with the speed rule and pages through them", async () => {
    accountUsageEvents.mockResolvedValue({
      rows: [
        event({}),
        event({ output: 30, durationMs: 5_000 }),
        event({ output: 500, durationMs: 800 }),
        event({ engine: "codex", model: "gpt-6.3-astra", output: 500, durationMs: null, cost: null }),
      ],
      total: 120,
      offset: 0,
      limit: 50,
      scannedAt: Date.now(),
      scanning: false,
    });
    await render();
    const tz = -new Date().getTimezoneOffset();
    expect(accountUsageEvents).toHaveBeenLastCalledWith({ from: today, to: today, tzOffsetMinutes: tz, engine: null, model: null, offset: 0, limit: 50 });
    const rows = [...container.querySelectorAll("[data-usage-request]")];
    expect(rows).toHaveLength(4);
    // 424 tokens in 8.65 s; under 50 tokens, under 1 s and no duration read "—".
    expect([...container.querySelectorAll("[data-usage-speed]")].map((el) => el.textContent)).toEqual([
      t("usageStats.speedValue", { value: 49 }),
      "—",
      "—",
      "—",
    ]);
    expect(rows[0].textContent).toContain("alpha");
    expect(rows[0].textContent).toContain("$0.0840");
    // The engine rides in the model cell (icon, name on hover) so the table
    // fits the settings column without a horizontal scroll.
    expect(rows[3].textContent).toContain("gpt-6.3-astra");
    expect(rows[3].querySelector('[title*="Codex"]')?.getAttribute("title")).toContain("gpt-6.3-astra");
    expect(rows[0].querySelectorAll("td")).toHaveLength(8);
    // A record without a duration says how to fill it in.
    expect(container.textContent).toContain(t("usageStats.missingDuration"));
    expect(container.textContent).toContain(t("usageStats.pageRange", { from: "1", to: "4", total: "120" }));

    await act(async () => button(t("usageStats.nextPage")).click());
    expect(accountUsageEvents).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 50, limit: 50 }));

    // A new filter starts over at the first page.
    await act(async () => inGroup(t("usageStats.rangeLabel"), t("account.range_7d")).click());
    expect(accountUsageEvents).toHaveBeenLastCalledWith(expect.objectContaining({ from: addDays(today, -6), offset: 0 }));
    await act(async () => inGroup(t("usageStats.engineFilter"), "Claude").click());
    expect(accountUsageEvents).toHaveBeenLastCalledWith(expect.objectContaining({ engine: "claude", offset: 0 }));
  });

  it("请求明细 says so when the period has no requests, and shows a failure", async () => {
    await render();
    expect(container.textContent).toContain(t("usageStats.noRequests"));
    accountUsageEvents.mockRejectedValue("disk full");
    await act(async () => inGroup(t("usageStats.rangeLabel"), t("account.range_30d")).click());
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(t("usageStats.requestsFailed", { detail: "disk full" }));
  });

  it("按模型 and 按项目 fold the range into rows with requests, tokens, cache hit rate and cost", async () => {
    await render();
    await act(async () => inGroup(t("usageStats.tabs"), t("usageStats.tab_models")).click());
    const cells = (row: Element) => [...row.querySelectorAll("td")].map((td) => td.textContent?.trim());
    let rows = [...container.querySelectorAll("[data-usage-group]")];
    expect(rows.map(cells)).toEqual([
      ["claude-opus-5-5", "4", "4,000", "93.8%", "$1.50"],
      ["gpt-6.3-astra", "2", "500", "0.0%", "—"],
    ]);

    await act(async () => inGroup(t("usageStats.tabs"), t("usageStats.tab_projects")).click());
    rows = [...container.querySelectorAll("[data-usage-group]")];
    expect(rows.map(cells)).toEqual([
      ["alpha", "4", "4,000", "93.8%", "$1.50"],
      ["beta", "2", "500", "0.0%", "—"],
    ]);
    expect(rows[0].querySelector("td")?.getAttribute("title")).toBe("D:\\work\\alpha");

    // The range applies: all history adds yesterday's sonnet to alpha and a
    // log without a project.
    await act(async () => inGroup(t("usageStats.rangeLabel"), t("account.range_all")).click());
    rows = [...container.querySelectorAll("[data-usage-group]")];
    expect(rows.map(cells)).toEqual([
      ["alpha", "7", "4,650", "93.3%", "$1.75"],
      ["beta", "2", "500", "0.0%", "—"],
      [t("usageStats.unknownProject"), "1", "10", "0.0%", "—"],
    ]);
  });

  it("价格 lists the models in use with their unit prices, flags missing ones and updates the table", async () => {
    accountUsagePrices.mockResolvedValue({
      info: { source: "online", snapshotDate: "2026-12-16", updatedAt: Date.now(), models: 2100 },
      models: [
        { model: "claude-opus-5-5", matched: "claude-opus-5-5", input: 0.000005, output: 0.000025, cacheRead: 5e-7, cacheWrite: null },
        { model: "gpt-6.3-astra", matched: null, input: null, output: null, cacheRead: null, cacheWrite: null },
      ],
    });
    await render();
    await act(async () => inGroup(t("usageStats.tabs"), t("usageStats.tab_prices")).click());
    expect(accountUsagePrices).toHaveBeenLastCalledWith(["claude-opus-5-5", "gpt-6.3-astra"]);
    const known = container.querySelector('[data-usage-price="known"]')!;
    const cells = [...known.querySelectorAll("td")].map((td) => td.textContent?.trim());
    // Cache write without its own price is costed at the input price (marked *).
    expect(cells).toEqual(["claude-opus-5-5", "claude-opus-5-5", "$5.00", "$25.00", "$0.50", "$5.00*"]);
    const missing = container.querySelector('[data-usage-price="missing"]')!;
    expect(missing.textContent).toContain(t("usageStats.noPrice"));
    expect(container.textContent).toContain(t("usageStats.priceSourceOnline", { date: new Date().toLocaleDateString() }));

    accountUsageUpdatePrices.mockResolvedValue({ source: "online", snapshotDate: "2026-12-17", updatedAt: Date.now(), models: 2100 });
    const queries = accountUsageQuery.mock.calls.length;
    await act(async () => button(t("usageStats.updatePrices")).click());
    expect(accountUsageUpdatePrices).toHaveBeenCalledTimes(1);
    expect(accountUsagePrices).toHaveBeenCalledTimes(2);
    // Costs depend on the table: the panel reloads its numbers.
    expect(accountUsageQuery.mock.calls.length).toBe(queries + 2);
  });

  it("价格 lists the prices of long prompts under their model", async () => {
    accountUsagePrices.mockResolvedValue({
      info: { source: "bundled", snapshotDate: "2026-12-29", updatedAt: null, models: 4600 },
      models: [
        { model: "claude-opus-5-5", matched: "claude-opus-5-5", input: 0.000004, output: 0.00002, cacheRead: 2e-7, cacheWrite: 0.000005, longContext: [] },
        {
          model: "gpt-6.3-astra", matched: "gpt-6.3-astra", input: 0.000008, output: 0.00004, cacheRead: 4e-7, cacheWrite: 0.00001,
          longContext: [{ above: 272_000, input: 0.000016, output: 0.00006, cacheRead: 8e-7, cacheWrite: null }],
        },
      ],
    });
    await render();
    await act(async () => inGroup(t("usageStats.tabs"), t("usageStats.tab_prices")).click());
    const rows = [...container.querySelectorAll("[data-usage-price]")];
    expect(rows.map((row) => row.getAttribute("data-usage-price"))).toEqual(["known", "known", "long"]);
    const cells = [...rows[2].querySelectorAll("td")];
    expect(cells.map((td) => td.textContent?.trim())).toEqual([
      t("usageStats.longPrompt", { size: "272K" }),
      "$16.00",
      "$60.00",
      "$0.80",
      "$16.00*",
    ]);
    expect(cells[0].getAttribute("title")).toBe(t("usageStats.longPromptTitle"));
    // Spans the model and matched-price columns, so the prices line up.
    expect(cells[0].colSpan + cells.length - 1).toBe(rows[1].querySelectorAll("td").length);
  });

  it("价格 picks up a table that was downloaded while the page is open", async () => {
    accountUsagePrices.mockResolvedValueOnce({
      info: { source: "bundled", snapshotDate: "2026-12-15", updatedAt: null, models: 4263 },
      models: [{ model: "claude-opus-5-5", matched: null, input: null, output: null }],
    });
    await render();
    await act(async () => inGroup(t("usageStats.tabs"), t("usageStats.tab_prices")).click());
    expect(container.querySelector('[data-usage-price="missing"]')?.textContent).toContain("claude-opus-5-5");

    accountUsagePrices.mockResolvedValue({
      info: { source: "online", snapshotDate: "2026-12-29", updatedAt: Date.now(), models: 4635 },
      models: [{ model: "claude-opus-5-5", matched: "claude-opus-5-5", input: 0.000004, output: 0.00002, cacheRead: 2e-7, cacheWrite: 0.000005 }],
    });
    const queries = accountUsageQuery.mock.calls.length;
    await act(async () => listeners.get("usage-stats://changed")?.({ payload: { scannedAt: Date.now() } }));
    // The numbers above and the prices below both follow the new table.
    expect(accountUsageQuery.mock.calls.length).toBe(queries + 2);
    expect(accountUsagePrices).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-usage-price="known"]')?.textContent).toContain("$4.00");
    expect(container.textContent).toContain(t("usageStats.priceSourceOnline", { date: new Date().toLocaleDateString() }));
  });

  it("价格 keeps the current table and says why when an update fails", async () => {
    accountUsageUpdatePrices.mockRejectedValue("offline");
    await render();
    await act(async () => inGroup(t("usageStats.tabs"), t("usageStats.tab_prices")).click());
    const queries = accountUsageQuery.mock.calls.length;
    await act(async () => button(t("usageStats.updatePrices")).click());
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(t("usageStats.updatePricesFailed", { detail: "offline" }));
    expect(accountUsagePrices).toHaveBeenCalledTimes(1);
    expect(accountUsageQuery.mock.calls.length).toBe(queries);
  });
});

describe("AccountUsagePanel rescan", () => {
  it("shows progress while re-reading every log, then reloads", async () => {
    let finish!: () => void;
    accountUsageRescan.mockReturnValue(new Promise((resolve) => (finish = () => resolve({ filesScanned: 3, eventsAdded: 2, durationMs: 50, scannedAt: Date.now() }))));
    await render();
    const queries = accountUsageQuery.mock.calls.length;
    await act(async () => button(t("usageStats.rescan")).click());
    expect(accountUsageRescan).toHaveBeenCalledTimes(1);
    act(() => listeners.get("usage-stats://scan-progress")?.({ payload: { done: 37, total: 100, engine: "claude", finished: false } }));
    const busy = button(t("usageStats.rescanning", { percent: 37 }));
    expect(busy.disabled).toBe(true);

    await act(async () => finish());
    expect(accountUsageQuery.mock.calls.length).toBe(queries + 2);
    expect(button(t("usageStats.rescan")).disabled).toBe(false);
    expect(listeners.has("usage-stats://scan-progress")).toBe(false);
  });

  it("explains a failed rescan", async () => {
    accountUsageRescan.mockRejectedValue("locked");
    await render();
    await act(async () => button(t("usageStats.rescan")).click());
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(t("usageStats.rescanFailed", { detail: "locked" }));
  });
});
