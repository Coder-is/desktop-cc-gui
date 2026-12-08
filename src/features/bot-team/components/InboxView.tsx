import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/base/buttons/button";
import { cx } from "@/utils/cx";
import { useBotStore } from "@/features/bots/bot-store";
import { unreadCount, useInboxStore, type InboxItem } from "../inbox";

const Markdown = lazy(() => import("@/features/chat/components/Markdown"));

type Filter = "unread" | "all";

const STATUS_KEYS: Record<string, string> = {
  ok: "botTeam.statusOk",
  error: "botTeam.statusError",
  cancelled: "botTeam.statusCancelled",
  running: "botTeam.statusRunning",
};

/** 收件箱：所有定时任务跑完的结果，未读在前可筛选；点开即已读。 */
export function InboxView() {
  const { t } = useTranslation();
  const { items, loaded, error, load, mark } = useInboxStore();
  const bots = useBotStore((s) => s.bots);
  const [filter, setFilter] = useState<Filter>("unread");
  const [openId, setOpenId] = useState<string | null>(null);

  useEffect(() => {
    void load();
  }, [load]);

  // The row being read stays in the 未读 list until it is closed.
  const shown = useMemo(
    () => (filter === "unread" ? items.filter((i) => !i.run.read || i.run.id === openId) : items),
    [filter, items, openId],
  );
  const unread = unreadCount(items);
  const botName = (id: string) => bots.find((b) => b.id === id)?.name ?? id;
  const open = (item: InboxItem) => {
    setOpenId((current) => (current === item.run.id ? null : item.run.id));
    if (!item.run.read) void mark([item], true).catch(() => {});
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-2 border-b border-separator-border px-5 py-3">
        <h2 className="flex-1 text-body-medium text-text-primary">{t("botTeam.inbox")}</h2>
        {(["unread", "all"] as Filter[]).map((value) => (
          <Button key={value} size="xs" variant={filter === value ? "primary" : "ghost"} onClick={() => setFilter(value)}>
            {value === "unread" ? t("botTeam.inboxUnread", { count: unread }) : t("botTeam.inboxAll")}
          </Button>
        ))}
        <Button
          size="xs"
          variant="ghost"
          disabled={unread === 0}
          onClick={() => void mark(items.filter((i) => !i.run.read), true).catch(() => {})}
        >
          {t("botTeam.inboxMarkAllRead")}
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-3">
        {error && <p className="text-caption-1-regular text-status-rose-text">{error}</p>}
        {loaded && shown.length === 0 && (
          <p className="text-body-2-regular text-text-tertiary">
            {filter === "unread" ? t("botTeam.inboxEmptyUnread") : t("botTeam.inboxEmpty")}
          </p>
        )}
        <ul className="flex flex-col gap-2">
          {shown.map((item) => {
            const expanded = openId === item.run.id;
            const when = new Date(item.run.finishedAt ?? item.run.startedAt).toLocaleString();
            return (
              <li key={item.run.id} className="rounded-lg border border-separator-border">
                <button
                  type="button"
                  aria-expanded={expanded}
                  onClick={() => open(item)}
                  className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left"
                >
                  <span
                    aria-label={item.run.read ? undefined : t("botTeam.inboxUnreadDot")}
                    className={cx("size-2 shrink-0 rounded-full", item.run.read ? "bg-transparent" : "bg-accent-500")}
                  />
                  <span className={cx("min-w-0 flex-1 truncate text-body-2-regular", item.run.read ? "text-text-secondary" : "text-text-primary")}>
                    {botName(item.run.botId)} · {item.routineName}
                  </span>
                  <span
                    className={cx(
                      "shrink-0 text-caption-1-regular",
                      item.run.status === "ok" ? "text-text-tertiary" : "text-status-rose-text",
                    )}
                  >
                    {t(STATUS_KEYS[item.run.status] ?? "botTeam.statusNever")}
                  </span>
                  <span className="shrink-0 text-caption-1-regular text-text-tertiary">{when}</span>
                </button>
                {expanded && (
                  <div className="flex flex-col gap-2 border-t border-separator-border px-3 py-2">
                    {item.run.error && <p className="text-caption-1-regular text-status-rose-text">{item.run.error}</p>}
                    {item.run.output ? (
                      <Suspense fallback={<p className="whitespace-pre-wrap text-body-2-regular">{item.run.output}</p>}>
                        <div className="text-body-2-regular">
                          <Markdown text={item.run.output} workspacePath="" />
                        </div>
                      </Suspense>
                    ) : (
                      <p className="text-caption-1-regular text-text-tertiary">{t("botTeam.inboxNoOutput")}</p>
                    )}
                    <div>
                      <Button size="xs" variant="ghost" onClick={() => void mark([item], false).catch(() => {})}>
                        {t("botTeam.inboxMarkUnread")}
                      </Button>
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
}
