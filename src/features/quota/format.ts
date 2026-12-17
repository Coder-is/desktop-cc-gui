/**
 * Display math for channel / subscription quotas: one view model (`QuotaView`)
 * built from whichever source a row or the composer card reads (official
 * subscription limits, the ccpl account's daily quota, a third-party
 * channel's balance or Coding Plan), and the text it renders as — the
 * settings row's two short lines + tooltip, and the limits card's rows.
 * Pure: the caller passes `t` and the clock.
 */
import type { TFunction } from "i18next";
import type { UsageLimit } from "@/components/application/agent-limits/agent-limits-card";
import type {
  ChannelQuota,
  ChannelQuotaBalance,
  OfficialLimits,
  QuotaWindow,
} from "@/lib/ipc";

/** Remaining share at or below which a figure turns the error color. */
export const LOW_REMAINING_PERCENT = 10;

export interface QuotaDaily {
  /** USD. */
  spent: number;
  /** USD; 0 = no daily cap. */
  limit: number;
  /** The account's quota has not been granted yet. */
  pending: boolean;
  /** Next reset (00:00 Beijing time), epoch ms. */
  resetsAt: number;
}

export interface QuotaData {
  /** Plan label the source reports ("Max 20x", Zhipu "Pro"). */
  plan: string | null;
  windows: QuotaWindow[];
  balances: ChannelQuotaBalance[];
  extra: { usedUsd: number; limitUsd: number } | null;
  daily: QuotaDaily | null;
  fetchedAt: number | null;
  /** The latest lookup failed; the numbers are the last good ones. */
  failure: string | null;
  /** No request before this time (backing off). */
  retryAt: number | null;
}

export type QuotaView =
  /** Nothing to show: no source, unsupported, or nothing reported. */
  | { kind: "none" }
  | { kind: "loading" }
  /** Official limits with nothing cached yet: offer the explicit lookup. */
  | { kind: "offer" }
  /** The user declined reading CLI logins this session. */
  | { kind: "declined" }
  /** The login has no limits to read (not signed in to a subscription,
   *  expired): a state, not a failure. */
  | { kind: "unavailable"; label: string; reason: string }
  | { kind: "failed"; reason: string; retryAt: number | null }
  | { kind: "data"; data: QuotaData };

export interface QuotaSegment {
  text: string;
  low: boolean;
}

const EMPTY_DATA: QuotaData = {
  plan: null,
  windows: [],
  balances: [],
  extra: null,
  daily: null,
  fetchedAt: null,
  failure: null,
  retryAt: null,
};

// ── Units ───────────────────────────────────────────────────────────────────

/** "3 小时 12 分钟" / "2 天 4 小时" / "5 分钟"; rounds up to the minute. */
export function formatDuration(t: TFunction, ms: number): string {
  const total = Math.max(1, Math.ceil(ms / 60_000));
  const days = Math.floor(total / 1440);
  const hours = Math.floor((total % 1440) / 60);
  const minutes = total % 60;
  if (days > 0) {
    return hours > 0
      ? t("quota.durationDaysHours", { days, hours })
      : t("quota.durationDays", { days });
  }
  if (hours > 0) {
    return minutes > 0
      ? t("quota.durationHoursMinutes", { hours, minutes })
      : t("quota.durationHours", { hours });
  }
  return t("quota.durationMinutes", { minutes });
}

const CURRENCY_SYMBOLS: Record<string, string> = { CNY: "¥", USD: "$" };

/** "¥8.99", "-$2.50", "12.00 EUR"; `trim` drops a ".00" (a daily cap of $10). */
export function formatMoney(amount: number, currency: string, trim = false): string {
  const abs = Math.abs(amount);
  const digits = trim && Number.isInteger(abs) ? abs.toFixed(0) : abs.toFixed(2);
  const sign = amount < 0 && Number(digits) !== 0 ? "-" : "";
  const symbol = CURRENCY_SYMBOLS[currency.toUpperCase()];
  return symbol ? `${sign}${symbol}${digits}` : `${sign}${digits} ${currency}`;
}

const DATE_LOCALES: Record<string, string> = { zh: "zh-CN", en: "en-US", ko: "ko-KR" };

/** Wall-clock time of a lookup: "14:32", with the date when not today. */
export function formatClock(at: number, now: number, language: string): string {
  const date = new Date(at);
  const sameDay = new Date(now).toDateString() === date.toDateString();
  const locale = DATE_LOCALES[language] ?? language;
  const options: Intl.DateTimeFormatOptions = sameDay
    ? { hour: "2-digit", minute: "2-digit", hour12: false }
    : { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false };
  return new Intl.DateTimeFormat(locale, options).format(date);
}

