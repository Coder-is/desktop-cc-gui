import { WorkspaceEngineDialog } from "@/features/chat/WorkspaceEngineDialog";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import Archive from "lucide-react/dist/esm/icons/archive";
import ArchiveRestore from "lucide-react/dist/esm/icons/archive-restore";
import FolderInput from "lucide-react/dist/esm/icons/folder-input";
import FolderOpen from "lucide-react/dist/esm/icons/folder-open";
import FolderPlus from "lucide-react/dist/esm/icons/folder-plus";
import GitBranchPlus from "lucide-react/dist/esm/icons/git-branch-plus";
import BrushCleaning from "lucide-react/dist/esm/icons/brush-cleaning";
import Link2 from "lucide-react/dist/esm/icons/link-2";
import Cpu from "lucide-react/dist/esm/icons/cpu";
import Pencil from "lucide-react/dist/esm/icons/pencil";
import Pin from "lucide-react/dist/esm/icons/pin";
import PinOff from "lucide-react/dist/esm/icons/pin-off";
import Trash2 from "lucide-react/dist/esm/icons/trash-2";
import Puzzle from "lucide-react/dist/esm/icons/puzzle";
import X from "lucide-react/dist/esm/icons/x";
import { ContextMenu, type ContextMenuEntry } from "@/components/context-menu";
import { sortedWorkspaceGroups, useChatStore } from "@/features/chat/store";
import { useWorktreeStore } from "@/features/worktree/store";
import { ipc, worktreeMetaOf, type Workspace, type WorkspaceGroup } from "@/lib/ipc";
import { copyText } from "@/lib/clipboard";
import { errorText } from "@/lib/errors";
import { isWeb } from "@/lib/platform";
import {
  compareByOrder,
  pluginIdFromRegistryKey,
  useRegistry,
  workspaceMenuRegistry,
  type WorkspaceMenuItemDef,
  type WorkspaceMenuLabelValue,
  type WorkspaceMenuStatusTone,
} from "@ccgui/plugin-sdk";
import { PluginBoundary } from "@/features/plugins/boundary/PluginBoundary";

export interface WorkspaceMenuState {
  x: number;
  y: number;
  workspaceId: string;
  /** Row lives in the 已归档 section: the archive entry flips to 取消归档. */
  archived: boolean;
}

export interface BlankMenuState {
  x: number;
  y: number;
}

/** A workspace group header's menu (right-click or its「⋯」button). */
export interface GroupMenuState {
  x: number;
  y: number;
  groupId: string;
}

/** Platform-appropriate label for the worktree's "reveal in file manager" row. */
function revealLabel(t: TFunction): string {
  const platform = navigator.platform;
  if (platform.includes("Mac")) return t("files.revealInFinder");
  if (platform.includes("Win")) return t("files.revealInExplorer");
  return t("files.revealInFileManager");
}

interface WorkspaceMenuEntriesOptions {
  menu: WorkspaceMenuState;
  workspace: Workspace | undefined;
  isWorktree: boolean;
  /** git-level lock reason; `undefined` = deletable, `""` = locked, no reason. */
  lockReason: string | undefined;
  /** Sidebar groups in display order (the 移到分组 submenu choices). */
  groups: WorkspaceGroup[];
  t: TFunction;
  onSetAlias?: (workspaceId: string) => void;
  onSetArchived?: (workspaceId: string, archived: boolean) => void;
  onSetPinned?: (workspaceId: string, pinned: boolean) => void;
  onNewWorktree?: (workspaceId: string) => void;
  onDeleteWorktree?: (workspaceId: string) => void;
  onRemove?: (workspaceId: string) => void;
  onMoveToGroup?: (workspaceId: string, groupId: string | null) => void;
  onCreateGroupFor?: (workspaceId: string) => void;
  onChooseEngine: () => void;
}

/** Built-in entries in three blocks, Codex-style: the quick row actions
 *  (置顶 P / 设置别名 E / 移到分组 › / 在文件管理器中显示 O / 复制路径),
 *  then worktree, engine and archive (A) tools, then the destructive entry
 *  (删除 Worktree… on a worktree row, 移除工作区 on a top-level row), which
 *  the menu keeps last — below any plugin entries. */
