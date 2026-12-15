import { afterEach, describe, expect, it } from "vitest";
import type { Message } from "@/lib/ipc";
import {
  MAX_SESSION_LINKS,
  linkSuccessor,
  messagesBeforeCut,
  migrateSessionLink,
  parseNativeKey,
  persistSessionLinks,
  readPersistedSessionLinks,
  withSessionLink,
  type SessionLink,
} from "./session-links";

const link = (sessionId: string, cutAt: number): SessionLink => ({
  source: { engine: "claude", sessionId, workspacePath: "/ws" },
  cutAt,
});

afterEach(() => localStorage.clear());

describe("session links", () => {
  it("round-trips through localStorage and drops malformed entries", () => {
    persistSessionLinks({ "codex/a": link("s1", 1) });
    expect(readPersistedSessionLinks()).toEqual({ "codex/a": link("s1", 1) });
    localStorage.setItem(
      "ccgui-next.sessionLinks:v1",
      JSON.stringify({
        ok: link("s2", 2),
        noSource: { cutAt: 1 },
        emptyId: { source: { engine: "x", sessionId: "", workspacePath: "/" }, cutAt: 1 },
        badCut: { source: { engine: "x", sessionId: "y", workspacePath: "/" }, cutAt: "1" },
      }),
    );
    expect(readPersistedSessionLinks()).toEqual({ ok: link("s2", 2) });
    localStorage.setItem("ccgui-next.sessionLinks:v1", "[1,2]");
    expect(readPersistedSessionLinks()).toEqual({});
  });

  it("keeps only the newest links when there are too many", () => {
    const links: Record<string, SessionLink> = {};
    for (let i = 0; i < MAX_SESSION_LINKS + 5; i++) links[`codex/${i}`] = link(`s${i}`, i);
    persistSessionLinks(links);
    const stored = readPersistedSessionLinks();
    expect(Object.keys(stored)).toHaveLength(MAX_SESSION_LINKS);
    expect(stored["codex/0"]).toBeUndefined();
    expect(stored[`codex/${MAX_SESSION_LINKS + 4}`]).toBeDefined();
  });

  it("sets, deletes and migrates a link without touching unrelated ones", () => {
    const base = { "codex/a": link("s1", 1) };
    expect(withSessionLink(base, "codex/missing", null)).toBe(base);
    const added = withSessionLink(base, "new:codex:/ws", link("s2", 2));
    expect(Object.keys(added)).toEqual(["codex/a", "new:codex:/ws"]);
    const moved = migrateSessionLink(added, "new:codex:/ws", "codex/b");
    expect(moved).toEqual({ "codex/a": link("s1", 1), "codex/b": link("s2", 2) });
    expect(migrateSessionLink(moved, "new:codex:/ws", "codex/c")).toBe(moved);
  });

  it("finds the latest continuation of a session, ignoring unsent ones", () => {
    const links = {
      "codex/old": link("s1", 1),
      "codex/new": link("s1", 5),
      "new:kimi:/ws": link("s1", 9),
      "codex/other": link("s2", 7),
    };
    expect(linkSuccessor(links, "claude", "s1")?.key).toBe("codex/new");
    expect(linkSuccessor(links, "claude", "s9")).toBeNull();
    expect(parseNativeKey("codex/abc-1")).toEqual({ engine: "codex", sessionId: "abc-1" });
    expect(parseNativeKey("new:codex:/ws")).toBeNull();
  });

  it("cuts the source at the switch time; rows without a time stay with their turn", () => {
    const at = (iso: string) => iso;
    const messages: Message[] = [
      { seq: 1, role: "user", text: "q1", ts: at("2026-12-15T08:00:00Z") },
      { seq: 2, role: "tool", text: "Read", ts: null },
      { seq: 3, role: "assistant", text: "a1", ts: at("2026-12-15T08:00:05Z") },
      { seq: 4, role: "user", text: "later, in the original session", ts: at("2026-12-15T09:00:00Z") },
      { seq: 5, role: "assistant", text: "a2", ts: null },
    ];
    const cut = Date.parse("2026-12-15T08:30:00Z");
    expect(messagesBeforeCut(messages, cut).map((m) => m.seq)).toEqual([1, 2, 3]);
    expect(messagesBeforeCut(messages, Date.parse("2026-12-16T00:00:00Z"))).toHaveLength(5);
  });

  it("reads epoch times stored as digits (kimi / dsh), in milliseconds or seconds", () => {
    const cut = Date.parse("2026-12-15T08:30:00Z");
    const before = Date.parse("2026-12-15T08:00:00Z");
    const after = Date.parse("2026-12-15T09:00:00Z");
    const messages: Message[] = [
      { seq: 1, role: "user", text: "ms", ts: String(before) },
      { seq: 2, role: "assistant", text: "s", ts: String(Math.floor(before / 1000)) },
      { seq: 3, role: "user", text: "later", ts: String(after) },
    ];
    expect(messagesBeforeCut(messages, cut).map((m) => m.seq)).toEqual([1, 2]);
  });
});
