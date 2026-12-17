import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/lib/i18n";
import { ipc, type SessionMeta } from "@/lib/ipc";
import { ArchivedSessionsSection } from "./ArchivedSessionsSection";

vi.mock("@/lib/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ipc")>()),
  ipc: {
    listArchivedSessions: vi.fn(),
    restoreSession: vi.fn(async () => {}),
    deleteSession: vi.fn(async () => {}),
    deleteRemoteSession: vi.fn(async () => {}),
  },
}));
vi.mock("@/lib/events", () => ({ listenSessionsChanged: vi.fn(async () => () => {}) }));
vi.mock("@/features/chat/store", () => ({
  useChatStore: (selector: (state: { workspaces: unknown[] }) => unknown) =>
    selector({ workspaces: [{ id: "w1", path: "/ws/a", name: "项目 A" }] }),
}));
// The real dialog is a react-aria modal; what matters here is the message,
// the confirm label and the two answers.
vi.mock("@/components/dialogs", () => ({
  ConfirmDialog: ({
    message,
    confirmLabel,
    onConfirm,
    onCancel,
  }: {
    message: string;
    confirmLabel?: string;
    onConfirm: () => void;
    onCancel: () => void;
  }) => (
    <div role="dialog">
      <p>{message}</p>
      <button type="button" onClick={onCancel}>
        cancel
      </button>
      <button type="button" onClick={onConfirm}>
        {confirmLabel ?? "confirm"}
      </button>
    </div>
  ),
}));

const actEnvironment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
actEnvironment.IS_REACT_ACT_ENVIRONMENT = true;

function meta(sessionId: string, title: string, extra: Partial<SessionMeta> = {}): SessionMeta {
  return {
    engine: "claude",
    sessionId,
    workspacePath: "/ws/a",
    filePath: `/x/${sessionId}.jsonl`,
    fileSize: 1,
    fileMtimeMs: 1,
    title,
    preview: "",
    createdAt: null,
    updatedAt: null,
    messageCount: 1,
    pinned: false,
    customTitle: null,
    ...extra,
  };
}

const ALPHA = meta("s-1", "第一个会话");
const BETA = meta("s-2", "第二个会话", { engine: "codex" });
const REMOTE = meta("s-3", "远端会话", { remote: true, remotePath: "/home/u/.claude/s-3.jsonl" });

