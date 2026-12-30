import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/lib/i18n";
import type { EngineInfo, GitCommitInfo } from "@/lib/ipc";
import type { MergedFinding } from "./review-core";

const ipc = vi.hoisted(() => ({
  gitBranches: vi.fn(),
  gitCommits: vi.fn(),
  gitReviewBase: vi.fn(),
}));
const engines = vi.hoisted(() => ({ list: [] as EngineInfo[] }));
const openFile = vi.hoisted(() => vi.fn(async () => {}));
const startReview = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("@/lib/ipc", () => ({ ipc }));
vi.mock("@/features/bot-team/agent-run", () => ({ runBotTurn: vi.fn() }));
vi.mock("@/features/chat/store", () => ({
  useChatStore: (selector: (state: { engines: EngineInfo[] }) => unknown) => selector({ engines: engines.list }),
}));
vi.mock("@/features/files/store", () => ({
  joinPath: (dir: string, name: string) => `${dir}/${name}`,
  useFilesStore: { getState: () => ({ openFile }) },
}));
vi.mock("./review-runner", async (original) => ({
  ...(await original<typeof import("./review-runner")>()),
  startReview,
}));

import { useGitStore } from "@/features/git/store";
import { ReviewPane } from "./ReviewPane";
import { useReviewStore, type ReviewRun } from "./review-runner";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
// jsdom lacks CSS.escape, which react-aria's listbox calls when a Select opens.
if (typeof window.CSS?.escape !== "function") {
  window.CSS = { ...window.CSS, escape: (value: string) => value } as typeof CSS;
}

const WS = "/repo";
const MAIN = { kind: "branch", base: "origin/main" } as const;
const commits: GitCommitInfo[] = [
  { sha: "aaaaaaa111", subject: "Newest", author: "Ada", time: Date.now() - 120_000 },
  { sha: "bbbbbbb222", subject: "修复登录", author: "Bob", time: Date.now() - 7_200_000 },
];

let container: HTMLDivElement;
let root: Root;

const settle = (ms = 0) => act(async () => new Promise((resolve) => setTimeout(resolve, ms)));
const render = async () => {
  await act(async () => root.render(<ReviewPane workspacePath={WS} onBack={() => {}} />));
};
const press = async (el: Element | undefined) => {
  if (!el) throw new Error("nothing to press");
  await act(async () => {
    for (const type of ["pointerdown", "mousedown", "mouseup", "click"]) {
      el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true }));
    }
  });
};
const button = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => b.getAttribute("aria-label") === name || b.textContent === name,
  );
/** The trigger whose label starts with `name`, whatever is picked in it. */
const picker = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.getAttribute("aria-label")?.startsWith(name));
const pickKind = async (name: string) => {
  await press(container.querySelector('button[aria-haspopup="listbox"]')!);
  await press([...document.querySelectorAll('[role="option"]')].find((o) => o.textContent === name));
  await settle();
};
const rows = () => [...document.querySelectorAll('[role="dialog"] button')].map((b) => b.textContent);
const type = async (text: string) => {
  const input = document.querySelector<HTMLInputElement>('[role="dialog"] input')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

beforeEach(async () => {
  await i18n.changeLanguage("zh");
  vi.clearAllMocks();
  engines.list = [
    { id: "claude", available: true, enabled: true, supportsImages: true, supportsToolConstraints: true, permissions: [] },
  ];
  ipc.gitReviewBase.mockResolvedValue("origin/main");
  ipc.gitCommits.mockResolvedValue(commits);
  ipc.gitBranches.mockResolvedValue([
    { name: "feature", isRemote: false },
    { name: "release/1.0", isRemote: false },
    { name: "origin/main", isRemote: true },
  ]);
  useReviewStore.setState({ runs: {}, choices: {} });
  useGitStore.setState({
    diffView: null,
    branchesByWorkspace: {},
    statusByWorkspace: { [WS]: { branch: "feature", staged: [], unstaged: [], untracked: [] } },
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe("choosing what to review", () => {
  it("covers the uncommitted changes unless told otherwise", async () => {
    await render();
    expect(container.textContent).toContain("已暂存、未暂存和未跟踪的文件");
    await press(button("开始审查"));
    expect(startReview).toHaveBeenCalledExactlyOnceWith({ workspacePath: WS, engines: engines.list, scope: { kind: "uncommitted" } });
    // Nobody asked for a branch or a commit yet.
    expect(ipc.gitReviewBase).not.toHaveBeenCalled();
    expect(ipc.gitCommits).not.toHaveBeenCalled();
  });

  it("compares the branch with origin's default until another is picked", async () => {
    await render();
    await pickKind("整个分支");
    expect(container.textContent).toContain("从 origin/main 分出来以后的全部改动，含还没提交的");
    await press(picker("选择对比分支"));
    await settle();
    // Not the checked-out branch: compared with itself it has no commits.
    expect(rows()).toEqual(["release/1.0", "origin/main"]);
    await type("REL");
    expect(rows()).toEqual(["release/1.0"]);
    await type("nothing like it");
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("无匹配分支");
    await type("");
    await press(button("release/1.0"));
    await press(button("开始审查"));
    expect(startReview).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ scope: { kind: "branch", base: "release/1.0" } }),
    );
  });

  it("cannot start before there is a branch to compare with", async () => {
    ipc.gitReviewBase.mockResolvedValue(null);
    await render();
    await pickKind("整个分支");
    expect(button("开始审查")!.disabled).toBe(true);
    expect(container.textContent).toContain("选一个对比的分支");
    await press(picker("选择对比分支"));
    await settle();
    await press(button("origin/main"));
    expect(button("开始审查")!.disabled).toBe(false);
  });

  it("keeps a branch picked while the default was still being looked up", async () => {
    let answer = (_base: string) => {};
    ipc.gitReviewBase.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    await render();
    await pickKind("整个分支");
    await press(picker("选择对比分支"));
    await settle();
    await press(button("release/1.0"));
    await act(async () => answer("origin/main"));
    expect(picker("选择对比分支")!.textContent).toBe("对比 release/1.0");
  });

  it("starts from the newest commit and searches the rest", async () => {
    await render();
    await pickKind("某一次提交");
    expect(picker("选择提交")!.textContent).toBe("aaaaaaa Newest");
    await press(picker("选择提交"));
    await settle();
    expect(rows()).toEqual(["Newestaaaaaaa · Ada · 2分钟", "修复登录bbbbbbb · Bob · 2小时"]);
    ipc.gitCommits.mockClear();
    ipc.gitCommits.mockResolvedValue([commits[1]]);
    for (const text of ["登", "登录", " 登录 "]) await type(text);
    await settle(260);
    // One question for the finished text, not one per key.
    expect(ipc.gitCommits.mock.calls).toEqual([[WS, "登录"]]);
    expect(rows()).toEqual(["修复登录bbbbbbb · Bob · 2小时"]);
    ipc.gitCommits.mockResolvedValue([]);
    await type("zzz");
    await settle(260);
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("无匹配提交");
    ipc.gitCommits.mockResolvedValue([commits[1]]);
    await type("登录");
    await settle(260);
    await press(document.querySelectorAll('[role="dialog"] button')[0]);
    expect(picker("选择提交")!.textContent).toBe("bbbbbbb 修复登录");
    await press(button("开始审查"));
    expect(startReview).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ scope: { kind: "commit", sha: "bbbbbbb222", subject: "修复登录" } }),
    );
  });

  it("shows why the commits cannot be read, and that a new repository has none", async () => {
    ipc.gitCommits.mockRejectedValue("repository is locked");
    await render();
    await pickKind("某一次提交");
    expect(button("开始审查")!.disabled).toBe(true);
    await press(picker("选择提交"));
    await settle();
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("repository is locked");
    ipc.gitCommits.mockResolvedValue([]);
    await type("x");
    await type("");
    await settle();
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("这个仓库还没有提交");
  });

  it("is fixed while a review runs", async () => {
    useReviewStore.setState({ runs: { [WS]: finished({ phase: "reviewing", verdict: null }) }, choices: { [WS]: { kind: "branch", base: "origin/main", commit: null } } });
    await render();
    expect(container.querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"]')!.disabled).toBe(true);
    expect(picker("选择对比分支")!.disabled).toBe(true);
  });
});

