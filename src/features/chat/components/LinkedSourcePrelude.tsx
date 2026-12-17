import { memo, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import ChevronRight from "lucide-react/dist/esm/icons/chevron-right";
import { Collapsible } from "@/components/application/collapsible/collapsible";
import { cx } from "@/utils/cx";
import { useChatStore } from "../store";
import { sessionKey, type ActiveSession } from "../store/persistence";
import { engineName } from "../store/engine-handoff";
import { linkSuccessor, messagesBeforeCut, parseNativeKey, type SessionLink } from "../store/session-links";
import { SessionScope } from "../split/session-scope";
import { buildRows, collectToolKeys, rowKey } from "./timeline-rows";
import { TimelineRowView } from "./MessageTimeline";

/** 展开时先显示最近这么多轮，「显示更早的」每次再多这么多轮。 */
export const PRELUDE_TURNS = 20;
/** 与 §2.4 的展开/收起时长一致：收起动画结束后才卸载内容。 */
const COLLAPSE_MS = 300;

/**
 * 换引擎接着聊：窗口上方显示前面那段（原来的会话，只到切换的时候为止），中间一条分隔线，下面是
 * 新引擎的回复（同一个滚动区，见 MessageTimeline 的 `prelude`）。
 *
 * - 默认折叠成一行「前面在 X 里聊了 N 轮」，展开后显示最近 20 轮，可以继续往前看。
 * - 只读：没有分叉入口；复制照常。要在原会话里接着聊，用「单独打开」。
 * - 前面那段读不到（已删除、已归档、引擎不可用）时只显示一行说明，不影响下面的对话。
 */
export const LinkedSourcePrelude = memo(function LinkedSourcePrelude({
  link,
  targetEngine,
}: {
  link: SessionLink;
  targetEngine: string;
}) {
  const { t } = useTranslation();
  const { engine, sessionId, workspacePath } = link.source;
  const sourceKey = sessionKey(engine, sessionId, workspacePath);
  const session = useChatStore((s) => s.bySession[sourceKey]);
  const loadLinkedSource = useChatStore((s) => s.loadLinkedSource);
  const selectSession = useChatStore((s) => s.selectSession);
  const alwaysShowReplyDetails = useChatStore((s) => s.alwaysShowReplyDetails);
  const [expanded, setExpanded] = useState(false);
  const [mounted, setMounted] = useState(false);
  const [shownTurns, setShownTurns] = useState(PRELUDE_TURNS);

  // 读前面那段（已经在内存里的不重复读）。原会话不占标签页、在关闭缓存里，内存吃紧时可能被清掉：
  // 清掉了（会话状态变成没有）就再读一次。
  const notLoaded = session === undefined;
  useEffect(() => {
    if (notLoaded) void loadLinkedSource({ engine, sessionId, workspacePath });
  }, [notLoaded, loadLinkedSource, engine, sessionId, workspacePath]);

  // 收起动画结束后才卸载内容，下次展开回到最近 20 轮。
  useEffect(() => {
    if (expanded) {
      setMounted(true);
      return;
    }
    const timer = window.setTimeout(() => {
      setMounted(false);
      setShownTurns(PRELUDE_TURNS);
    }, COLLAPSE_MS);
    return () => window.clearTimeout(timer);
  }, [expanded]);

  const messages = useMemo(
    () => messagesBeforeCut(session?.messages ?? [], link.cutAt),
    [session?.messages, link.cutAt],
  );
  const userTurns = useMemo(() => messages.filter((m) => m.role === "user").length, [messages]);
  const hasMore = Boolean(session?.nextBefore);
  const loading = Boolean(session?.loading);
  const missing = Boolean(session?.error) && messages.length === 0;
  const showContent = expanded || mounted;

  const visibleMessages = useMemo(() => {
    if (!showContent) return [];
    let seen = 0;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role !== "user") continue;
      seen += 1;
      if (seen === shownTurns) return messages.slice(i);
    }
    return messages;
  }, [showContent, messages, shownTurns]);
  const rows = useMemo(() => buildRows(visibleMessages), [visibleMessages]);
  const seenTools = useMemo(() => new Set(collectToolKeys(rows)), [rows]);
  const hiddenTurns = Math.max(0, userTurns - shownTurns);
  const sourceTab = useMemo<ActiveSession>(
    () => ({ engine, sessionId, workspacePath }),
    [engine, sessionId, workspacePath],
  );

  const showEarlier = () => {
    if (hiddenTurns === 0 && hasMore) {
      void loadLinkedSource({ engine, sessionId, workspacePath }, true);
    }
    setShownTurns((n) => n + PRELUDE_TURNS);
  };

  const sourceName = engineName(engine);
  let summary: string;
  if (notLoaded || (loading && messages.length === 0)) summary = t("chat.linkedSourceLoading");
  else if (hasMore) summary = t("chat.linkedSourceSummaryMore", { engine: sourceName, count: userTurns });
  else summary = t("chat.linkedSourceSummary", { engine: sourceName, count: userTurns });

  return (
    <section aria-label={t("chat.linkedSourceRegion", { engine: sourceName })} className="pt-2">
      {missing ? (
        <p className="px-2 py-1.5 text-caption-1-regular text-text-tertiary">
          {t("chat.linkedSourceMissing", { engine: sourceName })}
        </p>
      ) : (
        <div className="flex items-center gap-2">
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded((open) => !open)}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-lg px-2 py-1.5 text-left text-caption-1-medium text-text-secondary transition-colors duration-150 ease hover:bg-background-secondary-hover"
          >
            <ChevronRight
              aria-hidden
              className={cx(
                "size-3.5 shrink-0 transition-transform duration-150 motion-reduce:transition-none",
                expanded && "rotate-90",
              )}
            />
            <span className="truncate">{summary}</span>
          </button>
          <button
            type="button"
            onClick={() => void selectSession(engine, sessionId, workspacePath)}
            title={t("chat.linkedSourceOpenHint")}
            className="shrink-0 cursor-pointer rounded-md px-2 py-1 text-caption-1-regular text-text-tertiary transition-colors duration-150 ease hover:bg-background-secondary-hover hover:text-text-primary"
          >
            {t("chat.linkedSourceOpen")}
          </button>
        </div>
      )}
      {!missing && (
        <Collapsible open={expanded} seconds={COLLAPSE_MS / 1000}>
          <div
            aria-hidden={!expanded || undefined}
            {...(!expanded ? { inert: "" } : {})}
            data-testid="linked-source-rows"
          >
            {showContent && (
              <SessionScope session={sourceTab}>
                {(hiddenTurns > 0 || hasMore) && (
                  <button
                    type="button"
                    onClick={showEarlier}
                    disabled={loading}
                    className="mx-auto my-2 block cursor-pointer rounded-full bg-background-tertiary-default px-3 py-1 text-caption-1-medium text-text-secondary hover:bg-background-secondary-hover disabled:cursor-default disabled:opacity-60"
                  >
                    {t("chat.linkedSourceShowEarlier")}
                  </button>
                )}
                {rows.map((row) => (
                  <div key={rowKey(row)} className="py-2">
                    <TimelineRowView
                      row={row}
                      workspacePath={workspacePath}
                      turnLive={false}
                      turnStartSeq={null}
                      autoExpand={false}
                      answered
                      thinkingAutoCollapse
                      alwaysShowReplyDetails={alwaysShowReplyDetails}
                      seenTools={seenTools}
                      forkAnchor={null}
                      sessionRemote={false}
                      forkPending={false}
                    />
                  </div>
                ))}
              </SessionScope>
            )}
          </div>
        </Collapsible>
      )}
      <div
        role="separator"
        className="my-2 flex items-center gap-3 text-caption-1-regular text-text-tertiary"
      >
        <span aria-hidden className="h-px flex-1 border-t border-border-secondary" />
        <span>{t("chat.linkedSourceDivider", { engine: engineName(targetEngine) })}</span>
        <span aria-hidden className="h-px flex-1 border-t border-border-secondary" />
      </div>
    </section>
  );
});

