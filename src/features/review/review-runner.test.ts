import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EngineInfo } from "@/lib/ipc";

const ipcMock = vi.hoisted(() => ({
  gitStatus: vi.fn(),
  gitRepoRoot: vi.fn(),
  gitDiff: vi.fn(),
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

const { pickReviewers, startReview, useReviewStore } = await import("./review-runner");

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
    await startReview({ workspacePath: "/ws", engines: [engine("claude"), engine("codex", { supportsToolConstraints: false })] });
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
    await startReview({ workspacePath: "/ws", engines: [engine("claude"), engine("codex", { supportsToolConstraints: false })] });
    let run = useReviewStore.getState().runs["/ws"];
    expect(run.reviewers.map((r) => r.status)).toEqual(["done", "failed"]);
    expect(run.verdict?.verdict).toBe("pass");

    turns.answers.clear();
    turns.answers.set("claude", "I ran out of time");
    await startReview({ workspacePath: "/ws", engines: [engine("claude")] });
    run = useReviewStore.getState().runs["/ws"];
    expect(run.verdict?.verdict).toBe("failed");
  });

  it("refuses to start without changes or engines", async () => {
    ipcMock.gitStatus.mockResolvedValue({ branch: "f", staged: [], unstaged: [], untracked: [] });
    await startReview({ workspacePath: "/ws", engines: [engine("claude")] });
    expect(useReviewStore.getState().runs["/ws"].phase).toBe("failed");
    expect(turns.calls).toHaveLength(0);
  });
});
