import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/lib/i18n";
import { ipc, type CodexGoal } from "@/lib/ipc";
import { useCodexGoals } from "../codex-goal";
import { useChatStore, type ActiveSession } from "../store";
import { EMPTY_SESSION } from "../store/stream";
import { GoalStrip } from "./GoalStrip";

vi.mock("@/lib/ipc", async (original) => ({
  ...(await original<typeof import("@/lib/ipc")>()),
  ipc: { changeCodexGoal: vi.fn(async () => {}) },
}));
vi.mock("@/lib/events", () => ({
  listenEngineEvents: vi.fn(async () => () => {}),
  listenSessionsChanged: vi.fn(async () => () => {}),
  listenComputerUseEscape: vi.fn(async () => () => {}),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const TAB: ActiveSession = { engine: "codex", sessionId: "s-1", workspacePath: "/tmp/ws" };
const KEY = "codex/s-1";
const send = vi.fn(async () => {});
const queueMessage = vi.fn();
const onFormClosed = vi.fn();

let container: HTMLDivElement;
let root: Root;

const render = (active: ActiveSession | null = TAB, noEnabledEngines = false) =>
  act(async () => {
    root.render(
      <GoalStrip active={active} noEnabledEngines={noEnabledEngines} onFormClosed={onFormClosed} />,
    );
  });
const strip = () => container.querySelector<HTMLElement>('[role="group"]');
const said = () => strip()?.querySelectorAll("p")[1]?.textContent;
const buttons = () =>
  [...container.querySelectorAll("button")].map((b) => b.getAttribute("aria-label") ?? b.textContent);
const button = (name: string) =>
  [...container.querySelectorAll("button")].find(
    (b) => (b.getAttribute("aria-label") ?? b.textContent) === name,
  )!;
const click = (name: string) => act(async () => button(name).click());
const objective = () => container.querySelector("textarea")!;
const limit = () => container.querySelector("input")!;
const type = (field: HTMLTextAreaElement | HTMLInputElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
const press = (field: HTMLElement, init: KeyboardEventInit) =>
  act(async () => {
    field.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
  });

const goal = (fields: Partial<CodexGoal> = {}): CodexGoal => ({
  objective: "把所有测试跑通",
  status: "active",
  tokenBudget: null,
  tokensUsed: 12_300,
  timeUsedSeconds: 80,
  rounds: 2,
  createdAt: 7,
  ...fields,
});
/** `run`: whether a run has it open right now. */
const set = (fields: Partial<CodexGoal> | null, run = false) =>
  act(async () =>
    useCodexGoals.setState({
      byKey: fields ? { [KEY]: goal(fields) } : {},
      runs: { [KEY]: { id: "run-1", over: !run } },
    }),
  );
const chat = (streaming: boolean, lastUser = "hi", queue: object[] = []) =>
  act(async () =>
    useChatStore.setState({
      streamingByKey: streaming ? { [KEY]: true } : {},
      bySession: {
        [KEY]: {
          ...EMPTY_SESSION,
          messages: [
            { seq: 1, role: "user", text: lastUser, ts: null },
            { seq: 2, role: "assistant", text: "…", ts: null },
          ],
          queue: queue as never,
        },
      },
    }),
  );

beforeEach(async () => {
  await i18n.changeLanguage("zh");
  vi.clearAllMocks();
  useCodexGoals.setState({ byKey: {}, runs: {}, forms: {} });
  useChatStore.setState({ send, queueMessage, engines: [], permission: "auto" });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await chat(false);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe("the goal above the composer", () => {
  it("shows only in the conversation that has one", async () => {
    await render();
    expect(strip()).toBeNull();
    await set({});
    expect(strip()?.textContent).toContain("把所有测试跑通");
    await render({ ...TAB, sessionId: "s-2" });
    expect(strip()).toBeNull();
    await render({ ...TAB, engine: "claude" });
    expect(strip()).toBeNull();
    await render(null);
    expect(strip()).toBeNull();
  });

  it.each([
    ["running", {}, true, "进行中 · 第 3 轮 · 1m20s · 12.3k tokens", ["暂停", "修改目标", "清除目标"]],
    ["pausing", { status: "paused" }, true, "做完这一轮就停 · 第 3 轮", ["继续", "修改目标", "清除目标"]],
    ["cut off", {}, false, "上次没跑完 · 共 2 轮", ["继续", "修改目标", "清除目标"]],
    ["paused", { status: "paused" }, false, "已暂停 · 共 2 轮", ["继续", "修改目标", "清除目标"]],
    ["out of tokens", { status: "budgetLimited", tokenBudget: 10_000 }, false, "12.3k / 10k tokens", ["提高上限", "修改目标", "清除目标"]],
    ["met", { status: "complete" }, false, "已完成 · 共 2 轮", ["关闭"]],
  ] as const)("says where one stands that is %s", async (_state, fields, run, text, offered) => {
    await render();
    await chat(run);
    await set(fields, run);
    expect(said()).toContain(text);
    expect(buttons()).toEqual([...offered]);
  });

  it("leaves out what is not known yet", async () => {
    await render();
    await set({ status: "paused", rounds: 0, tokensUsed: 0, timeUsedSeconds: 0 });
    expect(said()).toBe("已暂停");
  });

  it("pauses, continues and closes", async () => {
    await render();
    await chat(true, "/goal 把所有测试跑通");
    await set({}, true);
    await click("暂停");
    expect(ipc.changeCodexGoal).toHaveBeenLastCalledWith("s-1", { action: "pause" });
    await set({ status: "paused" }, true);
    await click("继续");
    expect(ipc.changeCodexGoal).toHaveBeenLastCalledWith("s-1", { action: "resume" });
    expect(send).not.toHaveBeenCalled();

    await chat(false);
    await set({ status: "paused" });
    await click("继续");
    expect(send).toHaveBeenCalledWith("/goal resume", [], { goal: { action: "resume" } }, TAB);
    await click("清除目标");
    expect(ipc.changeCodexGoal).toHaveBeenLastCalledWith("s-1", { action: "clear" });
  });

  it("lines up behind an ordinary turn, once", async () => {
    await render();
    await chat(true, "看看这个文件");
    await set({ status: "paused", pausedBy: "message" });
    await click("继续");
    expect(queueMessage).toHaveBeenCalledWith("/goal resume", [], { goal: { action: "resume" } }, TAB);
    await chat(true, "看看这个文件", [
      { id: "q", text: "/goal resume", images: [], queuedAt: 0, goal: { action: "resume" } },
    ]);
    expect(button("继续").disabled).toBe(true);
    expect(button("修改目标").disabled).toBe(false);
  });

  it("offers nothing between the send and Codex's first word about it", async () => {
    await render();
    await set({ status: "paused" });
    await chat(true, "/goal resume");
    expect(said()).toContain("正在开始…");
    expect([...container.querySelectorAll("button")].every((b) => b.disabled)).toBe(true);
    await set({}, true);
    expect(said()).toContain("进行中");
    expect(button("暂停").disabled).toBe(false);
  });

  it("takes one click at a time", async () => {
    let finish = () => {};
    vi.mocked(ipc.changeCodexGoal).mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    await render();
    await set({ status: "paused" });
    await click("清除目标");
    expect([...container.querySelectorAll("button")].every((b) => b.disabled)).toBe(true);
    await act(async () => finish());
    expect(button("继续").disabled).toBe(false);
  });

  it("cannot go on without an enabled CLI, but can still be dropped", async () => {
    await render(TAB, true);
    await set({ status: "paused" });
    expect(button("继续").disabled).toBe(true);
    expect(button("清除目标").disabled).toBe(false);
  });
});

describe("its form", () => {
  /** The keyboard follows a frame after the form. */
  const frame = () => act(() => new Promise<void>((done) => requestAnimationFrame(() => done())));
  const open = async (focus: "objective" | "limit" = "objective") => {
    await act(async () => (await import("../codex-goal")).openGoalForm(KEY, focus));
    await frame();
  };

  it("sets a goal with a limit, from the keyboard", async () => {
    await render();
    await open();
    expect(document.activeElement).toBe(objective());
    expect(button("开始").disabled).toBe(true);
    await type(objective(), "  把所有测试跑通\n不要改接口 ");
    await type(limit(), "200k");
    // Enter ends a line there; with Ctrl it starts the goal.
    await press(objective(), { key: "Enter" });
    expect(send).not.toHaveBeenCalled();
    await press(objective(), { key: "Enter", ctrlKey: true });
    expect(send).toHaveBeenCalledWith(
      "/goal 把所有测试跑通\n不要改接口",
      [],
      { goal: { action: "start", objective: "把所有测试跑通\n不要改接口", tokenBudget: 200_000 } },
      TAB,
    );
    expect(strip()).toBeNull();
    expect(onFormClosed).toHaveBeenCalledTimes(1);
  });

  it("takes only what Codex would take", async () => {
    await render();
    await open();
    await type(objective(), "目".repeat(4001));
    expect(button("开始").disabled).toBe(true);
    expect(strip()?.textContent).toContain("最多 4000 字");
    await type(objective(), "ok");
    await type(limit(), "很多");
    expect(button("开始").disabled).toBe(true);
    expect(strip()?.textContent).toContain("填数字");
    await press(limit(), { key: "Enter" });
    expect(send).not.toHaveBeenCalled();
    await type(limit(), "");
    await press(limit(), { key: "Enter" });
    expect(send).toHaveBeenCalledWith("/goal ok", [], { goal: { action: "start", objective: "ok", tokenBudget: null } }, TAB);
  });

  it("stays open with the text when the goal cannot start", async () => {
    useChatStore.setState({ permission: "plan" });
    await render();
    await open();
    await type(objective(), "ship it");
    await click("开始");
    expect(send).not.toHaveBeenCalled();
    expect(objective().value).toBe("ship it");
    expect(useChatStore.getState().bySession[KEY].error).toContain("计划模式");
  });

  it("raises the limit and goes on", async () => {
    await render();
    await set({ status: "budgetLimited", tokenBudget: 10_000 });
    await click("提高上限");
    await frame();
    expect(document.activeElement).toBe(limit());
    expect(limit().value).toBe("10000");
    // Codex would stop it at once.
    expect(button("保存并继续").disabled).toBe(true);
    expect(strip()?.textContent).toContain("要大于已经用掉的 12.3k");
    await type(limit(), "50000");
    await click("保存并继续");
    expect(ipc.changeCodexGoal).toHaveBeenCalledWith("s-1", { action: "edit", objective: null, tokenBudget: 50_000 });
    expect(send).toHaveBeenCalledWith("/goal resume", [], { goal: { action: "resume" } }, TAB);
  });

  it("can save without going on, and keeps the text when that fails", async () => {
    vi.mocked(ipc.changeCodexGoal).mockRejectedValueOnce("CCGUI_GOAL_GONE");
    await render();
    await set({ status: "paused" });
    await click("修改目标");
    await type(objective(), "快一点");
    await click("保存");
    expect(objective().value).toBe("快一点");
    expect(useChatStore.getState().bySession[KEY].error).toContain("没有目标");
    await click("保存");
    expect(strip()?.querySelector("textarea")).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });

  it("only saves while the goal is being worked on", async () => {
    await render();
    await set({}, true);
    await chat(true);
    await click("修改目标");
    expect(buttons()).toEqual(["取消", "保存"]);
    await type(objective(), "快一点");
    await click("保存");
    expect(ipc.changeCodexGoal).toHaveBeenCalledWith("s-1", { action: "edit", objective: "快一点", tokenBudget: null });
    expect(send).not.toHaveBeenCalled();
  });

  it("closes on Escape, but not on one that only ends an IME word", async () => {
    await render();
    await open();
    await type(objective(), "ship");
    await press(objective(), { key: "Escape", isComposing: true });
    expect(objective().value).toBe("ship");
    await press(objective(), { key: "Escape" });
    expect(strip()).toBeNull();
    expect(onFormClosed).toHaveBeenCalledTimes(1);
  });

  it("keeps its text for a look at another conversation, without grabbing the keyboard", async () => {
    await render();
    await open();
    await type(objective(), "half a thought");
    await render({ ...TAB, sessionId: "s-2" });
    expect(strip()).toBeNull();
    (document.activeElement as HTMLElement | null)?.blur();
    await render();
    await frame();
    expect(objective().value).toBe("half a thought");
    expect(document.activeElement).not.toBe(objective());
  });
});
