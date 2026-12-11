import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Workspace } from "@/lib/ipc";
import { useChatStore } from "./store";
import { addWorkspacesWithName } from "./add-workspace";

// The store talks to the backend only through these IPC calls; the list
// reload returns whatever the test registered so new rows resolve to ids.
const backend = vi.hoisted(() => ({
  registered: [] as Workspace[],
  failPaths: new Set<string>(),
  failGroupAssign: false,
}));
vi.mock("@/lib/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ipc")>()),
  ipc: {
    getAppSettings: vi.fn(async () => ({})),
    updateAppSettings: vi.fn(async () => {}),
    addWorkspace: vi.fn(async (path: string) => {
      if (backend.failPaths.has(path)) throw new Error(`not a directory: ${path}`);
      if (!backend.registered.some((w) => w.path === path)) {
        const name = path.split("/").pop() ?? path;
        backend.registered.push({ id: `id-${name}`, path, name, lastOpenedAt: null, sortOrder: null, groupId: null } as unknown as Workspace);
      }
    }),
    listWorkspaces: vi.fn(async () => backend.registered.map((w) => ({ ...w }))),
    setWorkspaceGroup: vi.fn(async (id: string, groupId: string | null) => {
      if (backend.failGroupAssign) throw new Error("db locked");
      backend.registered = backend.registered.map((w) => (w.id === id ? { ...w, groupId } : w));
    }),
  },
}));

const nameFailed = (error: string) => `name failed: ${error}`;

beforeEach(() => {
  backend.registered = [];
  backend.failPaths = new Set();
  backend.failGroupAssign = false;
  useChatStore.setState({ workspaces: [], workspaceGroups: [], workspaceAliases: {}, actionError: null });
});

describe("addWorkspacesWithName", () => {
  it("without a name only registers the folders", async () => {
    const added = await addWorkspacesWithName(["/ws/a", "/ws/b", "/ws/a "], "  ", nameFailed);
    expect(added).toEqual(["/ws/a", "/ws/b"]);
    expect(useChatStore.getState().workspaceAliases).toEqual({});
    expect(useChatStore.getState().workspaceGroups).toEqual([]);
  });

  it("one folder + name → that workspace's sidebar alias", async () => {
    await addWorkspacesWithName(["/ws/pay-api"], " 支付后端 ", nameFailed);
    expect(useChatStore.getState().workspaceAliases).toEqual({ "id-pay-api": "支付后端" });
    expect(useChatStore.getState().workspaceGroups).toEqual([]);
  });

  it("several folders + name → one group with that name holding all of them", async () => {
    await addWorkspacesWithName(["/ws/web", "/ws/server"], "中转站项目", nameFailed);
    const { workspaceGroups, workspaces, workspaceAliases } = useChatStore.getState();
    expect(workspaceGroups.map((g) => g.name)).toEqual(["中转站项目"]);
    const groupId = workspaceGroups[0]!.id;
    expect(workspaces.map((w) => [w.path, w.groupId])).toEqual([
      ["/ws/web", groupId],
      ["/ws/server", groupId],
    ]);
    expect(workspaceAliases).toEqual({});
  });

  it("reuses an existing group of the same name instead of failing on a duplicate", async () => {
    useChatStore.setState({ workspaceGroups: [{ id: "g-old", name: "中转站项目", sortOrder: 0 }] });
    await addWorkspacesWithName(["/ws/web", "/ws/server"], "中转站项目", nameFailed);
    expect(useChatStore.getState().workspaceGroups).toHaveLength(1);
    expect(useChatStore.getState().workspaces.every((w) => w.groupId === "g-old")).toBe(true);
    expect(useChatStore.getState().actionError).toBeNull();
  });

  it("follows the folders picked, not the ones that registered: a partial failure still lands in the group", async () => {
    backend.failPaths.add("/ws/denied");
    const added = await addWorkspacesWithName(["/ws/denied", "/ws/ok"], "中转站项目", nameFailed);
    expect(added).toEqual(["/ws/ok"]);
    const { workspaceGroups, workspaces, workspaceAliases, actionError } = useChatStore.getState();
    expect(workspaces.find((w) => w.path === "/ws/ok")?.groupId).toBe(workspaceGroups[0]?.id);
    expect(workspaceAliases).toEqual({});
    expect(actionError).toBe("not a directory: /ws/denied");
  });

  it("names nothing when every folder failed", async () => {
    backend.failPaths.add("/ws/denied");
    const added = await addWorkspacesWithName(["/ws/denied"], "支付后端", nameFailed);
    expect(added).toEqual([]);
    expect(useChatStore.getState().workspaceAliases).toEqual({});
    expect(useChatStore.getState().actionError).toBe("not a directory: /ws/denied");
  });

  it("keeps the registered workspaces and reports a naming failure under earlier errors", async () => {
    backend.failPaths.add("/ws/denied");
    backend.failGroupAssign = true;
    const added = await addWorkspacesWithName(["/ws/denied", "/ws/web", "/ws/server"], "中转站项目", nameFailed);
    expect(added).toEqual(["/ws/web", "/ws/server"]);
    expect(useChatStore.getState().workspaces.map((w) => w.path)).toEqual(["/ws/web", "/ws/server"]);
    expect(useChatStore.getState().actionError).toBe("not a directory: /ws/denied\nname failed: db locked");
  });
});
