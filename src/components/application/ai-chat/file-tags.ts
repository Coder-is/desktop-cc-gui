import DOMPurify from "dompurify";
import { getFileTreeIconSvg } from "@/features/files/fileIcons";
import i18n from "@/lib/i18n";
import {
  decodePaste,
  encodePaste,
  forgetPaste,
  isLongPaste,
  lineCount,
  rememberPaste,
  splitPastes,
} from "@/components/application/ai-chat/pasted-text";

/** An active `@` autocomplete trigger at the caret: `start` is the offset
 * of the `@` itself, `query` is the text typed after it. */
export interface MentionTrigger {
  start: number;
  query: string;
}

/**
 * Find the `@` mention trigger spanning the caret, if any. A trigger is an
 * `@` preceded by start-of-text or whitespace, followed by the query: no
 * whitespace and no further `@` between it and the caret. Chips flatten to
 * their `@path` mention but always carry a trailing space (and the chip
 * itself is atomic), so a caret behind an inserted chip never re-triggers.
 */
export function findMentionTrigger(text: string, caret: number): MentionTrigger | null {
  if (caret <= 0 || caret > text.length) return null;
  let start = caret - 1;
  while (start >= 0) {
    const ch = text[start];
    if (ch === "@" || /\s/.test(ch)) break;
    start--;
  }
  if (start < 0 || text[start] !== "@") return null;
  // `x@y` (emails, handles) is not a mention trigger.
  if (start > 0 && !/\s/.test(text[start - 1])) return null;
  const query = text.slice(start + 1, caret);
  // Bound the query so a huge whitespace-free run never feeds the matcher.
  if (query.length > 128) return null;
  return { start, query };
}

/**
 * Inline file-tag ("chip") support for the composer's contentEditable field,
 * ported from desktop-cc-gui's useFileTags.
 *
 * Model: the field's text is the source of truth. A mention is the plain
 * text `@<absolute-path>`; renderFileTags re-renders each mention as a
 * non-editable chip span (icon + name + ×), and extractText flattens the DOM
 * back to text (chips become their `@path` mention again), so what the user
 * sees and what gets sent never diverge.
 */

export const FILE_TAG_CLASS = "composer-file-tag";

/** A long paste shown as a card: a chip whose text is the whole paste. */
export const PASTE_TAG_CLASS = "composer-paste-tag";
const PASTE_ATTR = "data-paste";

/** The text a chip stands for: its `@path` mention, or a whole paste. */
function chipText(chip: Element): string {
  const paste = chip.getAttribute(PASTE_ATTR);
  return paste !== null ? decodePaste(paste) : (chip.getAttribute("data-mention") ?? "");
}

/**
 * Set on the editable while `insertTextAtCaret` is applying an editing
 * command. The command fires `input` synchronously; the composer must ignore
 * that event, or `renderFileTags` will replace innerHTML mid-command (which
 * clears the undo step just opened, and can make the command fail so the DOM
 * fallback inserts the text a second time).
 */
export const COMPOSER_INSERTING_ATTR = "data-composer-inserting";

/** Absolute-path mention: `@/plain/path` or `@"quoted/path with spaces"`. */
const MENTION_RE = /@(?:"(\/[^"]+)"|(\/[^\s@]+))/g;

/**
 * Mention token for a path: quoted when it contains whitespace.
 *
 * The mention grammar (MENTION_RE) and `resolveFilePath` speak one canonical
 * form: a `/`-rooted, forward-slash absolute path — Windows `C:\Users\x`
 * becomes `/C:/Users/x` (the MSYS-style prefix `resolveFilePath` strips on
 * the way back to the filesystem). Without the leading `/` the token is not
 * a mention at all: it never renders as a chip and never round-trips through
 * extractText — which is exactly what happened to tree-inserted
 * `@S:\…\path` tokens on Windows.
 */
