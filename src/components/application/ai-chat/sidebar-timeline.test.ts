import { describe, expect, it } from "vitest";
import { bucketTimeline, isPriorityThread, nextThreadNeedingYou } from "./sidebar-timeline";
import type { AiChatThread } from "./sidebar-types";

const labels = { priority: "优先事项", today: "今天", yesterday: "昨天", older: "更早" };
// Wednesday 2026-12-16 15:00 local time.
const now = new Date(2026, 11, 16, 15, 0, 0);
const at = (y: number, m: number, d: number, h = 12) => new Date(y, m - 1, d, h).getTime();
const thread = (id: string, updatedAt: number, extra: Partial<AiChatThread> = {}): AiChatThread => ({
  id,
  label: id,
  time: "",
  updatedAt,
  ...extra,
});

describe("bucketTimeline", () => {
  it("puts chats into today / yesterday / weekday / month buckets, newest first", () => {
    const buckets = bucketTimeline(
      [
        thread("old-year", at(2025, 11, 3)),
        thread("today-early", at(2026, 12, 16, 1)),
        thread("mon", at(2026, 12, 14)),
        thread("yday", at(2026, 12, 15, 23)),
        thread("today-late", at(2026, 12, 16, 14)),
        thread("this-month", at(2026, 12, 2)),
        thread("last-month", at(2026, 11, 20)),
        thread("sat", at(2026, 12, 12)),
        thread("unknown", 0),
      ],
      now,
      labels,
      "zh-CN",
    );
    expect(buckets.map((b) => [b.key, b.label, b.threads.map((t) => t.id)])).toEqual([
      ["today", "今天", ["today-late", "today-early"]],
      ["yesterday", "昨天", ["yday"]],
      ["day-2", "星期一", ["mon"]],
      ["day-4", "星期六", ["sat"]],
      ["m-2026-12", "12月", ["this-month"]],
      ["m-2026-11", "11月", ["last-month"]],
      ["m-2025-11", "2025年11月", ["old-year"]],
      ["older", "更早", ["unknown"]],
    ]);
  });

  it("pulls chats that need you into 优先事项 first, waiting-for-reply before unseen", () => {
    const buckets = bucketTimeline(
      [
        thread("plain", at(2026, 12, 16, 10)),
        thread("unseen-new", at(2026, 12, 16, 9), { unseen: true }),
        thread("awaiting-old", at(2026, 12, 10), { awaitingUser: true }),
        thread("unseen-old", at(2026, 12, 1), { unseen: true }),
      ],
      now,
      labels,
      "zh-CN",
    );
    expect(buckets[0]).toMatchObject({ key: "priority", label: "优先事项" });
    expect(buckets[0].threads.map((t) => t.id)).toEqual(["awaiting-old", "unseen-new", "unseen-old"]);
    // Not listed twice.
    expect(buckets.slice(1).flatMap((b) => b.threads.map((t) => t.id))).toEqual(["plain"]);
    expect(isPriorityThread(thread("x", 0, { streaming: true }))).toBe(false);
  });

  it("counts calendar days, not 24-hour spans", () => {
    // 23:59 yesterday is 「昨天」 even at 00:01 today.
    const justAfterMidnight = new Date(2026, 11, 16, 0, 1);
    const buckets = bucketTimeline([thread("late", at(2026, 12, 15, 23))], justAfterMidnight, labels, "en-US");
    expect(buckets.map((b) => b.key)).toEqual(["yesterday"]);
    expect(bucketTimeline([], now, labels, "en-US")).toEqual([]);
  });
});

describe("nextThreadNeedingYou", () => {
  const walk = (threads: AiChatThread[], from: string | null = null) => {
    let inView = from;
    const shown = new Map<string, number>();
    return {
      press: () => (inView = nextThreadNeedingYou(threads, inView, shown) ?? inView),
      goTo: (id: string | null) => (inView = id),
      set: (next: AiChatThread[]) => (threads = next),
    };
  };
  const awaiting = (id: string, updatedAt: number) => thread(id, updatedAt, { awaitingUser: true });
  const unseen = (id: string, updatedAt: number) => thread(id, updatedAt, { unseen: true });

  it("has nowhere to go when nothing needs you", () => {
    expect(nextThreadNeedingYou([thread("a", 1)], null, new Map())).toBeNull();
    expect(nextThreadNeedingYou([], "a", new Map())).toBeNull();
  });

  it("starts with what waits for an answer, then goes to the unread ones", () => {
    const w = walk([unseen("read-me", 9), thread("plain", 8), awaiting("ask-old", 1), awaiting("ask-new", 5)], "plain");
    expect([w.press(), w.press(), w.press()]).toEqual(["ask-new", "ask-old", "read-me"]);
  });

  it("reaches every chat although unanswered ones stay on the list", () => {
    const w = walk([awaiting("a", 4), awaiting("b", 3), unseen("c", 2), unseen("d", 1)]);
    expect([w.press(), w.press(), w.press()]).toEqual(["a", "b", "c"]);
    // Opening c marked it as seen.
    w.set([awaiting("a", 4), awaiting("b", 3), unseen("d", 1)]);
    expect(w.press()).toBe("d");
    w.set([awaiting("a", 4), awaiting("b", 3)]);
    expect([w.press(), w.press(), w.press()]).toEqual(["a", "b", "a"]);
  });

  it("does not walk back to the chat it started from before the others", () => {
    const w = walk([awaiting("a", 3), awaiting("b", 2), awaiting("c", 1)], "a");
    expect([w.press(), w.press(), w.press()]).toEqual(["b", "c", "a"]);
  });

  it("goes to a shown chat again once it has moved on", () => {
    const w = walk([awaiting("a", 3), awaiting("b", 2), awaiting("c", 1)]);
    expect([w.press(), w.press()]).toEqual(["a", "b"]);
    // a was answered, ran on and asks again.
    w.set([awaiting("a", 9), awaiting("b", 2), awaiting("c", 1)]);
    expect([w.press(), w.press()]).toEqual(["a", "c"]);
  });

  it("offers the active chat only when it is the only one", () => {
    // Covered by a file or the settings page it counts as not in view.
    expect(nextThreadNeedingYou([awaiting("a", 1)], null, new Map())).toBe("a");
    expect(nextThreadNeedingYou([awaiting("a", 1)], "a", new Map())).toBe("a");
    expect(nextThreadNeedingYou([awaiting("a", 2), unseen("b", 1)], "a", new Map())).toBe("b");
  });
});
