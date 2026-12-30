"use client";

import type { MouseEvent as ReactMouseEvent, ReactNode, Ref } from "react";
import { memo, useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ARCHIVED_SECTION_ID,
  RECENTS_SECTION_ID,
  WORKSPACES_SECTION_ID,
  useCollapsedGroups,
  useExpandedWorkspaces,
  useSearchPalette,
  useSidebarView,
  useWorkspaceMenu,
  useBlankMenu,
  useGroupMenu,
  useThreadMenu,
} from "@/components/application/ai-chat/use-sidebar-state";
import { ArchivedSection, RecentSection, WorkspaceSection } from "@/components/application/ai-chat/workspace-sections";
import { TimelineSections } from "@/components/application/ai-chat/timeline-sections";
import {
  SidebarBrandRow,
  SidebarContextMenus,
  SidebarDragStrip,
  SidebarFooter,
  SidebarPrimaryNav,
} from "@/components/application/ai-chat/sidebar-chrome";
import { SessionSearchPalette } from "@/components/application/ai-chat/session-search-palette";
import type { PaletteAction } from "@/components/application/ai-chat/session-search-match";
import type { AiChatRepo, AiChatRepoSection, AiChatThread, ThreadAction } from "@/components/application/ai-chat/sidebar-types";
import { resolveShortcut, shortcutActions } from "@/features/shortcuts/actions";
import { formatShortcutLabelOrNull } from "@/features/shortcuts/shortcuts";
import { useShortcutsStore } from "@/features/shortcuts/store";
import FolderPlus from "lucide-react/dist/esm/icons/folder-plus";
import Globe from "lucide-react/dist/esm/icons/globe";
import MessageCircleWarning from "lucide-react/dist/esm/icons/message-circle-warning";
import SquarePen from "lucide-react/dist/esm/icons/square-pen";
import { cx } from "@/utils/cx";

export type { AiChatRepo, AiChatRepoSection, AiChatThread, ThreadAction } from "@/components/application/ai-chat/sidebar-types";

/**
 * Board UI → "ai_chat" → Sidebar (node 4030:5910, 260×876), adapted to live
 * data and laid out after Codex: primary actions, then the collapsible
 * 工作区 › tree (workspaces → sessions) and the flat 最近 › list, with the
 * account avatar in the footer. Chrome (drag strip, nav rows, footer,
 * context menus) lives in sidebar-chrome.tsx.
 */

