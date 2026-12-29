"use client";

import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import CommandIcon from "lucide-react/dist/esm/icons/command";
import FileIcon from "lucide-react/dist/esm/icons/file";
import Search from "lucide-react/dist/esm/icons/search";
import { commandRegistry, useRegistry } from "@ccgui/plugin-sdk";
import { EngineIcon } from "@/components/foundations/icons/engine-icon";
import type { AiChatRepo, AiChatThread } from "@/components/application/ai-chat/sidebar-types";
import { cx } from "@/utils/cx";
import { useBrowserOcclusion } from "@/features/browser/occlusion";
import { ipc, type FileIndexEntry, type MessageSearchHit } from "@/lib/ipc";
import { useRelativeTime } from "@/features/chat/use-relative-time";
import { resolveShortcut, shortcutActions } from "@/features/shortcuts/actions";
import { formatShortcutLabelOrNull } from "@/features/shortcuts/shortcuts";
import { useShortcutsStore } from "@/features/shortcuts/store";
import { formatSearchDuration } from "./session-search-format";
import {
  SEARCH_CATEGORIES,
  actionMatches,
  joinWorkspacePath,
  matchFiles,
  openFileRows,
  type PaletteAction,
  type SearchCategory,
} from "./session-search-match";
import { isModalDialogOpen, hideModalDialog, showModalDialog } from "@/lib/engine-compat";

/** Hard cap on listed rows: the palette is a jumper, not a browser. */
const MAX_RESULTS = 50;
/** Content hits fetched per query — small on purpose, ranked by bm25. */
const CONTENT_LIMIT = 20;
/** Debounce before a content query fires (agentsview uses the same 300ms). */
const CONTENT_DEBOUNCE_MS = 300;
/** Content search needs at least this many chars; title match runs always. */
const CONTENT_MIN_CHARS = 2;
/** Rows per kind in 全部: the other kinds stay in reach without scrolling. */
const ALL_ACTIONS_LIMIT = 5;
const ALL_FILES_LIMIT = 8;
const OPEN_FILES_LIMIT = 5;

/** Stable empty: an unused lane keeps its identity across renders. */
const EMPTY_HITS: MessageSearchHit[] = [];

/** Backend stats for the strip under the input: the query's own wall time
 *  (microseconds) and the message count it searched. */
interface SearchStats {
  elapsedUs: number;
  totalMessages: number;
}

interface SessionMatch {
  id: string;
  label: string;
  engine?: string;
  /** Same value the sidebar row carries; TimeChip renders it. */
  time: AiChatThread["time"];
  workspace: string;
}

type PaletteRow =
  | { kind: "action"; key: string; action: PaletteAction }
  | { kind: "chat"; key: string; match: SessionMatch }
  | { kind: "content"; key: string; hit: MessageSearchHit }
  | { kind: "file"; key: string; path: string; name: string; dir: string };

interface PaletteSection {
  id: string;
  /** Header shown above the rows; null = no header (single-kind lists). */
  title: string | null;
  rows: PaletteRow[];
}

/** Debounced content-lane search: the FTS request and the state it fills.
 *  Title matches are computed inline in the palette; this owns only the
 *  backend lane, so the component body stays render-and-navigate. */
