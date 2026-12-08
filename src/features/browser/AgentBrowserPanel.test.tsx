import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/lib/i18n";

/**
 * The side-panel「浏览器」tab: off explains what turning it on means; on shows
 * the page with a status bar, and 接管控制 must reach the backend before the
 * panel claims the user has control. Routine pages get their own source chip.
 */

const mocks = vi.hoisted(() => ({
  setUserControl: vi.fn(async () => {}),
  resolveGate: vi.fn(async () => {}),
  stopServer: vi.fn(async () => true),
  serverLog: vi.fn(async () => "VITE ready"),
  revoke: vi.fn(async () => {}),
  close: vi.fn(async () => {}),
  chat: {
    active: { engine: "claude", sessionId: "s-1", workspacePath: "/ws" } as unknown,
    drafts: {} as Record<string, string>,
    setDraft: vi.fn(),
    engines: [
      { id: "claude", available: true, enabled: true, supportsImages: true, supportsBrowserUse: true, permissions: [] },
      { id: "omp", available: true, enabled: true, supportsImages: true, supportsBrowserUse: false, permissions: [] },
    ],
  },
}));

vi.mock("@/lib/platform", async (original) => ({
  ...(await original<typeof import("@/lib/platform")>()),
  isWeb: false,
}));
vi.mock("@/lib/ipc", () => ({
  ipc: {
    browserAgentSetUserControl: mocks.setUserControl,
    browserAgentRevoke: mocks.revoke,
    browserAgentResolveGate: mocks.resolveGate,
    browserAgentStopServer: mocks.stopServer,
    browserAgentServerLog: mocks.serverLog,
  },
}));
vi.mock("./webview", () => ({ closeBrowserWebview: mocks.close }));
vi.mock("./BrowserPane", () => ({
  BrowserPane: ({ tab, active }: { tab: { id: string; url: string }; active: boolean }) => (
    <div data-testid="browser-pane" data-id={tab.id} data-url={tab.url} data-active={String(active)} />
  ),
}));
vi.mock("@/features/chat/store", () => ({
  useChatStore: Object.assign((selector: (state: typeof mocks.chat) => unknown) => selector(mocks.chat), {
    getState: () => mocks.chat,
  }),
}));
vi.mock("@/features/chat/center-surfaces", () => ({ dismissCenterSurfaces: vi.fn() }));
vi.mock("@/features/chat/focus-composer", () => ({ focusComposerWhenVisible: vi.fn() }));
vi.mock("@/features/chat/split/composer-bridge", () => ({ composerBridgeRef: { current: null } }));

const { AgentBrowserPanel } = await import("./AgentBrowserPanel");
const {
  agentBrowserTabFor,
  beginRoutineBrowser,
  endRoutineBrowser,
  resetAgentBrowserForTests,
  setAgentBrowserEnabled,
  useAgentBrowserRuntime,
} = await import("./agent-browser");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

function render(visible = true) {
  act(() => root.render(<AgentBrowserPanel visible={visible} />));
}

function buttonByText(text: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes(text));
  if (!button) throw new Error(`no button "${text}" in: ${container.textContent}`);
  return button as HTMLButtonElement;
}

