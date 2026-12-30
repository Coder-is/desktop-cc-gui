import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useSlashCommandStore } from "@/components/application/ai-chat/slash-commands";
import type { EngineEventPayload } from "@/lib/events";
import i18n from "@/lib/i18n";
import { ipc, type CodexGoal, type SessionCodexGoal } from "@/lib/ipc";
import {
  MAX_GOAL_CHARS,
  closeGoalForm,
  goalDecidesNext,
  goalInProgress,
  goalState,
  loadCodexGoals,
  openGoalForm,
  parseGoalCommand,
  parseTokenLimit,
  useCodexGoals,
  writeGoalForm,
} from "./codex-goal";
import { clearGoal, continueGoal, editGoal, pauseGoal, runGoalCommand, startGoal } from "./goal-actions";
import { sessionKey, useChatStore, type ActiveSession } from "./store";
import { settledRuns } from "./store/engine-events";
import { EMPTY_SESSION, runRouting } from "./store/stream";
import { useUnfinishedTurns } from "./unfinished-turns";

/** The store's own listener, so a test reports the way the backend does. */
let deliver: ((events: EngineEventPayload[]) => void) | null = null;
let runCounter = 0;
let runId = "";

vi.mock("@/lib/ipc", () => ({
  AGENT_STATUS_ROLE: "__agent_status__",
  ipc: {
    listWorkspaces: vi.fn(async () => []),
    listSessions: vi.fn(async () => []),
    listArchivedSessions: vi.fn(async () => []),
    listEngines: vi.fn(async () => []),
    backgroundTasks: vi.fn(async () => []),
    unfinishedTurns: vi.fn(async () => []),
    dismissUnfinishedTurn: vi.fn(async () => {}),
    codexGoals: vi.fn(async () => []),
    changeCodexGoal: vi.fn(async () => {}),
    tellCodexGoal: vi.fn(async () => {}),
    sendMessage: vi.fn(async (args: { runId: string }) => {
      runId = args.runId;
      return { runId, sessionId: null };
    }),
    interruptSession: vi.fn(async () => true),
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
const TAB: ActiveSession = { engine: "codex", sessionId: "s-1", workspacePath: WS };
const KEY = sessionKey("codex", "s-1", WS);

const goal = (fields: Partial<CodexGoal> = {}): CodexGoal => ({
  objective: "make every test pass",
  status: "active",
  tokenBudget: null,
  tokensUsed: 1_200,
  timeUsedSeconds: 40,
  rounds: 0,
  createdAt: 7,
  ...fields,
});

const emit = (kind: EngineEventPayload["kind"], data: unknown, run = runId, sessionId = "s-1") =>
  deliver?.([{ runId: run, sessionId, engine: "codex", seq: 1, kind, data }]);
const report = (fields: Partial<CodexGoal> | null, run = runId) =>
  emit("goal", { goal: fields && goal(fields) }, run);

const session = () => useChatStore.getState().bySession[KEY];
const texts = () => session().messages.map((message) => `${message.role}: ${message.text}`);
const queued = () => session().queue.map((item) => item.text);
const queue = (...items: string[]) =>
  items.forEach((text) => useChatStore.getState().queueMessage(text, [], undefined, TAB));
/** Everything a send, a tell or a change starts has gone through. */
const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
};

/** A goal run in progress that has already streamed something. */
async function working(fields: Partial<CodexGoal> = {}) {
  runGoalCommand({ action: "start", objective: "make every test pass" }, TAB, 0);
  await settle();
  report(fields);
  vi.mocked(ipc.sendMessage).mockClear();
}

beforeAll(async () => {
  await useChatStore.getState().init();
});

beforeEach(async () => {
  await i18n.changeLanguage("zh");
  await settle();
  vi.clearAllMocks();
  localStorage.clear();
  runRouting.clear();
  settledRuns.clear();
  runId = `run-${++runCounter}`;
  useSlashCommandStore.setState({ byRoot: {} });
  useUnfinishedTurns.setState({ byKey: {} });
  useCodexGoals.setState({ byKey: {}, runs: {}, forms: {} });
  useChatStore.setState({
    active: TAB,
    activeEngine: "codex",
    openTabs: [TAB],
    models: { codex: "gpt-6" },
    engines: [],
    permission: "auto",
    streamingByKey: {},
    bySession: { [KEY]: { ...EMPTY_SESSION, messages: [{ seq: 1, role: "user", text: "hi", ts: null }] } },
  });
});

describe("what a typed /goal asks for", () => {
  it("reads it the way Codex reads its own command", () => {
    const parse = (text: string) => parseGoalCommand(text, TAB);
    expect(parse("/goal")).toEqual({ action: "form" });
    expect(parse(" /goal edit ")).toEqual({ action: "form" });
    expect(parse("/goal PAUSE")).toEqual({ action: "pause" });
    expect(parse("/goal resume")).toEqual({ action: "resume" });
    expect(parse("/goal clear")).toEqual({ action: "clear" });
    expect(parse("/goal  make it work\nand fast ")).toEqual({
      action: "start",
      objective: "make it work\nand fast",
    });
    expect(parse("/goal resume the work")).toEqual({ action: "start", objective: "resume the work" });
    expect(parse("/goals")).toBeNull();
    expect(parse("what is /goal")).toBeNull();
  });

  it("leaves it alone where it is not the app's command", async () => {
    expect(parseGoalCommand("/goal x", { ...TAB, engine: "claude" })).toBeNull();
    // A command of the user's own by that name wins, but the strip still works.
    useSlashCommandStore.setState({
      byRoot: { [WS]: { entries: [{ name: "goal", description: null, source: "global", kind: "command" }] } },
    } as never);
    expect(parseGoalCommand("/goal x", TAB)).toBeNull();
    useCodexGoals.setState({ byKey: { [KEY]: goal({ status: "paused" }) } });
    await continueGoal(TAB);
    await settle();
    expect(ipc.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ goal: { action: "resume" } }));
  });

  it("reads a token limit the way people write one", () => {
    expect([" ", "200000", "200,000", "200 000", "200k", "1.5M"].map(parseTokenLimit)).toEqual([
      null, 200_000, 200_000, 200_000, 200_000, 1_500_000,
    ]);
    expect(["0", "0k", "-5", "many", "1.2.3", "5x", "9".repeat(30)].map(parseTokenLimit)).toEqual(
      Array(7).fill(undefined),
    );
  });
});

describe("starting a goal", () => {
  it("asks Codex for it instead of saying it", async () => {
    expect(runGoalCommand({ action: "start", objective: "make every test pass" }, TAB, 0)).toBe(true);
    await settle();
    expect(ipc.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: "/goal make every test pass",
        goal: { action: "start", objective: "make every test pass" },
      }),
    );
    expect(texts().at(-1)).toBe("user: /goal make every test pass");
  });

  it("takes the token limit from the form along, also through the queue", async () => {
    startGoal(TAB, "ship it", 50_000);
    await settle();
    const wanted = { action: "start", objective: "ship it", tokenBudget: 50_000 };
    expect(ipc.sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({ goal: wanted }));
    // An ordinary turn runs: the next goal waits for it.
    vi.mocked(ipc.sendMessage).mockClear();
    startGoal(TAB, "ship it", 50_000);
    expect(queued()).toEqual(["/goal ship it"]);
    emit("done", { usage: null });
    await settle();
    expect(ipc.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ goal: wanted }));
  });

  it.each([
    ["with images attached", 1, "auto", "ok", "不能带图片"],
    ["in plan mode", 0, "plan", "ok", "计划模式"],
    ["beyond what Codex takes", 0, "auto", "目".repeat(MAX_GOAL_CHARS + 1), "4000"],
  ])("refuses one %s, and says why", async (_case, images, permission, objective, said) => {
    useChatStore.setState({ permission: permission as never });
    expect(runGoalCommand({ action: "start", objective }, TAB, images)).toBe(false);
    await settle();
    expect(session().error).toContain(said);
    expect(ipc.sendMessage).not.toHaveBeenCalled();
    expect(texts()).toEqual(["user: hi"]);
  });

  it("says in plain words why it could not", async () => {
    vi.mocked(ipc.sendMessage).mockRejectedValueOnce("CCGUI_GOAL_UNSUPPORTED");
    startGoal(TAB, "ship it", null);
    await settle();
    expect(session().error).toContain("更新 Codex");
    startGoal(TAB, "ship it", null);
    await settle();
    emit("error", "CCGUI_GOAL_LIMIT_REACHED\nWARNING: something else");
    expect(session().error).toBe("目标已经用到 token 上限，提高上限后才能继续");
  });
});

