import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message } from "@/lib/ipc";
import i18n from "@/lib/i18n";
import { EMPTY_SESSION } from "../store/stream";

/** In-memory files behind read_file / write_file / trash_item. */
const fs = vi.hoisted(() => ({
  files: new Map<string, string>(),
  writes: [] as { path: string; content: string; lineEnding?: string }[],
  trashed: [] as string[],
}));

function stat(path: string): never {
  throw `stat ${path}: The system cannot find the file specified. (os error 2)`;
}

vi.mock("@/lib/transport", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/transport")>();
  return {
    ...actual,
    invoke: async (cmd: string, args: { path: string; content?: string; lineEnding?: string }) => {
      if (cmd === "read_file") {
        const text = fs.files.get(args.path);
        if (text === undefined) stat(args.path);
        return { kind: "text", text, dataUrl: null, truncated: false, encoding: "utf-8", bom: false, lineEnding: "lf" };
      }
      if (cmd === "write_file") {
        fs.files.set(args.path, args.content ?? "");
        fs.writes.push({ path: args.path, content: args.content ?? "", lineEnding: args.lineEnding ?? undefined });
        return undefined;
      }
      if (cmd === "trash_item") {
        fs.files.delete(args.path);
        fs.trashed.push(args.path);
        return undefined;
      }
      if (cmd === "git_status" || cmd === "git_repo_root") throw "NOT_A_REPO";
      return actual.invoke(cmd as never, args as never);
    },
  };
});

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: (options: { count: number }) => ({
    getVirtualItems: () => Array.from({ length: options.count }, (_, index) => ({ index, key: index, start: index * 72 })),
    getTotalSize: () => options.count * 72,
    measureElement: () => {},
    scrollToIndex: () => {},
  }),
}));

const actEnvironment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
actEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
vi.stubGlobal("ResizeObserver", ResizeObserverStub);
vi.stubGlobal("IntersectionObserver", ResizeObserverStub);

const { MessageTimeline } = await import("../components/MessageTimeline");
const { resetTurnChangesCacheForTests, useTurnChangesStore } = await import("./store");

let seq = 0;
const msg = (role: string, text: string, extra: Partial<Message> = {}): Message => ({ seq: ++seq, role, text, ts: null, ...extra });
const edit = (path: string, lines: string[], oldStart = 1): Message =>
  msg("tool", "Edit", {
    path,
    args: { file_path: path },
    result: {
      filePath: path,
      structuredPatch: [
        {
          oldStart,
          newStart: oldStart,
          oldLines: lines.filter((l) => !l.startsWith("+")).length,
          newLines: lines.filter((l) => !l.startsWith("-")).length,
          lines,
        },
      ],
    },
  });

const flush = async () => {
  for (let i = 0; i < 5; i++) await act(async () => new Promise((r) => setTimeout(r, 0)));
};

describe("turn changes card in the timeline", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    await i18n.changeLanguage("zh");
    resetTurnChangesCacheForTests();
    useTurnChangesStore.setState({ selection: {}, revision: 0, pending: {}, notice: {} });
    fs.files.clear();
    fs.writes.length = 0;
    fs.trashed.length = 0;
    seq = 0;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  async function render(messages: Message[], streaming = false) {
    await act(async () => {
      root.render(
        <MessageTimeline
          session={{ ...EMPTY_SESSION, messages, streaming }}
          streaming={streaming}
          onLoadEarlier={() => {}}
          workspacePath="/ws"
        />,
      );
    });
    await flush();
  }

  const cards = () => [...container.querySelectorAll('[data-testid="turn-changes-card"]')];
  const button = (card: Element, label: string) =>
    [...card.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.getAttribute("aria-label") === label || b.textContent?.trim() === label);

  function session(): Message[] {
    return [
      msg("user", "改 a 和新建 b"),
      msg("assistant", "开始"),
      edit("/ws/src/a.ts", [" x", "-old", "+new", " y"]),
      msg("tool", "Write", { path: "/ws/b.ts", result: { type: "create", filePath: "/ws/b.ts", content: "hello\n" } }),
      msg("assistant", "改好了"),
      msg("user", "只是聊天"),
      msg("assistant", "好的"),
    ];
  }

  it("lists the turn's files under its final reply and undoes them, then redoes", async () => {
    fs.files.set("/ws/src/a.ts", "x\nnew\ny\n");
    fs.files.set("/ws/b.ts", "hello\n");
    await render(session());
    expect(cards()).toHaveLength(1);
    const card = cards()[0];
    // Under the turn's final reply, not under the chat-only turn.
    expect(card.closest(".group")?.textContent).toContain("改好了");
    expect(card.textContent).toContain(i18n.t("turnChanges.edited", { count: 2 }));
    expect(card.textContent).toContain("src/a.ts");
    expect(card.textContent).toContain("+1");
    expect(card.textContent).toContain("-1");

    await act(async () => button(card, i18n.t("turnChanges.undo"))!.click());
    await flush();
    expect(fs.files.get("/ws/src/a.ts")).toBe("x\nold\ny\n");
    expect(fs.files.has("/ws/b.ts")).toBe(false);
    expect(fs.trashed).toEqual(["/ws/b.ts"]);
    expect(fs.writes.at(-1)?.lineEnding).toBe("lf");
    expect(cards()[0].textContent).toContain(i18n.t("turnChanges.undoneNotice"));
    expect(cards()[0].textContent).toContain(i18n.t("turnChanges.undoneBadge"));

    await act(async () => button(cards()[0], i18n.t("turnChanges.redo"))!.click());
    await flush();
    expect(fs.files.get("/ws/src/a.ts")).toBe("x\nnew\ny\n");
    expect(fs.files.get("/ws/b.ts")).toBe("hello\n");
    expect(cards()[0].textContent).toContain(i18n.t("turnChanges.redoneNotice"));
  });

  it("writes nothing when a file changed after the turn", async () => {
    fs.files.set("/ws/src/a.ts", "x\nnew\ny\n");
    fs.files.set("/ws/b.ts", "hello\nedited by hand\n");
    await render(session());
    const card = cards()[0];
    const undo = button(card, i18n.t("turnChanges.undo"))!;
    // The view already knows: the button is off and says why.
    expect(undo.disabled).toBe(true);
    expect(undo.title).toBe(i18n.t("turnChanges.cannotUndo"));
    // Forcing the action re-checks right before writing and writes nothing.
    await act(async () =>
      useTurnChangesStore.getState().run({
        sessionKey: "",
        workspacePath: "/ws",
        turn: (await import("./turns")).collectTurnEdits(session(), "/ws")[0],
        dir: "reverse",
      }),
    );
    expect(fs.writes).toEqual([]);
    expect(fs.trashed).toEqual([]);
    expect(fs.files.get("/ws/src/a.ts")).toBe("x\nnew\ny\n");
  });

  it("waits for the turn to settle, and keeps earlier cards while a new turn runs", async () => {
    fs.files.set("/ws/src/a.ts", "x\nnew\ny\n");
    fs.files.set("/ws/b.ts", "hello\n");
    const running = [...session(), msg("user", "再改"), edit("/ws/src/a.ts", [" x", "-new", "+newer", " y"])];
    await render(running, true);
    // The first turn keeps its card; the running one has none yet.
    expect(cards()).toHaveLength(1);
    expect(button(cards()[0], i18n.t("turnChanges.undo"))!.disabled).toBe(true);
    expect(button(cards()[0], i18n.t("turnChanges.undo"))!.title).toBe(i18n.t("turnChanges.waitStreaming"));
  });
});
