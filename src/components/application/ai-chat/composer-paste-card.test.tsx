import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { HashRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/lib/i18n";
import { Composer } from "./ai-chat-composer";
import { PASTE_TAG_CLASS, extractText, getCaretOffset, setCaretOffset } from "./file-tags";
import { forgetPaste } from "./pasted-text";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const LONG = Array.from({ length: 40 }, (_, i) => `line ${i} <b>&"x"</b> -->`).join("\n");

let container: HTMLDivElement;
let root: Root;
let editable: HTMLElement;
let draft: string;
let setDraft: (value: string) => void;
const onSubmit = vi.fn();

/** The value lives outside, like the store's per-session draft. */
function Host() {
  const [value, setValue] = useState("");
  draft = value;
  setDraft = setValue;
  return <Composer value={value} onValueChange={setValue} onSubmit={onSubmit} />;
}

beforeEach(async () => {
  await i18n.changeLanguage("zh");
  onSubmit.mockClear();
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

const cards = () => [...editable.querySelectorAll<HTMLElement>(`.${PASTE_TAG_CLASS}`)];

async function paste(text: string) {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", {
    value: { items: [], getData: (type: string) => (type === "text/plain" ? text : "") },
  });
  await act(async () => void editable.dispatchEvent(event));
}

async function key(init: KeyboardEventInit) {
  await act(async () => {
    editable.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
  });
}

async function click(el: Element) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
}

describe("a long paste in the composer", () => {
  it("becomes one card while the draft and the message keep the whole text", async () => {
    await act(async () => setDraft("看一下 "));
    await paste(LONG);

    expect(cards()).toHaveLength(1);
    expect(cards()[0].textContent).toContain("粘贴的文本 · 40 行");
    expect(cards()[0].getAttribute("contenteditable")).toBe("false");
    expect(draft).toBe(`看一下 ${LONG} `);

    await key({ key: "Enter" });
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith(`看一下 ${LONG} `);
  });

  it("leaves a short paste as ordinary text", async () => {
    await paste("one\ntwo");
    expect(cards()).toHaveLength(0);
    expect(draft).toBe("one\ntwo");
  });

  it("tells the size in characters when it is a single line", async () => {
    const line = "x".repeat(2_500);
    await paste(line);
    expect(cards()[0].textContent).toContain("2,500 个字符");
    forgetPaste(line);
  });

  it("is still a card after switching to another conversation and back", async () => {
    await paste(LONG);
    const saved = draft;
    await act(async () => setDraft("another conversation"));
    expect(cards()).toHaveLength(0);
    await act(async () => setDraft(saved));
    expect(cards()).toHaveLength(1);
    expect(extractText(editable)).toBe(saved);
    // The caret belongs behind the restored draft, not in front of the card.
    expect(getCaretOffset(editable)).toBe(saved.length);
  });

  it("puts the text into the field when the card is clicked, and keeps it there", async () => {
    await paste(LONG);
    await click(cards()[0].querySelector(".composer-file-tag-text")!);
    expect(cards()).toHaveLength(0);
    expect(draft).toBe(`${LONG} `);

    const saved = draft;
    await act(async () => setDraft(""));
    await act(async () => setDraft(saved));
    expect(cards()).toHaveLength(0);
  });

  it("removes only the card whose × was clicked", async () => {
    await paste(LONG);
    await paste(LONG);
    expect(cards()).toHaveLength(2);
    await click(cards()[0].querySelector(".composer-file-tag-close")!);
    expect(cards()).toHaveLength(1);
    expect(draft.trim()).toBe(LONG);
  });

  it("stays text when pasted with Ctrl+Shift+V, for that one paste", async () => {
    await key({ key: "V", code: "KeyV", ctrlKey: true, shiftKey: true });
    await paste(LONG);
    expect(cards()).toHaveLength(0);
    expect(draft).toBe(LONG);

    await key({ key: "v", code: "KeyV", ctrlKey: true });
    await paste(LONG);
    expect(cards()).toHaveLength(1);
  });

  it("normalizes Windows line breaks once, so the card is recognized again", async () => {
    await paste(LONG.replaceAll("\n", "\r\n"));
    expect(draft).toBe(`${LONG} `);
    const saved = draft;
    await act(async () => setDraft(""));
    await act(async () => setDraft(saved));
    expect(cards()).toHaveLength(1);
  });

  it("does not turn the paste's last word into a mention trigger", async () => {
    const endsLikeMention = `${LONG}\n@sr`;
    await paste(endsLikeMention);
    expect(draft.endsWith("@sr ")).toBe(true);
    expect(container.querySelector('[role="listbox"]')).toBeNull();
    forgetPaste(endsLikeMention);
  });

  it("places the caret around a card by the length of its text", async () => {
    await paste(LONG);
    setCaretOffset(editable, 0);
    expect(getCaretOffset(editable)).toBe(0);
    setCaretOffset(editable, LONG.length + 1);
    expect(getCaretOffset(editable)).toBe(LONG.length + 1);
  });
});