describe("following a goal", () => {
  it("knows whether a run is working on it", async () => {
    await working();
    expect(goalInProgress(KEY)).toBe(true);
    expect(goalState(useCodexGoals.getState().byKey[KEY], true)).toBe("running");
    // Paused by the user: this round still ends as usual.
    report({ status: "paused" });
    expect(goalInProgress(KEY)).toBe(true);
    emit("done", { usage: null });
    expect(goalInProgress(KEY)).toBe(false);
    // A report from no run (changed while idle) starts nothing.
    report({ status: "paused", objective: "less" }, "");
    expect(useCodexGoals.getState().byKey[KEY].objective).toBe("less");
    expect(goalInProgress(KEY)).toBe(false);
    report(null, "");
    expect(useCodexGoals.getState().byKey).toEqual({});
  });

  it("does not take the last words of a finished goal for work on it", async () => {
    await working();
    report({ status: "complete", rounds: 0 });
    expect(goalInProgress(KEY)).toBe(false);
    expect(session().streaming).toBe(true);
  });

  it("calls an active goal cut off once its run is gone", async () => {
    await working();
    emit("error", "codex app-server exited");
    const { byKey } = useCodexGoals.getState();
    expect(goalState(byKey[KEY], goalInProgress(KEY))).toBe("cutOff");
  });

  it("names every state", () => {
    const named = (fields: Partial<CodexGoal>, inProgress = false) => goalState(goal(fields), inProgress);
    expect(named({ status: "paused" }, true)).toBe("pausing");
    expect(named({ status: "paused" })).toBe("paused");
    expect(named({ status: "paused", pausedBy: "message" })).toBe("pausedByMessage");
    expect(named({ status: "paused", pausedBy: "idle" })).toBe("pausedIdle");
    expect(named({ status: "paused", pausedBy: "failed" })).toBe("failed");
    expect(named({ status: "blocked", pausedBy: "failed" })).toBe("failed");
    expect(named({ status: "blocked" })).toBe("stuck");
    for (const status of ["usageLimited", "budgetLimited", "complete"]) {
      expect(named({ status }, true)).toBe(status);
    }
  });

  it("loads what the backend remembers, older than anything reported meanwhile", async () => {
    let answer: (goals: SessionCodexGoal[]) => void = () => {};
    vi.mocked(ipc.codexGoals).mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const loading = loadCodexGoals();
    report({ objective: "new" }, "");
    answer([
      { ...goal({ objective: "old" }), sessionId: "s-1" },
      { ...goal(), sessionId: "s-2", runId: "run-elsewhere" },
      { ...goal(), sessionId: "s-3" },
    ]);
    await loading;
    const { byKey } = useCodexGoals.getState();
    expect(byKey[KEY].objective).toBe("new");
    expect(goalInProgress("codex/s-2")).toBe(true);
    expect(goalInProgress("codex/s-3")).toBe(false);
    expect(byKey["codex/s-3"]).toEqual(goal());
  });
});

