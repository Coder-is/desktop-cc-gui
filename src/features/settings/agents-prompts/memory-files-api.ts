/**
 * 全局记忆文件 IPC（`memory_files_*`，后端 `src-tauri/src/memory_files.rs`）。
 * 只在桌面端可用：Web 访问端不分发这些命令（它们读写各 CLI 自己目录里的文件）。
 * 前端只传引擎 id，文件位置一律由后端解析。
 */
import { invoke } from "@/lib/transport";

export type MemoryFileEngine = "claude" | "codex" | "opencode";

export interface MemoryFileInfo {
  engine: MemoryFileEngine;
  path: string;
  exists: boolean;
  size: number | null;
  /** Unix 毫秒。 */
  modifiedMs: number | null;
  /** Codex：非空的 AGENTS.override.md 存在时，Codex 读它而不读这个文件。 */
  overriddenBy?: string;
  /** 文件不存在时引擎改读的文件（OpenCode 读 ~/.claude/CLAUDE.md）。 */
  fallback?: string;
}

export interface MemoryFileContent {
  info: MemoryFileInfo;
  content: string;
  /** 打开时的内容哈希（文件不存在为空串）；保存时后端比对。 */
  version: string;
  lineEnding: "lf" | "crlf";
  bom: boolean;
}

export type MemoryFileErrorCode =
  | "not_found"
  | "conflict"
  | "too_large"
  | "encoding"
  | "invalid_input"
  | "io";

export class MemoryFileError extends Error {
  readonly code: MemoryFileErrorCode;
  constructor(code: MemoryFileErrorCode, message: string) {
    super(message);
    this.name = "MemoryFileError";
    this.code = code;
  }
}

function normalize(error: unknown): MemoryFileError {
  if (error instanceof MemoryFileError) return error;
  if (typeof error === "object" && error !== null) {
    const record = error as { code?: unknown; message?: unknown };
    return new MemoryFileError(
      typeof record.code === "string" ? (record.code as MemoryFileErrorCode) : "io",
      typeof record.message === "string" ? record.message : String(error),
    );
  }
  return new MemoryFileError("io", String(error));
}

export const memoryFilesApi = {
  list: async (): Promise<MemoryFileInfo[]> => {
    try {
      return await invoke<MemoryFileInfo[]>("memory_files_list");
    } catch (error) {
      throw normalize(error);
    }
  },
  read: async (engine: MemoryFileEngine): Promise<MemoryFileContent> => {
    try {
      return await invoke<MemoryFileContent>("memory_file_read", { engine });
    } catch (error) {
      throw normalize(error);
    }
  },
  /** 保存（文件不存在时创建）。打开后文件被改过时以 `conflict` 拒绝，`force` 覆盖。 */
  write: async (request: {
    engine: MemoryFileEngine;
    content: string;
    expectedVersion: string;
    force?: boolean;
    lineEnding?: "lf" | "crlf";
    bom?: boolean;
  }): Promise<MemoryFileContent> => {
    try {
      return await invoke<MemoryFileContent>("memory_file_write", { request });
    } catch (error) {
      throw normalize(error);
    }
  },
};
