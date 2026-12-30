import { useEffect, useRef, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import MessageSquareQuote from "lucide-react/dist/esm/icons/message-square-quote";
import type { ComposerInputHandle } from "@/components/application/ai-chat/ai-chat-composer";
import { Button } from "@/components/base/buttons/button";
import {
  buttonSpot,
  formatQuote,
  quotableRange,
  quotableText,
  type ButtonSpot,
} from "./quote-selection";

/** The selection counts as made once it stops changing for this long. */
const SETTLE_MS = 120;

/**
 * 「引用到输入框」: floats next to text the user selected in the conversation
 * and puts it into the composer as a quote, so a remark can say what it is
 * about. Mounted once per pane, over the timelines.
 *
 * Not shown while a question or plan card has the composer's place: the quote
 * would go somewhere the user cannot see.
 */
export function QuoteSelection({
  rootRef,
  composerInputRef,
}: {
  /** Positioned box around the timelines; only text in here can be quoted. */
  rootRef: RefObject<HTMLElement | null>;
  composerInputRef: RefObject<ComposerInputHandle | null>;
}) {
  const { t } = useTranslation();
  const [spot, setSpot] = useState<ButtonSpot | null>(null);
  const shownRef = useRef(false);
  shownRef.current = spot !== null;

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    let timer = 0;
    let frame = 0;
    let pressed = false;

    const place = () => {
      const range = composerInputRef.current ? quotableRange(root) : null;
      setSpot(range && buttonSpot([...range.getClientRects()], root.getBoundingClientRect()));
    };
    const settle = () => {
      clearTimeout(timer);
      timer = window.setTimeout(place, SETTLE_MS);
    };
    // Also fires for every caret move in the composer, so it only looks.
    const onSelectionChange = () => {
      if (document.getSelection()?.isCollapsed ?? true) {
        clearTimeout(timer);
        setSpot(null);
      } else if (!pressed) {
        settle();
      }
    };
    // Mid-drag the selection is still growing.
    const onPointerDown = () => {
      pressed = true;
    };
    const onPointerEnd = () => {
      pressed = false;
      settle();
    };
    // Follow the text while the timeline scrolls, by hand or by streaming.
    const onMove = () => {
      if (frame || pressed || (document.getSelection()?.isCollapsed ?? true)) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        place();
      });
    };

    document.addEventListener("selectionchange", onSelectionChange);
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("pointerup", onPointerEnd, true);
    document.addEventListener("pointercancel", onPointerEnd, true);
    root.addEventListener("scroll", onMove, { capture: true, passive: true });
    window.addEventListener("resize", onMove);
    return () => {
      document.removeEventListener("selectionchange", onSelectionChange);
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("pointerup", onPointerEnd, true);
      document.removeEventListener("pointercancel", onPointerEnd, true);
      root.removeEventListener("scroll", onMove, { capture: true });
      window.removeEventListener("resize", onMove);
      clearTimeout(timer);
      cancelAnimationFrame(frame);
    };
  }, [rootRef, composerInputRef]);

  if (!spot) return null;

  const quote = () => {
    const range = rootRef.current && quotableRange(rootRef.current);
    const text = range && formatQuote(quotableText(range));
    if (text) composerInputRef.current?.insertQuote(text);
    setSpot(null);
  };

  return (
    <Button
      variant="secondary"
      size="small"
      leadingIcon={MessageSquareQuote}
      // Pressing a button takes the selection away before the click arrives.
      onMouseDown={(event) => event.preventDefault()}
      onClick={quote}
      style={{ left: spot.left, top: spot.top }}
      className="absolute z-10 -translate-x-1/2 shadow-dropdown"
    >
      {t("chat.quoteSelection")}
    </Button>
  );
}