/**
 * 这个会话已经在别的引擎接着聊了：顶上一行说明和「打开」按钮。在这里继续发送也可以，但会和那边
 * 分开（那边看不到这里之后的内容）。接着聊的那个对话删除时关系一起删，这行随之消失。
 */
export function ContinuedElsewhereNotice({
  engine,
  sessionId,
}: {
  engine: string;
  sessionId: string | null;
}) {
  const { t } = useTranslation();
  // 只选字符串：选出新对象会让订阅每次都判定为变化。
  const successorKey = useChatStore((s) =>
    sessionId ? (linkSuccessor(s.sessionLinks, engine, sessionId)?.key ?? null) : null,
  );
  const successorWorkspace = useChatStore((s) =>
    successorKey ? (s.sessionLinks[successorKey]?.source.workspacePath ?? null) : null,
  );
  const selectSession = useChatStore((s) => s.selectSession);
  const next = successorKey ? parseNativeKey(successorKey) : null;
  if (!next || successorWorkspace === null) return null;
  return (
    <div
      role="status"
      className="mx-4 mt-3 flex items-center gap-3 rounded-lg border border-border-secondary px-3 py-2 text-caption-1-regular text-text-secondary"
    >
      <span className="min-w-0 flex-1">
        {t("chat.continuedElsewhere", { engine: engineName(next.engine) })}
      </span>
      <button
        type="button"
        onClick={() => void selectSession(next.engine, next.sessionId, successorWorkspace)}
        className="shrink-0 cursor-pointer rounded-md px-2 py-1 text-caption-1-medium text-text-primary transition-colors duration-150 ease hover:bg-background-secondary-hover"
      >
        {t("chat.continuedElsewhereOpen")}
      </button>
    </div>
  );
}