/** ccpl daily quotas reset at 00:00 Beijing time (UTC+8, no DST). */
export function nextBeijingMidnight(now: number): number {
  const offset = 8 * 3_600_000;
  const day = 86_400_000;
  return (Math.floor((now + offset) / day) + 1) * day - offset;
}

// ── Windows ─────────────────────────────────────────────────────────────────

const remainingOf = (usedPercent: number) =>
  Math.max(0, Math.min(100, Math.round(100 - usedPercent)));

const isLow = (remainingPercent: number) => remainingPercent <= LOW_REMAINING_PERCENT;

function rank(window: QuotaWindow): number {
  if (window.kind === "session") return 0;
  if (window.kind === "weekly") return window.label ? 2 : 1;
  return 3;
}

/** Session first, then the weekly window, model-scoped weeks, the rest. */
export function sortWindows(windows: QuotaWindow[]): QuotaWindow[] {
  return windows
    .map((window, index) => ({ window, index }))
    .sort((a, b) => rank(a.window) - rank(b.window) || a.index - b.index)
    .map(({ window }) => window);
}

/** Short label: "5 小时", "每周", "每月", a model name ("Fable"). */
export function windowLabel(t: TFunction, window: QuotaWindow): string {
  if (window.label) return window.label;
  switch (window.id) {
    case "five_hour":
    case "session":
      return t("quota.windowFiveHour");
    case "seven_day":
    case "weekly":
      return t("quota.windowWeekly");
    case "monthly":
      return t("quota.windowMonthly");
    case "monthly_code":
      return t("quota.windowMonthlyCode");
  }
  if (window.kind === "session") return t("quota.windowFiveHour");
  if (window.kind === "weekly") return t("quota.windowWeekly");
  const seconds = window.windowSeconds ?? 0;
  if (seconds > 0) {
    const hours = Math.max(1, Math.round(seconds / 3600));
    if (hours === 24) return t("quota.windowDaily");
    if (hours > 24 && hours % 24 === 0) return t("quota.windowDays", { days: hours / 24 });
    return t("quota.windowHours", { hours });
  }
  return t("quota.windowOther");
}

/** Long label for the tooltip and the card: model-scoped weeks say so. */
function windowTitle(t: TFunction, window: QuotaWindow): string {
  return window.label && window.kind === "weekly"
    ? t("quota.windowScoped", { label: window.label })
    : windowLabel(t, window);
}

function balanceLow(balance: ChannelQuotaBalance): boolean {
  if (balance.amount <= 0) return true;
  return balance.total != null && balance.total > 0
    ? (balance.amount / balance.total) * 100 <= LOW_REMAINING_PERCENT
    : false;
}

// ── Settings row: two short lines + tooltip ─────────────────────────────────

/** At most two lines of segments: two windows share a line ("5 小时剩余 94% ·
 *  每周 41%"); with more, the first window leads and the rest follow on the
 *  second line ("5 小时剩余 94%" / "每周 41% · Fable 73%"). */
export function summaryLines(t: TFunction, data: QuotaData): QuotaSegment[][] {
  const lines: QuotaSegment[][] = [];
  if (data.daily) {
    const { spent, limit, pending } = data.daily;
    if (pending) {
      lines.push([{ text: t("quota.todayPending"), low: false }]);
    } else if (limit > 0) {
      const remaining = Math.max(0, limit - spent);
      lines.push([
        {
          text: t("quota.todayRemaining", {
            remaining: formatMoney(remaining, "USD"),
            limit: formatMoney(limit, "USD", true),
          }),
          low: isLow((remaining / limit) * 100),
        },
      ]);
    } else {
      lines.push([{ text: t("quota.todaySpent", { spent: formatMoney(spent, "USD") }), low: false }]);
    }
  }
  const windows = sortWindows(data.windows);
  if (windows.length > 0) {
    const segments = windows.map((window, index) => {
      const percent = remainingOf(window.usedPercent);
      const label = windowLabel(t, window);
      return {
        text:
          index === 0
            ? t("quota.remainingFirst", { label, percent })
            : t("quota.remainingNext", { label, percent }),
        low: isLow(percent),
      };
    });
    if (segments.length <= 2) {
      lines.push(segments);
    } else {
      lines.push(segments.slice(0, 1), segments.slice(1, 4));
    }
  }
  if (data.balances.length > 0) {
    lines.push([
      {
        text: t("quota.balance", {
          amount: data.balances
            .slice(0, 2)
            .map((balance) => formatMoney(balance.amount, balance.currency))
            .join(" · "),
        }),
        low: data.balances.slice(0, 2).every(balanceLow),
      },
    ]);
  }
  return lines.slice(0, 2);
}

