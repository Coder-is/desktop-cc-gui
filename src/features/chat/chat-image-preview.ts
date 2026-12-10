/**
 * In-place preview of a picture the transcript names — a tool call's file
 * chip or a file link in a reply. The image opens over the current window
 * (`ChatImagePreviewHost`, the shared `ImageLightbox`): a click outside the
 * picture, Escape or × closes it, and the conversation stays where it was
 * instead of being swapped for an editor tab.
 *
 * One preview per window, owned here rather than by the row that asked for
 * it: the timeline is a virtual list (a row scrolled away by a streaming
 * reply unmounts), and split panes would otherwise each open their own copy.
 * Same shape as the other app-root hosts (probe-confirm.ts, lib/grant.ts).
 */

export interface ChatImagePreview {
  /** `data:` URL of the picture, as the file reader returned it. */
  src: string;
  /** File name shown in the lightbox header. */
  name: string;
}

let current: ChatImagePreview | null = null;
const listeners = new Set<() => void>();

function emit() {
  for (const cb of listeners) cb();
}

/** Show `preview`, replacing whatever picture is open. */
export function showChatImagePreview(preview: ChatImagePreview): void {
  current = preview;
  emit();
}

export function closeChatImagePreview(): void {
  if (current === null) return;
  current = null;
  emit();
}

/** useSyncExternalStore wiring for ChatImagePreviewHost. */
export function subscribeChatImagePreview(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function currentChatImagePreview(): ChatImagePreview | null {
  return current;
}