describe("what a goal says", () => {
  it("is one message per round, as history shows it", async () => {
    await working();
    emit("delta", "round ");
    emit("delta", "one");
    // Same round: tokens counted, a new limit.
    report({ tokensUsed: 9_000 });
    report({ tokensUsed: 9_000, tokenBudget: 50_000 });
    emit("delta", " goes on");
    report({ rounds: 1 });
    emit("delta", "round two");
    report({ rounds: 2, status: "complete" });
    emit("done", { usage: null });
    await settle();
    expect(texts().slice(-2)).toEqual(["assistant: round one goes on", "assistant: round two"]);
  });
});

describe("messages typed while a goal runs", () => {
  it("go along between two rounds, in order, below what was said before", async () => {
    await working();
    emit("delta", "round one");
    queue("use blue", "and be quick");
    // Tokens counted, a new objective: not a new round.
    report({ tokensUsed: 9_000 });
    await settle();
    expect(ipc.tellCodexGoal).not.toHaveBeenCalled();

    report({ rounds: 1 });
    await settle();
    expect(vi.mocked(ipc.tellCodexGoal).mock.calls).toEqual([
      ["s-1", WS, "use blue", null],
      ["s-1", WS, "and be quick", null],
    ]);
    expect(queued()).toEqual([]);
    expect(texts().slice(-3)).toEqual(["assistant: round one", "user: use blue", "user: and be quick"]);
    expect(session().streaming).toBe(true);
    expect(ipc.sendMessage).not.toHaveBeenCalled();
    expect(ipc.interruptSession).not.toHaveBeenCalled();
  });

  it.each(["complete", "paused", "blocked"])("wait for the run to end once the goal is %s", async (status) => {
    await working();
    queue("use blue");
    report({ status, rounds: 1 });
    await settle();
    expect(ipc.tellCodexGoal).not.toHaveBeenCalled();
    emit("done", { usage: null });
    await settle();
    expect(ipc.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ prompt: "use blue" }));
    expect(vi.mocked(ipc.sendMessage).mock.calls[0][0]).not.toHaveProperty("goal");
  });

  it("stay queued when the run ends under them, and are sent once", async () => {
    await working();
    queue("use blue", "and be quick");
    vi.mocked(ipc.tellCodexGoal).mockRejectedValueOnce("CCGUI_GOAL_GONE");
    report({ rounds: 1 });
    await settle();
    expect(queued()).toEqual(["use blue", "and be quick"]);
    expect(session().error).toBeNull();
    emit("done", { usage: null });
    await settle();
    expect(vi.mocked(ipc.sendMessage).mock.calls.map(([args]) => args.prompt)).toEqual(["use blue"]);
    expect(queued()).toEqual(["and be quick"]);
  });

  it("stay queued and say why when Codex refuses them", async () => {
    await working();
    queue("use blue");
    vi.mocked(ipc.tellCodexGoal).mockRejectedValueOnce("the engine did not answer in time");
    report({ rounds: 1 });
    await settle();
    expect(queued()).toEqual(["use blue"]);
    expect(session().error).toBe("the engine did not answer in time");
  });

  it("are handed over at once by「send now」, without stopping the goal", async () => {
    await working();
    queue("first", "second");
    await useChatStore.getState().sendQueuedNow(session().queue[1].id, KEY);
    expect(ipc.tellCodexGoal).toHaveBeenCalledWith("s-1", WS, "second", null);
    expect(ipc.interruptSession).not.toHaveBeenCalled();
    expect(queued()).toEqual(["first"]);
  });

  it("are not reordered around one that has to wait", async () => {
    await working();
    useChatStore.getState().queueMessage("open the calculator", [], { computerUse: true }, TAB);
    queue("use blue");
    report({ rounds: 1 });
    await settle();
    expect(ipc.tellCodexGoal).not.toHaveBeenCalled();
    expect(queued()).toEqual(["open the calculator", "use blue"]);
  });
});

