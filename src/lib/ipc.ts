// Transport picks Tauri IPC natively and the web-access WS bridge in browsers.
import { invoke, listen } from "./transport";
import type { NativePerformanceDiagnostics } from "./performance-types";
import { withGrantRetry } from "./grant";

// Async Tauri commands can start out of call order. Preserve the caller's
// order only where an older write would otherwise overwrite a newer choice.
// Other resources and read commands remain independent.
const persistenceTails = new Map<string, Promise<unknown>>();

function invokePersisted<T>(
  key: string,
  command: string,
  args?: Record<string, unknown>,
): Promise<T> {
  const previous = persistenceTails.get(key) ?? Promise.resolve();
  const result = previous.then(
    () => invoke<T>(command, args),
    () => invoke<T>(command, args),
  );
  // A failed request rejects its own caller, not every later write. Remove
  // the tail once idle so session/plugin keys do not accumulate indefinitely.
  const settled = result.then(
    () => undefined,
    () => undefined,
  );
  persistenceTails.set(key, settled);
  void settled.then(() => {
    if (persistenceTails.get(key) === settled) persistenceTails.delete(key);
  });
  return result;
}

// ==================== Shared types (mirror Rust serde camelCase) ====================

export interface SessionMeta {
  engine: string;
  sessionId: string;
  workspacePath: string;
  filePath: string;
  fileSize: number;
  fileMtimeMs: number;
  title: string;
  preview: string;
  createdAt: number | null;
  updatedAt: number | null;
  messageCount: number;
  pinned: boolean;
  customTitle: string | null;
  /** Model this app last sent for the session ("provider/model"), absent when
   * it never sent one — see ipc.rememberSessionModel. */
  model?: string | null;
  /** Reasoning effort this app last sent for the session, absent when it never
   *  recorded one — see ipc.rememberSessionEffort. */
  effort?: string | null;
  /** No local transcript (plugin session source, e.g. a WSL distro CLI):
   *  history replay routes through load_remote_session_page instead. */
  remote?: boolean;
  /** Absolute path of the transcript inside the distro (remote rows only). */
  remotePath?: string;
  /** In-app channel this session last ran. Spawn injects that channel's env;
   * native CLI files stay official. Absent until a send remembers one. */
  provider?: string | null;
}

export type TodoStatus = "pending" | "active" | "complete" | "blocked" | "dropped";

export interface TodoItem {
  id?: string | null;
  content: string;
  status: TodoStatus;
  phase?: string | null;
  reason?: string | null;
  detail?: string | null;
}

/** One entry of a todo payload. A patch entry may leave `status` out: the
 *  update did not set one (a TaskUpdate that only renames), so the item
 *  keeps its current status. */
export type TodoPayloadItem = Omit<TodoItem, "status"> & { status?: TodoStatus };

/** Todo-list payload on todo-class tool rows: replace = full snapshot,
 * otherwise a patch matched by id, then content (status "dropped" removes). */
export interface TodosPayload {
  items: TodoPayloadItem[];
  replace: boolean;
}

/** One AskUserQuestion question as the CLI emits it (control protocol). */
export interface QuestionSpec {
  question: string;
  header: string;
  multiSelect?: boolean;
  allowOther?: boolean;
  options: { label: string; description?: string; preview?: string }[];
}

export const AGENT_STATUS_ROLE = "__agent_status__";

export interface Message {
  seq: number;
  role: string; // "user" | "assistant" | "tool" | "thinking" | internal tags
  text: string;
  /** Target file of a tool call (read/edit/write/...); renders as a file chip. */
  path?: string | null;
  /** Full tool-call arguments; shown in the expandable tool-call panel. */
  args?: unknown;
  /** Tool execution result/output; shown in the tool panel. */
  result?: unknown;
  /** The engine's id for this tool call, when it reported one. Runtime-only:
   *  a live result patch pairs to its call on this, so parallel calls of one
   *  tool (four `TaskCreate` in a batch) each settle their own row. History
   *  rows do not carry it — the backend pairs results by id while folding. */
  toolCallId?: string;
  todos?: TodosPayload;
  ts: string | null;
  usage?: unknown;
  model?: string | null;
  /** Reasoning effort level ("low" | "medium" | "high" | "xhigh" | "max" | "ultra") */
  effort?: string | null;
  /** Requested vs served model/effort recorded when the turn settled (see
   *  the response check in the tail indicator). Runtime-only: the CLI
   *  transcript does not carry it, so a reloaded session shows no badge. */
  responseCheck?: {
    requested: {
      model: string | null;
      effort: string | null;
      comparisonModel?: string | null;
    };
    served: { model: string | null; effort: string | null };
    reportsServed?: boolean;
  } | null;
  /** Turn duration in milliseconds (measured from prompt send to turn completion) */
  durationMs?: number | null;
  /** True while the row belongs to the in-flight stream and may still grow. */
  live?: boolean;
  /** Permission-denial card state (role "grant"): the CLI denied a tool call
   * targeting `path`; pending until the user answers the card. `dir` is the
   * directory a grant would cover (grant_scope preview). `toolUseId` is the
   * denied call, which matches a denial's mid-turn and result-line copies.
   * Grant rows are ephemeral UI — they are not part of the CLI's session
   * history. */
  grant?: {
    status: "pending" | "granted" | "declined";
    dir?: string | null;
    toolUseId?: string | null;
  };
  /** AskUserQuestion card state (role "question"): the CLI parked the ask on
   * the control protocol; `pending` until the user picks or skips. `runId`
   * routes the answer to the process, `requestId` to the ask itself. These
   * rows are ephemeral UI — not part of the CLI's session history. */
  question?: {
    requestId: string;
    runId: string;
    toolUseId?: string | null;
    questions: QuestionSpec[];
    permission?: {
      toolName: string;
      input?: Record<string, unknown>;
      /** Rules an "always allow" answer would save (e.g. `Bash(cat:*)`); absent when nothing is rememberable. */
      alwaysRules?: string[];
      /** Settled with "always allow": the rules were saved. */
      remembered?: boolean;
      /** A turn-scoped grant applies until the current turn ends. */
      scope?: "turn";
    };
    status: "pending" | "answered" | "dismissed" | "cancelled";
    answers?: Record<string, string | string[]>;
  };
  /** Image attachments: data URLs render directly, absolute paths load via readFile. */
  images?: string[];
}

export interface SessionPage {
  messages: Message[];
  nextBefore: number | null;
  /** Delegation metadata before this page, restored from the session file. */
  subagentHistory: Message[];
  /** Newest usage before this page, present only when no row on the page
   *  carries one (the byte budget can cut a page to a single large row). */
  latestUsage?: unknown;
}

/** What the next request of a conversation weighs (history/request_size.rs). */
export interface RequestSize {
  bytes: number;
  images: number;
  /** The images' share of `bytes`. */
  imageBytes: number;
}

/** Complete native source, or an editable native-record view for database CLIs. */
export interface SessionFileDocument {
  path: string;
  name: string;
  text: string;
  version: string;
}

export interface Workspace {
  id: string;
  path: string;
  name: string;
  lastOpenedAt: number | null;
  sortOrder: number | null;
  pinned?: boolean;
  /** Sidebar group id (工作区分组); null = ungrouped. */
  groupId: string | null;
  /** "worktree" = git worktree child under its parent workspace row;
   *  undefined = ordinary workspace. */
  kind?: "worktree";
  /** Parent workspace id; only set when kind="worktree". */
  parentId?: string;
  /** Opaque per-workspace metadata written by host-capability callers
   *  (e.g. { wsl: { hostId, distro } } from the wsl plugin); absent for
   *  ordinary directories. */
  meta?: Record<string, unknown>;
}

/** meta.worktree：worktree 子工作区的自描述（分支/来源 PR），由宿主在
 *  创建时写入，侧栏徽标与删除流程读取。 */
export interface WorktreeMeta {
  branch: string;
  baseRef?: string;
  prNumber?: number;
  prTitle?: string;
  prUrl?: string;
}

/** Reads meta.worktree with a shape check; null for ordinary workspaces or
 *  foreign/malformed meta (plugin-owned shapes are not our business). */
export function worktreeMetaOf(workspace: Workspace): WorktreeMeta | null {
  const raw = workspace.meta?.worktree;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const branch = (raw as Record<string, unknown>).branch;
  if (typeof branch !== "string" || branch.trim() === "") return null;
  return raw as unknown as WorktreeMeta;
}

export interface WorktreeInfo {
  path: string;
  branch: string | null;
  head: string;
  isMain: boolean;
  locked: boolean;
  lockReason?: string;
  /** git 判定目录已丢失（porcelain 的 prunable 属性）。 */
  prunable: boolean;
}

export interface WorktreeCreateArgs {
  repoPath: string;
  parentWorkspaceId: string;
  branch: string;
  worktreePath: string;
  baseRef: string | null;
  prNumber: number | null;
  prTitle: string | null;
  prUrl: string | null;
  existingBranch: boolean;
  /** 从主目录复制到新 worktree 的本地文件（如 .env），用户在对话框里设定；只复制不执行。 */
  copyFiles?: string[];
}

/** git_worktree_create 的阶段事件载荷（"worktree://create-progress"）。 */
export type WorktreeCreateStage =
  | "validate"
  | "fetch"
  | "add"
  | "copy"
  | "register"
  | "done"
  | "failed"
  | "canceled";

export type WorktreeErrorKind =
  | "not_a_repo"
  | "repo_open_failed"
  | "invalid_branch"
  | "branch_not_found"
  | "branch_exists"
  | "branch_checked_out"
  | "dir_exists"
  | "pr_not_found"
  | "fetch_failed"
  | "base_not_found"
  | "add_failed"
  | "register_failed"
  | "sparse_checkout_empty"
  | "invalid_args"
  | "unknown";

export interface WorktreeCreateProgress {
  creationId: string;
  stage: WorktreeCreateStage;
  message?: string;
  errorKind?: WorktreeErrorKind;
  error?: string;
}

export interface WorktreeRemoveResult {
  orphanDirectory: boolean;
  branchDeleted: boolean;
  branchKeptReason?: "checked_out_elsewhere" | "unknown";
}

export interface PrPreview {
  number: number;
  /** "owner/repo" on GitHub. */
  repo: string;
  /** true = gh CLI 不可用/失败，仅 PR 号可确认。 */
  degraded: boolean;
  title?: string;
  author?: string;
  additions?: number;
  deletions?: number;
  state?: string;
  branchConflict: boolean;
  dirConflict: boolean;
}

export interface EngineInfo {
  id: string;
  available: boolean;
  /** False when the user disabled this CLI in settings — hidden from the
   * picker and history lists; running sessions are unaffected. */
  enabled: boolean;
  supportsImages: boolean;
  supportsEffort?: boolean;
  /** Whether the engine can mount the app's computer-use driver (an MCP
   *  server it accepts at launch). The composer's `/ccgui-cua` refuses on
   *  engines that answer false instead of sending a text-only turn. */
  supportsComputerUse?: boolean;
  /** Whether the engine can mount the per-bot memory tool. False means the
   *  session still gets MEMORY/USER injected, but the prompt omits the
   *  记忆使用说明 (it would instruct a tool that does not exist). */
  supportsMemory?: boolean;
  /** Whether a conversation with 「让 Agent 使用浏览器」 on can send on this
   *  engine (it must mount the app's browser MCP server for one launch). */
  supportsBrowserUse?: boolean;
  /** Permission modes the engine honors at spawn ("auto" | "smart" | "manual" |
   * "plan" | "bypass"); the composer picker greys out the rest. */
  permissions: string[];
  /** 引擎能否兑现逐次调用的工具白名单（任务工作台只读节点）；
   *  不支持的引擎会被工作台阻止运行只读节点。 */
  supportsToolConstraints?: boolean;
  /** 计划审批能力；旧后端/旧记录缺省视为不可用之外的既有行为。 */
  plan?: PlanApprovalInfo;
}
/** 计划预览与人工审批能力（后端 Engine.plan_approval）：
 *  typed = 审批主干已接通；legacy = 引擎原生计划入口（不经主干）；
 *  unavailable = 显式计划请求将被受控拒绝，UI 不得提供可点的计划入口。 */
export type PlanApprovalInfo =
  | {
      kind: "typed";
      reviewKind: PlanReviewKind;
      evidence: string;
      limitations: string;
    }
  | { kind: "legacy" }
  | { kind: "unavailable"; reason: string };

/** 两种原生生命周期：native_request = 原生请求真实暂停等待回答；
 *  next_turn = 计划轮次结束后客户端仲裁，批准 = 原子创建一次执行 turn。 */
export type PlanReviewKind = "native_request" | "next_turn";

export type PlanReviewStatus =
  | "draft"
  | "awaiting_review"
  | "submitting"
  | "approved"
  | "changes_requested"
  | "deferred"
  | "cancelled"
  | "expired"
  | "superseded";

export type PlanExecutionStatus =
  | "not_started"
  | "starting"
  | "running"
  | "completed"
  | "failed"
  | "unknown";

/** 计划审批记录（审批事实源在后端；前端 localStorage 不是权威）。 */
export interface PlanReview {
  planId: string;
  engine: string;
  sessionId: string;
  workspacePath: string;
  runId: string | null;
  revision: number;
  title: string;
  /** 用户看到并复制的最终 Markdown，与原生最终正文逐字一致。 */
  content: string;
  contentHash: string;
  /** false = 草稿/来源不确定：批准按钮必须保持不可用。 */
  complete: boolean;
  reviewKind: PlanReviewKind;
  nativePlanId: string | null;
  /** 批准将沿用的执行权限快照；批准不得改变它。 */
  execPermission: string;
  status: PlanReviewStatus;
  execution: PlanExecutionStatus;
  decision?: unknown;
  decisionIntentAt: number | null;
  appliedAt: number | null;
  createdAt: number;
  updatedAt: number;
  supersededBy: number | null;
}

/** 决策只提交 planId + expectedRevision + decision + 可选反馈；
 *  原生 RPC 方法、路径与审批 token 永不离开后端。 */
export type PlanReviewDecision = "approve" | "request_changes" | "defer";

export type PlanRespondOutcome =
  | { outcome: "applied"; review: PlanReview }
  | { outcome: "conflict"; review: PlanReview };
export interface ComputerUsePermissionStatus {
  accessibility: boolean;
  screenRecording: boolean;
  /** False on platforms with no OS-level grant flow (Windows/Linux): the UI
   *  shows "no permission needed" instead of un-granted rows. */
  osPermissionsRequired: boolean;
}

/** One entry of an engine's model catalog (`--list-models` probe). */
export interface EngineModel {
  /** Selector passed to `--model` ("provider/model"). */
  id: string;
  /** Display name when the catalog carries one. */
  name?: string | null;
  /** Secondary line under the name (e.g. "Custom Opus model"). */
  description?: string | null;
  provider: string;
  /** Context window tokens when the catalog reports one. */
  contextWindow?: number | null;
}

