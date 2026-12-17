/**
 * MCP inventory IPC types — mirror `src-tauri/src/mcp/mod.rs` (camelCase).
 * Config and runtime are separate sections by design: "enabled in config" and
 * "connected in a session" must never be collapsed into one state.
 */

export type McpEngineId =
  | "claude"
  | "codex"
  | "kimi"
  | "grok"
  | "omp"
  | "opencode"
  | "agy"
  | "qoder"
  | "qoder-cn"
  | "dsh"
  | "codebuddy"
  | "pi";

/** Backend source ids; the UI only renders them (`mcp.source.<id>`). */
export type McpConfigSource =
  | "claude_user"
  | "claude_local"
  | "claude_project"
  | "codex_user"
  | "codex_project"
  | "kimi_user"
  | "kimi_local"
  | "kimi_project"
  | "grok_user"
  | "grok_project"
  | "omp_user"
  | "omp_project"
  | "opencode_user"
  | "opencode_project"
  | "agy_user"
  | "agy_project"
  | "qoder_user"
  | "qoder_local"
  | "qoder_project"
  | "qoder_cn_user"
  | "qoder_cn_local"
  | "qoder_cn_project"
  | "codebuddy_user"
  | "codebuddy_local"
  | "codebuddy_project"
  | "dsh_profile";

/** native（原生支持）/ plugin（由插件提供）/ none（不内置 MCP）。 */
export type McpEngineSupport = "native" | "plugin" | "none";

/** A file this page reads for the engine, whether or not it exists yet. */
export interface McpSourceInfo {
  source: McpConfigSource;
  path: string;
  exists: boolean;
}

export interface McpConfigEntry {
  /** Backend-generated id (`source:name`); the UI only echoes it back. */
  id: string;
  engine: McpEngineId;
  name: string;
  source: McpConfigSource;
  scope: "user" | "project";
  /** The config file lives inside the workspace directory, so a cloned repo
   *  can ship it: never auto-probed, and a manual probe asks first
   *  (probe-confirm.ts). `claude_local` is project-scoped but sits in the
   *  user's own ~/.claude.json, so it is false there. */
  workspaceFile: boolean;
  path: string;
  format: "json" | "toml" | "yaml";
  enabled: boolean;
  transport: string | null;
  command: string | null;
  argsCount: number;
  /** Redacted by the backend (userinfo + sensitive query values). */
  url: string | null;
  envKeys: string[];
  headerKeys: string[];
  writable: boolean;
  readonlyReason: string | null;
  /** Localizable reason code (`mcp.readonlyReason.<code>`); absent on older
   *  sources that still ship a literal reason string. */
  readonlyReasonCode?: string | null;
  /** Content hash at read time; a mismatch on write means an external edit. */
  version: string;
  /** 启动方式：随会话启动（默认）/ 首次调用时才启动（`--mcp-lazy` 代理）。
   *  只存 ccgui 自己的设置，不写 CLI 配置。 */
  launchMode?: McpLaunchMode;
  /** 不能按需启动的原因码（`mcp.launch.unsupported.<code>`）；null = 可选。 */
  launchModeUnsupported?: string | null;
}

export type McpLaunchMode = "eager" | "onDemand";

export interface McpSourceError {
  source: string;
  path: string;
  message: string;
}

export interface McpConfigSection {
  entries: McpConfigEntry[];
  errors: McpSourceError[];
}

export type McpRuntimeStatus =
  | "ready"
  | "no_session"
  | "session_ended"
  | "unsupported"
  | "unavailable";

export interface McpRuntimeEntry {
  name: string;
  status: string | null;
  builtin: boolean;
  toolNames: string[];
  resourcesCount: number;
  templatesCount: number;
}

export interface McpRuntimeSection {
  status: McpRuntimeStatus;
  reason: string | null;
  workspace: string | null;
  sessionId: string | null;
  collectedAt: number | null;
  entries: McpRuntimeEntry[];
}

export interface McpEngineInventory {
  id: McpEngineId;
  available: boolean;
  support: McpEngineSupport;
  /** Sources this page reads (missing files included). */
  sources: McpSourceInfo[];
  config: McpConfigSection;
  runtime: McpRuntimeSection;
}

export interface McpInventory {
  engines: McpEngineInventory[];
  collectedAt: number;
}

export type McpErrorCode =
  | "readonly"
  | "conflict"
  | "not_found"
  | "format"
  | "permission"
  | "invalid_input"
  | "unsupported"
  | "internal";

/** 「本应用检测」的连接结果：与 CLI 会话上报的运行时状态分开表达。 */
export type McpProbeStatus = "connected" | "needs_auth" | "failed" | "unsupported";

/** What a probe would run (`mcp_probe_plan`), shown before probing a
 *  workspace server. Env / header values are never included, only keys; the
 *  URL is redacted and `${ENV}` is left unexpanded. */
export interface McpProbePlan {
  kind: "stdio" | "http" | "unknown";
  command: string | null;
  args: string[];
  cwd: string | null;
  envKeys: string[];
  url: string | null;
  headerKeys: string[];
  /** Hash of the full target; the backend runs a workspace server only
   *  when the probe carries the fingerprint of the plan the user saw. */
  fingerprint: string;
}