describe("changing a goal", () => {
  it("pauses it, and does not mind one that has just ended by itself", async () => {
    await working();
    await pauseGoal(TAB);
    expect(ipc.changeCodexGoal).toHaveBeenCalledWith("s-1", { action: "pause" });
    vi.mocked(ipc.changeCodexGoal).mockRejectedValueOnce("CCGUI_GOAL_GONE");
    await pauseGoal(TAB);
    expect(session().error).toBeNull();
    vi.mocked(ipc.changeCodexGoal).mockRejectedValueOnce("write to the session's stdin: broken pipe");
    await pauseGoal(TAB);
    expect(session().error).toContain("broken pipe");
  });

  it("takes a pause back in the same run", async () => {
    await working({ status: "active" });
    report({ status: "paused" });
    await continueGoal(TAB);
    expect(ipc.changeCodexGoal).toHaveBeenCalledWith("s-1", { action: "resume" });
    expect(texts().at(-1)).toBe("user: /goal resume");
    expect(ipc.sendMessage).not.toHaveBeenCalled();
    // Going already: nothing to do.
    report({});
    vi.mocked(ipc.changeCodexGoal).mockClear();
    await continueGoal(TAB);
    expect(ipc.changeCodexGoal).not.toHaveBeenCalled();
  });

  it("starts a new run when the paused one ended meanwhile", async () => {
    await working();
    report({ status: "paused" });
    vi.mocked(ipc.changeCodexGoal).mockRejectedValueOnce("CCGUI_GOAL_GONE");
    await continueGoal(TAB);
    // Its end has not been reported yet, so it is lined up behind it.
    expect(queued()).toEqual(["/goal resume"]);
    emit("done", { usage: null });
    await settle();
    expect(ipc.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ goal: { action: "resume" } }));
  });

  it("shows a new objective in the conversation, a new limit only in the strip", async () => {
    const before = goal({ status: "paused", tokenBudget: 5_000 });
    useCodexGoals.setState({ byKey: { [KEY]: before } });
    expect(await editGoal(TAB, before, "make every test pass", 9_000)).toBe(true);
    expect(ipc.changeCodexGoal).toHaveBeenLastCalledWith("s-1", {
      action: "edit", objective: null, tokenBudget: 9_000,
    });
    expect(texts()).toEqual(["user: hi"]);
    expect(await editGoal(TAB, before, "make it fast", null)).toBe(true);
    expect(ipc.changeCodexGoal).toHaveBeenLastCalledWith("s-1", {
      action: "edit", objective: "make it fast", tokenBudget: null,
    });
    expect(texts()).toEqual(["user: hi", "user: /goal make it fast"]);
    // Unchanged = nothing to ask for.
    expect(await editGoal(TAB, before, before.objective, 5_000)).toBe(true);
    expect(ipc.changeCodexGoal).toHaveBeenCalledTimes(2);
    vi.mocked(ipc.changeCodexGoal).mockRejectedValueOnce(
      "native session cannot be edited while a turn is running or launching",
    );
    expect(await editGoal(TAB, before, "other", null)).toBe(false);
    expect(session().error).toContain("正在启动");
  });

  it("redirects a goal in progress when a new one is typed", async () => {
    await working({ tokenBudget: 5_000 });
    runGoalCommand({ action: "start", objective: "make it fast" }, TAB, 0);
    await settle();
    expect(vi.mocked(ipc.changeCodexGoal).mock.calls).toEqual([
      ["s-1", { action: "edit", objective: "make it fast", tokenBudget: 5_000 }],
    ]);
    // Even in plan mode: the run keeps the permission it was started with.
    useChatStore.setState({ permission: "plan" });
    report({ status: "paused", objective: "make it fast" });
    runGoalCommand({ action: "start", objective: "make it small" }, TAB, 0);
    await settle();
    expect(vi.mocked(ipc.changeCodexGoal).mock.calls.at(-1)).toEqual(["s-1", { action: "resume" }]);
    expect(ipc.sendMessage).not.toHaveBeenCalled();
  });

  it("drops it, and with it the reminder of the turn it was cut off in", async () => {
    const cutOff = { engine: "codex", sessionId: "s-1", startedAt: 1 };
    useUnfinishedTurns.setState({ byKey: { [KEY]: cutOff } });
    // Paused for an ordinary message, which was then cut off: that one stays.
    useCodexGoals.setState({ byKey: { [KEY]: goal({ status: "paused", pausedBy: "message" }) } });
    await clearGoal(TAB);
    expect(useUnfinishedTurns.getState().byKey[KEY]).toEqual(cutOff);
    useCodexGoals.setState({ byKey: { [KEY]: goal() } });
    await clearGoal(TAB);
    expect(ipc.changeCodexGoal).toHaveBeenLastCalledWith("s-1", { action: "clear" });
    expect(useUnfinishedTurns.getState().byKey).toEqual({});
  });

  it("says so when there is no goal to pause or clear", async () => {
    runGoalCommand({ action: "pause" }, TAB, 0);
    expect(session().error).toContain("没有目标");
    expect(ipc.changeCodexGoal).not.toHaveBeenCalled();
    useChatStore.getState().dismissSessionError(KEY);
    // One set in a terminal is unknown here, so Codex is asked anyway.
    runGoalCommand({ action: "clear" }, TAB, 0);
    await settle();
    expect(ipc.changeCodexGoal).toHaveBeenCalledWith("s-1", { action: "clear" });
    expect(session().error).toContain("没有目标");
  });

  it("goes on with a goal when its failed run is repeated", async () => {
    await working();
    report({ status: "blocked", pausedBy: "failed", rounds: 1 });
    emit("error", "the model is overloaded");
    await useChatStore.getState().resendLastUser(KEY);
    expect(ipc.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: "/goal resume", goal: { action: "resume" } }),
    );
  });
});

