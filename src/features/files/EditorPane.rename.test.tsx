import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { EditorView } from "@codemirror/view";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileContent } from "@/lib/ipc";
import i18n from "@/lib/i18n";

const mocks = vi.hoisted(() => ({ readFile: vi.fn(), writeFile: vi.fn(), openFilePreview: vi.fn() }));
vi.mock("@/lib/ipc", () => ({ ipc: mocks }));
vi.mock("@/lib/preview-url", () => ({ openFilePreview: mocks.openFilePreview }));
vi.mock("@/features/chat/split/SplitLayout", () => ({ SplitLayout: () => null }));
vi.mock("@/features/browser/BrowserPane", () => ({ BrowserPane: () => null, useBrowserNavSync: vi.fn() }));

import { ChatCenterPane } from "@/features/chat/ChatCenterPane";
import { useFilesStore } from "./store";
// ChatCenterPane loads the editor lazily; have it in the module cache.
import "./EditorPane";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// jsdom has no layout; CodeMirror only needs these to exist.
const rangeRects = Object.getOwnPropertyDescriptor(Range.prototype, "getClientRects");
const rangeBounds = Object.getOwnPropertyDescriptor(Range.prototype, "getBoundingClientRect");
beforeAll(() => {
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [] });
  Object.defineProperty(Range.prototype, "getBoundingClientRect", { configurable: true, value: () => new DOMRect() });
});
afterAll(() => {
  if (rangeRects) Object.defineProperty(Range.prototype, "getClientRects", rangeRects);
  else Reflect.deleteProperty(Range.prototype, "getClientRects");
  if (rangeBounds) Object.defineProperty(Range.prototype, "getBoundingClientRect", rangeBounds);
  else Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
});

/** The real center pane: the tab list and the editor are keyed on two levels,
 *  and a draft survives a rename only when neither of them remounts. */
function Center() {
  const openFiles = useFilesStore((s) => s.openFiles);
  const activeFilePath = useFilesStore((s) => s.activeFilePath);
  return (
    <ChatCenterPane
      active={null} engines={[]} workspaces={[]} startNewChat={vi.fn()} composerInputRef={{ current: null }}
      openFiles={openFiles} activeFilePath={activeFilePath} browserTabs={[]} activeBrowserId={null}
      pluginTabs={[]} activePluginTabId={null} pluginHubOpen={false} pluginHubActive={false}
      missionOpen={false} missionActive={false} botTeamOpen={false} botTeamActive={false}
      notesOpen={false} notesActive={false} diffView={null} diffStatus={undefined} closeDiff={vi.fn()}
    />
  );
}

