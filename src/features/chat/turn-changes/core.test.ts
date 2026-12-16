import { describe, expect, it } from "vitest";
import type { Message } from "@/lib/ipc";
import { applyOp, applyOps } from "./apply";
import { collapseUnchanged, diffContents } from "./line-diff";
import { editsOfMessage, parseStructuredPatch, parseUnifiedDiff, type EditOp } from "./ops";

const tool = (text: string, extra: Partial<Message>): Message => ({
  seq: 1,
  role: "tool",
  text,
  ts: null,
  ...extra,
});

/** Claude CLI 2.1.329 stream-json, captured: an Edit's `tool_use_result`. */
const CLAUDE_EDIT_RESULT = {
  filePath: "C:\\tmp\\a.txt",
  oldString: "apple",
  newString: "banana",
  structuredPatch: [
    {
      oldStart: 1,
      oldLines: 3,
      newStart: 1,
      newLines: 3,
      lines: [" line one", "-I like apple pie", "+I like banana pie", " line three"],
    },
  ],
  userModified: false,
  replaceAll: false,
};

describe("ops: recorded edits from engine payloads", () => {
  it("reads Claude's structuredPatch with its line numbers and counts", () => {
    const [edit] = editsOfMessage(tool("Edit", { path: "C:\\tmp\\a.txt", result: CLAUDE_EDIT_RESULT }));
    expect(edit.path).toBe("C:\\tmp\\a.txt");
    expect(edit.op).toEqual({
      kind: "hunks",
      exact: true,
      hunks: [
        {
          oldStart: 1,
          newStart: 1,
          oldLines: ["line one", "I like apple pie", "line three"],
          newLines: ["line one", "I like banana pie", "line three"],
          added: 1,
          removed: 1,
        },
      ],
      // The strings the tool reports, exact (tabs kept), for when the hunks
      // no longer match as displayed.
      fallback: [{ kind: "replace", oldText: "apple", newText: "banana", all: false }],
    });
  });

  it("reads a Claude Write that created a file", () => {
    const [edit] = editsOfMessage(
      tool("Write", { result: { type: "create", filePath: "/w/new.ts", content: "a\r\nb\r\n", structuredPatch: [] } }),
    );
    expect(edit).toEqual({ path: "/w/new.ts", op: { kind: "create", content: "a\nb\n" } });
  });

  it("falls back to the call's old/new strings when the result is plain text", () => {
    const [edit] = editsOfMessage(
      tool("Edit", {
        path: "/w/a.ts",
        args: { file_path: "/w/a.ts", old_string: "x", new_string: "y", replace_all: true },
        result: "The file /w/a.ts has been updated.",
      }),
    );
    expect(edit.op).toEqual({ kind: "replace", oldText: "x", newText: "y", all: true });
  });

  it("reads Codex app-server file changes (update diff, add content, rename)", () => {
    const update = editsOfMessage(
      tool("apply_patch", {
        path: "/w/a.ts",
        args: { path: "/w/a.ts", kind: { type: "update", move_path: null }, diff: "@@ -2,2 +2,2 @@\n ctx\n-old\n+new\n" },
      }),
    );
    expect(update[0].op).toMatchObject({ kind: "hunks", exact: true });
    const add = editsOfMessage(tool("apply_patch", { args: { path: "/w/b.ts", kind: "add", diff: "hello\nworld\n" } }));
    expect(add[0].op).toEqual({ kind: "create", content: "hello\nworld\n" });
    const addDiff = editsOfMessage(
      tool("apply_patch", { args: { path: "/w/c.ts", kind: { type: "add" }, diff: "@@ -0,0 +1,2 @@\n+a\n+b\n" } }),
    );
    expect(addDiff[0].op).toEqual({ kind: "create", content: "a\nb\n" });
    const moved = editsOfMessage(
      tool("apply_patch", { args: { path: "/w/d.ts", kind: { type: "update", move_path: "/w/e.ts" }, diff: "@@ -1 +1 @@\n-a\n+b\n" } }),
    );
    expect(moved[0].op).toEqual({ kind: "unknown" });
  });

  it("reads Antigravity's Target/Replacement (every occurrence) and path-only rows", () => {
    const [target] = editsOfMessage(
      tool("edit_file", { path: "D:\\w\\a.ts", args: { Path: "D:\\w\\a.ts", Target: "a", Replacement: "b" } }),
    );
    expect(target.op).toEqual({ kind: "replace", oldText: "a", newText: "b", all: true });
    const [pathOnly] = editsOfMessage(tool("edit_file", { path: "D:\\w\\a.ts", args: { Path: "D:\\w\\a.ts" } }));
    expect(pathOnly.op).toEqual({ kind: "unknown" });
  });

  it("reads MultiEdit-style edits in order, and skips non-edit tools and URI targets", () => {
    const edits = editsOfMessage(
      tool("MultiEdit", {
        path: "/w/a.ts",
        args: { file_path: "/w/a.ts", edits: [{ old_string: "1", new_string: "2" }, { old_string: "3", new_string: "4" }] },
        result: "Applied 2 edits to /w/a.ts",
      }),
    );
    expect(edits.map((e) => e.op)).toEqual([
      { kind: "replace", oldText: "1", newText: "2", all: false },
      { kind: "replace", oldText: "3", newText: "4", all: false },
    ]);
    expect(editsOfMessage(tool("Read", { path: "/w/a.ts" }))).toEqual([]);
    expect(editsOfMessage(tool("Edit", { path: "xd://device/1", args: { content: "x" } }))).toEqual([]);
  });

  it("drops edits that did not apply", () => {
    const args = { file_path: "/w/a.ts", old_string: "x", new_string: "y" };
    // Seen in a real transcript: a refused Edit (two matches) still has its args.
    const refused = tool("Edit", {
      path: "/w/a.ts",
      args,
      result: "<tool_use_error>Found 2 matches of the string to replace, but replace_all is false.</tool_use_error>",
    });
    expect(editsOfMessage(refused)).toEqual([]);
    expect(editsOfMessage(tool("Edit", { path: "/w/a.ts", args, result: [{ type: "text", text: "Error: file not found" }] }))).toEqual([]);
    // Claude's own tools: the host drops a failed call's result, a successful
    // one always carries the structured patch.
    expect(editsOfMessage(tool("Edit", { path: "/w/a.ts", args }))).toEqual([]);
    expect(editsOfMessage(tool("apply_patch", { args: { path: "/w/a.ts", kind: "update", diff: "@@ -1 +1 @@\n-a\n+b\n" }, result: { status: "declined" } }))).toEqual([]);
    expect(editsOfMessage(tool("edit", { path: "/w/a.ts", args: { path: "/w/a.ts", oldText: "x", newText: "y" }, result: { isError: true } }))).toEqual([]);
    // Other engines' args-only rows still count (no result does not mean failure there).
    expect(editsOfMessage(tool("edit", { path: "/w/a.ts", args: { path: "/w/a.ts", oldText: "x", newText: "y" } }))).toHaveLength(1);
  });

  it("parses unified diffs: headers skipped, count-driven bodies, newline markers", () => {
    const parsed = parseUnifiedDiff(
      "--- a/x\n+++ b/x\n@@ -1,3 +1,3 @@\n a\n-b\n+B\n\n@@ -10 +10,2 @@\n-z\n+y\n+z\n\\ No newline at end of file\n",
    );
    expect(parsed?.exact).toBe(false);
    expect(parsed?.hunks).toEqual([
      { oldStart: 1, newStart: 1, oldLines: ["a", "b", ""], newLines: ["a", "B", ""], added: 1, removed: 1 },
      { oldStart: 10, newStart: 10, oldLines: ["z"], newLines: ["y", "z"], added: 2, removed: 1 },
    ]);
    expect(parseUnifiedDiff("no hunks here")).toBeNull();
    expect(parseStructuredPatch("nope")).toBeNull();
  });
});