function buildWorkspaceMenuEntries({
  menu,
  workspace,
  isWorktree,
  lockReason,
  groups,
  t,
  onSetAlias,
  onSetArchived,
  onSetPinned,
  onNewWorktree,
  onDeleteWorktree,
  onRemove,
  onMoveToGroup,
  onCreateGroupFor,
  onChooseEngine,
}: WorkspaceMenuEntriesOptions): {
  head: ContextMenuEntry[];
  tools: ContextMenuEntry[];
  danger: ContextMenuEntry[];
} {
  const head: ContextMenuEntry[] = [];
  const tools: ContextMenuEntry[] = [];
  const danger: ContextMenuEntry[] = [];
  const topLevel = workspace != null && !isWorktree;

  if (onSetPinned && workspace && topLevel && !menu.archived) {
    head.push({
      id: "toggle-pin",
      label: t(workspace.pinned ? "chat.unpinWorkspace" : "chat.pinWorkspace"),
      icon: workspace.pinned ? <PinOff className="size-4" aria-hidden /> : <Pin className="size-4" aria-hidden />,
      shortcut: "P",
      onSelect: () => onSetPinned(menu.workspaceId, !workspace.pinned),
    });
  }
  if (onSetAlias) {
    head.push({
      id: "set-alias",
      label: t("chat.setWorkspaceAlias"),
      icon: <Pencil className="size-4" aria-hidden />,
      shortcut: "E",
      onSelect: () => onSetAlias(menu.workspaceId),
    });
  }
  if (onMoveToGroup && workspace && topLevel && !menu.archived) {
    // A group id that no longer exists reads as ungrouped, same as the tree.
    const current =
      workspace.groupId && groups.some((group) => group.id === workspace.groupId)
        ? workspace.groupId
        : null;
    const move = (groupId: string | null) => {
      if (groupId !== current) onMoveToGroup(menu.workspaceId, groupId);
    };
    const choices: (ContextMenuEntry | "separator")[] = [
      {
        id: "group:none",
        label: t("settings.ungrouped"),
        icon: null,
        checked: current === null,
        onSelect: () => move(null),
      },
      ...groups.map((group): ContextMenuEntry => ({
        id: `group:${group.id}`,
        label: group.name,
        icon: null,
        checked: current === group.id,
        onSelect: () => move(group.id),
      })),
    ];
    if (onCreateGroupFor) {
      choices.push("separator", {
        id: "group:new",
        label: t("chat.newGroupAndMove"),
        icon: null,
        onSelect: () => onCreateGroupFor(menu.workspaceId),
      });
    }
    head.push({
      id: "move-to-group",
      label: t("chat.moveToGroup"),
      icon: <FolderInput className="size-4" aria-hidden />,
      submenu: choices,
    });
  }
  // Web access would open the file manager on the host machine, not for the
  // remote user — desktop only, like the session row's reveal entry.
  if (workspace && !isWeb) {
    head.push({
      id: "reveal-workspace",
      label: revealLabel(t),
      icon: <FolderOpen className="size-4" aria-hidden />,
      shortcut: "O",
      onSelect: () =>
        void ipc.revealInFileManager(workspace.path).catch((error: unknown) => {
          useChatStore.setState({
            actionError: t("chat.workspaceRevealFailed", { error: errorText(error) }),
          });
        }),
    });
  }
  if (workspace) {
    head.push({
      id: "copy-path",
      label: t("files.copyPath"),
      icon: <Link2 className="size-4" aria-hidden />,
      onSelect: () => void copyText(workspace.path),
    });
  }

  if (onNewWorktree && workspace) {
    tools.push({
      id: "new-worktree",
      label: t("worktree.newWorktree"),
      icon: <GitBranchPlus className="size-4" aria-hidden />,
      onSelect: () => onNewWorktree(menu.workspaceId),
    });
    if (!isWorktree) {
      tools.push({
        id: "cleanup-worktrees",
        label: t("worktree.cleanupMenu"),
        icon: <BrushCleaning className="size-4" aria-hidden />,
        onSelect: () => useWorktreeStore.getState().openCleanup(menu.workspaceId),
      });
    }
  }
  if (workspace && !menu.archived) {
    tools.push({
      id: "workspace-default-engine",
      label: t("chat.workspaceDefaultEngine"),
      icon: <Cpu className="size-4" aria-hidden />,
      onSelect: onChooseEngine,
      keepOpen: true,
    });
  }
  if (onSetArchived && !isWorktree) {
    tools.push({
      id: "toggle-archive",
      label: menu.archived ? t("chat.unarchiveWorkspace") : t("chat.archiveWorkspace"),
      icon: menu.archived ? (
        <ArchiveRestore className="size-4" aria-hidden />
      ) : (
        <Archive className="size-4" aria-hidden />
      ),
      shortcut: "A",
      onSelect: () => onSetArchived(menu.workspaceId, !menu.archived),
    });
  }

  if (isWorktree && workspace && onDeleteWorktree) {
    danger.push({
      id: "delete-worktree",
      label: t("worktree.deleteWorktree"),
      icon: <Trash2 className="size-4" aria-hidden />,
      danger: true,
      disabled: lockReason !== undefined,
      title:
        lockReason !== undefined
          ? lockReason || t("worktree.lockedDeleteDisabled")
          : undefined,
      onSelect: () => onDeleteWorktree(menu.workspaceId),
    });
  } else if (topLevel && onRemove) {
    danger.push({
      id: "remove-workspace",
      label: t("chat.removeWorkspace"),
      icon: <X className="size-4" aria-hidden />,
      danger: true,
      onSelect: () => onRemove(menu.workspaceId),
    });
  }
  return { head, tools, danger };
}