beforeEach(() => {
  localStorage.clear();
  resetAgentBrowserForTests();
  mocks.setUserControl.mockReset().mockResolvedValue(undefined);
  mocks.resolveGate.mockReset().mockResolvedValue(undefined);
  mocks.chat.active = { engine: "claude", sessionId: "s-1", workspacePath: "/ws" };
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("AgentBrowserPanel", () => {
  it("explains the feature and shows no page while off", () => {
    render();
    expect(container.textContent).toContain(i18n.t("browser.agentToggle"));
    expect(container.textContent).toContain(i18n.t("browser.agentRiskNote"));
    expect(container.querySelector("[data-testid=browser-pane]")).toBeNull();
  });

  it("turning the switch on gives this conversation a page and a status bar", () => {
    render();
    const toggle = container.querySelector("input[role=switch], [role=switch] input, input[type=checkbox]");
    expect(toggle).not.toBeNull();
    act(() => (toggle as HTMLInputElement).click());
    const tabId = agentBrowserTabFor("claude/s-1");
    expect(tabId).not.toBeNull();
    const pane = container.querySelector("[data-testid=browser-pane]")!;
    expect(pane.getAttribute("data-id")).toBe(tabId);
    expect(pane.getAttribute("data-active")).toBe("true");
    expect(container.textContent).toContain(i18n.t("browser.agentReady"));
  });

  it("hides the page whenever the tab is not in view", () => {
    setAgentBrowserEnabled("claude/s-1", true);
    render(false);
    expect(container.querySelector("[data-testid=browser-pane]")!.getAttribute("data-active")).toBe("false");
  });

  it("takes control through the backend, then hands it back", async () => {
    setAgentBrowserEnabled("claude/s-1", true);
    const tabId = agentBrowserTabFor("claude/s-1");
    render();
    await act(async () => buttonByText(i18n.t("browser.agentTakeOver")).click());
    expect(mocks.setUserControl).toHaveBeenCalledWith(tabId, true);
    expect(container.textContent).toContain(i18n.t("browser.agentUserControl"));

    await act(async () => buttonByText(i18n.t("browser.agentHandBack")).click());
    expect(mocks.setUserControl).toHaveBeenLastCalledWith(tabId, false);
    expect(container.textContent).toContain(i18n.t("browser.agentReady"));
  });

  it("keeps showing the agent in charge when the backend refused the takeover", async () => {
    setAgentBrowserEnabled("claude/s-1", true);
    mocks.setUserControl.mockRejectedValueOnce(new Error("ipc down"));
    render();
    await act(async () => buttonByText(i18n.t("browser.agentTakeOver")).click());
    expect(container.textContent).not.toContain(i18n.t("browser.agentUserControl"));
    expect(container.querySelector("[role=alert]")?.textContent).toContain("ipc down");
  });

  it("warns on an engine that cannot use the browser", () => {
    mocks.chat.active = { engine: "omp", sessionId: "s-1", workspacePath: "/ws" };
    setAgentBrowserEnabled("omp/s-1", true);
    render();
    expect(container.textContent).toContain(i18n.t("browser.agentUnsupportedEngine"));
  });

  it("lists a routine page next to the conversation and lets the user close it once finished", () => {
    const tabId = beginRoutineBrowser("routine-1", "SEO 专家 · 每日检查")!;
    render();
    const routineChip = buttonByText(i18n.t("browser.agentSourceRoutine", { name: "SEO 专家 · 每日检查" }));
    expect(routineChip.getAttribute("aria-selected")).toBe("true");
    expect(container.querySelector("[data-testid=browser-pane]")!.getAttribute("data-id")).toBe(tabId);

    act(() => endRoutineBrowser(tabId));
    expect(container.textContent).toContain(i18n.t("browser.agentRoutineFinished"));
    act(() => buttonByText(i18n.t("browser.agentRoutineClose")).click());
    expect(mocks.close).toHaveBeenCalledWith(tabId);
    // Back to the conversation, whose browser is still off.
    expect(container.textContent).toContain(i18n.t("browser.agentRiskNote"));
  });

  it("asks the user to fill a password in the page and settles the request through the backend", async () => {
    setAgentBrowserEnabled("claude/s-1", true);
    const tabId = agentBrowserTabFor("claude/s-1")!;
    render();
    act(() =>
      useAgentBrowserRuntime.getState().openGate(tabId, {
        gateId: "g1",
        kind: "fill_in",
        field: "password",
        label: "登录密码",
        url: "http://localhost:3000/login",
      }),
    );
    const card = container.querySelector("section[role=alert]")!;
    expect(card.textContent).toContain(i18n.t("browser.gateFillTitle"));
    expect(card.textContent).toContain(i18n.t("browser.gateFieldPassword"));
    expect(card.textContent).toContain("登录密码");
    await act(async () => buttonByText(i18n.t("browser.gateFillDone")).click());
    expect(mocks.resolveGate).toHaveBeenCalledWith(tabId, "g1", "done");
    expect(container.querySelector("section[role=alert]")).toBeNull();
  });

  it("names the remote host of a form submit and keeps the card when the answer failed", async () => {
    setAgentBrowserEnabled("claude/s-1", true);
    const tabId = agentBrowserTabFor("claude/s-1")!;
    mocks.resolveGate.mockRejectedValueOnce(new Error("request gone"));
    render();
    act(() =>
      useAgentBrowserRuntime.getState().openGate(tabId, {
        gateId: "g2",
        kind: "remote_submit",
        field: null,
        label: "Save",
        url: "https://staging.example.com/settings",
      }),
    );
    expect(container.textContent).toContain(i18n.t("browser.gateKindRemoteSubmit", { host: "staging.example.com" }));
    await act(async () => buttonByText(i18n.t("browser.gateApprove")).click());
    expect(mocks.resolveGate).toHaveBeenCalledWith(tabId, "g2", "approve");
    const card = container.querySelector("section[role=alert]")!;
    expect(card.textContent).toContain("request gone");
    // The backend withdrew it (cleared event): the card goes away.
    act(() => useAgentBrowserRuntime.getState().clearGate(tabId, "g2"));
    expect(container.querySelector("section[role=alert]")).toBeNull();
  });

  it("shows the exact command of a test server request, then the running server with log and stop", async () => {
    setAgentBrowserEnabled("claude/s-1", true);
    const tabId = agentBrowserTabFor("claude/s-1")!;
    render();
    act(() =>
      useAgentBrowserRuntime.getState().openGate(tabId, {
        gateId: "g3",
        kind: "start_server",
        field: null,
        label: "pnpm dev --port 5173",
        url: "/ws/app",
      }),
    );
    const card = container.querySelector("section[role=alert]")!;
    expect(card.querySelector("code")?.textContent).toBe("pnpm dev --port 5173");
    expect(card.textContent).toContain(i18n.t("browser.gateKindStartServer", { folder: "/ws/app" }));
    await act(async () => buttonByText(i18n.t("browser.gateRunServer")).click());
    expect(mocks.resolveGate).toHaveBeenCalledWith(tabId, "g3", "approve");

    act(() =>
      useAgentBrowserRuntime.getState().setServer(tabId, { command: "pnpm dev", status: "running", url: "http://localhost:5173/", exitCode: null }),
    );
    expect(container.textContent).toContain(i18n.t("browser.serverRunning"));
    expect(container.textContent).toContain("http://localhost:5173/");
    await act(async () => buttonByText(i18n.t("browser.serverShowLog")).click());
    expect(container.querySelector("pre")?.textContent).toBe("VITE ready");
    await act(async () => buttonByText(i18n.t("browser.serverStop")).click());
    expect(mocks.stopServer).toHaveBeenCalledWith(tabId);
    expect(container.textContent).not.toContain(i18n.t("browser.serverRunning"));
  });

  it("「让 Agent 测试」 turns the browser on and appends the test workflow to the draft", () => {
    mocks.chat.drafts = { "claude/s-1": "改了登录页" };
    mocks.chat.setDraft = vi.fn();
    render();
    expect(agentBrowserTabFor("claude/s-1")).toBeNull();
    act(() => buttonByText(i18n.t("browser.testRequest")).click());
    expect(agentBrowserTabFor("claude/s-1")).not.toBeNull();
    expect(mocks.chat.setDraft).toHaveBeenCalledWith("claude/s-1", `改了登录页\n\n${i18n.t("browser.testRequestPrompt")}`);
  });

  it("offers no test entry on an engine that cannot use the browser", () => {
    mocks.chat.active = { engine: "omp", sessionId: "s-2", workspacePath: "/ws" };
    render();
    expect(container.textContent).not.toContain(i18n.t("browser.testRequest"));
  });
});
