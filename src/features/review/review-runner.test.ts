import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/lib/i18n";
import type { EngineInfo } from "@/lib/ipc";

const ipcMock = vi.hoisted(() => ({
  gitStatus: vi.fn(),
  gitRepoRoot: vi.fn(),
  gitDiff: vi.fn(),
  gitScopeChanges: vi.fn(),
  readFile: vi.fn(),
}));
const turns = vi.hoisted(() => ({
  calls: [] as { engine: string; prompt: string; permissionMode: string }[],
  answers: new Map<string, string>(),
  interrupt: vi.fn(),
}));
vi.mock("@/lib/ipc", () => ({ ipc: ipcMock }));
vi.mock("@/features/bot-team/agent-run", () => ({
  runBotTurn: (options: { engine: string; prompt: string; permissionMode: string }) => {
    turns.calls.push(options);
    const isJudge = options.prompt.includes("You are the judge");
    const answer = turns.answers.get(isJudge ? "judge" : options.engine);
    return {
      promise: answer === undefined ? Promise.reject(new Error("engine crashed")) : Promise.resolve({ text: answer, sessionId: null, resumable: false }),
      interrupt: turns.interrupt,
    };
  },
}));

const { chosenScope, DEFAULT_CHOICE, pickReviewers, startReview, useReviewStore } = await import("./review-runner");

const uncommitted = { kind: "uncommitted" } as const;

const engine = (id: string, extra: Partial<EngineInfo> = {}): EngineInfo => ({
  id,
  available: true,
  enabled: true,
  supportsImages: true,
  supportsToolConstraints: true,
  permissions: [],
  ...extra,
});

const FILE = "export function total(items) {\n  let sum = 0;\n  for (let i = 0; i <= items.length; i++) {\n    sum += items[i].price;\n  }\n  return sum;\n}\n";
const DIFF = "diff --git a/src/cart.js b/src/cart.js\n--- a/src/cart.js\n+++ b/src/cart.js\n@@ -1,3 +1,5 @@\n+  for (let i = 0; i <= items.length; i++) {\n+    sum += items[i].price;\n+  }\n";

const real = {
  severity: "P1",
  file: "src/cart.js",
  line: 3,
  title: "Off-by-one reads past the end",
  trigger: "any non-empty cart",
  evidence: [{ file: "src/cart.js", line: 3, quote: "i <= items.length" }],
  suggestion: "use <",
};
const answer = (findings: unknown[]) => "```json\n" + JSON.stringify({ findings }) + "\n```";

beforeEach(() => {
  turns.calls.length = 0;
  turns.answers.clear();
  useReviewStore.setState({ runs: {} });
  ipcMock.gitStatus.mockResolvedValue({ branch: "f", staged: [], unstaged: [{ path: "src/cart.js", status: "modified" }], untracked: [] });
  ipcMock.gitRepoRoot.mockResolvedValue("/ws");
  ipcMock.gitDiff.mockResolvedValue(DIFF);
  ipcMock.readFile.mockImplementation(async (path: string) => ({ kind: "text", text: path.endsWith("cart.js") ? FILE : null }));
});
afterEach(() => vi.clearAllMocks());