function finding(over: Partial<MergedFinding> = {}): MergedFinding {
  return {
    id: "f1",
    severity: "P1",
    finalSeverity: "P1",
    file: "src/cart.js",
    line: 3,
    title: "Off by one",
    trigger: "any non-empty cart",
    evidence: [{ file: "src/cart.js", line: 3, quote: "i <= items.length" }],
    suggestion: "use <",
    reporters: ["Claude"],
    verified: true,
    preExisting: false,
    decision: "adopt",
    decisionReason: "",
    ...over,
  };
}

function finished(over: Partial<ReviewRun> = {}): ReviewRun {
  return {
    id: "rv1",
    workspacePath: WS,
    scope: MAIN,
    phase: "done",
    depth: "light",
    files: ["src/cart.js"],
    targets: { "src/cart.js": { file: "app/src/cart.js", staged: false, scope: MAIN, fromReview: true } },
    reviewers: [{ engine: "claude", label: "Claude", status: "done", findings: 1 }],
    judge: null,
    findings: [finding()],
    verdict: { verdict: "fix", rules: ["must-fix-present"] },
    startedAt: 1,
    ...over,
  };
}

describe("a finished review", () => {
  const show = async (over: Partial<ReviewRun> = {}) => {
    await act(async () => useReviewStore.setState({ runs: { [WS]: finished(over) } }));
    await render();
  };

  it("says what it covered, whatever is chosen for the next one", async () => {
    await show();
    expect(container.textContent).toContain("审查完成 · 对比 origin/main · 1 个文件");
    expect(container.textContent).toContain("修完再合并");
    await show({ scope: { kind: "commit", sha: "0123456789", subject: "x" }, verdict: { verdict: "pass", rules: ["no-must-fix"] } });
    expect(container.textContent).toContain("审查完成 · 提交 0123456 · 1 个文件");
    expect(container.textContent).toContain("这次提交没有大问题");
    await show({ scope: { kind: "uncommitted" }, verdict: { verdict: "reject", rules: ["p0-not-refuted"] } });
    expect(container.textContent).toContain("审查完成 · 未提交的改动 · 1 个文件");
    expect(container.textContent).toContain("不建议提交");
    await show({ verdict: { verdict: "failed", rules: ["no-reviewer-succeeded"] } });
    expect(container.textContent).toContain("没有审查员成功完成");
  });

  it("opens a finding in the diff that was reviewed", async () => {
    await show();
    await press(button("src/cart.js:3"));
    expect(useGitStore.getState().diffView).toEqual({
      workspacePath: WS,
      target: { file: "app/src/cart.js", staged: false, scope: MAIN, fromReview: true },
    });
    expect(openFile).not.toHaveBeenCalled();
  });

  it("opens the file itself when the change did not touch it", async () => {
    await show({ findings: [finding({ file: "src/other.js", line: 12, preExisting: true })] });
    await press(button("src/other.js:12"));
    expect(openFile).toHaveBeenCalledExactlyOnceWith("/repo/src/other.js", { from: 12, to: 12 });
    expect(useGitStore.getState().diffView).toBeNull();
  });
});
