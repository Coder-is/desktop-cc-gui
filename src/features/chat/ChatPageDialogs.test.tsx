import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Workspace } from "@/lib/ipc";

vi.mock("@/lib/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ipc")>()),
  ipc: {
    getAppSettings: vi.fn(async () => ({})),
    updateAppSettings: vi.fn(async () => {}),
    setWorkspaceGroup: vi.fn(async () => {}),
    removeWorkspace: vi.fn(async () => {}),
    listWorkspaces: vi.fn(async () => []),
  },
}));
// The real dialog is a react-aria modal; what matters here is the message,
// the confirm label and the two answers.
vi.mock("@/components/dialogs", () => ({
  ConfirmDialog: ({
    message,
    confirmLabel,
    onConfirm,
    onCancel,
  }: {
    message: string;
    confirmLabel?: string;
    onConfirm: () => void;
    onCancel: () => void;
  }) => (
    <div role="dialog">
      <p>{message}</p>
      <button type="button" onClick={onCancel}>
        cancel
      </button>
      <button type="button" onClick={onConfirm}>
        {confirmLabel ?? "confirm"}
      </button>
    </div>
  ),
  ConfirmPopover: () => null,
  PromptDialog: () => null,
}));

import i18n from "@/lib/i18n";
import { ipc } from "@/lib/ipc";
import { ChatPageDialogs } from "./ChatPageDialogs";
import { useChatStore } from "./store";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const ws = (id: string, groupId: string | null): Workspace =>
  ({ id, path: `/ws/${id}`, name: id, sortOrder: 0, groupId, pinned: false }) as Workspace;

let container: HTMLDivElement;
let root: Root;
const onClose = vi.fn();

beforeEach(() => {
  useChatStore.setState({
    workspaces: [ws("a", "g1"), ws("b", "g1"), ws("c", null)],
    workspaceGroups: [{ id: "g1", name: "123", sortOrder: 0 }],
    archivedWorkspaces: [],
    actionError: null,
  });
  vi.mocked(ipc.setWorkspaceGroup).mockClear();
  vi.mocked(ipc.removeWorkspace).mockClear();
  onClose.mockClear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

const button = (label: string) =>
  [...container.querySelectorAll("button")].find((b) => b.textContent === label);

it("移除分组 only ungroups: the workspaces stay registered and nothing is removed", async () => {
  await act(async () => {
    root.render(<ChatPageDialogs dialog={{ kind: "removeGroup", groupId: "g1" }} onClose={onClose} />);
  });
  expect(container.textContent).toContain(i18n.t("chat.confirmRemoveGroup", { name: "123" }));

  await act(async () => button(i18n.t("chat.removeGroup"))!.click());
  expect(onClose).toHaveBeenCalled();
  const { workspaces, workspaceGroups } = useChatStore.getState();
  expect(workspaceGroups).toEqual([]);
  // Every workspace is still there, the former members now ungrouped.
  expect(workspaces.map((w) => [w.id, w.groupId])).toEqual([
    ["a", null],
    ["b", null],
    ["c", null],
  ]);
  expect(ipc.setWorkspaceGroup).toHaveBeenCalledWith("a", null);
  expect(ipc.setWorkspaceGroup).toHaveBeenCalledWith("b", null);
  expect(ipc.setWorkspaceGroup).toHaveBeenCalledTimes(2);
  expect(ipc.removeWorkspace).not.toHaveBeenCalled();
});

it("cancel keeps the group and its members as they were", async () => {
  await act(async () => {
    root.render(<ChatPageDialogs dialog={{ kind: "removeGroup", groupId: "g1" }} onClose={onClose} />);
  });
  await act(async () => button("cancel")!.click());
  expect(onClose).toHaveBeenCalled();
  expect(useChatStore.getState().workspaceGroups.map((g) => g.id)).toEqual(["g1"]);
  expect(useChatStore.getState().workspaces.filter((w) => w.groupId === "g1")).toHaveLength(2);
  expect(ipc.setWorkspaceGroup).not.toHaveBeenCalled();
});

it("shows nothing when the group is already gone", async () => {
  await act(async () => {
    root.render(<ChatPageDialogs dialog={{ kind: "removeGroup", groupId: "gone" }} onClose={onClose} />);
  });
  expect(container.querySelector("[role='dialog']")).toBeNull();
});
