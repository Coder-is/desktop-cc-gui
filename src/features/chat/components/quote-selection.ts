/**
 * Quote part of a conversation (选中对话里的文字 → 「引用到输入框」): what is
 * selected, as what text, and where its button goes. QuoteSelection.tsx owns
 * the button; the composer handle's `insertQuote` puts the result in the field.
 */

/** Selections that are not the user's to quote: a kept timeline of another
 *  session (switched off with `.invisible`), and fields inside cards. */
const NOT_QUOTABLE = ".invisible, input, textarea, [contenteditable='true']";

function elementOf(node: Node): Element | null {
  return node instanceof Element ? node : node.parentElement;
}

/** The current selection when it is text inside `root`, else null. */
export function quotableRange(root: HTMLElement): Range | null {
  const selection = document.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  if (!root.contains(range.startContainer)) return null;
  if (!root.contains(range.endContainer)) {
    // Triple-clicking the last paragraph ends the range at the start of
    // whatever comes after the timeline. Fine, as long as nothing out there is
    // selected with it.
    const beyond = range.cloneRange();
    beyond.setStartAfter(root);
    if (beyond.toString().trim()) return null;
  }
  if (elementOf(range.startContainer)?.closest(NOT_QUOTABLE)) return null;
  return range.toString().trim() ? range : null;
}

/** The selected text as it reads on screen, with two corrections: a formula is
 *  its TeX source (rendered, it holds every symbol twice, once for screen
 *  readers), and a code block comes without its language label. */
export function quotableText(range: Range): string {
  const wide = range.cloneRange();
  const startFormula = elementOf(range.startContainer)?.closest(".katex");
  const endFormula = elementOf(range.endContainer)?.closest(".katex");
  if (startFormula) wide.setStartBefore(startFormula);
  if (endFormula) wide.setEndAfter(endFormula);
  const copy = wide.cloneContents();
  if (!copy.querySelector(".katex, .md-codeblock-header")) {
    return document.getSelection()?.toString() ?? "";
  }
  for (const header of copy.querySelectorAll(".md-codeblock-header")) header.remove();
  for (const formula of copy.querySelectorAll(".katex")) {
    const tex = formula.querySelector("annotation")?.textContent?.trim();
    if (!tex) continue;
    const mark = formula.closest(".katex-display") ? "$$" : "$";
    formula.replaceWith(`${mark}${tex}${mark}`);
  }
  // Only a laid-out element knows where its lines end.
  const holder = document.createElement("div");
  holder.className = "prose-chat";
  holder.setAttribute("aria-hidden", "true");
  holder.style.cssText = "position:absolute;left:-99999px;top:0;width:800px";
  holder.append(copy);
  document.body.append(holder);
  const text = holder.innerText ?? holder.textContent ?? "";
  holder.remove();
  return text;
}

/** `text` as a Markdown quote; null when nothing is left to quote. */
export function formatQuote(text: string): string | null {
  const lines = text
    .replace(/\r\n?/g, "\n")
    .replace(/\u00a0/g, " ")
    .split("\n")
    .map((line) => line.trimEnd())
    // Paragraph gaps come out as several empty lines, one is enough.
    .filter((line, index, all) => line !== "" || (index > 0 && all[index - 1] !== ""));
  if (lines.at(-1) === "") lines.pop();
  if (lines.length === 0) return null;
  return lines.map((line) => (line ? `> ${line}` : ">")).join("\n");
}

/** Room the button needs; its label is shorter in every language. */
const BUTTON_HEIGHT = 32;
const BUTTON_HALF_WIDTH = 90;
const GAP = 6;

export interface ButtonSpot {
  /** Centre of the button, relative to the box. */
  left: number;
  top: number;
}

type Rect = Pick<DOMRect, "left" | "right" | "top" | "bottom">;

/** Below the end of the selection, or above its start when there is no room;
 *  null while the selection is scrolled out of the box. */
export function buttonSpot(selected: readonly Rect[], box: Rect): ButtonSpot | null {
  const visible = selected.filter(
    (r) => r.right > r.left && r.bottom > r.top && r.bottom > box.top && r.top < box.bottom,
  );
  const first = visible[0];
  const last = visible.at(-1);
  if (!first || !last) return null;
  const below = last.bottom + GAP;
  const above = first.top - GAP - BUTTON_HEIGHT;
  const lowest = box.bottom - GAP - BUTTON_HEIGHT;
  const top = below <= lowest ? below : above >= box.top + GAP ? above : lowest;
  const width = box.right - box.left;
  const centre = Math.min(
    Math.max(last.right - box.left, BUTTON_HALF_WIDTH + GAP),
    Math.max(width - BUTTON_HALF_WIDTH - GAP, width / 2),
  );
  return { left: centre, top: top - box.top };
}
