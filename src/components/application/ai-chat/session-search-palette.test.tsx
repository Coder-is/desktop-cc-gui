import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SessionSearchPalette } from "./session-search-palette";
import { formatSearchDuration } from "./session-search-format";
import type { AiChatRepo } from "./sidebar-types";
import { ipc, type MessageSearchHit, type MessageSearchPage } from "@/lib/ipc";
import { commandRegistry } from "@ccgui/plugin-sdk";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, opts?: unknown) => (opts ? `${key}:${JSON.stringify(opts)}` : key),
  }),
}));
vi.mock("@/lib/ipc", () => ({
  ipc: { searchMessages: vi.fn(), listFileIndex: vi.fn() },
}));
// time.ts (relativeTime for content-hit rows) pulls in the real i18n
// instance, which cannot initialize under jsdom.
vi.mock("@/lib/i18n", () => ({ default: { t: (key: string) => key } }));

function contentHit(overrides: Partial<MessageSearchHit>): MessageSearchHit {
  return {
    engine: "claude",
    sessionId: "s-1",
    workspacePath: "/ws",
    workspaceName: "desktop-cc-gui",
    title: "内容命中",
    customTitle: null,
    updatedAt: null,
    role: "assistant",
    snippet: [
      { text: "…前缀 ", marked: false },
      { text: "命中词", marked: true },
      { text: " 后缀…", marked: false },
    ],
    ...overrides,
  };
}
/** A full search page with only the fields under test overridden. */
function page(overrides: Partial<MessageSearchPage>): MessageSearchPage {
  return {
    hits: [],
    hasMore: false,
    pending: 0,
    elapsedUs: 0,
    totalMessages: 0,
    ...overrides,
  };
}
// jsdom implements <dialog> but not its modal methods; the palette drives
// showModal()/close() to keep the element in sync with React state.
if (typeof HTMLDialogElement.prototype.showModal !== "function") {
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
    this.open = false;
  };
}

const repos: AiChatRepo[] = [
  {
    id: "ws-a",
    label: "desktop-cc-gui",
    threads: [
      { id: "t-1", label: "修复登录闪退", time: "1h" },
      { id: "t-2", label: "侧边栏搜索弹窗", time: "2h" },
    ],
  },
  {
    id: "ws-b",
    label: "vscode-cc-gui",
    threads: [{ id: "t-3", label: "发布流水线", time: "3h" }],
  },
];

let node: HTMLDivElement;
let root: Root;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.mocked(ipc.searchMessages).mockReset();
  vi.mocked(ipc.searchMessages).mockResolvedValue(page({}));
  vi.mocked(ipc.listFileIndex).mockReset();
  vi.mocked(ipc.listFileIndex).mockResolvedValue([]);
  node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
});

afterEach(async () => {
  await act(async () => root.unmount());
  node.remove();
});

function options(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>("dialog [role='option']")];
}

/** A category tab at the bottom (addressed by its i18n key). */
function tab(key: string): HTMLButtonElement {
  const el = [...document.querySelectorAll<HTMLButtonElement>("dialog [role='tab']")].find(
    (b) => b.textContent === key,
  );
  if (!el) throw new Error(`no tab ${key}`);
  return el;
}

function selectedTab(): string | null {
  return document.querySelector("dialog [role='tab'][aria-selected='true']")?.textContent ?? null;
}

/** The content-lane stats strip between the search box and the results. */
function searchStats(): HTMLElement | null {
  return document.querySelector("dialog [role='status']");
}

async function render(open: boolean, onThreadSelect = vi.fn(), repoList = repos) {
  const props = { open, repos: repoList, onClose: vi.fn(), onThreadSelect };
  await act(async () => {
    root.render(<SessionSearchPalette {...props} />);
  });
  return props;
}

