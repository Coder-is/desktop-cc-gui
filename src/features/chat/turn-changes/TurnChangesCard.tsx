import { memo, useState } from "react";
import { useTranslation } from "react-i18next";
import FileDiff from "lucide-react/dist/esm/icons/file-diff";
import Redo2 from "lucide-react/dist/esm/icons/redo-2";
import Undo2 from "lucide-react/dist/esm/icons/undo-2";
import { cx } from "@/utils/cx";
import { useTurnEditsContext } from "./context";
import type { TurnChangesView } from "./reconstruct";
import { turnActionId, useTurnChangesStore, useTurnView, type TurnNotice } from "./store";
import { displayPath, type TurnEdits } from "./turns";

/** Files listed before "N more". */
const CARD_FILE_LIMIT = 6;

export function LineStats({ added, removed }: { added: number | null; removed: number | null }) {
  if (added === null || removed === null) return null;
  return (
    <span className="flex shrink-0 items-center gap-1 text-caption-1-medium tabular-nums">
      <span className="text-emerald-600 dark:text-emerald-400">+{added}</span>
      <span className="text-red-600 dark:text-red-400">-{removed}</span>
    </span>
  );
}

/** Directory part dimmed, file name in full: long paths keep the name. */
export function PathLabel({ path }: { path: string }) {
  const cut = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  const dir = cut >= 0 ? path.slice(0, cut + 1) : "";
  const name = cut >= 0 ? path.slice(cut + 1) : path;
  return (
    <span className="flex min-w-0 flex-1 items-baseline" title={path}>
      {dir && <span className="min-w-0 shrink truncate text-text-tertiary">{dir}</span>}
      <span className="shrink-0 truncate text-text-primary">{name}</span>
    </span>
  );
}

export function noticeText(notice: TurnNotice, t: (key: string, opts?: Record<string, unknown>) => string): string {
  switch (notice.kind) {
    case "undone":
      return t("turnChanges.undoneNotice");
    case "redone":
      return t("turnChanges.redoneNotice");
    case "blocked":
      return t(notice.dir === "reverse" ? "turnChanges.undoBlocked" : "turnChanges.redoBlocked", {
        files: notice.files.join(t("turnChanges.fileSeparator")),
      });
    case "failed":
      return t("turnChanges.writeFailed", { error: notice.message });
  }
}

/** Undo / redo for one turn, with the outcome line under it. Shared by the
 *  card and the panel header. */
export function TurnActionButton({
  sessionKey,
  workspacePath,
  turn,
  view,
  streaming,
  compact = false,
}: {
  sessionKey: string;
  workspacePath: string;
  turn: TurnEdits;
  view: TurnChangesView | null;
  streaming: boolean;
  compact?: boolean;
}) {
  const { t } = useTranslation();
  const id = turnActionId(sessionKey, turn.key);
  const pending = useTurnChangesStore((s) => s.pending[id]);
  const run = useTurnChangesStore((s) => s.run);
  const redo = view?.state === "undone" && view.canRedo;
  const allowed = redo || (view?.canUndo ?? false);
  const reason = streaming
    ? t("turnChanges.waitStreaming")
    : !view
      ? t("turnChanges.reading")
      : !allowed
        ? view.files.some((f) => f.pathOnly)
          ? t("turnChanges.cannotUndoPathOnly")
          : t("turnChanges.cannotUndo")
        : redo
          ? t("turnChanges.redoTitle")
          : t("turnChanges.undoTitle");
  const disabled = streaming || !view || !allowed || pending !== undefined;
  const Icon = redo ? Redo2 : Undo2;
  return (
    <button
      type="button"
      disabled={disabled}
      title={reason}
      aria-label={redo ? t("turnChanges.redo") : t("turnChanges.undo")}
      onClick={() => void run({ sessionKey, workspacePath, turn, dir: redo ? "forward" : "reverse" })}
      className={cx(
        "inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md border border-border-button-default bg-background-primary-default px-2 text-caption-1-medium text-text-secondary transition-colors",
        compact ? "h-6" : "h-7",
        "hover:bg-background-primary-hover hover:text-text-primary",
        "disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-background-primary-default disabled:hover:text-text-secondary",
      )}
    >
      <Icon className={cx("size-3.5", pending && "animate-pulse")} aria-hidden />
      {redo ? t("turnChanges.redo") : t("turnChanges.undo")}
    </button>
  );
}