/** Hover text: reset times, totals, when the numbers were read, and why the
 *  latest lookup failed. One fact per line. */
export function summaryTooltip(t: TFunction, data: QuotaData, now: number, language: string): string {
  const lines: string[] = [];
  if (data.plan) lines.push(t("quota.tipPlan", { plan: data.plan }));
  if (data.daily && !data.daily.pending) {
    lines.push(t("quota.tipTodayReset", { time: formatDuration(t, data.daily.resetsAt - now) }));
  }
  for (const window of sortWindows(data.windows)) {
    const label = windowTitle(t, window);
    const percent = remainingOf(window.usedPercent);
    lines.push(
      window.resetsAt && window.resetsAt > now
        ? t("quota.tipWindow", { label, percent, time: formatDuration(t, window.resetsAt - now) })
        : t("quota.tipWindowNoReset", { label, percent }),
    );
  }
  if (data.extra) {
    lines.push(
      t("quota.tipExtra", {
        used: formatMoney(data.extra.usedUsd, "USD"),
        limit: formatMoney(data.extra.limitUsd, "USD", true),
      }),
    );
  }
  for (const balance of data.balances) {
    if (balance.total == null) continue;
    lines.push(
      t("quota.tipBalanceTotal", {
        total: formatMoney(balance.total, balance.currency),
        used: formatMoney(balance.total - balance.amount, balance.currency),
      }),
    );
  }
  if (data.fetchedAt) {
    lines.push(t("quota.tipFetchedAt", { time: formatClock(data.fetchedAt, now, language) }));
  }
  if (data.failure) lines.push(t("quota.tipLastFailed", { reason: data.failure }));
  if (data.retryAt && data.retryAt > now) {
    lines.push(t("quota.tipRetryIn", { time: formatDuration(t, data.retryAt - now) }));
  }
  return lines.join("\n");
}

export function failedTooltip(t: TFunction, reason: string, retryAt: number | null, now: number): string {
  const lines = [t("quota.tipFailed", { reason })];
  if (retryAt && retryAt > now) {
    lines.push(t("quota.tipRetryIn", { time: formatDuration(t, retryAt - now) }));
  }
  return lines.join("\n");
}

// ── Reasons ─────────────────────────────────────────────────────────────────

export function officialReason(t: TFunction, limits: OfficialLimits): string | null {
  switch (limits.status) {
    case "ok":
      return null;
    case "signedOut":
      return t("quota.reasonSignedOut");
    case "expired":
      return t("quota.reasonExpired");
    case "rateLimited":
      return t("quota.reasonRateLimited");
    case "offline":
      return t("quota.reasonNetwork");
    default:
      return limits.error ? t("quota.reasonApi", { detail: limits.error }) : t("quota.reasonUnknown");
  }
}

export function channelReason(t: TFunction, quota: ChannelQuota): string | null {
  switch (quota.error) {
    case null:
      return null;
    case "network":
      return t("quota.reasonNetwork");
    case "rateLimited":
      return t("quota.reasonRateLimited");
    case "auth":
      return t("quota.reasonAuth", { status: quota.httpStatus ?? 401 });
    case "http":
      return t("quota.reasonHttp", { status: quota.httpStatus ?? 0 });
    case "unexpected":
      return t("quota.reasonUnexpected");
    case "api":
      return quota.detail ? t("quota.reasonApi", { detail: quota.detail }) : t("quota.reasonUnknown");
    default:
      return t("quota.reasonUnknown");
  }
}

/** ccpl account errors arrive as `{"status":401,"message":"…","network":"…"}`
 *  (ccpl_account.rs); the network detail is not shown (it may echo the URL). */
