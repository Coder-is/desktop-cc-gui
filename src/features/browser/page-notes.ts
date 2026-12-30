/**
 * 「标注页面」: on a page in an in-app browser tab the user clicks an element
 * or drags a box and writes what should change there; the notes then go into
 * the conversation's composer as one message. This module holds the notes and
 * turns them into that message. The page half that finds the element is
 * src-tauri/src/browser_notes.js, driven by use-page-picker.ts.
 *
 * Notes live in memory per browser tab until sent, discarded or the tab is
 * closed. What the page reports about an element is untrusted: `readPick`
 * keeps known fields only, as plain one-line text of limited length.
 */
import type { TFunction } from "i18next";
import { create } from "zustand";
import { isTextReferencePath } from "@/features/files/text-reference";

export interface PageRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PageItem {
  role: string;
  label: string;
}

export interface PagePick {
  kind: "element" | "region";
  url: string;
  title: string;
  /** The element, or for a box the element that holds it. */
  selector: string;
  /** Its start tag, without the value of form fields. */
  tag: string;
  /** In the visible part of the page, at the moment of the click. */
  rect: PageRect;
  viewport: { width: number; height: number };
  scroll: { x: number; y: number };
  /** Development builds say which file the element comes from. */
  source: { file: string; line: number | null } | null;
  /** Component names from the inside out. */
  components: string[];
  /** Element: what it is and says, and the control it sits in. */
  role: string;
  label: string;
  text: string;
  within: PageItem | null;
  /** Box: its place inside the element, and what lies in it. */
  offset: PageRect | null;
  elements: PageItem[];
  more: number;
}

export interface PageNote {
  id: string;
  pick: PagePick;
  text: string;
}

/** What the page draws for a note. Never the note's text: the page can read
 *  everything that is sent to it. */
export interface PageMark {
  number: number | null;
  url: string;
  selector: string;
  offset: PageRect | null;
}

export interface TabNotes {
  /** The picking layer is (being) put over the page. */
  picking: boolean;
  /** Why picking ended by itself. */
  error: string | null;
  /** What was just picked, and the note being written about it. */
  draft: { pick: PagePick; text: string } | null;
  notes: PageNote[];
}

const EMPTY: TabNotes = { picking: false, error: null, draft: null, notes: [] };

/** The backend refuses longer lists; nobody writes this many. */
const MAX_NOTES = 50;

// ---- reading what the page says ------------------------------------------

/** Control characters, zero-width spaces and direction overrides: they would
 *  let page text show up as something else than what is sent. */
const UNSEEN = /[\u0000-\u001f\u007f-\u009f\u200b\u200e\u200f\u2028-\u202e\u2066-\u2069\ufeff]+/g;

function line(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  const clean = value.replace(UNSEEN, " ").replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  // Never cut a character in half.
  return `${clean.slice(0, max - 1).replace(/[\ud800-\udbff]$/, "")}…`;
}

/** For values that go back to the page and have to match there. */
function exact(value: unknown, max: number): string {
  return typeof value === "string" && value.length <= max && !/[\u0000-\u001f]/.test(value) ? value : "";
}

function whole(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.round(Math.max(-1e7, Math.min(1e7, value))) : 0;
}

