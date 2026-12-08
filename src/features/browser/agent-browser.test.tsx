import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EngineInfo } from "@/lib/ipc";

vi.mock("@/lib/platform", async (original) => ({
  ...(await original<typeof import("@/lib/platform")>()),
  isWeb: false,
}));
const mocks = vi.hoisted(() => ({
  setUserControl: vi.fn(async () => {}),
  revoke: vi.fn(async () => {}),
  close: vi.fn(async () => {}),
  listeners: new Map<string, (event: { payload: unknown }) => void>(),
}));
vi.mock("@/lib/transport", () => ({
  listen: vi.fn(async (name: string, handler: (event: { payload: unknown }) => void) => {
    mocks.listeners.set(name, handler);
    return () => mocks.listeners.delete(name);
  }),
}));
vi.mock("@/lib/ipc", () => ({
  ipc: {
    browserAgentSetUserControl: mocks.setUserControl,
    browserAgentRevoke: mocks.revoke,
  },
}));
vi.mock("./webview", () => ({ closeBrowserWebview: mocks.close }));

const {
  AGENT_BROWSER_STORAGE_KEY,
  agentBrowserRefusalKey,
  agentBrowserTabFor,
  beginRoutineBrowser,
  endRoutineBrowser,
  getAgentBrowser,
  getRoutineBrowser,
  migrateAgentBrowser,
  resetAgentBrowserForTests,
  setAgentBrowserEnabled,
  setAgentBrowserUrl,
  setRoutineBrowserEnabled,
  useAgentBrowserActivity,
  useAgentBrowserRuntime,
} = await import("./agent-browser");

function engine(id: string, supportsBrowserUse: boolean): EngineInfo {
  return { id, available: true, enabled: true, supportsImages: true, supportsBrowserUse, permissions: [] };
}

beforeEach(() => {
  localStorage.clear();
  resetAgentBrowserForTests();
  mocks.setUserControl.mockReset().mockResolvedValue(undefined);
  mocks.revoke.mockClear();
  mocks.close.mockClear();
});

describe("conversation browser settings", () => {
  it("assigns a backend-safe tab id on first enable and keeps it across off/on", () => {
    expect(agentBrowserTabFor("claude/s-1")).toBeNull();
    setAgentBrowserEnabled("claude/s-1", true);
    const tabId = getAgentBrowser("claude/s-1").tabId!;
    expect(tabId).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(agentBrowserTabFor("claude/s-1")).toBe(tabId);

    setAgentBrowserEnabled("claude/s-1", false);
    expect(agentBrowserTabFor("claude/s-1")).toBeNull();
    // Off closes the native page (which also revokes its run token).
    expect(mocks.close).toHaveBeenCalledWith(tabId);

    setAgentBrowserEnabled("claude/s-1", true);
    expect(getAgentBrowser("claude/s-1").tabId).toBe(tabId);
  });

  it("gives every conversation its own page", () => {
    setAgentBrowserEnabled("claude/s-1", true);
    setAgentBrowserEnabled("claude/s-2", true);
    expect(agentBrowserTabFor("claude/s-1")).not.toBe(agentBrowserTabFor("claude/s-2"));
  });

  it("follows the conversation when a pending tab adopts its native session id", () => {
    setAgentBrowserEnabled("new:claude:/ws", true);
    const tabId = agentBrowserTabFor("new:claude:/ws");
    migrateAgentBrowser("new:claude:/ws", "claude/s-9");
    expect(agentBrowserTabFor("claude/s-9")).toBe(tabId);
    expect(agentBrowserTabFor("new:claude:/ws")).toBeNull();
  });

  it("remembers only web URLs, looked up by tab id", () => {
    setAgentBrowserEnabled("claude/s-1", true);
    const tabId = agentBrowserTabFor("claude/s-1")!;
    setAgentBrowserUrl(tabId, "https://search.google.com/search-console");
    expect(getAgentBrowser("claude/s-1").url).toBe("https://search.google.com/search-console");
    setAgentBrowserUrl(tabId, "file:///etc/passwd");
    expect(getAgentBrowser("claude/s-1").url).toBe("https://search.google.com/search-console");
  });

  it("drops tampered storage instead of trusting it", () => {
    localStorage.setItem(
      AGENT_BROWSER_STORAGE_KEY,
      JSON.stringify({
        "claude/a": { enabled: true, tabId: "../main", url: "https://x.test/" },
        "claude/b": { enabled: true, tabId: "abOK", url: "javascript:alert(1)" },
      }),
    );
    resetAgentBrowserForTests();
    expect(agentBrowserTabFor("claude/a")).toBeNull();
    expect(agentBrowserTabFor("claude/b")).toBe("abOK");
    expect(getAgentBrowser("claude/b").url).toBe("https://www.google.com/");
  });
});

