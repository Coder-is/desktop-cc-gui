import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  McpHubList,
  McpHubPlan,
  McpHubPresence,
  McpHubServer,
  McpInventory,
} from "./types";

const api = vi.hoisted(() => ({
  inventory: vi.fn(),
  setEnabled: vi.fn(),
  setLaunchMode: vi.fn(),
  probe: vi.fn(),
  catalog: vi.fn(),
  catalogInstall: vi.fn(),
  hubList: vi.fn(),
  hubPlan: vi.fn(),
  hubApply: vi.fn(),
  hubRemove: vi.fn(),
}));

vi.mock("./api", () => ({
  McpHubError: class McpHubError extends Error {
    code: string;
    constructor(code: string, message: string) {
      super(message);
      this.code = code;
    }
  },
  mcpApi: api,
}));

// ipc.ts subscribes to settings://changed at module scope; keep it inert.
vi.mock("@/lib/transport", () => ({
  isWeb: false,
  listen: async () => () => {},
}));

import i18n from "@/lib/i18n";
import { useChatStore } from "@/features/chat/store";
import { McpHubError } from "./api";
import { McpHubView } from "./McpHubView";
import { McpSection } from "./McpSection";
import { useMcpProbeStore } from "./probe-store";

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

const MASK = "••••••";

function presence(overrides: Partial<McpHubPresence>): McpHubPresence {
  return {
    engine: "claude",
    source: "claude_user",
    path: "/home/u/.claude.json",
    transport: "stdio",
    command: "npx",
    argsCount: 2,
    url: null,
    envKeys: ["API_KEY", "HOME_DIR"],
    headerKeys: [],
    fingerprint: "f-alpha",
    removable: true,
    ...overrides,
  };
}

function hubList(): McpHubList {
  const servers: McpHubServer[] = [
    {
      name: "alpha",
      consistent: true,
      presences: [presence({})],
    },
    {
      name: "broken",
      consistent: false,
      presences: [
        presence({
          engine: "kimi",
          source: "kimi_user",
          path: "/home/u/.kimi-code/mcp.json",
          transport: "unknown",
          invalid: "unknown_transport",
          command: null,
          argsCount: 0,
          envKeys: [],
          fingerprint: undefined,
          removable: false,
        }),
      ],
    },
    {
      name: "remote",
      consistent: false,
      presences: [
        presence({
          transport: "sse",
          command: null,
          argsCount: 0,
          url: "https://example.com/sse?token=***",
          envKeys: [],
          headerKeys: ["Authorization"],
          fingerprint: "f-remote-1",
        }),
        presence({
          engine: "codex",
          source: "codex_user",
          path: "/home/u/.codex/config.toml",
          transport: "http",
          command: null,
          argsCount: 0,
          url: "https://example.com/mcp",
          envKeys: [],
          fingerprint: "f-remote-2",
        }),
      ],
    },
  ];
  return {
    servers,
    targets: [
      {
        engine: "claude",
        source: "claude_user",
        path: "/home/u/.claude.json",
        exists: true,
        writable: true,
        transports: ["stdio", "http", "sse", "ws"],
      },
      {
        engine: "codex",
        source: "codex_user",
        path: "/home/u/.codex/config.toml",
        exists: true,
        writable: true,
        transports: ["stdio", "http"],
      },
      {
        engine: "kimi",
        source: "kimi_user",
        path: "/home/u/.kimi-code/mcp.json",
        exists: false,
        writable: false,
        reasonCode: "unverified_write",
        transports: [],
      },
    ],
    errors: [],
  };
}

