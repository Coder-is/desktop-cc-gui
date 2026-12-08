import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/base/buttons/button";
import { useChatStore } from "@/features/chat/store";
import { sessionKey } from "@/features/chat/store/persistence";
import { dismissCenterSurfaces } from "@/features/chat/center-surfaces";
import { focusComposerWhenVisible } from "@/features/chat/focus-composer";
import { composerBridgeRef } from "@/features/chat/split/composer-bridge";
import { formatReviewMessage, useDiffComments, type DiffComment } from "./diff-comments";

export interface DiffRow {
  text: string;
  oldNo: number | null;
  newNo: number | null;
}

/** Line range + quote for picked rows. Ranges that touch new lines use new
 *  numbers; a pick of only removed lines uses old numbers. Hunk and file
 *  headers inside the pick are skipped. */
export function commentRange(
  lines: DiffRow[],
  picked: [number, number],
): Pick<DiffComment, "from" | "to" | "removed" | "quote"> | null {
  const rows = lines
    .slice(Math.min(...picked), Math.max(...picked) + 1)
    .filter((line) => line.oldNo !== null || line.newNo !== null);
  if (rows.length === 0) return null;
  const fresh = rows.map((line) => line.newNo).filter((n): n is number => n !== null);
  const removed = fresh.length === 0;
  const numbers = removed ? rows.map((line) => line.oldNo as number) : fresh;
  return {
    from: Math.min(...numbers),
    to: Math.max(...numbers),
    removed,
    quote: rows.map((line) => line.text.slice(1)),
  };
}

/** Box under the diff where the comment on the picked lines is written. */
export function CommentComposer({
  workspacePath,
  path,
  lines,
  picked,
  onDone,
}: {
  workspacePath: string;
  path: string;
  lines: DiffRow[];
  picked: [number, number];
  onDone: () => void;
}) {
  const { t } = useTranslation();
  const add = useDiffComments((s) => s.add);
  const [text, setText] = useState("");
  const range = commentRange(lines, picked);
  if (!range) return null;
  const save = () => {
    if (!text.trim()) return;
    add(workspacePath, { path, ...range, text: text.trim() });
    setText("");
    onDone();
  };
  const where = range.from === range.to ? `L${range.from}` : `L${range.from}-L${range.to}`;
  return (
    <div className="flex shrink-0 flex-col gap-1.5 border-t border-separator-border bg-background-secondary-default px-3 py-2">
      <span className="text-caption-1-medium text-text-secondary">
        {t("git.commentOn", { location: `${path} · ${where}` })}
        {range.removed && <span className="text-text-tertiary"> {t("git.commentRemovedLines")}</span>}
      </span>
      <textarea
        autoFocus
        aria-label={t("git.commentPlaceholder")}
        placeholder={t("git.commentPlaceholder")}
        value={text}
        rows={3}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            save();
          } else if (event.key === "Escape") {
            onDone();
          }
        }}
        className="w-full resize-y rounded-md border border-border-secondary bg-background-primary-default px-2 py-1.5 text-body-2-regular text-text-primary outline-none focus:border-border-focus-ring"
      />
      <div className="flex justify-end gap-2">
        <Button size="xs" variant="ghost" onClick={onDone}>
          {t("common.cancel")}
        </Button>
        <Button size="xs" variant="primary" disabled={!text.trim()} onClick={save}>
          {t("git.commentAdd")}
        </Button>
      </div>
    </div>
  );
}

const EMPTY: DiffComment[] = [];

function normalize(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+$/, "");
}

/** Pending review comments of this workspace, and「发给 Agent」: writes them
 *  into the current conversation's composer as one message (not auto-sent,
 *  so the user can add to it). */
export function ReviewBar({ workspacePath }: { workspacePath: string }) {
  const { t } = useTranslation();
  const comments = useDiffComments((s) => s.byWorkspace[workspacePath]) ?? EMPTY;
  const remove = useDiffComments((s) => s.remove);
  const clear = useDiffComments((s) => s.clear);
  const activeWorkspace = useChatStore((s) => s.active?.workspacePath ?? null);
  const [expanded, setExpanded] = useState(false);
  if (comments.length === 0) return null;
  // The references are relative to this workspace; another conversation's
  // agent would resolve them against its own folder.
  const sameWorkspace = activeWorkspace !== null && normalize(activeWorkspace) === normalize(workspacePath);
  const send = () => {
    const { active, drafts, setDraft } = useChatStore.getState();
    if (!active) return;
    const message = formatReviewMessage(comments, t("git.reviewIntro"), t("git.reviewRemovedNote"));
    const key = sessionKey(active.engine, active.sessionId, active.workspacePath);
    const previous = drafts[key] ?? "";
    setDraft(key, previous ? `${previous}\n\n${message}` : message);
    clear(workspacePath);
    dismissCenterSurfaces();
    focusComposerWhenVisible(composerBridgeRef);
  };
  return (
    <div className="flex shrink-0 flex-col border-t border-separator-border bg-background-secondary-default">
      {expanded && (
        <ul className="max-h-48 overflow-auto px-3 pt-2">
          {comments.map((comment) => (
            <li key={comment.id} className="flex items-start gap-2 py-1 text-caption-1-regular">
              <span className="shrink-0 font-mono text-text-tertiary">
                {comment.path}:{comment.from === comment.to ? comment.from : `${comment.from}-${comment.to}`}
              </span>
              <span className="min-w-0 flex-1 break-words text-text-primary">{comment.text}</span>
              <button
                type="button"
                className="shrink-0 cursor-pointer text-text-tertiary hover:text-text-error-primary"
                onClick={() => remove(workspacePath, comment.id)}
              >
                {t("git.commentRemove")}
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="flex items-center gap-2 px-3 py-2">
        <button
          type="button"
          aria-expanded={expanded}
          className="cursor-pointer text-caption-1-medium text-text-secondary hover:text-text-primary"
          onClick={() => setExpanded((value) => !value)}
        >
          {t("git.reviewCount", { count: comments.length })}
        </button>
        <span className="min-w-0 flex-1 truncate text-caption-1-regular text-text-tertiary">
          {sameWorkspace ? "" : t("git.reviewNoSession")}
        </span>
        <Button size="xs" variant="ghost" onClick={() => clear(workspacePath)}>
          {t("git.reviewDiscard")}
        </Button>
        <Button size="xs" variant="primary" disabled={!sameWorkspace} onClick={send}>
          {t("git.reviewSend")}
        </Button>
      </div>
    </div>
  );
}