async function type(value: string) {
  const input = document.querySelector<HTMLInputElement>("dialog input");
  if (!input) throw new Error("no palette input");
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("lists sessions newest-first on open and jumps on click", async () => {
  const { onThreadSelect, onClose } = await render(true);
  expect(options().map((el) => el.textContent)).toEqual([
    "修复登录闪退1hdesktop-cc-gui",
    "侧边栏搜索弹窗2hdesktop-cc-gui",
    "发布流水线3hvscode-cc-gui",
  ]);

  await act(async () => options()[1].click());
  expect(onThreadSelect).toHaveBeenCalledWith("t-2");
  expect(onClose).toHaveBeenCalled();
});

it("filters by session title, not by unrelated content", async () => {
  await render(true);
  await type("流水线");
  expect(options().map((el) => el.textContent)).toEqual(["发布流水线3hvscode-cc-gui"]);

  await type("不存在的会话");
  expect(options()).toEqual([]);
});

it("matches a workspace name by surfacing its sessions", async () => {
  await render(true);
  await type("vscode");
  expect(options().map((el) => el.textContent)).toEqual(["发布流水线3hvscode-cc-gui"]);
});

it("Enter selects the active row and Escape closes", async () => {
  const { onThreadSelect, onClose } = await render(true);
  await type("闪退");
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", cancelable: true }));
  });
  expect(onThreadSelect).toHaveBeenCalledWith("t-1");

  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
  });
  expect(onClose).toHaveBeenCalled();
});
it("shows debounced message-content hits with highlighted snippets", async () => {
  vi.useFakeTimers();
  try {
    vi.mocked(ipc.searchMessages).mockResolvedValue(
      page({ hits: [contentHit({ sessionId: "s-9", title: "版本记录" })] }),
    );
    const { onThreadSelect } = await render(true);
    await type("已生成");
    // Debounce: nothing fires before the 300ms pause.
    expect(ipc.searchMessages).not.toHaveBeenCalled();
    await act(async () => {
      vi.advanceTimersByTime(350);
    });
    expect(ipc.searchMessages).toHaveBeenCalledWith("已生成", 20, 0);

    const rows = options();
    expect(rows).toHaveLength(1);
    expect(rows[0].textContent).toContain("版本记录");
    expect(rows[0].querySelector("mark")?.textContent).toBe("命中词");

    await act(async () => rows[0].click());
    expect(onThreadSelect).toHaveBeenCalledWith("claude/s-9");
  } finally {
    vi.useRealTimers();
  }
});
it("shows the remaining-index count while the indexer has pending sessions", async () => {
  vi.useFakeTimers();
  try {
    vi.mocked(ipc.searchMessages).mockResolvedValue(page({ pending: 3 }));
    await render(true);
    await type("关键词检索");
    await act(async () => {
      vi.advanceTimersByTime(350);
    });
    const status = document.querySelector("dialog [aria-live='polite']");
    expect(status?.textContent).toBe('chat.searchIndexing:{"count":3}');
  } finally {
    vi.useRealTimers();
  }
});

