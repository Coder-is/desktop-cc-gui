import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { EngineEventPayload } from "@/lib/events";
import { forgetNextPrompt, useNextPrompts } from "./next-prompt";
import { sessionKey, useChatStore, type ActiveSession } from "./store";
import { settledRuns } from "./store/engine-events";
import { EMPTY_SESSION, runRouting } from "./store/stream";

/** The store's own listener, so a test reports the way the backend does. */
let deliver: ((events: EngineEventPayload[]) => void) | null = null;

vi.mock("@/lib/ipc", () => ({
  AGENT_STATUS_ROLE: "__agent_status__",
  ipc: {
    listWorkspaces: vi.fn(async () => []),
    listSessions: vi.fn(async () => []),
    listArchivedSessions: vi.fn(async () => []),
    listEngines: vi.fn(async () => []),
    backgroundTasks: vi.fn(async () => []),
    unfinishedTurns: vi.fn(async () => []),
    codexGoals: vi.fn(async () => []),
    sendMessage: vi.fn(async (args: { runId: string }) => ({ runId: args.runId, sessionId: null })),
    rememberSessionModel: vi.fn(async () => {}),
    loadSessionPage: vi.fn(async () => ({ messages: [], nextBefore: null })),
    getAppSettings: vi.fn(async () => ({})),
    updateAppSettings: vi.fn(async () => {}),
    rescanSessions: vi.fn(async () => {}),
    getCliConfig: vi.fn(async () => ({})),
  },
}));
vi.mock("@/lib/events", () => ({
  listenEngineEvents: vi.fn(async (cb: (events: EngineEventPayload[]) => void) => {
    deliver = cb;
    return () => {};
  }),
  listenSessionsChanged: vi.fn(async () => () => {}),
  listenComputerUseEscape: vi.fn(async () => () => {}),
}));

const WS = "/tmp/ws";
const TAB: ActiveSession = { engine: "claude", sessionId: "s-1", workspacePath: WS };
const KEY = sessionKey("claude", "s-1", WS);

const emit = (kind: EngineEventPayload["kind"], data: unknown, run = "run-1", sessionId: string | null = "s-1") =>
  deliver?.([{ runId: run, sessionId, engine: "claude", seq: 1, kind, data }]);
const guess = (text: unknown, run?: string, sessionId?: string | null) => emit("next_prompt", { text }, run, sessionId);
const shown = (key = KEY) => useNextPrompts.getState().byKey[key]?.text;
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A turn of this conversation, over and guessed about. */
function turnWithGuess() {
  emit("delta", "step 1 is done");
  emit("done", { usage: null });
  guess("now step 2");
}

beforeAll(async () => {
  await useChatStore.getState().init();
});

beforeEach(async () => {
  await settle();
  runRouting.clear();
  settledRuns.clear();
  useNextPrompts.setState({ byKey: {} });
  useChatStore.setState({
    active: TAB,
    activeEngine: "claude",
    openTabs: [TAB],
    models: { claude: "opus" },
    engines: [],
    permission: "auto",
    streamingByKey: {},
    bySession: { [KEY]: { ...EMPTY_SESSION, messages: [{ seq: 1, role: "user", text: "hi", ts: null }] } },
  });
});

describe("a guess at the next message", () => {
  it("is kept for its conversation without waking it up", () => {
    turnWithGuess();
    expect(shown()).toBe("now step 2");
    expect(shown("claude/s-2")).toBeUndefined();
    expect(useChatStore.getState().streamingByKey[KEY]).toBeFalsy();
    expect(useChatStore.getState().bySession[KEY].streaming).toBe(false);
  });

  it("outlasts what its own run still has to say", () => {
    turnWithGuess();
    emit("warn", "engine stderr: a notice");
    emit("usage", { input: 5 });
    expect(shown()).toBe("now step 2");
  });

  it("is replaced by the next turn's", () => {
    turnWithGuess();
    emit("delta", "step 2 is done", "run-2");
    expect(shown(), "a turn started elsewhere is no longer what it was about").toBeUndefined();
    emit("done", { usage: null }, "run-2");
    guess("now step 3", "run-2");
    expect(shown()).toBe("now step 3");
  });

  it("goes when a background task lets the same run go on", () => {
    turnWithGuess();
    emit("turn_resumed", null);
    expect(shown()).toBeUndefined();
  });

  it("goes as soon as the user sends something", async () => {
    turnWithGuess();
    const sending = useChatStore.getState().send("something else", [], undefined, TAB);
    expect(shown()).toBeUndefined();
    guess("now step 2");
    expect(shown(), "was on its way when the message went out").toBeUndefined();
    await sending;
  });

  it("can be waved away", () => {
    turnWithGuess();
    forgetNextPrompt(KEY);
    expect(shown()).toBeUndefined();
  });

  it("takes nothing that is no line of text", () => {
    for (const text of ["", null, 7]) guess(text);
    guess("whose?", "run-1", null);
    emit("next_prompt", null);
    expect(useNextPrompts.getState().byKey).toEqual({});
  });

  it("does not pile up", () => {
    for (let i = 0; i < 60; i++) guess(`next ${i}`, `run-${i}`, `other-${i}`);
    const kept = Object.values(useNextPrompts.getState().byKey).map((entry) => entry.text);
    expect(kept).toHaveLength(50);
    expect(kept.at(-1)).toBe("next 59");
    guess("again", "run-x", "other-10");
    expect(Object.keys(useNextPrompts.getState().byKey)).toHaveLength(50);
    expect(shown("claude/other-10")).toBe("again");
  });
});