/** Joins non-empty entry blocks with one separator between neighbours. */
function joinMenuBlocks(blocks: ContextMenuEntry[][]): (ContextMenuEntry | "separator")[] {
  const entries: (ContextMenuEntry | "separator")[] = [];
  for (const block of blocks) {
    if (block.length === 0) continue;
    if (entries.length > 0) entries.push("separator");
    entries.push(...block);
  }
  return entries;
}

/** Status parenthetical tones (SDK `WorkspaceMenuLabel.status`): semantic
 *  tokens only — a plugin picks a tone, never a color. */
const workspaceMenuStatusClassNames: Record<WorkspaceMenuStatusTone, string> = {
  success: "text-notification-success-foreground",
  muted: "text-text-tertiary",
};

function renderWorkspaceMenuLabel(label: WorkspaceMenuLabelValue): ContextMenuEntry["label"] {
  if (typeof label === "string") return label;
  if (!label.status) return label.text;
  return (
    <>
      {label.text}{" "}
      <span
        className={workspaceMenuStatusClassNames[label.status.tone]}
        data-workspace-menu-status
      >
        ({label.status.text})
      </span>
    </>
  );
}

/** Registered extension entries (`ctx.ui.registerWorkspaceMenuItem`), resolved
 *  against the row the user right-clicked — never the active workspace.
 *  Extension callbacks are foreign code: a throwing `label`/`visible` drops
 *  that one entry instead of taking the sidebar down, and a failing `onSelect`
 *  (sync throw or rejected promise) is reported and swallowed. */
function buildExtensionEntries(
  defs: readonly WorkspaceMenuItemDef[],
  target: { workspaceId: string; archived: boolean },
): ContextMenuEntry[] {
  const entries: ContextMenuEntry[] = [];
  // compareByOrder: undefined order sorts last, ties break by id.
  for (const def of [...defs].sort(compareByOrder)) {
    const Icon = def.icon ?? Puzzle;
    try {
      if (def.visible?.(target) === false) continue;
      entries.push({
        id: def.id,
        label: renderWorkspaceMenuLabel(def.label(target)),
        icon: def.icon ? (
          <PluginBoundary
            pluginId={pluginIdFromRegistryKey(def.id)}
            fallback={<Puzzle className="size-4" aria-hidden />}
          >
            <Icon className="size-4" aria-hidden />
          </PluginBoundary>
        ) : (
          <Icon className="size-4" aria-hidden />
        ),
        onSelect: () => {
          try {
            void Promise.resolve(def.onSelect(target)).catch((error: unknown) =>
              console.error(`[plugins] workspace menu ${def.id} onSelect failed`, error),
            );
          } catch (error) {
            console.error(`[plugins] workspace menu ${def.id} onSelect failed`, error);
          }
        },
      });
    } catch (error) {
      console.error(`[plugins] workspace menu ${def.id} failed to resolve`, error);
    }
  }
  return entries;
}

/**
 * Right-click menu for sidebar workspace rows. Chrome (portal anchoring,
 * viewport clamping, Escape/outside dismissal) comes from the shared
 * ContextMenu; this component only owns the workspace action entries.
 */