/** An engine's model catalog plus how much trust the list deserves. */
export interface EngineCatalog {
  models: EngineModel[];
  /**
   * True when `models` is exactly what the CLI's model flag resolves
   * (config/registry/binary-derived): a stored pick outside it cannot
   * run and should reset to the leading entry. False for relay-probed
   * lists (claude), which may be partial.
   */
  authoritative: boolean;
  /**
   * True for a remote workspace (WSL distro) catalog: the local provider
   * channel and custom models are NOT runnable there, so the picker must
   * not merge them — only `models` is selectable.
   */
  remote?: boolean;
}

export interface SendResult {
  runId: string;
  sessionId: string | null;
}

/** One command or agent an engine runs beside the conversation. */
export interface BackgroundTask {
  /** The engine's own handle; unique within its run. */
  id: string;
  kind: "command" | "agent" | "other";
  /** The model's description; empty when the engine reported none. */
  title: string;
  command?: string;
  /** Unix ms. */
  startedAt: number;
}

/** One run's background work, always the complete list. */
export interface BackgroundWork {
  runId: string;
  engine: string;
  sessionId: string | null;
  tasks: BackgroundTask[];
}

/** A conversation whose turn was cut off when the app last went away. */
export interface UnfinishedTurn {
  engine: string;
  sessionId: string;
  /** Unix ms of that turn's start. */
  startedAt: number;
}

/** A Codex goal: what a conversation keeps working on, turn after turn. */
export interface CodexGoal {
  objective: string;
  /** Codex's own word: active, paused, blocked, usageLimited, budgetLimited or
   *  complete. */
  status: string;
  /** Null = no limit. */
  tokenBudget: number | null;
  tokensUsed: number;
  timeUsedSeconds: number;
  /** Turns spent on it so far. */
  rounds: number;
  /** Why the app paused a goal nobody asked it to pause. */
  pausedBy?: "message" | "idle" | "failed";
  /** Tells a new goal of the same conversation from the one before. */
  createdAt: number;
}

export interface SessionCodexGoal extends CodexGoal {
  sessionId: string;
  /** The run that has the conversation open right now. */
  runId?: string;
}

/** What a send does with the conversation's goal, instead of saying something. */
export type CodexGoalRun =
  | { action: "start"; objective: string; tokenBudget?: number | null }
  | { action: "resume" };

/** A change that needs no run of its own. An objective of null stays as it is;
 *  a tokenBudget of null lifts the limit. */
export type CodexGoalChange =
  | { action: "pause" | "resume" | "clear" }
  | { action: "edit"; objective: string | null; tokenBudget: number | null };

/** 会话分叉：`fork_session` 的返回。命令返回时分叉会话**已经落盘**（前缀转录本
 *  写好 + `sessions` 行登记完成），前端直接按 `targetSessionId` 打开即可。 */
export interface ForkPlan {
  sourceSessionId: string;
  sourceEngine: string;
  /** 为分支分配的新会话 id（UUIDv4）。 */
  targetSessionId: string;
  /** 分叉点是否在来源末尾（完整轮次边界）。 */
  atTip: boolean;
  /** 分支保留的源记录条数（`usize::MAX` = 保留整个文件）。 */
  keepRecords?: number;
  sourceTitle: string;
  /** 来源会话所属工作区。分支的 `sessions` 行是**按这个**写的，所以页签也必须
   *  用它打开：否则两者不一致时，分支首轮会以别的工作区为 cwd 启动，
   *  而引擎按 cwd 解析转录本，`--resume` 可能找不到分支文件。
   *  可选是为了兼容旧后端（缺省时回退到调用方工作区）。 */
  workspacePath?: string;
  /** 已降级、但分支仍算成功的项：`model` / `effort` / `provider`。
   *  缺省或空数组表示全部继承成功。后端返回的是**稳定代码**，文案由前端 i18n 拼。 */
  degraded?: string[];
}

export interface ProviderSection {
  providers: Record<string, unknown>;
  current: string | null;
  /** Provider parked when the engine was disabled via the enable switch. */
  disabledFrom?: string | null;
}
/** Result of `fetch_provider_models`: model ids plus the candidate URL that
 *  answered (a derivation of the channel's base URL). */
export interface ProviderModelList {
  models: string[];
  endpoint: string;
}

/** What one 网络检查 found (network_check.rs `Outcome`). */
export type NetworkCheckOutcome =
  | "ok"
  | "unknown_target"
  | "proxy_unreachable"
  | "dns"
  | "connect"
  | "tls"
  | "timeout"
  | "error";

/** One 网络检查 (network_check.rs `NetworkCheck`). */
export interface NetworkCheckResult {
  outcome: NetworkCheckOutcome;
  /** `host[:port]` of the request address checked; null when it could not be determined. */
  target: string | null;
  /** Where the address came from; null with `target`. */
  targetSource: "channel" | "env" | "cli_config" | "default" | null;
  /** Proxy on the route, `scheme://host:port` without credentials; null = direct. */
  proxy: string | null;
  /** Whether the proxy's port accepted a connection; null without a proxy. */
  proxyReachable: boolean | null;
  /** HTTP status the target answered with (null through a SOCKS proxy). */
  status: number | null;
  elapsedMs: number | null;
  /** Why it failed, shortened; never carries credentials. */
  detail: string | null;
}

export interface WorkspaceGroup {
  id: string;
  name: string;
  sortOrder?: number | null;
  /** Legacy "clone copies" folder, preserved on import round-trips. */
  copiesFolder?: string | null;
}

/** One registered workspace's Claude Code "always allow" rules: the strings
 *  in `.claude/settings.local.json` → `permissions.allow`
 *  (`claude_allow_rules.rs`). `version` is the file's content hash, sent back
 *  on revoke so a file changed in the meantime is never overwritten. */
export interface ClaudeAllowRules {
  /** The workspace path exactly as registered; pass it back unchanged. */
  workspace: string;
  path: string;
  exists: boolean;
  rules: string[];
  version: string;
  /** Read failure code: too_large | not_file | read | encoding | format. */
  error?: string;
}

/** Rejection payload of `claude_allow_rules_revoke`:
 *  conflict | not_found | format | invalid | internal. */
export interface ClaudeAllowRulesError {
  code: string;
  message: string;
}

export interface CliConfig {
  claude: ProviderSection;
  kimi: ProviderSection;
  grok: ProviderSection;
  codex: ProviderSection;
  pi: ProviderSection;
  omp: ProviderSection;
  dsh: ProviderSection;
  agy: ProviderSection;
  opencode: ProviderSection;
  qoder: ProviderSection;
  "qoder-cn": ProviderSection;
  minimax: ProviderSection;
  codebuddy: ProviderSection;
}

export interface AppSettings {
  theme: string;
  /** Windows 标题栏样式："native" | "mac"（仿 mac 自绘标题栏）。仅 Windows 生效，
   *  改动需重启应用；macOS 恒为系统原生红绿灯。 */
  titlebar: string;
  /** Sidebar workspace groups (工作区二级分类), ordered by sortOrder then name.
   *  The assignment lives on each workspace (`Workspace.groupId`). */
  workspaceGroups: WorkspaceGroup[];
  /** Workspace id -> sidebar display alias; absent = show the folder name. */
  workspaceAliases: Record<string, string>;
  workspaceDefaultEngines?: Record<string, string>;
  /** Ids of workspaces hidden into the sidebar's collapsible 已归档 section. */
  archivedWorkspaces: string[];
  language: string;
  claudeBin: string | null;
  kimiBin: string | null;
  grokBin: string | null;
  codexBin: string | null;
  piBin: string | null;
  ompBin: string | null;
  dshBin: string | null;
  agyBin: string | null;
  opencodeBin: string | null;
  qoderBin: string | null;
  qoderCnBin: string | null;
  minimaxBin: string | null;
  codebuddyBin: string | null;
  defaultModels: Record<string, string>;
  /** Per-engine user-added custom model ids (设置 → CLI → 自定义模型). */
  customModels: Record<string, string[]>;
  defaultEfforts: Record<string, string>;
  ompOpenaiServiceTier?: "default" | "priority" | null;
  /** Codex Fast override; null preserves ~/.codex/config.toml. */
  codexServiceTier?: "default" | "priority" | null;
  /** Codex config/session home (`CODEX_HOME`); null uses ~/.codex. */
  codexHome?: string | null;
  /** Max sessions listed per workspace in the sidebar (default 5). */
  sidebarThreadLimit: number;
  /** UI font: empty/system = bundled default, custom = uploaded fontFile,
   *  otherwise a CSS font-family list of locally available fonts. */
  fontFamily: string;
  /** Absolute path of the uploaded UI font file (设置 → 外观). */
  fontFile: string;
  /** Base UI font size in px; layout spacing stays unchanged. */
  uiFontSize: number;
  contentFontSize: number;
  codeFontSize: number;
  /** standard / medium / bold: relative to each text style. */
  uiFontWeight: string;
  /** Code font for chat, editors, diffs and terminal; same value semantics as fontFamily. */
  codeFontFamily: string;
  /** Absolute path of the uploaded code font file. */
  codeFontFile: string;
  /** Composer send gesture: "enter" (Enter sends) or "cmdEnter" (⌘/Ctrl+Enter sends). */
  composerSendShortcut: string;
  /** Keyboard shortcuts (快捷键), format "cmd+ctrl+alt+shift+key" lowercase;
   *  null = unbound. Defaults live in src/features/shortcuts/actions.ts;
   *  interruptShortcut null = platform default (mac ctrl+c, win ctrl+shift+c). */
  newSessionShortcut?: string | null;
  nextAttentionShortcut?: string | null;
  interruptShortcut?: string | null;
  commandPaletteShortcut?: string | null;
  sidebarSearchShortcut?: string | null;
  chatSearchShortcut?: string | null;
  sideChatShortcut?: string | null;
  shortcutsGuideShortcut?: string | null;
  closeTabShortcut?: string | null;
  toggleTerminalShortcut?: string | null;
  toggleSidebarShortcut?: string | null;
  toggleSidePanelShortcut?: string | null;
  saveFileShortcut?: string | null;
  openSettingsShortcut?: string | null;
  increaseUiScaleShortcut?: string | null;
  decreaseUiScaleShortcut?: string | null;
  resetUiScaleShortcut?: string | null;
  /** Thinking-process row behavior once its thinking settles: true/absent =
   *  auto-fold (default), false = stay expanded until the user folds it. */
  thinkingAutoCollapse?: boolean | null;
  /** 始终显示回复明细 (设置 → 通用 → 行为): false/absent = reveal on hover
   *  (default), true = keep per-reply metadata visible under completed replies. */
  alwaysShowReplyDetails?: boolean | null;
  /** System notifications master switch (设置 → 通用 → 行为 → 系统通知): true/absent = enabled (default). */
  notificationsEnabled?: boolean | null;
  notificationSoundEnabled?: boolean | null;
  /** Notify when conversation turn completes: true/absent = enabled (default). */
  notifyOnCompletion?: boolean | null;
  /** Notify on interactive questions/permission/plan review: true/absent = enabled (default). */
  notifyOnQuestion?: boolean | null;
  /** Notify when conversation turn is interrupted: true/absent = enabled (default). */
  notifyOnInterrupted?: boolean | null;
  /** Notify when conversation encounters an error: true/absent = enabled (default). */
  notifyOnError?: boolean | null;
  /** Only notify when app window/session is unfocused/background: true/absent = true (default). */
  notifyWhenUnfocusedOnly?: boolean | null;
  /** 无响应自动停止 (设置 → 通用 → 行为): minutes without any data from a
   *  turn that waits on the model before the desktop host stops it; 0 = never,
   *  absent = the default (stall-watch.ts). Frontend-only: the Rust struct has
   *  no field for it and keeps it in its flattened extras, which round-trip
   *  unknown non-string values untouched. */
  stallAutoStopMinutes?: number | null;
  /** 宽幕布 (设置 → 通用 → 外观): true = the chat content column fills its
   *  pane instead of the centered column (750px / 48rem by default). */
  chatWideLayout?: boolean | null;
  /** File tree entries Git ignores (设置 → 通用 → 行为): absent/false = listed
   *  and drawn faded, true = hidden from the tree. */
  fileTreeHideIgnored?: boolean | null;
  /** Hold off idle sleep while a conversation runs (设置 → 通用 → 行为):
   *  absent/false = the computer sleeps as usual. */
  keepAwakeWhileRunning?: boolean | null;
  /** Guess the next prompt after a turn (设置 → 通用 → 行为): absent/false =
   *  no; it costs one more request per turn. Claude Code and Codex only. */
  guessNextPrompt?: boolean | null;
  /** Beta entry points (设置 → 其他 → 内测功能): feature id -> enabled.
   *  Missing/false = the entry stays hidden (default off). */
  betaFeatures?: Record<string, boolean> | null;
  /** Terminal shell override; null/empty = auto-detect. */
  terminalShellPath: string | null;
  /** DSH host address (default "127.0.0.1"). */
  dshHost?: string | null;
  /** DSH host port (default 3080). */
  dshPort?: number | null;

  /** Auto-adopt-or-spawn the DSH host on app start (default true). */
  dshAutoStart?: boolean | null;
  /** Global network proxy switch; spawned children inherit the proxy env. */
  systemProxyEnabled: boolean;
  /** Proxy URL (http/https/socks5); null = unset. */
  systemProxyUrl: string | null;
  /** Always-on-top desktop pet switch; off by default. */
  petEnabled?: boolean;
  /** Selected pet package id. */
  petId?: string;
  /** Display scale of the desktop pet. */
  petScale?: number;
  /** Last desktop-pet position in logical desktop pixels. */
  petPosition?: { x: number; y: number } | null;
  /** 系统提示词注入 (设置 → 通用): user text appended after Claude Code's own
   *  system prompt via the claude CLI `--append-system-prompt` flag. Null/empty
   *  = flag omitted, behaviour unchanged. Only the claude engine honors it. */
  appendSystemPrompt?: string | null;
  /** 设置 → CLI 管理 → Claude Code「提交和 PR 不带 Claude 署名」：每次 Claude 发送的
   *  `--settings` 覆盖层带上 `attribution: { commit: "", pr: "" }`（有没有选渠道都
   *  生效），不改 `~/.claude/settings.json`。null / false = 关（默认）。 */
  claudeHideAttribution?: boolean | null;
  /** Require a pairing key before the bridge serves a browser. */
  webAuthEnabled?: boolean | null;
  /** 8-character pairing key, minted when the switch is turned on. */
  webAuthKey?: string | null;
  /** Relay worker base URL (设置 → 远程访问 → 外网访问); null = unset. */
  webRelayUrl?: string | null;
  /** Shared relay key; also the phone URL's path segment. */
  webRelayKey?: string | null;
  /** 无人值守 (设置 → 远程访问 → 外网访问): dial the relay at launch and keep
   *  redialing. Off/absent = the relay switch is session-only. */
  webRelayUnattended?: boolean | null;
  /** LAN web access auto-start on app launch (设置 → 远程访问 → 内网访问: 随应用自动开启). */
  webAccessAutoStart?: boolean | null;
  /** LAN web access fixed port (null/0 = auto). */
  webAccessPort?: number | null;
  /** LAN web access fixed auth token (null = auto generate & persist). */
  webAccessToken?: string | null;
  /** 设置 → 关于 → 使用统计 (null = on). Written only by
   *  `analyticsEnabledSet`; a full-object update leaving it unset keeps it. */
  analyticsEnabled?: boolean | null;
}

