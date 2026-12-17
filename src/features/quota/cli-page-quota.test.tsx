import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChannelQuota, OfficialLimits } from "@/lib/ipc";

const ipc = vi.hoisted(() => ({
  // Rows below the official one read AppSettings on mount.
  getAppSettings: vi.fn(async () => ({ customModels: {} })),
  channelQuotaServices: vi.fn(),
  channelQuotaGet: vi.fn(),
  usageLimitsCached: vi.fn(),
  usageLimitsGet: vi.fn(),
  ccplAccountStatus: vi.fn(),
  ccplMe: vi.fn(),
  // account-store's sign-in migration (no ccpl channel to rewrite here).
  getCliConfig: vi.fn(async () => ({})),
}));
vi.mock("@/lib/ipc", () => ({ ipc }));
// jsdom looks like the web bridge; the official limits are desktop-only.
vi.mock("@/lib/transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/transport")>()),
  isWeb: false,
}));
const consent = vi.hoisted(() => ({
  withCredentialConsent: vi.fn((op: () => Promise<unknown>, _origin?: string) => op()),
  requestCredentialConsent: vi.fn(async () => true),
}));
vi.mock("@/lib/credential-consent", () => consent);

import i18n from "@/lib/i18n";
import { CliConfigBody } from "@/features/settings/CliConfigBody";
import type { ProviderEntry } from "@/features/settings/providers";
import type { CliConfigState } from "@/features/settings/useCliConfig";
import { useAccountStore } from "@/features/settings/account-store";
import { resetQuotaStoreForTests } from "./quota-store";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = Date.now();

function entry(id: string, name: string, baseUrl: string): ProviderEntry {
  return { id, name, remark: "", baseUrl, apiKey: "sk-test", model: "", raw: { name, baseUrl } };
}

const ENTRIES = [
  entry("ds", "DeepSeek", "https://api.deepseek.com/anthropic"),
  entry("ccpl-account", "ccpl", "https://cc.example.com"),
  entry("relay", "Relay", "https://relay.example.com"),
];

function balance(amount: number): ChannelQuota {
  return {
    status: "ok",
    service: "deepseek",
    plan: null,
    balances: [{ currency: "CNY", amount, total: null }],
    windows: [],
    fetchedAt: NOW,
    retryAt: null,
    error: null,
    httpStatus: null,
    detail: null,
    host: "api.deepseek.com",
  };
}

function limits(): OfficialLimits {
  return {
    id: "claude",
    status: "ok",
    plan: "Max 20x",
    windows: [
      { id: "five_hour", kind: "session", label: null, usedPercent: 6, windowSeconds: 18_000, resetsAt: NOW + 3_600_000 },
      { id: "seven_day", kind: "weekly", label: null, usedPercent: 59, windowSeconds: 604_800, resetsAt: null },
    ],
    extra: null,
    fetchedAt: NOW - 60_000,
    retryAt: null,
    error: null,
    host: "api.anthropic.com",
  };
}

function makeCli(over: Partial<CliConfigState> = {}): CliConfigState {
  return {
    t: i18n.t,
    config: null,
    engine: "claude",
    error: null,
    busy: false,
    dialog: null,
    setDialog: () => {},
    pendingDelete: null,
    setPendingDelete: () => {},
    currentId: "ds",
    enabled: true,
    entries: ENTRIES,
    officialActive: false,
    officialEditing: false,
    setOfficialEditing: () => {},
    saveOfficialConfig: () => Promise.resolve(null),
    mutate: vi.fn(),
    activate: () => {},
    saveProvider: () => {},
    confirmDelete: () => {},
    ...over,
  } as CliConfigState;
}

let container: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  await i18n.changeLanguage("zh");
  resetQuotaStoreForTests();
  useAccountStore.setState({ status: null, quota: null });
  for (const fn of Object.values(ipc)) fn.mockClear();
  consent.withCredentialConsent.mockClear();
  consent.requestCredentialConsent.mockClear();
  ipc.channelQuotaServices.mockResolvedValue({ ds: "deepseek", "ccpl-account": "ccpl" });
  ipc.channelQuotaGet.mockResolvedValue(balance(8.99));
  ipc.usageLimitsCached.mockResolvedValue({ providers: [] });
  ipc.usageLimitsGet.mockResolvedValue({ providers: [limits()] });
  ipc.ccplAccountStatus.mockResolvedValue({
    signedIn: true,
    baseUrl: "https://cc.example.com",
    username: "u",
    tokenHint: "sk-ccpl-…abcd",
    provider: "anthropic",
  });
  ipc.ccplMe.mockResolvedValue({ hint: "", quotaPending: false, dailyLimit: 10, dailySpent: 6.8, models: [], restricted: false, range: "24h" });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

