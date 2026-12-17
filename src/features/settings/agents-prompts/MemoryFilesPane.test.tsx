import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MemoryFileContent, MemoryFileInfo } from "./memory-files-api";

const filesApi = vi.hoisted(() => ({
  list: vi.fn(),
  read: vi.fn(),
  write: vi.fn(),
}));
const revealInFileManager = vi.hoisted(() => vi.fn());

vi.mock("./memory-files-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./memory-files-api")>()),
  memoryFilesApi: filesApi,
}));
vi.mock("@/lib/ipc", () => ({
  ipc: new Proxy(
    { revealInFileManager },
    { get: (target, prop) => (prop in target ? Reflect.get(target, prop) : async () => null) },
  ),
}));
vi.mock("@/lib/transport", () => ({
  isWeb: false,
  listen: async () => () => {},
}));
// CodeMirror needs layout APIs jsdom lacks; a textarea stands in with the
// same value / onChange contract.
vi.mock("@uiw/react-codemirror", () => ({
  default: ({
    value,
    onChange,
    readOnly,
    "aria-label": label,
  }: {
    value: string;
    onChange: (value: string) => void;
    readOnly?: boolean;
    "aria-label"?: string;
  }) => (
    <textarea
      data-testid="memory-editor"
      aria-label={label}
      value={value}
      readOnly={readOnly}
      onChange={(event) => onChange(event.target.value)}
    />
  ),
}));

import i18n from "@/lib/i18n";
import { MemoryFileError } from "./memory-files-api";
import { MemoryFilesPane } from "./MemoryFilesPane";
import { PromptsPane } from "./PromptsPane";

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

const MODIFIED = Date.UTC(2026, 11, 16, 8, 30);

function infos(): MemoryFileInfo[] {
  return [
    {
      engine: "claude",
      path: "/home/u/.claude/CLAUDE.md",
      exists: false,
      size: null,
      modifiedMs: null,
    },
    {
      engine: "codex",
      path: "/home/u/.codex/AGENTS.md",
      exists: true,
      size: 2048,
      modifiedMs: MODIFIED,
      overriddenBy: "/home/u/.codex/AGENTS.override.md",
    },
    {
      engine: "opencode",
      path: "/home/u/.config/opencode/AGENTS.md",
      exists: false,
      size: null,
      modifiedMs: null,
      fallback: "/home/u/.claude/CLAUDE.md",
    },
  ];
}

