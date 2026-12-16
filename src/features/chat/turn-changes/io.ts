/** Reading the files a turn touched and writing an undo / redo back.
 *
 *  Background reads (a card or the panel opening) go straight to
 *  `read_file`, never through the directory-grant prompt: a card scrolling
 *  into view must not pop a dialog. A file outside the allowed roots simply
 *  reads as unreadable and the view falls back to the records. Undo / redo
 *  are user actions, so they read and write through the prompting wrappers.
 *
 *  Content is compared as LF text; writes go back with the file's own
 *  encoding, BOM and line endings (read_file reports them). Removing a file
 *  moves it to the system trash, so even that is recoverable outside the
 *  app. */

import { errorText } from "@/lib/errors";
import { ipc, type FileContent } from "@/lib/ipc";
import { invoke } from "@/lib/transport";
import type { Content } from "./apply";
import { toLf } from "./ops";
import type { FileSnapshot } from "./reconstruct";
import { resolvePath, type TurnFile } from "./turns";

export interface FileMeta {
  encoding?: "utf-8" | "gbk";
  bom: boolean;
  lineEnding?: "lf" | "crlf" | "cr";
}

export interface ReadResult {
  snapshots: Map<string, FileSnapshot>;
  metas: Map<string, FileMeta>;
}

/** read_file's error for a missing file: the `stat` that opens it fails
 *  with "not found" (os error 2) or "path not found" (os error 3). */
function isMissing(err: unknown): boolean {
  const text = errorText(err);
  return /^stat /.test(text) && /\(os error [23]\)|No such file|not found|找不到/i.test(text);
}

async function readOne(
  path: string,
  prompt: boolean,
): Promise<{ snapshot: FileSnapshot; meta: FileMeta | null }> {
  try {
    const file = prompt
      ? await ipc.readFile(path)
      : await invoke<FileContent>("read_file", { path, encoding: null });
    if (file.kind !== "text" || file.text === null || file.truncated || file.decodeError || file.readOnly) {
      return { snapshot: { content: null, unreadable: true }, meta: null };
    }
    return {
      snapshot: { content: toLf(file.text) },
      meta: {
        encoding: file.encoding ?? undefined,
        bom: file.bom ?? false,
        lineEnding: file.lineEnding ?? undefined,
      },
    };
  } catch (err) {
    if (isMissing(err)) return { snapshot: { content: null }, meta: null };
    return { snapshot: { content: null, unreadable: true }, meta: null };
  }
}

/** Current content of every file of the turn, keyed by file key. */
export async function readTurnFiles(
  files: readonly TurnFile[],
  workspacePath: string,
  opts: { prompt: boolean },
): Promise<ReadResult> {
  const snapshots = new Map<string, FileSnapshot>();
  const metas = new Map<string, FileMeta>();
  // Sequential: a prompted read may raise the grant dialog, which asks once
  // per directory and must not stack.
  for (const file of files) {
    const { snapshot, meta } = await readOne(resolvePath(file.path, workspacePath), opts.prompt);
    snapshots.set(file.key, snapshot);
    if (meta) metas.set(file.key, meta);
  }
  return { snapshots, metas };
}

/** A recreated file has no line endings of its own to keep: follow the other
 *  files of the turn (a CRLF project stays CRLF). */
function commonMeta(metas: ReadonlyMap<string, FileMeta>): FileMeta {
  const counts = new Map<string, number>();
  for (const meta of metas.values()) {
    const key = meta.lineEnding ?? "lf";
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  let best: FileMeta["lineEnding"] = undefined;
  let bestCount = 0;
  for (const [key, count] of counts) {
    if (count > bestCount) {
      best = key as FileMeta["lineEnding"];
      bestCount = count;
    }
  }
  return { bom: false, lineEnding: best };
}

async function put(path: string, content: Content, previous: Content, meta: FileMeta): Promise<void> {
  if (content === null) {
    if (previous !== null) await ipc.trashItem(path);
    return;
  }
  await ipc.writeFile(path, content, meta.encoding, meta.bom, meta.lineEnding);
}

/** Write every planned file, or none: when one write fails, the files
 *  already written get their previous content back. Throws the failure. */
export async function writeTurnFiles(
  writes: readonly { file: TurnFile; content: Content }[],
  read: ReadResult,
  workspacePath: string,
): Promise<void> {
  const fallback = commonMeta(read.metas);
  const done: { path: string; previous: Content; meta: FileMeta }[] = [];
  try {
    for (const { file, content } of writes) {
      const path = resolvePath(file.path, workspacePath);
      const previous = read.snapshots.get(file.key)?.content ?? null;
      const meta = read.metas.get(file.key) ?? fallback;
      await put(path, content, previous, meta);
      done.push({ path, previous, meta });
    }
  } catch (err) {
    for (const { path, previous, meta } of done.reverse()) {
      try {
        if (previous === null) await ipc.trashItem(path);
        else await ipc.writeFile(path, previous, meta.encoding, meta.bom, meta.lineEnding);
      } catch {
        // Best effort: the error below names the failure the user sees.
      }
    }
    throw err;
  }
}
