import FolderSymlink from "lucide-react/dist/esm/icons/folder-symlink";
import GitBranch from "lucide-react/dist/esm/icons/git-branch";
import Globe from "lucide-react/dist/esm/icons/globe";
import i18n from "@/lib/i18n";
import { panelTabRegistry } from "@ccgui/plugin-sdk";
import { FilesPanel } from "@/features/files/FilesPanel";
import { ChangesPanel } from "@/features/git/ChangesPanel";
import { AgentBrowserPanel } from "@/features/browser/AgentBrowserPanel";
import { AGENT_BROWSER_PANEL_TAB } from "@/features/browser/agent-browser";
import { isWeb } from "@/lib/platform";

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