function codexContent(overrides: Partial<MemoryFileContent> = {}): MemoryFileContent {
  return {
    info: infos()[1],
    content: "# rules\r\nbe brief\r\n",
    version: "v1",
    lineEnding: "crlf",
    bom: false,
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  filesApi.list.mockReset();
  filesApi.read.mockReset();
  filesApi.write.mockReset();
  revealInFileManager.mockReset();
  filesApi.list.mockResolvedValue(infos());
  filesApi.read.mockResolvedValue(codexContent());
  filesApi.write.mockImplementation(async (request: { content: string }) =>
    codexContent({ content: request.content, version: "v2" }),
  );
  await i18n.changeLanguage("zh");
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function render(node: React.ReactNode) {
  await act(async () => {
    root.render(node);
  });
}

async function click(element: Element) {
  await act(async () => {
    element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
}

function button(label: string, scope: ParentNode = document): HTMLButtonElement {
  const found = [...scope.querySelectorAll<HTMLButtonElement>("button")].find(
    (item) => item.textContent?.trim() === label || item.getAttribute("aria-label") === label,
  );
  if (!found) throw new Error(`button not found: ${label}`);
  return found;
}

function editor(): HTMLTextAreaElement {
  const found = document.querySelector<HTMLTextAreaElement>('[data-testid="memory-editor"]');
  if (!found) throw new Error("editor not open");
  return found;
}

async function typeInto(element: HTMLTextAreaElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      element,
      value,
    );
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("MemoryFilesPane", () => {
  it("lists each engine's memory file with path, state, size and time without reading contents", async () => {
    await render(<MemoryFilesPane />);
    expect(filesApi.list).toHaveBeenCalledTimes(1);
    // 只读元数据：打开页面不读文件内容。
    expect(filesApi.read).not.toHaveBeenCalled();
    const codex = document.querySelector('[data-memory-file="codex"]')!;
    expect(codex.textContent).toContain("Codex CLI · AGENTS.md");
    expect(codex.textContent).toContain("/home/u/.codex/AGENTS.md");
    expect(codex.textContent).toContain("2.0 KB");
    expect(codex.textContent).toContain("修改于");
    expect(codex.textContent).toContain("AGENTS.override.md");
    const claude = document.querySelector('[data-memory-file="claude"]')!;
    expect(claude.textContent).toContain("尚未创建");
    expect(button("创建 Claude Code · CLAUDE.md")).toBeTruthy();
    const opencode = document.querySelector('[data-memory-file="opencode"]')!;
    expect(opencode.textContent).toContain("改读 /home/u/.claude/CLAUDE.md");
  });

  it("edits and saves with the opened version, line ending and BOM", async () => {
    await render(<MemoryFilesPane />);
    await click(button("编辑 Codex CLI · AGENTS.md"));
    expect(filesApi.read).toHaveBeenCalledWith("codex");
    // 编辑器里统一是 LF（CodeMirror 同样如此）；只是换行不同不算改动。
    expect(editor().value).toBe("# rules\nbe brief\n");
    // 没改就不能保存。
    expect(button("保存").disabled).toBe(true);
    await typeInto(editor(), "# rules\nbe very brief\n");
    await click(button("保存"));
    expect(filesApi.write).toHaveBeenCalledWith({
      engine: "codex",
      content: "# rules\nbe very brief\n",
      expectedVersion: "v1",
      force: false,
      lineEnding: "crlf",
      bom: false,
    });
    expect(document.querySelector('[data-testid="memory-editor"]')).toBeNull();
    expect(document.body.textContent).toContain("已保存 /home/u/.codex/AGENTS.md");
    expect(filesApi.list).toHaveBeenCalledTimes(2);
  });

  it("warns when the file changed on disk after opening and only overwrites on request", async () => {
    filesApi.write.mockRejectedValueOnce(new MemoryFileError("conflict", "changed on disk"));
    await render(<MemoryFilesPane />);
    await click(button("编辑 Codex CLI · AGENTS.md"));
    await typeInto(editor(), "mine\n");
    await click(button("保存"));
    const alert = [...document.querySelectorAll('[role="alert"]')].find((item) =>
      item.textContent?.includes("被别的程序改过"),
    );
    expect(alert).toBeTruthy();
    // 冲突时保存键停用，只能二选一。
    expect(button("保存").disabled).toBe(true);
    await click(button("仍然覆盖"));
    expect(filesApi.write).toHaveBeenLastCalledWith(
      expect.objectContaining({ content: "mine\n", expectedVersion: "v1", force: true }),
    );
    expect(document.querySelector('[data-testid="memory-editor"]')).toBeNull();
  });

  it("reloads from disk instead of overwriting when asked", async () => {
    filesApi.write.mockRejectedValueOnce(new MemoryFileError("conflict", "changed on disk"));
    await render(<MemoryFilesPane />);
    await click(button("编辑 Codex CLI · AGENTS.md"));
    await typeInto(editor(), "mine\n");
    await click(button("保存"));
    filesApi.read.mockResolvedValueOnce(codexContent({ content: "theirs\n", version: "v9" }));
    await click(button("重新载入"));
    expect(editor().value).toBe("theirs\n");
    expect(filesApi.write).toHaveBeenCalledTimes(1);
    await typeInto(editor(), "theirs + mine\n");
    await click(button("保存"));
    expect(filesApi.write).toHaveBeenLastCalledWith(
      expect.objectContaining({ expectedVersion: "v9", force: false }),
    );
  });

  it("creates a missing file", async () => {
    filesApi.read.mockResolvedValue({
      info: infos()[0],
      content: "",
      version: "",
      lineEnding: "lf",
      bom: false,
    });
    await render(<MemoryFilesPane />);
    await click(button("创建 Claude Code · CLAUDE.md"));
    expect(document.body.textContent).toContain("文件还不存在，保存后创建");
    await typeInto(editor(), "# me\n");
    await click(button("创建", document.querySelector('[role="dialog"]')!));
    expect(filesApi.write).toHaveBeenCalledWith(
      expect.objectContaining({ engine: "claude", content: "# me\n", expectedVersion: "" }),
    );
  });

  it("asks before discarding unsaved edits", async () => {
    await render(<MemoryFilesPane />);
    await click(button("编辑 Codex CLI · AGENTS.md"));
    await typeInto(editor(), "draft\n");
    await click(button("取消"));
    expect(document.body.textContent).toContain("放弃未保存的修改？");
    await click(button("放弃修改"));
    expect(document.querySelector('[data-testid="memory-editor"]')).toBeNull();
    expect(filesApi.write).not.toHaveBeenCalled();
  });
});

describe("PromptsPane tabs", () => {
  it("keeps the prompt library and puts the global memory files in their own tab", async () => {
    await render(<PromptsPane />);
    // 默认是提示词库；没有工作区时照旧提示先打开工作区。
    expect(document.body.textContent).toContain(i18n.t("settings.promptWorkspaceRequired"));
    expect(filesApi.list).not.toHaveBeenCalled();
    const tab = document.querySelector<HTMLButtonElement>('[data-setting-anchor="memoryFiles"]')!;
    expect(tab.getAttribute("aria-pressed")).toBe("false");
    await click(tab);
    expect(tab.getAttribute("aria-pressed")).toBe("true");
    expect(filesApi.list).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-memory-file="codex"]')).toBeTruthy();
  });
});