function useContentSearchLane(open: boolean, trimmedQuery: string, showContent: boolean) {
  const [contentHits, setContentHits] = useState<MessageSearchHit[]>([]);
  const [contentPending, setContentPending] = useState(0);
  // Stats strip state: the last completed query's numbers, whether a query
  // is being awaited, and whether the last one failed. Cleared with the
  // lane so a leftover number can never label a query it did not run.
  const [contentStats, setContentStats] = useState<SearchStats | null>(null);
  const [contentLoading, setContentLoading] = useState(false);
  const [contentFailed, setContentFailed] = useState(false);
  // Invalidate in-flight content responses: Tauri invoke cannot be
  // aborted, so a monotonically increasing request id drops late arrivals
  // (agentsview's requestVersion — the AbortController equivalent here).
  const requestSeq = useRef(0);

  useEffect(() => {
    if (!open || !showContent || trimmedQuery.length < CONTENT_MIN_CHARS) {
      // Bump the sequence too: an in-flight response must not repopulate a
      // lane the user just switched off.
      requestSeq.current += 1;
      setContentHits(EMPTY_HITS);
      setContentPending(0);
      setContentStats(null);
      setContentLoading(false);
      setContentFailed(false);
      return;
    }
    const seq = ++requestSeq.current;
    // Debounce window included: from the first keystroke the strip says a
    // search is running, not what the previous query found.
    setContentLoading(true);
    setContentFailed(false);
    const timer = setTimeout(() => {
      ipc
        .searchMessages(trimmedQuery, CONTENT_LIMIT, 0)
        .then((page) => {
          if (requestSeq.current !== seq) return;
          setContentHits(page.hits);
          setContentPending(page.pending);
          setContentStats({
            elapsedUs: page.elapsedUs,
            totalMessages: page.totalMessages,
          });
          setContentLoading(false);
        })
        .catch(() => {
          if (requestSeq.current !== seq) return;
          setContentHits([]);
          setContentStats(null);
          setContentLoading(false);
          setContentFailed(true);
        });
    }, CONTENT_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [open, trimmedQuery, showContent]);

  return { contentHits, contentPending, contentStats, contentLoading, contentFailed };
}

/** The workspace file index for the 文件 category, read once per palette
 *  open and only when a file query is typed (the index can be 20k paths). */
function useFileIndex(enabled: boolean, workspacePath: string | null | undefined, resetKey: boolean) {
  const [index, setIndex] = useState<{ root: string; entries: FileIndexEntry[] } | null>(null);
  const [loading, setLoading] = useState(false);
  // A new open re-reads: files come and go between searches.
  const [lastReset, setLastReset] = useState(resetKey);
  if (lastReset !== resetKey) {
    setLastReset(resetKey);
    if (resetKey) setIndex(null);
  }
  useEffect(() => {
    if (!enabled || !workspacePath) return;
    if (index && index.root === workspacePath) return;
    let cancelled = false;
    setLoading(true);
    ipc.listFileIndex(workspacePath).then(
      (entries) => {
        if (cancelled) return;
        setIndex({ root: workspacePath, entries });
        setLoading(false);
      },
      () => {
        if (cancelled) return;
        setIndex({ root: workspacePath, entries: [] });
        setLoading(false);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [enabled, workspacePath, index]);
  return { entries: index && index.root === workspacePath ? index.entries : null, loading };
}

/** Search box and the content-lane stats strip. Kept out of the palette body
 *  so the modal reads as layout + navigation. */
function PaletteHeader({
  inputRef,
  query,
  onQueryChange,
  showStats,
  contentLoading,
  contentFailed,
  contentStats,
}: {
  inputRef: RefObject<HTMLInputElement>;
  query: string;
  onQueryChange: (value: string) => void;
  /** The content lane is live (its category shown, query long enough). */
  showStats: boolean;
  contentLoading: boolean;
  contentFailed: boolean;
  contentStats: SearchStats | null;
}) {
  const { t } = useTranslation();
  // Content-lane status line under the input box. Running / failed / stats
  // share one fixed row, so results never jump when it changes state.
  const statsLine = contentLoading
    ? t("chat.searchStatsLoading")
    : contentFailed
      ? t("chat.searchStatsFailed")
      : contentStats
        ? t("chat.searchStats", {
            time: formatSearchDuration(contentStats.elapsedUs),
            total: contentStats.totalMessages.toLocaleString(),
          })
        : "";
  return (
    <>
      <div className="flex items-center gap-2 border-b border-separator-border px-3">
        <Search className="size-4 shrink-0 text-foreground-icon-tertiary" aria-hidden />
        <input
          ref={inputRef}
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          placeholder={t("chat.searchEverything")}
          aria-label={t("chat.searchSessions")}
          className="palette-search-field h-11 w-full bg-transparent text-body-medium text-text-primary outline-none placeholder:text-text-placeholder"
        />
      </div>
      {showStats && (
        <div
          role="status"
          className={cx(
            "border-b border-separator-border px-3 py-1.5 text-caption-1-medium",
            contentFailed ? "text-text-error-primary" : "text-text-tertiary",
          )}
        >
          {statsLine}
        </div>
      )}
    </>
  );
}

/**
 * Search palette (sidebar strip icon / ⌘L), Codex-style: one box over
 * chats, message text, actions and workspace files, narrowed by the
 * category tabs at the bottom (全部 / 对话 / 文本 / 操作 / 文件; Tab and
 * Shift+Tab switch them).
 *
 * - 对话: session titles (and workspace names), instant and local; with an
 *   empty box the most recent sessions in sidebar order.
 * - 文本: message-content hits from the backend's FTS5 trigram index
 *   (debounced, stale responses dropped by a request counter, ≥2 chars). A
 *   stats strip under the input reports the backend query's own wall time
 *   and the indexed-message corpus it ran against. Under 全部 a session
 *   already listed by title is not repeated.
 * - 操作: the caller's quick actions (新建会话, 添加工作区, …) plus every
 *   command in commandRegistry (the ⌘K palette's data source), with their
 *   key bindings. An empty box under 全部 shows the quick actions only.
 * - 文件: names in the active workspace's file index; an empty box shows the
 *   open editor tabs.
 *
 * Enter/click runs the row; Esc or a backdrop press closes. Dialog
 * mechanics (native <dialog>, backdrop press-to-close, window-level key
 * navigation) mirror the ⌘K command palette.
 */
/** Own component so a minute tick re-renders one label, not the result list. */
function TimeChip({ value }: { value: AiChatThread["time"] }) {
  const time = useRelativeTime(value);
  return time ? <span className="shrink-0 text-caption-1-medium text-text-tertiary">{time}</span> : null;
}

export function SessionSearchPalette({
  open,
  repos,
  onClose,
  onThreadSelect,
  quickActions,
  workspacePath,
  openFiles,
  onOpenFile,
}: {
  open: boolean;
  /** Every workspace (sections already flattened by the caller). */
  repos: AiChatRepo[];
  onClose: () => void;
  onThreadSelect?: (id: string) => void;
  /** 快捷操作: listed first in 全部 with an empty box, matched under 操作. */
  quickActions?: PaletteAction[];
  /** Root of the 文件 search (the active workspace); files are off without
   *  it or without `onOpenFile`. */
  workspacePath?: string | null;
  /** Open editor tabs (absolute paths), shown when the box is empty. */
  openFiles?: string[];
  onOpenFile?: (path: string) => void;
}) {
  const { t } = useTranslation();
  useBrowserOcclusion(open);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [category, setCategory] = useState<SearchCategory>("all");
  const trimmedQuery = query.trim();
  const hasQuery = trimmedQuery.length > 0;
  const longEnough = trimmedQuery.length >= CONTENT_MIN_CHARS;
  const contentLaneOn = category === "all" || category === "text";
  const { contentHits, contentPending, contentStats, contentLoading, contentFailed } =
    useContentSearchLane(open, trimmedQuery, contentLaneOn);
  const filesEnabled = Boolean(workspacePath && onOpenFile);
  const files = useFileIndex(
    open && filesEnabled && hasQuery && (category === "all" || category === "files"),
    workspacePath,
    open,
  );

  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);

  const titleMatches = useMemo<SessionMatch[]>(() => {
    const normalized = query.trim().toLocaleLowerCase();
    const out: SessionMatch[] = [];
    for (const repo of repos) {
      const repoHit = normalized
        ? repo.label.toLocaleLowerCase().includes(normalized)
        : false;
      for (const thread of repo.threads) {
        if (!thread.id) continue;
        if (
          normalized &&
          !repoHit &&
          !thread.label.toLocaleLowerCase().includes(normalized)
        ) {
          continue;
        }
        out.push({
          id: thread.id,
          label: thread.label,
          engine: thread.engine,
          time: thread.time,
          workspace: repo.label,
        });
        if (out.length >= MAX_RESULTS) return out;
      }
    }
    return out;
  }, [repos, query]);

  // 操作: the caller's quick actions, then every registered command (the ⌘K
  // palette's data source) with the key binding the shortcut table gives it.
  const commands = useRegistry(commandRegistry);
  const shortcutValues = useShortcutsStore((s) => s.values);
  const allActions = useMemo<PaletteAction[]>(() => {
    const seen = new Set<string>();
    const out: PaletteAction[] = [];
    for (const action of quickActions ?? []) {
      if (seen.has(action.id)) continue;
      seen.add(action.id);
      out.push(action);
    }
    for (const def of commands) {
      if (seen.has(def.id)) continue;
      seen.add(def.id);
      const binding = shortcutActions.find((a) => a.commandId === def.id);
      out.push({
        id: def.id,
        label: def.title(),
        keywords: def.keywords?.() ?? [],
        shortcut: binding ? formatShortcutLabelOrNull(resolveShortcut(binding, shortcutValues)) : null,
        icon: CommandIcon,
        run: def.run,
      });
    }
    return out;
    // Titles are i18n thunks: `t` changes identity on a language flip.
  }, [quickActions, commands, shortcutValues, t]);

  const sections = useMemo<PaletteSection[]>(() => {
    const chatRows = (matches: SessionMatch[]): PaletteRow[] =>
      matches.map((match) => ({ kind: "chat", key: `chat:${match.id}`, match }));
    const contentRows = (hits: MessageSearchHit[]): PaletteRow[] =>
      hits.map((hit) => ({ kind: "content", key: `content:${hit.engine}/${hit.sessionId}`, hit }));
    const actionRows = (actions: PaletteAction[]): PaletteRow[] =>
      actions.map((action) => ({ kind: "action", key: `action:${action.id}`, action }));
    const fileRows = (limit: number): PaletteRow[] =>
      files.entries && workspacePath
        ? matchFiles(files.entries, trimmedQuery, limit).map((m) => ({
            kind: "file",
            key: `file:${m.rel}`,
            path: joinWorkspacePath(workspacePath, m.rel),
            name: m.name,
            dir: m.dir,
          }))
        : [];
    const openRows = (limit: number): PaletteRow[] =>
      filesEnabled
        ? openFileRows(openFiles ?? [], workspacePath, limit).map((f) => ({
            kind: "file",
            key: `open:${f.path}`,
            path: f.path,
            name: f.name,
            dir: f.dir,
          }))
        : [];
    const matchedActions = allActions.filter((action) => actionMatches(action, trimmedQuery));
    switch (category) {
      case "chats":
        return [{ id: "chats", title: null, rows: chatRows(titleMatches) }];
      case "text":
        // 文本 lists every content hit, a titled session's included.
        return [{ id: "content", title: null, rows: longEnough ? contentRows(contentHits) : [] }];
      case "actions":
        return [{ id: "actions", title: null, rows: actionRows(matchedActions) }];
      case "files":
        return hasQuery
          ? [{ id: "files", title: null, rows: fileRows(MAX_RESULTS) }]
          : [{ id: "open-files", title: t("chat.searchSectionOpenFiles"), rows: openRows(MAX_RESULTS) }];
      case "all": {
        if (!hasQuery) {
          return [
            { id: "quick", title: t("chat.searchSectionQuickActions"), rows: actionRows(quickActions ?? []) },
            { id: "chats", title: t("chat.searchSectionChats"), rows: chatRows(titleMatches) },
            { id: "open-files", title: t("chat.searchSectionOpenFiles"), rows: openRows(OPEN_FILES_LIMIT) },
          ];
        }
        // A session matching by title is not repeated as a content hit.
        const titled = new Set(titleMatches.map((m) => m.id));
        const content = contentHits.filter((h) => !titled.has(`${h.engine}/${h.sessionId}`));
        return [
          { id: "chats", title: t("chat.searchSectionChats"), rows: chatRows(titleMatches) },
          { id: "content", title: t("chat.searchMessageMatches"), rows: contentRows(content) },
          { id: "actions", title: t("chat.searchSectionActions"), rows: actionRows(matchedActions.slice(0, ALL_ACTIONS_LIMIT)) },
          { id: "files", title: t("chat.searchSectionFiles"), rows: fileRows(ALL_FILES_LIMIT) },
        ];
      }
    }
  }, [category, titleMatches, contentHits, allActions, quickActions, files.entries, workspacePath, openFiles, filesEnabled, trimmedQuery, hasQuery, longEnough, t]);
  const visibleSections = useMemo(() => sections.filter((s) => s.rows.length > 0), [sections]);
  const rows = useMemo(() => visibleSections.flatMap((s) => s.rows), [visibleSections]);
  const rowCount = rows.length;

  // Native <dialog>: keep the modal open state in sync with the prop.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !isModalDialogOpen(dialog)) showModalDialog(dialog);
    if (!open && isModalDialogOpen(dialog)) hideModalDialog(dialog);
  }, [open]);

  // Fresh query + cursor + category every time the palette opens, adjusted
  // during render (the React-docs pattern) so the first open paint already
  // shows the cleared box — a reset effect would flash the previous query.
  const [wasOpen, setWasOpen] = useState(open);
  if (wasOpen !== open) {
    setWasOpen(open);
    if (open) {
      setQuery("");
      setActiveIndex(0);
      setCategory("all");
    }
  }
  // Focus is a DOM side effect, so it stays in an effect.
  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);

  const runRow = (row: PaletteRow) => {
    onClose();
    switch (row.kind) {
      case "action":
        row.action.run();
        break;
      case "chat":
        onThreadSelect?.(row.match.id);
        break;
      case "content":
        onThreadSelect?.(`${row.hit.engine}/${row.hit.sessionId}`);
        break;
      case "file":
        onOpenFile?.(row.path);
        break;
    }
  };

  const switchCategory = (next: SearchCategory) => {
    setCategory(next);
    setActiveIndex(0);
    inputRef.current?.focus();
  };

  // Backdrop press-to-close (see CommandPalette for why this is a window
  // listener rather than a dialog click handler).
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (e.target === dialogRef.current) onClose();
    };
    window.addEventListener("pointerdown", onPointerDown);
    return () => window.removeEventListener("pointerdown", onPointerDown);
  }, [open, onClose]);

  // Keyboard navigation on window: Esc/↑/↓/Enter/Tab work regardless of
  // which element inside the palette holds focus. IME composition is left
  // alone — Enter that confirms a candidate must not jump.
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        setActiveIndex((i) => Math.min(i + 1, rowCount - 1));
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setActiveIndex((i) => Math.max(i - 1, 0));
      } else if (e.key === "Enter") {
        e.preventDefault();
        if (rowCount > 0) runRow(rows[Math.min(activeIndex, rowCount - 1)]);
      } else if (e.key === "Tab") {
        e.preventDefault();
        const at = SEARCH_CATEGORIES.indexOf(category);
        const step = e.shiftKey ? -1 : 1;
        switchCategory(SEARCH_CATEGORIES[(at + step + SEARCH_CATEGORIES.length) % SEARCH_CATEGORIES.length]);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, rows, activeIndex, category, onClose]);

  // The filtered list can shrink under the cursor; clamp the active row.
  const active = Math.min(activeIndex, Math.max(0, rowCount - 1));

  // Keep the keyboard-highlighted row visible while arrowing through a
  // scrolled list. Section headers sit between option rows, so address by
  // role, not child index.
  useEffect(() => {
    if (!open) return;
    listRef.current
      ?.querySelectorAll("[role='option']")
      [active]?.scrollIntoView?.({ block: "nearest" });
  }, [open, active]);

  const emptyText =
    category === "text" && !longEnough
      ? t("chat.searchTextNeedsChars")
      : category === "files" && !filesEnabled
        ? t("chat.searchFilesNoWorkspace")
        : category === "files" && hasQuery && files.loading
          ? t("chat.searchFilesLoading")
          : hasQuery
            ? t("chat.searchNoResults")
            : t("chat.noSessions");

  return (
    <dialog
      ref={dialogRef}
      aria-label={t("chat.searchSessions")}
      className={cx(
        "fixed inset-0 z-110 m-0 h-full max-h-none w-full max-w-none items-start justify-center bg-overlay-backdrop px-4 pt-[15vh]",
        open ? "flex" : "hidden",
      )}
      onCancel={onClose}
    >
      <div className="w-[560px] max-w-full overflow-hidden rounded-2xl border border-border-button-default bg-background-primary-default shadow-dropdown">
        <PaletteHeader
          inputRef={inputRef}
          query={query}
          onQueryChange={(value) => {
            setQuery(value);
            setActiveIndex(0);
          }}
          showStats={contentLaneOn && longEnough}
          contentLoading={contentLoading}
          contentFailed={contentFailed}
          contentStats={contentStats}
        />
        <PaletteResults
          listRef={listRef}
          sections={visibleSections}
          emptyText={emptyText}
          contentPending={contentLaneOn && longEnough ? contentPending : 0}
          active={active}
          onHover={setActiveIndex}
          onRun={runRow}
        />
        <PaletteTabs category={category} onSelect={switchCategory} />
      </div>
    </dialog>
  );
}

