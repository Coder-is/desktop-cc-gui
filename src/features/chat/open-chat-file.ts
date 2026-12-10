import { useMemo } from "react";
import { useFilesStore } from "@/features/files/store";
import { readRemoteAware } from "@/features/files/remote-files";
import { ipc } from "@/lib/ipc";
import { resolveFilePath } from "@/lib/fileLinks";
import { showChatImagePreview } from "./chat-image-preview";
import { resolveChatFileLink } from "./file-link-resolution";

/** Pictures that preview in place: the raster formats the file reader returns
 *  as images (files.rs `is_image`). SVG is left to the editor tab, in line
 *  with the transcript never rendering SVG inline (tool images, Markdown). */
const PREVIEWABLE_IMAGE = /\.(png|jpe?g|gif|webp|bmp|ico)$/i;

/** Bumped by every open. A picture's preview — or its fallback editor tab —
 *  lands only while its click is still the newest, so a slow read never
 *  covers or replaces what the user opened after it. */
let openRequest = 0;

/** The picture's `data:` URL, or null when it cannot be previewed
 *  (unreadable, over the reader's 5 MB image limit, not a picture after all).
 *  Same reader as the editor tab, remote workspaces included, so the preview
 *  shows exactly what opening the file would have. */
async function readPicture(path: string): Promise<string | null> {
  try {
    const content = await readRemoteAware(path, (p) => ipc.readFile(p));
    return content.kind === "image" && content.dataUrl ? content.dataUrl : null;
  } catch {
    return null;
  }
}

/**
 * Open a path the transcript names (a file chip, a markdown file link). A
 * picture previews in place over the conversation (chat-image-preview.ts:
 * click outside, Escape or × closes); anything else — and a picture that
 * cannot be previewed, whose editor tab then says why — opens in the center
 * editor. Async on purpose: a path that only exists nested below the
 * workspace root (outer folder opened as workspace) is found through the
 * index fallback instead of dead-ending in a not-found tab.
 *
 * Resolution can reject only by returning null, so an unresolvable path is a
 * silent no-op — the same contract the markdown links already rely on.
 */
export function openChatFilePath(rawPath: string, workspacePath: string): void {
  const request = ++openRequest;
  void resolveChatFileLink(rawPath, workspacePath).then(async (path) => {
    if (!path) return;
    if (PREVIEWABLE_IMAGE.test(path)) {
      const src = await readPicture(path);
      if (request !== openRequest) return;
      if (src) {
        showChatImagePreview({ src, name: path.split(/[\\/]/).pop() || path });
        return;
      }
    }
    void useFilesStore.getState().openFile(path);
  });
}

/** Opener bound to one session workspace, handed down to the tool chips. */
export interface ChatFileOpener {
  /** False for paths the resolver rejects outright (`~/`, `../`): a chip for
   *  them would be a button that never opens anything. */
  canOpen: (rawPath: string) => boolean;
  open: (rawPath: string) => void;
}

/** Null without a workspace root: a relative tool path has nothing to anchor
 *  on, and an affordance that always no-ops is worse than no affordance.
 *  Memoized on the root — the opener reaches memoized tool rows, and a fresh
 *  object per render would re-render every settled row on each stream flush. */
export function useChatFileOpener(workspacePath: string): ChatFileOpener | null {
  const root = workspacePath.trim();
  return useMemo(
    () =>
      root
        ? {
            canOpen: (rawPath: string) => resolveFilePath(rawPath, root) !== null,
            open: (rawPath: string) => openChatFilePath(rawPath, root),
          }
        : null,
    [root],
  );
}
