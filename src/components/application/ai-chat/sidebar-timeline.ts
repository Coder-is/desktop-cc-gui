/** The sidebar's 按时间 view: every chat, newest first, in date buckets
 *  (今天 / 昨天 / weekday for the rest of the past week / month), with the
 *  chats that need you pulled up front into 优先事项 — a question, approval
 *  or plan still waiting for your answer, or a turn that finished in the
 *  background and you have not looked at yet. Pure so it is testable without
 *  a clock or a locale. */

import type { AiChatThread } from "./sidebar-types";

export interface TimelineBucket {
  /** Stable within a day; doubles as the collapse key. */
  key: string;
  label: string;
  threads: AiChatThread[];
}

export interface TimelineLabels {
  priority: string;
  today: string;
  yesterday: string;
  older: string;
}

const DAY_MS = 86_400_000;

/** Calendar days between two local dates (DST-safe: compared as UTC dates). */
function dayDiff(now: Date, then: Date): number {
  const a = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const b = Date.UTC(then.getFullYear(), then.getMonth(), then.getDate());
  return Math.round((a - b) / DAY_MS);
}

/** Needs you now: waiting for your answer, or finished unseen. */
export function isPriorityThread(thread: AiChatThread): boolean {
  return thread.awaitingUser === true || thread.unseen === true;
}

export function bucketTimeline(
  threads: readonly AiChatThread[],
  now: Date,
  labels: TimelineLabels,
  locale: string | undefined,
): TimelineBucket[] {
  const weekday = new Intl.DateTimeFormat(locale, { weekday: "long" });
  // zh / ja spell a long month in words (「十二月」); the app writes 「12月」.
  const month = new Intl.DateTimeFormat(locale, { month: /^(zh|ja)/i.test(locale ?? "") ? "numeric" : "long" });
  const yearMonth = new Intl.DateTimeFormat(locale, { year: "numeric", month: "long" });
  const priority: AiChatThread[] = [];
  const buckets = new Map<string, TimelineBucket>();
  const order: { key: string; rank: number }[] = [];
  const bucket = (key: string, label: string, rank: number) => {
    let b = buckets.get(key);
    if (!b) {
      b = { key, label, threads: [] };
      buckets.set(key, b);
      order.push({ key, rank });
    }
    return b;
  };
  const sorted = [...threads].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  for (const thread of sorted) {
    if (isPriorityThread(thread)) {
      priority.push(thread);
      continue;
    }
    const at = thread.updatedAt ?? 0;
    if (at <= 0) {
      bucket("older", labels.older, Number.MAX_SAFE_INTEGER).threads.push(thread);
      continue;
    }
    const then = new Date(at);
    const diff = dayDiff(now, then);
    if (diff <= 0) bucket("today", labels.today, 0).threads.push(thread);
    else if (diff === 1) bucket("yesterday", labels.yesterday, 1).threads.push(thread);
    else if (diff < 7) bucket(`day-${diff}`, weekday.format(then), diff).threads.push(thread);
    else {
      const y = then.getFullYear();
      const m = then.getMonth();
      const label = y === now.getFullYear() ? month.format(then) : yearMonth.format(then);
      // Months sort after the week, newest first.
      const rank = 7 + (now.getFullYear() - y) * 12 + (now.getMonth() - m);
      bucket(`m-${y}-${String(m + 1).padStart(2, "0")}`, label, rank).threads.push(thread);
    }
  }
  // Waiting for an answer first, then the unseen ones; newest first within.
  priority.sort((a, b) => Number(b.awaitingUser === true) - Number(a.awaitingUser === true));
  const out: TimelineBucket[] = [];
  if (priority.length > 0) out.push({ key: "priority", label: labels.priority, threads: priority });
  order.sort((a, b) => a.rank - b.rank);
  for (const { key } of order) out.push(buckets.get(key)!);
  return out;
}
