import { beforeEach, describe, expect, it, vi } from "vitest";
import { ipc, type EngineInfo } from "@/lib/ipc";

/**
 * 让 Agent 使用浏览器 — send path. A conversation with the toggle on must
 * hand its page id to sendMessage (that is what mounts the browser tools
 * backend-side and binds the run token to that page); an engine that cannot
 * mount them must be refused up front, never sent as a turn without the
 * browser the user turned on.
 */

vi.mock("@/lib/platform", async (original) => ({
  ...(await original<typeof import("@/lib/platform")>()),
  isWeb: false,
}));
vi.mock("@/lib/ipc", () => ({
  ipc: {
    sendMessage: vi.fn(async () => ({ runId: "run-1", sessionId: null })),
    interruptSession: vi.fn(async () => true),
    computerUseSetActive: vi.fn(async () => {}),
    browserAgentSetUserControl: vi.fn(async () => {}),
    browserAgentRevoke: vi.fn(async () => {}),
    rememberSessionModel: vi.fn(async () => {}),
    rememberSessionEffort: vi.fn(async () => {}),
    listSessions: vi.fn(async () => []),
    loadSessionPage: vi.fn(async () => ({ messages: [], nextBefore: null, subagentHistory: [] })),
    getAppSettings: vi.fn(async () => ({})),
    updateAppSettings: vi.fn(async () => {}),
    rescanSessions: vi.fn(async () => {}),
    refreshSessionUsage: vi.fn(async () => null),
  },
}));
vi.mock("@/lib/events", () => ({
  listenEngineEvents: vi.fn(async () => () => {}),
  listenSessionsChanged: vi.fn(async () => () => {}),
  listenComputerUseEscape: vi.fn(async () => () => {}),
}));

const WS = "/tmp/ws";
const { useChatStore } = await import("./store");
const { sessionKey } = await import("./store/persistence");
const { getAgentBrowser, resetAgentBrowserForTests, setAgentBrowserEnabled } = await import(
  "@/features/browser/agent-browser"
);

const KEY = sessionKey("claude", "s-1", WS);

function engine(id: string, supportsBrowserUse: boolean): EngineInfo {
  return {
    id,
    available: true,
    enabled: true,
    supportsImages: true,
    supportsBrowserUse,
    permissions: ["auto"],
  };
}

describe("agent browser sends", () => {
  beforeEach(() => {
    localStorage.clear();
    resetAgentBrowserForTests();
    vi.mocked(ipc.sendMessage).mockClear();
    useChatStore.setState({
      engines: [engine("claude", true)],
      active: { engine: "claude", sessionId: "s-1", workspacePath: WS },
      openTabs: [{ engine: "claude", sessionId: "s-1", workspacePath: WS }],
      activeEngine: "claude",
      models: {},
      efforts: {},
      bySession: {},
      streamingByKey: {},
      unseen: {},
      drafts: {},
    });
  });

  it("sends without a browser tab while the toggle is off", async () => {
    await useChatStore.getState().send("你好", []);
    expect(vi.mocked(ipc.sendMessage)).toHaveBeenCalledWith(expect.objectContaining({ browserTab: null }));
  });

  it("carries the conversation's page id once the toggle is on", async () => {
    setAgentBrowserEnabled(KEY, true);
    const tabId = getAgentBrowser(KEY).tabId;
    expect(tabId).toMatch(/^ab[A-Za-z0-9]+$/);
    await useChatStore.getState().send("检查这几个页面的收录状态", []);
    expect(vi.mocked(ipc.sendMessage)).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: "检查这几个页面的收录状态", browserTab: tabId }),
    );
  });

  it("brings the browser panel into view for the conversation in view", async () => {
    setAgentBrowserEnabled(KEY, true);
    const opened = vi.fn();
    window.addEventListener("ccgui-next:open-panel-tab", opened);
    try {
      await useChatStore.getState().send("打开 Search Console", []);
      expect(opened).toHaveBeenCalledTimes(1);
      const detail = (opened.mock.calls[0][0] as CustomEvent).detail;
      expect(detail).toEqual({ id: "agent-browser", minWidth: 560 });
    } finally {
      window.removeEventListener("ccgui-next:open-panel-tab", opened);
    }
  });

  it("refuses an engine that cannot mount the browser tools instead of sending without them", async () => {
    useChatStore.setState({
      engines: [engine("omp", false)],
      active: { engine: "omp", sessionId: "s-1", workspacePath: WS },
      openTabs: [{ engine: "omp", sessionId: "s-1", workspacePath: WS }],
      activeEngine: "omp",
    });
    const ompKey = sessionKey("omp", "s-1", WS);
    setAgentBrowserEnabled(ompKey, true);
    await useChatStore.getState().send("打开网页", []);
    expect(vi.mocked(ipc.sendMessage)).not.toHaveBeenCalled();
    expect(useChatStore.getState().bySession[ompKey]?.error).toBeTruthy();
  });

  it("stops handing the page over once the toggle is turned off", async () => {
    setAgentBrowserEnabled(KEY, true);
    setAgentBrowserEnabled(KEY, false);
    await useChatStore.getState().send("继续", []);
    expect(vi.mocked(ipc.sendMessage)).toHaveBeenCalledWith(expect.objectContaining({ browserTab: null }));
  });
});
