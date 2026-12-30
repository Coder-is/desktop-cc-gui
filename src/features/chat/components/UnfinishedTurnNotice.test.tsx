import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/lib/i18n";
import { ipc } from "@/lib/ipc";
import { useChatStore, type ActiveSession } from "../store";
import { EMPTY_SESSION, runRouting } from "../store/stream";
import { useCodexGoals } from "../codex-goal";
import { useUnfinishedTurns } from "../unfinished-turns";
import { UnfinishedTurnNotice } from "./UnfinishedTurnNotice";

vi.mock("@/lib/ipc", async (original) => ({
  ...(await original<typeof import("@/lib/ipc")>()),
  ipc: {
    sendMessage: vi.fn(async () => ({ runId: "run-1", sessionId: "s-a" })),
    dismissUnfinishedTurn: vi.fn(async () => {}),
    rememberSessionModel: vi.fn(async () => {}),
    rescanSessions: vi.fn(async () => {}),
    getAppSettings: vi.fn(async () => ({})),
    loadSessionPage: vi.fn(async () => ({ messages: [], nextBefore: null, subagentHistory: [] })),
  },
}));
vi.mock("@/lib/events", () => ({
  listenEngineEvents: vi.fn(async () => () => {}),
  listenSessionsChanged: vi.fn(async () => () => {}),
  listenComputerUseEscape: vi.fn(async () => () => {}),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const tab: ActiveSession = { engine: "claude", sessionId: "s-a", workspacePath: "/tmp/ws" };
const KEY = "claude/s-a";

let container: HTMLDivElement;
let root: Root;

const render = (active: ActiveSession | null = tab, noEnabledEngines = false) =>
  act(async () => {
    root.render(<UnfinishedTurnNotice active={active} noEnabledEngines={noEnabledEngines} />);
  });
const notice = () => container.querySelector<HTMLElement>('[role="status"]');
const button = (name: string) =>
  [...container.querySelectorAll("button")].find(
    (b) => (b.getAttribute("aria-label") ?? b.textContent) === name,
  );

beforeEach(async () => {
  await i18n.changeLanguage("zh");
  vi.clearAllMocks();
  localStorage.clear();
  runRouting.clear();
  useUnfinishedTurns.setState({
    byKey: { [KEY]: { engine: "claude", sessionId: "s-a", startedAt: 1 } },
  });
  useChatStore.setState({
    active: tab,
    openTabs: [tab],
    workspaces: [],
    sessions: [],
    bySession: { [KEY]: EMPTY_SESSION },
    drafts: { [KEY]: "半句话" },
    streamingByKey: {},
    actionError: null,
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe("the notice above the composer", () => {
  it("shows in the conversation that was cut off and nowhere else", async () => {
    await render();
    expect(notice()?.textContent).toContain("这一轮还没跑完");
    await render({ ...tab, sessionId: "s-b" });
    expect(notice()).toBeNull();
    // A new chat has no id yet; the same id in another engine is another chat.
    await render({ ...tab, sessionId: null });
    expect(notice()).toBeNull();
    await render({ ...tab, engine: "codex" });
    expect(notice()).toBeNull();
    await render(null);
    expect(notice()).toBeNull();
  });

  it("leaves a turn that worked on a goal to the goal's own strip", async () => {
    const goal = {
      objective: "x", tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0, rounds: 0, createdAt: 1,
    };
    await act(async () => useCodexGoals.setState({ byKey: { [KEY]: { ...goal, status: "active" } } }));
    await render();
    expect(notice()).toBeNull();
    // Paused before the turn: that one was an ordinary message.
    await act(async () => useCodexGoals.setState({ byKey: { [KEY]: { ...goal, status: "paused" } } }));
    expect(notice()).not.toBeNull();
    useCodexGoals.setState({ byKey: {} });
  });

  it("sends nothing by itself", async () => {
    await render();
    await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(ipc.sendMessage).not.toHaveBeenCalled();
  });

  it("goes on with an ordinary, visible message and leaves the draft alone", async () => {
    await render();
    await act(async () => button("继续")!.click());
    expect(ipc.sendMessage).toHaveBeenCalledOnce();
    const sent = vi.mocked(ipc.sendMessage).mock.calls[0][0] as unknown as {
      engine: string;
      sessionId: string;
      prompt: string;
    };
    expect(sent).toMatchObject({ engine: "claude", sessionId: "s-a" });
    expect(sent.prompt).toContain("接着上次没做完的继续");
    const session = useChatStore.getState().bySession[KEY]!;
    expect(session.messages.at(-1)).toMatchObject({ role: "user", text: sent.prompt });
    expect(useChatStore.getState().drafts[KEY]).toBe("半句话");
    // Running now: gone at once, before the engine has said anything.
    expect(notice()).toBeNull();
  });

  it("comes back when the message never reached the engine", async () => {
    vi.mocked(ipc.sendMessage).mockRejectedValueOnce(new Error("spawn failed"));
    await render();
    await act(async () => button("继续")!.click());
    await vi.waitFor(() => expect(useChatStore.getState().streamingByKey[KEY]).toBeFalsy());
    await render();
    expect(notice()).not.toBeNull();
    expect(useChatStore.getState().bySession[KEY]?.error).toContain("spawn failed");
  });

  it("can be sent away for good", async () => {
    await render();
    await act(async () => button("不用继续")!.click());
    expect(notice()).toBeNull();
    expect(ipc.dismissUnfinishedTurn).toHaveBeenCalledExactlyOnceWith("claude", "s-a");
    expect(ipc.sendMessage).not.toHaveBeenCalled();
  });

  it("waits for the history to load and needs an enabled CLI", async () => {
    await render(tab, true);
    expect(button("继续")!.disabled).toBe(true);
    await act(async () =>
      useChatStore.setState({ bySession: { [KEY]: { ...EMPTY_SESSION, loading: true } } }),
    );
    await render();
    expect(button("继续")!.disabled).toBe(true);
    await act(async () => useChatStore.setState({ bySession: { [KEY]: { ...EMPTY_SESSION } } }));
    expect(button("继续")!.disabled).toBe(false);
  });
});