async function render(cli: CliConfigState) {
  await act(async () => root.render(<CliConfigBody cli={cli} />));
  // Let the lookups started on open settle.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** The quota summary of the row whose text contains `name`. */
function rowQuota(name: string): HTMLElement | null {
  const rows = Array.from(container.querySelectorAll<HTMLElement>("[role='button']"));
  const row = rows.find((r) => r.textContent?.includes(name));
  return row?.querySelector<HTMLElement>("[data-testid='quota-summary']") ?? null;
}

describe("CLI page quota", () => {
  it("opening the page shows balances and the ccpl quota, and never reads the CLI login", async () => {
    await render(makeCli());

    expect(ipc.channelQuotaServices).toHaveBeenCalledWith("claude");
    expect(ipc.channelQuotaGet).toHaveBeenCalledTimes(1);
    expect(ipc.channelQuotaGet).toHaveBeenCalledWith("claude", "ds", false);
    expect(ipc.ccplMe).toHaveBeenCalledWith("24h");
    // The official limits: the cache file only — no live lookup, no consent prompt.
    expect(ipc.usageLimitsCached).toHaveBeenCalledWith(["claude"]);
    expect(ipc.usageLimitsGet).not.toHaveBeenCalled();
    expect(consent.withCredentialConsent).not.toHaveBeenCalled();

    expect(rowQuota("DeepSeek")?.textContent).toBe("余额 ¥8.99");
    expect(rowQuota("ccpl")?.textContent).toBe("今日剩余 $3.20 / $10");
    // The ccpl answer also reaches the account store (avatar menu).
    expect(useAccountStore.getState().quota).toEqual({ quotaPending: false, dailyLimit: 10, dailySpent: 6.8 });
    // A channel no service is recognized for shows nothing.
    expect(rowQuota("Relay")).toBeNull();
    // Nothing cached yet: the official row offers the lookup.
    expect(rowQuota(i18n.t("settings.cliOfficial"))?.textContent).toBe("查看额度");
  });

  it("查看额度 is the user's request: one consent-gated lookup", async () => {
    await render(makeCli());
    const offer = rowQuota(i18n.t("settings.cliOfficial")) as HTMLButtonElement;
    await act(async () => offer.click());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(consent.withCredentialConsent).toHaveBeenCalledTimes(1);
    expect(consent.withCredentialConsent.mock.calls[0][1]).toBe("host");
    expect(ipc.usageLimitsGet).toHaveBeenCalledWith(["claude"], false);
    expect(rowQuota(i18n.t("settings.cliOfficial"))?.textContent).toBe("5 小时剩余 94% · 每周 41%");
  });

  it("a cached official result is shown on open without a lookup", async () => {
    ipc.usageLimitsCached.mockResolvedValue({ providers: [limits()] });
    await render(makeCli());
    const official = rowQuota(i18n.t("settings.cliOfficial"))!;
    expect(official.textContent).toBe("5 小时剩余 94% · 每周 41%");
    expect(official.getAttribute("title")).toContain("查询于");
    expect(ipc.usageLimitsGet).not.toHaveBeenCalled();
  });

  it("the refresh entry re-reads every source, the official limits behind consent", async () => {
    await render(makeCli());
    ipc.channelQuotaGet.mockResolvedValue(balance(7));
    const refresh = container.querySelector<HTMLButtonElement>("[data-testid='quota-refresh']")!;
    expect(refresh.getAttribute("aria-label")).toBe("刷新额度");
    await act(async () => refresh.click());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(ipc.channelQuotaGet).toHaveBeenLastCalledWith("claude", "ds", true);
    expect(ipc.usageLimitsGet).toHaveBeenCalledWith(["claude"], true);
    expect(consent.withCredentialConsent).toHaveBeenCalledTimes(1);
    expect(ipc.ccplMe).toHaveBeenCalledTimes(2);
    expect(rowQuota("DeepSeek")?.textContent).toBe("余额 ¥7.00");
  });

  it("a failed lookup is a quiet 查询失败 with the reason, no key", async () => {
    ipc.channelQuotaGet.mockResolvedValue({
      ...balance(0),
      status: "error",
      balances: [],
      fetchedAt: null,
      error: "auth",
      httpStatus: 401,
      retryAt: NOW + 60_000,
    });
    await render(makeCli());
    const failed = rowQuota("DeepSeek")!;
    expect(failed.textContent).toBe("查询失败");
    expect(failed.getAttribute("title")).toContain("服务商不认这个密钥（HTTP 401）");
    expect(failed.getAttribute("title")).not.toContain("sk-test");
  });

  it("a disabled engine looks nothing up", async () => {
    await render(makeCli({ enabled: false, currentId: "__disabled__" }));
    expect(ipc.channelQuotaServices).not.toHaveBeenCalled();
    expect(ipc.channelQuotaGet).not.toHaveBeenCalled();
    expect(ipc.usageLimitsCached).not.toHaveBeenCalled();
    expect(ipc.ccplMe).not.toHaveBeenCalled();
    expect(container.querySelector("[data-testid='quota-refresh']")).toBeNull();
    expect(container.querySelector("[data-testid='quota-summary']")).toBeNull();
  });

  it("an engine without official limits or quota channels has no refresh entry", async () => {
    ipc.channelQuotaServices.mockResolvedValue({});
    await render(makeCli({ engine: "grok", entries: [entry("x", "xAI", "https://api.x.ai/v1")] }));
    expect(ipc.usageLimitsCached).not.toHaveBeenCalled();
    expect(container.querySelector("[data-testid='quota-refresh']")).toBeNull();
    expect(container.querySelector("[data-testid='quota-summary']")).toBeNull();
  });
});