describe("renaming a file that is open in the editor", () => {
  let container: HTMLDivElement;
  let root: Root;

  const text = (value: string): FileContent => ({ kind: "text", text: value, dataUrl: null, truncated: false });
  const editor = () => EditorView.findFromDOM(container.querySelector<HTMLElement>(".cm-editor")!)!;
  const type = (insert: string) => act(async () => {
    editor().dispatch({ changes: { from: editor().state.doc.length, insert } });
  });
  const press = (key: string) => act(async () => {
    [...container.querySelectorAll<HTMLButtonElement>("button")]
      .find((node) => node.textContent?.trim() === i18n.t(key))!.click();
  });
  const rename = (from: string, to: string) =>
    act(async () => useFilesStore.getState().remapTreePath(from, to));

  async function open(path: string, value: string) {
    mocks.readFile.mockResolvedValue(text(value));
    await act(async () => useFilesStore.getState().openFile(path));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  }

  beforeEach(async () => {
    vi.resetAllMocks();
    await i18n.changeLanguage("zh");
    useFilesStore.setState({ root: "", openFiles: [], fileStates: {}, activeFilePath: null, dirtyPaths: {} });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root.render(<Center />));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    useFilesStore.setState({ openFiles: [], fileStates: {}, activeFilePath: null, dirtyPaths: {} });
  });

  it.each([
    ["the file itself", "/repo/note.txt", "/repo/note.txt", "/repo/renamed.txt", "/repo/renamed.txt"],
    ["a folder above it", "/repo/old/a/note.txt", "/repo/old", "/repo/new", "/repo/new/a/note.txt"],
    // The tree joins with "/", a path a CLI printed keeps its own "\".
    ["a Windows file opened from the chat", "d:\\repo\\src\\note.txt", "D:\\repo/src/note.txt", "D:\\repo/src/renamed.txt", "d:\\repo\\src\\renamed.txt"],
    ["a folder above a Windows file opened from the chat", "D:\\repo\\old\\note.txt", "D:\\repo/old", "D:\\repo/new", "D:\\repo\\new\\note.txt"],
  ])("keeps unsaved text, undo and the unsaved mark when renaming %s", async (_, opened, from, to, expected) => {
    await open(opened, "A");
    await type(" 草稿🙂");
    const view = editor();
    expect(useFilesStore.getState().dirtyPaths).toEqual({ [opened]: true });

    await rename(from, to);
    expect(useFilesStore.getState().openFiles).toEqual([expected]);
    expect(editor()).toBe(view);
    expect(view.state.doc.toString()).toBe("A 草稿🙂");
    expect(useFilesStore.getState().dirtyPaths).toEqual({ [expected]: true });
    expect(container.textContent).toContain(expected.split(/[\\/]/).pop());

    await press("files.saveFile");
    expect(mocks.writeFile).toHaveBeenCalledExactlyOnceWith(expected, "A 草稿🙂", "utf-8", false, "lf");
    expect(useFilesStore.getState().dirtyPaths).toEqual({});
    await act(async () => {
      view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "z", code: "KeyZ", ctrlKey: true, bubbles: true, cancelable: true }));
    });
    expect(view.state.doc.toString()).toBe("A");
  });

  it("leaves the tab of another file alone, names differing only in case included", async () => {
    // Two files in a folder on WSL.
    const folder = "\\\\wsl.localhost\\Ubuntu\\repo/";
    await open(folder + "Note.txt", "A");
    await type("B");
    await rename(folder + "note.txt", folder + "renamed.txt");
    expect(useFilesStore.getState().openFiles).toEqual([folder + "Note.txt"]);
    expect(useFilesStore.getState().dirtyPaths).toEqual({ [folder + "Note.txt"]: true });
  });

  it("does not take a save of the old name as a save of the renamed file", async () => {
    const from = "/repo/note.txt";
    const to = "/repo/renamed.txt";
    await open(from, "A");
    await type("B");
    const writing = Promise.withResolvers<void>();
    mocks.writeFile.mockReturnValueOnce(writing.promise);
    await press("files.saveFile");
    await rename(from, to);
    await act(async () => writing.resolve());
    expect(useFilesStore.getState().dirtyPaths).toEqual({ [to]: true });

    await press("files.saveFile");
    expect(mocks.writeFile).toHaveBeenLastCalledWith(to, "AB", "utf-8", false, "lf");
    expect(useFilesStore.getState().dirtyPaths).toEqual({});
  });

  it("stays in the Markdown source it was being edited in", async () => {
    await open("/repo/note.md", "# A");
    await press("files.editMode");
    await type(" 草稿");
    const view = editor();
    await rename("/repo/note.md", "/repo/renamed.md");
    expect(editor()).toBe(view);
    expect(view.state.doc.toString()).toBe("# A 草稿");
  });

  it("never carries a preview over to HTML, whose scripts run only after an explicit click", async () => {
    await open("/repo/note.md", "# A");
    expect(container.querySelector(".cm-editor")).toBeNull();
    await rename("/repo/note.md", "/repo/note.html");
    expect(container.querySelector(".cm-editor")).not.toBeNull();
    // Nor through a name that has no preview at all.
    await rename("/repo/note.html", "/repo/note.md");
    await press("files.preview");
    await rename("/repo/note.md", "/repo/note.txt");
    await rename("/repo/note.txt", "/repo/note.html");
    expect(container.querySelector(".cm-editor")).not.toBeNull();
    expect(container.querySelector("iframe")).toBeNull();
    expect(mocks.openFilePreview).not.toHaveBeenCalled();
  });
});