describe("refusals", () => {
  it("refuses engines that cannot mount the browser tools", () => {
    expect(agentBrowserRefusalKey([engine("claude", true)], "claude")).toBeNull();
    expect(agentBrowserRefusalKey([engine("omp", false)], "omp")).toBe("browser.agentUnsupportedEngine");
    expect(agentBrowserRefusalKey([], "claude")).toBe("browser.agentUnsupportedEngine");
  });
});

describe("takeover", () => {
  it("records control only after the backend accepted it", async () => {
    await useAgentBrowserRuntime.getState().setUserControl("abX", true);
    expect(mocks.setUserControl).toHaveBeenCalledWith("abX", true);
    expect(useAgentBrowserRuntime.getState().userControl.abX).toBe(true);

    mocks.setUserControl.mockRejectedValueOnce(new Error("boom"));
    await expect(useAgentBrowserRuntime.getState().setUserControl("abX", false)).rejects.toThrow("boom");
    // Still shown as user-controlled: the backend still refuses the agent.
    expect(useAgentBrowserRuntime.getState().userControl.abX).toBe(true);
  });
});

describe("routine pages", () => {
  it("lists a confirmed run's page, shows it, and revokes its token when the run ends", () => {
    const tabId = beginRoutineBrowser("routine-1", "SEO 专家 · 每日收录检查")!;
    expect(tabId).toMatch(/^ar/);
    expect(getRoutineBrowser("routine-1").enabled).toBe(true);
    const runtime = useAgentBrowserRuntime.getState();
    expect(runtime.routineRuns[tabId]).toMatchObject({ routineId: "routine-1", finished: false });
    expect(runtime.source).toEqual({ kind: "routine", tabId });

    endRoutineBrowser(tabId);
    expect(mocks.revoke).toHaveBeenCalledWith(tabId);
    // The page stays for the user to look at, marked finished.
    expect(useAgentBrowserRuntime.getState().routineRuns[tabId]?.finished).toBe(true);
    expect(mocks.close).not.toHaveBeenCalled();

    endRoutineBrowser(tabId, { close: true });
    expect(mocks.close).toHaveBeenCalledWith(tabId);
    expect(useAgentBrowserRuntime.getState().routineRuns[tabId]).toBeUndefined();
    expect(useAgentBrowserRuntime.getState().source).toEqual({ kind: "conversation" });
  });

  it("closes a leftover routine page when the routine's browser switch is turned off", () => {
    const tabId = beginRoutineBrowser("routine-2", "Bot · 任务")!;
    setRoutineBrowserEnabled("routine-2", false);
    expect(mocks.close).toHaveBeenCalledWith(tabId);
    expect(useAgentBrowserRuntime.getState().routineRuns[tabId]).toBeUndefined();
  });
});

describe("agent browser events", () => {
  it("tracks activity and requests from the backend, and brings the panel into view for both", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    resetAgentBrowserForTests();
    const onActivity = vi.fn();
    function Probe() {
      useAgentBrowserActivity(onActivity);
      return null;
    }
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(<Probe />));
    const emit = (name: string, payload: unknown) => act(() => mocks.listeners.get(name)!({ payload }));

    emit("browser-agent-activity", { id: "ab1", action: "click" });
    expect(useAgentBrowserRuntime.getState().activity.ab1?.action).toBe("click");
    emit("browser-agent-gate", { id: "ab1", gateId: "g1", kind: "fill_in", field: "password", label: "PW", url: "u" });
    expect(useAgentBrowserRuntime.getState().gates.ab1).toMatchObject({ gateId: "g1", kind: "fill_in", field: "password" });
    expect(onActivity).toHaveBeenCalledTimes(2);
    // A stale clear (another request id) leaves the open one alone.
    emit("browser-agent-gate", { id: "ab1", gateId: "old", cleared: true });
    expect(useAgentBrowserRuntime.getState().gates.ab1?.gateId).toBe("g1");
    emit("browser-agent-gate", { id: "ab1", gateId: "g1", cleared: true });
    expect(useAgentBrowserRuntime.getState().gates.ab1).toBeUndefined();

    act(() => root.unmount());
    expect(mocks.listeners.size).toBe(0);
  });
});