export function ccplReason(t: TFunction, error: unknown): string {
  type CcplError = { status?: unknown; message?: unknown; network?: unknown };
  let parsed: CcplError | null = null;
  try {
    const value: unknown = JSON.parse(String(error));
    if (value && typeof value === "object") parsed = value as CcplError;
  } catch {
    // Not one of the account commands' JSON errors.
  }
  if (!parsed) return t("quota.reasonUnknown");
  if (typeof parsed.network === "string" && parsed.network) return t("quota.reasonNetwork");
  if (parsed.message === "not_ccpl_api") return t("quota.reasonUnexpected");
  if (typeof parsed.message === "string" && parsed.message) {
    return t("quota.reasonApi", { detail: parsed.message.slice(0, 120) });
  }
  if (parsed.status === 401 || parsed.status === 403) {
    return t("quota.reasonAuth", { status: parsed.status });
  }
  return typeof parsed.status === "number" && parsed.status > 0
    ? t("quota.reasonHttp", { status: parsed.status })
    : t("quota.reasonUnknown");
}

/** Display name of a quota source. */
export function serviceName(t: TFunction, service: string, host?: string | null): string {
  switch (service) {
    case "deepseek":
      return "DeepSeek";
    case "openrouter":
      return "OpenRouter";
    case "siliconflow":
      return t("quota.serviceSiliconflow");
    case "kimi":
      return "Kimi Coding";
    case "zhipu":
      return host === "api.z.ai" ? "Z.ai Coding Plan" : t("quota.serviceZhipu");
    case "minimax":
      return "MiniMax Coding Plan";
    default:
      return service;
  }
}

// ── View builders ───────────────────────────────────────────────────────────

export interface OfficialSlotView {
  result: OfficialLimits | null;
  loading: boolean;
  declined: boolean;
  /** A failure the lookup itself threw (not a status it reported). */
  failure: string | null;
  /** The cached copy has been read (until then nothing is offered). */
  checked: boolean;
}

export function officialView(t: TFunction, slot: OfficialSlotView | undefined): QuotaView {
  if (!slot) return { kind: "none" };
  const result = slot.result;
  if (result && (result.windows.length > 0 || result.extra)) {
    const reason =
      officialReason(t, result) ?? slot.failure ?? (slot.declined ? t("quota.reasonConsent") : null);
    return {
      kind: "data",
      data: {
        ...EMPTY_DATA,
        plan: result.plan,
        windows: result.windows,
        extra: result.extra,
        fetchedAt: result.fetchedAt,
        failure: reason,
        retryAt: result.retryAt,
      },
    };
  }
  // Re-reads keep showing the previous state; only a first look spins.
  if (slot.loading && !result) return { kind: "loading" };
  if (slot.declined) return { kind: "declined" };
  if (slot.failure) return { kind: "failed", reason: slot.failure, retryAt: null };
  if (result) {
    if (result.status === "ok") return { kind: "none" };
    const reason = officialReason(t, result) ?? t("quota.reasonUnknown");
    if (result.status === "signedOut") {
      return { kind: "unavailable", label: t("quota.signedOutShort"), reason };
    }
    if (result.status === "expired") {
      return { kind: "unavailable", label: t("quota.expiredShort"), reason };
    }
    return { kind: "failed", reason, retryAt: result.retryAt };
  }
  return slot.checked ? { kind: "offer" } : { kind: "none" };
}

export interface ChannelSlotView {
  result: ChannelQuota | null;
  loading: boolean;
  failure: string | null;
}

export function channelView(t: TFunction, slot: ChannelSlotView | undefined): QuotaView {
  if (!slot) return { kind: "none" };
  const result = slot.result;
  if (result && (result.windows.length > 0 || result.balances.length > 0)) {
    return {
      kind: "data",
      data: {
        ...EMPTY_DATA,
        plan: result.plan,
        windows: result.windows,
        balances: result.balances,
        fetchedAt: result.fetchedAt,
        failure: channelReason(t, result) ?? slot.failure,
        retryAt: result.retryAt,
      },
    };
  }
  // Re-reads keep showing the previous state; only a first look spins.
  if (slot.loading && !result) return { kind: "loading" };
  if (slot.failure) return { kind: "failed", reason: slot.failure, retryAt: null };
  if (result?.status === "error") {
    return {
      kind: "failed",
      reason: channelReason(t, result) ?? t("quota.reasonUnknown"),
      retryAt: result.retryAt,
    };
  }
  return { kind: "none" };
}

export interface CcplSlotView {
  signedIn: boolean;
  quota: { quotaPending: boolean; dailyLimit: number; dailySpent: number } | null;
  loading: boolean;
  fetchedAt: number | null;
  failure: string | null;
}

