import type { Message } from "@/lib/ipc";
import { readStoredJson, writeStored } from "@/lib/storage";
import { sessionKey } from "./persistence";

/**
 * 换引擎接着聊：同一个窗口里，新引擎的会话接在原会话后面。
 *
 * 两个 CLI 各存各的会话，没法把同一个会话交给另一个引擎，所以「接着聊」其实是一串会话：
 * 新引擎的会话（键）→ 它前面那段（`source`）→ 再前面……。窗口里上面照常显示前面那段（只读、
 * 默认折叠），中间一条分隔线，下面是新引擎的回复；新引擎第一条消息带上前面整段的记录
 * （engine-handoff.ts）。
 *
 * 键是新会话的 `sessionKey`：还没发出第一条时是待发键（`new:<engine>:<workspace>`），拿到原生
 * id 后改到原生键（engine-events / messaging 的认领路径，见 `migrateSessionLink`）。
 * 存在本机 localStorage（同一台电脑的各个窗口共用）；网页端、手机端还看不到这串关系。
 */
export interface SessionLink {
  /** 上面那段：原来的会话。 */
  source: { engine: string; sessionId: string; workspacePath: string };
  /** 切换的时间（毫秒）。上面那段只显示到这里——之后有人在原会话里另外接着聊，那是分叉出去的，
   *  不属于这个窗口。 */
  cutAt: number;
  /** 第一条消息写出的前文记录文件 id（没写或写失败时没有）；这个对话删除时一起删。 */
  handoffId?: string;
}

export type SessionLinks = Record<string, SessionLink>;

const STORAGE_KEY = "ccgui-next.sessionLinks:v1";
/** 最多记这么多条（按切换时间留最新的），防止 localStorage 无限增长。 */
export const MAX_SESSION_LINKS = 500;

function isLink(value: unknown): value is SessionLink {
  const link = value as SessionLink;
  return (
    !!link &&
    typeof link === "object" &&
    !!link.source &&
    typeof link.source.engine === "string" &&
    typeof link.source.sessionId === "string" &&
    link.source.sessionId !== "" &&
    typeof link.source.workspacePath === "string" &&
    typeof link.cutAt === "number" &&
    Number.isFinite(link.cutAt) &&
    (link.handoffId === undefined || typeof link.handoffId === "string")
  );
}

export function readPersistedSessionLinks(): SessionLinks {
  return (
    readStoredJson(STORAGE_KEY, (raw) => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
      const out: SessionLinks = {};
      for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
        if (isLink(value)) out[key] = value;
      }
      return out;
    }) ?? {}
  );
}

export function persistSessionLinks(links: SessionLinks): void {
  let entries = Object.entries(links);
  if (entries.length > MAX_SESSION_LINKS) {
    entries = entries.sort((a, b) => b[1].cutAt - a[1].cutAt).slice(0, MAX_SESSION_LINKS);
  }
  writeStored(STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)));
}

/** 写入或删除一条（`link` 为 null 删除），返回新对象；没变化时原样返回。 */
export function withSessionLink(links: SessionLinks, key: string, link: SessionLink | null): SessionLinks {
  if (link === null) {
    if (!(key in links)) return links;
    const next = { ...links };
    delete next[key];
    return next;
  }
  return { ...links, [key]: link };
}

/** 待发会话拿到原生 id：关系跟着改到原生键。没有这条关系时原样返回。 */
export function migrateSessionLink(links: SessionLinks, fromKey: string, toKey: string): SessionLinks {
  const link = links[fromKey];
  if (!link || fromKey === toKey) return links;
  const next = { ...links, [toKey]: link };
  delete next[fromKey];
  return next;
}

/** 哪个会话接在这个会话后面（这个会话已在别的引擎接着聊）。有多个时取最近切过去的那个。 */
export function linkSuccessor(
  links: SessionLinks,
  engine: string,
  sessionId: string,
): { key: string; link: SessionLink } | null {
  let best: { key: string; link: SessionLink } | null = null;
  for (const [key, link] of Object.entries(links)) {
    if (key.startsWith("new:")) continue;
    if (link.source.engine !== engine || link.source.sessionId !== sessionId) continue;
    if (!best || link.cutAt > best.link.cutAt) best = { key, link };
  }
  return best;
}

/** 原生键 `engine/sessionId` 拆回两段；待发键返回 null。 */
export function parseNativeKey(key: string): { engine: string; sessionId: string } | null {
  if (key.startsWith("new:")) return null;
  const slash = key.indexOf("/");
  if (slash <= 0 || slash === key.length - 1) return null;
  return { engine: key.slice(0, slash), sessionId: key.slice(slash + 1) };
}

export function sourceKeyOf(link: SessionLink): string {
  return sessionKey(link.source.engine, link.source.sessionId, link.source.workspacePath);
}

/** 消息时间：RFC3339（claude / codex / pi）或纯数字的毫秒 / 秒（kimi / dsh）。读不出来时为 null。 */
function timeOf(message: Message): number | null {
  const ts = message.ts?.trim();
  if (!ts) return null;
  if (/^\d+$/.test(ts)) {
    const n = Number(ts);
    return n < 1e12 ? n * 1000 : n;
  }
  const parsed = Date.parse(ts);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * 上面那段只显示到切换的时候：从第一条时间晚于切换时间的消息起截掉（原会话之后另外接着聊的
 * 部分）。没有时间的行跟着前面的行走——工具行、思考行常常不带时间，它们属于切换前那一轮。
 */
export function messagesBeforeCut(messages: readonly Message[], cutAt: number): Message[] {
  const cut = messages.findIndex((message) => {
    const at = timeOf(message);
    return at !== null && at > cutAt;
  });
  return cut < 0 ? [...messages] : messages.slice(0, cut);
}
