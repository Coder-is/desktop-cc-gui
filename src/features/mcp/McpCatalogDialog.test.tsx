import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { McpCatalogEntry, McpCatalogStatus } from "./types";

const api = vi.hoisted(() => ({
  catalog: vi.fn(),
  catalogInstall: vi.fn(),
}));
const openExternal = vi.hoisted(() => vi.fn());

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
vi.mock("@/lib/platform", () => ({ openExternal }));
vi.mock("@/lib/transport", () => ({
  isWeb: false,
  listen: async () => () => {},
}));

import i18n from "@/lib/i18n";
import { McpHubError } from "./api";
import { engineLabel } from "./labels";
import { McpCatalogDialog, catalogTarget } from "./McpCatalogDialog";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function entry(
  id: string,
  claude: McpCatalogStatus = "available",
  codex: McpCatalogStatus = "available",
): McpCatalogEntry {
  return {
    id,
    package: `pkg-${id}`,
    version: "1.2.3",
    runtime: "uv",
    homepage: `https://example.com/${id}`,
    license: "MIT",
    needs: ["network"],
    command: "uvx",
    args: ["--from", `pkg-${id}==1.2.3`, `pkg-${id}`],
    targets: [
      {
        engine: "claude",
        source: "claude_user",
        path: "/home/u/.claude.json",
        status: claude,
        snippet: `{\n  "${id}": {}\n}`,
      },
      {
        engine: "codex",
        source: "codex_user",
        path: "/home/u/.codex/config.toml",
        status: codex,
        snippet: `[mcp_servers.${id}]`,
      },
    ],
  };
}

let container: HTMLDivElement;
let root: Root;
const onClose = vi.fn();
const onInstalled = vi.fn();

beforeEach(async () => {
  api.catalog.mockReset();
  api.catalogInstall.mockReset();
  openExternal.mockReset();
  onClose.mockReset();
  onInstalled.mockReset();
  await i18n.changeLanguage("zh");
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function render(engineId: "claude" | "codex" | "kimi" = "claude") {
  await act(async () => {
    root.render(
      <McpCatalogDialog engineId={engineId} onClose={onClose} onInstalled={onInstalled} />,
    );
  });
}

function bodyText(): string {
  return document.body.textContent ?? "";
}

function buttons(label: string): HTMLButtonElement[] {
  return [...document.body.querySelectorAll("button")].filter(
    (button) => button.textContent?.trim() === label,
  );
}

async function click(element: Element) {
  await act(async () => {
    element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
}

describe("McpCatalogDialog", () => {
  it("lists entries with what they need, their upstream and license", async () => {
    api.catalog.mockResolvedValue([entry("fetch")]);
    await render();
    const text = bodyText();
    expect(text).toContain(i18n.t("mcp.catalog.items.fetch.name"));
    expect(text).toContain("pkg-fetch@1.2.3");
    expect(text).toContain(i18n.t("mcp.catalog.need.network"));
    expect(text).toContain(i18n.t("mcp.catalog.runtime.uv"));
    expect(text).toContain(i18n.t("mcp.catalog.license", { license: "MIT" }));
    await click(buttons(i18n.t("mcp.catalog.upstream"))[0]);
    expect(openExternal).toHaveBeenCalledWith("https://example.com/fetch");
  });

  it("shows the target file and content before writing, then writes the chosen engine", async () => {
    api.catalog.mockResolvedValue([entry("fetch")]);
    api.catalogInstall.mockResolvedValue([entry("fetch", "available", "installed")]);
    await render("codex");
    await click(buttons(i18n.t("mcp.catalog.add", { engine: engineLabel("codex") }))[0]);
    expect(api.catalogInstall).not.toHaveBeenCalled();
    expect(bodyText()).toContain(
      i18n.t("mcp.catalog.confirmWrite", { path: "/home/u/.codex/config.toml" }),
    );
    expect(bodyText()).toContain("[mcp_servers.fetch]");
    await click(buttons(i18n.t("mcp.catalog.confirmAdd"))[0]);
    expect(api.catalogInstall).toHaveBeenCalledWith("fetch", "codex_user");
    expect(onInstalled).toHaveBeenCalledTimes(1);
    expect(bodyText()).toContain(i18n.t("mcp.catalog.status.installed"));
  });

  it("cancel closes the preview without writing", async () => {
    api.catalog.mockResolvedValue([entry("git")]);
    await render();
    await click(buttons(i18n.t("mcp.catalog.add", { engine: engineLabel("claude") }))[0]);
    await click(buttons(i18n.t("common.cancel"))[0]);
    expect(api.catalogInstall).not.toHaveBeenCalled();
    expect(bodyText()).not.toContain(i18n.t("mcp.catalog.confirmAdd"));
  });

  it("states installed / same-name / missing-config targets instead of offering add", async () => {
    api.catalog.mockResolvedValue([
      entry("git", "installed"),
      entry("fetch", "conflict"),
      entry("excel", "missing_config"),
    ]);
    await render();
    const text = bodyText();
    expect(text).toContain(i18n.t("mcp.catalog.status.installed"));
    expect(text).toContain(i18n.t("mcp.catalog.status.conflict"));
    expect(text).toContain(
      i18n.t("mcp.catalog.status.missing_config", { engine: engineLabel("claude") }),
    );
    expect(buttons(i18n.t("mcp.catalog.add", { engine: engineLabel("claude") }))).toHaveLength(0);
  });

  it("a rejected write says why and reloads the list", async () => {
    api.catalog
      .mockResolvedValueOnce([entry("fetch")])
      .mockResolvedValueOnce([entry("fetch", "conflict")]);
    api.catalogInstall.mockRejectedValue(new McpHubError("conflict", "exists"));
    await render();
    await click(buttons(i18n.t("mcp.catalog.add", { engine: engineLabel("claude") }))[0]);
    await click(buttons(i18n.t("mcp.catalog.confirmAdd"))[0]);
    expect(bodyText()).toContain(
      i18n.t("mcp.catalog.error.conflict", { engine: engineLabel("claude") }),
    );
    expect(api.catalog).toHaveBeenCalledTimes(2);
    expect(onInstalled).not.toHaveBeenCalled();
  });

  it("engines without a verified write target only explain why", async () => {
    api.catalog.mockResolvedValue([entry("fetch")]);
    await render("kimi");
    expect(bodyText()).toContain(
      i18n.t("mcp.catalog.unsupportedEngine", { engine: engineLabel("kimi") }),
    );
    expect(
      [...document.body.querySelectorAll("button")].some((button) =>
        button.textContent?.includes(i18n.t("mcp.catalog.add", { engine: engineLabel("kimi") })),
      ),
    ).toBe(false);
    expect(catalogTarget(entry("fetch"), "kimi")).toBeNull();
  });
});
