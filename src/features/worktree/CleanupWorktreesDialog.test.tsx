import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Workspace } from "@/lib/ipc";

const ipcMock = vi.hoisted(() => ({ gitWorktreeList: vi.fn(), gitStatus: vi.fn(), gitBranchMerged: vi.fn() }));
vi.mock("@/lib/ipc", async (original) => ({ ...(await original<typeof import("@/lib/ipc")>()), ipc: ipcMock }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string, o?: { count?: number }) => (o?.count !== undefined ? `${key}:${o.count}` : key) }),
}));
vi.mock("@/components/dialogs", () => ({ ModalShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }));

import { CleanupWorktreesDialog, cleanupState } from "./CleanupWorktreesDialog";
import { useWorktreeStore } from "./store";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const parent = { id: "p", path: "/repo", name: "repo", lastOpenedAt: null, sortOrder: null, groupId: null } as Workspace;
const wt = (id: string, branch: string): Workspace =>
  ({ ...parent, id, path: `/wt/${id}`, name: id, kind: "worktree", parentId: "p", meta: { worktree: { branch, baseRef: "main" } } }) as Workspace;

describe("cleanup rules", () => {
  it("offers only merged, clean, unlocked worktrees", () => {
    const clean = { uncommitted: 0, unpushed: 0, merged: true, locked: false };
    expect(cleanupState(clean)).toEqual({ safe: true });
    expect(cleanupState({ ...clean, uncommitted: 2 })).toEqual({ safe: false, reason: "uncommitted" });
    expect(cleanupState({ ...clean, locked: true })).toEqual({ safe: false, reason: "locked" });
    expect(cleanupState({ ...clean, merged: false })).toEqual({ safe: false, reason: "not_merged" });
    expect(cleanupState({ ...clean, merged: false, unpushed: 3 })).toEqual({ safe: false, reason: "unpushed" });
    expect(cleanupState({ ...clean, merged: null })).toEqual({ safe: false, reason: "unknown" });
  });
});

describe("CleanupWorktreesDialog", () => {
  let container: HTMLDivElement;
  let root: Root;
  const remove = vi.fn();
  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    useWorktreeStore.setState({ remove });
    ipcMock.gitWorktreeList.mockResolvedValue([]);
    ipcMock.gitStatus.mockImplementation(async (path: string) => ({
      branch: "x",
      staged: [],
      unstaged: path.endsWith("dirty") ? [{ path: "a.ts", status: "M" }] : [],
      untracked: [],
    }));
    ipcMock.gitBranchMerged.mockResolvedValue(true);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.clearAllMocks();
  });

  it("preselects the safe worktrees and removes only those", async () => {
    const onClose = vi.fn();
    await act(async () =>
      root.render(<CleanupWorktreesDialog parent={parent} worktrees={[wt("done", "feat/done"), wt("dirty", "feat/dirty")]} onClose={onClose} />),
    );
    const boxes = [...container.querySelectorAll<HTMLInputElement>("input[type=checkbox]")];
    expect(boxes[0].checked).toBe(true);
    expect(boxes[1].checked).toBe(false);
    expect(boxes[1].disabled).toBe(true);
    expect(container.textContent).toContain("worktree.cleanupReason.uncommitted");
    const submit = [...container.querySelectorAll("button")].find((b) => b.textContent === "worktree.cleanupSubmit:1")!;
    await act(async () => submit.click());
    expect(remove).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledWith({ workspaceId: "done", worktreePath: "/wt/done", repoPath: "/repo", branch: "feat/done", deleteBranch: true });
    expect(ipcMock.gitBranchMerged).toHaveBeenCalledWith("/repo", "feat/done", "main");
    expect(onClose).toHaveBeenCalled();
  });
});