/** Category tabs under the results (Codex puts them at the bottom). */
function PaletteTabs({ category, onSelect }: { category: SearchCategory; onSelect: (c: SearchCategory) => void }) {
  const { t } = useTranslation();
  const labels: Record<SearchCategory, string> = {
    all: t("chat.searchTabAll"),
    chats: t("chat.searchTabChats"),
    text: t("chat.searchTabText"),
    actions: t("chat.searchTabActions"),
    files: t("chat.searchTabFiles"),
  };
  return (
    <div role="tablist" aria-label={t("chat.searchTabs")} className="flex items-center gap-1 border-t border-separator-border px-2 py-1.5">
      {SEARCH_CATEGORIES.map((c) => (
        <button
          key={c}
          type="button"
          role="tab"
          aria-selected={c === category}
          onClick={() => onSelect(c)}
          className={cx(
            "cursor-pointer rounded-2lg px-2 py-1 text-caption-1-medium outline-none transition-colors",
            c === category
              ? "bg-background-secondary-default text-text-primary"
              : "text-text-tertiary hover:bg-dropdown-item-hover-background",
          )}
        >
          {labels[c]}
        </button>
      ))}
    </div>
  );
}

const rowClass = (activeRow: boolean) =>
  cx(
    "flex w-full cursor-pointer items-center gap-2 rounded-2lg px-2 py-1.5 text-left outline-none transition-colors",
    activeRow && "bg-dropdown-item-hover-background",
  );

