import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyBackgroundTasks,
  backgroundTasksOf,
  loadBackgroundTasks,
  useBackgroundTasks,
} from "./background-tasks";
import { useChatStore } from "./store";
import { handleEngineEvents, settledRuns, type EngineEventDeps } from "./store/engine-events";
import { sessionKey } from "./store/persistence";
import { EMPTY_SESSION, runRouting } from "./store/stream";
import { ipc, type BackgroundTask, type BackgroundWork } from "@/lib/ipc";
import type { EngineEventPayload } from "@/lib/events";

vi.mock("@/lib/ipc", () => ({
  ipc: {
    rescanSessions: vi.fn(async () => {}),
    backgroundTasks: vi.fn(async () => []),
  },
}));
vi.mock("@/lib/events", () => ({
  listenEngineEvents: vi.fn(async () => () => {}),
  listenSessionsChanged: vi.fn(async () => () => {}),
  listenComputerUseEscape: vi.fn(async () => () => {}),
}));

const KEY = sessionKey("claude", "s-1", "/tmp/ws");

function task(id: string, startedAt = 0): BackgroundTask {
  return { id, kind: "command", title: `title ${id}`, command: `run ${id}`, startedAt };
}

function work(runId: string, sessionId: string | null, tasks: BackgroundTask[]): BackgroundWork {
  return { runId, engine: "claude", sessionId, tasks };
}

function event(kind: EngineEventPayload["kind"], data: unknown, seq = 1): EngineEventPayload {
  return { runId: "run-1", sessionId: "s-1", engine: "claude", seq, kind, data };
}

function deps(): EngineEventDeps {
  return {
    set: useChatStore.setState,
    get: useChatStore.getState,
    drainQueue: () => {},
    markUnseenIfBackground: () => {},
    upsertSessionMeta: () => {},
  };
}

const listed = () => backgroundTasksOf(useBackgroundTasks.getState().byRun, KEY).map((t) => t.id);

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  runRouting.clear();
  settledRuns.clear();
  useBackgroundTasks.setState({ byRun: {} });
  useChatStore.setState({
    openTabs: [],
    active: null,
    unseen: {},
    bySession: {
      [KEY]: { ...EMPTY_SESSION, messages: [{ seq: 1, role: "user", text: "serve", ts: null }] },
    },
    streamingByKey: {},
  });
});

describe("the background task list", () => {
  it("replaces a run's tasks with every report and forgets the run at an empty one", () => {
    applyBackgroundTasks(event("background_tasks", { tasks: [task("a"), task("b")] }));
    applyBackgroundTasks(event("background_tasks", { tasks: [task("b")] }));
    expect(listed()).toEqual(["b"]);

    applyBackgroundTasks(event("background_tasks", { tasks: [] }));
    expect(useBackgroundTasks.getState().byRun).toEqual({});
  });

  it("keeps the store untouched for an empty report of an unknown run", () => {
    const before = useBackgroundTasks.getState().byRun;
    applyBackgroundTasks(event("background_tasks", { tasks: [] }));
    expect(useBackgroundTasks.getState().byRun).toBe(before);
  });

  it("ignores a report without a list instead of clearing what is known", () => {
    applyBackgroundTasks(event("background_tasks", { tasks: [task("a")] }));
    applyBackgroundTasks(event("background_tasks", null));
    applyBackgroundTasks(event("background_tasks", { tasks: "none" }));
    expect(listed()).toEqual(["a"]);
  });

  it("lists only the conversation's own tasks, across its runs, oldest first", () => {
    useBackgroundTasks.setState({
      byRun: {
        late: work("late", "s-1", [task("x", 30)]),
        early: work("early", "s-1", [task("x", 10), task("y", 20)]),
        other: work("other", "s-2", [task("z", 1)]),
        nameless: work("nameless", null, [task("n", 1)]),
      },
    });
    const tasks = backgroundTasksOf(useBackgroundTasks.getState().byRun, KEY);
    expect(tasks.map((t) => t.key)).toEqual(["early/x", "early/y", "late/x"]);
    expect(tasks.map((t) => t.runId)).toEqual(["early", "early", "late"]);
  });
});

describe("the snapshot at startup", () => {
  it("brings back tasks that were already running", async () => {
    vi.mocked(ipc.backgroundTasks).mockResolvedValue([work("run-0", "s-1", [task("old")])]);
    await loadBackgroundTasks();
    expect(listed()).toEqual(["old"]);
  });

  it("never overwrites a run that reported while the snapshot was on its way", async () => {
    let answer: (work: BackgroundWork[]) => void = () => {};
    vi.mocked(ipc.backgroundTasks).mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const loading = loadBackgroundTasks();
    // The task ended after the backend had answered.
    applyBackgroundTasks(event("background_tasks", { tasks: [] }));
    answer([work("run-1", "s-1", [task("ended")]), work("run-2", "s-1", [task("alive")])]);
    await loading;
    expect(listed()).toEqual(["alive"]);
  });

  it("starts without a list when the backend cannot answer", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(ipc.backgroundTasks).mockRejectedValue(new Error("offline"));
    await expect(loadBackgroundTasks()).resolves.toBeUndefined();
    expect(listed()).toEqual([]);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });
});

describe("background reports in the event stream", () => {
  it("still arrive after the turn is done, without marking the session as running", () => {
    handleEngineEvents(
      [
        event("delta", "started", 1),
        event("background_tasks", { tasks: [task("server")] }, 2),
        event("done", { usage: null }, 3),
      ],
      deps(),
    );
    expect(listed()).toEqual(["server"]);
    expect(useChatStore.getState().bySession[KEY]!.streaming).toBe(false);

    handleEngineEvents([event("background_tasks", { tasks: [] }, 4)], deps());
    expect(listed()).toEqual([]);
    expect(useChatStore.getState().bySession[KEY]!.streaming).toBe(false);
    expect(useChatStore.getState().streamingByKey[KEY]).toBeFalsy();
  });

  it("do not add a session or a message for a conversation that is not open", () => {
    const before = useChatStore.getState().bySession;
    handleEngineEvents(
      [{ ...event("background_tasks", { tasks: [task("a")] }), sessionId: "closed" }],
      deps(),
    );
    expect(useChatStore.getState().bySession).toBe(before);
  });
});
