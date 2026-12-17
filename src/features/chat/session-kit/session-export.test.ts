import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/lib/i18n";
import { ipc, type Message, type SessionMeta, type SessionPage } from "@/lib/ipc";
import { copyText } from "@/lib/clipboard";
import * as platform from "@/lib/platform";
import { EMPTY_SESSION } from "../store/stream";
import { sessionKey, useChatStore } from "../store";
import { copySessionTranscript, EXPORT_MAX_MESSAGES, exportSessionMarkdown, loadWholeSession } from "./session-export";

vi.mock("@/lib/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ipc")>()),
  ipc: {
    loadSessionPage: vi.fn(),
    loadRemoteSessionPage: vi.fn(),
    writeFile: vi.fn(async () => {}),
  },
}));
vi.mock("@/lib/events", () => ({
  listenEngineEvents: vi.fn(async () => () => {}),
  listenSessionsChanged: vi.fn(async () => () => {}),
  listenComputerUseEscape: vi.fn(async () => () => {}),
}));
vi.mock("@/lib/clipboard", () => ({ copyText: vi.fn(async () => true) }));
const desktop = vi.hoisted(() => ({ isWeb: false }));
vi.mock("@/lib/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platform")>()),
  get isWeb() {
    return desktop.isWeb;
  },
  pickSavePath: vi.fn(async () => "/home/me/Desktop/out.md"),
}));

const t = i18n.t.bind(i18n);

const SESSION: SessionMeta = {
  engine: "claude",
  sessionId: "12345678-abcd-4000-9000-123456789abc",
  workspacePath: "/ws/app",
  filePath: "/x.jsonl",
  fileSize: 1,
  fileMtimeMs: 1,
  title: "原始标题",
  preview: "",
  createdAt: null,
  updatedAt: null,
  messageCount: 4,
  pinned: false,
  customTitle: "发布脚本",
};

const row = (seq: number, role: string, text: string, extra: Partial<Message> = {}): Message => ({ seq, role, text, ts: null, ...extra });

/** Pages served newest first, like the reader: `before` walks back. */
function servePages(all: Message[], pageSize = 2) {
  vi.mocked(ipc.loadSessionPage).mockImplementation(async (_engine, _id, _limit, before) => {
    const end = before == null ? all.length : all.findIndex((m) => m.seq >= before);
    const start = Math.max(0, end - pageSize);
    const page: SessionPage = {
      messages: all.slice(start, end),
      nextBefore: start > 0 ? all[start].seq : null,
      subagentHistory: [],
    };
    return page;
  });
}

beforeAll(async () => {
  await i18n.changeLanguage("zh");
});

beforeEach(() => {
  vi.mocked(ipc.loadSessionPage).mockReset();
  vi.mocked(ipc.loadRemoteSessionPage).mockReset();
  vi.mocked(ipc.writeFile).mockClear();
  vi.mocked(platform.pickSavePath).mockClear();
  vi.mocked(copyText).mockClear();
  desktop.isWeb = false;
  useChatStore.setState({ bySession: {} });
});

afterEach(() => {
  useChatStore.setState({ bySession: {} });
});