export function mentionToken(path: string): string {
  const slashed = path.trim().replace(/\\/g, "/");
  const mentionPath = slashed.startsWith("/") ? slashed : `/${slashed}`;
  return /\s/.test(mentionPath) ? `@"${mentionPath}"` : `@${mentionPath}`;
}

function escapeHtmlText(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function baseName(path: string): string {
  const idx = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return idx >= 0 ? path.slice(idx + 1) : path;
}

/**
 * Flatten the editable DOM to plain text: chips become their `@path`
 * mention, <br> and block elements become newlines.
 */
export function extractText(el: HTMLElement): string {
  return flatten(el);
}

/** Flatten any node (editable, fragment) to plain text with the chip rules. */
function flatten(root: Node): string {
  let out = "";
  const walk = (node: Node, isFirstBlock: boolean) => {
    if (node.nodeType === Node.TEXT_NODE) {
      out += node.textContent ?? "";
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const element = node as HTMLElement;
    if (element.classList.contains(FILE_TAG_CLASS)) {
      // Round-trip the original token so quoted (spaced) paths survive
      // chip → text → chip cycles intact.
      out += chipText(element);
      return;
    }
    if (element.tagName === "BR") {
      out += "\n";
      return;
    }
    const isBlock = element.tagName === "DIV" || element.tagName === "P";
    if (isBlock && !isFirstBlock) out += "\n";
    let first = true;
    node.childNodes.forEach((child) => {
      walk(child, first);
      first = false;
    });
  };
  let first = true;
  root.childNodes.forEach((child) => {
    walk(child, first);
    first = false;
  });
  return out;
}

/**
 * Caret position as a character offset into extractText(el). Chip spans
 * count as their mention text (`@path`), so offsets survive re-renders.
 */
export function getCaretOffset(el: HTMLElement): number {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0) return -1;
  const range = selection.getRangeAt(0);
  if (!el.contains(range.startContainer)) return -1;
  // Everything before the caret, flattened with the chip rules. Cloning the
  // leading range sidesteps the caret sitting in an ELEMENT container
  // (e.g. right after an inserted node) where a node walk never matches.
  const preRange = document.createRange();
  preRange.setStart(el, 0);
  preRange.setEnd(range.startContainer, range.startOffset);
  return flatten(preRange.cloneContents()).length;
}

/**
 * Caret x relative to the composer wrapper, clamped so a `menuWidth`-px
 * popover anchored there stays inside the wrapper. Shared by the
 * `@`-mention and `/`-command pickers.
 */
export function caretLeftPx(wrapper: HTMLElement | null, menuWidth: number): number {
  const selection = window.getSelection();
  if (!wrapper || !selection || selection.rangeCount === 0) return 0;
  const rect = selection.getRangeAt(0).getBoundingClientRect();
  const wrap = wrapper.getBoundingClientRect();
  // A collapsed range in an element container (right after a chip) reports
  // a zero rect in WKWebView — fall back to the wrapper's left edge.
  const raw = (rect.left || wrap.left) - wrap.left;
  return Math.max(0, Math.min(raw, Math.max(0, wrap.width - menuWidth)));
}

/** Inverse of getCaretOffset: place the caret at a text offset. */
export function setCaretOffset(el: HTMLElement, target: number) {
  const selection = window.getSelection();
  if (!selection) return;
  let offset = 0;
  let placed = false;
  const place = (node: Node, offsetInNode: number) => {
    const range = document.createRange();
    range.setStart(node, offsetInNode);
    range.collapse(true);
    selection.removeAllRanges();
    selection.addRange(range);
    placed = true;
  };
  const walk = (node: Node, isFirstBlock: boolean) => {
    if (placed) return;
    if (node.nodeType === Node.TEXT_NODE) {
      const len = node.textContent?.length ?? 0;
      if (offset + len >= target) {
        place(node, Math.max(0, target - offset));
        return;
      }
      offset += len;
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const element = node as HTMLElement;
    if (element.classList.contains(FILE_TAG_CLASS)) {
      // In front of the chip: nothing but the chip starts at this offset.
      if (offset >= target && element.parentNode) {
        place(element.parentNode, [...element.parentNode.childNodes].indexOf(element));
        return;
      }
      offset += chipText(element).length;
      return;
    }
    if (element.tagName === "BR") {
      // An empty line, or the break right behind a chip: no text node there.
      if (offset >= target && element.parentNode) {
        place(element.parentNode, [...element.parentNode.childNodes].indexOf(element));
        return;
      }
      offset += 1;
      return;
    }
    const isBlock = element.tagName === "DIV" || element.tagName === "P";
    if (isBlock && !isFirstBlock) offset += 1;
    let first = true;
    node.childNodes.forEach((child) => {
      walk(child, first);
      first = false;
    });
  };
  let first = true;
  el.childNodes.forEach((child) => {
    walk(child, first);
    first = false;
  });
  if (!placed) {
    // Past the end: caret after the last node.
    const range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(false);
    selection.removeAllRanges();
    selection.addRange(range);
  }
}

function chipHtml(path: string): string {
  const name = baseName(path);
  // Same heuristic as desktop-cc-gui: an extension-less name is a folder.
  const isDir = !name.includes(".");
  const icon = getFileTreeIconSvg(name, isDir);
  const escapedPath = escapeHtmlText(path);
  const escapedMention = escapeHtmlText(mentionToken(path));
  return (
    `<span class="${FILE_TAG_CLASS}" contenteditable="false" data-file-path="${escapedPath}" data-mention="${escapedMention}" title="${escapedPath}">` +
    `<span class="${FILE_TAG_CLASS}-icon">${icon}</span>` +
    `<span class="${FILE_TAG_CLASS}-text">${escapeHtmlText(name)}</span>` +
    `<span class="${FILE_TAG_CLASS}-close" role="button" aria-label="${escapeHtmlText(i18n.t("chat.removeTag", { name }))}">&times;</span>` +
    `</span>`
  );
}

/** First lines of a paste for its tooltip. */
function pastePreview(text: string): string {
  const start = text.slice(0, 400);
  const lines = start.split("\n");
  const shown = lines.slice(0, 8).join("\n");
  return shown.length < text.length ? `${shown}…` : shown;
}

/** Every line of it is quoted, empty ones included (see insertQuote). */
function isQuote(text: string): boolean {
  return !/(?:^|\n)(?!>)/.test(text);
}

function pasteChipHtml(text: string): string {
  const lines = lineCount(text);
  const quote = isQuote(text);
  const name = i18n.t(quote ? "chat.quotedText" : "chat.pastedText");
  const size =
    lines > 1
      ? i18n.t("chat.pastedLines", { lines: lines.toLocaleString() })
      : i18n.t("chat.pastedChars", { chars: text.length.toLocaleString() });
  const label = `${name} · ${size}`;
  const hints = [i18n.t("chat.pastedExpandHint")];
  // WKWebView has its own gesture for a plain paste.
  if (!quote && !navigator.platform.includes("Mac")) hints.push(i18n.t("chat.pastedAsIsHint"));
  const title = `${pastePreview(text)}\n\n${hints.join("\n")}`;
  return (
    `<span class="${FILE_TAG_CLASS} ${PASTE_TAG_CLASS}" contenteditable="false" ${PASTE_ATTR}="${escapeHtmlText(encodePaste(text))}" title="${escapeHtmlText(title)}">` +
    `<span class="${FILE_TAG_CLASS}-icon">${getFileTreeIconSvg("paste.txt", false)}</span>` +
    `<span class="${FILE_TAG_CLASS}-text" role="button">${escapeHtmlText(label)}</span>` +
    `<span class="${FILE_TAG_CLASS}-close" role="button" aria-label="${escapeHtmlText(i18n.t("chat.removeTag", { name: label }))}">&times;</span>` +
    `</span>`
  );
}

/** Build the editable's innerHTML from plain text (mentions and remembered
 *  long pastes → chips). */
export function htmlFromText(text: string): string {
  return splitPastes(text)
    .map((part) => (part.pasted ? pasteChipHtml(part.text) : mentionHtml(part.text)))
    .join("");
}

function mentionHtml(text: string): string {
  const parts: string[] = [];
  let lastIndex = 0;
  MENTION_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MENTION_RE.exec(text)) !== null) {
    const before = text.slice(lastIndex, match.index);
    parts.push(escapeHtmlText(before).replace(/\n/g, "<br>"));
    parts.push(chipHtml(match[1] ?? match[2]));
    lastIndex = match.index + match[0].length;
  }
  parts.push(escapeHtmlText(text.slice(lastIndex)).replace(/\n/g, "<br>"));
  return parts.join("");
}

