import { describe, expect, it } from "vitest";
import i18n from "@/lib/i18n";
import type { ChannelQuota, OfficialLimits, QuotaWindow } from "@/lib/ipc";
import {
  ccplReason,
  ccplView,
  channelView,
  formatDuration,
  formatMoney,
  nextBeijingMidnight,
  officialView,
  quotaCard,
  summaryLines,
  summaryTooltip,
  type QuotaData,
} from "./format";

const t = i18n.getFixedT("zh");
const NOW = Date.UTC(2026, 11, 17, 6, 0); // 14:00 Beijing time
const HOUR = 3_600_000;

function win(over: Partial<QuotaWindow>): QuotaWindow {
  return {
    id: "five_hour",
    kind: "session",
    label: null,
    usedPercent: 0,
    windowSeconds: 18_000,
    resetsAt: null,
    ...over,
  };
}

function data(over: Partial<QuotaData>): QuotaData {
  return {
    plan: null,
    windows: [],
    balances: [],
    extra: null,
    daily: null,
    fetchedAt: null,
    failure: null,
    retryAt: null,
    ...over,
  };
}

const texts = (lines: { text: string; low: boolean }[][]) => lines.map((line) => line.map((s) => s.text));

describe("quota units", () => {
  it("durations round up to the minute", () => {
    expect(formatDuration(t, 3 * HOUR + 12 * 60_000)).toBe("3 小时 12 分");
    expect(formatDuration(t, 2 * 24 * HOUR + 4 * HOUR)).toBe("2 天 4 小时");
    expect(formatDuration(t, 30_000)).toBe("1 分钟");
    expect(formatDuration(t, HOUR)).toBe("1 小时");
  });

  it("money keeps the currency and the sign", () => {
    expect(formatMoney(8.99, "CNY")).toBe("¥8.99");
    expect(formatMoney(3.2, "USD")).toBe("$3.20");
    expect(formatMoney(10, "USD", true)).toBe("$10");
    expect(formatMoney(-24.96, "CNY")).toBe("-¥24.96");
    expect(formatMoney(-0.001, "USD")).toBe("$0.00");
    expect(formatMoney(12, "EUR")).toBe("12.00 EUR");
  });

  it("the ccpl day ends at 00:00 Beijing time", () => {
    expect(nextBeijingMidnight(NOW)).toBe(Date.UTC(2026, 11, 17, 16, 0));
    expect(nextBeijingMidnight(Date.UTC(2026, 11, 17, 16, 0))).toBe(Date.UTC(2026, 11, 18, 16, 0));
  });
});

