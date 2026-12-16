import { describe, expect, it } from "vitest";
import type { Message } from "@/lib/ipc";
import type { SessionState } from "./store/stream";
import { awaitingUserKeys } from "./use-chat-sidebar";

const msg = (seq: number, role: string, extra: Partial<Message> = {}): Message => ({ seq, role, text: "", ts: null, ...extra });
const session = (messages: Message[]) => ({ messages }) as unknown as SessionState;

describe("awaitingUserKeys", () => {
  it("lists loaded sessions whose turn waits on the user", () => {
    const pendingQuestion = [msg(1, "user"), msg(2, "question", { question: { status: "pending" } } as never)];
    const answered = [msg(1, "user"), msg(2, "question", { question: { status: "answered" } } as never), msg(3, "assistant")];
    // A question from an earlier turn does not count for the current one.
    const oldQuestion = [msg(1, "user"), msg(2, "question", { question: { status: "pending" } } as never), msg(3, "user")];
    const plan = [msg(1, "user"), msg(2, "plan_review", { planReview: { status: "awaiting_review" } } as never)];
    const key = awaitingUserKeys({
      "claude/q": session(pendingQuestion),
      "claude/a": session(answered),
      "codex/old": session(oldQuestion),
      "codex/plan": session(plan),
      "claude/empty": session([]),
      "claude/missing": undefined,
    });
    expect(key).toBe("claude/q|codex/plan");
    expect(awaitingUserKeys({})).toBe("");
  });

  it("answers from the cache while a session's messages are unchanged", () => {
    const messages = [msg(1, "user"), msg(2, "question", { question: { status: "pending" } } as never)];
    const bySession = { "claude/q": session(messages) };
    expect(awaitingUserKeys(bySession)).toBe("claude/q");
    // Same array identity: the earlier answer is reused even though the row
    // was mutated in place (the store never does that — it replaces arrays).
    (messages[1] as unknown as { question: { status: string } }).question.status = "answered";
    expect(awaitingUserKeys(bySession)).toBe("claude/q");
    // A new array (how the store records a change) is evaluated again.
    expect(awaitingUserKeys({ "claude/q": session([...messages]) })).toBe("");
  });
});