/**
 * Sanitize chip HTML at the innerHTML trust boundary. Everything
 * htmlFromText interpolates is already escaped or static icon markup; this
 * makes the invariant provable at each sink. `contenteditable` is
 * allowlisted because DOMPurify's default profile strips it and the chips
 * must stay non-editable.
 */
export function sanitizeEditableHtml(html: string): string {
  return DOMPurify.sanitize(html, { ADD_ATTR: ["contenteditable"] });
}

/**
 * Convert every unrendered mention in the editable into a chip, preserving
 * the caret. No-op when no text node contains a full mention token (so
 * typing `@` or a partial path never rebuilds the DOM).
 */
export function renderFileTags(el: HTMLElement): void {
  let hasUnrendered = false;
  const walk = (node: Node) => {
    if (hasUnrendered) return;
    if (node.nodeType === Node.TEXT_NODE) {
      const data = node.textContent ?? "";
      if (data.includes("@")) {
        MENTION_RE.lastIndex = 0;
        if (MENTION_RE.test(data)) hasUnrendered = true;
      }
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    if ((node as HTMLElement).classList.contains(FILE_TAG_CLASS)) return;
    node.childNodes.forEach(walk);
  };
  el.childNodes.forEach(walk);
  if (!hasUnrendered) return;

  const caret = getCaretOffset(el);
  const text = extractText(el);
  el.innerHTML = sanitizeEditableHtml(htmlFromText(text));
  if (caret >= 0) setCaretOffset(el, caret);
}

/**
 * Put the caret where an editing command will insert: the current caret when
 * it already sits inside `el`, otherwise the end. Focus first when needed —
 * execCommand no-ops on an unfocused editing host — then re-pin the caret,
 * because focusing an element whose selection was outside can park it at 0.
 */
function ensureCaretIn(el: HTMLElement) {
  const selection = window.getSelection();
  const inside =
    selection &&
    selection.rangeCount > 0 &&
    el.contains(selection.getRangeAt(0).startContainer)
      ? selection.getRangeAt(0)
      : null;
  const focused = document.activeElement === el;
  if (inside && focused) return;
  let range: Range;
  if (inside) {
    range = inside.cloneRange();
  } else {
    range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(false);
  }
  if (!focused) el.focus({ preventScroll: true });
  selection?.removeAllRanges();
  selection?.addRange(range);
}

/**
 * Plain text as HTML the editing host can insert without parsing markup:
 * escaped text, newlines as <br> (same shape as htmlFromText). CRLF collapses
 * to one break so a Windows clipboard paste doesn't keep a stray `\r`.
 */
function textToInsertHtml(text: string): string {
  return escapeHtmlText(text).replace(/\r\n|\r|\n/g, "<br>");
}

/**
 * Insert plain text at the caret (or at the end when the caret is outside
 * the editable), converting newlines to <br>.
 *
 * Goes through insertHTML so the insert is its own undo step. Two failure
 * modes if it doesn't: a raw Range mutation never enters the undo stack, so
 * Ctrl+Z restores the pre-typing snapshot and takes the paste with it; and
 * insertText is swallowed by the still-open typing command, so the same
 * Ctrl+Z drops everything typed before the paste as well. insertHTML is not
 * a typing command, so it closes that group and undoes as one paste.
 * The command fires an input event; the caller still emits the change for
 * engines that don't. Falls back to a DOM insert where execCommand is
 * unavailable (jsdom).
 */
export function insertTextAtCaret(el: HTMLElement, text: string) {
  if (runEditingCommand(el, "insertHTML", textToInsertHtml(text))) return;
  const lines = text.split("\n");
  const fragment = document.createDocumentFragment();
  lines.forEach((line, i) => {
    if (i > 0) fragment.appendChild(document.createElement("br"));
    if (line) fragment.appendChild(document.createTextNode(line));
  });
  insertFragmentAtCaret(el, fragment);
}

/**
 * Insert clipboard text: a long one becomes a card, unless `asIs`. The card
 * is followed by a space, like a mention, so that what is typed after it
 * never joins the paste's last word into an `@` or `/` trigger.
 */
export function insertPastedText(el: HTMLElement, pasted: string, asIs = false) {
  // The shape the field would give the text anyway: one kind of line break,
  // and none of the characters that emitChange removes from the whole field.
  const text = withoutMacFunctionKeys(pasted.replace(/\r\n|\r/g, "\n").replaceAll("\0", ""));
  if (asIs || !isLongPaste(text)) {
    insertTextAtCaret(el, pasted);
    return;
  }
  rememberPaste(text);
  ensureCaretIn(el);
  const start = getCaretOffset(el);
  const before = el.querySelectorAll(`.${PASTE_TAG_CLASS}`).length;
  const html = sanitizeEditableHtml(`${pasteChipHtml(text)} `);
  if (!runEditingCommand(el, "insertHTML", html)) {
    const template = document.createElement("template");
    template.innerHTML = html;
    insertFragmentAtCaret(el, template.content);
  }
  if (el.querySelectorAll(`.${PASTE_TAG_CLASS}`).length > before) {
    // Chromium leaves the caret in front of a non-editable insert.
    setCaretOffset(el, start + text.length + 1);
  } else {
    // An editing host that will not keep the card must not cost the user the
    // paste.
    insertTextAtCaret(el, text);
  }
}

/** What follows a quote: one empty line, because text directly below it would
 *  still belong to the quote in Markdown. The third break is the line the caret
 *  is on; the engine drops it with the first character typed there. */
const AFTER_QUOTE = "\n\n\n";

/**
 * Put a quote behind what the field already holds, as a paragraph of its own,
 * with the caret below it. A long one becomes a card, like a long paste. One
 * undo step, so Ctrl+Z takes back exactly the quote.
 */
export function insertQuote(el: HTMLElement, quote: string) {
  const text = extractText(el);
  // Line breaks at the end (a previous quote's, or those of a field that was
  // emptied by hand) make room for this one's own.
  const kept = text.trim() === "" ? "" : text.replace(/\n+$/, "");
  const gap = kept ? "\n\n" : "";
  el.focus({ preventScroll: true });
  const range = document.createRange();
  range.selectNodeContents(el);
  const selection = window.getSelection();
  if (kept) {
    setCaretOffset(el, kept.length);
    const end = selection?.getRangeAt(0);
    if (end) range.setStart(end.startContainer, end.startOffset);
  }
  selection?.removeAllRanges();
  selection?.addRange(range);
  if (!isLongPaste(quote)) {
    insertTextAtCaret(el, `${gap}${quote}${AFTER_QUOTE}`);
    return;
  }
  rememberPaste(quote);
  const html = sanitizeEditableHtml(
    `${textToInsertHtml(gap)}${pasteChipHtml(quote)}${textToInsertHtml(AFTER_QUOTE)}`,
  );
  if (!runEditingCommand(el, "insertHTML", html)) {
    const template = document.createElement("template");
    template.innerHTML = html;
    insertFragmentAtCaret(el, template.content);
  }
  setCaretOffset(el, extractText(el).length);
}

/** Replace a card by its text, as one undo step. */
export function expandPasteChip(el: HTMLElement, chip: Element) {
  const text = chipText(chip);
  forgetPaste(text);
  selectNode(chip);
  insertTextAtCaret(el, text);
}

/** Remove a chip, as one undo step: a card can hold the only copy of what was
 *  pasted. */
export function removeChip(el: HTMLElement, chip: Element) {
  selectNode(chip);
  if (!runEditingCommand(el, "delete") || el.contains(chip)) chip.remove();
}

function selectNode(node: Node) {
  const range = document.createRange();
  range.selectNode(node);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

/** Run an editing command at the caret (see COMPOSER_INSERTING_ATTR). False
 *  where the engine does not support it. */
function runEditingCommand(el: HTMLElement, command: "insertHTML" | "delete", value?: string) {
  ensureCaretIn(el);
  el.setAttribute(COMPOSER_INSERTING_ATTR, "");
  try {
    return document.execCommand(command, false, value);
  } catch {
    // Unsupported or rejected — the caller edits the DOM itself.
    return false;
  } finally {
    el.removeAttribute(COMPOSER_INSERTING_ATTR);
  }
}

function insertFragmentAtCaret(el: HTMLElement, fragment: DocumentFragment) {
  const selection = window.getSelection();
  let range: Range;
  if (selection && selection.rangeCount > 0 && el.contains(selection.getRangeAt(0).startContainer)) {
    range = selection.getRangeAt(0);
  } else {
    range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(false);
  }
  range.deleteContents();

  const lastNode = fragment.lastChild;
  range.insertNode(fragment);
  if (lastNode) {
    const caretRange = document.createRange();
    caretRange.setStartAfter(lastNode);
    caretRange.collapse(true);
    selection?.removeAllRanges();
    selection?.addRange(caretRange);
  }
}

/**
 * macOS encodes arrow / Home / End / F-keys as characters in U+F700–U+F8FF
 * (NSUpArrowFunctionKey = U+F700 …). Some third-party IMEs (seen with Baidu
 * Pinyin) hand those keys to WKWebView as *text*, so an arrow press inserts an
 * invisible character — rendered as a box and sent to the model verbatim —
 * instead of moving the caret.
 */
export const MAC_FUNCTION_KEY_RE = /[\uF700-\uF8FF]/g;

/** `text` without macOS function-key characters. */
export function withoutMacFunctionKeys(text: string): string {
  return text.replace(MAC_FUNCTION_KEY_RE, "");
}

/**
 * Remove macOS function-key characters from the editable's text nodes,
 * keeping the caret on the same character. Returns true when it changed
 * anything. Must not run mid-composition (touching the DOM cancels the IME).
 */
export function stripMacFunctionKeys(el: HTMLElement): boolean {
  const nodes: Text[] = [];
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const data = (node as Text).data;
    MAC_FUNCTION_KEY_RE.lastIndex = 0;
    if (MAC_FUNCTION_KEY_RE.test(data)) nodes.push(node as Text);
  }
  if (nodes.length === 0) return false;
  const caret = getCaretOffset(el);
  const removedBeforeCaret =
    caret >= 0 ? (extractText(el).slice(0, caret).match(MAC_FUNCTION_KEY_RE)?.length ?? 0) : 0;
  for (const node of nodes) node.data = withoutMacFunctionKeys(node.data);
  if (caret >= 0) setCaretOffset(el, caret - removedBeforeCaret);
  return true;
}

/**
 * The caret move a macOS function-key character stands for, or null for
 * other function keys (F1…, which are simply dropped).
 */
export function macFunctionKeyMove(ch: string): [direction: "backward" | "forward", granularity: "character" | "line" | "lineboundary"] | null {
  switch (ch) {
    case "\uF702":
      return ["backward", "character"];
    case "\uF703":
      return ["forward", "character"];
    case "\uF700":
      return ["backward", "line"];
    case "\uF701":
      return ["forward", "line"];
    case "\uF729":
      return ["backward", "lineboundary"];
    case "\uF72B":
      return ["forward", "lineboundary"];
    default:
      return null;
  }
}