/** Results listbox: one section per kind with its header, rows as buttons
 *  with option roles so window-level arrow navigation can address them
 *  uniformly across sections. */
function PaletteResults({
  listRef,
  sections,
  emptyText,
  contentPending,
  active,
  onHover,
  onRun,
}: {
  listRef: RefObject<HTMLDivElement>;
  sections: PaletteSection[];
  emptyText: string;
  contentPending: number;
  active: number;
  onHover: (index: number) => void;
  onRun: (row: PaletteRow) => void;
}) {
  const { t } = useTranslation();
  let index = -1;
  return (
    <div ref={listRef} role="listbox" className="max-h-[360px] overflow-y-auto p-2">
      {sections.length === 0 ? (
        <div className="px-2 py-6 text-center text-body-medium text-text-secondary">{emptyText}</div>
      ) : (
        sections.map((section) => (
          <div key={section.id}>
            {section.title && (
              <div aria-hidden className="px-2 pt-2 pb-1 text-caption-1-medium text-text-tertiary first:pt-0">
                {section.title}
              </div>
            )}
            {section.rows.map((row) => {
              index += 1;
              const at = index;
              return (
                <PaletteRowView
                  key={row.key}
                  row={row}
                  active={at === active}
                  onHover={() => onHover(at)}
                  onRun={() => onRun(row)}
                />
              );
            })}
          </div>
        ))
      )}
      {contentPending > 0 && (
        <div aria-live="polite" className="px-2 pt-1 pb-1 text-caption-1-medium text-text-tertiary">
          {t("chat.searchIndexing", { count: contentPending })}
        </div>
      )}
    </div>
  );
}