it("shows the content query's speed and corpus in a stats strip", async () => {
  vi.useFakeTimers();
  try {
    vi.mocked(ipc.searchMessages).mockResolvedValue(
      page({ elapsedUs: 4280, totalMessages: 123_456 }),
    );
    await render(true);
    await type("关键词检索");
    // Debounce window: the strip reports a running search, not a stale
    // number from the previous query.
    expect(searchStats()?.textContent).toBe("chat.searchStatsLoading");
    await act(async () => {
      vi.advanceTimersByTime(350);
    });
    expect(searchStats()?.textContent).toBe(
      'chat.searchStats:{"time":"4.3 ms","total":"123,456"}',
    );

    // Leaving the content lane's categories takes the strip with it.
    await act(async () => tab("chat.searchTabChats").click());
    expect(searchStats()).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("reports a failed content query instead of quoting stale stats", async () => {
  vi.useFakeTimers();
  try {
    vi.mocked(ipc.searchMessages).mockRejectedValue(new Error("boom"));
    await render(true);
    await type("关键词检索");
    await act(async () => {
      vi.advanceTimersByTime(350);
    });
    expect(searchStats()?.textContent).toBe("chat.searchStatsFailed");
  } finally {
    vi.useRealTimers();
  }
});

it("formats the stats duration from microseconds", () => {
  expect(formatSearchDuration(0)).toBe("0 ms");
  expect(formatSearchDuration(420)).toBe("0.4 ms");
  expect(formatSearchDuration(4_280)).toBe("4.3 ms");
  expect(formatSearchDuration(42_000)).toBe("42 ms");
  expect(formatSearchDuration(1_420_000)).toBe("1.42 s");
});

it("category tabs narrow the results to one kind", async () => {
  vi.useFakeTimers();
  try {
    vi.mocked(ipc.searchMessages).mockResolvedValue(
      page({ hits: [contentHit({ sessionId: "s-9", title: "版本记录" })] }),
    );
    await render(true);
    // 全部 by default: the title row first, then the content hit.
    expect(selectedTab()).toBe("chat.searchTabAll");
    await type("流水线");
    await act(async () => {
      vi.advanceTimersByTime(350);
    });
    const both = options().map((el) => el.textContent);
    expect(both[0]).toBe("发布流水线3hvscode-cc-gui");
    expect(both[1]).toContain("版本记录");
    expect(both).toHaveLength(2);

    // 会话: title rows only, and no FTS query fires for it.
    await act(async () => tab("chat.searchTabChats").click());
    expect(options().map((el) => el.textContent)).toEqual(["发布流水线3hvscode-cc-gui"]);
    await act(async () => {
      vi.advanceTimersByTime(350);
    });
    expect(ipc.searchMessages).toHaveBeenCalledTimes(1);

    // 文本: content hits only (the lane comes back and refetches).
    await act(async () => tab("chat.searchTabText").click());
    await act(async () => {
      vi.advanceTimersByTime(350);
    });
    const text = options();
    expect(text).toHaveLength(1);
    expect(text[0].textContent).toContain("版本记录");
    expect(ipc.searchMessages).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it("文本 lists the hit of a session that 全部 shows by its title", async () => {
  vi.useFakeTimers();
  try {
    const titled = [
      {
        id: "ws-a",
        label: "desktop-cc-gui",
        threads: [{ id: "claude/s-1", label: "版本记录会话", time: "1h" }],
      },
    ];
    vi.mocked(ipc.searchMessages).mockResolvedValue(
      page({ hits: [contentHit({ sessionId: "s-1", title: "版本记录会话" })] }),
    );
    await render(true, vi.fn(), titled);
    await type("版本记录");
    await act(async () => {
      vi.advanceTimersByTime(350);
    });
    // 全部: the session shows once, as its title row.
    expect(options().map((el) => el.textContent)).toEqual(["版本记录会话1hdesktop-cc-gui"]);

    // 文本 has no title rows to de-duplicate against: the body hit is listed.
    await act(async () => tab("chat.searchTabText").click());
    const rows = options();
    expect(rows).toHaveLength(1);
    expect(rows[0].textContent).toContain("版本记录会话");
    expect(rows[0].querySelector("mark")?.textContent).toBe("命中词");
  } finally {
    vi.useRealTimers();
  }
});

it("文本 asks for two characters instead of showing an empty list", async () => {
  await render(true);
  await act(async () => tab("chat.searchTabText").click());
  await type("闪");
  expect(options()).toEqual([]);
  expect(document.querySelector("dialog [role='listbox']")?.textContent).toBe("chat.searchTextNeedsChars");
  expect(ipc.searchMessages).not.toHaveBeenCalled();
});

it("goes back to 全部 on the next open, and Tab cycles the categories", async () => {
  await render(true);
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", cancelable: true }));
  });
  expect(selectedTab()).toBe("chat.searchTabChats");
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, cancelable: true }));
  });
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, cancelable: true }));
  });
  expect(selectedTab()).toBe("chat.searchTabFiles");

  await act(async () => {
    root.render(<SessionSearchPalette open={false} repos={repos} onClose={vi.fn()} />);
  });
  await act(async () => {
    root.render(<SessionSearchPalette open repos={repos} onClose={vi.fn()} />);
  });
  expect(selectedTab()).toBe("chat.searchTabAll");
});

it("lists quick actions first with their key bindings, and runs one on Enter", async () => {
  const newSession = vi.fn();
  const addWorkspace = vi.fn();
  const onClose = vi.fn();
  await act(async () => {
    root.render(
      <SessionSearchPalette
        open
        repos={repos}
        onClose={onClose}
        quickActions={[
          { id: "quick:newSession", label: "新建会话", shortcut: "Ctrl+N", run: newSession },
          { id: "quick:addWorkspace", label: "添加工作区", run: addWorkspace },
        ]}
      />,
    );
  });
  const rows = options().map((el) => el.textContent);
  expect(rows.slice(0, 2)).toEqual(["新建会话Ctrl+N", "添加工作区"]);
  // Sessions follow under their own header.
  expect(rows).toHaveLength(5);
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", cancelable: true }));
  });
  expect(onClose).toHaveBeenCalled();
  expect(newSession).toHaveBeenCalledTimes(1);
  expect(addWorkspace).not.toHaveBeenCalled();
});

it("finds registered commands under 操作 by title or keyword", async () => {
  const run = vi.fn();
  const dispose = commandRegistry.register({
    id: "test:toggleTerminal",
    title: () => "切换终端",
    keywords: () => ["terminal", "zhongduan"],
    run,
  });
  try {
    await render(true);
    await type("zhongduan");
    expect(options().map((el) => el.textContent)).toEqual(["切换终端"]);
    await act(async () => options()[0].click());
    expect(run).toHaveBeenCalledTimes(1);

    // 操作 with an empty box lists every action.
    await render(true);
    await type("");
    await act(async () => tab("chat.searchTabActions").click());
    expect(options().map((el) => el.textContent)).toEqual(["切换终端"]);
  } finally {
    // The palette is still mounted and re-renders on the registry change.
    await act(async () => dispose?.());
  }
});