export function WorkspaceContextMenu({
  menu,
  onClose,
  onSetAlias,
  onSetArchived,
  onSetPinned,
  onNewWorktree,
  onDeleteWorktree,
  onRemove,
  onMoveToGroup,
  onCreateGroupFor,
}: {
  menu: WorkspaceMenuState;
  onClose: () => void;
  onSetAlias?: (workspaceId: string) => void;
  onSetArchived?: (workspaceId: string, archived: boolean) => void;
  onSetPinned?: (workspaceId: string, pinned: boolean) => void;
  onNewWorktree?: (workspaceId: string) => void;
  onDeleteWorktree?: (workspaceId: string) => void;
  /** 「移除工作区」(top-level rows): opens the remove confirmation. */
  onRemove?: (workspaceId: string) => void;
  /** 「移到分组 ›」choice: group id, or null for 未分组. */
  onMoveToGroup?: (workspaceId: string, groupId: string | null) => void;
  /** 「移到分组 › 新建分组…」: name a new group, then move the row into it. */
  onCreateGroupFor?: (workspaceId: string) => void;
}) {
  const { t } = useTranslation();
  // Worktree 子行与普通行共用此菜单：worktree 行多出「删除 Worktree…」，
  // 隐藏置顶 / 移到分组 / 归档 / 移除（子行不支持归档/分组/拖拽）。
  const workspace = useChatStore((s) => s.workspaces.find((w) => w.id === menu.workspaceId));
  const workspaceGroups = useChatStore((s) => s.workspaceGroups);
  const groups = useMemo(() => sortedWorkspaceGroups(workspaceGroups), [workspaceGroups]);
  const isWorktree = workspace != null && (worktreeMetaOf(workspace) != null || workspace.parentId != null);
  // git 层面 locked 的 worktree 禁删（原因进 title，不谎报可点）。
  const lockReason = useWorktreeStore((s) =>
    workspace ? s.lockedPaths[workspace.path] : undefined,
  );
  // Read in render so a language flip or an owner's state change re-labels an
  // open menu.
  const extensionDefs = useRegistry(workspaceMenuRegistry);
  const target = { workspaceId: menu.workspaceId, archived: menu.archived };
  const [choosingEngine, setChoosingEngine] = useState(false);

  const { head, tools, danger } = buildWorkspaceMenuEntries({
    menu,
    workspace,
    isWorktree,
    lockReason,
    groups,
    t,
    onSetAlias,
    onSetArchived,
    onSetPinned,
    onNewWorktree,
    onDeleteWorktree,
    onRemove,
    onMoveToGroup,
    onCreateGroupFor,
    onChooseEngine: () => setChoosingEngine(true),
  });
  const extensions = buildExtensionEntries(extensionDefs, target);
  // Plugin entries follow the host's actions; the destructive entry stays
  // last so it is never the row a quick downward flick lands on mid-list.
  const entries = joinMenuBlocks([head, tools, extensions, danger]);
  // An extension-only menu whose last owner unloads while it is open has
  // nothing left to show: close instead of leaving an empty popover.
  useEffect(() => {
    if (entries.length === 0) onClose();
  }, [entries.length, onClose]);
  if (entries.length === 0) return null;

  if (choosingEngine && workspace) {
    return <WorkspaceEngineDialog workspace={workspace} onClose={onClose} />;
  }
  return (
    <ContextMenu
      x={menu.x}
      y={menu.y}
      ariaLabel={menu.workspaceId}
      entries={entries}
      onClose={onClose}
    />
  );
}

/**
 * Right-click menu for the workspace section's blank area: create a group
 * without a trip to Settings → 工作区. Selecting the entry opens the
 * sidebar's inline name composer (owned by the sidebar component).
 */
export function WorkspaceBlankContextMenu({
  menu,
  onClose,
  onCreateGroup,
}: {
  menu: BlankMenuState;
  onClose: () => void;
  onCreateGroup?: () => void;
}) {
  const { t } = useTranslation();

  const entries: ContextMenuEntry[] = [];
  if (onCreateGroup) {
    entries.push({
      id: "create-group",
      label: t("chat.newGroup"),
      icon: <FolderPlus className="size-4" aria-hidden />,
      onSelect: onCreateGroup,
    });
  }

  return (
    <ContextMenu
      x={menu.x}
      y={menu.y}
      ariaLabel={t("chat.workspaces")}
      entries={entries}
      onClose={onClose}
    />
  );
}

/** Group header menu:「移除分组」. Removing a group only ungroups its
 *  workspaces — no workspace record and no file on disk goes with it. */
export function WorkspaceGroupContextMenu({
  menu,
  onClose,
  onRemoveGroup,
}: {
  menu: GroupMenuState;
  onClose: () => void;
  onRemoveGroup: (groupId: string) => void;
}) {
  const { t } = useTranslation();
  const entries: ContextMenuEntry[] = [
    {
      id: "remove-group",
      label: t("chat.removeGroup"),
      icon: <X className="size-4" aria-hidden />,
      danger: true,
      onSelect: () => onRemoveGroup(menu.groupId),
    },
  ];
  return (
    <ContextMenu
      x={menu.x}
      y={menu.y}
      ariaLabel={t("chat.groupActions")}
      entries={entries}
      onClose={onClose}
    />
  );
}
