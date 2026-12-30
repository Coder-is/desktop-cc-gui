import { beforeEach, describe, expect, it, vi } from "vitest";
import { ipc, type UnfinishedTurn } from "@/lib/ipc";
import type { EngineEventPayload } from "@/lib/events";
import { useChatStore } from "./store";
import { handleEngineEvents, settledRuns, type EngineEventDeps } from "./store/engine-events";
import { runRouting } from "./store/stream";
import {
  conversationWentOn,
  dismissUnfinishedTurn,
  loadUnfinishedTurns,
  useUnfinishedTurns,
} from "./unfinished-turns";

vi.mock("@/lib/ipc", () => ({
  ipc: {
    rescanSessions: vi.fn(async () => {}),
    unfinishedTurns: vi.fn(async () => []),
    dismissUnfinishedTurn: vi.fn(async () => {}),
  },
}));
vi.mock("@/lib/events", () => ({
  listenEngineEvents: vi.fn(async () => () => {}),
  listenSessionsChanged: vi.fn(async () => () => {}),
  listenComputerUseEscape: vi.fn(async () => () => {}),
}));

const turn = (engine: string, sessionId: string): UnfinishedTurn => ({
  engine,
  sessionId,
  startedAt: 1,
});
const offered = () => Object.keys(useUnfinishedTurns.getState().byKey).sort();

beforeEach(() => {
  vi.clearAllMocks();
  runRouting.clear();
  settledRuns.clear();
  useUnfinishedTurns.setState({ byKey: {} });
  useChatStore.setState({ openTabs: [], active: null, bySession: {}, streamingByKey: {} });
});

describe("turns the last quit cut off", () => {
  it("are offered by conversation", async () => {
    vi.mocked(ipc.unfinishedTurns).mockResolvedValue([turn("claude", "a"), turn("codex", "a")]);
    await loadUnfinishedTurns();
    expect(offered()).toEqual(["claude/a", "codex/a"]);
  });

  it("are simply not offered when the list cannot be read", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(ipc.unfinishedTurns).mockRejectedValue(new Error("no such command"));
    await expect(loadUnfinishedTurns()).resolves.toBeUndefined();
    expect(offered()).toEqual([]);
    warn.mockRestore();
  });

  it("stop being offered once the conversation goes on, whoever sent the message", async () => {
    vi.mocked(ipc.unfinishedTurns).mockResolvedValue([turn("claude", "a"), turn("claude", "b")]);
    await loadUnfinishedTurns();
    const deps: EngineEventDeps = {
      set: useChatStore.setState,
      get: useChatStore.getState,
      drainQueue: () => {},
      markUnseenIfBackground: () => {},
      upsertSessionMeta: () => {},
    };
    const event = (kind: EngineEventPayload["kind"], data: unknown): EngineEventPayload => ({
      runId: "from-the-phone",
      sessionId: "a",
      engine: "claude",
      seq: 1,
      kind,
      data,
    });
    // A list of background commands says nothing about a turn.
    handleEngineEvents([event("background_tasks", { tasks: [] })], deps);
    expect(offered()).toEqual(["claude/a", "claude/b"]);
    handleEngineEvents([event("delta", "on it")], deps);
    expect(offered()).toEqual(["claude/b"]);
  });

  it("are not brought back by a list that was still on its way", async () => {
    let answer: (turns: UnfinishedTurn[]) => void = () => {};
    vi.mocked(ipc.unfinishedTurns).mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const loading = loadUnfinishedTurns();
    conversationWentOn("claude", "a");
    answer([turn("claude", "a"), turn("claude", "b")]);
    await loading;
    expect(offered()).toEqual(["claude/b"]);
  });

  it("leave the store alone when some other conversation reports", async () => {
    vi.mocked(ipc.unfinishedTurns).mockResolvedValue([turn("claude", "a")]);
    await loadUnfinishedTurns();
    const before = useUnfinishedTurns.getState().byKey;
    conversationWentOn("claude", "z");
    conversationWentOn("codex", "a");
    conversationWentOn("claude", null);
    expect(useUnfinishedTurns.getState().byKey).toBe(before);
  });

  it("can be dismissed for good, one by one", async () => {
    vi.mocked(ipc.unfinishedTurns).mockResolvedValue([turn("claude", "a"), turn("claude", "b")]);
    await loadUnfinishedTurns();
    dismissUnfinishedTurn(turn("claude", "a"));
    expect(offered()).toEqual(["claude/b"]);
    expect(ipc.dismissUnfinishedTurn).toHaveBeenCalledExactlyOnceWith("claude", "a");
  });

  it("stay dismissed on screen even if that could not be saved", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(ipc.unfinishedTurns).mockResolvedValue([turn("claude", "a")]);
    vi.mocked(ipc.dismissUnfinishedTurn).mockRejectedValue(new Error("disk full"));
    await loadUnfinishedTurns();
    dismissUnfinishedTurn(turn("claude", "a"));
    await vi.waitFor(() => expect(warn).toHaveBeenCalled());
    expect(offered()).toEqual([]);
    warn.mockRestore();
  });
});
