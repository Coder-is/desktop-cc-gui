import { act, useImperativeHandle, type Ref } from "react";
import { createRoot, type Root } from "react-dom/client";
import { HashRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChannelQuota, OfficialLimits } from "@/lib/ipc";

const ipc = vi.hoisted(() => ({
  getAppSettings: vi.fn(async () => ({})),
  channelQuotaServices: vi.fn(),
  channelQuotaGet: vi.fn(),
  usageLimitsCached: vi.fn(),
  usageLimitsGet: vi.fn(),
  ccplAccountStatus: vi.fn(),
  ccplMe: vi.fn(),
  getCliConfig: vi.fn(async () => ({})),
}));
vi.mock("@/lib/ipc", () => ({ ipc }));
vi.mock("@/lib/transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/transport")>()),
  isWeb: false,
}));
const consent = vi.hoisted(() => ({
  withCredentialConsent: vi.fn((op: () => Promise<unknown>) => op()),
  requestCredentialConsent: vi.fn(async () => true),
}));
vi.mock("@/lib/credential-consent", () => consent);

import i18n from "@/lib/i18n";
import { StatusBar } from "@/components/application/ai-chat/ai-chat-composer";
import { useChatStore, type ActiveSession } from "@/features/chat/store";
import { useAccountStore } from "@/features/settings/account-store";
import { PSEUDO_LOCAL } from "@/features/settings/providers";
import { resetQuotaStoreForTests } from "./quota-store";
import { sessionChannel, useSessionQuota, type SessionQuota } from "./use-session-quota";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = Date.now();
const WS = "/tmp/ws";

describe("sessionChannel", () => {
  const tab = (over: Partial<ActiveSession>): ActiveSession => ({
    engine: "claude",
    sessionId: "s-1",
    workspacePath: WS,
    ...over,
  });

  it("follows a send's order: tab pick, the session's own, its row, the engine's current", () => {
    expect(sessionChannel(tab({ sessionId: null, provider: "picked" }), undefined, [], "current")).toBe("picked");
    expect(sessionChannel(tab({}), "own", [], "current")).toBe("own");
    const rows = [{ engine: "claude", sessionId: "s-1", provider: "from-row" }];
    expect(sessionChannel(tab({}), null, rows, "current")).toBe("from-row");
    expect(sessionChannel(tab({}), null, [], "current")).toBe("current");
  });

  it("the official configuration is no channel", () => {
    expect(sessionChannel(tab({}), PSEUDO_LOCAL, [], "current")).toBeNull();
    expect(sessionChannel(tab({}), null, [], PSEUDO_LOCAL)).toBeNull();
    expect(sessionChannel(tab({}), null, [], undefined)).toBeNull();
  });
});

function official(): OfficialLimits {
  return {
    id: "claude",
    status: "ok",
    plan: "Max 20x",
    windows: [
      { id: "five_hour", kind: "session", label: null, usedPercent: 52, windowSeconds: 18_000, resetsAt: NOW + 2 * 3_600_000 + 30_000 },
      { id: "seven_day", kind: "weekly", label: null, usedPercent: 37, windowSeconds: 604_800, resetsAt: null },
    ],
    extra: null,
    fetchedAt: NOW,
    retryAt: null,
    error: null,
    host: "api.anthropic.com",
  };
}

