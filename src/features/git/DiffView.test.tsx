import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ipcMock = vi.hoisted(() => ({
  gitDiff: vi.fn(),
  gitDiffImages: vi.fn(),
  gitScopeDiff: vi.fn(),
  gitScopeImages: vi.fn(),
  gitRepoRoot: vi.fn(),
}));
const chat = vi.hoisted(() => ({
  state: {
    active: { engine: "claude", sessionId: "s1", workspacePath: "/repo/app" } as { engine: string; sessionId: string | null; workspacePath: string } | null,
    drafts: {} as Record<string, string>,
    setDraft: vi.fn(),
  },
}));

vi.mock("@/lib/ipc", () => ({ ipc: ipcMock }));
vi.mock("@/features/chat/store", () => ({
  useChatStore: Object.assign(
    (selector: (state: typeof chat.state) => unknown) => selector(chat.state),
    { getState: () => chat.state },
  ),
}));
vi.mock("@/features/chat/center-surfaces", () => ({ dismissCenterSurfaces: vi.fn() }));
vi.mock("@/features/chat/focus-composer", () => ({ focusComposerWhenVisible: vi.fn() }));
vi.mock("@/features/chat/split/composer-bridge", () => ({ composerBridgeRef: { current: null } }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
// The lightbox pulls in the native browser/webview bridges; not part of this
// view's rendering contract.
vi.mock("@/components/base/image-lightbox", () => ({ ImageLightbox: () => null }));

import { DiffView } from "./DiffView";
import type { DiffTarget } from "./store";
import { commentRange } from "./DiffReview";
import { formatReviewMessage, useDiffComments, workspacePathOf } from "./diff-comments";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const status = { branch: "main", staged: [], unstaged: [], untracked: [] };

describe("DiffView image files", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.resetAllMocks();
  });

  async function render(target: DiffTarget) {
    ipcMock.gitRepoRoot.mockResolvedValue("/ws");
    act(() => {
      root.render(
        <DiffView workspacePath="/ws" target={target} status={status} onBack={() => {}} />,
      );
    });
    await act(async () => {});
  }

  it("renders both revisions for a changed image instead of patch text", async () => {
    ipcMock.gitDiffImages.mockResolvedValue({
      old: "data:image/png;base64,b2xk",
      new: "data:image/png;base64,bmV3",
    });
    await render({ file: "brand/logo.png", staged: false });
    expect(ipcMock.gitDiffImages).toHaveBeenCalledWith("/ws", "brand/logo.png", false);
    expect(ipcMock.gitDiff).not.toHaveBeenCalled();
    const sources = [...container.querySelectorAll("img")].map((img) => img.getAttribute("src"));
    expect(sources).toEqual(["data:image/png;base64,b2xk", "data:image/png;base64,bmV3"]);
    expect(container.textContent).toContain("git.imageBefore");
    expect(container.textContent).toContain("git.imageAfter");
  });

  it("shows one pane for an added image", async () => {
    ipcMock.gitDiffImages.mockResolvedValue({
      old: null,
      new: "data:image/webp;base64,bmV3",
    });
    await render({ file: "brand/hero.webp", staged: true });
    expect(container.querySelectorAll("img")).toHaveLength(1);
    expect(container.textContent).toContain("git.newFile");
    expect(container.textContent).not.toContain("git.imageBefore");
    expect(ipcMock.gitDiff).not.toHaveBeenCalled();
  });

  it("keeps rendering patch text for non-image files", async () => {
    ipcMock.gitDiff.mockResolvedValue("@@ -1 +1 @@\n-old\n+new");
    ipcMock.gitRepoRoot.mockResolvedValue("/ws");
    await render({ file: "src/app.ts", staged: false });
    expect(ipcMock.gitDiffImages).not.toHaveBeenCalled();
    expect(container.textContent).toContain("+new");
  });

  it("shows a file's change within a branch or one commit, and says which", async () => {
    const branch = { kind: "branch", base: "origin/main" } as const;
    const commit = { kind: "commit", sha: "0123456789abcdef", subject: "Fix" } as const;
    ipcMock.gitScopeDiff.mockImplementation(async (_ws, scope: { kind: string }) => `@@ -1 +1 @@\n+from the ${scope.kind}`);
    ipcMock.gitScopeImages.mockResolvedValue({ old: null, new: "data:image/png;base64,bmV3" });
    await render({ file: "src/app.ts", staged: false, scope: branch });
    expect(ipcMock.gitScopeDiff).toHaveBeenLastCalledWith("/ws", branch, "src/app.ts");
    expect(container.textContent).toContain("+from the branch");
    expect(container.textContent).toContain("review.scope.against");
    // Same file, another scope: the diff has to change with it.
    await render({ file: "src/app.ts", staged: false, scope: commit });
    expect(container.textContent).toContain("+from the commit");
    expect(container.textContent).toContain("review.scope.oneCommit");
    expect(container.textContent).not.toContain("git.unstaged");
    await render({ file: "logo.png", staged: false, scope: commit });
    expect(ipcMock.gitScopeImages).toHaveBeenCalledWith("/ws", commit, "logo.png");
    expect(container.querySelectorAll("img")).toHaveLength(1);
    expect(ipcMock.gitDiff).not.toHaveBeenCalled();
    expect(ipcMock.gitDiffImages).not.toHaveBeenCalled();
  });
});

