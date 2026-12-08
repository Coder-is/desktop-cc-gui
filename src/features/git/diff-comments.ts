/**
 * Review comments on a diff (Git 面板 → 某个文件的 diff → 行上点「评论」):
 * the user writes what should change on specific lines, then sends them all
 * to the current conversation as one instruction. Each comment carries the
 * same `./path#Lx-Ly` reference + quoted lines the editor's「引用到对话」uses,
 * so history renders them as clickable locations.
 *
 * Comments live in memory per workspace until sent or cleared: they are a
 * scratch list for one review pass, not persisted notes.
 */
import { create } from "zustand";
import { isTextReferencePath } from "@/features/files/text-reference";

export interface DiffComment {
  id: string;
  /** Workspace-relative path with `/` separators. */
  path: string;
  /** Line range in the NEW file (old file for a comment on removed lines). */
  from: number;
  to: number;
  /** The comment is on lines that the change removed. */
  removed: boolean;
  /** The diff lines it refers to, without the +/- marker. */
  quote: string[];
  text: string;
}

/** Repository-relative status path → workspace-relative path, or null when the
 *  file is outside the workspace folder (a workspace can be a repo subfolder). */
export function workspacePathOf(repoRoot: string, workspace: string, repoPath: string): string | null {
  const norm = (value: string) => value.replace(/\\/g, "/").replace(/\/+$/, "");
  const root = norm(repoRoot);
  const ws = norm(workspace);
  const file = repoPath.replace(/\\/g, "/");
  const absolute = `${root}/${file}`;
  const caseless = /^[a-z]:\//i.test(root);
  const same = (a: string, b: string) => (caseless ? a.toLowerCase() === b.toLowerCase() : a === b);
  if (same(ws, root)) return isTextReferencePath(file) ? file : null;
  const prefix = ws + "/";
  const head = absolute.slice(0, prefix.length);
  if (!same(head, prefix)) return null;
  const relative = absolute.slice(prefix.length);
  return isTextReferencePath(relative) ? relative : null;
}

const MAX_QUOTE_LINES = 12;

/** One message for the agent: an instruction line, then every comment as a
 *  reference + quoted lines + what to do there. */
export function formatReviewMessage(comments: DiffComment[], intro: string, removedNote: string): string {
  const blocks = comments.map((comment) => {
    const lines = comment.from === comment.to ? `#L${comment.from}` : `#L${comment.from}-L${comment.to}`;
    const shown = comment.quote.slice(0, MAX_QUOTE_LINES);
    const quote = shown.map((line) => `> ${line}`).join("\n");
    const more = comment.quote.length > shown.length ? `\n> …` : "";
    const where = comment.removed ? ` ${removedNote}` : "";
    return `./${comment.path}${lines}${where}\n${quote}${more}\n\n${comment.text.trim()}`;
  });
  return `${intro}\n\n${blocks.join("\n\n---\n\n")}\n`;
}

interface DiffCommentsState {
  /** workspace path → comments in the order they were written */
  byWorkspace: Record<string, DiffComment[]>;
  add: (workspace: string, comment: Omit<DiffComment, "id">) => void;
  update: (workspace: string, id: string, text: string) => void;
  remove: (workspace: string, id: string) => void;
  clear: (workspace: string) => void;
}

let counter = 0;

export const useDiffComments = create<DiffCommentsState>((set) => ({
  byWorkspace: {},
  add: (workspace, comment) =>
    set((state) => ({
      byWorkspace: {
        ...state.byWorkspace,
        [workspace]: [...(state.byWorkspace[workspace] ?? []), { ...comment, id: `dc${Date.now().toString(36)}${counter++}` }],
      },
    })),
  update: (workspace, id, text) =>
    set((state) => ({
      byWorkspace: {
        ...state.byWorkspace,
        [workspace]: (state.byWorkspace[workspace] ?? []).map((c) => (c.id === id ? { ...c, text } : c)),
      },
    })),
  remove: (workspace, id) =>
    set((state) => ({
      byWorkspace: {
        ...state.byWorkspace,
        [workspace]: (state.byWorkspace[workspace] ?? []).filter((c) => c.id !== id),
      },
    })),
  clear: (workspace) =>
    set((state) => {
      const byWorkspace = { ...state.byWorkspace };
      delete byWorkspace[workspace];
      return { byWorkspace };
    }),
}));
