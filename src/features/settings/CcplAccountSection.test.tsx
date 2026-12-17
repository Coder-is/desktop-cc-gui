import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ccplAccountStatus = vi.fn();
const ccplTokenLogin = vi.fn();
const ccplMe = vi.fn();
const ccplSetPool = vi.fn();
const accountUsageQuery = vi.fn();
vi.mock("@/lib/ipc", () => ({
  ipc: {
    ccplAccountStatus: () => ccplAccountStatus(),
    ccplTokenLogin: (form: unknown) => ccplTokenLogin(form),
    ccplMe: (range: unknown) => ccplMe(range),
    ccplSetPool: (groupId: unknown) => ccplSetPool(groupId),
    accountUsageQuery: (query: unknown) => accountUsageQuery(query),
    accountUsageEvents: () => Promise.resolve({ rows: [], total: 0, offset: 0, limit: 50, scannedAt: null, scanning: false }),
    getCliConfig: () => Promise.resolve({}),
  },
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

// jsdom has no ResizeObserver; PillTabList measures its selection thumb with it.
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
vi.stubGlobal("ResizeObserver", ResizeObserverStub);
const applyCcplChannels = vi.fn(
  async (..._args: unknown[]): Promise<{ written: string[]; removed: string[]; geminiViaAgy?: boolean }> => ({
    written: ["claude"],
    removed: [],
  }),
);
vi.mock("./ccplChannels", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./ccplChannels")>()),
  applyCcplChannels: (...args: unknown[]) => applyCcplChannels(...args),
}));

import i18n from "@/lib/i18n";
import { CcplAccountSection } from "./CcplAccountSection";

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const SIGNED_OUT = { signedIn: false, baseUrl: "", username: "", tokenHint: "", provider: "" };

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  ccplAccountStatus.mockReset().mockResolvedValue(SIGNED_OUT);
  ccplTokenLogin.mockReset();
  ccplMe.mockReset().mockResolvedValue(null);
  ccplSetPool.mockReset().mockResolvedValue({});
  accountUsageQuery.mockReset().mockResolvedValue({ rows: [], firstDay: null, scannedAt: Date.now(), scanning: false, unknownModels: [] });
  applyCcplChannels.mockClear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function button(text: string): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === text);
  if (!found) throw new Error(`button not rendered: ${text}`);
  return found;
}

function input(label: string): HTMLInputElement {
  const found = container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
  if (!found) throw new Error(`input not rendered: ${label}`);
  return found;
}

/** Drive a controlled React input the way typing does. */
function type(element: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  setter.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
}

/** Signed out: the page shows only the token form, with no server prefilled. */
async function openTokenMode(server = "https://cc.example.com") {
  await act(async () => root.render(<CcplAccountSection />));
  if (server) await act(async () => type(input(i18n.t("ccplAccount.server")), server));
}

describe("CcplAccountSection token sign-in", () => {
  it("verifies the pasted token, then writes it into the ccpl channels", async () => {
    ccplTokenLogin.mockResolvedValue({
      baseUrl: "https://cc.example.com",
      username: "alice",
      token: "sk-ccpl-abc123",
      quotaPending: false,
      provider: "anthropic",
    });
    await openTokenMode();
    await act(async () => type(input(i18n.t("ccplAccount.token")), "  sk-ccpl-abc123  "));
    ccplAccountStatus.mockResolvedValue({ signedIn: true, baseUrl: "https://cc.example.com", username: "alice", tokenHint: "sk-ccpl-…c123" });
    await act(async () => button(i18n.t("ccplAccount.tokenSubmit")).click());

    expect(ccplTokenLogin).toHaveBeenCalledExactlyOnceWith({ baseUrl: "https://cc.example.com", token: "sk-ccpl-abc123" });
    expect(applyCcplChannels).toHaveBeenCalledExactlyOnceWith(
      "https://cc.example.com",
      "sk-ccpl-abc123",
      "alice",
      true,
      "anthropic",
    );
    expect(container.textContent).toContain(i18n.t("ccplAccount.signedInOk", { engines: "Claude" }));
  });

  it("points a Gemini token at the Antigravity engine and reports removed stale channels", async () => {
    applyCcplChannels.mockResolvedValueOnce({ written: ["agy"], removed: ["claude", "codex"], geminiViaAgy: true });
    ccplTokenLogin.mockResolvedValue({
      baseUrl: "https://cc.example.com",
      username: "alice",
      token: "sk-ccpl-gem",
      quotaPending: true,
      provider: "antigravity",
    });
    await openTokenMode();
    await act(async () => type(input(i18n.t("ccplAccount.token")), "sk-ccpl-gem"));
    await act(async () => button(i18n.t("ccplAccount.tokenSubmit")).click());

    expect(container.textContent).toContain(i18n.t("ccplAccount.signedInOk", { engines: "Antigravity" }));
    expect(container.textContent).toContain(i18n.t("ccplAccount.geminiViaAgy"));
    expect(container.textContent).toContain(i18n.t("ccplAccount.removedStale", { engines: "Claude / Codex" }));
    expect(container.textContent).toContain(i18n.t("ccplAccount.quotaPendingNote"));
  });

  it("flags a token whose group changed since the channels were written", async () => {
    ccplAccountStatus.mockResolvedValue({
      signedIn: true,
      baseUrl: "https://cc.example.com",
      username: "alice",
      tokenHint: "sk-ccpl-…c123",
      provider: "anthropic",
    });
    ccplMe.mockResolvedValue({ hint: "sk-ccpl-…c123", quotaPending: false, dailyLimit: 0, dailySpent: 0, models: [], restricted: false, range: "24h", provider: "codex" });
    await act(async () => root.render(<CcplAccountSection />));
    await act(async () => {});

    expect(container.textContent).toContain(i18n.t("ccplAccount.groupChanged", { group: "Codex" }));
  });

  it("switches the pool and reloads the status", async () => {
    ccplAccountStatus.mockResolvedValue({ signedIn: true, baseUrl: "https://cc.example.com", username: "alice", tokenHint: "sk-ccpl-…c123", provider: "anthropic" });
    const me = { hint: "sk-ccpl-…c123", quotaPending: false, dailyLimit: 0, dailySpent: 0, models: [], restricted: false, range: "24h", provider: "anthropic", group: "cc", groups: ["cc", "zzg", "vip"], ownGroup: "vip" };
    ccplMe.mockResolvedValue(me);
    await act(async () => root.render(<CcplAccountSection />));
    await act(async () => {});
    expect(button("cc").disabled).toBe(true);
    const own = button(i18n.t("ccplAccount.poolOwn", { pool: "vip" }));
    ccplMe.mockResolvedValue({ ...me, group: "vip" });
    await act(async () => own.click());
    expect(ccplSetPool).toHaveBeenCalledExactlyOnceWith("vip");
    expect(container.textContent).toContain(i18n.t("ccplAccount.poolSwitched", { pool: "vip" }));
    expect(button(i18n.t("ccplAccount.poolOwn", { pool: "vip" })).getAttribute("aria-pressed")).toBe("true");
  });

  it("asks for a token instead of calling the server when the field is empty", async () => {
    await openTokenMode();
    await act(async () => button(i18n.t("ccplAccount.tokenSubmit")).click());
    expect(ccplTokenLogin).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(i18n.t("ccplAccount.fillToken"));
  });

  it("explains a rejected token and writes no channel", async () => {
    ccplTokenLogin.mockRejectedValue(JSON.stringify({ status: 401, message: "invalid api key" }));
    await openTokenMode();
    await act(async () => type(input(i18n.t("ccplAccount.token")), "sk-ccpl-revoked"));
    await act(async () => button(i18n.t("ccplAccount.tokenSubmit")).click());

    expect(applyCcplChannels).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      i18n.t("ccplAccount.tokenRejected", { detail: "invalid api key" }),
    );
  });
});