it("searches the workspace's files and opens one", async () => {
  vi.mocked(ipc.listFileIndex).mockResolvedValue([
    { rel: "src/features/files/store.ts", isDir: false },
    { rel: "src/features/chat/store", isDir: true },
    { rel: "src/features/chat/store.ts", isDir: false },
    { rel: "docs/store-notes.md", isDir: false },
    { rel: "README.md", isDir: false },
  ]);
  const onOpenFile = vi.fn();
  await act(async () => {
    root.render(
      <SessionSearchPalette
        open
        repos={repos}
        onClose={vi.fn()}
        workspacePath={"D:\\work\\app"}
        openFiles={["D:\\work\\app\\README.md"]}
        onOpenFile={onOpenFile}
      />,
    );
  });
  // Empty box: the open editor tabs (root files without a folder part).
  expect(options().map((el) => el.textContent).at(-1)).toBe("README.md");
  await type("store.ts");
  // 全部 already searches files: the index read resolves after typing.
  await act(async () => {});
  await act(async () => tab("chat.searchTabFiles").click());
  // The index read resolves after the click.
  await act(async () => {});
  // Exact file names first, shorter paths first; directories never.
  expect(options().map((el) => el.textContent)).toEqual([
    "store.tssrc/features/chat",
    "store.tssrc/features/files",
  ]);
  expect(ipc.listFileIndex).toHaveBeenCalledTimes(1);
  await act(async () => options()[0].click());
  expect(onOpenFile).toHaveBeenCalledWith("D:\\work\\app\\src\\features\\chat\\store.ts");
});

it("leaves files out without a workspace to search", async () => {
  await render(true);
  await act(async () => tab("chat.searchTabFiles").click());
  await type("store");
  expect(options()).toEqual([]);
  expect(document.querySelector("dialog [role='listbox']")?.textContent).toBe("chat.searchFilesNoWorkspace");
  expect(ipc.listFileIndex).not.toHaveBeenCalled();
});

it("drops a stale content response that lands after a newer one", async () => {
  vi.useFakeTimers();
  try {
    let resolveFirst!: (page: MessageSearchPage) => void;
    const first = new Promise<MessageSearchPage>((resolve) => {
      resolveFirst = resolve;
    });
    vi.mocked(ipc.searchMessages)
      .mockImplementationOnce(() => first)
      .mockResolvedValue(
        page({ hits: [contentHit({ sessionId: "s-new", title: "新查询结果" })] }),
      );
    await render(true);
    await type("查询一");
    await act(async () => {
      vi.advanceTimersByTime(350);
    });
    await type("查询二二");
    await act(async () => {
      vi.advanceTimersByTime(350);
    });
    expect(options()[0]?.textContent).toContain("新查询结果");

    // The first request resolves late; its hits must not overwrite.
    await act(async () => {
      resolveFirst(
        page({ hits: [contentHit({ sessionId: "s-old", title: "旧查询结果" })] }),
      );
    });
    expect(options()).toHaveLength(1);
    expect(options()[0].textContent).toContain("新查询结果");
    expect(options()[0].textContent).not.toContain("旧查询结果");
  } finally {
    vi.useRealTimers();
  }
});

it("ages title and content hits while open without searching again", async () => {
  const now = new Date(2026, 11, 27, 16, 57).getTime();
  vi.useFakeTimers({ now });
  try {
    const rows = [{ ...repos[0], threads: [{ id: "recent", label: "Recent title", time: now }] }];
    vi.mocked(ipc.searchMessages).mockResolvedValue(
      page({ hits: [contentHit({ title: "Another hit", updatedAt: now + 60_000 })] }),
    );
    await act(async () => {
      root.render(<SessionSearchPalette open repos={rows} onClose={() => {}} onThreadSelect={() => {}} />);
    });
    await type("Recent");
    await act(async () => { vi.advanceTimersByTime(1_000); });
    const text = (label: string) => options().find((el) => el.textContent?.includes(label))?.textContent;
    expect(text("Recent title")).toContain("time.now");
    expect(text("Another hit")).toContain("16:58");
    const calls = vi.mocked(ipc.searchMessages).mock.calls.length;
    await act(async () => { vi.advanceTimersByTime(59_000); });
    expect(text("Recent title")).toContain("time.minutes");
    expect(text("Another hit")).toContain("time.now");
    expect(ipc.searchMessages).toHaveBeenCalledTimes(calls);
  } finally {
    await act(async () => root.render(null));
    vi.useRealTimers();
  }
});