export interface DirEntry {
  name: string;
  isDir: boolean;
  size: number;
  mtimeMs: number;
  /** Git ignores this entry (`.gitignore` / info/exclude / global excludes,
   *  and `.git` itself; tracked content never is). Only set when `listDir`
   *  was asked with `gitIgnoreRoot`; absent = not ignored / not asked. */
  ignored?: boolean;
}

export interface FileContent {
  kind: "text" | "image" | "binary";
  text: string | null;
  dataUrl: string | null;
  truncated: boolean;
  encoding?: "utf-8" | "gbk" | null;
  bom?: boolean;
  decodeError?: boolean;
  lineEnding?: "lf" | "crlf" | "cr" | null;
  /** Served by a remote reader (e.g. WSL distro, features/files/remote-files):
   *  content is complete but writes are unsupported, so the editor stays
   *  read-only — distinct from `truncated`, which means partial content. */
  readOnly?: boolean;
}
/** Result of `duplicate_item` / `paste_item`: the created destination. */
export interface FileOpResult {
  path: string;
  isDir: boolean;
}

/** Result of `paste_clipboard_items`: what the OS clipboard's file list
 *  produced, plus the reason each rejected item stayed behind. */
export interface PasteClipboardResult {
  created: FileOpResult[];
  failed: string[];
}

/** Host-read OS file clipboard, including its native generation counter.
 *  The counter is null where no native file clipboard bridge exists. */
export interface ClipboardFileSnapshot {
  paths: string[];
  changeCount: number | null;
}

export interface SearchHit {
  path: string;
  line: number;
  text: string;
}
/** One render-safe snippet segment (`search_messages`): `marked` spans are
 *  the query match, everything else is plain message text. */
export interface SnippetPart {
  text: string;
  marked: boolean;
}

/** One message-content search hit: the best-matching message of a session. */
export interface MessageSearchHit {
  engine: string;
  sessionId: string;
  workspacePath: string;
  workspaceName: string | null;
  title: string;
  customTitle: string | null;
  updatedAt: number | null;
  role: string;
  snippet: SnippetPart[];
}

export interface MessageSearchPage {
  hits: MessageSearchHit[];
  hasMore: boolean;
  /** Sessions still awaiting (re)indexing at query time; >0 means the
   *  hit list can grow without the query changing. */
  pending: number;
  /** Time the query itself took, microseconds — snippet build included,
   *  bookkeeping counts excluded (see history/search.rs). The palette
   *  shows it as the search-speed line. */
  elapsedUs: number;
  /** Messages in the content index the query ran against. */
  totalMessages: number;
}
/** One entry of the workspace file index (`list_file_index`). */
export interface FileIndexEntry {
  /** Workspace-relative path, "/" separators. */
  rel: string;
  isDir: boolean;
}


/** What a `/` picker entry is. Commands (`.claude/commands/*.md`) and
 *  skills (`.claude/skills/<name>/SKILL.md`) share the picker but stay
 *  distinct: the menu keys icons/badges/section grouping off this field,
 *  and per-kind merging lets a command and a skill share a name. "app" is
 *  frontend-only: injected by the picker for ccgui's own intercepted
 *  commands (/new, /compact), never emitted by the backend catalog.
 *  "cli" is a name the engine advertised in `system/init` but that has no
 *  file under the scanned roots (built-in commands, plugin commands/skills,
 *  MCP prompts); the payload carries the name only. */
export type SlashEntryKind = "command" | "skill" | "app" | "cli";

/** A `/` picker entry (`list_slash_commands`): workspace entries shadow
 *  global ones of the same name and kind. */
export interface SlashCommandEntry {
  /** Slash-less name; commands join directory segments with `:`
   *  ("aimax:plan"), skills use the SKILL.md directory name. */
  name: string;
  description?: string | null;
  argumentHint?: string | null;
  /** "workspace" (project `.claude/`) or "global" (CLI home). */
  source: string;
  kind: SlashEntryKind;
}
/** Avatar of a bot: a generated "paper" look, an emoji glyph, or an uploaded
 *  image file name inside the bot's directory.
 *
 *  The generated look stores only what a user picks — one of nine fold
 *  silhouettes, one of sixteen expressions, and an HSL colour. The BoardUI
 *  avatar engine fills the rest of its config from its own defaults, so the
 *  stored shape stays small and survives engine upgrades. */
export interface BotAvatar {
  type: "generated" | "emoji" | "image";
  /** emoji glyph (type=emoji) or image file name inside the bot dir. */
  value?: string;
  /** Paper silhouette: slender | pocket | petal | flower | star | heart |
   *  cloud | diamond | shield. */
  foldShape?: string;
  /** Expression of the emotion wheel, e.g. neutral | happy | curious. */
  eyes?: string;
  hue?: number;
  saturation?: number;
  /** Custom lightness; presets leave it unset. */
  lightness?: number;
  /** @deprecated first-pass fields, folded into the ones above on read. */
  shape?: string;
  color?: string;
  face?: string;
}

/** Per-bot capability switches. `skills: ["*"]` means "every skill". */
export interface BotCapabilities {
  skills: string[];
  tools: string[];
  mcpServers: string[];
}

/** Where a bot's work runs. `direct` uses the app's own model config; the
 *  CLI kinds drive a subprocess and need a `cwd`. */
export interface BotRuntimeConfig {
  kind: "direct" | "claude-code" | "codex";
  model?: string | null;
  cwd?: string | null;
  extraArgs: string[];
  permissionMode: "ask" | "auto-safe" | "full";
}

/** Memory behaviour of one bot. `memoryCharLimit` bounds the bot's own
 *  MEMORY; the global USER profile has its own limit. */
export interface BotMemoryConfig {
  enabled: boolean;
  writeApproval: boolean;
  memoryCharLimit: number;
  reviewEnabled: boolean;
  reviewEveryNTurns: number;
}

/** A bot (`bot_list`): identity + SOUL + AGENTS + capabilities + runtime +
 *  memory, stored as `~/.ccgui-next/bots/<id>/{bot.json,SOUL.md,AGENTS.md}`.
 *  v1 agents (name + emoji + prompt) migrate into this shape with the prompt
 *  as `soul`. */
export interface BotConfig {
  id: string;
  /** `@`-mention handle; unique across bots. */
  slug: string;
  name: string;
  title?: string | null;
  description?: string | null;
  avatar: BotAvatar;
  /** 人格: how it talks (v1's agent prompt lands here). */
  soul: string;
  /** 工作规则: what it does and how. */
  instructions: string;
  capabilities: BotCapabilities;
  runtime: BotRuntimeConfig;
  memory: BotMemoryConfig;
  source: "custom" | "builtin";
  builtinId?: string | null;
  pinned: boolean;
  hidden: boolean;
  schemaVersion: number;
  createdAt: number;
  updatedAt: number;
}

// ---- Bot 团队（bot_team.rs，内测）：定时任务与 Bot 群聊 -----------------

export interface RoutineSchedule {
  kind: "interval" | "daily" | "weekly";
  /** interval：每隔多少分钟（5 ~ 10080）。 */
  everyMinutes?: number;
  /** daily / weekly：本地时间 HH:MM。 */
  time?: string;
  /** weekly：0=周日 … 6=周六。 */
  weekdays?: number[];
}

export interface BotRoutine {
  id: string;
  botId: string;
  name: string;
  prompt: string;
  schedule: RoutineSchedule;
  engine: string;
  workspacePath: string;
  model?: string | null;
  providerId?: string | null;
  enabled: boolean;
  missedPolicy: "skip" | "run_once";
  createdAt: number;
  updatedAt: number;
  /** 最近一次被认领的计划时刻（毫秒）；后端 claim 只接受更晚的时刻。 */
  lastSlotAt?: number | null;
  lastRunAt?: number | null;
  lastStatus?: "ok" | "error" | "cancelled" | null;
  lastError?: string | null;
}

export interface BotRoutineRun {
  id: string;
  routineId: string;
  botId: string;
  trigger: "schedule" | "manual" | "catchup";
  startedAt: number;
  finishedAt?: number | null;
  status: "running" | "ok" | "error" | "cancelled";
  output: string;
  error?: string | null;
  sessionId?: string | null;
  /** 收件箱已读；没有发现的运行保存时就记为已读（后端）。 */
  read?: boolean;
}