describe("CcplAccountSection signed-out form", () => {
  it("offers only token sign-in, without a default server or explanatory text", async () => {
    await act(async () => root.render(<CcplAccountSection />));
    expect(input(i18n.t("ccplAccount.server")).value).toBe("");
    // Server + token only: no username / password / captcha fields, no login / register tabs.
    expect([...container.querySelectorAll("input[aria-label]")].map((el) => el.getAttribute("aria-label"))).toEqual([
      i18n.t("ccplAccount.server"),
      i18n.t("ccplAccount.token"),
      i18n.t("ccplAccount.activate"),
    ]);
    expect([...container.querySelectorAll("button")].map((el) => el.textContent?.trim()).filter(Boolean)).toEqual([
      i18n.t("ccplAccount.tokenSubmit"),
    ]);
    // No section intro or per-row descriptions: only the heading and the row labels.
    expect([...container.querySelectorAll("p")].map((el) => el.textContent?.trim())).toEqual([
      i18n.t("ccplAccount.title"),
      i18n.t("ccplAccount.server"),
      i18n.t("ccplAccount.token"),
      i18n.t("ccplAccount.activate"),
    ]);
  });

  it("asks for the server address instead of calling the server when it is empty", async () => {
    await openTokenMode("");
    await act(async () => type(input(i18n.t("ccplAccount.token")), "sk-ccpl-abc"));
    await act(async () => button(i18n.t("ccplAccount.tokenSubmit")).click());
    expect(ccplTokenLogin).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(i18n.t("ccplAccount.fillServer"));
  });
});

describe("CcplAccountSection signed in on a server without /v1/me", () => {
  it("keeps the failure inside the server card and still shows local usage", async () => {
    ccplAccountStatus.mockResolvedValue({ signedIn: true, baseUrl: "https://cc.example.com", username: "alice", tokenHint: "sk-…abcd", provider: "" });
    ccplMe.mockRejectedValue(JSON.stringify({ status: 404, message: "not_ccpl_api" }));
    await act(async () => root.render(<CcplAccountSection />));

    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelector('[role="status"]')?.textContent).toBe(i18n.t("account.serverNoQuota"));
    // Local usage panel rendered and queried; quota range buttons hidden without data.
    // One daily (whole history) and one hourly (busiest hour) query per page open.
    expect(accountUsageQuery.mock.calls.map(([q]) => (q as { bucket: string }).bucket)).toEqual(["day", "hour"]);
    expect(container.textContent).toContain(i18n.t("usageStats.totalCost"));
    expect(container.textContent).not.toContain(i18n.t("ccplAccount.range24h"));
  });

  it("clears the server note once a refresh succeeds", async () => {
    ccplAccountStatus.mockResolvedValue({ signedIn: true, baseUrl: "https://cc.example.com", username: "alice", tokenHint: "sk-…abcd", provider: "" });
    ccplMe.mockRejectedValueOnce(JSON.stringify({ status: 0, message: "", network: "timed out" }));
    await act(async () => root.render(<CcplAccountSection />));
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      i18n.t("ccplAccount.networkError", { detail: "timed out" }),
    );

    ccplMe.mockResolvedValue({ hint: "sk-…", quotaPending: false, dailyLimit: 5, dailySpent: 1, models: [], restricted: false, range: "24h", usage: { total: null, models: [], days: [] } });
    await act(async () => button(i18n.t("ccplAccount.refresh")).click());
    expect(container.querySelector('[role="status"]')).toBeNull();
    expect(container.textContent).toContain(i18n.t("ccplAccount.range24h"));
  });
});