describe("review runner", () => {
  it("prefers different vendors and makes Claude the judge", () => {
    expect(pickReviewers([engine("pi"), engine("codex", { supportsToolConstraints: false }), engine("claude")], 2)).toEqual({
      reviewers: ["claude", "codex"],
      judge: "claude",
    });
    expect(pickReviewers([engine("claude"), engine("grok", { supportsToolConstraints: false })], 3).reviewers).toEqual(["claude"]);
    expect(pickReviewers([engine("claude", { enabled: false })], 2).reviewers).toEqual([]);
  });

  it("runs reviewers read-only, drops a made-up quote, keeps a consensus finding the judge could not disprove", async () => {
    turns.answers.set("claude", answer([real, { ...real, title: "Uses reduce wrongly", evidence: [{ file: "src/cart.js", line: 2, quote: "items.reduce((a, b) => a + b)" }] }]));
    turns.answers.set("codex", answer([{ ...real, title: "off-by-one: reads past the END" }]));
    turns.answers.set(
      "judge",
      '```json\n{"decisions":[{"id":"f1","decision":"reject","reason":"looks fine","evidence":{"file":"src/cart.js","line":6,"quote":"return sum;"}}]}\n```',
    );
    await startReview({
      workspacePath: "/ws",
      engines: [engine("claude"), engine("codex", { supportsToolConstraints: false })],
      scope: uncommitted,
    });
    const run = useReviewStore.getState().runs["/ws"];
    expect(turns.calls.filter((c) => !c.prompt.includes("You are the judge")).map((c) => [c.engine, c.permissionMode])).toEqual([
      ["claude", "review"],
      ["codex", "review"],
    ]);
    expect(turns.calls[0].prompt).toContain("<diff>\n" + DIFF);
    expect(run.phase).toBe("done");
    expect(run.reviewers.map((r) => r.status)).toEqual(["done", "done"]);
    const consensus = run.findings.find((f) => f.reporters.length === 2)!;
    // The reject quoted only 11 characters: it does not stand.
    expect(consensus.decision).toBe("pending");
    expect(run.findings.find((f) => f.title.includes("reduce"))).toMatchObject({ verified: false, unverified: "quote-mismatch" });
    expect(run.verdict).toEqual({ verdict: "fix", rules: ["unconfirmed-excluded", "must-fix-present"] });
  });

  it("finishes with the reviewers that succeeded, and says when none did", async () => {
    turns.answers.set("claude", answer([]));
    await startReview({
      workspacePath: "/ws",
      engines: [engine("claude"), engine("codex", { supportsToolConstraints: false })],
      scope: uncommitted,
    });
    let run = useReviewStore.getState().runs["/ws"];
    expect(run.reviewers.map((r) => r.status)).toEqual(["done", "failed"]);
    expect(run.verdict?.verdict).toBe("pass");

    turns.answers.clear();
    turns.answers.set("claude", "I ran out of time");
    await startReview({ workspacePath: "/ws", engines: [engine("claude")], scope: uncommitted });
    run = useReviewStore.getState().runs["/ws"];
    expect(run.verdict?.verdict).toBe("failed");
  });

  it("refuses to start without changes or engines", async () => {
    ipcMock.gitStatus.mockResolvedValue({ branch: "f", staged: [], unstaged: [], untracked: [] });
    await startReview({ workspacePath: "/ws", engines: [engine("claude")], scope: uncommitted });
    expect(useReviewStore.getState().runs["/ws"].phase).toBe("failed");
    expect(turns.calls).toHaveLength(0);
  });

  it("remembers which diff shows a file: staged-only edits have none in the worktree", async () => {
    ipcMock.gitStatus.mockResolvedValue({
      branch: "f",
      staged: [{ path: "src/staged.js", status: "modified" }],
      unstaged: [{ path: "src/cart.js", status: "modified" }],
      untracked: [{ path: "src/late.js", status: "added" }],
    });
    // Staged since the status was read: only the staged diff still has it.
    ipcMock.gitDiff.mockImplementation(async (_ws: string, file: string, staged: boolean) =>
      file === "src/late.js" && !staged ? "" : DIFF,
    );
    turns.answers.set("claude", answer([]));
    await startReview({ workspacePath: "/ws", engines: [engine("claude")], scope: uncommitted });
    expect(useReviewStore.getState().runs["/ws"].targets).toEqual({
      "src/staged.js": { file: "src/staged.js", staged: true, fromReview: true },
      "src/cart.js": { file: "src/cart.js", staged: false, fromReview: true },
      "src/late.js": { file: "src/late.js", staged: true, fromReview: true },
    });
  });
});

