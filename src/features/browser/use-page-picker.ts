import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { isWeb } from "@/lib/transport";
import { useBrowserOccluded } from "./occlusion";
import { pageMarks, readPick, usePageNotes, useTabNotes, type PageMark } from "./page-notes";
import { browserNotes } from "./webview";

/** How soon a click on the page shows up in the app. Only asked while the
 *  user is picking and the page is on screen. */
const POLL_MS = 200;
/** A page that loads or navigates answers with errors for a while. */
const GIVE_UP_MS = 10_000;

interface Reply {
  on: boolean;
  left: boolean;
  seq: number;
  picked: unknown;
}

function readReply(value: unknown): Reply {
  const v = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  return {
    on: v.on === true,
    left: v.left === true,
    seq: typeof v.seq === "number" && Number.isSafeInteger(v.seq) && v.seq >= 0 ? v.seq : 0,
    picked: v.picked ?? null,
  };
}

/** Which run of the loop below owns a tab's layer. Taking it down waits for
 *  the call that is still on its way, and by then a newer run may have put
 *  its own one up. */
const owners = new Map<string, symbol>();

/**
 * Keeps the picking layer of「标注页面」over one browser tab while the user is
 * picking, and moves what they click into the notes. Leaving the tab ends it;
 * a dialog of the app over the page only pauses it.
 */
export function usePagePicker(tabId: string, active: boolean): void {
  const occluded = useBrowserOccluded();
  const { picking, notes, draft } = useTabNotes(tabId);
  const target = draft?.pick ?? null;
  const marks = useMemo(
    () => pageMarks({ notes, draft: target ? { pick: target, text: "" } : null }),
    [notes, target],
  );
  const marksRef = useRef<PageMark[]>(marks);
  useLayoutEffect(() => {
    marksRef.current = marks;
  }, [marks]);

  useEffect(() => {
    if (!active) usePageNotes.getState().stop(tabId);
  }, [active, tabId]);
  useEffect(() => () => usePageNotes.getState().stop(tabId), [tabId]);

  const live = picking && active && !occluded && !isWeb;
  useEffect(() => {
    if (!live) return;
    const self = Symbol(tabId);
    owners.set(tabId, self);
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let on = false;
    let seen = 0;
    let drawn: PageMark[] | null = null;
    let answered = Date.now();

    const step = async (): Promise<void> => {
      const wanted = marksRef.current;
      try {
        const reply = readReply(
          await browserNotes(
            tabId,
            on ? { action: "poll", seen, marks: wanted === drawn ? null : wanted } : { action: "start", marks: wanted },
          ),
        );
        if (disposed) return;
        const { stop, pick } = usePageNotes.getState();
        answered = Date.now();
        drawn = wanted;
        if (reply.left) return stop(tabId);
        // Gone without the user leaving: the page navigated or rebuilt itself.
        // The next step puts the layer up again.
        if (!on || !reply.on) seen = reply.on ? reply.seq : 0;
        else if (reply.picked && reply.seq > seen) {
          seen = reply.seq;
          const picked = readPick(reply.picked);
          if (picked) pick(tabId, picked);
        }
        on = reply.on;
      } catch (error) {
        if (disposed) return;
        on = false;
        if (Date.now() - answered > GIVE_UP_MS) return usePageNotes.getState().fail(tabId, String(error));
      }
      timer = setTimeout(run, POLL_MS);
    };
    let running = Promise.resolve();
    function run() {
      running = step();
    }
    run();

    return () => {
      disposed = true;
      clearTimeout(timer);
      owners.delete(tabId);
      void running.then(() => {
        if (!owners.has(tabId)) void browserNotes(tabId, { action: "stop" }).catch(() => {});
      });
    };
  }, [live, tabId]);
}