describe("loadWholeSession", () => {
  it("pages back through the reader until the start, oldest first", async () => {
    const all = [row(1, "user", "q1"), row(2, "assistant", "a1"), row(3, "user", "q2"), row(4, "assistant", "a2"), row(5, "user", "q3")];
    servePages(all);
    const whole = await loadWholeSession(SESSION);
    expect(whole.truncated).toBe(false);
    expect(whole.messages.map((m) => m.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(ipc.loadSessionPage).toHaveBeenCalledTimes(3);
  });

  it("uses an open tab's rows when they already hold the whole history (live rows included)", async () => {
    const live = [row(1, "user", "q"), row(2, "assistant", "still typing", { live: true })];
    useChatStore.setState({
      bySession: { [sessionKey(SESSION.engine, SESSION.sessionId, SESSION.workspacePath)]: { ...EMPTY_SESSION, messages: live, nextBefore: null } },
    });
    expect((await loadWholeSession(SESSION)).messages).toBe(live);
    expect(ipc.loadSessionPage).not.toHaveBeenCalled();
    // A tab that has only its latest page loaded reads the rest from disk.
    useChatStore.setState({
      bySession: { [sessionKey(SESSION.engine, SESSION.sessionId, SESSION.workspacePath)]: { ...EMPTY_SESSION, messages: live, nextBefore: 1 } },
    });
    servePages([row(1, "user", "q")]);
    await loadWholeSession(SESSION);
    expect(ipc.loadSessionPage).toHaveBeenCalled();
  });

  it("reads a remote session through the remote loader", async () => {
    vi.mocked(ipc.loadRemoteSessionPage).mockResolvedValue({ messages: [row(1, "user", "q")], nextBefore: null, subagentHistory: [] });
    const remote = { ...SESSION, remote: true, remotePath: "/home/u/.claude/x.jsonl" };
    expect((await loadWholeSession(remote)).messages).toHaveLength(1);
    expect(ipc.loadRemoteSessionPage).toHaveBeenCalledWith("/ws/app", "claude", SESSION.sessionId, "/home/u/.claude/x.jsonl", 500, undefined);
    expect(ipc.loadSessionPage).not.toHaveBeenCalled();
  });

  it("stops at the cap and reports the cut", async () => {
    let calls = 0;
    vi.mocked(ipc.loadSessionPage).mockImplementation(async () => {
      calls += 1;
      return {
        messages: Array.from({ length: 500 }, (_, index) => row(1_000_000 - calls * 500 + index, "assistant", "x")),
        nextBefore: 1,
        subagentHistory: [],
      };
    });
    const whole = await loadWholeSession(SESSION);
    expect(whole.truncated).toBe(true);
    expect(whole.messages).toHaveLength(EXPORT_MAX_MESSAGES);
  });
});

describe("exportSessionMarkdown", () => {
  it("asks where to save first, named after the session and date, then writes the folded document", async () => {
    servePages([row(1, "user", "怎么发布"), row(2, "tool", "Bash", { args: { command: "npm run release" }, result: "ok" }), row(3, "assistant", "已发布")]);
    expect(await exportSessionMarkdown(SESSION, t)).toBe("saved");
    const [title, defaultPath] = vi.mocked(platform.pickSavePath).mock.calls[0];
    expect(title).toBe("导出为 Markdown");
    expect(defaultPath).toMatch(/^发布脚本-\d{4}-\d{2}-\d{2}\.md$/);
    const [path, content] = vi.mocked(ipc.writeFile).mock.calls[0];
    expect(path).toBe("/home/me/Desktop/out.md");
    expect(content).toContain("# 发布脚本");
    expect(content).toContain("<summary>工具调用 1 次 · 1 个命令</summary>");
    expect(content).toContain("已发布");
  });

  it("reads and writes nothing when the dialog is cancelled", async () => {
    vi.mocked(platform.pickSavePath).mockResolvedValueOnce(null);
    expect(await exportSessionMarkdown(SESSION, t)).toBe("cancelled");
    expect(ipc.loadSessionPage).not.toHaveBeenCalled();
    expect(ipc.writeFile).not.toHaveBeenCalled();
  });

  it("is not offered over web access", async () => {
    desktop.isWeb = true;
    expect(await exportSessionMarkdown(SESSION, t)).toBe("unsupported");
    expect(platform.pickSavePath).not.toHaveBeenCalled();
    expect(ipc.writeFile).not.toHaveBeenCalled();
  });

  it("passes a failed read or write on to the caller", async () => {
    vi.mocked(ipc.loadSessionPage).mockRejectedValueOnce(new Error("gone"));
    await expect(exportSessionMarkdown(SESSION, t)).rejects.toThrow("gone");
    servePages([row(1, "user", "q")]);
    vi.mocked(ipc.writeFile).mockRejectedValueOnce(new Error("disk full"));
    await expect(exportSessionMarkdown(SESSION, t)).rejects.toThrow("disk full");
  });
});

describe("copySessionTranscript", () => {
  it("copies the questions and answers only, over web access too", async () => {
    desktop.isWeb = true;
    servePages([row(1, "user", "问题"), row(2, "thinking", "内部思考"), row(3, "tool", "Read", { result: "secret file" }), row(4, "assistant", "回答")]);
    expect(await copySessionTranscript(SESSION, t)).toBe(true);
    const copied = vi.mocked(copyText).mock.calls[0][0];
    expect(copied).toContain("问题");
    expect(copied).toContain("回答");
    expect(copied).not.toContain("<details>");
    expect(copied).not.toContain("secret file");
    expect(copied).not.toContain("内部思考");
  });

  it("reports a clipboard refusal", async () => {
    servePages([row(1, "user", "q")]);
    vi.mocked(copyText).mockResolvedValueOnce(false);
    expect(await copySessionTranscript(SESSION, t)).toBe(false);
  });
});
