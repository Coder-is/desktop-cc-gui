import { errorText } from "@/lib/errors";
import { useChatStore } from "./store";

/**
 * 「添加工作区」dialog submit: register the chosen folders (one list reload,
 * per-folder failures reported by `addWorkspaces`), then apply the optional
 * name the way Codex's "project name" reads in this app:
 *
 * - one folder  → that workspace's sidebar alias;
 * - several     → a sidebar group with that name holding all of them (an
 *                 existing group of the same name is reused, not duplicated).
 *
 * The choice follows how many folders the user picked, not how many
 * registered: two picked folders with one failure still go into the group the
 * user named. A failure while naming keeps the registered workspaces and adds
 * its message under any registration errors already in `actionError`.
 * Returns the registered paths.
 */
export async function addWorkspacesWithName(
  folders: string[],
  name: string,
  nameFailedMessage: (error: string) => string,
): Promise<string[]> {
  const unique = [...new Set(folders.map((path) => path.trim()).filter(Boolean))];
  const added = await useChatStore.getState().addWorkspaces(unique);
  const trimmed = name.trim();
  if (!trimmed || added.length === 0) return added;
  try {
    const state = useChatStore.getState();
    const ids = added.flatMap((path) => {
      const id = state.workspaces.find((workspace) => workspace.path === path)?.id;
      return id ? [id] : [];
    });
    if (unique.length === 1) {
      if (ids[0]) await state.setWorkspaceAlias(ids[0], trimmed);
    } else {
      const group =
        state.workspaceGroups.find((candidate) => candidate.name === trimmed) ??
        (await state.createWorkspaceGroup(trimmed));
      // Sequential: each assignment rolls back through a full workspace
      // reload on failure, and parallel reloads could land out of order.
      if (group) {
        for (const id of ids) await useChatStore.getState().assignWorkspaceGroup(id, group.id);
      }
    }
  } catch (error) {
    const previous = useChatStore.getState().actionError;
    useChatStore.setState({
      actionError: [previous, nameFailedMessage(errorText(error))].filter(Boolean).join("\n"),
    });
  }
  return added;
}