describe("diff review comments", () => {
  it("maps repository paths into the workspace, including a repo subfolder", () => {
    expect(workspacePathOf("/repo", "/repo", "src/a.ts")).toBe("src/a.ts");
    expect(workspacePathOf("/repo", "/repo/app", "app/src/a.ts")).toBe("src/a.ts");
    expect(workspacePathOf("/repo", "/repo/app", "lib/b.ts")).toBeNull();
    // Prefix must end at a folder boundary.
    expect(workspacePathOf("/repo", "/repo/app", "app-two/c.ts")).toBeNull();
    // Windows: separators and drive-letter case differ between sources.
    expect(workspacePathOf("C:\\work\\repo", "c:/work/repo/app", "app/x.ts")).toBe("x.ts");
  });

  it("numbers a pick by new lines, or by old lines when only removed lines are picked", () => {
    const lines = [
      { text: "@@ -10,3 +10,3 @@", oldNo: null, newNo: null },
      { text: " keep", oldNo: 10, newNo: 10 },
      { text: "-old a", oldNo: 11, newNo: null },
      { text: "-old b", oldNo: 12, newNo: null },
      { text: "+new", oldNo: null, newNo: 11 },
    ];
    expect(commentRange(lines, [1, 4])).toEqual({ from: 10, to: 11, removed: false, quote: ["keep", "old a", "old b", "new"] });
    expect(commentRange(lines, [3, 2])).toEqual({ from: 11, to: 12, removed: true, quote: ["old a", "old b"] });
    expect(commentRange(lines, [0, 0])).toBeNull();
  });

  it("formats all comments as one instruction with clickable references", () => {
    const message = formatReviewMessage(
      [
        { id: "1", path: "src/a.ts", from: 3, to: 3, removed: false, quote: ["const x = 1"], text: " 改成常量 " },
        { id: "2", path: "src/b.ts", from: 7, to: 9, removed: true, quote: ["a", "b", "c"], text: "不要删" },
      ],
      "INTRO",
      "(REMOVED)",
    );
    expect(message).toBe(
      "INTRO\n\n./src/a.ts#L3\n> const x = 1\n\n改成常量\n\n---\n\n./src/b.ts#L7-L9 (REMOVED)\n> a\n> b\n> c\n\n不要删\n",
    );
  });

  describe("in the diff view", () => {
    let container: HTMLDivElement;
    let root: Root;

    beforeEach(() => {
      container = document.createElement("div");
      document.body.appendChild(container);
      root = createRoot(container);
      chat.state.drafts = {};
      chat.state.setDraft = vi.fn();
      chat.state.active = { engine: "claude", sessionId: "s1", workspacePath: "/repo/app" };
      useDiffComments.setState({ byWorkspace: {} });
      ipcMock.gitDiff.mockResolvedValue("@@ -1,2 +1,2 @@\n ctx\n-old\n+new");
      ipcMock.gitRepoRoot.mockResolvedValue("/repo");
    });

    afterEach(() => {
      act(() => root.unmount());
      container.remove();
      vi.resetAllMocks();
    });

    async function show(file: string) {
      act(() => {
        root.render(<DiffView workspacePath="/repo/app" target={{ file, staged: false }} status={status} onBack={() => {}} />);
      });
      await act(async () => {});
    }

    const commentButtons = () => [...container.querySelectorAll<HTMLButtonElement>('button[aria-label="git.commentOnLine"]')];
    const button = (label: string) =>
      [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === label)!;

    it("writes a comment on a line and sends the batch into the conversation draft", async () => {
      await show("app/src/a.ts");
      // ctx, -old, +new are commentable; the @@ header is not.
      expect(commentButtons()).toHaveLength(3);
      act(() => commentButtons()[2].click());
      const box = container.querySelector("textarea")!;
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "用 const");
        box.dispatchEvent(new Event("input", { bubbles: true }));
      });
      act(() => button("git.commentAdd").click());
      expect(useDiffComments.getState().byWorkspace["/repo/app"]).toMatchObject([
        { path: "src/a.ts", from: 2, to: 2, removed: false, quote: ["new"], text: "用 const" },
      ]);
      act(() => button("git.reviewSend").click());
      expect(chat.state.setDraft).toHaveBeenCalledWith(
        "claude/s1",
        "git.reviewIntro\n\n./src/a.ts#L2\n> new\n\n用 const\n",
      );
      expect(useDiffComments.getState().byWorkspace["/repo/app"]).toBeUndefined();
    });

    it("offers no comments on a file outside the workspace folder, and no send from another workspace", async () => {
      await show("other/b.ts");
      expect(commentButtons()).toHaveLength(0);
      useDiffComments.getState().add("/repo/app", { path: "src/a.ts", from: 1, to: 1, removed: false, quote: ["x"], text: "t" });
      chat.state.active = { engine: "claude", sessionId: "s2", workspacePath: "/elsewhere" };
      await show("app/src/a.ts");
      expect(container.textContent).toContain("git.reviewNoSession");
      expect(button("git.reviewSend").disabled).toBe(true);
    });
  });
});