function syncPlan(overrides: Partial<McpHubPlan> = {}): McpHubPlan {
  return {
    name: "alpha",
    fromSource: "claude_user",
    fromEngine: "claude",
    transport: "stdio",
    command: "npx",
    args: ["-y", "alpha-mcp@1.2.3"],
    cwd: null,
    url: null,
    env: [
      { key: "API_KEY", value: MASK, masked: true },
      { key: "HOME_DIR", value: "${HOME}", masked: false },
    ],
    headers: [],
    hasVarRefs: true,
    specFingerprint: "spec-1",
    targets: [
      {
        engine: "claude",
        source: "claude_user",
        path: "/home/u/.claude.json",
        status: "is_source",
        dropped: [],
      },
      {
        engine: "codex",
        source: "codex_user",
        path: "/home/u/.codex/config.toml",
        status: "available",
        snippet: `[mcp_servers.alpha]\ncommand = "npx"\nargs = ["-y", "alpha-mcp@1.2.3"]\nenv = { API_KEY = "${MASK}", HOME_DIR = "\${HOME}" }\n`,
        dropped: [],
      },
      { engine: "kimi", source: "kimi_user", path: "", status: "readonly", dropped: [] },
    ],
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  for (const fn of Object.values(api)) fn.mockReset();
  api.hubList.mockResolvedValue(hubList());
  api.hubPlan.mockResolvedValue(syncPlan());
  api.hubApply.mockResolvedValue([{ engine: "codex", source: "codex_user", ok: true }]);
  api.hubRemove.mockResolvedValue(undefined);
  api.catalog.mockResolvedValue([]);
  api.probe.mockResolvedValue({ status: "connected", message: null, tools: [], toolCount: 0, serverName: null, protocolVersion: null, elapsedMs: 1 });
  useMcpProbeStore.setState({ results: {}, pending: {}, runningAll: false, error: null });
  useChatStore.setState({ active: null });
  await i18n.changeLanguage("zh");
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  window.location.hash = "";
});

async function render(node: React.ReactNode) {
  await act(async () => {
    root.render(node);
  });
}

function click(element: Element) {
  element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
}

async function clickAsync(element: Element) {
  await act(async () => {
    click(element);
  });
}

function buttonByText(text: string, scope: ParentNode = document): HTMLButtonElement {
  const found = [...scope.querySelectorAll<HTMLButtonElement>("button")].find(
    (item) => item.textContent?.trim() === text,
  );
  if (!found) throw new Error(`button not found: ${text}`);
  return found;
}

function row(name: string): HTMLElement {
  const found = document.querySelector<HTMLElement>(`[data-hub-server="${name}"]`);
  if (!found) throw new Error(`row not found: ${name}`);
  return found;
}

function dialog(): HTMLElement {
  const found = document.querySelector<HTMLElement>('[role="dialog"]');
  if (!found) throw new Error("dialog not open");
  return found;
}

/** react-aria Checkbox: the input sits inside the <label> that holds the text. */
function checkbox(label: string): HTMLInputElement {
  const holder = [...dialog().querySelectorAll("label")].find((item) =>
    item.textContent?.includes(label),
  );
  const input = holder?.querySelector<HTMLInputElement>('input[type="checkbox"]');
  if (!input) throw new Error(`checkbox not found: ${label}`);
  return input;
}

function typeInto(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto =
    element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
}

function field<T extends HTMLElement>(selector: string): T {
  const found = dialog().querySelector<T>(selector);
  if (!found) throw new Error(`field not found: ${selector}`);
  return found;
}