describe("reviewing a branch or one commit", () => {
  const branch = { kind: "branch", base: "origin/main" } as const;
  const commit = { kind: "commit", sha: "0123456789abcdef0123456789abcdef01234567", subject: "Total the cart" } as const;
  const start = (scope: typeof branch | typeof commit, workspacePath = "/ws") =>
    startReview({ workspacePath, engines: [engine("claude")], scope });
  const run = (workspacePath = "/ws") => useReviewStore.getState().runs[workspacePath];

  beforeEach(async () => {
    await i18n.changeLanguage("zh");
    ipcMock.gitScopeChanges.mockResolvedValue([{ path: "src/cart.js", changedLines: 3, patch: DIFF }]);
  });

  it.each([
    [branch, "it left origin/main"],
    [commit, "one commit (0123456789ab)"],
  ])("asks for that scope's changes and checks the findings as before", async (scope, wording) => {
    turns.answers.set("claude", answer([real]));
    await start(scope);
    expect(ipcMock.gitScopeChanges).toHaveBeenCalledExactlyOnceWith("/ws", scope);
    expect(ipcMock.gitStatus).not.toHaveBeenCalled();
    expect(turns.calls[0]).toMatchObject({ engine: "claude", permissionMode: "review" });
    expect(turns.calls[0].prompt).toContain(wording);
    expect(turns.calls[0].prompt).toContain("<diff>\n" + DIFF);
    expect(run()).toMatchObject({ phase: "done", scope, files: ["src/cart.js"], verdict: { verdict: "fix" } });
    expect(run().findings[0]).toMatchObject({ verified: true, preExisting: false });
    expect(run().targets["src/cart.js"]).toEqual({ file: "src/cart.js", staged: false, scope, fromReview: true });
  });

  it("names files without their lines when they do not fit, and still counts them", async () => {
    ipcMock.gitScopeChanges.mockResolvedValue([
      { path: "dist/bundle.js", changedLines: 900, patch: null },
      { path: "src/long.js", changedLines: 5, patch: "+x".repeat(30_000) },
      { path: "src/cart.js", changedLines: 3, patch: DIFF },
    ]);
    turns.answers.set("claude", answer([]));
    await start(branch);
    expect(run()).toMatchObject({ depth: "deep", files: ["dist/bundle.js", "src/long.js", "src/cart.js"] });
    expect(turns.calls[0].prompt).toContain("read them yourself if relevant:\n- dist/bundle.js\n- src/long.js\n");
    expect(turns.calls[0].prompt).not.toContain("+x+x");
  });

  it("keeps to the workspace folder and names its files from there", async () => {
    ipcMock.gitRepoRoot.mockResolvedValue("/repo");
    ipcMock.gitScopeChanges.mockResolvedValue([
      { path: "app/src/cart.js", changedLines: 3, patch: DIFF.split("src/cart.js").join("app/src/cart.js") },
      { path: "other/secret.js", changedLines: 1, patch: "+outside" },
    ]);
    turns.answers.set("claude", answer([real]));
    await start(branch, "/repo/app");
    expect(run("/repo/app").files).toEqual(["src/cart.js"]);
    expect(turns.calls[0].prompt).toContain("<diff>\n" + DIFF);
    expect(turns.calls[0].prompt).not.toContain("outside");
    // The diff view asks git, which goes by repository paths.
    expect(run("/repo/app").targets).toEqual({
      "src/cart.js": { file: "app/src/cart.js", staged: false, scope: branch, fromReview: true },
    });
  });

  it("says when there is nothing to review, and why a scope cannot be compared", async () => {
    ipcMock.gitScopeChanges.mockResolvedValue([]);
    await start(branch);
    expect(run()).toMatchObject({ phase: "failed", error: "和 origin/main 相比，这个工作区没有改动。" });
    await start(commit);
    expect(run()).toMatchObject({ phase: "failed", error: "这次提交没有改动这个工作区里的文件。" });
    ipcMock.gitScopeChanges.mockRejectedValue("NO_MERGE_BASE");
    await start(branch);
    expect(run()).toMatchObject({ phase: "failed", error: expect.stringContaining("没有共同的历史") });
    ipcMock.gitScopeChanges.mockRejectedValue("object database is locked");
    await start(branch);
    expect(run()).toMatchObject({ phase: "failed", error: "object database is locked" });
    expect(turns.calls).toHaveLength(0);
  });

  it("has no scope until the branch or commit is picked, and remembers both", () => {
    const { choose } = useReviewStore.getState();
    const chosen = () => chosenScope(useReviewStore.getState().choices["/pick"] ?? DEFAULT_CHOICE);
    expect(chosen()).toEqual({ kind: "uncommitted" });
    choose("/pick", { kind: "branch" });
    expect(chosen()).toBeNull();
    choose("/pick", { base: "origin/main" });
    expect(chosen()).toEqual({ kind: "branch", base: "origin/main" });
    choose("/pick", { kind: "commit" });
    expect(chosen()).toBeNull();
    choose("/pick", { commit: { sha: "abc", subject: "Fix" } });
    expect(chosen()).toEqual({ kind: "commit", sha: "abc", subject: "Fix" });
    choose("/pick", { kind: "branch" });
    expect(chosen()).toEqual({ kind: "branch", base: "origin/main" });
    expect(useReviewStore.getState().choices["/ws"]).toBeUndefined();
  });
});