describe("row summary", () => {
  it("windows read as remaining share, session first, two lines at most", () => {
    const lines = summaryLines(
      t,
      data({
        windows: [
          win({ id: "seven_day", kind: "weekly", usedPercent: 59, windowSeconds: 604_800 }),
          win({ usedPercent: 6 }),
          win({ id: "scoped:fable", kind: "weekly", label: "Fable", usedPercent: 27 }),
        ],
      }),
    );
    expect(texts(lines)).toEqual([["5 小时剩余 94%"], ["每周 41%", "Fable 73%"]]);
    // Two windows share one line.
    const two = summaryLines(
      t,
      data({ windows: [win({ usedPercent: 6 }), win({ id: "weekly", kind: "weekly", usedPercent: 59 })] }),
    );
    expect(texts(two)).toEqual([["5 小时剩余 94%", "每周 41%"]]);
  });

  it("10% or less left turns that figure red", () => {
    const lines = summaryLines(
      t,
      data({ windows: [win({ usedPercent: 90 }), win({ id: "weekly", kind: "weekly", usedPercent: 89.4 })] }),
    );
    expect(lines.flat().map((s) => s.low)).toEqual([true, false]);
  });

  it("balances, and an empty or overdrawn balance is low", () => {
    expect(texts(summaryLines(t, data({ balances: [{ currency: "CNY", amount: 8.99, total: null }] })))).toEqual([
      ["余额 ¥8.99"],
    ]);
    const empty = summaryLines(t, data({ balances: [{ currency: "USD", amount: 0, total: null }] }));
    expect(empty[0][0].low).toBe(true);
    // OpenRouter reports its total: 5 of 100 left is low.
    const credits = summaryLines(t, data({ balances: [{ currency: "USD", amount: 5, total: 100 }] }));
    expect(credits[0][0]).toEqual({ text: "余额 $5.00", low: true });
  });

  it("the ccpl daily quota", () => {
    const resetsAt = nextBeijingMidnight(NOW);
    expect(
      summaryLines(t, data({ daily: { spent: 6.8, limit: 10, pending: false, resetsAt } })),
    ).toEqual([[{ text: "今日剩余 $3.20 / $10", low: false }]]);
    expect(
      summaryLines(t, data({ daily: { spent: 9.5, limit: 10, pending: false, resetsAt } }))[0][0].low,
    ).toBe(true);
    expect(texts(summaryLines(t, data({ daily: { spent: 1.5, limit: 0, pending: false, resetsAt } })))).toEqual([
      ["今日已用 $1.50"],
    ]);
    expect(texts(summaryLines(t, data({ daily: { spent: 0, limit: 0, pending: true, resetsAt } })))).toEqual([
      ["额度待发放"],
    ]);
  });

  it("the tooltip gives reset times, totals, the read time and a failure", () => {
    const tip = summaryTooltip(
      t,
      data({
        plan: "Max 20x",
        windows: [win({ usedPercent: 6, resetsAt: NOW + 3 * HOUR + 12 * 60_000 })],
        balances: [{ currency: "USD", amount: 74.5, total: 100 }],
        fetchedAt: NOW - 60_000,
        failure: "网络不通或超时",
        retryAt: NOW + 2 * 60_000,
      }),
      NOW,
      "zh",
    );
    const lines = tip.split("\n");
    expect(lines[0]).toBe("套餐：Max 20x");
    expect(lines[1]).toBe("5 小时：剩余 94%，3 小时 12 分后重置");
    expect(lines[2]).toBe("共 $100.00，已用 $25.50");
    expect(lines[3]).toMatch(/^查询于 \d{2}:\d{2}$/);
    expect(lines[4]).toBe("最近一次查询失败：网络不通或超时");
    expect(lines[5]).toBe("2 分钟后才会再查询");
  });
});

function official(over: Partial<OfficialLimits>): OfficialLimits {
  return {
    id: "claude",
    status: "ok",
    plan: "Max 20x",
    windows: [win({ usedPercent: 6 })],
    extra: null,
    fetchedAt: NOW,
    retryAt: null,
    error: null,
    host: "api.anthropic.com",
    ...over,
  };
}

function channel(over: Partial<ChannelQuota>): ChannelQuota {
  return {
    status: "ok",
    service: "deepseek",
    plan: null,
    balances: [{ currency: "CNY", amount: 8.99, total: null }],
    windows: [],
    fetchedAt: NOW,
    retryAt: null,
    error: null,
    httpStatus: null,
    detail: null,
    host: "api.deepseek.com",
    ...over,
  };
}

const slot = { loading: false, declined: false, failure: null, checked: true };

