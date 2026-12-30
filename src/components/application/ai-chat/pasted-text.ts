/**
 * Long pastes in the composer: shown as a card, sent as what they are.
 *
 * The field's text stays the source of truth (see file-tags.ts): a card
 * flattens back to the whole paste, so drafts, the queue, prompt history and
 * plugins only ever see the real text. This module decides which pastes become
 * a card and remembers them, because a draft that comes back as plain text (a
 * session switch, history recall) carries no marks. Forgetting one is harmless:
 * the text is then simply shown in full.
 */

/** The field shows about seven lines before it scrolls; a paste past these
 *  limits hides everything typed around it. */
const LONG_PASTE_LINES = 30;
const LONG_PASTE_CHARS = 2_000;

const REMEMBERED_PASTES = 20;
const REMEMBERED_CHARS = 8_000_000;

/** Oldest first. */
let remembered: string[] = [];

export function isLongPaste(text: string): boolean {
  return text.length > LONG_PASTE_CHARS || lineCount(text) > LONG_PASTE_LINES;
}

export function lineCount(text: string): number {
  let lines = 1;
  for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) lines++;
  return lines;
}

/** Keep `text` a card whenever a field is rebuilt from a draft holding it. */
export function rememberPaste(text: string): void {
  remembered = [...remembered.filter((known) => known !== text), text].slice(-REMEMBERED_PASTES);
  let chars = remembered.reduce((sum, known) => sum + known.length, 0);
  while (chars > REMEMBERED_CHARS && remembered.length > 1) {
    chars -= remembered.shift()!.length;
  }
}

/** The user wants this one as ordinary text from now on. */
export function forgetPaste(text: string): void {
  remembered = remembered.filter((known) => known !== text);
}

export interface TextPart {
  text: string;
  /** This part is one remembered paste. */
  pasted: boolean;
}

/** Cut a draft at the pastes it contains. The parts always add up to `text`. */
export function splitPastes(text: string): TextPart[] {
  let parts: TextPart[] = [{ text, pasted: false }];
  // Longest first: a paste can contain an earlier, shorter one.
  for (const paste of [...remembered].sort((a, b) => b.length - a.length)) {
    if (paste.length > text.length) continue;
    parts = parts.flatMap((part) => {
      if (part.pasted) return [part];
      const between = part.text.split(paste);
      if (between.length === 1) return [part];
      return between.flatMap((rest, i): TextPart[] => [
        ...(i > 0 ? [{ text: paste, pasted: true }] : []),
        ...(rest ? [{ text: rest, pasted: false }] : []),
      ]);
    });
  }
  return parts;
}

/**
 * A paste as an attribute value that survives sanitizing. DOMPurify drops
 * attributes containing sequences like `-->` or `</script`, and trims the
 * others: a pasted HTML file, or one that starts with indentation, would
 * silently lose text. JSON's quotes protect the ends, the escapes the rest.
 */
export function encodePaste(text: string): string {
  return JSON.stringify(text).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");
}

export function decodePaste(value: string): string {
  return JSON.parse(value) as string;
}
