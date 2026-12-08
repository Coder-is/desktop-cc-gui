import { create } from "zustand";
import { ipc, type BotRoutineRun } from "@/lib/ipc";

/**
 * 收件箱 (Codex's triage inbox for automations): finished routine runs of
 * every bot, newest first, with read / unread. Runs whose answer says it found
 * nothing are filed as read by the backend when saved.
 */
export interface InboxItem {
  run: BotRoutineRun;
  routineName: string;
}

interface InboxStore {
  items: InboxItem[];
  loaded: boolean;
  error: string | null;
  load: () => Promise<void>;
  mark: (items: InboxItem[], read: boolean) => Promise<void>;
}

export const useInboxStore = create<InboxStore>((set, get) => ({
  items: [],
  loaded: false,
  error: null,
  load: async () => {
    try {
      set({ items: await ipc.botInbox(), loaded: true, error: null });
    } catch (error) {
      set({ loaded: true, error: String((error as Error)?.message ?? error) });
    }
  },
  mark: async (items, read) => {
    if (items.length === 0) return;
    await ipc.botInboxMark(
      items.map((item) => ({ routineId: item.run.routineId, runId: item.run.id })),
      read,
    );
    const ids = new Set(items.map((item) => item.run.id));
    set({ items: get().items.map((item) => (ids.has(item.run.id) ? { ...item, run: { ...item.run, read } } : item)) });
  },
}));

export function unreadCount(items: InboxItem[]): number {
  return items.filter((item) => !item.run.read).length;
}
