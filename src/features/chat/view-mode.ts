import { useSyncExternalStore } from "react";
import { writeStored } from "@/lib/storage";

/**
 * 对话详略（like Claude's Verbose / Normal / Summary view modes). A per-device
 * display preference, not a setting of any engine:
 * - verbose: every thinking / tool group stays expanded
 * - normal: today's behavior (the live group opens, settled ones fold)
 * - summary: only user and assistant text; thinking / tool groups are hidden
 *   (the group of a turn still running stays, so progress is visible)
 */
export type ChatViewMode = "verbose" | "normal" | "summary";

export const CHAT_VIEW_MODE_KEY = "ccgui-next.chat.viewMode:v1";
const CHANGED = "ccgui-next:chat-view-mode:changed";
const MODES: ChatViewMode[] = ["verbose", "normal", "summary"];

function read(): ChatViewMode {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(CHAT_VIEW_MODE_KEY);
  } catch {
    // storage unavailable: default
  }
  return MODES.includes(raw as ChatViewMode) ? (raw as ChatViewMode) : "normal";
}

let snapshot: ChatViewMode = typeof window === "undefined" ? "normal" : read();
const listeners = new Set<() => void>();
if (typeof window !== "undefined") {
  const refresh = () => {
    snapshot = read();
    for (const listener of listeners) listener();
  };
  window.addEventListener(CHANGED, refresh);
  window.addEventListener("storage", (event) => {
    if (event.key === CHAT_VIEW_MODE_KEY) refresh();
  });
}

export function getChatViewMode(): ChatViewMode {
  return snapshot;
}

export function setChatViewMode(mode: ChatViewMode): void {
  writeStored(CHAT_VIEW_MODE_KEY, mode);
  window.dispatchEvent(new Event(CHANGED));
}

export function useChatViewMode(): ChatViewMode {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => snapshot,
    () => "normal",
  );
}
