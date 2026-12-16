import FolderSymlink from "lucide-react/dist/esm/icons/folder-symlink";
import FileDiff from "lucide-react/dist/esm/icons/file-diff";
import GitBranch from "lucide-react/dist/esm/icons/git-branch";
import Globe from "lucide-react/dist/esm/icons/globe";
import MessagesSquare from "lucide-react/dist/esm/icons/messages-square";
import i18n from "@/lib/i18n";
import { panelTabRegistry } from "@ccgui/plugin-sdk";
import { FilesPanel } from "@/features/files/FilesPanel";
import { ChangesPanel } from "@/features/git/ChangesPanel";
import { AgentBrowserPanel } from "@/features/browser/AgentBrowserPanel";
import { AGENT_BROWSER_PANEL_TAB } from "@/features/browser/agent-browser";
import { isWeb } from "@/lib/platform";
import { SideChatPanel } from "@/features/side-chat/SideChatPanel";
import { SIDE_CHAT_FOCUS_EVENT, SIDE_CHAT_PANEL_TAB } from "@/features/side-chat/side-chat";
import { registerShortcutHandler } from "@/features/shortcuts/runtime";
import { TurnChangesPanel } from "./turn-changes/TurnChangesPanel";
import { TURN_CHANGES_PANEL_TAB } from "./turn-changes/store";
import { requestPanelTab } from "./use-layout-panels";

/**
 * Builtin right-panel tabs, registered through the same extension-point
 * registry plugins use (plan §4.2 #4 — files/changes are the dogfood
 * surface). Module-scope side effect, imported once by ChatPage; the
 * registry's upsert semantics make HMR re-runs harmless.
 */

/** ChangesPanel keeps its per-workspace remount (key) and full-width class
 *  exactly as it was inlined in ChatSidePanel. */
export const ChangesTab = ({ workspacePath, visible = true }: { workspacePath: string; visible?: boolean }) => (
  <ChangesPanel key={workspacePath} workspacePath={workspacePath} visible={visible} className="w-full" />
);

panelTabRegistry.register({
  id: "files",
  label: () => i18n.t("files.tab"),
  icon: FolderSymlink,
  order: 0,
  component: FilesPanel,
});
panelTabRegistry.register({
  id: "changes",
  label: () => i18n.t("git.changes"),
  icon: GitBranch,
  order: 1,
  component: ChangesTab,
});

/** 每一轮改了哪些文件（对话里「已编辑 N 个文件」卡片的「查看变更」打开这里）。
 *  Order 1.5: right after the workspace's git changes it complements. */
panelTabRegistry.register({
  id: TURN_CHANGES_PANEL_TAB,
  label: () => i18n.t("turnChanges.tab"),
  icon: FileDiff,
  order: 1.5,
  component: TurnChangesPanel,
});

/** 让 Agent 使用浏览器: the active conversation's agent browser. Desktop only
 *  (the native webview cannot exist in web access). `visible` gates the
 *  native webview: it must hide whenever this tab is not in view. */
export const AgentBrowserTab = ({ visible = true }: { workspacePath: string; visible?: boolean }) => (
  <AgentBrowserPanel visible={visible} />
);

if (!isWeb) {
  panelTabRegistry.register({
    id: AGENT_BROWSER_PANEL_TAB,
    label: () => i18n.t("browser.agentTab"),
    icon: Globe,
    order: 2,
    component: AgentBrowserTab,
  });
}

/** 旁问: questions about the active conversation that never touch it.
 *  Desktop only (background turns are not routed over web access). */
export const SideChatTab = () => <SideChatPanel />;

if (!isWeb) {
  panelTabRegistry.register({
    id: SIDE_CHAT_PANEL_TAB,
    label: () => i18n.t("sideChat.tab"),
    icon: MessagesSquare,
    order: 3,
    component: SideChatTab,
  });
  // Module scope, like the registration: one handler for the app's lifetime.
  registerShortcutHandler("sideChat", () => {
    requestPanelTab(SIDE_CHAT_PANEL_TAB);
    // The tab mounts on the next frame; focus its input once it is there.
    window.setTimeout(() => window.dispatchEvent(new Event(SIDE_CHAT_FOCUS_EVENT)), 50);
  });
}