function PaletteRowView({
  row,
  active,
  onHover,
  onRun,
}: {
  row: PaletteRow;
  active: boolean;
  onHover: () => void;
  onRun: () => void;
}) {
  const common = {
    type: "button" as const,
    role: "option",
    "aria-selected": active,
    onMouseEnter: onHover,
    onClick: onRun,
  };
  switch (row.kind) {
    case "action": {
      const Icon = row.action.icon ?? CommandIcon;
      return (
        <button {...common} className={rowClass(active)}>
          <Icon className="size-3.5 shrink-0 text-foreground-icon-secondary" aria-hidden />
          <span className="min-w-0 flex-1 truncate text-body-medium text-text-primary">{row.action.label}</span>
          {row.action.shortcut && (
            <kbd className="shrink-0 rounded-md border border-border-button-default px-1.5 font-sans text-caption-1-medium text-text-tertiary">
              {row.action.shortcut}
            </kbd>
          )}
        </button>
      );
    }
    case "chat": {
      const { match } = row;
      return (
        <button {...common} className={rowClass(active)}>
          {match.engine && (
            <EngineIcon engine={match.engine} size={12} className="size-3 shrink-0 text-foreground-icon-secondary" />
          )}
          <span className="min-w-0 flex-1 truncate text-body-medium text-text-primary">{match.label}</span>
          <TimeChip value={match.time} />
          <span className="shrink-0 text-caption-1-medium text-text-tertiary">{match.workspace}</span>
        </button>
      );
    }
    case "content": {
      const { hit } = row;
      return (
        <button
          {...common}
          className={cx(
            "flex w-full cursor-pointer flex-col gap-0.5 rounded-2lg px-2 py-1.5 text-left outline-none transition-colors",
            active && "bg-dropdown-item-hover-background",
          )}
        >
          <span className="flex w-full items-center gap-2">
            <EngineIcon engine={hit.engine} size={12} className="size-3 shrink-0 text-foreground-icon-secondary" />
            <span className="min-w-0 flex-1 truncate text-body-medium text-text-primary">
              {hit.customTitle || hit.title || hit.sessionId.slice(0, 8)}
            </span>
            <TimeChip value={hit.updatedAt} />
            <span className="shrink-0 text-caption-1-medium text-text-tertiary">
              {hit.workspaceName ?? hit.workspacePath}
            </span>
          </span>
          <span className="w-full truncate pl-5 text-caption-1-medium text-text-secondary">
            {hit.snippet.map((part, j) =>
              part.marked ? (
                <mark key={j} className="rounded-xs bg-background-tertiary-warning px-0.5 text-text-warning-primary">
                  {part.text}
                </mark>
              ) : (
                <span key={j}>{part.text}</span>
              ),
            )}
          </span>
        </button>
      );
    }
    case "file":
      return (
        <button {...common} className={rowClass(active)} title={row.path}>
          <FileIcon className="size-3.5 shrink-0 text-foreground-icon-secondary" aria-hidden />
          <span className="shrink-0 truncate text-body-medium text-text-primary">{row.name}</span>
          <span className="min-w-0 flex-1 truncate text-caption-1-medium text-text-tertiary">{row.dir}</span>
        </button>
      );
  }
}