describe("the goal form", () => {
  it("starts from the goal there is, and keeps what is typed", () => {
    useCodexGoals.setState({ byKey: { [KEY]: goal({ tokenBudget: 5_000 }) } });
    openGoalForm(KEY, "limit");
    const form = () => useCodexGoals.getState().forms[KEY];
    expect(form()).toEqual({ objective: "make every test pass", limit: "5000", focus: "limit" });
    writeGoalForm(KEY, { objective: "half a thou" });
    openGoalForm(KEY);
    expect(form()).toMatchObject({ objective: "half a thou", focus: "objective" });
    closeGoalForm(KEY);
    writeGoalForm(KEY, { objective: "too late" });
    expect(form()).toBeUndefined();
    // A goal that is met is no draft for the next one.
    useCodexGoals.setState({ byKey: { [KEY]: goal({ status: "complete" }) } });
    openGoalForm(KEY);
    expect(form()).toMatchObject({ objective: "", limit: "" });
  });

  it("moves along when a new conversation gets its id", async () => {
    const draft: ActiveSession = { ...TAB, sessionId: null };
    const draftKey = sessionKey("codex", null, WS);
    useChatStore.setState({ active: draft, openTabs: [draft], bySession: {} });
    openGoalForm(draftKey);
    writeGoalForm(draftKey, { objective: "later" });
    void useChatStore.getState().send("hello", [], undefined, draft);
    await settle();
    emit("session", "s-9", runId, "s-9");
    await settle();
    expect(Object.keys(useCodexGoals.getState().forms)).toEqual(["codex/s-9"]);
  });
});

describe("going on by itself after a compaction", () => {
  it("is left to the goal while that is unfinished or ran last", async () => {
    expect(goalDecidesNext(KEY, undefined)).toBe(false);
    useCodexGoals.setState({ byKey: { [KEY]: goal({ status: "paused" }) } });
    expect(goalDecidesNext(KEY, undefined)).toBe(true);
    useCodexGoals.setState({ byKey: { [KEY]: goal({ status: "complete" }) } });
    expect(goalDecidesNext(KEY, undefined)).toBe(false);

    await working();
    report({ status: "complete", rounds: 1 });
    emit("done", { usage: null });
    expect(goalDecidesNext(KEY, session().settledRunIds)).toBe(true);
    // The conversation went on with something else.
    expect(goalDecidesNext(KEY, [...session().settledRunIds!, "run-later"])).toBe(false);
  });
});
