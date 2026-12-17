/**
 * MCP transport: `mcp_inventory` / `mcp_set_enabled` / `mcp_catalog*` /
 * `mcp_hub_*` with normalized errors. These commands are desktop-only (the web bridge does not
 * dispatch them), so the page shows a local-management notice under `isWeb`.
 */
import { invoke } from "@/lib/transport";
import type {
  McpCatalogEntry,
  McpConfigEntry,
  McpErrorCode,
  McpHubApplyOutcome,
  McpHubDraft,
  McpHubList,
  McpHubPlan,
  McpHubPresence,
  McpInventory,
  McpLaunchMode,
  McpProbePlan,
  McpProbeResult,
} from "./types";

export class McpHubError extends Error {
  readonly code: McpErrorCode;
  constructor(code: McpErrorCode, message: string) {
    super(message);
    this.name = "McpHubError";
    this.code = code;
  }
}

function normalize(error: unknown): McpHubError {
  if (error instanceof McpHubError) return error;
  if (typeof error === "object" && error !== null) {
    const record = error as { code?: unknown; message?: unknown };
    return new McpHubError(
      typeof record.code === "string" ? (record.code as McpErrorCode) : "internal",
      typeof record.message === "string" ? record.message : String(error),
    );
  }
  return new McpHubError("internal", String(error));
}

export const mcpApi = {
  inventory: async (workspace: string | null): Promise<McpInventory> => {
    try {
      return await invoke<McpInventory>("mcp_inventory", { workspace });
    } catch (error) {
      throw normalize(error);
    }
  },
  setEnabled: async (
    entry: McpConfigEntry,
    enabled: boolean,
    workspace: string | null,
  ): Promise<McpConfigEntry> => {
    try {
      return await invoke<McpConfigEntry>("mcp_set_enabled", {
        request: {
          entryId: entry.id,
          enabled,
          version: entry.version,
          workspace,
        },
      });
    } catch (error) {
      throw normalize(error);
    }
  },
  /** 启动方式只写 ccgui 设置（settings.json），不碰 CLI 配置文件。 */
  setLaunchMode: async (
    entry: McpConfigEntry,
    mode: McpLaunchMode,
    workspace: string | null,
  ): Promise<McpConfigEntry> => {
    try {
      return await invoke<McpConfigEntry>("mcp_set_launch_mode", {
        request: { entryId: entry.id, mode, workspace },
      });
    } catch (error) {
      throw normalize(error);
    }
  },
  /** 检测前的确认信息：完整命令 / 地址，env 与请求头只给键名；不执行任何东西。 */
  probePlan: async (
    entry: McpConfigEntry,
    workspace: string | null,
  ): Promise<McpProbePlan> => {
    try {
      return await invoke<McpProbePlan>("mcp_probe_plan", {
        request: { entryId: entry.id, workspace },
      });
    } catch (error) {
      throw normalize(error);
    }
  },
  /** 推荐 MCP 清单与它们在 Claude / Codex 用户级配置里的状态；只读文件，不运行任何东西。 */
  catalog: async (): Promise<McpCatalogEntry[]> => {
    try {
      return await invoke<McpCatalogEntry[]>("mcp_catalog");
    } catch (error) {
      throw normalize(error);
    }
  },
  /** 把一个推荐条目写进目标来源（claude_user / codex_user）；同名已存在时以
   *  `conflict` 拒绝、不覆盖。返回写入后的整份清单。 */
  catalogInstall: async (id: string, source: string): Promise<McpCatalogEntry[]> => {
    try {
      return await invoke<McpCatalogEntry[]>("mcp_catalog_install", {
        request: { id, source },
      });
    } catch (error) {
      throw normalize(error);
    }
  },
  /** 显式连接检测：后端按配置里的真实命令/地址启动或连接一次并握手。 */
  probe: async (
    entry: McpConfigEntry,
    workspace: string | null,
    planFingerprint?: string,
  ): Promise<McpProbeResult> => {
    try {
      return await invoke<McpProbeResult>("mcp_probe", {
        request: { entryId: entry.id, workspace, planFingerprint },
      });
    } catch (error) {
      throw normalize(error);
    }
  },
  /** 「全部引擎」：各引擎用户级配置里的服务（按名字合并）与可写目标；只读文件。 */
  hubList: async (): Promise<McpHubList> => {
    try {
      return await invoke<McpHubList>("mcp_hub_list");
    } catch (error) {
      throw normalize(error);
    }
  },
  /** 同步（`fromSource`）或添加（`draft`）前的确认内容；不写任何东西。 */
  hubPlan: async (request: {
    name: string;
    fromSource?: string;
    draft?: McpHubDraft;
  }): Promise<McpHubPlan> => {
    try {
      return await invoke<McpHubPlan>("mcp_hub_plan", { request });
    } catch (error) {
      throw normalize(error);
    }
  },
  /** 写入确认过的那一份定义：指纹对不上（定义变了）或目标不再可写时以
   *  `conflict` 整体拒绝；写入阶段的失败按目标分别返回。 */
  hubApply: async (request: {
    name: string;
    fromSource?: string;
    draft?: McpHubDraft;
    specFingerprint: string;
    targets: string[];
  }): Promise<McpHubApplyOutcome[]> => {
    try {
      const result = await invoke<{ results: McpHubApplyOutcome[] }>("mcp_hub_apply", {
        request,
      });
      return result.results;
    } catch (error) {
      throw normalize(error);
    }
  },
  /** 从一个引擎的用户级配置里删掉这一条；这一条在清单读取后变过就以 `conflict` 拒绝。 */
  hubRemove: async (presence: McpHubPresence, name: string): Promise<void> => {
    try {
      await invoke<null>("mcp_hub_remove", {
        request: { source: presence.source, name, fingerprint: presence.fingerprint ?? null },
      });
    } catch (error) {
      throw normalize(error);
    }
  },
};
