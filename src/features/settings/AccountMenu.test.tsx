import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ccplAccountStatus = vi.fn();
const ccplLogout = vi.fn();
const accountUsageQuery = vi.fn();
const ccplMe = vi.fn();
vi.mock("@/lib/ipc", () => ({
  ipc: {
    ccplAccountStatus: () => ccplAccountStatus(),
    ccplLogout: () => ccplLogout(),
    accountUsageQuery: (query: unknown) => accountUsageQuery(query),
    ccplMe: (range: unknown) => ccplMe(range),
  },
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import i18n from "@/lib/i18n";
import { AccountAvatar, AccountMenu, ACCOUNT_SETTINGS_PATH } from "./AccountMenu";
import { AccountProfileHeader, AccountUsagePanel, QuotaBar } from "./AccountProfile";
import { ACCOUNT_AVATAR_KEY, setAccountAvatarImage } from "./account-avatar";
import { useAccountStore } from "./account-store";
import { localDay } from "./account-usage";

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const SIGNED_IN = { signedIn: true, baseUrl: "https://cc.example.com", username: "Coder", tokenHint: "sk-…", provider: "" as const };
const SIGNED_OUT = { signedIn: false, baseUrl: "", username: "", tokenHint: "", provider: "" as const };

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  ccplAccountStatus.mockReset();
  ccplLogout.mockReset().mockResolvedValue(undefined);
  accountUsageQuery.mockReset();
  ccplMe.mockReset();
  useAccountStore.setState({ status: null, quota: null });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function buttonByText(text: string): HTMLButtonElement | undefined {
  return [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === text);
}

async function openMenu(onNavigate = vi.fn()) {
  await act(async () => root.render(<AccountMenu onNavigate={onNavigate} />));
  const trigger = container.querySelector("button")!;
  await act(async () => trigger.click());
  return onNavigate;
}

describe("AccountMenu", () => {
  it("signed out: offers 登录 / 注册 and 设置, nothing else", async () => {
    ccplAccountStatus.mockResolvedValue(SIGNED_OUT);
    const onNavigate = await openMenu();
    expect(buttonByText(i18n.t("account.profile"))).toBeUndefined();
    expect(buttonByText(i18n.t("account.logout"))).toBeUndefined();
    // The sidebar trigger is only the person glyph: 登录 / 注册 is its
    // accessible name and hover text, not visible text.
    const trigger = container.querySelector("button")!;
    expect(trigger.textContent?.trim()).toBe("");
    expect(trigger.getAttribute("aria-label")).toBe(i18n.t("account.signInOrRegister"));
    expect(trigger.querySelector("[title]")?.getAttribute("title")).toBe(i18n.t("account.signInOrRegister"));
    const signIn = [...document.querySelectorAll("button")].filter(
      (b) => b.textContent?.trim() === i18n.t("account.signInOrRegister"),
    );
    expect(signIn).toHaveLength(1);
    await act(async () => signIn[0].click());
    expect(onNavigate).toHaveBeenCalledWith(ACCOUNT_SETTINGS_PATH);
  });

  it("signed in: the sidebar shows only the avatar, the name stays in hover text and the menu", async () => {
    ccplAccountStatus.mockResolvedValue(SIGNED_IN);
    await act(async () => root.render(<AccountMenu onNavigate={vi.fn()} />));
    const trigger = container.querySelector("button")!;
    // Initials badge only — the name is not rendered next to it any more.
    expect(trigger.textContent).toBe("CO");
    expect(trigger.getAttribute("aria-label")).toBe(i18n.t("account.menuLabel", { name: "Coder" }));
    expect(trigger.querySelector("[title]")?.getAttribute("title")).toBe("Coder");
    await act(async () => trigger.click());
    expect(document.body.textContent).toContain("Coder");
  });

  it("signed in: shows the name and cached quota without calling the server", async () => {
    ccplAccountStatus.mockResolvedValue(SIGNED_IN);
    useAccountStore.setState({ quota: { quotaPending: false, dailyLimit: 5, dailySpent: 1.2 } });
    const onNavigate = await openMenu();
    expect(document.body.textContent).toContain("Coder");
    expect(document.body.textContent).toContain(i18n.t("account.quotaToday", { spent: "$1.20", limit: "$5.00" }));
    expect(ccplMe).not.toHaveBeenCalled();
    expect(accountUsageQuery).not.toHaveBeenCalled();
    await act(async () => buttonByText(i18n.t("account.profile"))!.click());
    expect(onNavigate).toHaveBeenCalledWith(ACCOUNT_SETTINGS_PATH);
  });

  it("退出登录 removes the saved account and re-reads it", async () => {
    ccplAccountStatus.mockResolvedValue(SIGNED_IN);
    await openMenu();
    ccplAccountStatus.mockResolvedValue(SIGNED_OUT);
    await act(async () => buttonByText(i18n.t("account.logout"))!.click());
    expect(ccplLogout).toHaveBeenCalledTimes(1);
    expect(useAccountStore.getState().status?.signedIn).toBe(false);
  });
});

describe("account avatar", () => {
  const PICTURE = "data:image/png;base64,iVBORw0KGgo=";

  afterEach(() => {
    act(() => setAccountAvatarImage(null));
  });

  it("shows one character for a Chinese name on the sidebar badge, two on the profile", async () => {
    await act(async () => root.render(<><AccountAvatar name="马自强" /><AccountAvatar name="马自强" size="lg" /></>));
    const [small, large] = [...container.querySelectorAll("span[aria-hidden]")];
    expect(small.textContent).toBe("马");
    expect(large.textContent).toBe("马自");
  });

  it("uses the picture the user set, everywhere at once, and falls back when it is removed", async () => {
    await act(async () => root.render(<><AccountAvatar name="Coder" /><AccountAvatar name="Coder" size="lg" /></>));
    act(() => setAccountAvatarImage(PICTURE));
    const images = [...container.querySelectorAll("img")];
    expect(images).toHaveLength(2);
    expect(images.every((img) => img.getAttribute("src") === PICTURE)).toBe(true);
    act(() => setAccountAvatarImage(null));
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toContain("CO");
  });

  it("refuses to store anything but a small raster data URL", async () => {
    expect(() => setAccountAvatarImage("https://evil.test/a.png")).toThrow();
    expect(() => setAccountAvatarImage("data:image/svg+xml;base64,PHN2Zz4=")).toThrow();
    // A value planted in storage by hand is ignored, not rendered.
    localStorage.setItem(ACCOUNT_AVATAR_KEY, "javascript:alert(1)");
    act(() => window.dispatchEvent(new StorageEvent("storage", { key: ACCOUNT_AVATAR_KEY })));
    await act(async () => root.render(<AccountAvatar name="Coder" />));
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toBe("CO");
    localStorage.removeItem(ACCOUNT_AVATAR_KEY);
  });

  it("the profile header offers 更换头像, and 恢复默认 only once a picture is set", async () => {
    await act(async () => root.render(<AccountProfileHeader status={SIGNED_IN} me={null} />));
    expect(buttonByText(i18n.t("account.avatarChange"))).toBeDefined();
    expect(buttonByText(i18n.t("account.avatarReset"))).toBeUndefined();
    act(() => setAccountAvatarImage(PICTURE));
    await act(async () => buttonByText(i18n.t("account.avatarReset"))!.click());
    expect(localStorage.getItem(ACCOUNT_AVATAR_KEY)).toBeNull();
    expect(container.querySelector("img")).toBeNull();
  });

  it("explains a picked file that is not a picture", async () => {
    await act(async () => root.render(<AccountProfileHeader status={SIGNED_IN} me={null} />));
    const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    const file = new File(["<svg/>"], "a.svg", { type: "image/svg+xml" });
    Object.defineProperty(input, "files", { value: [file], configurable: true });
    await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
    expect(container.querySelector("[role=alert]")?.textContent).toBe(i18n.t("account.avatarNotImage"));
    expect(localStorage.getItem(ACCOUNT_AVATAR_KEY)).toBeNull();
  });
});

describe("AccountUsagePanel", () => {
  it("shows today's tokens and the CLI → model breakdown", async () => {
    const today = localDay(new Date());
    const base = { project: null, sessions: 1, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
    accountUsageQuery.mockResolvedValue({
      rows: [
        { ...base, bucket: today, engine: "claude", model: "claude-opus-5-5", requests: 3, input: 1500, cost: 0.75 },
        { ...base, bucket: today, engine: "codex", model: "gpt-6.2", requests: 1, input: 500, cost: null },
      ],
      firstDay: today,
      scannedAt: Date.now(),
      scanning: false,
      unknownModels: [],
    });
    await act(async () => root.render(<AccountUsagePanel />));

    const query = accountUsageQuery.mock.calls[0][0];
    expect(query).toMatchObject({ to: today, bucket: "day" });
    const text = container.textContent ?? "";
    expect(text).toContain(i18n.t("account.todayTokens"));
    expect(text).toContain("claude-opus-5-5");
    expect(text).toContain("gpt-6.2");
    expect(text).toContain("$0.75");
    // Heaviest CLI first.
    expect(text.indexOf("claude-opus-5-5")).toBeLessThan(text.indexOf("gpt-6.2"));
    // Insights: top CLI and model by tokens (1500 of 2000 = 75%).
    expect(text).toContain(i18n.t("account.insights"));
    expect(text).toContain("claude-opus-5-5 · 75%");
  });

  it("shows placeholders, not zeros, until the first answer lands", async () => {
    let answer!: (value: unknown) => void;
    accountUsageQuery.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    await act(async () => root.render(<AccountUsagePanel />));
    const stats = () => [...container.querySelectorAll(".grid > div > span:first-child")].map((el) => el.textContent);
    expect(stats()).toEqual(["—", "—", "—", "—", "—", "—"]);
    expect(container.textContent).toContain(i18n.t("account.loading"));
    expect(container.textContent).not.toContain(i18n.t("account.noUsage"));

    const today = localDay(new Date());
    await act(async () =>
      answer({
        rows: [{ bucket: today, engine: "claude", model: "m", project: null, sessions: 1, requests: 1, input: 1200, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: null }],
        firstDay: today,
        scannedAt: Date.now(),
        scanning: false,
        unknownModels: [],
      }),
    );
    expect(stats()[0]).not.toBe("—");
    expect(stats()[1]).toBe("—"); // unknown price stays unknown
  });

  it("keeps placeholders while the first scan fills an empty index", async () => {
    accountUsageQuery.mockResolvedValue({ rows: [], firstDay: null, scannedAt: null, scanning: true, unknownModels: [] });
    await act(async () => root.render(<AccountUsagePanel />));
    const stats = [...container.querySelectorAll(".grid > div > span:first-child")].map((el) => el.textContent);
    expect(stats).toEqual(["—", "—", "—", "—", "—", "—"]);
    expect(container.textContent).toContain(i18n.t("account.scanning"));
  });

  it("shows real zeros once a finished scan found no usage", async () => {
    accountUsageQuery.mockResolvedValue({ rows: [], firstDay: null, scannedAt: Date.now(), scanning: false, unknownModels: [] });
    await act(async () => root.render(<AccountUsagePanel />));
    const stats = [...container.querySelectorAll(".grid > div > span:first-child")].map((el) => el.textContent);
    expect(stats[0]).toBe("0");
    expect(container.textContent).toContain(i18n.t("account.noUsage"));
  });

  it("reports a refused query (signed out) instead of showing numbers", async () => {
    accountUsageQuery.mockRejectedValue(JSON.stringify({ status: 401, message: "" }));
    await act(async () => root.render(<AccountUsagePanel />));
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
  });
});

describe("QuotaBar", () => {
  it("shows the share used, the amounts and the reset countdown", async () => {
    await act(async () => root.render(<QuotaBar spent={4.5} limit={5} />));
    const bar = container.querySelector('[role="progressbar"]')!;
    expect(bar.getAttribute("aria-valuenow")).toBe("90");
    expect(container.textContent).toContain(i18n.t("account.quotaUsed", { percent: 90, spent: "$4.50", limit: "$5.00" }));
    expect(bar.firstElementChild!.className).toContain("bg-text-warning-primary");
  });

  it("says the quota is used up and caps the bar at 100%", async () => {
    await act(async () => root.render(<QuotaBar spent={7} limit={5} />));
    const bar = container.querySelector('[role="progressbar"]')!;
    expect(bar.getAttribute("aria-valuenow")).toBe("100");
    expect((bar.firstElementChild as HTMLElement).style.width).toBe("100%");
    expect(container.textContent).toContain(i18n.t("account.quotaExceeded", { spent: "$7.00", limit: "$5.00" }));
  });
});