export interface McpProbeResult {
  status: McpProbeStatus;
  message: string | null;
  /** 工具名（最多 40 个，详情列表用）。 */
  tools: string[];
  /** `tools/list` 声明的工具总数：数量展示用它，不受列表截断影响。 */
  toolCount: number;
  serverName: string | null;
  protocolVersion: string | null;
  elapsedMs: number;
}

/** 一次检测的展示状态：结果 + 采集时间 + 对应的配置版本。 */
export interface McpProbeState {
  result: McpProbeResult;
  checkedAt: number;
  /** 配置内容的哈希；外部改了配置就把旧结果当过期丢掉。 */
  version: string;
}

/** 推荐 MCP 的目标状态（`mcp/catalog.rs`）：available 可添加 / installed 已有同一个包 /
 *  conflict 同名服务已存在（不覆盖）/ missing_config Claude 配置文件还不存在 /
 *  unreadable 配置文件读不了（`message` 给原因）。 */
export type McpCatalogStatus =
  | "available"
  | "installed"
  | "conflict"
  | "missing_config"
  | "unreadable";

/** 一个推荐条目对一个可写目标（目前只有 Claude / Codex 用户级配置）。 */
export interface McpCatalogTarget {
  engine: McpEngineId;
  source: McpConfigSource;
  /** 会写入的文件。 */
  path: string;
  status: McpCatalogStatus;
  /** 将写入的内容，与实际写入同一份生成逻辑。 */
  snippet: string;
  message?: string;
}

/** 推荐 MCP 条目：后端固定版本的清单，界面只展示、按 id 请求添加。 */
export interface McpCatalogEntry {
  /** 也是写进配置的服务名。 */
  id: string;
  package: string;
  version: string;
  /** 本机需要的运行器：node（npx）/ uv（uvx）。 */
  runtime: "node" | "uv";
  homepage: string;
  license: string;
  /** network | files | browser */
  needs: string[];
  command: string;
  args: string[];
  targets: McpCatalogTarget[];
}

// ===== 「全部引擎」视图（`mcp/hub`）=====

/** 一个用户级来源能否在「全部引擎」视图里写入（同步目标 / 添加 / 移除）。 */
export interface McpHubTarget {
  engine: McpEngineId;
  source: McpConfigSource;
  path: string;
  exists: boolean;
  writable: boolean;
  /** 不能写入的原因码（`mcpHub.reason.<code>`）。 */
  reasonCode?: string;
  /** 可写目标承载的传输方式（stdio / http / sse / ws）。 */
  transports: string[];
}

/** 一台服务在某个引擎用户级配置里的那一条（值不出后端：只有键名与脱敏地址）。 */
export interface McpHubPresence {
  engine: McpEngineId;
  source: McpConfigSource;
  path: string;
  transport: "stdio" | "http" | "sse" | "ws" | "unknown";
  /** 解析失败的原因码（`mcpHub.invalid.<code>`）；这样的条目不能当同步来源。 */
  invalid?: string;
  command: string | null;
  argsCount: number;
  url: string | null;
  envKeys: string[];
  headerKeys: string[];
  /** 定义指纹（不可逆哈希）；移除时后端回读比对。 */
  fingerprint?: string;
  removable: boolean;
}

export interface McpHubServer {
  name: string;
  presences: McpHubPresence[];
  /** 各引擎里的同名定义一致。 */
  consistent: boolean;
}

export interface McpHubList {
  servers: McpHubServer[];
  targets: McpHubTarget[];
  errors: McpSourceError[];
}

export interface McpHubPair {
  key: string;
  value: string;
}

/** 「添加 MCP」表单里的定义。 */
export interface McpHubDraft {
  transport: "stdio" | "http" | "sse";
  command?: string | null;
  args?: string[];
  env?: McpHubPair[];
  url?: string | null;
  headers?: McpHubPair[];
}

/** 确认框里的一项：值已打码（纯 `${VAR}` 引用原样显示）。 */
export interface McpHubMasked {
  key: string;
  value: string;
  masked: boolean;
}

export type McpHubTargetStatus =
  | "available"
  | "same"
  | "conflict"
  | "unsupported_transport"
  | "readonly"
  | "missing_config"
  | "unreadable"
  | "is_source";

export interface McpHubPlanTarget {
  engine: McpEngineId;
  source: McpConfigSource;
  path: string;
  status: McpHubTargetStatus;
  /** 将写入的片段（值已打码）。 */
  snippet?: string;
  /** 目标格式承载不了、不会写进去的字段。 */
  dropped: string[];
  message?: string;
}

/** 同步 / 添加前的确认内容（`mcp_hub_plan`），不写任何东西。 */
export interface McpHubPlan {
  name: string;
  fromSource?: McpConfigSource;
  fromEngine?: McpEngineId;
  transport: string;
  command: string | null;
  args: string[];
  cwd: string | null;
  /** 已脱敏。 */
  url: string | null;
  env: McpHubMasked[];
  headers: McpHubMasked[];
  hasVarRefs: boolean;
  /** 写入时后端重新计算比对；定义变了就拒绝。 */
  specFingerprint: string;
  targets: McpHubPlanTarget[];
}

export interface McpHubApplyOutcome {
  engine: McpEngineId;
  source: McpConfigSource;
  ok: boolean;
  code?: McpErrorCode;
  message?: string;
}
