"use client";

import type { MouseEvent as ReactMouseEvent } from "react";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { PagedThreadList, SidebarDisclosure } from "@/components/application/ai-chat/repo-tree";
import { bucketTimeline } from "@/components/application/ai-chat/sidebar-timeline";
import type { AiChatThread, ThreadAction } from "@/components/application/ai-chat/sidebar-types";
import { SidebarSectionHeader } from "@/components/application/ai-chat/workspace-sections";

/** Rows per date bucket before 加载更多 (优先事项 lists everything). */
const BUCKET_LIMIT = 10;

/** Collapse ids share the sidebar's persisted set with workspace groups. */
export const timelineSectionId = (key: string) => `__timeline__:${key}`;

/** The sidebar's 按时间 view: 优先事项 first, then 今天 / 昨天 / weekdays /
 *  months. Rows are the same chat rows as 最近 (select, hover actions,
 *  right-click menu, drag to split) and name their workspace in the
 *  tooltip. Each bucket folds like the 工作区 / 最近 sections. */
export function TimelineSections({
  threads,
  now,
  collapsedGroups,
  onToggleGroup,
  activeThreadId,
  onThreadSelect,
  onThreadAction,
  onThreadContextMenu,
}: {
  threads: AiChatThread[];
  /** Injected for tests; the bucket labels follow the clock otherwise. */
  now?: Date;
  collapsedGroups: Set<string>;
  onToggleGroup: (id: string) => void;
  activeThreadId?: string;
  onThreadSelect?: (id: string) => void;
  onThreadAction?: (id: string, action: ThreadAction) => void;
  onThreadContextMenu?: (event: ReactMouseEvent<HTMLElement>, threadId: string) => void;
}) {
  const { t, i18n } = useTranslation();
  // undefined = the runtime's default locale (a bare `t`-only hook in tests).
  const locale: string | undefined = i18n?.language;
  // Re-bucketed when the list changes; the day boundary is picked up on the
  // next change (every chat bump re-renders the sidebar anyway).
  const buckets = useMemo(
    () =>
      bucketTimeline(
        threads,
        now ?? new Date(),
        {
          priority: t("chat.timelinePriority"),
          today: t("chat.timelineToday"),
          yesterday: t("chat.timelineYesterday"),
          older: t("chat.timelineOlder"),
        },
        locale,
      ),
    [threads, now, t, locale],
  );
  if (buckets.length === 0) {
    return <p className="px-2 text-body-regular text-text-tertiary">{t("chat.noSessions")}</p>;
  }
  return (
    <>
      {buckets.map((bucket) => {
        const id = timelineSectionId(bucket.key);
        const collapsed = collapsedGroups.has(id);
        return (
          <div key={bucket.key} className="flex w-full flex-col gap-1" data-sidebar-timeline={bucket.key}>
            <SidebarSectionHeader label={bucket.label} collapsed={collapsed} onToggle={() => onToggleGroup(id)} />
            {bucket.key === "priority" && !collapsed && (
              <p className="px-2 text-caption-2-regular text-text-tertiary">{t("chat.timelinePriorityHint")}</p>
            )}
            <SidebarDisclosure expanded={!collapsed}>
              <PagedThreadList
                expanded={!collapsed}
                threads={bucket.threads}
                threadLimit={bucket.key === "priority" ? undefined : BUCKET_LIMIT}
                indent="flat"
                activeThreadId={activeThreadId}
                onThreadSelect={onThreadSelect}
                onThreadAction={onThreadAction}
                onThreadContextMenu={onThreadContextMenu}
              />
            </SidebarDisclosure>
          </div>
        );
      })}
    </>
  );
}
