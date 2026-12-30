import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ComposerInputHandle } from "@/components/application/ai-chat/ai-chat-composer";
import i18n from "@/lib/i18n";
import { QuoteSelection } from "./QuoteSelection";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const insertQuote = vi.fn();
/** The pane's composer; null while a question card has its place. */
const composer: { current: ComposerInputHandle | null } = { current: null };
let container: HTMLDivElement;
let root: Root;
/** Where the selected line is on screen. */
let line = { left: 100, right: 300, top: 200, bottom: 220 };

function Pane({ session }: { session: string }) {
  const box = useRef<HTMLDivElement | null>(null);
  return (
    <div ref={box} data-box>
      <p>the reply</p>
      <QuoteSelection key={session} rootRef={box} composerInputRef={composer} />
    </div>
  );
}

beforeEach(async () => {
  vi.useFakeTimers();
  await i18n.changeLanguage("en");
  insertQuote.mockReset();
  composer.current = { focus() {}, insertText() {}, insertQuote, openSlashPicker() {} };
  line = { left: 100, right: 300, top: 200, bottom: 220 };
  // jsdom has no layout.
  Range.prototype.getClientRects = () => [line] as unknown as DOMRectList;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() => root.render(<Pane session="a" />));
  container.querySelector("[data-box]")!.getBoundingClientRect = () =>
    ({ left: 0, right: 800, top: 0, bottom: 600 }) as DOMRect;
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.getSelection()?.removeAllRanges();
  Reflect.deleteProperty(Range.prototype, "getClientRects");
  vi.useRealTimers();
});

const button = () => [...container.querySelectorAll("button")].find((b) => b.textContent === "Quote in message");
const settle = () => act(() => vi.advanceTimersByTime(200));
const fire = (type: string) => act(() => void document.dispatchEvent(new Event(type)));
async function select(from: number, to: number) {
  await act(async () => {
    const text = container.querySelector("p")!.firstChild!;
    document.getSelection()!.setBaseAndExtent(text, from, text, to);
    // jsdom reports the change in a task of its own.
    await vi.advanceTimersByTimeAsync(0);
  });
}

describe("QuoteSelection", () => {
  it("quotes what is selected when its button is pressed", async () => {
    await select(4, 9);
    settle();
    const press = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    act(() => void button()!.dispatchEvent(press));
    expect(press.defaultPrevented, "pressing must not take the selection away").toBe(true);
    act(() => button()!.click());
    expect(insertQuote).toHaveBeenCalledExactlyOnceWith("> reply");
    expect(button()).toBeUndefined();
  });

  it("waits until the mouse is released", async () => {
    fire("pointerdown");
    await select(4, 9);
    settle();
    expect(button()).toBeUndefined();
    fire("pointerup");
    settle();
    expect(button()).toBeDefined();
  });

  it("goes with the selection", async () => {
    await select(4, 9);
    settle();
    await select(4, 4);
    expect(button()).toBeUndefined();
  });

  it("follows the text while it scrolls, and hides while the text is out of view", async () => {
    await select(4, 9);
    settle();
    expect(button()!.style.top).toBe("226px");
    const scroll = () =>
      act(() => {
        container.querySelector("p")!.dispatchEvent(new Event("scroll"));
        vi.advanceTimersByTime(20);
      });
    line = { ...line, top: 100, bottom: 120 };
    scroll();
    expect(button()!.style.top).toBe("126px");
    line = { ...line, top: -40, bottom: -20 };
    scroll();
    expect(button()).toBeUndefined();
    line = { ...line, top: 300, bottom: 320 };
    scroll();
    expect(button()!.style.top).toBe("326px");
  });

  it("is not offered while the composer is not there to take the quote", async () => {
    composer.current = null;
    await select(4, 9);
    settle();
    expect(button()).toBeUndefined();
  });

  it("does not carry over to another session, and leaves no listeners behind", async () => {
    await select(4, 9);
    settle();
    act(() => root.render(<Pane session="b" />));
    expect(button()).toBeUndefined();
    const added = vi.spyOn(document, "addEventListener");
    const removed = vi.spyOn(document, "removeEventListener");
    act(() => root.render(<Pane session="c" />));
    const names = (calls: unknown[][]) => calls.map(([type]) => type).filter((type) => /selection|pointer/.test(String(type)));
    expect(names(removed.mock.calls)).toEqual(names(added.mock.calls));
    expect(names(added.mock.calls)).toHaveLength(4);
    added.mockRestore();
    removed.mockRestore();
  });
});
