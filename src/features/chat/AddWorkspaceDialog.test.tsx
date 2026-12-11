import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/lib/i18n";
import * as platform from "@/lib/platform";
import { addWorkspacesWithName } from "./add-workspace";
import { AddWorkspaceDialog } from "./AddWorkspaceDialog";

vi.mock("@/lib/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platform")>()),
  isWeb: false,
  pickDirectories: vi.fn(async () => []),
}));
vi.mock("./add-workspace", () => ({ addWorkspacesWithName: vi.fn(async () => []) }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.mocked(platform.pickDirectories).mockReset().mockResolvedValue([]);
  vi.mocked(addWorkspacesWithName).mockReset().mockResolvedValue([]);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function button(label: string): HTMLButtonElement {
  const match = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (el) => el.textContent?.trim() === label || el.getAttribute("aria-label") === label,
  );
  if (!match) throw new Error(`no button ${label}`);
  return match;
}

function listedFolders(): string[] {
  return [...document.querySelectorAll("li")].map((li) => li.querySelector("[title]")?.getAttribute("title") ?? "");
}

async function typeName(value: string) {
  const input = document.querySelector<HTMLInputElement>(
    `input[placeholder='${i18n.t("chat.addWorkspaceNamePlaceholder")}']`,
  )!;
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("AddWorkspaceDialog", () => {
  it("collects folders across picks (duplicates collapse), lets one be removed, then registers with the name", async () => {
    const onClose = vi.fn();
    await act(async () => root.render(<AddWorkspaceDialog onClose={onClose} />));
    const submit = button(i18n.t("chat.addWorkspaceSubmit"));
    expect(submit.disabled).toBe(true);
    expect(document.body.textContent).toContain(i18n.t("chat.addWorkspaceFoldersEmpty"));

    vi.mocked(platform.pickDirectories).mockResolvedValueOnce(["D:\\work\\web", "D:\\work\\server"]);
    await act(async () => button(i18n.t("chat.addWorkspacePickFolders")).click());
    vi.mocked(platform.pickDirectories).mockResolvedValueOnce(["D:\\work\\server", "/home/me/docs/"]);
    await act(async () => button(i18n.t("chat.addWorkspacePickFolders")).click());
    expect(listedFolders()).toEqual(["D:\\work\\web", "D:\\work\\server", "/home/me/docs/"]);
    // The row title is the last path segment, either separator.
    expect([...document.querySelectorAll("li")].map((li) => li.textContent)).toEqual([
      "webD:\\work\\web",
      "serverD:\\work\\server",
      "docs/home/me/docs/",
    ]);

    await act(async () => button(i18n.t("chat.addWorkspaceRemoveFolder", { name: "docs" })).click());
    expect(listedFolders()).toEqual(["D:\\work\\web", "D:\\work\\server"]);

    await typeName("中转站项目");
    expect(button(i18n.t("chat.addWorkspaceSubmit")).disabled).toBe(false);
    await act(async () => button(i18n.t("chat.addWorkspaceSubmit")).click());
    expect(addWorkspacesWithName).toHaveBeenCalledWith(["D:\\work\\web", "D:\\work\\server"], "中转站项目", expect.any(Function));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("cancelling registers nothing", async () => {
    const onClose = vi.fn();
    await act(async () => root.render(<AddWorkspaceDialog onClose={onClose} />));
    vi.mocked(platform.pickDirectories).mockResolvedValueOnce(["/ws/a"]);
    await act(async () => button(i18n.t("chat.addWorkspacePickFolders")).click());
    await act(async () => button(i18n.t("common.cancel")).click());
    expect(onClose).toHaveBeenCalled();
    expect(addWorkspacesWithName).not.toHaveBeenCalled();
  });

  it("a cancelled or failing folder picker leaves the list as it was", async () => {
    await act(async () => root.render(<AddWorkspaceDialog onClose={() => {}} />));
    vi.mocked(platform.pickDirectories).mockResolvedValueOnce(["/ws/a"]);
    await act(async () => button(i18n.t("chat.addWorkspacePickFolders")).click());
    vi.mocked(platform.pickDirectories).mockResolvedValueOnce([]);
    await act(async () => button(i18n.t("chat.addWorkspacePickFolders")).click());
    vi.mocked(platform.pickDirectories).mockRejectedValueOnce(new Error("dialog failed"));
    await act(async () => button(i18n.t("chat.addWorkspacePickFolders")).click());
    expect(listedFolders()).toEqual(["/ws/a"]);
  });
});