const hunksOp = (diff: string): EditOp => {
  const parsed = parseUnifiedDiff(diff)!;
  return { kind: "hunks", hunks: parsed.hunks, exact: parsed.exact };
};
const LOOSE = { strict: false };
const STRICT = { strict: true };

describe("apply: forward / reverse with checks", () => {
  const before = "one\ntwo\nthree\nfour\nfive\n";
  const after = "one\ntwo\nTHREE\nfour\nfive\n";
  const op = hunksOp("@@ -2,3 +2,3 @@\n two\n-three\n+THREE\n four\n");

  it("round-trips at the recorded position", () => {
    expect(applyOp(before, op, "forward", STRICT)).toEqual({ ok: true, content: after });
    expect(applyOp(after, op, "reverse", STRICT)).toEqual({ ok: true, content: before });
  });

  it("finds the hunk again after unrelated lines moved it", () => {
    const shifted = "zero\n-1\n" + after;
    expect(applyOp(shifted, op, "reverse", STRICT)).toEqual({ ok: true, content: "zero\n-1\n" + before });
  });

  it("refuses when the recorded lines changed since", () => {
    expect(applyOp("one\ntwo\nTHREE!\nfour\n", op, "reverse", STRICT)).toEqual({ ok: false, reason: "mismatch" });
  });

  it("undoes a Claude edit on a tab-indented file through the call's exact strings", () => {
    // Seen in a real transcript (Go file): structuredPatch shows each tab as
    // two spaces, the Edit call's old/new strings keep the tabs.
    const message = tool("Edit", {
      path: "/w/n.go",
      args: { file_path: "/w/n.go", old_string: "\tout := 1\n", new_string: "\tout := 2\n" },
      result: {
        filePath: "/w/n.go",
        structuredPatch: [{ oldStart: 2, oldLines: 3, newStart: 2, newLines: 3, lines: [" func f() {", "-  out := 1", "+  out := 2", " }"] }],
      },
    });
    const [edit] = editsOfMessage(message);
    const file = "package n\nfunc f() {\n\tout := 2\n}\n";
    expect(applyOp(file, edit.op, "reverse", STRICT)).toEqual({ ok: true, content: "package n\nfunc f() {\n\tout := 1\n}\n" });
    expect(applyOp("package n\nfunc f() {\n\tout := 1\n}\n", edit.op, "forward", STRICT)).toEqual({ ok: true, content: file });
  });

  it("refuses an equally near duplicate, takes the nearer of two", () => {
    const dup = hunksOp("@@ -3,1 +3,1 @@\n-a\n+b\n");
    // Matches at index 0 and 4 around hint 2: equally near → ambiguous.
    expect(applyOp("b\nx\nx\nx\nb\n", dup, "reverse", STRICT)).toEqual({ ok: false, reason: "ambiguous" });
    expect(applyOp("x\nb\nx\nx\nx\nx\nb\n", dup, "reverse", STRICT)).toEqual({ ok: true, content: "x\na\nx\nx\nx\nx\nb\n" });
  });

  it("applies several hunks of one record bottom-up", () => {
    const two = hunksOp("@@ -1,1 +1,1 @@\n-a\n+A\n@@ -3,1 +3,2 @@\n-c\n+C\n+C2\n");
    expect(applyOp("a\nb\nc\n", two, "forward", STRICT)).toEqual({ ok: true, content: "A\nb\nC\nC2\n" });
    expect(applyOp("A\nb\nC\nC2\n", two, "reverse", STRICT)).toEqual({ ok: true, content: "a\nb\nc\n" });
  });

  it("keeps strict undo off records that cannot be checked", () => {
    const marker = hunksOp("@@ -1 +1 @@\n-a\n\\ No newline at end of file\n+a\n");
    expect(applyOp("a\n", marker, "reverse", STRICT)).toEqual({ ok: false, reason: "inexact" });
    expect(applyOp("a\n", marker, "reverse", LOOSE).ok).toBe(true);
    const all: EditOp = { kind: "replace", oldText: "a", newText: "b", all: true };
    expect(applyOp("b b", all, "reverse", LOOSE)).toEqual({ ok: false, reason: "inexact" });
    expect(applyOp("a a", all, "forward", STRICT)).toEqual({ ok: false, reason: "inexact" });
    expect(applyOp("a a", all, "forward", LOOSE)).toEqual({ ok: true, content: "b b" });
    const write: EditOp = { kind: "write", content: "new\n" };
    expect(applyOp("old\n", write, "forward", STRICT)).toEqual({ ok: false, reason: "inexact" });
    expect(applyOp("new\n", write, "reverse", LOOSE)).toEqual({ ok: false, reason: "inexact" });
  });

  it("replaces a unique string either way and refuses duplicates", () => {
    const op2: EditOp = { kind: "replace", oldText: "apple", newText: "banana", all: false };
    expect(applyOp("I like banana pie", op2, "reverse", STRICT)).toEqual({ ok: true, content: "I like apple pie" });
    expect(applyOp("banana banana", op2, "reverse", STRICT)).toEqual({ ok: false, reason: "ambiguous" });
    expect(applyOp("pear", op2, "forward", STRICT)).toEqual({ ok: false, reason: "mismatch" });
    expect(applyOp("x", { kind: "replace", oldText: "x", newText: "", all: false }, "reverse", STRICT)).toEqual({
      ok: false,
      reason: "inexact",
    });
  });

  it("creates and deletes files only from the expected state", () => {
    const create: EditOp = { kind: "create", content: "hi\n" };
    expect(applyOp(null, create, "forward", STRICT)).toEqual({ ok: true, content: "hi\n" });
    expect(applyOp("hi\n", create, "reverse", STRICT)).toEqual({ ok: true, content: null });
    expect(applyOp("hi there\n", create, "reverse", STRICT)).toEqual({ ok: false, reason: "mismatch" });
    const del: EditOp = { kind: "delete", content: "bye\n" };
    expect(applyOp(null, del, "reverse", STRICT)).toEqual({ ok: true, content: "bye\n" });
    expect(applyOp("bye\n", del, "forward", STRICT)).toEqual({ ok: true, content: null });
    expect(applyOp(null, { kind: "delete", content: null }, "reverse", STRICT)).toEqual({ ok: false, reason: "inexact" });
    expect(applyOp("x", { kind: "unknown" }, "reverse", LOOSE)).toEqual({ ok: false, reason: "unknown" });
  });

  it("reverts a sequence of records last-first", () => {
    const ops: EditOp[] = [
      { kind: "create", content: "a\n" },
      { kind: "replace", oldText: "a", newText: "a2", all: false },
    ];
    expect(applyOps("a2\n", ops, "reverse", STRICT)).toEqual({ ok: true, content: null });
    expect(applyOps(null, ops, "forward", STRICT)).toEqual({ ok: true, content: "a2\n" });
  });
});