/** Keyboard open: jsdom has no PointerEvent, react-aria's keyboard path is stable. */
async function openMenu(trigger: HTMLElement) {
  await act(async () => {
    trigger.focus();
    trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  await act(async () => {
    trigger.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", bubbles: true }));
  });
}

describe("McpHubView", () => {
  it("merges user-level servers by name with their engines and type", async () => {
    await render(<McpHubView />);
    expect(api.hubList).toHaveBeenCalledTimes(1);
    const alpha = row("alpha");
    expect(alpha.textContent).toContain("stdio 命令");
    expect(alpha.textContent).toContain("npx +2");
    expect(
      alpha.querySelector('[role="img"][aria-label="Claude Code：/home/u/.claude.json"]'),
    ).toBeTruthy();

    // 同名服务在两个引擎里定义不同：两个引擎徽标 + 「定义不一致」。
    const remote = row("remote");
    expect(remote.querySelectorAll('[role="img"]')).toHaveLength(2);
    expect(remote.textContent).toContain("定义不一致");
    expect(remote.textContent).toContain("SSE 地址");
    expect(remote.textContent).toContain("https://example.com/sse?token=***");

    // 读不出来的定义不能当同步来源：按钮置灰但仍可悬停读原因。
    const brokenSync = row("broken").querySelector<HTMLButtonElement>(
      'button[aria-label="把 broken 同步到其它引擎"]',
    );
    expect(brokenSync?.getAttribute("aria-disabled")).toBe("true");
    expect(brokenSync?.title).toContain("读不出来");
    await clickAsync(brokenSync!);
    expect(api.hubPlan).not.toHaveBeenCalled();
    // 只在只读引擎里的条目：移除按钮置灰并说明原因。
    const brokenRemove = row("broken").querySelector<HTMLButtonElement>(
      'button[aria-label="从引擎里移除 broken"]',
    );
    expect(brokenRemove?.getAttribute("aria-disabled")).toBe("true");

    // 各引擎的用户级配置与可写性。
    expect(document.body.textContent).toContain("/home/u/.codex/config.toml");
    expect(document.body.textContent).toContain("只读：写入格式还没在真实 CLI 上验证过");
  });

  it("sync shows the full command with masked env values and writes exactly what was confirmed", async () => {
    await render(<McpHubView />);
    await clickAsync(buttonByText("同步到…", row("alpha")));
    expect(api.hubPlan).toHaveBeenCalledWith({ name: "alpha", fromSource: "claude_user" });

    // 选择页：可写目标是勾选框，只读引擎合成一句说明，不占勾选框。
    expect(checkbox("Codex CLI").checked).toBe(true);
    expect(() => checkbox("Kimi CLI")).toThrow();
    expect(dialog().textContent).toContain("Kimi CLI 的配置只读");

    await clickAsync(buttonByText("下一步", dialog()));
    const text = dialog().textContent ?? "";
    // 完整命令与参数；env 值打码，变量引用照常显示。
    expect(text).toContain("npx");
    expect(text).toContain("-y");
    expect(text).toContain("alpha-mcp@1.2.3");
    expect(text).toContain(`API_KEY = ${MASK}`);
    expect(text).toContain("已打码");
    expect(text).toContain("HOME_DIR = ${HOME}");
    expect(text).toContain("写入 /home/u/.codex/config.toml");
    expect(text).toContain("[mcp_servers.alpha]");
    expect(api.hubApply).not.toHaveBeenCalled();

    await clickAsync(buttonByText("确认写入", dialog()));
    expect(api.hubApply).toHaveBeenCalledWith({
      name: "alpha",
      fromSource: "claude_user",
      specFingerprint: "spec-1",
      targets: ["codex_user"],
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.body.textContent).toContain("已写入：Codex CLI");
    expect(api.hubList).toHaveBeenCalledTimes(2);
  });

  it("a definition changed after confirmation re-reads the plan instead of writing", async () => {
    api.hubApply.mockRejectedValueOnce(new McpHubError("conflict", "changed"));
    await render(<McpHubView />);
    await clickAsync(buttonByText("同步到…", row("alpha")));
    await clickAsync(buttonByText("下一步", dialog()));
    await clickAsync(buttonByText("确认写入", dialog()));
    expect(dialog().textContent).toContain("确认之后配置有变化");
    // 回到选择页并重新读取定义，等用户再确认一次。
    expect(api.hubPlan).toHaveBeenCalledTimes(2);
    expect(buttonByText("下一步", dialog())).toBeTruthy();
  });

  it("lets an inconsistent server choose which engine to copy from and disables unsupported targets", async () => {
    api.hubPlan.mockImplementation(async (request: { fromSource?: string }) =>
      request.fromSource === "claude_user"
        ? syncPlan({
            name: "remote",
            fromSource: "claude_user",
            transport: "sse",
            command: null,
            args: [],
            url: "https://example.com/sse?token=***",
            env: [],
            headers: [{ key: "Authorization", value: MASK, masked: true }],
            targets: [
              { engine: "claude", source: "claude_user", path: "/home/u/.claude.json", status: "is_source", dropped: [] },
              {
                engine: "codex",
                source: "codex_user",
                path: "/home/u/.codex/config.toml",
                status: "unsupported_transport",
                dropped: [],
              },
            ],
          })
        : syncPlan({ name: "remote", fromSource: "codex_user" }),
    );
    await render(<McpHubView />);
    await clickAsync(buttonByText("同步到…", row("remote")));
    // SSE 定义：Codex 不支持，勾选框禁用并说明原因；没有可写目标时不能下一步。
    const codex = checkbox("Codex CLI");
    expect(codex.disabled).toBe(true);
    expect(dialog().textContent).toContain("Codex CLI 不支持 SSE 地址");
    expect(dialog().textContent).toContain(`Authorization = ${MASK}`);
    expect(buttonByText("下一步", dialog()).disabled).toBe(true);
    // 换成从 Codex 复制。
    await clickAsync(buttonByText("Codex CLI", dialog()));
    expect(api.hubPlan).toHaveBeenLastCalledWith({ name: "remote", fromSource: "codex_user" });
  });

  it("removes a server from one engine only after confirming", async () => {
    await render(<McpHubView />);
    const trigger = row("alpha").querySelector<HTMLButtonElement>(
      'button[aria-label="从引擎里移除 alpha"]',
    )!;
    await openMenu(trigger);
    await clickAsync(buttonByText("从 Claude Code 移除"));
    expect(api.hubRemove).not.toHaveBeenCalled();
    expect(dialog().textContent).toContain("从 Claude Code 的用户级配置里移除「alpha」？");
    expect(dialog().textContent).toContain("/home/u/.claude.json");
    await clickAsync(buttonByText("移除", dialog()));
    expect(api.hubRemove).toHaveBeenCalledWith(
      expect.objectContaining({ source: "claude_user", fingerprint: "f-alpha" }),
      "alpha",
    );
    expect(document.body.textContent).toContain("已从 Claude Code 移除「alpha」");
    expect(api.hubList).toHaveBeenCalledTimes(2);
  });

  it("adds one definition to the chosen engines after showing it masked", async () => {
    api.hubPlan.mockResolvedValue(
      syncPlan({
        name: "github",
        fromSource: undefined,
        fromEngine: undefined,
        args: ["-y", "@modelcontextprotocol/server-github"],
        env: [{ key: "GITHUB_TOKEN", value: MASK, masked: true }],
        hasVarRefs: false,
        specFingerprint: "spec-add",
        targets: [
          {
            engine: "claude",
            source: "claude_user",
            path: "/home/u/.claude.json",
            status: "available",
            snippet: `{\n  "github": { "env": { "GITHUB_TOKEN": "${MASK}" } }\n}`,
            dropped: [],
          },
          {
            engine: "codex",
            source: "codex_user",
            path: "/home/u/.codex/config.toml",
            status: "available",
            snippet: "[mcp_servers.github]\n",
            dropped: [],
          },
        ],
      }),
    );
    api.hubApply.mockResolvedValue([
      { engine: "claude", source: "claude_user", ok: true },
      { engine: "codex", source: "codex_user", ok: true },
    ]);
    await render(<McpHubView />);
    await clickAsync(buttonByText("添加 MCP"));
    // 名称不合规：本地化提示，不请求后端。
    await act(async () => {
      typeInto(field<HTMLInputElement>('input[placeholder="例如 github"]'), "my server");
      typeInto(field<HTMLInputElement>('input[placeholder="例如 npx"]'), "npx");
    });
    await clickAsync(buttonByText("下一步", dialog()));
    expect(dialog().textContent).toContain("名称只能用字母");
    expect(api.hubPlan).not.toHaveBeenCalled();

    await act(async () => {
      typeInto(field<HTMLInputElement>('input[placeholder="例如 github"]'), "github");
      const [args, env] = [...dialog().querySelectorAll("textarea")];
      typeInto(args, "-y\n@modelcontextprotocol/server-github\n");
      typeInto(env, "GITHUB_TOKEN=ghp_secret_value");
    });
    expect(checkbox("Claude Code").checked).toBe(true);
    expect(checkbox("Codex CLI").checked).toBe(true);
    await clickAsync(buttonByText("下一步", dialog()));
    const draft = {
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-github"],
      env: [{ key: "GITHUB_TOKEN", value: "ghp_secret_value" }],
    };
    expect(api.hubPlan).toHaveBeenCalledWith({ name: "github", draft });
    // 确认页只显示打码后的值。
    expect(dialog().textContent).not.toContain("ghp_secret_value");
    expect(dialog().textContent).toContain(`GITHUB_TOKEN = ${MASK}`);
    await clickAsync(buttonByText("确认写入", dialog()));
    expect(api.hubApply).toHaveBeenCalledWith({
      name: "github",
      draft,
      specFingerprint: "spec-add",
      targets: ["claude_user", "codex_user"],
    });
    expect(document.body.textContent).toContain("已写入：Claude Code, Codex CLI");
  });

  it("disables engines that cannot carry the chosen transport in the add form", async () => {
    await render(<McpHubView />);
    await clickAsync(buttonByText("添加 MCP"));
    await clickAsync(buttonByText("SSE 地址", dialog()));
    expect(checkbox("Codex CLI").disabled).toBe(true);
    expect(dialog().textContent).toContain("Codex CLI 不支持 SSE 地址");
    expect(checkbox("Claude Code").checked).toBe(true);
    await act(async () => {
      typeInto(field<HTMLInputElement>('input[placeholder="例如 github"]'), "remote2");
      typeInto(field<HTMLInputElement>('input[placeholder="https://example.com/mcp"]'), "ftp://x");
    });
    await clickAsync(buttonByText("下一步", dialog()));
    expect(dialog().textContent).toContain("地址要以 http:// 或 https:// 开头");
    expect(api.hubPlan).not.toHaveBeenCalled();
  });
});

describe("McpSection 全部引擎 tab", () => {
  it("shows the merged view without probing or reading per-engine partitions into it", async () => {
    const inventory: McpInventory = {
      engines: [
        {
          id: "claude",
          available: true,
          support: "native",
          sources: [],
          config: { entries: [], errors: [] },
          runtime: {
            status: "no_session",
            reason: null,
            workspace: null,
            sessionId: null,
            collectedAt: null,
            entries: [],
          },
        },
      ],
      collectedAt: 1,
    };
    api.inventory.mockResolvedValue(inventory);
    await render(<McpSection />);
    expect(api.hubList).not.toHaveBeenCalled();
    const allTab = [...document.querySelectorAll<HTMLButtonElement>("button[aria-pressed]")].find(
      (item) => item.textContent?.trim() === "全部引擎",
    )!;
    expect(allTab.getAttribute("aria-pressed")).toBe("false");
    await clickAsync(allTab);
    expect(allTab.getAttribute("aria-pressed")).toBe("true");
    expect(api.hubList).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-hub-server="alpha"]')).toBeTruthy();
    // 按引擎的分区（配置清单 / 运行时清单 / 推荐 MCP）不在这个页签里。
    expect(document.body.textContent).not.toContain("运行时清单");
    expect(document.body.textContent).not.toContain("推荐 MCP");
    expect(api.probe).not.toHaveBeenCalled();
  });

  it("deep links to the merged view with engine=all", async () => {
    api.inventory.mockResolvedValue({ engines: [], collectedAt: 1 });
    window.location.hash = "#/settings?page=mcp&engine=all";
    await render(<McpSection />);
    expect(api.hubList).toHaveBeenCalledTimes(1);
  });
});