describe("view states", () => {
  it("official: nothing cached offers the lookup; never before the cache was read", () => {
    expect(officialView(t, { ...slot, result: null }).kind).toBe("offer");
    expect(officialView(t, { ...slot, result: null, checked: false }).kind).toBe("none");
    expect(officialView(t, { ...slot, result: null, loading: true }).kind).toBe("loading");
    expect(officialView(t, { ...slot, result: null, declined: true }).kind).toBe("declined");
    expect(officialView(t, undefined).kind).toBe("none");
  });

  it("official: data, stale data with the reason, signed out, rate limited", () => {
    expect(officialView(t, { ...slot, result: official({}) }).kind).toBe("data");
    const stale = officialView(t, { ...slot, result: official({ status: "rateLimited" }) });
    expect(stale.kind === "data" && stale.data.failure).toBe("查询太频繁，服务商暂时拒绝");
    const signedOut = officialView(t, { ...slot, result: official({ status: "signedOut", windows: [] }) });
    expect(signedOut).toMatchObject({ kind: "unavailable", label: "未登录" });
    const limited = officialView(t, { ...slot, result: official({ status: "offline", windows: [] }) });
    expect(limited).toMatchObject({ kind: "failed", reason: "网络不通或超时" });
    // Signed in with an API key: the lookup answers ok with no windows.
    expect(officialView(t, { ...slot, result: official({ windows: [] }) }).kind).toBe("none");
  });

  it("channel: unsupported / empty show nothing, errors fail with a key-free reason", () => {
    const base = { loading: false, failure: null };
    expect(channelView(t, { ...base, result: channel({}) }).kind).toBe("data");
    expect(channelView(t, { ...base, result: channel({ status: "empty", balances: [] }) }).kind).toBe("none");
    expect(channelView(t, { ...base, result: channel({ status: "unsupported", balances: [] }) }).kind).toBe("none");
    expect(channelView(t, { ...base, result: null, loading: true }).kind).toBe("loading");
    // A re-read keeps the previous state instead of spinning again.
    expect(channelView(t, { ...base, result: channel({}), loading: true }).kind).toBe("data");
    const denied = channelView(t, {
      ...base,
      result: channel({ status: "error", balances: [], error: "auth", httpStatus: 401, retryAt: NOW + 60_000 }),
    });
    expect(denied).toEqual({ kind: "failed", reason: "服务商不认这个密钥（HTTP 401）", retryAt: NOW + 60_000 });
  });

  it("ccpl: only for a signed-in account", () => {
    const base = { loading: false, fetchedAt: NOW, failure: null };
    const quota = { quotaPending: false, dailyLimit: 10, dailySpent: 6.8 };
    expect(ccplView({ ...base, signedIn: false, quota }, NOW).kind).toBe("none");
    const view = ccplView({ ...base, signedIn: true, quota }, NOW);
    expect(view.kind === "data" && view.data.daily).toEqual({
      spent: 6.8,
      limit: 10,
      pending: false,
      resetsAt: nextBeijingMidnight(NOW),
    });
    expect(ccplView({ ...base, signedIn: true, quota: null, loading: true }, NOW).kind).toBe("loading");
  });

  it("ccpl errors never echo the network detail", () => {
    const error = JSON.stringify({ status: 0, message: "", network: "error sending request for url (https://cc.example.com/v1/me)" });
    expect(ccplReason(t, error)).toBe("网络不通或超时");
    expect(ccplReason(t, JSON.stringify({ status: 401, message: "" }))).toBe("服务商不认这个密钥（HTTP 401）");
    expect(ccplReason(t, JSON.stringify({ status: 200, message: "not_ccpl_api" }))).toBe("返回内容无法识别");
  });
});

describe("composer limits card", () => {
  it("subscription windows keep the card's used-share bars", () => {
    const card = quotaCard(
      t,
      officialView(t, {
        ...slot,
        result: official({
          windows: [
            win({ usedPercent: 52, resetsAt: NOW + 2 * HOUR }),
            win({ id: "seven_day", kind: "weekly", usedPercent: 37, windowSeconds: 604_800 }),
            win({ id: "scoped:fable", kind: "weekly", label: "Fable", usedPercent: 95 }),
          ],
        }),
      }),
      null,
      NOW,
      "zh",
    );
    expect(card.plan).toBe("Max 20x");
    expect(card.title).toBeUndefined();
    expect(card.limits).toEqual([
      { label: "5 小时", used: 0.52, resets: "2 小时后重置", danger: false },
      { label: "每周", used: 0.37, resets: "", danger: false },
      { label: "每周 · Fable", used: 0.95, resets: "", danger: true },
    ]);
    expect(card.note).toMatch(/^查询于 /);
  });

  it("a balance is an amount row under its own header", () => {
    const card = quotaCard(t, channelView(t, { loading: false, failure: null, result: channel({}) }), "DeepSeek", NOW, "zh");
    expect(card.title).toBe("账户余额");
    expect(card.plan).toBe("DeepSeek");
    expect(card.limits).toEqual([{ label: "余额", resets: "", value: "¥8.99", danger: false }]);
  });

  it("the ccpl daily quota, and failures as a note", () => {
    const view = ccplView(
      { signedIn: true, quota: { quotaPending: false, dailyLimit: 10, dailySpent: 6.8 }, loading: false, fetchedAt: NOW, failure: null },
      NOW,
    );
    const card = quotaCard(t, view, "ccpl", NOW, "zh");
    expect(card.plan).toBe("ccpl");
    expect(card.limits[0]).toMatchObject({ label: "今日额度 $6.80 / $10", resets: "10 小时后重置", danger: false });
    expect(card.limits[0].used).toBeCloseTo(0.68);

    const failed = quotaCard(t, { kind: "failed", reason: "网络不通或超时", retryAt: null }, "Kimi Coding", NOW, "zh");
    expect(failed).toEqual({ plan: "Kimi Coding", note: "查询失败：网络不通或超时", limits: [] });
    expect(quotaCard(t, { kind: "none" }, null, NOW, "zh").limits).toEqual([]);
  });
});
