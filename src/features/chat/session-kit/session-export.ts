import type { TFunction } from "i18next";
import { ipc, type Message, type SessionMeta } from "@/lib/ipc";
import { copyText } from "@/lib/clipboard";
import { isWeb, pickSavePath } from "@/lib/platform";
import { sessionKey, useChatStore } from "../store";
import { buildSessionMarkdown, markdownFileName } from "./session-markdown";

/** Page size and the cap of one export: a session longer than this exports
 *  its most recent part and says so at the top. */
const PAGE_LIMIT = 500;
export const EXPORT_MAX_MESSAGES = 20_000;

export interface WholeSession {
  messages: Message[];
  /** Older history was left out at the cap. */
  truncated: boolean;
}

/** The session's whole history, from the same reader the timeline pages
 *  through. A tab that already holds the full history (live rows included)
 *  is used as is, so the export matches what is on screen. */
export async function loadWholeSession(session: SessionMeta): Promise<WholeSession> {
  const key = sessionKey(session.engine, session.sessionId, session.workspacePath);
  const open = useChatStore.getState().bySession[key];
  if (open && open.messages.length > 0 && open.nextBefore === null && !open.loading) {
    return { messages: open.messages, truncated: false };
  }
  const load = (before: number | null | undefined) =>
    session.remote && session.remotePath
      ? ipc.loadRemoteSessionPage(session.workspacePath, session.engine, session.sessionId, session.remotePath, PAGE_LIMIT, before)
      : before === undefined
        ? ipc.loadSessionPage(session.engine, session.sessionId, PAGE_LIMIT)
        : ipc.loadSessionPage(session.engine, session.sessionId, PAGE_LIMIT, before);
  const pages: Message[][] = [];
  let before: number | null | undefined = undefined;
  let total = 0;
  do {
    const page = await load(before);
    pages.push(page.messages);
    total += page.messages.length;
    before = page.nextBefore;
    if (page.messages.length === 0) break;
  } while (before != null && total < EXPORT_MAX_MESSAGES);
  return { messages: pages.reverse().flat(), truncated: before != null };
}

function sessionTitle(session: SessionMeta): string {
  return session.customTitle || session.title || session.sessionId.slice(0, 8);
}

/** The session as Markdown; `process` folds thinking and tool calls in. */
export async function sessionMarkdown(session: SessionMeta, process: boolean, t: TFunction): Promise<string> {
  const { messages, truncated } = await loadWholeSession(session);
  return buildSessionMarkdown(
    {
      title: sessionTitle(session),
      engine: session.engine,
      sessionId: session.sessionId,
      workspacePath: session.workspacePath,
      model: session.model,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      messages,
    },
    { process, truncated },
    t,
  );
}

/** 「导出为 Markdown」 (desktop only): save dialog first — nothing is read for a
 *  cancelled dialog — then the whole session with its process folded in. */
export async function exportSessionMarkdown(
  session: SessionMeta,
  t: TFunction,
): Promise<"saved" | "cancelled" | "unsupported"> {
  if (isWeb) return "unsupported";
  const filename = markdownFileName(sessionTitle(session), new Date(), t("sessionKit.mdUntitled"));
  const path = await pickSavePath(t("sessionKit.exportDialogTitle"), filename);
  if (!path) return "cancelled";
  const content = await sessionMarkdown(session, true, t);
  await ipc.writeFile(path, content);
  return "saved";
}

/** 「复制整段对话」: the same document with only questions and answers. */
export async function copySessionTranscript(session: SessionMeta, t: TFunction): Promise<boolean> {
  const content = await sessionMarkdown(session, false, t);
  return copyText(content);
}