export interface BotGroup {
  id: string;
  name: string;
  memberBotIds: string[];
  engine: string;
  workspacePath: string;
  model?: string | null;
  providerId?: string | null;
  maxRounds: number;
  maxBotMessagesPerSend: number;
  /** 每个成员在本群的引擎会话 id（续接）。 */
  memberSessions: Record<string, string>;
  /** 有成员 @user 后为 true，用户下一次发言清除。 */
  needsUser: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface BotGroupMessage {
  id: string;
  groupId: string;
  /** "user" 或成员 bot id。 */
  author: string;
  text: string;
  createdAt: number;
  status?: "ok" | "error" | null;
}

export interface BotTeamState {
  routines: BotRoutine[];
  groups: BotGroup[];
}

/** bot_agent_start 的返回：后端按 Bot 权限与引擎决定的启动方案。 */
export interface BotTurnStarted {
  runId: string;
  sessionId: string | null;
  /** false = 这一档不续接会话（如 Codex 只读档），下次仍要带 Bot 提示词块。 */
  resumable: boolean;
  /** 这一轮是否挂了记忆工具。 */
  memory: boolean;
}

/** 一条持久记忆（memory/mcp.rs）。`target=user` 的条目全局共用、`botId` 为空；
 *  `target=memory` 的条目属于 `botId` 这一个 Bot。 */
export interface MemoryEntry {
  id: string;
  target: "memory" | "user";
  botId: string;
  content: string;
  /** `user` = 面板手动写入；`agent` = memory 工具写入；`review` = 后台复盘写入。 */
  source: "user" | "agent" | "review";
  createdAt: number;
  updatedAt: number;
}

/** 一个账本：条目 + 注入时实际占用的字符数（把每条渲染成 `- 内容` 行）。 */
export interface MemoryLedger {
  target: "memory" | "user";
  botId: string;
  entries: MemoryEntry[];
  used: number;
  limit: number;
}

/** 一条等待用户批准的写入（memory/pending.rs，启用「写入需要审批」时出现）。
 *  `content`/`oldText` 的必填组合与记忆工具一致：add 要 content，replace 两个
 *  都要，remove 只要 oldText。 */
export interface PendingMemoryWrite {
  id: string;
  op: "add" | "replace" | "remove";
  target: "memory" | "user";
  botId: string;
  content?: string;
  oldText?: string;
  /** 暂存时锁定的条目 id（replace/remove）。 */
  targetEntryId?: string;
  /** 暂存时目标条目的原文；审批时原文已变会拒绝执行。 */
  targetSnapshot?: string;
  /** `agent`（记忆工具）| `review`（后台复盘）。 */
  origin: "agent" | "review";
  createdAt: number;
}

/** `memory_pending_approve` 的结果：落盘/删除成功后的条目信息。 */
export interface MemoryWriteOutcome {
  kind: "applied";
  /** remove 成功时为 null。 */
  entry: MemoryEntry | null;
  created: boolean;
}

/** `memory_review` 的结果（Rust `ReviewOutcome`）。 */
export interface MemoryReviewOutcome {
  status: "applied" | "staged" | "empty" | "skipped" | "failed";
  applied: number;
  staged: number;
  /** 解析跳过或执行失败的条目数。 */
  failed: number;
  /** 跳过/失败的原因（`no_channel`、`busy` 或渠道错误原文）。 */
  message?: string;
  at: number;
}

/** `memory_list` 的返回值；没有选中 Bot 时 `memory` 为 null。 */
export interface MemoryView {
  memory: MemoryLedger | null;
  user: MemoryLedger;
  /** 等待用户批准的写入（这个 Bot 的 MEMORY + 全局 USER）。 */
  pending: PendingMemoryWrite[];
}

/** 记忆写入被退回的结构化原因（Rust `MemoryError`）。`code` 本地化用，
 *  `message` 是具体细节（安全扫描说明命中什么 / 超限的用量）。 */
export interface MemoryErrorPayload {
  code:
    | "bad_target"
    | "bad_scope"
    | "bad_op"
    | "db"
    | "empty"
    | "scan"
    | "limit"
    | "no_match"
    | "ambiguous"
    | "not_found"
    | "stale";
  message: string;
  kind?: "injection" | "secret" | "invisible";
  used?: number;
  limit?: number;
}

/** Partial update for `bot_update`: absent fields stay unchanged, `""`
 *  clears an optional text field. */
export type BotPatch = Partial<
  Pick<
    BotConfig,
    | "name"
    | "slug"
    | "title"
    | "description"
    | "avatar"
    | "soul"
    | "instructions"
    | "capabilities"
    | "runtime"
    | "memory"
    | "pinned"
    | "hidden"
  >
>;

/** Payload of `bot_create`. */
export interface BotCreateInput {
  name: string;
  title?: string;
  description?: string;
  avatar?: BotAvatar;
  soul?: string;
  instructions?: string;
  slug?: string;
  source?: "custom" | "builtin";
  builtinId?: string;
}

/** Provider block of the built-in agent catalog (`list_built_in_agents`). */
export interface BuiltInAgentProviderView {
  id: string;
  displayName: string;
  sourceUrl: string;
  sourceRevision: string;
  license: string;
}

/** One division (section) of the built-in catalog. `icon` is a lucide
 *  name, `color` a hex swatch used for badges. */
export interface BuiltInAgentDivisionView {
  id: string;
  order: number;
  icon: string;
  color: string;
  label: string;
  count: number;
  enabledCount: number;
}

/** One built-in catalog agent. `icon` is an emoji (null → fallback glyph). */
export interface BuiltInAgentView {
  id: string;
  divisionId: string;
  name: string;
  description: string;
  icon: string | null;
  enabled: boolean;
}

/** The full built-in catalog view (`list_built_in_agents`). */
export interface BuiltInAgentCatalogView {
  provider: BuiltInAgentProviderView;
  divisions: BuiltInAgentDivisionView[];
  agents: BuiltInAgentView[];
}

/** Full prompt of a built-in agent (`get_built_in_agent_prompt`). */
export interface BuiltInAgentPrompt {
  id: string;
  prompt: string;
  promptHash: string;
}

/** Send-time resolution of an enabled built-in agent
 *  (`resolve_enabled_built_in_agent`); fails when the agent is disabled. */
export interface ResolvedBuiltInAgent {
  id: string;
  name: string;
  icon: string | null;
  prompt: string;
  promptHash: string;
}

/** Where a custom prompt file lives: `<root>/.ccgui/prompts/` or the
 *  app-home `~/.ccgui-next/prompts/`. */
export type PromptScope = "workspace" | "global";

/** A custom prompt (`prompts_list`): one markdown file with `---`
 *  frontmatter (`description`, `argument-hint`); `name` is the filename
 *  stem, `path` the absolute file path. */
export interface CustomPromptEntry {
  name: string;
  path: string;
  description?: string;
  argumentHint?: string;
  content: string;
  scope: PromptScope;
}

/** Prompt directories for a workspace root (`prompts_dirs`). */
export interface PromptDirs {
  workspace: string;
  global: string;
}

export interface GitFileEntry {
  path: string;
  status: string;
  additions?: number;
  deletions?: number;
  /** False for whole directories (a nested repository or a linked worktree),
   *  submodules and staged rows: discarding never touches those. */
  discardable?: boolean;
}

export interface GitStatus {
  branch: string;
  /** Commits ahead of / behind the upstream; absent when there is none. */
  ahead?: number;
  behind?: number;
  staged: GitFileEntry[];
  unstaged: GitFileEntry[];
  untracked: GitFileEntry[];
}

/** Both sides of an image change as data URLs; a null side means the file
 *  does not exist in that revision (added / deleted). */
export interface GitImageDiff {
  old: string | null;
  new: string | null;
}

/** What a review covers besides the uncommitted changes: everything since the
 *  checkout left `base`, or one commit. The subject is only for labels. */
export type GitReviewScope =
  | { kind: "branch"; base: string }
  | { kind: "commit"; sha: string; subject: string };

/** One file a review scope changed. */
export interface GitScopeFile {
  /** Repository-relative; the new name of a renamed file. */
  path: string;
  changedLines: number;
  /** Null when it is too large to pass on. */
  patch: string | null;
}

export interface GitCommitInfo {
  sha: string;
  subject: string;
  author: string;
  /** Epoch milliseconds. */
  time: number;
}

/** Compact status for a directory that is itself a Git worktree root. */
export interface RepositorySummary {
  path: string;
  branch: string;
  changed: number;
  untracked: number;
}

/** GitHub account behind a workspace's `origin` remote; non-github.com and
 *  non-git workspaces are omitted. */
export interface WorkspaceOwner {
  path: string;
  login: string;
}

/** Per-entry git state for one loaded tree level. `repository` marks an
 *  exact repo-root directory (blue name); plain folders never carry color. */
export type FileTreeColor = "modified" | "untracked" | "repository";

export interface GitTreeLevel {
  path: string;
  files: string[];
  directories: string[];
}

export interface GitTreeStatus {
  repositories: RepositorySummary[];
  fileColors: Record<string, Record<string, FileTreeColor>>;
}

export interface BranchInfo {
  name: string;
  /** Remote-tracking branch (`origin/x`): checking it out materializes (or
   *  switches to) the local branch of the same short name. */
  isRemote: boolean;
}
export interface AppMetrics {
  /** Resident memory of the app process, bytes. */
  memoryBytes: number;
  /** CPU usage since the previous poll, percent of one core. */
  cpuPercent: number;
}
/** The outbound relay: the phone reaches the app through a Worker. */
export interface RelayInfo {
  /** Address to open on the phone (key already in the path). */
  url: string;
  agentUrl: string;
  connected: boolean;
  error: string | null;
}

/** Outcome of a one-click relay deploy (mirrors Rust `RelayDeployResult`). */
export interface RelayDeployResult {
  /** `https://ccgui-relay.<subdomain>.workers.dev` — a suggestion, not a lock:
   *  the URL field stays editable so a custom domain can replace it. */
  url: string;
  /** The relay key that was uploaded with the Worker. */
  key: string;
  accountId: string;
  accountName: string;
}

/** A browser that reached the LAN bridge; approved devices may use it. */
export interface WebDevice {
  id: string;
  userAgent: string;
  createdAt: number;
  lastSeenAt: number;
  approvedAt: number | null;
  /** Name the user gave it; empty falls back to the user-agent summary. */
  name: string | null;
}

export interface LanIpEntry {
  ip: string;
  label: string;
  interfaceName?: string | null;
}

export interface WebAccessInfo {
  /** Full URL including the auth token — shareable as-is or as a QR code. */
  url: string;
  port: number;
  token: string;
  lanIp: string;
  availableIps?: LanIpEntry[];
}

// ---- DeepSeek Harness local host ----

/** Snapshot of the DSH local host + CLI probe (`dsh_host_status`,
 *  `dsh_host_start`). Never spawns on its own; `dsh_host_start` does. */
export interface DshHostStatus {
  installed: boolean;
  version: string | null;
  host: string;
  port: number;
  origin: string;
  autoStart: boolean;
  running: boolean;
  /** "spawned" = we launched it (and will kill it); "adopted" = pre-existing
   *  listener we attached to and never kill implicitly. */
  ownership: "spawned" | "adopted" | null;
  /** Normalized describe view (provider/model from the host's
   *  agent-default-model namespace; 0.1.2 removed raw host.describe). */
  describe: {
    provider?: string | null;
    model?: string | null;
  } | null;
  /** Web UI entry carrying the persisted launch token (BrowserAuth gates
   *  the web UI like every RPC); fall back to origin when null. */
  webUrl: string | null;
  /** Probe error, set only when the host is down. */
  error: string | null;
}

/** Managed-CLI local version + npm registry latest (`cli_version_status`). */
export interface CliVersionStatus {
  engine: string;
  installed: boolean;
  localVersion: string | null;
  latestVersion: string | null;
  updateAvailable: boolean;
  /** How install/update acts: "npm" | "native" | "download" (the app
   *  downloads the CLI itself, Windows); null = no action (grok). */
  updateKind: "npm" | "native" | "download" | null;
}
/** The app's own download install of Claude Code / Codex (kind "download"). */
export interface CliDownloadPlan {
  /** Registry hosts in the order they are tried (official registry first). */
  sources: string[];
  /** Directory that holds the app's copies of this CLI. */
  installDir: string;
}
/** Confirm-dialog execution plan for a one-click install/update. */
export interface CliUpdatePlan {
  engine: string;
  action: "install" | "update";
  /** "npm" | "native" | "download" | "none". */
  kind: string;
  /** Exact argv that will execute. */
  command: string[];
  /** Copy-paste fallback for a manual run. */
  manualCommand: string;
  /** Official installer scripts run in the built-in terminal: the exact line
   *  to type there (completion marker included). Null for in-app npm runs. */
  terminalCommand: string | null;
  /** Set for the app's own download install: nothing to type or paste. */
  download?: CliDownloadPlan | null;
  canRun: boolean;
  blockers: string[];
  platform: string;
}
/** One copy of a CLI on this machine (`cli_installations`). */
export interface CliInstallation {
  /** The copy as found in its directory; for the copy in use, exactly what
   *  the app runs. */
  path: string;
  /** npm / the official installer (or any other standalone install) / the
   *  app's own download / the configured custom path. */
  source: "npm" | "native" | "download" | "custom";
  /** First line of a successful `--version`. */
  version: string | null;
  /** Null: not run (PowerShell scripts are never probed). */
  runnable: boolean | null;
  /** Why it does not run. */
  failure: "spawn" | "exit" | "timeout" | null;
  /** The error or output behind `failure`, clipped. */
  detail: string | null;
  /** The copy the app (and the command line it resolves) runs. */
  active: boolean;
  /** False for a copy only found in a Node version manager's directory that
   *  neither PATH nor the resolver searches. */
  onSearchPath: boolean;
  /** Copyable removal command for a package-manager install (never run). */
  uninstallCommand: string | null;
}
/** Where the one-click install / update writes, against the copy in use. */
export interface CliUpdateTarget {
  kind: "npm" | "native" | "download";
  /** Directory the update writes to; null when unknown. */
  dir: string | null;
  /** The update replaces the copy in use where it is. */
  inPlace: boolean;
  /** The app runs the updated copy afterwards; null = unknown. */
  takesEffect: boolean | null;
}
/** Every copy of one CLI plus the header's version status, from one probe
 *  round (`cli_installations`, CLI 管理 overview). */
export interface CliInstallReport {
  engine: string;
  status: CliVersionStatus;
  activePath: string | null;
  activeSource: CliInstallation["source"] | null;
  /** The copy in use first, then the others in search order. */
  installs: CliInstallation[];
  /** ≥2 copies whose versions differ, or some run and some do not. */
  conflict: boolean;
  updateTarget: CliUpdateTarget | null;
}

// ==================== Typed invoke wrappers ====================
// Shared in-flight/cached app-settings promise: startup, the settings page
// and the chat store all read the same settings, so fetch once.
let settingsPromise: Promise<AppSettings> | null = null;
// Backend writes that bypass update_app_settings (pet scale / position /
// visibility) broadcast this event; drop the shared cache in every window so
// a later read-modify-write save cannot resurrect the pre-write values.
void listen("settings://changed", () => {
  settingsPromise = null;
});

function fetchAppSettings(): Promise<AppSettings> {
  return (settingsPromise ??= invoke<AppSettings>("get_app_settings").catch((e) => {
    // Allow retry after a failed fetch instead of caching the rejection.
    settingsPromise = null;
    throw e;
  }));
}

// ---- pi-family (pi/omp) provider auth & custom providers (供应商认证) ----

export type PiFamilyAuthState = "configured" | "none";
export type PiFamilyKeySource = "literal" | "command" | "envRef";

export interface PiFamilyAuthProviderSnapshot {
  id: string;
  envVar: string | null;
  state: PiFamilyAuthState;
  maskedKey?: string;
  keySource?: PiFamilyKeySource;
}

export interface PiFamilyAuthListResult {
  store: { path: string; kind: "authJson" | "sqlite"; exists: boolean };
  providers: PiFamilyAuthProviderSnapshot[];
  /** Provider ids holding an active OAuth credential (raw store ids — pi
   * lands ChatGPT subscription logins under `openai-codex`). */
  oauthProviders: string[];
}

export interface PiFamilyCustomProviderSummary {
  id: string;
  name: string | null;
  baseUrl: string | null;
  api: string | null;
  modelCount: number;
  hasApiKey: boolean;
}

export interface PiFamilyModelsConfigReadResult {
  file: { path: string; format: "json" | "yaml"; exists: boolean };
  text: string | null;
  template: string;
  providers: PiFamilyCustomProviderSummary[];
  parseError: string | null;
}

// ==================== Plugins (Phase 1 runtime, plan §4.3) ====================

export interface PluginInfo {
  id: string;
  name: string;
  version: string;
  description: string;
  author: string;
  tier: "declarative" | "js";
  source: "marketplace" | "local" | "ai" | "builtin";
  enabled: boolean;
  quarantined: boolean;
  lastError: string | null;
  permissions: string[];
  /** Unix 秒（backend `plugins.json` 的 `now_secs`），不是毫秒；重装 / 更新
   *  保留首次安装时间。 */
  installedAt: number;
  minAppVersion: string | null;
  /** Artwork declared by the installed manifest: `https://` URLs render
   *  directly, repo-relative paths are read from the plugin directory through
   *  `plugin_read_artwork`. Null / empty when the plugin ships none — the UI
   *  then keeps its deterministic letter tile and renders no gallery. */
  icon: string | null;
  screenshots: string[];
}

/** 内置「插件开发」skill 的落盘结果（`creator_skill_install`）：每个引擎
 *  skills 根一条，action 说明本次到底做了什么（written = 新装/刷新，
 *  current = 已最新，conflict = 同名目录非本应用所写、刻意未动，failed = 读写失败）。 */
export type CreatorSkillAction = "written" | "current" | "conflict" | "failed";

export interface CreatorSkillTarget {
  /** 目标 skills 根（`<engine home>/skills`）。 */
  root: string;
  /** 该 skill 目录的绝对路径。 */
  path: string;
  action: CreatorSkillAction;
  error: string | null;
}

export interface CreatorSkillReport {
  /** 随包资源里 skill 的目录；null = 打包缺资源（打包 bug）。 */
  source: string | null;
  targets: CreatorSkillTarget[];
}
/** Marketplace listing row (plan §6.1): community-plugins.json merged with
 *  plugins/<id>.json — the fields the market UI renders. */
export interface MarketPlugin {
  id: string;
  repo: string;
  name: string;
  description: string;
  author: string;
  tier: "declarative" | "js";
  version: string;
  /** Index-repo stamp of the pinned release's publish time (RFC 3339 UTC);
   *  null when the index entry predates the field — the rail hides the row. */
  updatedAt: string | null;
  minAppVersion: string | null;
  sdkVersion: string | null;
  permissions: string[];
  /** Lifetime download count from the index stats bot; null when the
   *  stats file is unavailable — decorative, never gates anything. */
  downloads: number | null;
  /** Detail-page carousel: absolute https URLs, already resolved by the
   *  backend from the index's repo-relative paths. Empty when the plugin
   *  ships no screenshots. */
  screenshots: string[];
  /** Market identity tile: absolute https URL, already resolved by the
   *  backend from the index's repo-relative path. Null when the index
   *  carries no icon — the row keeps its deterministic letter tile. */
  icon: string | null;
}

/** One editorial spotlight row (featured.json), already joined to the index by
 *  the backend: ids the index does not carry are dropped there, so every row
 *  the UI receives is installable. The carousel still looks the entry up in
 *  `entries` for the version/install state it renders. */
export interface FeaturedPlugin {
  id: string;
  /** One-line pitch; null = fall back to the index description. */
  tagline: string | null;
  /** Why it is featured (editor voice); null = render no note line. */
  note: string | null;
  /** Editorial cover, absolute https URL resolved by the backend from the
   *  index's repo-relative paths. Null = the carousel falls back to the
   *  plugin's own screenshot, then its icon, then its letter tile. */
  image: string | null;
}

/** One installed marketplace plugin with a newer indexed version. */
export interface PluginUpdate {
  id: string;
  currentVersion: string;
  latestVersion: string;
}

export interface PluginWorkspaceMetadata {
  id: string;
  path: string;
  gitBranch?: string;
  gitHead?: string;
  dirty?: boolean;
}
export type PluginDocumentStorageLocationKind = "data" | "program" | "custom";

/** Raw Rust response. The context boundary drops writable and renames
 * displayPath to the SDK's path field. */
export interface PluginDocumentStorageLocationResponse {
  kind: PluginDocumentStorageLocationKind;
  displayPath: string;
  writable: boolean;
}

export interface PluginDocumentReadResponse {
  content: string;
  version: string;
}

export type PluginDocumentWriteResponse =
  | { status: "written"; version: string }
  | { status: "conflict"; currentVersion: string | null };

export type PluginDocumentRemoveResponse =
  | { status: "removed" }
  | { status: "conflict"; currentVersion: string | null };

export interface OfficialConfigFile {
  /** Absolute path — the pane label, and the write-back key. */
  path: string;
  /** Editor language mode: "json" | "toml". */
  format: string;
  /** Live file content; "" when absent (`exists` distinguishes). */
  content: string;
  exists: boolean;
}

export interface OfficialConfigDraft {
  path: string;
  content: string;
}

export interface PetSummary {
  id: string;
  displayName: string;
  description: string;
  spriteVersionNumber: number;
  builtIn: boolean;
}

export interface PetPackage extends PetSummary {
  spritesheetPath: string;
  spritesheetDataUrl: string;
  frameCounts?: number[];
}

/** Native host and resolved shell behind a terminal PTY. Web-access clients
 * must use this rather than their browser platform when quoting input. */
export interface TerminalHostInfo {
  platform: string;
  shellPath: string;
}

export const ipc = {
  // config
  getCliConfig: () => invoke<CliConfig>("get_cli_config"),
  upsertProvider: (engine: string, id: string, json: unknown) =>
    invoke<void>("upsert_provider", { engine, id, json }),
  deleteProvider: (engine: string, id: string) =>
    invoke<void>("delete_provider", { engine, id }),
  setCurrentProvider: (engine: string, id: string) =>
    invoke<void>("set_current_provider", { engine, id }),
  /** Native config files of this engine (官方配置 editor). Empty for
   *  engines whose official state lives in auth stores. */
  providerFilePaths: (engine: string) =>
    invoke<string[]>("provider_file_paths", { engine }),
  /** Editable files of the engine's 官方配置 (pane order); empty for
   *  pi/omp/dsh, whose official state lives in auth stores. */
  officialConfigRead: (engine: string) =>
    invoke<OfficialConfigFile[]>("official_config_read", { engine }),
  /** Gated backend-side on 官方配置 being the active configuration. */
  officialConfigWrite: (engine: string, files: OfficialConfigDraft[]) =>
    invoke<void>("official_config_write", { engine, files }),
  reorderProviders: (engine: string, ids: string[]) =>
    invoke<void>("reorder_providers", { engine, ids }),
  setEngineEnabled: (engine: string, enabled: boolean) =>
    invoke<void>("set_engine_enabled", { engine, enabled }),
  // pi/omp provider auth (auth.json for pi, agent.db auth_credentials for omp)
  piFamilyAuthList: (engine: string) =>
    invoke<PiFamilyAuthListResult>("pi_family_auth_list", { engine }),
  piFamilyAuthSetApiKey: (engine: string, providerId: string, key: string) =>
    invoke<void>("pi_family_auth_set_api_key", { engine, providerId, key }),
  piFamilyAuthDeleteCredential: (engine: string, providerId: string) =>
    invoke<void>("pi_family_auth_delete_credential", { engine, providerId }),
  // pi/omp custom providers (models.json for pi, models.yml for omp)
  piFamilyModelsConfigRead: (engine: string) =>
    invoke<PiFamilyModelsConfigReadResult>("pi_family_models_config_read", { engine }),
  piFamilyModelsConfigWrite: (engine: string, text: string) =>
    invoke<void>("pi_family_models_config_write", { engine, text }),
  /** 拉取模型: probe the channel's /v1/models endpoint for its model list. */
  fetchProviderModels: (baseUrl: string, apiKey: string) =>
    invoke<ProviderModelList>("fetch_provider_models", { baseUrl, apiKey }),
  /** 网络检查 for a stalled turn: the host's proxy, then the session's
   *  channel origin through it (src-tauri/src/network_check.rs). No
   *  credentials are sent; the result never carries any. */
  networkCheck: (engine: string, providerId: string | null) =>
    invoke<NetworkCheckResult>("network_check", { engine, providerId }),
  /** Channel quota (settings channel rows, composer limits card): channel id
   *  → service id for the engine's channels that have a quota to show. Reads
   *  the config only; no network, no key in the answer. */
  channelQuotaServices: (engine: string) =>
    invoke<Record<string, ChannelQuotaService>>("channel_quota_services", { engine }),
  /** One channel's balance / plan allowance: the host looks it up with the
   *  channel's saved key at the service that issued it (cached 5 min,
   *  backed off after failures; src-tauri/src/channel_quota.rs). */
  channelQuotaGet: (engine: string, providerId: string, refresh: boolean) =>
    invoke<ChannelQuota>("channel_quota_get", { engine, providerId, refresh }),
  /** Official subscription limits as last fetched (usage-limits-cache.json):
   *  no credential read, no network. Desktop only. */
  usageLimitsCached: (providers: OfficialLimitsProvider[]) =>
    invoke<OfficialLimitsResponse>("usage_limits_cached", { providers }),
  /** Live official limits: reads the CLI logins behind the consent gate, so
   *  call it through withCredentialConsent. Desktop only. */
  usageLimitsGet: (providers: OfficialLimitsProvider[], refresh: boolean) =>
    invoke<OfficialLimitsResponse>("usage_limits_get", { providers, refresh }),
  // ccpl account (desktop only; not routed over web access)
  ccplAccountStatus: () => invoke<CcplAccountStatus>("ccpl_account_status"),
  ccplTokenLogin: (form: CcplTokenForm) => invoke<CcplSession>("ccpl_token_login", { form }),
  ccplMe: (range: "24h" | "7d" | "30d") => invoke<CcplMe>("ccpl_me", { range }),
  ccplLogout: () => invoke<void>("ccpl_logout"),
  /** 设置 → 账号 usage by CLI × model (local CLI logs); refused while signed out. */
  accountUsageQuery: (query: AccountUsageQuery) =>
    invoke<AccountUsageResponse>("account_usage_query", { query }),
  /** 设置 → 账号 请求明细: one page (≤ 500) of individual responses, newest first. */
  accountUsageEvents: (query: AccountUsageEventsQuery) =>
    invoke<AccountUsageEventsPage>("account_usage_events", { query }),
  /** 设置 → 账号 价格: unit prices the given models are costed with. */
  accountUsagePrices: (models: string[]) =>
    invoke<AccountModelPrices>("account_usage_prices", { models }),
  /** Download LiteLLM's public price table (download only) and switch to it. */
  accountUsageUpdatePrices: () => invoke<AccountPriceInfo>("account_usage_update_prices"),
  /** Re-read every CLI log from the start; usage of deleted logs is kept. */
  accountUsageRescan: () => invoke<AccountScanSummary>("account_usage_rescan"),
  /** Switch the signed-in token's pool to one of `CcplMe.groups`. */
  ccplSetPool: (groupId: string) => invoke<Partial<CcplMe>>("ccpl_set_pool", { groupId }),
  // settings
  getAppSettings: fetchAppSettings,
  /** De-cached read: settings the backend changed on its own (the pairing key
   *  rotates after a pairing and on a timer) never pass through a write here,
   *  so the cached copy would keep showing the retired code. */
  refreshAppSettings: () => {
    settingsPromise = null;
    return fetchAppSettings();
  },
  setWorkspaceDefaultEngine: async (workspaceId: string, engine: string) => {
    const engines = await invoke<Record<string, string>>("set_workspace_default_engine", { workspaceId, engine });
    settingsPromise = null;
    return engines;
  },
  updateAppSettings: async (settings: AppSettings) => {
    await invoke<void>("update_app_settings", { settings });
    // Drop the cache instead of caching `settings`: the backend adjusts what
    // it stores (it mints the pairing key, drops rejected bin paths), and a
    // write must never seed the shared copy with something the backend did
    // not answer — one bad value here blanks every settings page.
    settingsPromise = null;
  },
  listPets: () => invoke<PetSummary[]>("pet_list"),
  /** Raw bytes of an uploaded font file, base64-encoded (设置 → 外观): the
   *  webview cannot read the native dialog's file itself. */
  readFontFile: (path: string) => invoke<string>("read_font_file", { path }),
  importPet: (path: string) => invoke<PetSummary>("pet_import", { path }),
  removePet: (id: string) => invoke<void>("pet_remove", { id }),
  getPetPackage: (id: string) => invoke<PetPackage>("pet_get_package", { id }),
  setPetVisible: (visible: boolean) => invoke<void>("pet_set_visible", { visible }),
  setPetScale: async (scale: number) => {
    const applied = await invoke<number>("pet_set_scale", { scale });
    // pet_set_scale persists the value outside update_app_settings; invalidate
    // the shared read cache so reopening Settings cannot show the old scale.
    settingsPromise = null;
    return applied;
  },
  setPetState: (state: {
    sessionKey: string | null;
    sessionName: string | null;
    status: string;
    lookDirection: number;
    activity: "idle" | "thinking" | "tool" | "command" | "waiting" | "failed" | "completed";
    changedAt: number;
  }) =>
    invoke<void>("pet_set_state", { next: state }),
  savePetPosition: async (position: { x: number; y: number }) => {
    await invoke<void>("pet_save_position", { position });
    // pet_save_position persists outside update_app_settings (same bypass as
    // setPetScale above); invalidate this window's shared read cache too.
    settingsPromise = null;
  },
  /** "system" clears the native override so the window follows the OS. */
  setWindowTheme: (theme: "system" | "light" | "dark") =>
    invoke<void>("set_window_theme", { theme }),
  /** 立即重启应用（标题栏样式等需重启生效的设置项用）。 */
  restartApp: () => invoke<void>("restart_app"),
  // engine
  sendMessage: (args: {
    /** Route events before the send invocation resolves (older callers may omit). */
    runId?: string;
    engine: string;
    workspacePath: string;
    sessionId: string | null;
    prompt: string;
    promptContributions: Array<{
      id: string;
      content: string;
      placement: "system-tail" | "request-tail";
      visibility: "internal";
      persistence: "turn" | "session";
    }>;
    /** ccgui 自己拦下来的 `/compact`（底部按钮或内置 app 命令）：OMP 改走
     *  原生 compact RPC 命令。用户自定义的同名目录命令不会带这个标记，
     *  仍然作为普通提示词发给 CLI。 */
    nativeCompact?: boolean;
    /** Work on a Codex goal: the prompt text then only names it. */
    goal?: CodexGoalRun | null;
    imagePaths: string[] | null;
    model: string | null;
    effort: string | null;
    permission: string | null;
    providerId: string | null;
    /** 电脑操控: hand the agent the app's screenshot/input driver for this
     *  turn (see features/chat/computer-use.ts). */
    computerUse?: boolean;
    /** 记忆：把 memory MCP 工具挂给本次会话并绑定到这个 Bot（仅当这个 Bot
     *  开启了记忆、引擎支持挂载时传）。 */
    memoryBot?: string | null;
    /** 让 Agent 使用浏览器：本次运行可以驱动的浏览器页 id（令牌只绑这一页）。 */
    browserTab?: string | null;
  }) => invoke<SendResult>("send_message", args),
  interruptSession: (sessionId: string) =>
    invoke<boolean>("interrupt_session", { sessionId }),
  /** Which of these run ids the host still runs: the orphan sweep asks
   *  before settling a run that has gone silent. */
  liveRuns: (runIds: string[]) => invoke<string[]>("live_runs", { runIds }),
  /** Everything the engines still run in the background, for a UI that
   *  starts while it runs; changes arrive as `background_tasks` events. */
  backgroundTasks: () => invoke<BackgroundWork[]>("background_tasks"),
  /** Stop one listed task; the conversation and its other tasks go on.
   *  False when it had already ended. */
  stopBackgroundTask: (runId: string, taskId: string) =>
    invoke<boolean>("stop_background_task", { runId, taskId }),
  /** Turns the previous run of the app left unfinished, newest first. */
  unfinishedTurns: () => invoke<UnfinishedTurn[]>("unfinished_turns"),
  /** Do not offer to continue this one again. */
  dismissUnfinishedTurn: (engine: string, sessionId: string) =>
    invoke<void>("dismiss_unfinished_turn", { engine, sessionId }),
  /** Every conversation with a Codex goal; changes arrive as `goal` events. */
  codexGoals: () => invoke<SessionCodexGoal[]>("codex_goals"),
  /** Pause, change or drop a goal, whether or not it is being worked on. */
  changeCodexGoal: (sessionId: string, change: CodexGoalChange) =>
    invoke<void>("change_codex_goal", { sessionId, change }),
  /** Say something to a goal in progress; the goal goes on. */
  tellCodexGoal: (
    sessionId: string,
    workspacePath: string,
    prompt: string,
    imagePaths: string[] | null,
  ) => invoke<void>("tell_codex_goal", { sessionId, workspacePath, prompt, imagePaths }),
  // 电脑操控 (computer use)
  /** macOS TCC probe. `osPermissionsRequired` is false on Windows/Linux,
   *  where the driver needs no OS grant. */
  computerUsePermissionStatus: () =>
    invoke<ComputerUsePermissionStatus>("computer_use_permission_status"),
  /** Deep-link the matching System Settings pane (macOS). */
  computerUseOpenPermissionSettings: (kind: "accessibility" | "screenRecording") =>
    invoke<void>("computer_use_open_permission_settings", { kind }),
  /** Arm/disarm the global Esc-to-stop while a computer-use run is active. */
  computerUseSetActive: (active: boolean) =>
    invoke<void>("computer_use_set_active", { active }),
  /** 接管控制 / 交还：用户接管期间，Agent 对这一页的所有操作都被后端拒绝。 */
  browserAgentSetUserControl: (id: string, active: boolean) =>
    invoke<void>("browser_agent_set_user_control", { id, active }),
  /** 运行结束但页面留着给用户看：立刻作废这一页的运行令牌。 */
  browserAgentRevoke: (id: string) => invoke<void>("browser_agent_revoke", { id }),
  /** 回答面板里等待用户的请求：填写类给 done / deny，确认类给 approve / deny。 */
  browserAgentResolveGate: (id: string, gateId: string, decision: "approve" | "deny" | "done") =>
    invoke<void>("browser_agent_resolve_gate", { id, gateId, decision }),
  /** 停止这一页的测试服务（Agent 申请、用户允许后由应用运行的本地开发服务）。 */
  browserAgentStopServer: (id: string) => invoke<boolean>("browser_agent_stop_server", { id }),
  /** 测试服务的输出（内存里最多 64 KB）。 */
  browserAgentServerLog: (id: string) => invoke<string>("browser_agent_server_log", { id }),
  /** 任务工作台 agent 节点：原生桥（事件走 mission-agent://event）。 */
  missionAgentStart: (args: {
    /** 前端预生成的 runId（mission- 前缀）；先注册监听再 invoke。 */
    runId: string;
    engine: string;
    workspacePath: string;
    sessionId: string | null;
    prompt: string;
    model: string | null;
    effort: string | null;
    providerId: string | null;
    /** 只读白名单；null = 不加约束（普通 agent 节点）。 */
    allowedTools: string[] | null;
  }) => invoke<SendResult>("mission_agent_start", args),
  missionAgentInterrupt: (runId: string) =>
    invoke<boolean>("mission_agent_interrupt", { runId }),
  /** 插件介绍翻译：零工具纯文本轮次，跑在应用目录下的空沙盒里（后端
   *  translate.rs）。事件走 mission-agent://event，按 runId 路由。 */
  translateTextStart: (args: {
    /** 前端预生成的 runId（translate- 前缀）；先注册监听再 invoke。 */
    runId: string;
    engine: string;
    prompt: string;
    model: string | null;
    effort: string | null;
    providerId: string | null;
  }) => invoke<SendResult>("translate_text_start", args),
  translateTextInterrupt: (runId: string) =>
    invoke<boolean>("translate_text_interrupt", { runId }),
  listEngines: () => invoke<EngineInfo[]>("list_engines"),
  /** Record a complete internal frame already accepted by its live capture
   * validator, so history reload can hide only that exact frame.
   * `workspacePath` is the only key a workspace removal can reclaim the
   * identity by: a remote session never gets a `sessions` row to join through. */
  recordAcceptedInternalFrame: (
    engine: string,
    sessionId: string,
    frame: string,
    workspacePath: string,
  ) =>
    invoke<void>("record_accepted_internal_frame", {
      engine,
      sessionId,
      frame,
      workspacePath,
    }),
  recordAcceptedInternalFrames: (
    engine: string,
    sessionId: string,
    frames: string[],
    workspacePath: string,
  ) =>
    invoke<void>("record_accepted_internal_frames", {
      engine,
      sessionId,
      frames,
      workspacePath,
    }),
  /** Persist a clipboard image to app home; returns its absolute path so it
   * can flow through the same path-based image pipeline as picked files. */
  savePastedImage: (dataBase64: string, extension: string) =>
    invoke<string>("save_pasted_image", { dataBase64, extension }),
  /** 换引擎接着聊：把前文记录（Markdown）写到 App 自己的目录，返回文件的绝对路径
   *  （src-tauri engine/handoff.rs；`id` 只能是字母数字和 `-_`）。 */
  writeHandoffTranscript: (id: string, content: string) =>
    invoke<string>("write_handoff_transcript", { id, content }),
  /** 对话删除时一起删掉它的前文记录（文件已不在也算成功）。 */
  deleteHandoffTranscript: (id: string) => invoke<void>("delete_handoff_transcript", { id }),
  /** Copy explicitly user-picked files into the app sandbox and return the
   * new paths (same order). Picked paths live outside the sandbox, so the
   * engines' path-based image pipeline cannot read them in place. */
  importAttachments: (paths: string[]) => invoke<string[]>("import_attachments", { paths }),
  /** Host-read OS clipboard snapshot (Finder / Explorer file copies expose
   *  no path to the webview). Rejects on a real read failure; the web bridge
   *  has no OS pasteboard and returns an empty snapshot with no generation. */
  clipboardFileSnapshot: () => invoke<ClipboardFileSnapshot>("clipboard_file_snapshot"),
  /** The OS clipboard generation alone. Unlike a snapshot it never opens the
   *  clipboard, so it answers while another program holds it; null where no
   *  native generation exists (Linux, the web bridge). */
  clipboardChangeCount: () => invoke<number | null>("clipboard_change_count"),
  /** Replace the OS clipboard with a file list, so Finder / Explorer paste
   *  the actual items. Rejects when the host cannot write; the in-app tree
   *  clipboard still carries the item (Linux has no native bridge). */
  setClipboardFilePaths: (paths: string[]) =>
    invoke<void>("clipboard_set_file_paths", { paths }),
  listEngineModels: (engine: string, workspace?: string, force?: boolean) =>
    withGrantRetry(() =>
      invoke<EngineCatalog>("list_engine_models", {
        engine,
        workspace: workspace ?? null,
        ...(force ? { force: true } : {}),
      }),
    ),
  // history
  listSessions: () => invoke<SessionMeta[]>("list_sessions"),
  listArchivedSessions: () => invoke<SessionMeta[]>("list_archived_sessions"),
  archiveSession: (session: SessionMeta) =>
    invoke<void>("archive_session", { session }),
  restoreSession: (engine: string, sessionId: string) =>
    invoke<void>("restore_session", { engine, sessionId }),
  readSessionFile: (engine: string, sessionId: string, workspacePath?: string, remotePath?: string) =>
    invoke<SessionFileDocument>("read_session_file", { engine, sessionId, workspacePath, remotePath }),
  writeSessionFile: (engine: string, sessionId: string, content: string, expectedVersion: string, workspacePath?: string, remotePath?: string) =>
    invoke<SessionFileDocument>("write_session_file", { engine, sessionId, content, expectedVersion, workspacePath, remotePath }),
  openSessionFileInDefaultEditor: (engine: string, sessionId: string) =>
    invoke<void>("open_session_file_in_default_editor", { engine, sessionId }),
  loadSessionPage: (
    engine: string,
    sessionId: string,
    limit?: number,
    beforeSeq?: number | null,
    forceReload?: boolean,
  ) => invoke<SessionPage>("load_session_page", { engine, sessionId, limit, beforeSeq, forceReload }),
  /** History pages carry `ccgui-image:<sha>.<ext>` references instead of
   *  base64. `full` returns the original for the lightbox; otherwise a
   *  bounded thumbnail is generated once and cached by the backend. */
  loadSessionImage: (reference: string, full?: boolean) =>
    invoke<string>("load_session_image", { reference, full }),
  /** How much of the conversation the next request carries, read from the
   *  session file; null for engines it cannot be read for. */
  sessionRequestSize: (engine: string, sessionId: string) =>
    invoke<RequestSize | null>("session_request_size", { engine, sessionId }),
  /** Full-text search over message bodies (⌘L palette). FTS5 trigram when
   *  every token is ≥3 chars, exact AND-substring LIKE otherwise. */
  searchMessages: (
    query: string,
    limit?: number,
    offset?: number,
  ) =>
    invoke<MessageSearchPage>("search_messages", { query, limit, offset }),
  /** Remote (WSL distro) transcript: host fetches the jsonl over the ssh
   *  channel, caches it locally, and parses with the same engine reader. */
  loadRemoteSessionPage: (
    workspacePath: string,
    engine: string,
    sessionId: string,
    remotePath: string,
    limit?: number,
    beforeSeq?: number | null,
    forceReload?: boolean,
  ) =>
    invoke<SessionPage>("load_remote_session_page", {
      workspacePath,
      engine,
      sessionId,
      remotePath,
      limit,
      beforeSeq,
      forceReload,
    }),
  deleteSession: (engine: string, sessionId: string) =>
    invoke<void>("delete_session", { engine, sessionId }),
  /** Remote (plugin-fed, e.g. WSL distro) session delete: no local db row
   *  exists, so the host rm's the validated remotePath over the same remote
   *  channel loadRemoteSessionPage reads through. The native id travels with
   *  it because no local row can recover it, and the accepted-frame
   *  identities recorded for this session are reclaimed with the transcript. */
  deleteRemoteSession: (
    workspacePath: string,
    engine: string,
    sessionId: string,
    remotePath: string,
  ) =>
    invoke<void>("delete_remote_session", { workspacePath, engine, sessionId, remotePath }),
  pinSession: (engine: string, sessionId: string, pinned: boolean) =>
    invoke<void>("pin_session", { engine, sessionId, pinned }),
  renameSession: (engine: string, sessionId: string, title: string) =>
    invoke<void>("rename_session", { engine, sessionId, title }),
  /** 会话分叉：**点击即落盘**——后端在这一步就把裁剪后的前缀写成分支转录本并
   *  登记 `sessions` 行，返回的 `ForkPlan` 带着新会话 id（见 `engine/fork/mod.rs` 与
   *  `docs/design/session-fork-conversation.zh-CN.md` §2.3）。
   *  分支之后的每条消息都只是**普通续接**，发送路径上没有分叉字段。
   *  `anchor` 省略即 tip 分叉（完整轮次末尾）。 */
  forkSession: (
    engine: string,
    sessionId: string,
    anchor?: { userTextSha256: string; seqHint?: number; tailOccurrence?: number } | null,
  ) =>
    invoke<ForkPlan>("fork_session", {
      engine,
      sessionId,
      at: anchor ?? null,
    }),
  /** Remember the model id this session ran ("provider/model", as the picker
   * spells it) — the engine's own transcript keeps only the bare name, so
   * this is what survives a restart or another client. */
  rememberSessionModel: (engine: string, sessionId: string, model: string) =>
    invoke<void>("remember_session_model", { engine, sessionId, model }),
  /** Remember the reasoning level a session ran, so reopening it — here, in
   *  another window, or on the phone — keeps that level. */
  rememberSessionEffort: (engine: string, sessionId: string, effort: string) =>
    invokePersisted<void>(`session-effort:${engine}\0${sessionId}`, "remember_session_effort", {
      engine,
      sessionId,
      effort,
    }),
  /** Remember the in-app channel a session ran, so reopening it keeps that
   *  channel without rewriting the CLI's own config file. */
  rememberSessionProvider: (engine: string, sessionId: string, providerId: string) =>
    invoke<void>("remember_session_provider", { engine, sessionId, providerId }),
  rescanSessions: () => invoke<void>("rescan_sessions"),
  listWorkspaces: () => invoke<Workspace[]>("list_workspaces"),
  addWorkspace: (path: string, meta?: Record<string, unknown>) =>
    invoke<Workspace>("add_workspace", { path, meta: meta ?? null }),
  /** Register a git worktree as a child workspace of `parentId`. The Rust
   *  side validates the parent row exists. */
  addWorktreeWorkspace: (path: string, parentId: string, meta?: Record<string, unknown>) =>
    invoke<Workspace>("add_workspace", {
      path,
      meta: meta ?? null,
      kind: "worktree",
      parentId,
    }),
  /** Plugin-scoped workspace registration: the Rust side re-checks the
   *  plugin's manifest grants (host:workspace; meta.wsl additionally needs
   *  host:workspace:remote) — the server-side counterpart of the JS gate in
   *  plugins/runtime/context.ts. pluginId is injected by the host bridge. */
  pluginAddWorkspace: (pluginId: string, path: string, meta?: Record<string, unknown>) =>
    invoke<Workspace>("plugin_add_workspace", { pluginId, path, meta: meta ?? null }),
  reorderWorkspaces: (ids: string[]) => invoke<void>("reorder_workspaces", { ids }),
  setWorkspacePinned: (id: string, pinned: boolean) => invoke<void>("set_workspace_pinned", { id, pinned }),
  removeWorkspace: (id: string) => invoke<void>("remove_workspace", { id }),
  setWorkspaceGroup: (id: string, groupId: string | null) =>
    invoke<void>("set_workspace_group", { id, groupId }),
  // terminal
  terminalHostInfo: () => invoke<TerminalHostInfo>("terminal_host_info"),
  /** Idempotent: re-opening a live session id is a no-op on the backend. */
  terminalOpen: (args: { id: string; cwd: string; cols: number; rows: number }) =>
    invoke<void>("terminal_open", args),
  terminalWrite: (id: string, data: string) =>
    invoke<void>("terminal_write", { id, data }),
  terminalResize: (id: string, cols: number, rows: number) =>
    invoke<void>("terminal_resize", { id, cols, rows }),
  /** No-op when the session is already gone. */
  terminalClose: (id: string) => invoke<void>("terminal_close", { id }),
  // files — every command goes through withGrantRetry so an outside-roots
  // rejection becomes a one-click grant prompt + retry (see lib/grant.ts).
  /** `gitIgnoreRoot` (the file tree's root) opts into per-entry `ignored`
   *  flags; callers that only need names leave it out and skip the Git work. */
  listDir: (path: string, opts?: { gitIgnoreRoot?: string }) =>
    withGrantRetry(() =>
      invoke<DirEntry[]>("list_dir", { path, gitIgnoreRoot: opts?.gitIgnoreRoot }),
    ),
  readFile: (path: string, encoding?: "utf-8" | "gbk") =>
    withGrantRetry(() => invoke<FileContent>("read_file", { path, encoding: encoding ?? null })),
  /** Data URL of a tool/engine-produced raster image (read-only; workspace
   *  roots plus each engine's image-output dir, e.g. Codex generated_images). */
  readToolImage: (path: string) => invoke<string>("read_tool_image", { path }),
  writeFile: (
    path: string,
    content: string,
    encoding?: "utf-8" | "gbk",
    bom?: boolean,
    lineEnding?: "lf" | "crlf" | "cr",
  ) =>
    withGrantRetry(() => invoke<void>("write_file", {
      path,
      content,
      encoding: encoding ?? null,
      bom: bom ?? false,
      lineEnding: lineEnding ?? null,
    })),
  createDir: (path: string) => withGrantRetry(() => invoke<void>("create_dir", { path })),
  /** Fails when the file already exists (unlike write_file, which overwrites). */
  createFile: (path: string) => withGrantRetry(() => invoke<void>("create_file", { path })),
  /** Fails with RENAME_TARGET_EXISTS when the name is taken, unless `replace`:
   *  only for a target the user agreed to overwrite in a save dialog. */
  renameItem: (from: string, to: string, replace = false) =>
    withGrantRetry(() => invoke<void>("rename_item", { from, to, replace })),
  trashItem: (path: string) => withGrantRetry(() => invoke<void>("trash_item", { path })),
  duplicateItem: (path: string) =>
    withGrantRetry(() => invoke<FileOpResult>("duplicate_item", { path })),
  pasteItem: (source: string, targetDir: string) =>
    withGrantRetry(() => invoke<FileOpResult>("paste_item", { source, targetDir })),
  /** Copy whatever file list the OS clipboard holds into `targetDir`. The
   *  host reads the clipboard itself — source paths never come over IPC —
   *  and the web bridge answers with an empty list. */
  pasteClipboardItems: (targetDir: string) =>
    withGrantRetry(() =>
      invoke<PasteClipboardResult>("paste_clipboard_items", { targetDir }),
    ),
  searchText: (path: string, query: string) =>
    withGrantRetry(() => invoke<SearchHit[]>("search_text", { path, query })),
  /** Whole-tree file index for the composer @-mention picker (relative
   * paths; backend caps at 20k entries). */
  listFileIndex: (path: string, includeIgnored = false) =>
    withGrantRetry(() =>
      invoke<FileIndexEntry[]>("list_file_index", { path, includeIgnored }),
    ),
  /** Catalog for the composer `/` picker (workspace `.claude/commands` +
   *  `.claude/skills`, plus the global skill roots of the CLIs the app
   *  drives — Claude home, `$CODEX_HOME/skills` incl. `.system`,
   *  `~/.agents/skills`, Codex plugin cache). Commands and skills are
   *  distinguished by `entry.kind`. */
  listSlashCommands: (path: string) =>
    withGrantRetry(() => invoke<SlashCommandEntry[]>("list_slash_commands", { path })),
  // bots — one directory per bot under ~/.ccgui-next/bots (app home, so no
  // grant flow); picked via the composer `#` menu, managed in settings.
  // bot_update takes a patch; absent fields stay unchanged.
  listBots: () => invoke<BotConfig[]>("bot_list"),
  createBot: (input: BotCreateInput) => invoke<BotConfig>("bot_create", { input }),
  updateBot: (id: string, patch: BotPatch) =>
    invoke<BotConfig | null>("bot_update", { id, patch }),
  deleteBot: (id: string) => invoke<boolean>("bot_delete", { id }),
  duplicateBot: (id: string) => invoke<BotConfig | null>("bot_duplicate", { id }),
  // Bot 团队（bot_team.rs，内测，仅桌面端：命令不进 web 访问白名单）。
  botTeamLoad: () => invoke<BotTeamState>("bot_team_load"),
  botRoutineSave: (routine: BotRoutine) => invoke<BotRoutine>("bot_routine_save", { routine }),
  botRoutineDelete: (id: string) => invoke<boolean>("bot_routine_delete", { id }),
  /** 认领一次计划触发；null = 已被别的窗口认领或任务已删除。 */
  botRoutineClaim: (id: string, slotAt: number) =>
    invoke<BotRoutine | null>("bot_routine_claim", { id, slotAt }),
  botRoutineFinish: (id: string, status: "ok" | "error" | "cancelled", error: string | null) =>
    invoke<BotRoutine | null>("bot_routine_finish", { id, status, error }),
  botRoutineRuns: (routineId: string) =>
    invoke<BotRoutineRun[]>("bot_routine_runs", { routineId }),
  botRoutineRunSave: (run: BotRoutineRun) => invoke<void>("bot_routine_run_save", { run }),
  /** 收件箱：所有定时任务已结束的运行，新的在前（最多 200 条）。 */
  botInbox: () => invoke<{ run: BotRoutineRun; routineName: string }[]>("bot_inbox"),
  botInboxMark: (runs: { routineId: string; runId: string }[], read: boolean) =>
    invoke<void>("bot_inbox_mark", { runs, read }),
  botGroupSave: (group: BotGroup) => invoke<BotGroup>("bot_group_save", { group }),
  botGroupDelete: (id: string) => invoke<boolean>("bot_group_delete", { id }),
  botGroupMessages: (groupId: string) =>
    invoke<BotGroupMessage[]>("bot_group_messages", { groupId }),
  botGroupMessagesAppend: (groupId: string, messages: BotGroupMessage[]) =>
    invoke<void>("bot_group_messages_append", { groupId, messages }),
  botGroupMessagesClear: (groupId: string) =>
    invoke<void>("bot_group_messages_clear", { groupId }),
  /** Bot 后台轮次（runId 前缀 botteam-）；事件走 mission-agent://event。
   *  permissionMode 是 Bot 的权限设置：ask 只给只读工具，引擎兑现不了直接拒绝。 */
  botAgentStart: (args: {
    runId: string;
    engine: string;
    workspacePath: string;
    sessionId: string | null;
    prompt: string;
    model: string | null;
    providerId: string | null;
    permissionMode: string;
    memoryBot: string | null;
    /** 例行任务运行前用户确认过的浏览器页；不用浏览器时省略。 */
    browserTab?: string | null;
  }) => invoke<BotTurnStarted>("bot_agent_start", args),
  /** 一句话 → 定时任务草稿：零工具纯文本轮次（runId 前缀 botteam-parse-）。 */
  botTeamParseStart: (args: {
    runId: string;
    engine: string;
    prompt: string;
    model: string | null;
    providerId: string | null;
  }) => invoke<SendResult>("bot_team_parse_start", args),
  botAgentInterrupt: (runId: string) => invoke<boolean>("bot_agent_interrupt", { runId }),
  // 记忆（memory/mcp.rs）：两个账本、写入前扫描 + 容量闸。写入失败时 reject
  // 的值是 MemoryErrorPayload（对象，或 JSON 字符串）——用 memoryErrorMessage
  // 转成用户可读文案。
  memoryList: (botId: string | null) => invoke<MemoryView>("memory_list", { botId }),
  memoryAdd: (args: { botId: string | null; target: "memory" | "user"; content: string }) =>
    invoke<MemoryEntry>("memory_add", args),
  memoryUpdate: (id: string, content: string) =>
    invoke<MemoryEntry>("memory_update", { id, content }),
  memoryRemove: (id: string) => invoke<void>("memory_remove", { id }),
  memoryClear: (args: { botId: string | null; target: "memory" | "user" }) =>
    invoke<number>("memory_clear", args),
  memoryPendingApprove: (id: string) =>
    invoke<MemoryWriteOutcome>("memory_pending_approve", { id }),
  memoryPendingReject: (id: string) =>
    invoke<PendingMemoryWrite>("memory_pending_reject", { id }),
  /** 后台复盘：用该引擎已配置的 API 渠道整理一段对话。失败原因收在返回值里
   *  （status=skipped/failed），不抛异常。 */
  memoryReview: (args: {
    botId: string;
    engine: string;
    providerId?: string | null;
    model?: string | null;
    transcript: string;
  }) => invoke<MemoryReviewOutcome>("memory_review", args),
  // built-in agent catalog — bundled read-only personas (resources/
  // agent-catalogs); enabled ids live in app settings. The composer `#`
  // menu merges enabled ones; sendPrompt resolves the current prompt via
  // resolveEnabledBuiltInAgent at send time.
  listBuiltInAgents: (locale: string) =>
    invoke<BuiltInAgentCatalogView>("list_built_in_agents", { locale }),
  setBuiltInAgentEnabled: (agentId: string, enabled: boolean) =>
    invoke<null>("set_built_in_agent_enabled", { agentId, enabled }),
  setBuiltInAgentDivisionEnabled: (divisionId: string, enabled: boolean) =>
    invoke<null>("set_built_in_agent_division_enabled", { divisionId, enabled }),
  getBuiltInAgentPrompt: (agentId: string) =>
    invoke<BuiltInAgentPrompt>("get_built_in_agent_prompt", { agentId }),
  resolveEnabledBuiltInAgent: (agentId: string) =>
    invoke<ResolvedBuiltInAgent>("resolve_enabled_built_in_agent", { agentId }),
  // custom prompts — markdown + frontmatter files under
  // <root>/.ccgui/prompts (workspace scope) or ~/.ccgui-next/prompts
  // (global scope); picked via the composer `!` menu, managed in settings.
  listPrompts: (path: string) =>
    withGrantRetry(() => invoke<CustomPromptEntry[]>("prompts_list", { path })),
  createPrompt: (
    path: string,
    scope: PromptScope,
    input: { name: string; description?: string; argumentHint?: string; content: string },
  ) =>
    withGrantRetry(() =>
      invoke<CustomPromptEntry>("prompts_create", { path, scope, ...input }),
    ),
  /** Partial update keyed by the entry's current file path. */
  updatePrompt: (
    path: string,
    promptPath: string,
    updates: { name?: string; description?: string; argumentHint?: string; content?: string },
  ) =>
    withGrantRetry(() =>
      invoke<CustomPromptEntry>("prompts_update", { path, promptPath, updates }),
    ),
  deletePrompt: (path: string, promptPath: string) =>
    withGrantRetry(() => invoke<boolean>("prompts_delete", { path, promptPath })),
  /** Move a prompt file between the workspace and global directories. */
  movePrompt: (path: string, promptPath: string, scope: PromptScope) =>
    withGrantRetry(() =>
      invoke<CustomPromptEntry>("prompts_move", { path, promptPath, scope }),
    ),
  /** Absolute prompts directories for a workspace root (settings display). */
  promptsDirs: (path: string) => invoke<PromptDirs>("prompts_dirs", { path }),
  // granted directories (desktop-only commands; the settings list hides on web)
  listGrantedRoots: () => invoke<string[]>("list_granted_roots"),
  /** Directory a grant for `path` would cover (path itself when a dir, else
   * its parent) — the grant card shows this before the user approves. */
  grantScope: (path: string) => invoke<string>("grant_scope", { path }),
  /** Persist a user-approved directory grant; subsequent claude launches
   * receive it as --add-dir. */
  grantRoot: (path: string) => invoke<void>("grant_root", { path }),
  /** Answer a pending AskUserQuestion card (claude control protocol).
   * `answers` maps each question's text to the chosen label(s); null = the
   * user skipped the question. Routed by run id (falls back to session id). */
  answerQuestion: (
    sessionId: string,
    requestId: string,
    answers: Record<string, string | string[]> | null,
  ) => invoke<void>("answer_question", { sessionId, requestId, answers }),
  /** 提交计划审批决策（approve / request_changes / defer）。重复提交同一
   *  revision 返回 conflict 与当前状态，不会重复执行。 */
  respondPlanReview: (
    planId: string,
    expectedRevision: number,
    decision: PlanReviewDecision,
    feedback?: string,
  ) =>
    invoke<PlanRespondOutcome>("respond_plan_review", {
      planId,
      expectedRevision,
      decision,
      feedback: feedback ?? null,
    }),
  /** 会话的计划审批历史（重启后历史页加载；按 planId/revision 去重）。 */
  listPlanReviews: (engine: string, sessionId: string) =>
    invoke<PlanReview[]>("list_plan_reviews", { engine, sessionId }),
  revokeGrantedRoot: (path: string) => invoke<void>("revoke_granted_root", { path }),
  // Claude "always allow" rules per registered workspace (desktop-only; the
  // web bridge does not dispatch these, the settings card hides on web)
  listClaudeAllowRules: () => invoke<ClaudeAllowRules[]>("claude_allow_rules_list"),
  /** Removes `rules` from one workspace's `permissions.allow`; rejects with
   *  `ClaudeAllowRulesError` (`conflict` when `version` is stale). */
  revokeClaudeAllowRules: (workspace: string, rules: string[], version: string) =>
    invoke<ClaudeAllowRules>("claude_allow_rules_revoke", {
      request: { workspace, rules, version },
    }),
  // git
  gitStatus: (path: string) => invoke<GitStatus>("git_status", { path }),
  /** Working-tree root of the repository `path` is in (status paths are relative to it). */
  gitRepoRoot: (path: string) => invoke<string>("git_repo_root", { path }),
  gitRepositorySummaries: (paths: string[]) =>
    invoke<RepositorySummary[]>("git_repository_summaries", { paths }),
  /** Owner avatars for sidebar rows (GitHub `origin` remote → login). */
  gitWorkspaceOwners: (paths: string[]) =>
    invoke<WorkspaceOwner[]>("git_workspace_owners", { paths }),
  gitFileColors: (path: string, files: string[]) =>
    invoke<Record<string, FileTreeColor>>("git_file_colors", { path, files }),
  gitTreeStatus: (levels: GitTreeLevel[]) =>
    invoke<GitTreeStatus>("git_tree_status", { levels }),
  gitDiff: (path: string, file: string, staged: boolean) =>
    invoke<string>("git_diff", { path, file, staged }),
  /** Image files diff as bytes, not patch text. */
  gitDiffImages: (path: string, file: string, staged: boolean) =>
    invoke<GitImageDiff>("git_diff_images", { path, file, staged }),
  /** Every file a branch or one commit changed, with its patch. */
  gitScopeChanges: (path: string, scope: GitReviewScope) =>
    invoke<GitScopeFile[]>("git_scope_changes", { path, scope }),
  /** One file's patch within the scope; empty when the scope left it alone. */
  gitScopeDiff: (path: string, scope: GitReviewScope, file: string) =>
    invoke<string>("git_scope_diff", { path, scope, file }),
  gitScopeImages: (path: string, scope: GitReviewScope, file: string) =>
    invoke<GitImageDiff>("git_scope_images", { path, scope, file }),
  /** The branch a review compares with until the user picks another. */
  gitReviewBase: (path: string) => invoke<string | null>("git_review_base", { path }),
  /** Newest commits of the checkout, or those matching the query. */
  gitCommits: (path: string, query: string) => invoke<GitCommitInfo[]>("git_commits", { path, query }),
  gitStage: (path: string, files: string[]) => invoke<void>("git_stage", { path, files }),
  gitUnstage: (path: string, files: string[]) =>
    invoke<void>("git_unstage", { path, files }),
  gitDiscard: (path: string, files: string[]) =>
    invoke<void>("git_discard", { path, files }),
  gitCommit: (path: string, message: string) =>
    invoke<string>("git_commit", { path, message }),
  gitPush: (path: string) => invoke<void>("git_push", { path }),
  /** The platform page for a new PR of the current branch (read-only, no network). */
  gitPullRequestTarget: (path: string) =>
    invoke<{ url: string; branch: string; base: string; pushed: boolean }>("git_pull_request_target", { path }),
  gitPull: (path: string) => invoke<void>("git_pull", { path }),
  gitBranches: (path: string) => invoke<BranchInfo[]>("git_branches", { path }),
  gitCheckout: (path: string, branch: string) =>
    invoke<void>("git_checkout", { path, branch }),
  gitCreateBranch: (path: string, name: string) =>
    invoke<void>("git_create_branch", { path, name }),
  gitInit: (path: string) => invoke<void>("git_init", { path }),
  // git worktree (子工作区)
  gitWorktreeList: (repoPath: string) =>
    invoke<WorktreeInfo[]>("git_worktree_list", { repoPath }),
  /** Starts a background worktree creation; progress arrives on
   *  "worktree://create-progress" events keyed by creationId. The invoke
   *  promise resolves when the pipeline settles (failure also arrives as a
   *  failed-stage event). */
  gitWorktreeCreate: (creationId: string, args: WorktreeCreateArgs) =>
    invoke<void>("git_worktree_create", { creationId, args }),
  gitWorktreeCreateCancel: (creationId: string) =>
    invoke<boolean>("git_worktree_create_cancel", { creationId }),
  gitWorktreeRemove: (
    repoPath: string,
    worktreePath: string,
    branch: string | null,
    deleteBranch: boolean,
  ) =>
    invoke<WorktreeRemoveResult>("git_worktree_remove", {
      repoPath,
      worktreePath,
      branch,
      deleteBranch,
    }),
  gitBranchMerged: (repoPath: string, branch: string, base: string) =>
    invoke<boolean>("git_branch_merged", { repoPath, branch, base }),
  gitResolvePr: (
    repoPath: string,
    input: string,
    suggestedBranch: string,
    worktreePath: string,
  ) =>
    invoke<PrPreview>("git_resolve_pr", {
      repoPath,
      input,
      suggestedBranch,
      worktreePath,
    }),
  // open-app
  openWorkspaceIn: (path: string, options: { appName: string; args?: string[] }) =>
    invoke<void>("open_workspace_in", { path, app: options.appName, args: options.args ?? [] }),
  /** Launch a user-picked custom program with the workspace path as argument. */
  openCustomProgram: (executablePath: string, path: string) =>
    invoke<void>("open_custom_program", { executablePath, path }),
  /** OS icon for a program executable as a PNG data URL (null when none). */
  getProgramIcon: (executablePath: string) =>
    invoke<string | null>("get_program_icon", { executablePath }),
  revealInFileManager: (path: string) =>
    invoke<void>("reveal_in_file_manager", { path }),
  /** Local .html/.htm/.xhtml in the default web browser (desktop only: the
   *  remote web bridge would open it on the host, not for the remote user). */
  openInBrowser: (path: string) => invoke<void>("open_in_browser", { path }),
  // metrics
  appMetrics: () => invoke<AppMetrics>("app_metrics"),
  performanceDiagnostics: () => invoke<NativePerformanceDiagnostics>("performance_diagnostics"),
  performanceDiagnosticsEnabled: () => invoke<boolean>("performance_diagnostics_enabled"),
  performanceDiagnosticsSetEnabled: (enabled: boolean) => invoke<boolean>("performance_diagnostics_set_enabled", { enabled }),
  // plugins
  pluginList: () => invoke<PluginInfo[]>("plugin_list"),
  pluginInstallFromPath: (path: string) =>
    invoke<PluginInfo>("plugin_install_from_path", { path }),
  pluginUninstall: (id: string, deleteData: boolean) =>
    invoke<void>("plugin_uninstall", { id, deleteData }),
  pluginSetEnabled: (id: string, enabled: boolean) =>
    invoke<PluginInfo>("plugin_set_enabled", { id, enabled }),
  pluginQuarantine: (id: string, error: string) =>
    invoke<PluginInfo>("plugin_quarantine", { id, error }),
  pluginReadFile: (id: string, name: string) =>
    invoke<string>("plugin_read_file", { id, name }),
  /** One declared artwork file of an installed plugin as a data URL. The
   *  webview has no filesystem access, so locally installed plugins get their
   *  icon/gallery through this path-scoped read. */
  pluginReadArtwork: (id: string, path: string) =>
    invoke<string>("plugin_read_artwork", { id, path }),
  pluginStorageGet: (id: string, key: string) =>
    invoke<unknown>("plugin_storage_get", { id, key }),
  pluginStorageSet: (id: string, key: string, value: unknown) =>
    invokePersisted<void>(`plugin-storage:${id}\0${key}`, "plugin_storage_set", { id, key, value }),
  pluginStorageDelete: (id: string, key: string) =>
    invokePersisted<void>(`plugin-storage:${id}\0${key}`, "plugin_storage_delete", { id, key }),
  pluginWorkspaceMetadata: (pluginId: string, workspacePath: string) =>
    invoke<PluginWorkspaceMetadata>("workspace_metadata", { pluginId, workspacePath }),
  pluginDocumentStorageGetLocation: (pluginId: string) =>
    invoke<PluginDocumentStorageLocationResponse>("plugin_document_storage_get_location", {
      pluginId,
    }),
  pluginDocumentStorageSelectLocation: (
    pluginId: string,
    kind: PluginDocumentStorageLocationKind,
    customPath: string | null,
  ) =>
    invoke<PluginDocumentStorageLocationResponse>("plugin_document_storage_select_location", {
      pluginId,
      kind,
      customPath,
    }),
  pluginDocumentStorageReadText: (pluginId: string, relativePath: string) =>
    invoke<PluginDocumentReadResponse | null>("plugin_document_storage_read_text", {
      pluginId,
      relativePath,
    }),
  pluginDocumentStorageWriteTextAtomic: (
    pluginId: string,
    relativePath: string,
    content: string,
    expectedVersion: string | null,
  ) =>
    invoke<PluginDocumentWriteResponse>("plugin_document_storage_write_text_atomic", {
      pluginId,
      relativePath,
      content,
      expectedVersion,
    }),
  pluginDocumentStorageRemove: (
    pluginId: string,
    relativePath: string,
    expectedVersion: string | null,
  ) =>
    invoke<PluginDocumentRemoveResponse>("plugin_document_storage_remove", {
      pluginId,
      relativePath,
      expectedVersion,
    }),
  pluginDocumentStorageList: (pluginId: string, prefix?: string) =>
    invoke<string[]>("plugin_document_storage_list", { pluginId, prefix: prefix ?? null }),
  // plugin marketplace (Phase 3, plan §6) — install is desktop-only on the
  // web bridge; fetch/checkUpdates ride the read-only whitelist.
  pluginFetchIndex: (force = false) =>
    invoke<MarketPlugin[]>("plugin_fetch_index", { force }),
  /** 编辑精选（featured.json）。软依赖：后端把「文件缺失 / 拉不到」都折成空
   *  数组，前端拿空数组就不渲染轮播区 —— 市场表格不受影响。调用顺序上要排在
   *  pluginFetchIndex 之后：它校验 id 用的是索引缓存，先拿到索引就不会重复
   *  拉取那一批详情。 */
  pluginFetchFeatured: (force = false) =>
    invoke<FeaturedPlugin[]>("plugin_fetch_featured", { force }),
  /** Long-form intro (README.md from the plugin repo's default branch) for
   *  the market detail page. Fetched on open, cached backend-side for 1h. */
  pluginFetchMarketReadme: (id: string) =>
    invoke<string>("plugin_fetch_market_readme", { id }),
  pluginInstallFromMarketplace: (id: string) =>
    invoke<PluginInfo>("plugin_install_from_marketplace", { id }),
  pluginCheckUpdates: () => invoke<PluginUpdate[]>("plugin_check_updates"),
  /** 内置「插件开发」skill 的落盘：幂等地同步进各引擎的 skills 根（Claude /
   *  Codex / ~/.agents）。插件中心的「创建插件」在开新会话前调一次，这样
   *  `/ccgui-plugin-creator` 在引擎侧确实存在、可被解析。 */
  creatorSkillInstall: () => invoke<CreatorSkillReport>("creator_skill_install"),
  // usage analytics: the backend sends one page view per launch (desktop-only switch)
  analyticsEnabledGet: () => invoke<boolean>("analytics_enabled_get"),
  analyticsEnabledSet: (enabled: boolean) => invoke<void>("analytics_enabled_set", { enabled }),
  // web access (start/stop are desktop-only; the bridge answers status too)
  webDevices: () => invoke<WebDevice[]>("web_devices"),
  webDeviceApprove: (id: string) => invoke<boolean>("web_device_approve", { id }),
  webDeviceRevoke: (id: string) => invoke<boolean>("web_device_revoke", { id }),
  webDeviceRename: (id: string, name: string) =>
    invoke<boolean>("web_device_rename", { id, name }),
  webRelayStatus: () => invoke<RelayInfo | null>("web_relay_status"),
  webRelayStart: (url: string, key: string) => invoke<RelayInfo>("web_relay_start", { url, key }),
  webRelayStop: () => invoke<void>("web_relay_stop"),
  /** 无人值守 marker: remembers the relay across launches. Turning it on also
   *  needs a dial (`webRelayStart`) — the card does both. */
  webRelayUnattended: (enabled: boolean) =>
    invoke<void>("web_relay_unattended_set", { enabled }),
  /** Is a browser driving this machine through the relay right now? */
  remoteControlActive: () => invoke<boolean>("remote_control_active"),
  /** Replace the pairing key now instead of waiting for the automatic
   *  rotation. Desktop-only — a phone rotating it would lock others out. */
  rotateWebPairKey: () => invoke<string>("rotate_web_pair_key"),
  /** Write the deploy pack (source + wrangler project + how-to) to `path` as a
   *  STORE-only zip; resolves with the relay key baked into it. */
  relayDeployPack: (path: string, key: string | null) =>
    invoke<string>("relay_deploy_pack", { path, key }),
  /** Deploy the relay Worker into the token's account: creates the Durable
   *  Object class, its binding and a freshly minted key in one upload.
   *  `accountId` is only needed for account-owned tokens (`cfat_…`), which
   *  Cloudflare does not let list their own accounts. The key is never taken
   *  from the caller — it is the only guard on the agent endpoint. */
  relayDeploy: (token: string, accountId: string | null) =>
    invoke<RelayDeployResult>("relay_deploy", { token, accountId }),
  webAccessStart: () => invoke<WebAccessInfo>("web_access_start"),
  webAccessStop: () => invoke<void>("web_access_stop"),
  webAccessStatus: () => invoke<WebAccessInfo | null>("web_access_status"),
  webAccessAvailableIps: () => invoke<LanIpEntry[]>("web_access_available_ips"),
  webAccessRotateToken: () => invoke<string>("web_access_rotate_token"),
  // DeepSeek Harness local host (dsh web --host H --port P)
  dshHostStatus: () => invoke<DshHostStatus>("dsh_host_status"),
  dshHostStart: () => invoke<DshHostStatus>("dsh_host_start"),
  dshHostStop: () => invoke<{ ok: boolean }>("dsh_host_stop"),
  // managed-CLI lifecycle (CLI 管理 header: version probe + install/update)
  cliVersionStatus: (engine: string) =>
    invoke<CliVersionStatus>("cli_version_status", { engine }),
  cliUpdatePlan: (engine: string) =>
    invoke<CliUpdatePlan>("cli_update_plan", { engine }),
  cliUpdate: (engine: string, runId: string) =>
    invoke<{ ok: boolean; version: string | null }>("cli_update", { engine, runId }),
  /** Every copy of the CLI with its version (runs `--version` on each). */
  cliInstallations: (engine: string) =>
    invoke<CliInstallReport>("cli_installations", { engine }),
};

// ── ccpl account ────────────────────────────────────────────────────────────

/** `account_usage_query` request: local `YYYY-MM-DD` days, inclusive. */
export interface AccountUsageQuery {
  from: string;
  to: string;
  bucket?: "day" | "hour";
  /** Minutes east of UTC (480 for UTC+8). */
  tzOffsetMinutes: number;
  /** Fill each row's `timed*` sums (for the average output speed). */
  includeTiming?: boolean;
}

/** One local day × CLI × model × project group (src-tauri usage_stats). */
export interface AccountUsageRow {
  bucket: string;
  engine: string;
  model: string;
  project?: string | null;
  sessions: number;
  requests: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  /** Estimated USD; null when the model has no known price. */
  cost?: number | null;
  /** With `includeTiming`: requests whose speed is known (≥ 1 s, ≥ 50
   *  output tokens), their output tokens and summed duration (ms). */
  timedRequests?: number;
  timedOutput?: number;
  timedMs?: number;
}

export interface AccountUsageResponse {
  rows: AccountUsageRow[];
  /** First local day with any recorded usage. */
  firstDay?: string | null;
  scannedAt?: number | null;
  /** An incremental scan of the CLI logs is still running. */
  scanning: boolean;
  unknownModels: string[];
}

/** `account_usage_events` request: local days, optional engine / model. */
export interface AccountUsageEventsQuery {
  from: string;
  to: string;
  tzOffsetMinutes: number;
  engine?: string | null;
  model?: string | null;
  offset: number;
  /** 1–500. */
  limit: number;
}

/** One model response from the local CLI logs. */
export interface AccountUsageEvent {
  tsMs: number;
  engine: string;
  model: string;
  project?: string | null;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  /** Request start to finished reply; null when the log could not tell. */
  durationMs?: number | null;
  cost?: number | null;
}

export interface AccountUsageEventsPage {
  rows: AccountUsageEvent[];
  total: number;
  offset: number;
  limit: number;
  scannedAt?: number | null;
  scanning: boolean;
}

export interface AccountPriceInfo {
  source: "bundled" | "online";
  snapshotDate: string;
  /** Epoch ms the online copy was saved; null for the bundled snapshot. */
  updatedAt?: number | null;
  models: number;
}

/** USD per token; all null when the model has no known price. */
export interface AccountModelPrice {
  model: string;
  /** Price-table entry the model resolved to. */
  matched?: string | null;
  input?: number | null;
  output?: number | null;
  /** null with a known input: cache traffic is costed at the input rate. */
  cacheRead?: number | null;
  cacheWrite?: number | null;
  /** Higher prices of requests with long prompts, smallest limit first. */
  longContext?: AccountLongPrice[];
}

/** USD per token the whole request is billed at once its prompt (cached
 *  tokens included) has more than `above` tokens. */
export interface AccountLongPrice {
  above: number;
  input: number;
  output: number;
  cacheRead?: number | null;
  cacheWrite?: number | null;
}

export interface AccountModelPrices {
  info: AccountPriceInfo;
  models: AccountModelPrice[];
}

export interface AccountScanSummary {
  filesScanned: number;
  eventsAdded: number;
  durationMs: number;
  scannedAt: number;
}

/** Saved ccpl account; the token itself never leaves the backend here. */
export interface CcplAccountStatus {
  signedIn: boolean;
  baseUrl: string;
  username: string;
  tokenHint: string;
  /** Group type the channels were written for at sign-in; "" = not detected. */
  provider: CcplProvider | "";
}

/** A ccpl token belongs to exactly one group; its type decides which engine
 *  the token works with. */
export type CcplProvider = "anthropic" | "codex" | "grok" | "antigravity";

/** Sign in with an existing `sk-…` token (e.g. one issued on the ccpl web
 *  console); the backend checks it against `GET /v1/me` before saving. */
export interface CcplTokenForm {
  baseUrl: string;
  token: string;
}

/** Login / register result. `token` is handed over once so the page can write
 *  it into the ccpl channel of the engine its group serves. */
export interface CcplSession {
  baseUrl: string;
  username: string;
  token: string;
  quotaPending: boolean;
  /** From the server's `provider` field, else `/v1/models` owners; "" = unknown. */
  provider: CcplProvider | "";
}

export interface CcplStatRow {
  key: string;
  requests: number;
  failures: number;
  inputTokens: number;
  outputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  costNano: number;
}

/** `GET /v1/me` on the ccpl server. */
export interface CcplMe {
  username?: string;
  label?: string;
  hint: string;
  quotaPending: boolean;
  /** Effective daily cap in USD; 0 = none (or not yet granted when quotaPending). */
  dailyLimit: number;
  dailySpent: number;
  expiresAt?: string;
  models: string[];
  restricted: boolean;
  range: string;
  usage: { total: CcplStatRow; models: CcplStatRow[]; days: CcplStatRow[] };
  announcement?: { text: string; level: string };
  /** Current group type; absent on ccpl servers older than this field. */
  provider?: CcplProvider;
  /** Every group type the token can use, main group first: Claude and Codex
   *  when an admin also gave it a Codex group. Absent on older servers. */
  providers?: CcplProvider[];
  /** Pool (group id) the token's requests go to right now. */
  group?: string;
  /** Pools the token may switch between: the shared pools plus its own group. */
  groups?: string[];
  /** The token's own group assigned by the admin; "" when it only has shared pools. */
  ownGroup?: string;
}

// ── Channel quota / official subscription limits ────────────────────────────

/** Service a channel's quota comes from: a recognized third-party service,
 *  or "ccpl" for channels carrying the signed-in ccpl account's token. */
export type ChannelQuotaService =
  | "deepseek"
  | "openrouter"
  | "siliconflow"
  | "kimi"
  | "zhipu"
  | "minimax"
  | "ccpl";

/** One rolling window, as `usage_limits` reports it (same shape for the
 *  official limits and third-party Coding Plans). */
export interface QuotaWindow {
  /** "five_hour" / "seven_day" / "weekly" / "session" / "monthly" / "scoped:<model>"… */
  id: string;
  kind: "session" | "weekly" | "other";
  /** Model name of a model-scoped window ("Opus", "Fable"…). */
  label: string | null;
  /** 0–100. */
  usedPercent: number;
  windowSeconds: number | null;
  /** Epoch ms. */
  resetsAt: number | null;
}

export interface ChannelQuotaBalance {
  /** Currency code as the service reports it ("CNY", "USD"). */
  currency: string;
  amount: number;
  /** Credits bought in total, when reported (OpenRouter). */
  total: number | null;
}

/** `channel_quota_get`: never carries the key. */
export interface ChannelQuota {
  /** "empty": the service answered, nothing to show (e.g. no Coding Plan). */
  status: "ok" | "empty" | "unsupported" | "error";
  service: Exclude<ChannelQuotaService, "ccpl"> | null;
  plan: string | null;
  balances: ChannelQuotaBalance[];
  windows: QuotaWindow[];
  /** When the data shown was fetched; an error keeps the last good data. */
  fetchedAt: number | null;
  /** While backing off: no request before this time. */
  retryAt: number | null;
  error: "network" | "rateLimited" | "auth" | "http" | "unexpected" | "api" | null;
  httpStatus: number | null;
  /** The service's own explanation (key masked), for "api" errors. */
  detail: string | null;
  host: string | null;
}

export type OfficialLimitsProvider = "claude" | "codex";

/** `usage_limits_get` / `usage_limits_cached` (same shape as the plugin
 *  SDK's UsageLimitProvider). */
export interface OfficialLimits {
  id: OfficialLimitsProvider;
  status: "ok" | "signedOut" | "expired" | "rateLimited" | "offline" | "error";
  plan: string | null;
  windows: QuotaWindow[];
  extra: { usedUsd: number; limitUsd: number } | null;
  fetchedAt: number | null;
  retryAt: number | null;
  error: string | null;
  host: string;
}

export interface OfficialLimitsResponse {
  providers: OfficialLimits[];
}

