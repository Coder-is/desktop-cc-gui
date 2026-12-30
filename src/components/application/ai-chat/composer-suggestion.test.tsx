import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { HashRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/lib/i18n";
import { Composer } from "./ai-chat-composer";
import { getCaretOffset } from "./file-tags";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const GUESS = "now step 2 the same way";

let container: HTMLDivElement;
let root: Root;
let draft: string;
let setDraft: (value: string) => void;
let setGuess: (guess: string | undefined) => void;
const onSubmit = vi.fn();

function Host({ initial = GUESS }: { initial?: string }) {
  const [value, setValue] = useState("");
  const [guess, set] = useState<string | undefined>(initial);
  draft = value;
  setDraft = setValue;
  setGuess = set;
  return (
    <Composer
      value={value}
      onValueChange={setValue}
      onSubmit={onSubmit}
      suggestion={guess}
      onDismissSuggestion={() => set(undefined)}
    />
  );
}

const field = () => container.querySelector<HTMLElement>(".composer-editable")!;
const placeholder = () => field().getAttribute("data-placeholder");
const button = () => container.querySelector<HTMLButtonElement>(`button[aria-label*="${GUESS}"]`);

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
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

async function press(key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  await act(async () => {
    field().dispatchEvent(event);
  });
  return event;
}

describe("the suggested next message", () => {
  it("stands in for the placeholder and is described to a screen reader", async () => {
    expect(placeholder()).toBe(GUESS);
    expect(field().hasAttribute("data-suggested")).toBe(true);
    const described = document.getElementById(field().getAttribute("aria-describedby")!);
    expect(described).toBe(button());
    expect(button()?.textContent).toBe("Tab填入");
    expect(draft, "only shown").toBe("");

    await act(async () => setGuess(undefined));
    expect(placeholder()).toBe(i18n.t("chat.inputPlaceholder"));
    expect(field().hasAttribute("data-suggested")).toBe(false);
    expect(field().hasAttribute("aria-describedby")).toBe(false);
    expect(button()).toBeNull();
  });

  it("is put into the field by Tab, ready to be changed", async () => {
    const event = await press("Tab");
    expect(event.defaultPrevented).toBe(true);
    expect(draft).toBe(GUESS);
    expect(getCaretOffset(field())).toBe(GUESS.length);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(button()).toBeNull();
    // From here on Tab moves on as usual.
    expect((await press("Tab")).defaultPrevented).toBe(false);
  });

  it("is put into the field by its button", async () => {
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    await act(async () => {
      button()!.dispatchEvent(down);
      button()!.click();
    });
    expect(down.defaultPrevented, "the caret stays where it is").toBe(true);
    expect(draft).toBe(GUESS);
    expect(document.activeElement).toBe(field());
  });

  it("is never sent by Enter, nor taken by Shift+Tab or a candidate window", async () => {
    for (const init of [{}, { ctrlKey: true }]) await press("Enter", init);
    expect(onSubmit).not.toHaveBeenCalledWith(GUESS);
    expect(draft).toBe("");
    expect((await press("Tab", { shiftKey: true })).defaultPrevented).toBe(false);
    await press("Tab", { isComposing: true });
    expect(draft).toBe("");
  });

  it("makes way for typing and comes back when the field is empty again", async () => {
    await act(async () => setDraft("n"));
    expect(button()).toBeNull();
    expect((await press("Tab")).defaultPrevented).toBe(false);
    // What Chromium leaves behind when the last character is deleted.
    await act(async () => {
      field().innerHTML = "<br>";
      field().dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(draft).toBe("");
    expect(field().innerHTML, "or the grey text would not show").toBe("");
    expect(button()).not.toBeNull();
  });

  it("stays out of the way of an input method, also when it is cancelled", async () => {
    const composition = (type: string) =>
      act(async () => {
        field().dispatchEvent(new CompositionEvent(type, { bubbles: true }));
      });
    await composition("compositionstart");
    expect(button()).toBeNull();
    await act(async () => {
      field().innerHTML = "<br>";
      field().dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(field().innerHTML, "not pulled away under the candidate window").toBe("<br>");
    await composition("compositionend");
    expect(field().innerHTML).toBe("");
    expect(button()).not.toBeNull();
  });

  it("is waved away by Escape, which then has its usual meaning again", async () => {
    expect((await press("Escape")).defaultPrevented).toBe(true);
    expect(button()).toBeNull();
    expect((await press("Escape")).defaultPrevented).toBe(false);
  });
});