export function ccplView(slot: CcplSlotView, now: number): QuotaView {
  if (!slot.signedIn) return { kind: "none" };
  if (slot.quota) {
    return {
      kind: "data",
      data: {
        ...EMPTY_DATA,
        daily: {
          spent: slot.quota.dailySpent,
          limit: slot.quota.dailyLimit,
          pending: slot.quota.quotaPending,
          resetsAt: nextBeijingMidnight(now),
        },
        fetchedAt: slot.fetchedAt,
        failure: slot.failure,
      },
    };
  }
  if (slot.loading) return { kind: "loading" };
  if (slot.failure) return { kind: "failed", reason: slot.failure, retryAt: null };
  return { kind: "none" };
}

// ── Composer limits card ────────────────────────────────────────────────────

export interface QuotaCard {
  /** Header override ("账户余额" for a balance); default "套餐用量上限". */
  title?: string;
  /** After the header's "·": service and plan. */
  plan?: string;
  /** One quiet line under the header: when read, or why it failed. */
  note?: string;
  limits: UsageLimit[];
}

export const EMPTY_CARD: QuotaCard = { limits: [] };

/** The card's plan section for one source; `name` is the service label. */
export function quotaCard(
  t: TFunction,
  view: QuotaView,
  name: string | null,
  now: number,
  language: string,
): QuotaCard {
  const plan = (extra: string | null) => [name, extra].filter(Boolean).join(" · ") || undefined;
  switch (view.kind) {
    case "loading":
      return { plan: plan(null), note: t("quota.loading"), limits: [] };
    case "declined":
      return { plan: plan(null), note: t("quota.reasonConsent"), limits: [] };
    case "unavailable":
      return { plan: plan(null), note: view.reason, limits: [] };
    case "failed":
      return {
        plan: plan(null),
        note: failedTooltip(t, view.reason, view.retryAt, now).replace(/\n/g, " · "),
        limits: [],
      };
    case "data":
      break;
    default:
      return EMPTY_CARD;
  }
  const { data } = view;
  const limits: UsageLimit[] = [];
  const resetsIn = (at: number | null) =>
    at && at > now ? t("quota.cardResetsIn", { time: formatDuration(t, at - now) }) : "";
  if (data.daily) {
    const { spent, limit, pending, resetsAt } = data.daily;
    if (pending) {
      limits.push({ label: t("quota.cardToday"), resets: "", value: t("quota.todayPending"), muted: true });
    } else if (limit > 0) {
      const remaining = Math.max(0, limit - spent);
      limits.push({
        label: t("quota.cardTodayOf", {
          spent: formatMoney(spent, "USD"),
          limit: formatMoney(limit, "USD", true),
        }),
        used: Math.min(1, Math.max(0, spent / limit)),
        resets: resetsIn(resetsAt),
        danger: isLow((remaining / limit) * 100),
      });
    } else {
      limits.push({ label: t("quota.cardToday"), resets: "", value: formatMoney(spent, "USD") });
    }
  }
  for (const window of sortWindows(data.windows)) {
    limits.push({
      label: windowTitle(t, window),
      used: Math.min(1, Math.max(0, window.usedPercent / 100)),
      resets: resetsIn(window.resetsAt),
      danger: isLow(remainingOf(window.usedPercent)),
    });
  }
  if (data.extra && data.extra.limitUsd > 0) {
    const used = Math.min(1, Math.max(0, data.extra.usedUsd / data.extra.limitUsd));
    limits.push({
      label: t("quota.cardExtra", {
        used: formatMoney(data.extra.usedUsd, "USD"),
        limit: formatMoney(data.extra.limitUsd, "USD", true),
      }),
      used,
      resets: "",
      danger: isLow(Math.round((1 - used) * 100)),
    });
  }
  data.balances.forEach((balance, index) => {
    limits.push({
      // Distinct labels: the card keys its rows by label.
      label: index === 0 ? t("quota.cardBalance") : `${t("quota.cardBalance")} ${balance.currency}`,
      resets: balance.total != null ? t("quota.cardBalanceTotal", { total: formatMoney(balance.total, balance.currency) }) : "",
      value: formatMoney(balance.amount, balance.currency),
      danger: balanceLow(balance),
    });
  });
  const note = data.failure
    ? t("quota.tipLastFailed", { reason: data.failure })
    : data.fetchedAt
      ? t("quota.tipFetchedAt", { time: formatClock(data.fetchedAt, now, language) })
      : undefined;
  const balancesOnly = data.balances.length > 0 && data.windows.length === 0 && !data.daily;
  return {
    title: balancesOnly ? t("quota.cardBalanceTitle") : undefined,
    plan: plan(data.plan),
    note,
    limits,
  };
}
