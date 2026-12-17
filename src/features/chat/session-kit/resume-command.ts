/**
 * 「复制恢复命令」：把会话在终端里接着聊的那条命令。
 *
 * 只给 CLI 自己能按会话 ID 恢复、而且本应用的适配器恢复会话时用的正是这个
 * 参数的引擎（src-tauri/src/engine/*）：
 * - Claude Code：`--resume <id>`（claude.rs）
 * - Codex：`resume <id>` 子命令（codex.rs 的 `exec resume <id>`；交互版是 `codex resume <id>`）
 * - CodeBuddy：`-r <id>`（codebuddy.rs）
 * - Grok：`-r <id>`（grok.rs，`-s` 才是新建）
 * - Kimi：`--session <id>`（kimi.rs）
 *
 * 不给的：OpenCode、Qoder、DeepSeek Harness 由服务端 / ACP 握手续接，适配器不经命令行
 * 参数；MiniMax 的 `--session` 挂在 `exec` 子命令上，Pi / OMP 只在 rpc 模式下用、
 * Antigravity 只在 `--print` 下用，交互模式是否一样认没有核实过。
 *
 * 命令里不带目录：各 shell 的引号规则不同，工作区路径也不能进命令（见菜单提示）。
 */

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
/** 在 bash / zsh / cmd / PowerShell 里都能原样当一个词的 ID：不用加引号，也不能以 `-`
 *  开头（会被当成参数）。 */
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

interface ResumeSpec {
  /** 会话 ID 必须满足的形状；不满足就不给命令，不去拼一个可能被 shell 误读的串。 */
  id: RegExp;
  command: (id: string) => string;
}

const RESUME: Readonly<Record<string, ResumeSpec>> = {
  claude: { id: UUID, command: (id) => `claude --resume ${id}` },
  codex: { id: UUID, command: (id) => `codex resume ${id}` },
  codebuddy: { id: SAFE_ID, command: (id) => `codebuddy -r ${id}` },
  grok: { id: SAFE_ID, command: (id) => `grok -r ${id}` },
  kimi: { id: SAFE_ID, command: (id) => `kimi --session ${id}` },
};

/** 引擎能不能给出恢复命令（不看具体会话 ID）。 */
export function supportsResumeCommand(engine: string): boolean {
  return Object.hasOwn(RESUME, engine);
}

/** 这个会话的恢复命令；引擎不支持或会话 ID 不像原生 ID 时为 null。 */
export function resumeCommand(engine: string, sessionId: string): string | null {
  const spec = Object.hasOwn(RESUME, engine) ? RESUME[engine] : undefined;
  if (!spec || !spec.id.test(sessionId)) return null;
  return spec.command(sessionId);
}
