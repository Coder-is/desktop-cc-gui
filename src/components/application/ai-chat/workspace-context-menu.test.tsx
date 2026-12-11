import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { workspaceMenuRegistry, type Disposer } from "@ccgui/plugin-sdk";
import i18n from "@/lib/i18n";
import { ipc, type Workspace } from "@/lib/ipc";
import { useChatStore } from "@/features/chat/store";
import { WorkspaceContextMenu } from "./workspace-context-menu";

// jsdom has no Tauri host, so the real isWeb is true; the desktop-only
// entries (在文件管理器中显示) flip it per test.
const platform = vi.hoisted(() => ({ isWeb: true }));
vi.mock("@/lib/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platform")>()),
  get isWeb() {
    return platform.isWeb;
  },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** Registered workspace-menu entries are foreign code rendered inside the
 *  host's sidebar menu. These cover the isolation contract: a crashing entry
 *  must not take the builtin actions down with it, the status parenthetical
 *  must stay token-driven, and an extension-only menu must not outlive its
 *  last owner. */
describe("workspace menu plugin isolation", () => {
  let container: HTMLDivElement;
  let root: Root;
  let disposers: Disposer[];
  const menu = { x: 10, y: 10, workspaceId: "menu-workspace", archived: false };

  beforeEach(() => {
    useChatStore.setState({ workspaces: [], workspaceDefaultEngines: {}, engines: [] });
    disposers = [];
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    for (const dispose of disposers) dispose();
    vi.restoreAllMocks();
  });

  /** The entry's label text; the row may also hold a single-key hint
   *  (P / E / O / A), a check mark or a submenu chevron. */
  function labelOf(button: HTMLElement | undefined): string | null | undefined {
    return button?.querySelector("[data-menu-label]")?.textContent;
  }

  function menuItems(): HTMLButtonElement[] {
    return [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
  }

  it("右键工作区切换置顶，归档行不提供置顶", () => {
    useChatStore.setState({ workspaces: [{ id: menu.workspaceId, path: "/ws", name: "ws", lastOpenedAt: null, sortOrder: 0, groupId: null, pinned: false }] });
    const onSetPinned = vi.fn();
    act(() => root.render(<WorkspaceContextMenu menu={menu} onClose={() => {}} onSetPinned={onSetPinned} />));
    const pin = menuItems().find((button) => labelOf(button) === i18n.t("chat.pinWorkspace"));
    expect(pin).toBeDefined();
    act(() => pin!.click());
    expect(onSetPinned).toHaveBeenCalledWith(menu.workspaceId, true);

    act(() => useChatStore.setState({ workspaces: useChatStore.getState().workspaces.map((w) => ({ ...w, pinned: true })) }));
    expect(menuItems().some((button) => labelOf(button) === i18n.t("chat.unpinWorkspace"))).toBe(true);

    act(() => root.render(<WorkspaceContextMenu menu={{ ...menu, archived: true }} onClose={() => {}} onSetPinned={onSetPinned} />));
    expect(menuItems().some((button) => labelOf(button) === i18n.t("chat.unpinWorkspace"))).toBe(false);

    act(() => useChatStore.setState({ workspaces: [{ ...useChatStore.getState().workspaces[0]!, parentId: "parent", kind: "worktree" }] }));
    act(() => root.render(<WorkspaceContextMenu menu={menu} onClose={() => {}} onSetPinned={onSetPinned} />));
    expect(menuItems().some((button) => labelOf(button) === i18n.t("chat.unpinWorkspace"))).toBe(false);
  });

  it("copies the right-clicked workspace's full path", async () => {
    useChatStore.setState({ workspaces: [{ id: menu.workspaceId, path: "/Users/me/ws", name: "ws", lastOpenedAt: null, sortOrder: 0, groupId: null }] });
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const onClose = vi.fn();
    act(() => root.render(<WorkspaceContextMenu menu={menu} onClose={onClose} />));
    const item = menuItems().find((button) => labelOf(button) === i18n.t("files.copyPath"));
    expect(item).toBeDefined();
    await act(async () => item!.click());
    expect(writeText).toHaveBeenCalledWith("/Users/me/ws");
    expect(onClose).toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("opens the default engine picker for the right-clicked workspace", () => {
    useChatStore.setState({
      workspaces: [{ id: menu.workspaceId, path: "/ws", name: "ws", lastOpenedAt: null, sortOrder: 0, groupId: null }],
      workspaceDefaultEngines: { [menu.workspaceId]: "codex" },
      engines: [{ id: "codex", enabled: true, available: true, supportsImages: true, permissions: [] }],
    });
    act(() => root.render(<WorkspaceContextMenu menu={menu} onClose={() => {}} onSetArchived={() => {}} />));
    const item = menuItems().find((button) => labelOf(button) === i18n.t("chat.workspaceDefaultEngine"));
    expect(item).toBeDefined();
    expect(labelOf(menuItems()[0])).toBe(i18n.t("files.copyPath"));
    expect(menuItems()[1]).toBe(item);
    expect(labelOf(menuItems()[2])).toBe(i18n.t("chat.archiveWorkspace"));
    act(() => item!.click());
    expect(document.querySelector('[role="dialog"] button[aria-haspopup="listbox"]')?.textContent).toContain(i18n.t("settings.engines.codex"));
  });

  it("keeps the workspace alias action usable when a plugin icon crashes", () => {
    const BrokenIcon = () => {
      throw new Error("plugin icon failed");
    };
    vi.spyOn(console, "error").mockImplementation(() => {});
    disposers.push(
      workspaceMenuRegistry.register({
        id: "plugin:workspace-icon-test:broken",
        label: () => "Plugin action",
        icon: BrokenIcon,
        onSelect: () => {},
      }),
    );
    let renamed = false;
    act(() =>
      root.render(
        <WorkspaceContextMenu
          menu={menu}
          onClose={() => {}}
          onSetAlias={() => {
            renamed = true;
          }}
        />,
      ),
    );

    const alias = menuItems().find(
      (button) => labelOf(button) === i18n.t("chat.setWorkspaceAlias"),
    );
    expect(alias).toBeDefined();
    act(() => alias!.click());
    expect(renamed).toBe(true);
    // The crashing icon falls back to the generic glyph instead of unmounting
    // the row, so the plugin entry is still selectable.
    expect(menuItems().some((button) => labelOf(button) === "Plugin action")).toBe(true);
  });

  it("drops only the entry whose label throws", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    disposers.push(
      workspaceMenuRegistry.register({
        id: "plugin:workspace-label-test:broken",
        label: () => {
          throw new Error("label failed");
        },
        onSelect: () => {},
      }),
      workspaceMenuRegistry.register({
        id: "plugin:workspace-label-test:healthy",
        label: () => "Healthy action",
        onSelect: () => {},
      }),
    );
    act(() => root.render(<WorkspaceContextMenu menu={menu} onClose={() => {}} />));

    expect(menuItems().map(labelOf)).toEqual(["Healthy action"]);
  });

  it("renders the workspace status in a colored parenthetical", () => {
    disposers.push(
      workspaceMenuRegistry.register({
        id: "plugin:workspace-status-test:action",
        label: () => ({ text: "CCB", status: { text: "已启用", tone: "success" } }),
        onSelect: () => {},
      }),
    );
    act(() => root.render(<WorkspaceContextMenu menu={menu} onClose={() => {}} />));

    const item = menuItems().find((button) => labelOf(button) === "CCB (已启用)");
    expect(item).toBeDefined();
    const status = item!.querySelector("[data-workspace-menu-status]");
    expect(status?.textContent).toBe("(已启用)");
    expect(status?.className).toContain("text-notification-success-foreground");
  });

  it("passes the right-clicked workspace to onSelect, not the active one", () => {
    const targets: unknown[] = [];
    disposers.push(
      workspaceMenuRegistry.register({
        id: "plugin:workspace-target-test:action",
        label: () => "Plugin action",
        onSelect: (target) => targets.push(target),
      }),
    );
    act(() =>
      root.render(
        <WorkspaceContextMenu
          menu={{ x: 4, y: 4, workspaceId: "right-clicked", archived: true }}
          onClose={() => {}}
        />,
      ),
    );

    act(() => menuItems()[0]!.click());
    expect(targets).toEqual([{ workspaceId: "right-clicked", archived: true }]);
  });

  it("removes an open plugin-only menu when its last owner unloads", () => {
    const dispose = workspaceMenuRegistry.register({
      id: "plugin:workspace-unload-test:action",
      label: () => "Plugin action",
      onSelect: () => {},
    });
    disposers.push(dispose);
    let closed = false;
    act(() =>
      root.render(
        <WorkspaceContextMenu
          menu={menu}
          onClose={() => {
            closed = true;
          }}
        />,
      ),
    );
    expect(document.querySelector('[role="menu"]')).not.toBeNull();

    act(() => dispose());

    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(closed).toBe(true);
  });
});

/** The row menu laid out after Codex's project menu: quick actions with key
 *  hints first, worktree / engine / archive tools next, plugin entries, and
 *  the destructive entry last. */
describe("workspace menu layout", () => {
  let container: HTMLDivElement;
  let root: Root;
  const menu = { x: 10, y: 10, workspaceId: "ws-a", archived: false };
  const base: Workspace = { id: "ws-a", path: "/ws/a", name: "a", lastOpenedAt: null, sortOrder: 0, groupId: null, pinned: false };
  const revealKey = () =>
    navigator.platform.includes("Mac")
      ? "files.revealInFinder"
      : navigator.platform.includes("Win")
        ? "files.revealInExplorer"
        : "files.revealInFileManager";

  beforeEach(() => {
    platform.isWeb = true;
    useChatStore.setState({
      workspaces: [base],
      workspaceGroups: [
        { id: "g-late", name: "后排", sortOrder: 1 },
        { id: "g-early", name: "前排", sortOrder: 0 },
      ],
      workspaceDefaultEngines: {},
      engines: [],
      actionError: null,
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    platform.isWeb = true;
    vi.restoreAllMocks();
  });

  /** Top-level menu content in order: labels, "—" for separators. */
  function layout(): string[] {
    const top = document.querySelector<HTMLElement>("[role='menu']")!;
    return [...top.children]
      .filter((el) => el.tagName === "HR" || el.getAttribute("role")?.startsWith("menuitem"))
      .map((el) => (el.tagName === "HR" ? "—" : el.querySelector("[data-menu-label]")?.textContent ?? ""));
  }

  function item(label: string): HTMLButtonElement {
    const match = [...document.querySelectorAll<HTMLButtonElement>("[role^='menuitem']")].find(
      (el) => el.querySelector("[data-menu-label]")?.textContent === label,
    );
    if (!match) throw new Error(`no menu item ${label}`);
    return match;
  }

  function renderMenu(props: Partial<Parameters<typeof WorkspaceContextMenu>[0]> = {}) {
    act(() =>
      root.render(
        <WorkspaceContextMenu
          menu={menu}
          onClose={() => {}}
          onSetPinned={() => {}}
          onSetAlias={() => {}}
          onMoveToGroup={() => {}}
          onCreateGroupFor={() => {}}
          onNewWorktree={() => {}}
          onSetArchived={() => {}}
          onRemove={() => {}}
          {...props}
        />,
      ),
    );
  }

  it("orders quick actions, tools and the destructive entry like Codex's project menu", () => {
    platform.isWeb = false;
    renderMenu();
    expect(layout()).toEqual([
      i18n.t("chat.pinWorkspace"),
      i18n.t("chat.setWorkspaceAlias"),
      i18n.t("chat.moveToGroup"),
      i18n.t(revealKey()),
      i18n.t("files.copyPath"),
      "—",
      i18n.t("worktree.newWorktree"),
      i18n.t("worktree.cleanupMenu"),
      i18n.t("chat.workspaceDefaultEngine"),
      i18n.t("chat.archiveWorkspace"),
      "—",
      i18n.t("chat.removeWorkspace"),
    ]);
    const keys = Object.fromEntries(
      [...document.querySelectorAll("[role^='menuitem'] kbd")].map((kbd) => [
        kbd.closest("button")!.querySelector("[data-menu-label]")!.textContent,
        kbd.textContent,
      ]),
    );
    expect(keys).toEqual({
      [i18n.t("chat.pinWorkspace")]: "P",
      [i18n.t("chat.setWorkspaceAlias")]: "E",
      [i18n.t(revealKey())]: "O",
      [i18n.t("chat.archiveWorkspace")]: "A",
    });
    expect(item(i18n.t("chat.removeWorkspace")).className).toContain("text-text-error-primary");
  });

  it("keeps plugin entries above the destructive entry", () => {
    const dispose = workspaceMenuRegistry.register({
      id: "plugin:layout-test:action",
      label: () => "Plugin action",
      onSelect: () => {},
    });
    try {
      renderMenu();
      const order = layout();
      expect(order.at(-1)).toBe(i18n.t("chat.removeWorkspace"));
      expect(order.at(-2)).toBe("—");
      expect(order.at(-3)).toBe("Plugin action");
    } finally {
      act(() => dispose());
    }
  });

  it("the P key toggles pin and closes the menu", () => {
    const onSetPinned = vi.fn();
    const onClose = vi.fn();
    renderMenu({ onSetPinned, onClose });
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "p", bubbles: true, cancelable: true }));
    });
    expect(onSetPinned).toHaveBeenCalledWith("ws-a", true);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("移到分组 lists 未分组 and the groups in sidebar order, checks the current one, and moves", () => {
    useChatStore.setState({ workspaces: [{ ...base, groupId: "g-late" }] });
    const onMoveToGroup = vi.fn();
    renderMenu({ onMoveToGroup });
    act(() => item(i18n.t("chat.moveToGroup")).click());

    const submenu = document.querySelectorAll<HTMLElement>("[role='menu']")[1]!;
    const choices = [...submenu.querySelectorAll<HTMLButtonElement>("[role='menuitemradio']")];
    expect(choices.map((el) => el.querySelector("[data-menu-label]")?.textContent)).toEqual([
      i18n.t("settings.ungrouped"),
      "前排",
      "后排",
    ]);
    expect(choices.map((el) => el.getAttribute("aria-checked"))).toEqual(["false", "false", "true"]);

    // Picking the group it is already in changes nothing.
    act(() => item("后排").click());
    expect(onMoveToGroup).not.toHaveBeenCalled();

    // A pick closes the menu in the app; mount a fresh one for the next pick.
    act(() => root.render(<></>));
    renderMenu({ onMoveToGroup });
    act(() => item(i18n.t("chat.moveToGroup")).click());
    act(() => item(i18n.t("settings.ungrouped")).click());
    expect(onMoveToGroup).toHaveBeenCalledWith("ws-a", null);
  });

  it("移到分组 › 新建分组… hands the row to the group composer", () => {
    const onCreateGroupFor = vi.fn();
    renderMenu({ onCreateGroupFor });
    act(() => item(i18n.t("chat.moveToGroup")).click());
    act(() => item(i18n.t("chat.newGroupAndMove")).click());
    expect(onCreateGroupFor).toHaveBeenCalledWith("ws-a");
  });

  it("a stale group id reads as 未分组", () => {
    useChatStore.setState({ workspaces: [{ ...base, groupId: "deleted-group" }] });
    renderMenu();
    act(() => item(i18n.t("chat.moveToGroup")).click());
    expect(item(i18n.t("settings.ungrouped")).getAttribute("aria-checked")).toBe("true");
  });

  it("worktree rows end with 删除 Worktree… and offer no pin / group / archive / remove", () => {
    useChatStore.setState({ workspaces: [{ ...base, parentId: "parent", kind: "worktree" }] });
    renderMenu({ onDeleteWorktree: () => {} });
    const order = layout();
    expect(order.at(-1)).toBe(i18n.t("worktree.deleteWorktree"));
    for (const hidden of ["chat.pinWorkspace", "chat.moveToGroup", "chat.archiveWorkspace", "chat.removeWorkspace"]) {
      expect(order).not.toContain(i18n.t(hidden));
    }
  });

  it("archived rows offer 取消归档 and 移除 but no pin, group move or default engine", () => {
    act(() => root.render(
      <WorkspaceContextMenu
        menu={{ ...menu, archived: true }}
        onClose={() => {}}
        onSetPinned={() => {}}
        onMoveToGroup={() => {}}
        onSetArchived={() => {}}
        onRemove={() => {}}
      />,
    ));
    const order = layout();
    expect(order).toContain(i18n.t("chat.unarchiveWorkspace"));
    expect(order.at(-1)).toBe(i18n.t("chat.removeWorkspace"));
    for (const hidden of ["chat.pinWorkspace", "chat.moveToGroup", "chat.workspaceDefaultEngine"]) {
      expect(order).not.toContain(i18n.t(hidden));
    }
  });

  it("在文件管理器中显示 is desktop-only and reports a failure instead of swallowing it", async () => {
    renderMenu();
    expect(layout()).not.toContain(i18n.t(revealKey()));

    platform.isWeb = false;
    const reveal = vi.spyOn(ipc, "revealInFileManager").mockRejectedValue(new Error("boom"));
    renderMenu();
    await act(async () => item(i18n.t(revealKey())).click());
    expect(reveal).toHaveBeenCalledWith("/ws/a");
    expect(useChatStore.getState().actionError).toBe(i18n.t("chat.workspaceRevealFailed", { error: "boom" }));
  });
});
