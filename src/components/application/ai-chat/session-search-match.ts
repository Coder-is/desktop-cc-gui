/** Matching for the search palette's 操作 and 文件 categories. Kept out of
 *  `session-search-palette.tsx` (non-component exports break Fast Refresh
 *  there, same as session-search-format.ts). */

import type { ComponentType } from "react";
import type { FileIndexEntry } from "@/lib/ipc";

export type SearchCategory = "all" | "chats" | "text" | "actions" | "files";

/** Bottom tab order (Tab / Shift+Tab cycle through it). */
export const SEARCH_CATEGORIES: readonly SearchCategory[] = ["all", "chats", "text", "actions", "files"];

/** One runnable row under 快捷操作 / 操作. */
export interface PaletteAction {
  id: string;
  label: string;
  /** Extra match terms beyond the label (aliases, pinyin). */
  keywords?: string[];
  /** Formatted key binding shown at the row end. */
  shortcut?: string | null;
  icon?: ComponentType<{ className?: string }>;
  run: () => void;
}

export function actionMatches(action: Pick<PaletteAction, "label" | "keywords">, query: string): boolean {
  const q = query.trim().toLocaleLowerCase();
  if (!q) return true;
  return (
    action.label.toLocaleLowerCase().includes(q) ||
    (action.keywords ?? []).some((keyword) => keyword.toLocaleLowerCase().includes(q))
  );
}

export interface FileMatch {
  /** Workspace-relative, "/" separators. */
  rel: string;
  name: string;
  /** Directory part ("" at the root). */
  dir: string;
}

function split(rel: string): FileMatch {
  const cut = rel.lastIndexOf("/");
  return { rel, name: cut < 0 ? rel : rel.slice(cut + 1), dir: cut < 0 ? "" : rel.slice(0, cut) };
}

/** Files whose path holds every whitespace-separated term, best first: the
 *  file name equals the last term, starts with it, contains it, then path
 *  hits; shorter paths win ties. Directories are skipped. */
export function matchFiles(entries: readonly FileIndexEntry[], query: string, limit: number): FileMatch[] {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return [];
  const last = terms[terms.length - 1];
  const scored: { match: FileMatch; rank: number }[] = [];
  for (const entry of entries) {
    if (entry.isDir) continue;
    const rel = entry.rel.toLocaleLowerCase();
    if (!terms.every((term) => rel.includes(term))) continue;
    const match = split(entry.rel);
    const name = match.name.toLocaleLowerCase();
    const rank = name === last ? 0 : name.startsWith(last) ? 1 : name.includes(last) ? 2 : 3;
    scored.push({ match, rank });
  }
  scored.sort((a, b) => a.rank - b.rank || a.match.rel.length - b.match.rel.length || a.match.rel.localeCompare(b.match.rel));
  return scored.slice(0, limit).map((s) => s.match);
}

/** `root` + a "/"-separated relative path, in the root's own separator. */
export function joinWorkspacePath(root: string, rel: string): string {
  const sep = root.includes("\\") ? "\\" : "/";
  return `${root.replace(/[\\/]+$/, "")}${sep}${rel.split("/").join(sep)}`;
}

/** Open editor tabs that are real files (not virtual `scheme://` tabs), as
 *  rows: newest tab first. */
export function openFileRows(paths: readonly string[], root: string | null | undefined, limit: number): { path: string; name: string; dir: string }[] {
  const base = root ? root.replace(/[\\/]+$/, "") : "";
  const out: { path: string; name: string; dir: string }[] = [];
  for (let i = paths.length - 1; i >= 0 && out.length < limit; i--) {
    const path = paths[i];
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(path)) continue;
    const norm = path.replace(/\\/g, "/");
    const cut = norm.lastIndexOf("/");
    let dir = cut < 0 ? "" : norm.slice(0, cut);
    const prefix = base.replace(/\\/g, "/");
    if (prefix && (dir === prefix || dir.toLocaleLowerCase().startsWith(prefix.toLocaleLowerCase() + "/"))) {
      dir = dir.slice(prefix.length).replace(/^\//, "");
    }
    out.push({ path, name: cut < 0 ? norm : norm.slice(cut + 1), dir });
  }
  return out;
}
