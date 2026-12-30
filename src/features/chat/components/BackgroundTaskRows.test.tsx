import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/lib/i18n";
import { ipc, type BackgroundTask } from "@/lib/ipc";
import { useBackgroundTasks } from "../background-tasks";
import { useChatStore } from "../store";
import { RunStatusStrip } from "./RunStatusStrip";

const actEnvironment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
actEnvironment.IS_REACT_ACT_ENVIRONMENT = true;

const START = new Date("2026-12-28T10:00:00Z").getTime();

let container: HTMLDivElement;
let root: Root;

function task(id: string, over: Partial<BackgroundTask> = {}): BackgroundTask {
  return { id, kind: "command", title: "", startedAt: START, ...over };
}

async function show(tasks: BackgroundTask[]) {
  await act(async () => {
    useBackgroundTasks.setState({
      byRun: tasks.length
        ? { "run-1": { runId: "run-1", engine: "claude", sessionId: "s-1", tasks } }
        : {},
    });
  });
}

async function click(el: Element) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

const pill = () => container.querySelector<HTMLButtonElement>('[role="tab"]');
const rows = () => [...container.querySelectorAll('[data-testid="run-status-background"] > li')];
const stopButton = (row: Element) => row.querySelector<HTMLButtonElement>("button")!;

beforeEach(async () => {
  vi.useFakeTimers({ now: START, toFake: ["Date", "setInterval", "clearInterval"] });
  localStorage.clear();
  await i18n.changeLanguage("zh");
  useChatStore.setState({ bySession: {} });
  useBackgroundTasks.setState({ byRun: {} });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(<RunStatusStrip sessionKey="claude/s-1" engine="claude" workspacePath="" />);
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("background tasks above the composer", () => {
  it("has a pill exactly while something runs, also in an idle conversation", async () => {
    expect(container.querySelector("[data-testid='run-status-strip']")).toBeNull();

    await show([task("a"), task("b")]);
    expect(pill()?.textContent).toContain("后台任务");
    expect(pill()?.textContent).toContain("2");

    await show([]);
    expect(container.querySelector("[data-testid='run-status-strip']")).toBeNull();
  });

  it("names every task by what is known about it", async () => {
    await show([
      task("a", { title: "Start the dev server", command: "npm run dev" }),
      task("b", { command: "ping -n 30 127.0.0.1" }),
      task("c", { kind: "agent", title: "Review the relay" }),
      task("d", { kind: "other" }),
    ]);
    await click(pill()!);
    const text = rows().map((row) => row.textContent);
    expect(text[0]).toContain("Start the dev server");
    expect(text[0]).toContain("npm run dev");
    expect(text[1]).toContain("ping -n 30 127.0.0.1");
    expect(text[2]).toContain("子代理");
    expect(text[2]).toContain("Review the relay");
    expect(text[3]).toContain("未命名的后台任务");
  });

  it("counts the time while the panel is open and stops when it closes", async () => {
    await show([task("a", { title: "serve" })]);
    expect(vi.getTimerCount()).toBe(0);
    await click(pill()!);
    expect(rows()[0].textContent).toContain("0s");
    await act(async () => void vi.advanceTimersByTime(65_000));
    expect(rows()[0].textContent).toContain("1m5s");
    await act(async () => void vi.advanceTimersByTime(2 * 3_600_000));
    expect(rows()[0].textContent).toContain("2h1m");

    await click(pill()!);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops one task and keeps the row until the engine reports it gone", async () => {
    let answer: (stopped: boolean) => void = () => {};
    const stop = vi
      .spyOn(ipc, "stopBackgroundTask")
      .mockReturnValue(new Promise((resolve) => (answer = resolve)));
    await show([task("a", { title: "first" }), task("b", { title: "second" })]);
    await click(pill()!);

    const button = stopButton(rows()[1]);
    expect(button.getAttribute("aria-label")).toBe("停止后台任务「second」");
    await click(button);
    expect(stop).toHaveBeenCalledExactlyOnceWith("run-1", "b");
    expect(button.textContent).toBe("正在停止…");
    expect(button.disabled).toBe(true);
    expect(stopButton(rows()[0]).disabled).toBe(false);

    // The engine's list arrives before its answer.
    await show([task("a", { title: "first" })]);
    await act(async () => answer(true));
    expect(rows()).toHaveLength(1);
    expect(rows()[0].textContent).toContain("first");
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it("shows a failed stop on its own row and clears it at the next try", async () => {
    const stop = vi
      .spyOn(ipc, "stopBackgroundTask")
      .mockRejectedValueOnce(new Error("the engine did not answer"))
      .mockResolvedValueOnce(true);
    await show([task("a", { title: "first" }), task("b", { title: "second" })]);
    await click(pill()!);
    await click(stopButton(rows()[0]));

    const alert = rows()[0].querySelector('[role="alert"]');
    expect(alert?.textContent).toBe("没有停掉：the engine did not answer");
    expect(rows()[1].querySelector('[role="alert"]')).toBeNull();
    expect(stopButton(rows()[0]).disabled).toBe(false);

    await click(stopButton(rows()[0]));
    expect(stop).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });
});