let archived: SessionMeta[];
let container: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  await i18n.changeLanguage("zh");
  archived = [ALPHA, BETA, REMOTE];
  vi.mocked(ipc.listArchivedSessions).mockReset().mockImplementation(async () => archived);
  vi.mocked(ipc.restoreSession).mockReset().mockImplementation(async (engine, sessionId) => {
    archived = archived.filter((s) => !(s.engine === engine && s.sessionId === sessionId));
  });
  vi.mocked(ipc.deleteSession).mockReset().mockImplementation(async (engine, sessionId) => {
    archived = archived.filter((s) => !(s.engine === engine && s.sessionId === sessionId));
  });
  vi.mocked(ipc.deleteRemoteSession).mockReset().mockResolvedValue(undefined);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root.render(<ArchivedSessionsSection />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

function checkbox(label: string): HTMLInputElement {
  const input = container.querySelector<HTMLInputElement>(`input[type="checkbox"][aria-label="${label}"]`);
  if (!input) throw new Error(`no checkbox ${label}`);
  return input;
}

function selectAll(): HTMLInputElement {
  const label = [...container.querySelectorAll("label")].find((el) => el.textContent === "全选");
  const input = label?.querySelector<HTMLInputElement>('input[type="checkbox"]');
  if (!input) throw new Error("no select-all checkbox");
  return input;
}

function button(text: string): HTMLButtonElement {
  const match = [...container.querySelectorAll<HTMLButtonElement>("button")].find((el) => el.textContent?.trim() === text);
  if (!match) throw new Error(`no button ${text}`);
  return match;
}

async function click(element: HTMLElement) {
  await act(async () => element.click());
}

describe("archived sessions multi-select", () => {
  it("ticks rows one by one or all at once and enables the bulk actions only with a selection", async () => {
    expect(button("取消归档所选").disabled).toBe(true);
    expect(button("删除所选").disabled).toBe(true);

    await click(checkbox("选择「第二个会话」"));
    expect(container.textContent).toContain("已选 1 个");
    expect(button("删除所选").disabled).toBe(false);
    expect(selectAll().checked).toBe(false);

    await click(selectAll());
    expect(container.textContent).toContain("已选 3 个");
    expect(selectAll().checked).toBe(true);
    await click(selectAll());
    expect(container.textContent).not.toContain("已选");
    expect(button("取消归档所选").disabled).toBe(true);
  });

  it("unarchives the selection one by one through the single-row call", async () => {
    await click(checkbox("选择「第一个会话」"));
    await click(checkbox("选择「远端会话」"));
    await click(button("取消归档所选"));
    expect(vi.mocked(ipc.restoreSession).mock.calls).toEqual([
      ["claude", "s-1"],
      ["claude", "s-3"],
    ]);
    expect(container.textContent).not.toContain("第一个会话");
    expect(container.textContent).toContain("第二个会话");
    expect(container.textContent).not.toContain("已选");
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it("confirms with the count and the real consequence before deleting, and cancelling deletes nothing", async () => {
    await click(selectAll());
    await click(button("删除所选"));
    const dialog = container.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain("所选的 3 个会话");
    expect(dialog.textContent).toContain("原生会话文件都会被删除");
    expect(dialog.textContent).toContain("无法恢复");

    await click([...dialog.querySelectorAll("button")].find((el) => el.textContent === "cancel")!);
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(ipc.deleteSession).not.toHaveBeenCalled();
    expect(ipc.deleteRemoteSession).not.toHaveBeenCalled();
  });

  it("deletes each selected row the way its own 删除 does, local and remote", async () => {
    await click(selectAll());
    await click(button("删除所选"));
    const dialog = container.querySelector('[role="dialog"]')!;
    await click([...dialog.querySelectorAll("button")].find((el) => el.textContent === "删除所选")!);
    expect(vi.mocked(ipc.deleteSession).mock.calls).toEqual([
      ["claude", "s-1"],
      ["codex", "s-2"],
    ]);
    // A remote row goes through the remote delete, then loses its archive marker.
    expect(ipc.deleteRemoteSession).toHaveBeenCalledWith("/ws/a", "claude", "s-3", "/home/u/.claude/s-3.jsonl");
    expect(ipc.restoreSession).toHaveBeenCalledWith("claude", "s-3");
  });

  it("sums up partial failures and keeps the failed rows ticked for a retry", async () => {
    vi.mocked(ipc.deleteSession).mockImplementation(async (engine, sessionId) => {
      if (sessionId === "s-2") throw new Error("会话正在运行");
      archived = archived.filter((s) => !(s.engine === engine && s.sessionId === sessionId));
    });
    await click(checkbox("选择「第一个会话」"));
    await click(checkbox("选择「第二个会话」"));
    await click(button("删除所选"));
    expect(container.querySelector('[role="dialog"]')!.textContent).toContain("所选的 2 个会话");
    await click([...container.querySelector('[role="dialog"]')!.querySelectorAll("button")].find((el) => el.textContent === "删除所选")!);

    // Both were tried; the failure did not stop the rest.
    expect(vi.mocked(ipc.deleteSession).mock.calls).toEqual([
      ["claude", "s-1"],
      ["codex", "s-2"],
    ]);
    const alert = container.querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain("1 个已删除，1 个失败：「第二个会话」：会话正在运行");
    expect(container.textContent).not.toContain("第一个会话");
    expect(checkbox("选择「第二个会话」").checked).toBe(true);
    expect(container.textContent).toContain("已选 1 个");
  });

  it("keeps the single-row actions as they were", async () => {
    const row = checkbox("选择「第二个会话」").closest<HTMLElement>('[class*="min-h-[60px]"]')!;
    await click([...row.querySelectorAll<HTMLButtonElement>("button")].find((el) => el.textContent?.trim() === "恢复")!);
    expect(ipc.restoreSession).toHaveBeenCalledExactlyOnceWith("codex", "s-2");
  });
});
