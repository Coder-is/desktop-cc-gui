import { memo, useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router-dom";
import {
  AiChatSidebar,
  type AiChatRepo,
  type AiChatRepoSection,
  type AiChatThread,
  type ThreadAction,
} from "@/components/application/ai-chat/ai-chat-sidebar";
import { cx } from "@/utils/cx";
import { AccountMenu } from "@/features/settings/AccountMenu";
import { useFilesStore } from "@/features/files/store";
import { sessionKey, type ActiveSession } from "./store";

/** Left edge: the session sidebar, its full-height resize strip, and the
 * mobile drawer backdrop. Below the md breakpoint the sidebar floats over
 * the chat as a drawer instead of squishing the layout. */
export const ChatSidebarFrame = memo(function ChatSidebarFrame({
  active,
  collapsed,
  width,
  dragging,
  sidebarRef,
  resizerRef,
  onResizeStart,
  onClose,
  repos,
  sections,
  onThreadSelect,
  onThreadAction,
  onCopyThreadId,
  onAddWorkspace,
  onRemoveWorkspace,
  onWorkspaceAlias,
  onSetWorkspaceArchived,
  onSetWorkspacePinned,
  onNewWorktree,
  onDeleteWorktree,
  onNewSessionInWorkspace,
  onNewSession,
  onNextAttention,
  onNewBrowser,
  onOpenPlugins,
  onOpenMission,
  onOpenBotTeam,
  onReorderWorkspaces,
  onDropWorkspaceToSection,
  onCreateGroup,
  onRemoveGroup,
  archivedRepos,
  recents,
}: {
  active: ActiveSession | null;
  collapsed: boolean;
  width: number;
  dragging: "sidebar" | "panel" | null;
  sidebarRef: React.RefObject<HTMLElement>;
  resizerRef: React.RefObject<HTMLDivElement>;
  onResizeStart: (e: React.PointerEvent) => void;
  onClose: () => void;
  repos: AiChatRepo[];
  /** Grouped repo tree (工作区二级分类); undefined = flat list. */
  sections?: AiChatRepoSection[];
  onThreadSelect: (id: string) => void;
  onThreadAction: (id: string, action: ThreadAction) => void;
  onCopyThreadId: (id: string) => void;
  onAddWorkspace: () => void;
  onRemoveWorkspace: (workspaceId: string) => void;
  onWorkspaceAlias: (workspaceId: string) => void;
  onSetWorkspaceArchived: (workspaceId: string, archived: boolean) => void;
  onSetWorkspacePinned: (workspaceId: string, pinned: boolean) => void;
  /** 右键菜单/WORKTREES ＋：打开 worktree 创建对话框。 */
  onNewWorktree: (workspaceId: string) => void;
  /** worktree 子行右键菜单：打开删除确认。 */
  onDeleteWorktree: (workspaceId: string) => void;
  onNewSessionInWorkspace: (workspaceId: string) => void;
  onNewSession: () => void;
  onNextAttention: () => void;
  /** 新建浏览器 nav entry (desktop only; omitted in web-access mode). */
  onNewBrowser?: () => void;
  /** 插件入口（原生插件中心中心页签）。 */
  onOpenPlugins?: () => void;
  /** 任务工作台入口（原生中心页签）。 */
  onOpenMission?: () => void;
  /** Bot 团队入口（内测中心页签：定时任务 + 群聊）。 */
  onOpenBotTeam?: () => void;
  onReorderWorkspaces: (orderedIds: string[]) => void;
  /** Workspace row dropped onto a group / 已归档 / ungrouped container. */
  onDropWorkspaceToSection: (workspaceId: string, targetSectionId: string | null) => void;
  /** Group composer commit (blank-area「新建分组」, or 移到分组 › 新建分组…
   *  which also moves `moveWorkspaceId` in): localized validation error or null. */
  onCreateGroup: (name: string, moveWorkspaceId?: string) => string | null;
  /** Group header menu「移除分组」: ungroup only (members go back to
   *  ungrouped, nothing on disk is deleted). */
  onRemoveGroup: (groupId: string) => void;
  /** Archived workspaces for the sidebar's bottom 已归档 section. */
  archivedRepos: AiChatRepo[];
  /** 最近 section: chats across the visible workspaces, newest first. */
  recents: AiChatThread[];
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const handleOpenSettings = useCallback(() => navigate("/settings"), [navigate]);
  const accountMenu = useMemo(() => <AccountMenu onNavigate={navigate} />, [navigate]);
  // Search palette 文件: the open editor tabs, and opening a row like a
  // file chip does.
  const openFiles = useFilesStore((s) => s.openFiles);
  const handleOpenFile = useCallback((path: string) => {
    void useFilesStore.getState().openFile(path);
  }, []);
  return (
    <>
      <AiChatSidebar
        width={collapsed ? 0 : width}
        rootRef={sidebarRef}
        className={cx(
          // Width transition for collapse/expand; disabled mid-drag since
          // resizes mutate style.width imperatively per pointermove.
          !dragging &&
            "transition-[width] duration-200 ease-out motion-reduce:transition-none",
          // On phones the sidebar floats over the chat as a drawer instead of
          // squishing the layout. Absolute positioning bypasses ChatPage's
          // padding, so the drawer needs its own top safe-area inset.
          "max-md:absolute max-md:top-[env(safe-area-inset-top)] max-md:bottom-0 max-md:left-0 max-md:z-40 max-md:shadow-2xl",
        )}
        repos={repos}
        sections={sections}
        activeThreadId={
          active ? sessionKey(active.engine, active.sessionId, active.workspacePath) : undefined
        }
        onThreadSelect={onThreadSelect}
        onThreadAction={onThreadAction}
        onCopyThreadId={onCopyThreadId}
        onAddWorkspace={onAddWorkspace}
        onRemoveWorkspace={onRemoveWorkspace}
        onWorkspaceAlias={onWorkspaceAlias}
        onSetWorkspaceArchived={onSetWorkspaceArchived}
        onSetWorkspacePinned={onSetWorkspacePinned}
        onNewWorktree={onNewWorktree}
        onDeleteWorktree={onDeleteWorktree}
        archivedRepos={archivedRepos}
        recents={recents}
        onNewSessionInWorkspace={onNewSessionInWorkspace}
        onNewSession={onNewSession}
        onNextAttention={onNextAttention}
        onNewBrowser={onNewBrowser}
        onOpenPlugins={onOpenPlugins}
        onOpenMission={onOpenMission}
        onOpenBotTeam={onOpenBotTeam}
        onReorderWorkspaces={onReorderWorkspaces}
        onDropWorkspaceToSection={onDropWorkspaceToSection}
        onCreateGroup={onCreateGroup}
        onRemoveGroup={onRemoveGroup}
        onOpenSettings={handleOpenSettings}
        accountMenu={accountMenu}
        onClose={onClose}
        searchWorkspacePath={active?.workspacePath ?? null}
        openFiles={openFiles}
        onOpenFile={handleOpenFile}
      />
      {/* Sidebar resize strip: full height, straddling the border. */}
      {!collapsed && (
        <div
          ref={resizerRef}
          role="separator"
          aria-orientation="vertical"
          aria-label={t("chat.resizeSidebar")}
          title={t("chat.resizeSidebar")}
          onPointerDown={onResizeStart}
          className="group absolute inset-y-0 z-30 w-2 -translate-x-1/2 cursor-col-resize touch-none max-md:hidden"
          style={{ left: width }}
        >
          <span
            className={cx(
              "absolute inset-y-0 left-1/2 w-0.5 -translate-x-1/2 rounded-full bg-accent-300 opacity-0 transition-opacity group-hover:opacity-100",
              dragging === "sidebar" && "opacity-100",
            )}
          />
        </div>
      )}
      {/* Mobile drawer backdrop: tap outside the sidebar to close it. */}
      {!collapsed && (
        <div
          aria-hidden
          onClick={onClose}
          className="absolute inset-0 z-30 bg-black/40 md:hidden"
        />
      )}
    </>
  );
});
