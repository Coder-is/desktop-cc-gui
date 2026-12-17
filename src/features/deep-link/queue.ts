/**
 * Front-end side of the ccgui:// link queue: one confirmation dialog at a
 * time, in arrival order. The backend keeps every link until it is
 * acknowledged, so a reload between pulling and showing loses nothing; a pull
 * replaces the local copy (fresh `replacesAccount`), minus links already
 * finished here whose acknowledgement may still be in flight.
 */
import { subscribeTauriEvent } from "@/hooks/use-tauri-event";
import { deepLinkApi, type PendingDeepLink } from "./api";

export interface DeepLinkSnapshot {
  /** The link whose dialog is showing. */
  current: PendingDeepLink | null;
  /** Links queued behind it. */
  waiting: number;
}

const EMPTY: DeepLinkSnapshot = { current: null, waiting: 0 };

let queue: PendingDeepLink[] = [];
let snapshot: DeepLinkSnapshot = EMPTY;
const finished = new Set<number>();
const listeners = new Set<() => void>();
let syncing: Promise<void> | null = null;
let syncAgain = false;

function publish(next: PendingDeepLink[]) {
  queue = next;
  const current = queue[0] ?? null;
  snapshot = current ? { current, waiting: queue.length - 1 } : EMPTY;
  for (const cb of listeners) cb();
}

export function subscribeDeepLinks(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function deepLinkSnapshot(): DeepLinkSnapshot {
  return snapshot;
}

/** Pull the backend queue; calls made while a pull runs fold into one more pull. */
export function syncDeepLinks(): Promise<void> {
  if (syncing) {
    syncAgain = true;
    return syncing;
  }
  syncing = (async () => {
    try {
      do {
        syncAgain = false;
        try {
          const links = await deepLinkApi.pending();
          // Ids are never reused: once the backend has dropped a finished link
          // there is nothing left to filter for it.
          for (const id of [...finished]) {
            if (!links.some((link) => link.id === id)) finished.delete(id);
          }
          publish(links.filter((link) => !finished.has(link.id)));
        } catch {
          // Not the main window, or the command is missing: nothing to show.
        }
      } while (syncAgain);
    } finally {
      syncing = null;
    }
  })();
  return syncing;
}

/** The dialog of `id` closed (confirmed, cancelled or dismissed): show the next one. */
export function finishDeepLink(id: number) {
  finished.add(id);
  publish(queue.filter((link) => link.id !== id));
  void deepLinkApi
    .ack(id)
    .catch(() => {})
    .then(() => syncDeepLinks());
}

/** Listen for new links and pull what arrived before the page was ready. */
export function startDeepLinks(): () => void {
  const stop = subscribeTauriEvent(() => deepLinkApi.onPending(() => void syncDeepLinks()));
  void syncDeepLinks();
  return stop;
}

/** Test hook: forget all local state. */
export function resetDeepLinksForTests() {
  queue = [];
  snapshot = EMPTY;
  finished.clear();
  syncing = null;
  syncAgain = false;
  for (const cb of listeners) cb();
}
