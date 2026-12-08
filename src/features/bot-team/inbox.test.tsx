import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ipcMock = vi.hoisted(() => ({ botInbox: vi.fn(), botInboxMark: vi.fn() }));
vi.mock("@/lib/ipc", () => ({ ipc: ipcMock }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string, options?: { count?: number }) => (options?.count !== undefined ? `${key}:${options.count}` : key) }),
}));
vi.mock("@/features/chat/components/Markdown", () => ({ default: ({ text }: { text: string }) => <div data-testid="md">{text}</div> }));
vi.mock("@/features/bots/bot-store", () => ({
  useBotStore: (selector: (s: { bots: { id: string; name: string }[] }) => unknown) => selector({ bots: [{ id: "b1", name: "巡检员" }] }),
}));

import { InboxView } from "./components/InboxView";
import { useInboxStore } from "./inbox";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const run = (id: string, read: boolean, output = "结果") => ({
  run: { id, routineId: "r1", botId: "b1", trigger: "schedule" as const, startedAt: 1, finishedAt: 2, status: "ok" as const, output, read },
  routineName: "每日巡检",
});

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  useInboxStore.setState({ items: [], loaded: false, error: null });
  ipcMock.botInbox.mockResolvedValue([run("a", false, "发现 1 个问题"), run("b", true)]);
  ipcMock.botInboxMark.mockResolvedValue(undefined);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.clearAllMocks();
});

const button = (text: string) => [...container.querySelectorAll("button")].find((b) => b.textContent?.includes(text))!;

describe("bot team inbox", () => {
  it("shows unread runs first, and opening one marks it read", async () => {
    await act(async () => root.render(<InboxView />));
    const rows = () => container.querySelectorAll("li");
    expect(rows()).toHaveLength(1);
    expect(container.textContent).toContain("巡检员 · 每日巡检");
    expect(button("botTeam.inboxUnread").textContent).toBe("botTeam.inboxUnread:1");
    await act(async () => (rows()[0].querySelector("button") as HTMLButtonElement).click());
    expect(container.querySelector("[data-testid=md]")?.textContent).toBe("发现 1 个问题");
    expect(ipcMock.botInboxMark).toHaveBeenCalledWith([{ routineId: "r1", runId: "a" }], true);
    expect(useInboxStore.getState().items.every((i) => i.run.read)).toBe(true);
    await act(async () => button("botTeam.inboxAll").click());
    expect(rows()).toHaveLength(2);
  });

  it("marks everything read in one call", async () => {
    ipcMock.botInbox.mockResolvedValue([run("a", false), run("c", false)]);
    await act(async () => root.render(<InboxView />));
    await act(async () => button("botTeam.inboxMarkAllRead").click());
    expect(ipcMock.botInboxMark).toHaveBeenCalledWith(
      [{ routineId: "r1", runId: "a" }, { routineId: "r1", runId: "c" }],
      true,
    );
    expect(container.textContent).toContain("botTeam.inboxEmptyUnread");
  });
});
