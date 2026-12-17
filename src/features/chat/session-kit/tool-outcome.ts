/**
 * Whether a tool call failed, and its exit code — read from the result the
 * engine reported, for the timeline's failed rows, the process summary
 * (「N 个失败」), the anchor rail and the Markdown export alike.
 *
 * Failure signals, by engine family:
 * - an `isError` / `is_error` flag, at the top level or under `details`
 *   (Claude, kept by the host as `{ text, isError }`; pi / omp; OpenCode;
 *   Qoder; Codex app-server's settled items);
 * - a `status` of failed / error / declined / rejected (Codex file changes
 *   and MCP calls);
 * - a non-zero exit code. Codex leaves `exitCode: 1` unflagged on purpose —
 *   for a lone search command (`rg`, `grep`) it only means "no match" — so
 *   that case is decided here by the command;
 * - a bare `<tool_use_error>` string (a Claude result read before the host
 *   kept the flag).
 */

export interface ToolOutcome {
  failed: boolean;
  /** The command's exit code when the engine reported one (or a failed
   *  Claude Bash result spelled it out). */
  exitCode: number | null;
}

export interface ToolCallLike {
  /** Tool name, or the command itself for engines that label rows by it. */
  text: string;
  args?: unknown;
  result?: unknown;
}

const OK: ToolOutcome = { failed: false, exitCode: null };
const FAILED_STATUS = new Set(["failed", "failure", "error", "errored", "declined", "rejected"]);
/** Commands whose exit status 1 means "nothing matched", not a failure. */
const SEARCH_COMMANDS = new Set(["rg", "grep", "egrep", "fgrep", "ag", "ack", "findstr"]);
const QUESTION_TOOLS = new Set(["AskUserQuestion"]);

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readExitCode(record: Record<string, unknown> | null): number | null {
  if (!record) return null;
  for (const key of ["exitCode", "exit_code"]) {
    const value = record[key];
    if (typeof value === "number" && Number.isInteger(value)) return value;
  }
  return null;
}

/** Claude's failed Bash text opens with `Exit code N`; pi / omp end theirs
 *  with `Command exited with code N`. Only read from a result already known
 *  to have failed — never guessed from ordinary output. */
function exitCodeFromText(text: string): number | null {
  const head = /^\s*(?:Error: )?Exit code (-?\d+)\b/.exec(text);
  if (head) return Number(head[1]);
  const tail = /Command exited with code (-?\d+)\s*$/.exec(text);
  return tail ? Number(tail[1]) : null;
}

function failureText(record: Record<string, unknown>): string {
  for (const key of ["text", "stderr", "output", "aggregatedOutput", "error"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return "";
}

/** The command a shell-style call ran, when its arguments spell one out. */
export function commandOfCall(args: unknown): string | null {
  const record = asRecord(args);
  if (!record) return typeof args === "string" && args.trim() ? args.trim() : null;
  for (const key of ["command", "cmd", "script", "CommandLine", "commandLine"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (Array.isArray(value) && value.length > 0 && value.every((part) => typeof part === "string")) {
      return (value as string[]).join(" ").trim() || null;
    }
  }
  return null;
}

/** `bash -lc 'rg foo'` → `rg foo`: Codex runs every command through a shell
 *  (PowerShell on Windows). */
function unwrapShell(command: string): string {
  const trimmed = command.trim();
  const posix = /^"?(?:[^"\s]*[\\/])?(?:ba|z)?sh(?:\.exe)?"?\s+-l?c\s+(['"])([\s\S]*)\1$/i.exec(trimmed);
  if (posix) return posix[2];
  const powershell =
    /^"?(?:[^"]*[\\/])?(?:powershell|pwsh)(?:\.exe)?"?\s+(?:-NoProfile\s+)?-Command\s+(['"])([\s\S]*)\1$/i.exec(trimmed);
  return powershell ? powershell[2] : trimmed;
}

/** A single search command (no pipe or command list outside quotes): its
 *  exit status 1 is "no match". */
export function isLoneSearchCommand(command: string): boolean {
  const inner = unwrapShell(command).trim();
  // Quoted patterns (`rg "a|b"`) are arguments, not shell operators.
  const bare = inner.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, "''");
  if (!bare || /[|;&\n]/.test(bare)) return false;
  const words = bare.split(/\s+/);
  const first = (words[0] ?? "").replace(/^.*[\\/]/, "").replace(/\.exe$/i, "").toLowerCase();
  if (first === "git") return (words[1] ?? "").toLowerCase() === "grep";
  return SEARCH_COMMANDS.has(first);
}

function computeOutcome(call: ToolCallLike): ToolOutcome {
  const result = call.result;
  if (result == null) return OK;
  // A declined question is the user's answer, not a failed call (the live
  // stream drops it for the same reason; a reopened transcript still has it).
  if (QUESTION_TOOLS.has(call.text.trim())) return OK;
  if (typeof result === "string") {
    return /^\s*<tool_use_error>/.test(result) ? { failed: true, exitCode: null } : OK;
  }
  const record = asRecord(result);
  if (!record) return OK;
  const details = asRecord(record.details);
  const flagged =
    record.isError === true ||
    record.is_error === true ||
    details?.isError === true ||
    details?.is_error === true;
  const status = typeof record.status === "string" ? record.status.toLowerCase() : "";
  const reported = readExitCode(record) ?? readExitCode(details);
  if (flagged || FAILED_STATUS.has(status)) {
    return { failed: true, exitCode: reported ?? exitCodeFromText(failureText(record)) };
  }
  if (reported !== null && reported !== 0) {
    const command = commandOfCall(call.args) ?? call.text;
    const noMatch = reported === 1 && isLoneSearchCommand(command);
    return { failed: !noMatch, exitCode: reported };
  }
  return reported === null ? OK : { failed: false, exitCode: reported };
}

/** Rows and their payloads never change in place (a result patch replaces the
 *  row), so the verdict is cached per call object. */
const outcomeCache = new WeakMap<object, ToolOutcome>();

export function toolOutcome(call: ToolCallLike): ToolOutcome {
  const cached = outcomeCache.get(call);
  if (cached) return cached;
  const outcome = computeOutcome(call);
  outcomeCache.set(call, outcome);
  return outcome;
}
