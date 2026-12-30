import { act, useMemo } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useFilesStore } from "@/features/files/store";
import type { Message, SessionMeta, Workspace } from "@/lib/ipc";
import { useChatStore } from "./store";
import { EMPTY_SESSION } from "./store/stream";
import { useChatSidebar } from "./use-chat-sidebar";
import { useUnfinishedTurns } from "./unfinished-turns";

vi.mock("@/lib/transport", async (original) => ({
  ...(await original<typeof import("@/lib/transport")>()),
  listen: vi.fn(async () => () => {}),
}));
vi.mock("@/lib/ipc", async (original) => ({
  ...(await original<typeof import("@/lib/ipc")>()),
  ipc: {
    getAppSettings: vi.fn(async () => ({})),
    listPlanReviews: vi.fn(async () => []),
    loadSessionPage: vi.fn(async () => ({ messages: [], nextBefore: null, subagentHistory: [] })),
  },
}));
vi.mock("@/lib/events", () => ({
  listenEngineEvents: vi.fn(async () => () => {}),
  listenSessionsChanged: vi.fn(async () => () => {}),
  listenComputerUseEscape: vi.fn(async () => () => {}),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const workspace = (id: string): Workspace =>
  ({ id, path: `/ws/${id}`, name: id, sortOrder: 0, groupId: null }) as Workspace;

const meta = (sessionId: string, updatedAt: number, ws = "a"): SessionMeta =>
  ({ engine: "codex", sessionId, workspacePath: `/ws/${ws}`, filePath: "", title: sessionId, updatedAt }) as SessionMeta;

const asking: Message[] = [
  { seq: 1, role: "user", text: "", ts: null },
  { seq: 2, role: "question", text: "", ts: null, question: { status: "pending" } } as unknown as Message,
];

let container: HTMLDivElement;
let root: Root;
let next: () => void;
let sidebar: ReturnType<typeof useChatSidebar>;
let streaming: boolean[] = [];

function Harness() {
  const sessions = useChatStore((s) => s.sessions);
  const sessionById = useMemo(
    () => new Map(sessions.map((s) => [`${s.engine}/${s.sessionId}`, s])),
    [sessions],
  );
  sidebar = useChatSidebar({
    sessionById,
    threadStreaming: streaming,
    threadRetrying: [],
    collapseSidebarOnMobile: () => {},
    composerInputRef: { current: null },
    setDialog: () => {},
  });
  next = sidebar.handleNextAttention;
  return null;
}

const activeId = () => useChatStore.getState().active?.sessionId ?? null;
const press = () => act(async () => next());

beforeEach(async () => {
  localStorage.clear();
  streaming = [];
  useUnfinishedTurns.setState({ byKey: {} });
  window.location.hash = "#/";
  useFilesStore.setState({ activeFilePath: null });
  useChatStore.setState({
    workspaces: [workspace("a"), workspace("hidden")],
    archivedWorkspaces: ["hidden"],
    sessions: [
      meta("working", 50),
      meta("unread", 40),
      meta("asks", 30),
      meta("archived", 60, "hidden"),
    ],
    openTabs: [{ engine: "codex", sessionId: "working", workspacePath: "/ws/a" }],
    active: { engine: "codex", sessionId: "working", workspacePath: "/ws/a" },
    unseen: { "codex/unread": true, "codex/archived": true },
    bySession: { "codex/asks": { ...EMPTY_SESSION, messages: asking } },
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root.render(<Harness />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe("the shortcut to the next chat that needs you", () => {
  it("opens what waits for an answer, then what finished unseen", async () => {
    await press();
    expect(activeId()).toBe("asks");
    await press();
    expect(activeId()).toBe("unread");
    expect(useChatStore.getState().unseen).toEqual({ "codex/archived": true });
  });

  it("leaves the view alone when nothing is left", async () => {
    await act(async () => useChatStore.setState({ unseen: {}, bySession: {} }));
    window.location.hash = "#/settings?page=shortcuts";
    await press();
    expect(activeId()).toBe("working");
    expect(window.location.hash).toBe("#/settings?page=shortcuts");
  });

  it("brings the conversation back in front of the settings page and an open file", async () => {
    await act(async () => {
      useChatStore.setState({
        unseen: {},
        active: { engine: "codex", sessionId: "asks", workspacePath: "/ws/a" },
      });
      useFilesStore.setState({ activeFilePath: "/ws/a/readme.md" });
    });
    window.location.hash = "#/settings";
    await press();
    expect(activeId()).toBe("asks");
    expect(window.location.hash).toBe("#/");
    expect(useFilesStore.getState().activeFilePath).toBeNull();
  });
});

describe("a chat whose turn was cut off when the app closed", () => {
  const cutOff = (sessionId: string) =>
    act(async () =>
      useUnfinishedTurns.setState({
        byKey: { [`codex/${sessionId}`]: { engine: "codex", sessionId, startedAt: 1 } },
      }),
    );
  const row = (id: string) => ({
    recent: sidebar.recents.find((thread) => thread.id === id),
    tree: sidebar.repos.flatMap((repo) => repo.threads).find((thread) => thread.id === id),
  });

  it("waits for you in the tree, in 按时间 and on the shortcut", async () => {
    await act(async () => useChatStore.setState({ unseen: {}, bySession: {} }));
    await cutOff("unread");
    const { recent, tree } = row("codex/unread");
    expect(recent).toMatchObject({ awaitingUser: true, cutOff: true });
    expect(tree).toMatchObject({ awaitingUser: true, cutOff: true });
    expect(row("codex/asks").recent).toMatchObject({ awaitingUser: false, cutOff: false });
    await press();
    expect(activeId()).toBe("unread");
  });

  it("is simply running again as soon as it goes on", async () => {
    streaming = [false, true];
    await cutOff("unread");
    const { recent, tree } = row("codex/unread");
    expect(recent).toMatchObject({ streaming: true, awaitingUser: false, cutOff: false });
    expect(tree).toMatchObject({ streaming: true, awaitingUser: false, cutOff: false });
  });
});