function fields(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function rect(value: unknown): PageRect {
  const v = fields(value);
  return { x: whole(v.x), y: whole(v.y), width: whole(v.width), height: whole(v.height) };
}

function item(value: unknown): PageItem | null {
  const v = fields(value);
  const role = line(v.role, 40);
  return role ? { role, label: line(v.label, 80) } : null;
}

function list(value: unknown, max: number): unknown[] {
  return Array.isArray(value) ? value.slice(0, max) : [];
}

/** One pick as reported by the page script; null when it makes no sense. */
export function readPick(raw: unknown): PagePick | null {
  const v = fields(raw);
  if (v.kind !== "element" && v.kind !== "region") return null;
  const url = exact(v.url, 4000);
  const role = line(v.role, 40);
  if (!url || (v.kind === "element" && !role)) return null;
  const viewport = fields(v.viewport);
  const scroll = fields(v.scroll);
  const source = fields(v.source);
  const file = line(source.file, 400);
  return {
    kind: v.kind,
    url,
    title: line(v.title, 200),
    selector: exact(v.selector, 4000),
    tag: line(v.tag, 900),
    rect: rect(v.rect),
    viewport: { width: whole(viewport.width), height: whole(viewport.height) },
    scroll: { x: whole(scroll.x), y: whole(scroll.y) },
    source: file ? { file, line: whole(source.line) > 0 ? whole(source.line) : null } : null,
    components: list(v.components, 4)
      .map((name) => line(name, 60))
      .filter(Boolean),
    role,
    label: line(v.label, 80),
    text: line(v.text, 300),
    within: item(v.within),
    offset: v.offset ? rect(v.offset) : null,
    elements: list(v.elements, 12)
      .map(item)
      .filter((entry): entry is PageItem => entry !== null),
    more: Math.max(0, whole(v.more)),
  };
}

// ---- the notes ------------------------------------------------------------

interface PageNotesState {
  /** browser tab id → its notes; tabs without any have no entry */
  byTab: Record<string, TabNotes>;
  start: (tab: string) => void;
  /** Take the layer away. What was written stays. */
  stop: (tab: string) => void;
  fail: (tab: string, reason: string) => void;
  /** Something was clicked. Text already typed moves on to the new target. */
  pick: (tab: string, pick: PagePick) => void;
  write: (tab: string, text: string) => void;
  cancel: (tab: string) => void;
  save: (tab: string) => void;
  remove: (tab: string, id: string) => void;
  clear: (tab: string) => void;
  drop: (tab: string) => void;
}

let counter = 0;

export const usePageNotes = create<PageNotesState>((set) => {
  const change = (tab: string, next: (current: TabNotes) => Partial<TabNotes> | null) =>
    set((state) => {
      const current = state.byTab[tab] ?? EMPTY;
      const patch = next(current);
      return patch ? { byTab: { ...state.byTab, [tab]: { ...current, ...patch } } } : state;
    });
  return {
    byTab: {},
    start: (tab) => change(tab, () => ({ picking: true, error: null })),
    stop: (tab) => change(tab, (current) => (current.picking || current.error ? { picking: false, error: null } : null)),
    fail: (tab, reason) => change(tab, () => ({ picking: false, error: reason })),
    pick: (tab, pick) => change(tab, (current) => ({ draft: { pick, text: current.draft?.text ?? "" } })),
    write: (tab, text) => change(tab, (current) => (current.draft ? { draft: { ...current.draft, text } } : null)),
    cancel: (tab) => change(tab, (current) => (current.draft ? { draft: null } : null)),
    save: (tab) =>
      change(tab, ({ draft, notes }) =>
        draft && draft.text.trim() && notes.length < MAX_NOTES
          ? { draft: null, notes: [...notes, { id: `pn${counter++}`, pick: draft.pick, text: draft.text.trim() }] }
          : null,
      ),
    remove: (tab, id) => change(tab, (current) => ({ notes: current.notes.filter((note) => note.id !== id) })),
    clear: (tab) => change(tab, () => ({ draft: null, notes: [] })),
    drop: (tab) =>
      set((state) => {
        if (!state.byTab[tab]) return state;
        const byTab = { ...state.byTab };
        delete byTab[tab];
        return { byTab };
      }),
  };
});

/** This tab's notes; the same object while nothing changes. */
export function useTabNotes(tab: string): TabNotes {
  return usePageNotes((s) => s.byTab[tab]) ?? EMPTY;
}

/** What to draw on the page: the notes with their number, and the pick that
 *  is being written about without one. */
export function pageMarks({ notes, draft }: Pick<TabNotes, "notes" | "draft">): PageMark[] {
  const mark = (pick: PagePick, number: number | null): PageMark => ({
    number,
    url: pick.url,
    selector: pick.selector,
    offset: pick.offset,
  });
  const marks = notes.map((note, index) => mark(note.pick, index + 1));
  return draft ? [...marks, mark(draft.pick, null)] : marks;
}

// ---- the message ------------------------------------------------------------

function itemLabel(t: TFunction, entry: PageItem): string {
  return entry.label ? t("browser.notes.target", { role: entry.role, label: entry.label }) : entry.role;
}

/** Short name of what a note is about, for the pane and the message. */
export function pickLabel(t: TFunction, pick: PagePick): string {
  return pick.kind === "region"
    ? t("browser.notes.region", { width: pick.rect.width, height: pick.rect.height })
    : itemLabel(t, { role: pick.role, label: pick.label });
}

/** `file` relative to the workspace, or null when it lies elsewhere. */
export function workspaceFile(file: string, workspacePath: string): string | null {
  const norm = (value: string) => value.replace(/\\/g, "/").replace(/\/+$/, "");
  const path = norm(file);
  const prefix = `${norm(workspacePath)}/`;
  const caseless = /^[a-z]:\//i.test(prefix);
  const head = path.slice(0, prefix.length);
  if (prefix === "/" || (caseless ? head.toLowerCase() !== prefix.toLowerCase() : head !== prefix)) return null;
  const relative = path.slice(prefix.length);
  return isTextReferencePath(relative) ? relative : null;
}

function noteBlock(t: TFunction, note: PageNote, number: number, workspacePath: string): string {
  const { pick } = note;
  const at = (key: string, values: Record<string, unknown>) => `> ${t(`browser.notes.message.${key}`, values)}`;
  const file = pick.source && workspaceFile(pick.source.file, workspacePath);
  const lines = [`${number}. ${pickLabel(t, pick)}`];
  // On its own line, the way「引用到对话」writes it: the history makes it a link.
  if (file) lines.push(`./${file}${pick.source?.line ? `#L${pick.source.line}` : ""}`);
  else if (pick.source) {
    lines.push(at("source", { path: pick.source.line ? `${pick.source.file}:${pick.source.line}` : pick.source.file }));
  }
  if (pick.components.length > 0) lines.push(at("components", { names: pick.components.join(" < ") }));
  if (pick.kind === "element") {
    if (pick.selector) lines.push(at("selector", { selector: line(pick.selector, 400) }));
    if (pick.tag) lines.push(at("tag", { tag: pick.tag }));
    if (pick.text && pick.text !== pick.label) lines.push(at("text", { text: pick.text }));
    if (pick.within) lines.push(at("within", { target: itemLabel(t, pick.within) }));
  } else {
    if (pick.selector) lines.push(at("container", { selector: line(pick.selector, 400) }));
    if (pick.elements.length > 0) {
      const names = pick.elements.map((entry) => itemLabel(t, entry)).join(t("browser.notes.message.separator"));
      lines.push(at("contains", { list: names }) + (pick.more > 0 ? t("browser.notes.message.more", { count: pick.more }) : ""));
    }
  }
  lines.push(
    at("position", {
      ...pick.rect,
      viewWidth: pick.viewport.width,
      viewHeight: pick.viewport.height,
    }) + (pick.scroll.y > 0 ? t("browser.notes.message.scrolled", { scroll: pick.scroll.y }) : ""),
  );
  return `${lines.join("\n")}\n\n${note.text}`;
}

/** One message for the agent: an instruction line, then every note with the
 *  page it is on, what it points at and what the user wants there. */
export function formatPageNotes(t: TFunction, notes: PageNote[], workspacePath: string): string {
  let page = "";
  const blocks = notes.map((note, index) => {
    const { url, title } = note.pick;
    const block = noteBlock(t, note, index + 1, workspacePath);
    if (url === page) return block;
    page = url;
    const shown = line(url, 500);
    const heading = title
      ? t("browser.notes.message.pageTitled", { url: shown, title })
      : t("browser.notes.message.page", { url: shown });
    return `${heading}\n\n${block}`;
  });
  return `${t("browser.notes.message.intro")}\n\n${blocks.join("\n\n---\n\n")}\n`;
}
