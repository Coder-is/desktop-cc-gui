import { create } from "zustand";
import { ipc, type RequestSize } from "@/lib/ipc";

/**
 * How large the next request of each Claude Code conversation is, by session
 * key; read off the transcript (src-tauri/src/history/request_size.rs).
 *
 * Every model call carries the whole conversation, images included, and every
 * tool result is followed by another call. A conversation that kept taking
 * screenshots sends tens of MB each time: on a slow line that is minutes in
 * which nothing can come back, and it looks just like an upstream that does
 * not answer.
 */

const MB = 1024 * 1024;

/** On the slowest line measured (about 0.13 MB/s) this much takes the whole
 *  minute after which a quiet turn is flagged. */
export const LARGE_REQUEST_BYTES = 8 * MB;
/** Little room left below `REQUEST_LIMIT_BYTES`. */
const HUGE_REQUEST_BYTES = 24 * MB;
/** The API refuses a request above this. */
export const REQUEST_LIMIT_BYTES = 32 * MB;

/** What there is to say about a size: nothing, that it is large, that it comes
 *  close to the limit. */
export type RequestSizeLevel = 0 | 1 | 2;

export function requestSizeLevel(bytes: number): RequestSizeLevel {
  if (bytes < LARGE_REQUEST_BYTES) return 0;
  return bytes < HUGE_REQUEST_BYTES ? 1 : 2;
}

interface RequestSizesState {
  byKey: Record<string, RequestSize>;
  /** The level at which the user closed the reminder. */
  dismissed: Record<string, RequestSizeLevel>;
}

export const useRequestSizes = create<RequestSizesState>(() => ({ byKey: {}, dismissed: {} }));

/** Bytes of session `key`'s next request when it is large, null otherwise. */
export function largeRequestOf(key: string): number | null {
  const bytes = useRequestSizes.getState().byKey[key]?.bytes ?? 0;
  return requestSizeLevel(bytes) > 0 ? bytes : null;
}

/** Newest read per session: an older, slower one must not overwrite it. */
const newestRead = new Map<string, number>();
let reads = 0;

/** Read the size again. Only Claude Code's requests can be told from its
 *  transcript; a read that fails leaves the last figure standing. */
export async function refreshRequestSize(key: string): Promise<void> {
  const sessionId = key.startsWith("claude/") ? key.slice("claude/".length) : "";
  if (!sessionId) return;
  const mine = ++reads;
  newestRead.set(key, mine);
  try {
    const size = await ipc.sessionRequestSize("claude", sessionId);
    if (newestRead.get(key) !== mine) return;
    useRequestSizes.setState((state) => {
      const { [key]: _old, ...byKey } = state.byKey;
      if (size) byKey[key] = size;
      if (requestSizeLevel(size?.bytes ?? 0) > 0) return { byKey };
      // Small again, so growing large once more is news.
      const { [key]: _closed, ...dismissed } = state.dismissed;
      return { byKey, dismissed };
    });
  } catch (error) {
    console.warn("[request-size] not read:", error);
  }
}

/** The user has read the reminder: quiet until there is more to say. */
export function dismissLargeRequest(key: string) {
  useRequestSizes.setState((state) => ({
    dismissed: { ...state.dismissed, [key]: requestSizeLevel(state.byKey[key]?.bytes ?? 0) },
  }));
}
