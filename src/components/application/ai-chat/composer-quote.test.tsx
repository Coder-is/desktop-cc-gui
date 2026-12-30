import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { HashRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import i18n from "@/lib/i18n";
import { Composer, type ComposerInputHandle } from "./ai-chat-composer";
import { PASTE_TAG_CLASS, extractText, getCaretOffset, setCaretOffset } from "./file-tags";
import { forgetPaste } from "./pasted-text";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const LONG = Array.from({ length: 40 }, (_, i) => (i % 2 ? ">" : `> line ${i}`)).join("\n");

let container: HTMLDivElement;
let root: Root;
let editable: HTMLElement;
let draft: string;
let setDraft: (value: string) => void;
const handle: { current: ComposerInputHandle | null } = { current: null };

/** The value lives outside, like the store's per-session draft. */
function Host() {
  const [value, setValue] = useState("");
  draft = value;
  setDraft = setValue;
  return <Composer value={value} onValueChange={setValue} inputRef={handle} />;
}

beforeEach(async () => {
  await i18n.changeLanguage("zh");
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <HashRouter>
        <Host />
      </HashRouter>,
    );
  });
  editable = container.querySelector<HTMLElement>(".composer-editable")!;
});

afterEach(async () => {
  forgetPaste(LONG);
  await act(async () => root.unmount());
  container.remove();
});

const quote = (text: string) => act(async () => handle.current!.insertQuote(text));

describe("a quote in the composer", () => {
  it("fills an empty field and leaves the caret on a line of its own", async () => {
    await quote("> a\n> b");
    expect(draft).toBe("> a\n> b\n\n\n");
    expect(extractText(editable)).toBe(draft);
    expect(getCaretOffset(editable)).toBe(draft.length);
    expect(document.activeElement).toBe(editable);
  });

  it("goes behind what was typed, wherever the caret was", async () => {
    await act(async () => setDraft("why this"));
    setCaretOffset(editable, 3);
    await quote("> a");
    expect(draft).toBe("why this\n\n> a\n\n\n");
  });

  it("keeps one empty line between two quotes in a row", async () => {
    await quote("> a");
    await quote("> b");
    expect(draft).toBe("> a\n\n> b\n\n\n");
  });

  it("replaces the line break an emptied field holds", async () => {
    await act(async () => setDraft("\n"));
    await quote("> a");
    expect(draft).toBe("> a\n\n\n");
  });

  it("folds a long one into a card, named as a quote and without the paste hint", async () => {
    await act(async () => setDraft("@/repo/a.ts 看这里"));
    await quote(LONG);
    const card = editable.querySelector<HTMLElement>(`.${PASTE_TAG_CLASS}`)!;
    expect(card.textContent).toContain("引用的内容 · 40 行");
    expect(card.title).not.toContain("Ctrl+Shift+V");
    expect(draft).toBe(`@/repo/a.ts 看这里\n\n${LONG}\n\n\n`);
    expect(getCaretOffset(editable)).toBe(draft.length);
    // A second one behind the card: the space between them stays one line.
    await quote("> b");
    expect(draft).toBe(`@/repo/a.ts 看这里\n\n${LONG}\n\n> b\n\n\n`);
    expect(editable.querySelectorAll(`.${PASTE_TAG_CLASS}`)).toHaveLength(1);
  });
});

describe("setCaretOffset", () => {
  it("reaches empty lines", async () => {
    await act(async () => setDraft("a\n\n\nb"));
    for (let at = 0; at <= 5; at++) {
      setCaretOffset(editable, at);
      expect(getCaretOffset(editable)).toBe(at);
    }
  });
});