/** Longest common subsequence length by DP, to check the Myers output. */
function lcs(a: string[], b: string[]): number {
  const dp = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = a[i - 1] === b[j - 1] ? dp[i - 1][j - 1] + 1 : Math.max(dp[i - 1][j], dp[i][j - 1]);
    }
  }
  return dp[a.length][b.length];
}

describe("line-diff", () => {
  it("diffs with line numbers and counts", () => {
    const diff = diffContents("a\nb\nc\n", "a\nB\nc\nd\n");
    expect(diff.added).toBe(2);
    expect(diff.removed).toBe(1);
    expect(diff.rows).toEqual([
      { type: "ctx", text: "a", oldNo: 1, newNo: 1 },
      { type: "del", text: "b", oldNo: 2 },
      { type: "add", text: "B", newNo: 2 },
      { type: "ctx", text: "c", oldNo: 3, newNo: 3 },
      { type: "add", text: "d", newNo: 4 },
    ]);
    expect(diffContents(null, "x\ny").added).toBe(2);
    expect(diffContents("x\n", null).removed).toBe(1);
  });

  it("is a minimal diff (matches the LCS) on random inputs", () => {
    let seed = 7;
    const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) % 4);
    for (let round = 0; round < 300; round++) {
      const a = Array.from({ length: rand() * 3 + rand() }, () => "abcd"[rand()]);
      const b = Array.from({ length: rand() * 3 + rand() }, () => "abcd"[rand()]);
      const diff = diffContents(a.join("\n"), b.join("\n"));
      const kept = diff.rows.filter((r) => r.type === "ctx").length;
      expect(kept).toBe(lcs(a, b));
      // The rows rebuild both sides.
      expect(diff.rows.filter((r) => r.type !== "add").map((r) => r.text)).toEqual(a);
      expect(diff.rows.filter((r) => r.type !== "del").map((r) => r.text)).toEqual(b);
    }
  });

  it("collapses long unchanged stretches into gaps", () => {
    const before = Array.from({ length: 20 }, (_, i) => `l${i}`).join("\n") + "\n";
    const after = before.replace("l10\n", "L10\n");
    const items = collapseUnchanged(diffContents(before, after).rows, 3);
    expect(items.map((it) => [it.kind, it.rows.length])).toEqual([
      ["gap", 7],
      ["rows", 8],
      ["gap", 6],
    ]);
  });
});