function balance(): ChannelQuota {
  return {
    status: "ok",
    service: "openrouter",
    plan: null,
    balances: [{ currency: "USD", amount: 74.5, total: 100 }],
    windows: [],
    fetchedAt: NOW,
    retryAt: null,
    error: null,
    httpStatus: null,
    detail: null,
    host: "openrouter.ai",
  };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  await i18n.changeLanguage("zh");
  resetQuotaStoreForTests();
  useAccountStore.setState({ status: null, quota: null });
  useChatStore.setState({ providers: {}, sessions: [], bySession: {} });
  for (const fn of Object.values(ipc)) fn.mockClear();
  consent.withCredentialConsent.mockClear();
  ipc.channelQuotaServices.mockResolvedValue({ or: "openrouter", "ccpl-account": "ccpl" });
  ipc.channelQuotaGet.mockResolvedValue(balance());
  ipc.usageLimitsGet.mockResolvedValue({ providers: [official()] });
  ipc.ccplAccountStatus.mockResolvedValue({ signedIn: true, baseUrl: "https://cc.example.com", username: "u", tokenHint: "", provider: "anthropic" });
  ipc.ccplMe.mockResolvedValue({ hint: "", quotaPending: false, dailyLimit: 10, dailySpent: 6.8, models: [], restricted: false, range: "24h" });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

function Probe({ active, handle }: { active: ActiveSession; handle: Ref<SessionQuota> }) {
  const quota = useSessionQuota(active);
  useImperativeHandle(handle, () => quota, [quota]);
  return null;
}

async function mountProbe(active: ActiveSession) {
  const handle: { current: SessionQuota | null } = { current: null };
  await act(async () => root.render(<Probe active={active} handle={handle} />));
  return handle;
}

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

describe("composer limits card source", () => {
  it("official configuration: nothing until the popover opens, then the consent-gated lookup", async () => {
    const handle = await mountProbe({ engine: "claude", sessionId: "s-1", workspacePath: WS });
    expect(ipc.usageLimitsGet).not.toHaveBeenCalled();
    expect(ipc.usageLimitsCached).not.toHaveBeenCalled();
    expect(handle.current!.card.limits).toEqual([]);

    await act(async () => handle.current!.load(false));
    await settle();
    expect(consent.withCredentialConsent).toHaveBeenCalledTimes(1);
    expect(ipc.usageLimitsGet).toHaveBeenCalledWith(["claude"], false);
    const card = handle.current!.card;
    expect(card.plan).toBe("Max 20x");
    expect(card.limits.map((limit) => [limit.label, limit.used, limit.resets])).toEqual([
      ["5 小时", 0.52, "2 小时 1 分后重置"],
      ["每周", 0.37, ""],
    ]);
  });

  it("a third-party channel: its balance as an amount row", async () => {
    useChatStore.setState({ providers: { claude: "or" } });
    const handle = await mountProbe({ engine: "claude", sessionId: "s-1", workspacePath: WS });
    await act(async () => handle.current!.load(false));
    await settle();
    expect(ipc.channelQuotaGet).toHaveBeenCalledWith("claude", "or", false);
    expect(ipc.usageLimitsGet).not.toHaveBeenCalled();
    const card = handle.current!.card;
    expect(card.title).toBe("账户余额");
    expect(card.plan).toBe("OpenRouter");
    expect(card.limits).toEqual([{ label: "余额", resets: "共 $100.00", value: "$74.50", danger: false }]);

    // The card's refresh asks the service again (past the backend's floor).
    await act(async () => handle.current!.load(true));
    expect(ipc.channelQuotaGet).toHaveBeenLastCalledWith("claude", "or", true);
  });

  it("the ccpl account's channel: today's quota", async () => {
    useChatStore.setState({
      bySession: { "claude/s-1": { activeProvider: "ccpl-account" } as never },
    });
    const handle = await mountProbe({ engine: "claude", sessionId: "s-1", workspacePath: WS });
    await act(async () => handle.current!.load(false));
    await settle();
    expect(ipc.ccplMe).toHaveBeenCalledTimes(1);
    expect(ipc.channelQuotaGet).not.toHaveBeenCalled();
    const card = handle.current!.card;
    expect(card.plan).toBe("ccpl");
    expect(card.limits[0]).toMatchObject({ label: "今日额度 $6.80 / $10", danger: false });

    // Opening the popover again within a minute reuses that read.
    await act(async () => handle.current!.load(false));
    expect(ipc.ccplMe).toHaveBeenCalledTimes(1);
  });
});

describe("StatusBar limits popover", () => {
  it("looks the quota up only when the popover opens and shows the plan rows", async () => {
    const onLimitsOpen = vi.fn();
    await act(async () =>
      root.render(
        <HashRouter>
          <StatusBar
            onLimitsOpen={onLimitsOpen}
            planName="DeepSeek"
            planTitle="账户余额"
            planNote="查询于 14:00"
            planLimits={[{ label: "余额", resets: "", value: "¥8.99", danger: false }]}
          />
        </HashRouter>,
      ),
    );
    expect(onLimitsOpen).not.toHaveBeenCalled();

    const trigger = container.querySelector<HTMLButtonElement>(
      `button[aria-label="${i18n.t("chat.contextWindow")}"]`,
    )!;
    await act(async () => trigger.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(onLimitsOpen).toHaveBeenCalledTimes(1);

    const text = document.body.textContent ?? "";
    expect(text).toContain("账户余额 · DeepSeek");
    expect(text).toContain("查询于 14:00");
    expect(text).toContain("¥8.99");
  });
});