export function TurnNoticeLine({ sessionKey, turnKey }: { sessionKey: string; turnKey: string }) {
  const { t } = useTranslation();
  const id = turnActionId(sessionKey, turnKey);
  const notice = useTurnChangesStore((s) => s.notice[id]);
  const clear = useTurnChangesStore((s) => s.clearNotice);
  if (!notice) return null;
  const bad = notice.kind === "blocked" || notice.kind === "failed";
  return (
    <div
      role={bad ? "alert" : "status"}
      className={cx(
        "flex items-start gap-2 border-t border-border-secondary px-3 py-1.5 text-caption-1-regular",
        bad ? "text-red-600 dark:text-red-400" : "text-text-secondary",
      )}
    >
      <span className="min-w-0 flex-1 break-words">{noticeText(notice, t)}</span>
      <button
        type="button"
        onClick={() => clear(id)}
        className="shrink-0 cursor-pointer text-text-tertiary hover:text-text-secondary"
        aria-label={t("turnChanges.dismiss")}
      >
        ×
      </button>
    </div>
  );
}

/** "Edited N files" under a turn's final reply: per-file +/- (the rebuilt
 *  diff once the files are read, the recorded numbers until then), undo /
 *  redo, and a way into the side panel's diff. */
export const TurnChangesCard = memo(function TurnChangesCard({ turn }: { turn: TurnEdits }) {
  const { t } = useTranslation();
  const ctx = useTurnEditsContext();
  const open = useTurnChangesStore((s) => s.open);
  const [expanded, setExpanded] = useState(false);
  const view = useTurnView(
    ctx?.sessionKey ?? "",
    ctx?.workspacePath ?? "",
    ctx?.turns ?? [],
    ctx ? turn : null,
    ctx?.signature ?? "",
  );
  if (!ctx) return null;
  const { sessionKey, workspacePath, streaming } = ctx;
  const statsOf = (key: string) => {
    const file = view?.files.find((f) => f.key === key);
    return file ?? turn.files.find((f) => f.key === key);
  };
  const files = expanded ? turn.files : turn.files.slice(0, CARD_FILE_LIMIT);
  const more = turn.files.length - files.length;
  const undone = view?.state === "undone";
  const knownStats = turn.files.some((f) => f.added !== null);
  return (
    <div
      data-testid="turn-changes-card"
      className="mt-2 overflow-hidden rounded-lg border border-border-secondary bg-background-primary-default"
    >
      <div className="flex min-h-9 items-center gap-2 px-3 py-1.5">
        <FileDiff className="size-4 shrink-0 text-foreground-icon-secondary" aria-hidden />
        <span className="truncate text-caption-1-medium text-text-primary">
          {t("turnChanges.edited", { count: turn.files.length })}
        </span>
        {knownStats && <LineStats added={view?.added ?? turn.added} removed={view?.removed ?? turn.removed} />}
        {undone && (
          <span className="shrink-0 rounded bg-background-tertiary-default px-1.5 text-caption-2-medium text-text-secondary">
            {t("turnChanges.undoneBadge")}
          </span>
        )}
        <div className="flex-1" />
        <TurnActionButton
          sessionKey={sessionKey}
          workspacePath={workspacePath}
          turn={turn}
          view={view}
          streaming={streaming}
        />
        <button
          type="button"
          onClick={() => open(sessionKey, turn.key)}
          className="inline-flex h-7 shrink-0 cursor-pointer items-center rounded-md border border-border-button-default bg-background-primary-default px-2 text-caption-1-medium text-text-primary transition-colors hover:bg-background-primary-hover"
        >
          {t("turnChanges.view")}
        </button>
      </div>
      <ul className="border-t border-border-secondary py-1">
        {files.map((file) => {
          const stats = statsOf(file.key);
          return (
            <li key={file.key}>
              <button
                type="button"
                onClick={() => open(sessionKey, turn.key, file.key)}
                className="flex h-7 w-full cursor-pointer items-center gap-2 px-3 text-left text-caption-1-medium hover:bg-background-secondary-hover"
              >
                <PathLabel path={displayPath(file.path, workspacePath)} />
                <LineStats added={stats?.added ?? null} removed={stats?.removed ?? null} />
              </button>
            </li>
          );
        })}
        {more > 0 && (
          <li>
            <button
              type="button"
              onClick={() => setExpanded(true)}
              className="h-7 w-full cursor-pointer px-3 text-left text-caption-1-regular text-text-tertiary hover:text-text-secondary"
            >
              {t("turnChanges.moreFiles", { count: more })}
            </button>
          </li>
        )}
      </ul>
      <TurnNoticeLine sessionKey={sessionKey} turnKey={turn.key} />
    </div>
  );
});
