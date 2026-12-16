import { describe, expect, it } from "vitest";
import type { Message } from "@/lib/ipc";
import { zh } from "@/i18n/zh";
import { buildRows } from "../components/timeline-rows";
import { chainsFor, planTurnWrite, rebuildTurnFile, viewTurn, type FileSnapshot } from "./reconstruct";
import { turnsSignature } from "./store";
import { collectTurnEdits, createTurnEditsBuilder, displayPath, pathKey } from "./turns";

let seq = 0;
const msg = (role: string, text: string, extra: Partial<Message> = {}): Message => ({
  seq: ++seq,
  role,
  text,
  ts: null,
  ...extra,
});

/** A Claude Edit row as the host forwards it (structuredPatch result). */
function claudeEdit(path: string, patch: { oldStart: number; newStart: number; lines: string[] }): Message {
  const oldLines = patch.lines.filter((l) => !l.startsWith("+")).length;
  const newLines = patch.lines.filter((l) => !l.startsWith("-")).length;
  return msg("tool", "Edit", {
    path,
    args: { file_path: path },
    result: { filePath: path, structuredPatch: [{ ...patch, oldLines, newLines }] },
  });
}

describe("turns: grouping edits by turn", () => {
  it("splits on user messages, groups files, and points at the final assistant segment", () => {
    seq = 0;
    const messages = [
      msg("user", "fix a"),
      msg("assistant", "looking"),
      claudeEdit("/w/a.ts", { oldStart: 1, newStart: 1, lines: ["-x", "+y"] }),
      claudeEdit("/w/a.ts", { oldStart: 2, newStart: 2, lines: ["-p", "+q", "+r"] }),
      msg("tool", "Write", { path: "/w/b.ts", result: { type: "create", filePath: "/w/b.ts", content: "1\n2\n" } }),
      msg("assistant", "done"),
      msg("assistant", "·"), // placeholder segment: not the final row
      msg("user", "just talk"),
      msg("assistant", "ok"),
    ];
    const turns = collectTurnEdits(messages, "/w");
    expect(turns).toHaveLength(1);
    const [turn] = turns;
    expect(turn.key).toBe("1");
    expect(turn.userText).toBe("fix a");
    expect(turn.finalSeq).toBe(6);
    expect(turn.files.map((f) => [f.path, f.ops.length, f.added, f.removed])).toEqual([
      ["/w/a.ts", 2, 3, 2],
      ["/w/b.ts", 1, 2, 0],
    ]);
    expect([turn.added, turn.removed]).toEqual([5, 2]);
    // Same final segment the timeline gives its footer to.
    const finalRow = buildRows(messages).find((r) => r.kind === "msg" && r.turnFinal && r.message.text === "done");
    expect(finalRow).toBeDefined();
  });

  it("does not split a turn at the post-compaction nudge", () => {
    seq = 0;
    const messages = [
      msg("user", "go"),
      claudeEdit("/w/a.ts", { oldStart: 1, newStart: 1, lines: ["-x", "+y"] }),
      msg("user", zh.chat.autoCompactResume),
      claudeEdit("/w/b.ts", { oldStart: 1, newStart: 1, lines: ["-x", "+y"] }),
      msg("assistant", "all done"),
    ];
    const turns = collectTurnEdits(messages, "/w");
    expect(turns).toHaveLength(1);
    expect(turns[0].files.map((f) => f.path)).toEqual(["/w/a.ts", "/w/b.ts"]);
    expect(turns[0].finalSeq).toBe(5);
  });

  it("keeps unchanged turns' identity across rebuilds", () => {
    seq = 0;
    const build = createTurnEditsBuilder();
    const messages = [msg("user", "a"), claudeEdit("/w/a.ts", { oldStart: 1, newStart: 1, lines: ["-x", "+y"] }), msg("assistant", "ok")];
    const first = build(messages, "/w");
    const second = build([...messages, msg("user", "b")], "/w");
    expect(second[0]).toBe(first[0]);
  });

  it("bumps a turn's revision when a row's content changes under the same seq", () => {
    seq = 0;
    const build = createTurnEditsBuilder();
    const call = msg("tool", "edit", { path: "/w/a.ts", args: { path: "/w/a.ts", oldText: "x", newText: "y" } });
    const messages = [msg("user", "a"), call, msg("assistant", "ok")];
    const first = build(messages, "/w");
    // The result patch replaces the row (same seq) with the structured patch.
    const settled = {
      ...call,
      result: { filePath: "/w/a.ts", structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-x", "+y"] }] },
    };
    const second = build([messages[0], settled, messages[2]], "/w");
    expect(second[0]).not.toBe(first[0]);
    expect(second[0].rev).toBe(first[0].rev + 1);
    expect(turnsSignature(second)).not.toBe(turnsSignature(first));
    expect(second[0].files[0].ops[0].kind).toBe("hunks");
  });

  it("keys Windows paths case-insensitively and shows them workspace-relative", () => {
    expect(pathKey("D:\\Work\\Repo\\A.ts", "D:\\work")).toBe(pathKey("d:/work/repo/a.ts", "D:\\work"));
    expect(pathKey("src/a.ts", "D:\\work\\repo")).toBe("d:/work/repo/src/a.ts");
    expect(displayPath("D:\\Work\\repo\\src\\a.ts", "D:\\work")).toBe("repo/src/a.ts");
    expect(displayPath("/home/u/p/a.ts", "/home/u/p")).toBe("a.ts");
    expect(displayPath("/etc/hosts", "/home/u/p")).toBe("/etc/hosts");
  });
});

describe("reconstruct: before / after from the current files", () => {
  // Turn 1 edits line 2, turn 2 edits line 4 of the same file.
  const t1 = { oldStart: 2, newStart: 2, lines: [" a", "-b", "+B", " c"] };
  const t2 = { oldStart: 4, newStart: 4, lines: [" c", "-d", "+D", " e"] };
  const base = "a\nb\nc\nd\ne\n";
  const afterBoth = "a\nB\nc\nD\ne\n";

  function session() {
    seq = 0;
    return collectTurnEdits(
      [
        msg("user", "one"),
        claudeEdit("/w/f.txt", { ...t1, oldStart: 1, newStart: 1 }),
        msg("assistant", "ok"),
        msg("user", "two"),
        claudeEdit("/w/f.txt", { ...t2, oldStart: 3, newStart: 3 }),
        msg("assistant", "ok"),
      ],
      "/w",
    );
  }
  const snap = (content: string | null): Map<string, FileSnapshot> => new Map([["/w/f.txt", { content }]]);

  it("peels the later turn to rebuild the earlier one", () => {
    const turns = session();
    const view = viewTurn(turns, turns[0], snap(afterBoth));
    const file = view.files[0];
    expect(file.rebuilt).toBe(true);
    expect([file.added, file.removed]).toEqual([1, 1]);
    const changed = file.items.flatMap((i) => (i.kind === "rows" ? i.rows : [])).filter((r) => r.type !== "ctx");
    expect(changed.map((r) => `${r.type}:${r.text}`)).toEqual(["del:b", "add:B"]);
    expect(view.state).toBe("applied");
    expect(view.canUndo).toBe(true);
  });

  it("treats an undone later turn as absent and an undone turn as redoable", () => {
    const turns = session();
    const { chain, target } = chainsFor(turns, turns[0]).get("/w/f.txt")!;
    // Turn 2 undone: the file only has turn 1.
    expect(rebuildTurnFile("a\nB\nc\nd\ne\n", chain, target)).toEqual({
      before: base,
      after: "a\nB\nc\nd\ne\n",
      applied: true,
    });
    const undone = viewTurn(turns, turns[1], snap("a\nB\nc\nd\ne\n"));
    expect(undone.state).toBe("undone");
    expect(undone.canRedo).toBe(true);
    expect(undone.canUndo).toBe(false);
  });

  it("falls back to the records when the file changed in the same place", () => {
    const turns = session();
    const view = viewTurn(turns, turns[1], snap("a\nB\nc\nDD\ne\n"));
    expect(view.files[0].rebuilt).toBe(false);
    expect(view.files[0].items.length).toBeGreaterThan(0);
    expect(view.canUndo).toBe(false);
    expect(view.canRedo).toBe(false);
    expect(view.state).toBe("mixed");
  });

  it("plans an undo for every file or none", () => {
    seq = 0;
    const turns = collectTurnEdits(
      [
        msg("user", "go"),
        claudeEdit("/w/a.txt", { oldStart: 1, newStart: 1, lines: ["-x", "+y"] }),
        msg("tool", "Write", { path: "/w/n.txt", result: { type: "create", filePath: "/w/n.txt", content: "new\n" } }),
        msg("assistant", "ok"),
      ],
      "/w",
    );
    const snaps = new Map<string, FileSnapshot>([
      ["/w/a.txt", { content: "y\n" }],
      ["/w/n.txt", { content: "new\n" }],
    ]);
    const plan = planTurnWrite(turns[0], snaps, "reverse");
    expect(plan).toMatchObject({ ok: true });
    if (plan.ok) expect(plan.writes.map((w) => [w.file.path, w.content])).toEqual([
      ["/w/a.txt", "x\n"],
      ["/w/n.txt", null],
    ]);
    snaps.set("/w/n.txt", { content: "new\nedited by hand\n" });
    const blocked = planTurnWrite(turns[0], snaps, "reverse");
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.blocked.map((f) => f.path)).toEqual(["/w/n.txt"]);
    snaps.set("/w/n.txt", { content: null, unreadable: true });
    expect(planTurnWrite(turns[0], snaps, "reverse").ok).toBe(false);
  });

  it("lists path-only files without diff or undo", () => {
    seq = 0;
    const turns = collectTurnEdits(
      [msg("user", "go"), msg("tool", "edit_file", { path: "D:\\w\\a.ts", args: { Path: "D:\\w\\a.ts" } }), msg("assistant", "ok")],
      "D:\\w",
    );
    const view = viewTurn(turns, turns[0], new Map([[turns[0].files[0].key, { content: "x\n" }]]));
    expect(view.files[0]).toMatchObject({ pathOnly: true, rebuilt: false, canUndo: false, canRedo: false, added: null });
    expect(view.canUndo).toBe(false);
  });
});
