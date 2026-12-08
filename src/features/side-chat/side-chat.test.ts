import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Message } from "@/lib/ipc";

const turns = vi.hoisted(() => ({
  calls: [] as { engine: string; prompt: string; permissionMode: string; workspacePath: string }[],
  next: [] as Array<{ resolve: (v: { text: string }) => void; reject: (e: Error) => void }>,
  interrupt: vi.fn(),
}));
vi.mock("@/features/bot-team/agent-run", () => ({
  runBotTurn: (options: { engine: string; prompt: string; permissionMode: string; workspacePath: string }) => {
    turns.calls.push(options);
    let resolve!: (v: { text: string }) => void;
    let reject!: (e: Error) => void;
    const promise = new Promise<{ text: string; sessionId: null; resumable: boolean }>((ok, fail) => {
      resolve = (v) => ok({ ...v, sessionId: null, resumable: false });
      reject = fail;
    });
    turns.next.push({ resolve, reject });
    return { promise, interrupt: turns.interrupt };
  },
}));

const { buildSidePrompt, conversationExcerpt, useSideChat } = await import("./side-chat");

const msg = (seq: number, role: string, text: string) => ({ seq, role, text, ts: null }) as Message;
const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  turns.calls.length = 0;
  turns.next.length = 0;
  useSideChat.setState({ threads: {} });
});

describe("side chat", () => {
  it("excerpts only user / assistant text and keeps the newest when over budget", () => {
    const messages = [msg(1, "user", "old question"), msg(2, "tool", "ls -la"), msg(3, "thinking", "hmm"), msg(4, "assistant", "x".repeat(30)), msg(5, "user", "latest")];
    expect(conversationExcerpt(messages)).toBe(`[user]\nold question\n\n[assistant]\n${"x".repeat(30)}\n\n[user]\nlatest`);
    expect(conversationExcerpt(messages, 60)).toBe(`[assistant]\n${"x".repeat(30)}\n\n[user]\nlatest`);
  });

  it("fences the conversation as data and carries earlier side questions", () => {
    const prompt = buildSidePrompt("[user]\nhi", [{ role: "user", text: "q1" }, { role: "assistant", text: "a1" }, { role: "error", text: "boom" }], "q2");
    expect(prompt).toContain("<main_conversation>\n[user]\nhi\n</main_conversation>");
    expect(prompt).toContain("[user]\nq1\n\n[you]\na1");
    expect(prompt).not.toContain("boom");
    expect(prompt.endsWith("Question: q2")).toBe(true);
  });

  it("asks read-only in the conversation's workspace, one question at a time, and records the answer", async () => {
    const ask = () =>
      useSideChat.getState().ask("claude/s1", { engine: "claude", workspacePath: "/ws", messages: [msg(1, "user", "build it")], question: " why X? " });
    ask();
    ask(); // ignored while pending
    expect(turns.calls).toHaveLength(1);
    expect(turns.calls[0]).toMatchObject({ engine: "claude", workspacePath: "/ws", permissionMode: "review" });
    expect(turns.calls[0].prompt).toContain("build it");
    expect(useSideChat.getState().threads["claude/s1"]).toEqual({ entries: [{ role: "user", text: "why X?" }], pending: true });
    turns.next[0].resolve({ text: "because Y" });
    await flush();
    expect(useSideChat.getState().threads["claude/s1"].entries.at(-1)).toEqual({ role: "assistant", text: "because Y" });
  });

  it("shows a failure, and a stopped question leaves no late answer", async () => {
    useSideChat.getState().ask("k", { engine: "codex", workspacePath: "/ws", messages: [], question: "a" });
    turns.next[0].reject(new Error("engine crashed"));
    await flush();
    expect(useSideChat.getState().threads.k.entries.at(-1)).toEqual({ role: "error", text: "engine crashed" });

    useSideChat.getState().ask("k", { engine: "codex", workspacePath: "/ws", messages: [], question: "b" });
    useSideChat.getState().cancel("k");
    expect(turns.interrupt).toHaveBeenCalled();
    turns.next[1].resolve({ text: "too late" });
    await flush();
    expect(useSideChat.getState().threads.k.entries.map((e) => e.text)).not.toContain("too late");
    useSideChat.getState().clear("k");
    expect(useSideChat.getState().threads.k).toBeUndefined();
  });
});