export const AiChatSidebar = memo(function AiChatSidebar({
  repos = [],
  sections,
  archivedRepos = [],
  recents,
  className,
  width = 260,
  rootRef,
  activeThreadId,
  onThreadSelect,
  onNewSessionInWorkspace,
  onNewSession,
  onNextAttention,
  onNewBrowser,
  onOpenPlugins,
  onOpenMission,
  onOpenBotTeam,
  onReorderWorkspaces,
  onThreadAction,
  onCopyThreadId,
  onAddWorkspace,
  onRemoveWorkspace,
  onWorkspaceAlias,
  onSetWorkspaceArchived,
  onSetWorkspacePinned,
  onNewWorktree,
  onDeleteWorktree,
  onDropWorkspaceToSection,
  onCreateGroup,
  onRemoveGroup,
  onOpenSettings,
  accountMenu,
  onClose,
  flat = false,
  searchWorkspacePath,
  openFiles,
  onOpenFile,
}: {
  repos?: AiChatRepo[];
  /** Grouped repo tree (工作区二级分类); omitted = flat `repos` list. */
  sections?: AiChatRepoSection[];
  /** Archived workspaces for the bottom 已归档 section (labels only). */
  archivedRepos?: AiChatRepo[];
  /** 最近 section: chats across all visible workspaces, newest first;
   *  omitted or empty = no section. */
  recents?: AiChatThread[];
  className?: string;
  /** Sidebar width in px; the parent owns resizing. */
  width?: number;
  /** Ref to the root <aside> so the parent can mutate width mid-drag. */
  rootRef?: Ref<HTMLElement>;
  activeThreadId?: string;
  onThreadSelect?: (id: string) => void;
  onThreadAction?: (id: string, action: ThreadAction) => void;
  /** Thread context-menu action: copy the session id to the clipboard. */
  onCopyThreadId?: (id: string) => void;
  onAddWorkspace?: () => void;
  /** Workspace menu「移除工作区」: open the remove confirmation. */
  onRemoveWorkspace?: (id: string) => void;
  /** Workspace context-menu action: open the set-alias dialog for the row. */
  onWorkspaceAlias?: (id: string) => void;
  /** Workspace context-menu action: move the row into / out of 已归档. */
  onSetWorkspaceArchived?: (id: string, archived: boolean) => void;
  onSetWorkspacePinned?: (id: string, pinned: boolean) => void;
  /** Workspace context-menu / WORKTREES ＋: open the worktree create dialog. */
  onNewWorktree?: (id: string) => void;
  /** Worktree child-row menu「删除 Worktree…」: open the delete dialog. */
  onDeleteWorktree?: (id: string) => void;
  /** Per-row 新建会话 button: start a new chat in that workspace. */
  onNewSessionInWorkspace?: (id: string) => void;
  /** Commit of a drag-handle reorder (ordered workspace ids). */
  onReorderWorkspaces?: (orderedIds: string[]) => void;
  /** Workspace row dropped onto a section container — or picked in the
   *  menu's 移到分组 › list: group id, the archived sentinel (drop on 已归档),
   *  or null (ungrouped). */
  onDropWorkspaceToSection?: (workspaceId: string, targetSectionId: string | null) => void;
  /** Group composer commit (blank-area「新建分组」, or 移到分组 › 新建分组…
   *  with the row to move in `moveWorkspaceId`): returns a localized
   *  validation error (keeps the composer open), or null when accepted. */
  onCreateGroup?: (name: string, moveWorkspaceId?: string) => string | null;
  /** Group header menu「移除分组」(right-click or the header's「⋯」): ungroup
   *  only — members fall back to ungrouped, nothing on disk is touched.
   *  Omitted = group headers have no menu. */
  onRemoveGroup?: (groupId: string) => void;
  /** 新建会话 nav entry: start a new chat in the current workspace. */
  onNewSession?: () => void;
  /** Search palette action: go to the next chat that waits for the user. */
  onNextAttention?: () => void;
  /** 新建浏览器 nav entry (desktop only): open a browser tab. */
  onNewBrowser?: () => void;
  /** 插件 nav entry: open the native plugin hub center tab. */
  onOpenPlugins?: () => void;
  /** 任务工作台入口（原生中心页签；替换原「自动化」占位项）。 */
  onOpenMission?: () => void;
  /** Bot 团队入口（内测中心页签：定时任务 + 群聊）。 */
  onOpenBotTeam?: () => void;
  onOpenSettings?: () => void;
  /** Replaces the footer's 设置 row (sidebar account menu). */
  accountMenu?: ReactNode;
  onClose?: () => void;
  flat?: boolean;
  /** Search palette 文件: root of the file search (the active workspace). */
  searchWorkspacePath?: string | null;
  /** Search palette: open editor tabs, listed when the box is empty. */
  openFiles?: string[];
  /** Search palette: open a file row in the editor. */
  onOpenFile?: (path: string) => void;
} = {}) {
  const { t } = useTranslation();
  const { searchOpen, openSearch, closeSearch } = useSearchPalette();
  const { view, toggleView } = useSidebarView();
  const timeline = view === "timeline";
  // 快捷操作 in the search palette: the sidebar's own entry points, with the
  // key binding the shortcut table gives them.
  const shortcutValues = useShortcutsStore((s) => s.values);
  const quickActions = useMemo<PaletteAction[]>(() => {
    const binding = (id: string) => {
      const action = shortcutActions.find((a) => a.id === id);
      return action ? formatShortcutLabelOrNull(resolveShortcut(action, shortcutValues)) : null;
    };
    const out: PaletteAction[] = [];
    if (onNewSession) {
      out.push({
        id: "quick:newSession",
        label: t("chat.newSession"),
        icon: SquarePen,
        shortcut: binding("newSession"),
        run: onNewSession,
      });
    }
    if (onNextAttention) {
      out.push({
        id: "quick:nextAttention",
        label: t("shortcuts.actions.nextAttention"),
        icon: MessageCircleWarning,
        shortcut: binding("nextAttention"),
        run: onNextAttention,
      });
    }
    if (onAddWorkspace) {
      out.push({ id: "quick:addWorkspace", label: t("chat.addWorkspace"), icon: FolderPlus, run: onAddWorkspace });
    }
    if (onNewBrowser) {
      out.push({ id: "quick:newBrowser", label: t("chat.newBrowser"), icon: Globe, run: onNewBrowser });
    }
    return out;
  }, [onNewSession, onNextAttention, onAddWorkspace, onNewBrowser, shortcutValues, t]);
  const { collapsedGroups, toggleGroup } = useCollapsedGroups();
  // Worktree 子行也进展开集/搜索面板的数据源：跟着父行扁平化。
  const allRepos = useMemo(() => {
    const topLevel = sections ? sections.flatMap((section) => section.repos) : repos;
    return topLevel.flatMap((repo) => [repo, ...(repo.worktrees ?? [])]);
  }, [sections, repos]);
  const { isRepoExpanded, toggleRepoExpanded } = useExpandedWorkspaces(allRepos, activeThreadId);
  const { workspaceMenu, closeWorkspaceMenu, openWorkspaceMenu, openArchivedMenu } =
    useWorkspaceMenu(onWorkspaceAlias, onSetWorkspaceArchived, onSetWorkspacePinned);
  const { blankMenu, openBlankMenu, closeBlankMenu } = useBlankMenu();
  const { groupMenu, openGroupMenu, closeGroupMenu } = useGroupMenu();
  const workspacesCollapsed = collapsedGroups.has(WORKSPACES_SECTION_ID);
  // Group composer: the blank-area menu「新建分组」opens it plain; the row
  // menu's 移到分组 › 新建分组… carries the row to move into the new group.
  // It lives at the end of the workspace section until the name commits or
  // the edit is cancelled.
  const [creatingGroup, setCreatingGroup] = useState<{ moveWorkspaceId?: string } | null>(null);
  const startCreatingGroup = useCallback(
    (moveWorkspaceId?: string) => {
      // The composer renders inside the 工作区 section: unfold it first.
      if (workspacesCollapsed) toggleGroup(WORKSPACES_SECTION_ID);
      setCreatingGroup({ moveWorkspaceId });
    },
    [workspacesCollapsed, toggleGroup],
  );
  const handleCreateGroupCommit = useCallback(
    (name: string): string | null => {
      const moveWorkspaceId = creatingGroup?.moveWorkspaceId;
      // The plain blank-area path keeps its one-argument call.
      const error =
        (moveWorkspaceId ? onCreateGroup?.(name, moveWorkspaceId) : onCreateGroup?.(name)) ?? null;
      if (!error) setCreatingGroup(null);
      return error;
    },
    [onCreateGroup, creatingGroup],
  );
  const { threadMenu, openThreadMenu, closeThreadMenu } = useThreadMenu(
    onThreadAction,
    onCopyThreadId,
  );
  // Mid-drag the sidebar reveals the 已归档 section even when empty so it
  // can accept a dropped workspace row.
  const [workspaceDragging, setWorkspaceDragging] = useState(false);
  const handleDropWorkspaceToSection = useCallback(
    (workspaceId: string, target: string | null) => {
      // Landing in a collapsed group expands it so the moved row is visible.
      if (target && target !== ARCHIVED_SECTION_ID && collapsedGroups.has(target)) {
        toggleGroup(target);
      }
      onDropWorkspaceToSection?.(workspaceId, target);
    },
    [collapsedGroups, toggleGroup, onDropWorkspaceToSection],
  );
  const openWorkspaceMenuAt = useCallback(
    (event: ReactMouseEvent<HTMLElement>, workspaceId: string, anchor: { x: number; y: number }) =>
      openWorkspaceMenu(event, workspaceId, false, anchor),
    [openWorkspaceMenu],
  );

  return (
    <aside
      ref={rootRef}
      style={{ width }}
      className={cx(
        "flex h-full shrink-0 flex-col overflow-hidden select-none",
        flat
          ? "bg-background-full"
          : "bg-background-secondary-default",
        className,
      )}
    >
      {!flat && (
        <SidebarDragStrip onClose={onClose} onOpenSearch={openSearch} timeline={timeline} onToggleView={toggleView} />
      )}
      <div className="flex min-h-0 w-full flex-1 flex-col gap-3 p-3">
        {flat && <SidebarBrandRow onOpenSearch={openSearch} timeline={timeline} onToggleView={toggleView} />}

        <div
          className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto overscroll-contain scrollbar-none"
          onContextMenu={onCreateGroup && !timeline ? openBlankMenu : undefined}
        >
          <SidebarPrimaryNav
            onNewSession={onNewSession}
            onNewBrowser={onNewBrowser}
            onOpenPlugins={onOpenPlugins}
            onOpenMission={onOpenMission}
            onOpenBotTeam={onOpenBotTeam}
          />

          {timeline ? (
            <TimelineSections
              threads={recents ?? []}
              collapsedGroups={collapsedGroups}
              onToggleGroup={toggleGroup}
              activeThreadId={activeThreadId}
              onThreadSelect={onThreadSelect}
              onThreadAction={onThreadAction}
              onThreadContextMenu={openThreadMenu}
            />
          ) : (
          <>
          <WorkspaceSection
            repos={repos}
            sections={sections}
            collapsed={workspacesCollapsed}
            onToggleCollapsed={() => toggleGroup(WORKSPACES_SECTION_ID)}
            collapsedGroups={collapsedGroups}
            isRepoExpanded={isRepoExpanded}
            onToggleRepo={toggleRepoExpanded}
            activeThreadId={activeThreadId}
            onThreadSelect={onThreadSelect}
            onThreadAction={onThreadAction}
            onThreadContextMenu={openThreadMenu}
            onAddWorkspace={onAddWorkspace}
            onNewSessionInWorkspace={onNewSessionInWorkspace}
            onNewWorktree={onNewWorktree}
            onReorderWorkspaces={onReorderWorkspaces}
            onToggleGroup={toggleGroup}
            onGroupMenu={onRemoveGroup ? openGroupMenu : undefined}
            onRepoContextMenu={openWorkspaceMenu}
            onRepoMenuButton={openWorkspaceMenuAt}
            onWorkspaceDragActiveChange={setWorkspaceDragging}
            onDropWorkspaceToSection={handleDropWorkspaceToSection}
            creatingGroup={creatingGroup !== null}
            onCreateGroup={onCreateGroup && handleCreateGroupCommit}
            onCreateGroupCancel={() => setCreatingGroup(null)}
          >
            {(archivedRepos.length > 0 || workspaceDragging) && (
              <ArchivedSection
                repos={archivedRepos}
                collapsed={collapsedGroups.has(ARCHIVED_SECTION_ID)}
                onToggle={() => toggleGroup(ARCHIVED_SECTION_ID)}
                onRepoContextMenu={openArchivedMenu}
              />
            )}
            {allRepos.length === 0 && (
              <p className="px-2 text-body-regular text-text-tertiary">{t("chat.noSessions")}</p>
            )}
          </WorkspaceSection>

          {recents && recents.length > 0 && (
            <RecentSection
              threads={recents}
              collapsed={collapsedGroups.has(RECENTS_SECTION_ID)}
              onToggle={() => toggleGroup(RECENTS_SECTION_ID)}
              activeThreadId={activeThreadId}
              onThreadSelect={onThreadSelect}
              onThreadAction={onThreadAction}
              onThreadContextMenu={openThreadMenu}
            />
          )}
          </>
          )}
        </div>
      </div>

      <SidebarFooter onOpenSettings={onOpenSettings} accountMenu={accountMenu} />

      <SessionSearchPalette
        open={searchOpen}
        repos={allRepos}
        onClose={closeSearch}
        onThreadSelect={onThreadSelect}
        quickActions={quickActions}
        workspacePath={searchWorkspacePath}
        openFiles={openFiles}
        onOpenFile={onOpenFile}
      />

      <SidebarContextMenus
        workspaceMenu={workspaceMenu}
        threadMenu={threadMenu}
        blankMenu={blankMenu}
        groupMenu={groupMenu}
        onCloseWorkspaceMenu={closeWorkspaceMenu}
        onCloseThreadMenu={closeThreadMenu}
        onCloseBlankMenu={closeBlankMenu}
        onCloseGroupMenu={closeGroupMenu}
        onCreateGroup={onCreateGroup ? () => startCreatingGroup() : undefined}
        onCreateGroupFor={onCreateGroup ? startCreatingGroup : undefined}
        onRemoveGroup={onRemoveGroup}
        onWorkspaceAlias={onWorkspaceAlias}
        onSetWorkspaceArchived={onSetWorkspaceArchived}
        onSetWorkspacePinned={onSetWorkspacePinned}
        onRemoveWorkspace={onRemoveWorkspace}
        onMoveWorkspaceToGroup={onDropWorkspaceToSection ? handleDropWorkspaceToSection : undefined}
        onNewWorktree={onNewWorktree}
        onDeleteWorktree={onDeleteWorktree}
        onThreadAction={onThreadAction}
        onCopyThreadId={onCopyThreadId}
      />
    </aside>
  );
});
