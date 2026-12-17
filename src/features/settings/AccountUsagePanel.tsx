import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { listen } from "@tauri-apps/api/event";
import ChevronDown from "lucide-react/dist/esm/icons/chevron-down";
import Loader2 from "lucide-react/dist/esm/icons/loader-2";
import RefreshCw from "lucide-react/dist/esm/icons/refresh-cw";
import { Button } from "@/components/base/buttons/button";
import { ActionFeedbackIcon, useActionFeedback } from "@/components/base/action-feedback";
import { Select, SelectItem } from "@/components/base/select/select";
import { PillTab, PillTabList } from "@/components/base/tabs/pill-tab";
import { InfoTip } from "@/components/base/tooltip/tooltip";
import { Collapsible } from "@/components/application/collapsible/collapsible";
import { EngineIcon } from "@/components/foundations/icons/engine-icon";
import { cx } from "@/utils/cx";
import { ipc, type AccountUsageResponse, type AccountUsageRow } from "@/lib/ipc";
import {
  addDays,
  averageSpeed,
  cacheHitRate,
  dailyValues,
  enginesWithData,
  filterRows,
  folderName,
  groupByModel,
  heatmapWeeks,
  HEAT_METRICS,
  localDay,
  modelsWithData,
  money,
  monthLabels,
  peakHour,
  rangeStart,
  summarize,
  totalsOf,
  usageInsights,
  USAGE_RANGES,
  weeklyTotals,
  type HeatCell,
  type HeatMetric,
  type UsageRange,
} from "./account-usage";
import { AccountUsageTabs, USAGE_TABS, type UsageTab } from "./AccountUsageTabs";
import { useAccountStore } from "./account-store";
import { useUsageFormat } from "./useUsageFormat";

/** Emitted by src-tauri usage_stats when a scan of the CLI logs lands. */
const USAGE_CHANGED_EVENT = "usage-stats://changed";
/** Emitted by src-tauri usage_stats while a scan walks the logs. */
const SCAN_PROGRESS_EVENT = "usage-stats://scan-progress";
/** The query spans the backend's maximum range, so 全部 covers all history. */
const HISTORY_DAYS = 3650;
/** 最活跃时段 looks at recent habits only (and keeps the hourly query small). */
const PEAK_HOUR_DAYS = 30;
/** The model filter's "every model" entry; react-aria puts keys into DOM ids,
 *  so it stays plain text (no CLI names a model like this). */
const ALL_MODELS = "__all_models__";

/** Shown in place of a number that is not known yet. */
const PLACEHOLDER = "—";

/** Opacity per heat level over the primary color; level 0 uses the muted surface. */
const LEVEL_OPACITY = [0, 0.3, 0.5, 0.75, 1] as const;

type HeatMode = "day" | "week";

interface ScanProgress {
  done: number;
  total: number;
}

function Cell({ level, title, future }: { level: HeatCell["level"]; title?: string; future?: boolean }) {
  return (
    <span
      title={title}
      className={cx(
        "size-2.5 shrink-0 rounded-[3px]",
        future ? "opacity-0" : level === 0 ? "bg-background-tertiary-default" : "bg-button-primary",
      )}
      style={level > 0 && !future ? { opacity: LEVEL_OPACITY[level] } : undefined}
    />
  );
}

function StatCard({ label, value, hint, note }: { label: string; value: string; hint?: string; note?: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-1 rounded-2xl border border-border-secondary px-4 py-3" data-usage-stat>
      <span className="flex min-w-0 items-center gap-1 text-caption-1-regular text-text-tertiary">
        <span className="truncate">{label}</span>
        {hint && <InfoTip label={hint} />}
      </span>
      <span className="truncate text-title-2-semibold tabular-nums text-text-primary" data-usage-stat-value>
        {value}
      </span>
      {note && <span className="truncate text-caption-1-regular text-text-tertiary">{note}</span>}
    </div>
  );
}

function Metric({
  label,
  value,
  title,
  mono,
  wide,
}: {
  label: string;
  value: ReactNode;
  title?: string;
  mono?: boolean;
  /** Two columns on the four-column layout: a model id plus its share does not fit one. */
  wide?: boolean;
}) {
  return (
    <div className={cx("flex min-w-0 flex-col gap-0.5", wide && "sm:col-span-2")} title={title} data-usage-metric>
      <dt className="truncate text-caption-1-regular text-text-tertiary">{label}</dt>
      <dd className={cx("truncate text-body-2-medium tabular-nums text-text-primary", mono && "font-mono")}>{value}</dd>
    </div>
  );
}

/**
 * Signed-in usage panel, all from the local CLI logs (src-tauri usage_stats):
 * filters (engine, model, range) over summary cards with a 更多指标 drawer,
 * a year of daily activity by Tokens / 请求 / 花费, and 请求明细 / 按模型 /
 * 按项目 / 价格 tabs. Queried on page open and on 刷新统计; the backend
 * refuses while signed out.
 */
export function AccountUsagePanel() {
  const { t } = useTranslation();
  const fmt = useUsageFormat();
  const [data, setData] = useState<AccountUsageResponse | null>(null);
  const [hourRows, setHourRows] = useState<AccountUsageRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [today, setToday] = useState(() => localDay(new Date()));
  const [reloadKey, setReloadKey] = useState(0);
  const [range, setRange] = useState<UsageRange>("today");
  const [engine, setEngine] = useState<string | null>(null);
  const [model, setModel] = useState<string | null>(null);
  const [metric, setMetric] = useState<HeatMetric>("tokens");
  const [heatMode, setHeatMode] = useState<HeatMode>("day");
  const [moreOpen, setMoreOpen] = useState(false);
  const [tab, setTab] = useState<UsageTab>("requests");
  const [rescanPercent, setRescanPercent] = useState<number | null>(null);
  const [rescanError, setRescanError] = useState<string | null>(null);
  const stopProgress = useRef<(() => void) | null>(null);

  const refreshAction = useActionFeedback({ spin: true });

  /** Resolves true when the query succeeded (the refresh button's check). */
  const load = useCallback(async (): Promise<boolean> => {
    const now = localDay(new Date());
    setToday(now);
    setLoading(true);
    setError(null);
    const tzOffsetMinutes = -new Date().getTimezoneOffset();
    try {
      const [daily, hourly] = await Promise.all([
        ipc.accountUsageQuery({
          from: addDays(now, -(HISTORY_DAYS - 1)),
          to: now,
          bucket: "day",
          tzOffsetMinutes,
          includeTiming: true,
        }),
        ipc.accountUsageQuery({ from: addDays(now, -(PEAK_HOUR_DAYS - 1)), to: now, bucket: "hour", tzOffsetMinutes }),
      ]);
      setData(daily);
      setHourRows(hourly?.rows ?? []);
      setReloadKey((key) => key + 1);
      // The sidebar account menu shows this device's spend today from here,
      // without querying on its own.
      const todayRows = daily.rows.filter((row) => row.bucket.slice(0, 10) === now);
      useAccountStore.getState().setLocalToday({ day: now, cost: totalsOf(todayRows).cost });
      return true;
    } catch (e) {
      setError(String(e));
      return false;
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // A first visit finds the index empty and a scan running: reload when it lands.
  // Only while the page is open; the listener goes with it.
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listen(USAGE_CHANGED_EVENT, () => void load())
      .then((off) => {
        if (disposed) off();
        else unlisten = off;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [load]);

  // A rescan still running when the page closes stops reporting into it.
  useEffect(() => () => stopProgress.current?.(), []);

  const rescan = async () => {
    setRescanError(null);
    setRescanPercent(0);
    try {
      stopProgress.current = await listen<ScanProgress>(SCAN_PROGRESS_EVENT, (event) => {
        const { done, total } = event.payload;
        setRescanPercent(total > 0 ? Math.min(100, Math.floor((done * 100) / total)) : 0);
      }).catch(() => null);
      await ipc.accountUsageRescan();
      await load();
    } catch (e) {
      setRescanError(String(e));
    } finally {
      stopProgress.current?.();
      stopProgress.current = null;
      setRescanPercent(null);
    }
  };

  const rows = data?.rows ?? [];
  // Numbers are only known once a query answered with an index to read: before
  // the first answer, or while the very first scan is still filling an empty
  // index, a "0" would read as "never used" — show a placeholder instead.
  const firstScan = !!data?.scanning && rows.length === 0;
  const known = data !== null && !firstScan;
  const shown = (value: string) => (known ? value : PLACEHOLDER);

  const fromDay = rangeStart(range, today);
  const engines = useMemo(() => {
    const list = enginesWithData(rows);
    return engine && !list.includes(engine) ? [...list, engine] : list;
  }, [rows, engine]);
  // Engine + range, before the model filter: what the model menu and the
  // price list offer.
  const engineRangeRows = useMemo(() => filterRows(rows, { engine, model: null, fromDay }), [rows, engine, fromDay]);
  const models = useMemo(() => {
    const list = modelsWithData(engineRangeRows);
    return model && !list.includes(model) ? [model, ...list] : list;
  }, [engineRangeRows, model]);
  const priceModels = useMemo(
    () => groupByModel(engineRangeRows).map((group) => ({ engine: group.engine, model: group.model })),
    [engineRangeRows],
  );
  const filtered = useMemo(() => filterRows(engineRangeRows, { engine: null, model, fromDay: null }), [engineRangeRows, model]);
  const history = useMemo(() => filterRows(rows, { engine, model, fromDay: null }), [rows, engine, model]);
  const totals = useMemo(() => totalsOf(filtered), [filtered]);
  const inRange = useMemo(() => summarize(filtered, today), [filtered, today]);
  const streaks = useMemo(() => summarize(history, today), [history, today]);
  const insights = useMemo(() => usageInsights(filtered), [filtered]);
  const busiestHour = useMemo(() => peakHour(filterRows(hourRows, { engine, model, fromDay: null })), [hourRows, engine, model]);
  const speed = averageSpeed(totals);
  const hitRate = cacheHitRate(totals);

  const daily = useMemo(() => dailyValues(history, metric), [history, metric]);
  // Days whose usage is all unpriced read "—" in 花费 mode, not $0.00.
  const pricedDays = useMemo(
    () => new Set(history.filter((row) => row.cost != null).map((row) => row.bucket.slice(0, 10))),
    [history],
  );
  const usedDays = useMemo(() => new Set(history.map((row) => row.bucket.slice(0, 10))), [history]);
  const grid = useMemo(() => heatmapWeeks(daily, today), [daily, today]);
  const weeks = useMemo(() => weeklyTotals(grid), [grid]);
  const months = useMemo(() => monthLabels(grid), [grid]);
  const metricValue = (value: number, day?: string) =>
    metric === "tokens"
      ? t("usageStats.heatTokens", { value: fmt.compact(value) })
      : metric === "requests"
        ? t("usageStats.heatRequests", { value: fmt.count(value) })
        : day && usedDays.has(day) && !pricedDays.has(day)
          ? PLACEHOLDER
          : money(value);

  const pickEngine = (next: string | null) => {
    setEngine(next);
    setModel(null);
  };
  const tzOffsetMinutes = -new Date().getTimezoneOffset();
  const eventsFilter = {
    from: fromDay ?? data?.firstDay ?? addDays(today, -(HISTORY_DAYS - 1)),
    to: today,
    tzOffsetMinutes,
    engine,
    model,
  };

  const moreMetrics: { key: string; label: string; value: ReactNode; title?: string; mono?: boolean; wide?: boolean }[] = [];
  if (known && totals.requests > 0) {
    if (totals.input > 0) moreMetrics.push({ key: "input", label: t("usageStats.inputTokens"), value: fmt.compact(totals.input) });
    moreMetrics.push({ key: "output", label: t("usageStats.outputTokens"), value: fmt.compact(totals.output) });
    if (totals.cacheRead > 0) moreMetrics.push({ key: "cacheRead", label: t("usageStats.cacheReadTokens"), value: fmt.compact(totals.cacheRead) });
    if (totals.cacheWrite > 0) moreMetrics.push({ key: "cacheWrite", label: t("usageStats.cacheWriteTokens"), value: fmt.compact(totals.cacheWrite) });
    if (totals.reasoning > 0) {
      moreMetrics.push({ key: "reasoning", label: t("usageStats.reasoningTokens"), value: fmt.compact(totals.reasoning), title: t("usageStats.reasoningHint") });
    }
    if (speed != null) {
      moreMetrics.push({
        key: "speed",
        label: t("usageStats.avgSpeed"),
        value: fmt.speed(speed),
        title: t("usageStats.avgSpeedHint", { count: totals.timedRequests }),
      });
    }
    moreMetrics.push({ key: "activeDays", label: t("usageStats.activeDays"), value: t("account.days", { count: inRange.activeDays }) });
    if (inRange.peak && range !== "today") {
      moreMetrics.push({ key: "peak", label: t("account.peakTokens"), value: fmt.compact(inRange.peak.tokens), title: inRange.peak.day });
    }
    if (engine == null && insights.topEngine) {
      moreMetrics.push({
        key: "topEngine",
        label: t("account.topEngine"),
        value: `${fmt.engine(insights.topEngine.engine)} · ${fmt.share(insights.topEngine.share)}`,
      });
    }
    if (model == null && insights.topModel) {
      const topModel = `${insights.topModel.model || PLACEHOLDER} · ${fmt.share(insights.topModel.share)}`;
      moreMetrics.push({
        key: "topModel",
        label: t("account.topModel"),
        value: topModel,
        title: topModel,
        mono: true,
        wide: true,
      });
    }
    if (insights.topProject) {
      moreMetrics.push({
        key: "topProject",
        label: t("account.topProject"),
        value: `${folderName(insights.topProject.path)} · ${fmt.share(insights.topProject.share)}`,
        title: insights.topProject.path,
      });
    }
  }
  if (known && streaks.longestStreak > 0) {
    moreMetrics.push({ key: "longest", label: t("account.longestStreak"), value: t("account.days", { count: streaks.longestStreak }) });
    moreMetrics.push({ key: "current", label: t("account.currentStreak"), value: t("account.days", { count: streaks.currentStreak }) });
  }
  if (known && busiestHour != null) {
    moreMetrics.push({
      key: "peakHour",
      label: t("account.peakHour"),
      value: t("account.hourRange", { from: busiestHour, to: (busiestHour + 1) % 24 }),
    });
  }
  if (known && data?.firstDay) moreMetrics.push({ key: "since", label: t("account.since"), value: data.firstDay });

  return (
    <div className="flex w-full flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <PillTabList aria-label={t("usageStats.engineFilter")}>
          <PillTab variant="gray" isSelected={engine === null} onSelect={() => pickEngine(null)}>
            {t("usageStats.allEngines")}
          </PillTab>
          {engines.map((id) => (
            <PillTab key={id} variant="gray" isSelected={engine === id} onSelect={() => pickEngine(id)} title={fmt.engine(id)}>
              <EngineIcon engine={id} size={16} className="block" />
            </PillTab>
          ))}
        </PillTabList>
        <div className="flex flex-wrap items-center gap-2">
          <Select
            aria-label={t("usageStats.modelFilter")}
            selectedKey={model ?? ALL_MODELS}
            onSelectionChange={(key) => setModel(key == null || key === ALL_MODELS ? null : String(key))}
            size="sm"
            className="min-w-0 max-w-[240px]"
            triggerClassName="h-7 rounded-md px-2 py-0 text-caption-1-medium shadow-none"
            popoverClassName="w-[300px]"
          >
            <SelectItem id={ALL_MODELS} textValue={t("usageStats.allModels")}>
              {t("usageStats.allModels")}
            </SelectItem>
            {models.map((id) => (
              <SelectItem key={id} id={id} textValue={id}>
                <span className="truncate font-mono">{id}</span>
              </SelectItem>
            ))}
          </Select>
          <div className="flex items-center gap-1" role="group" aria-label={t("usageStats.rangeLabel")}>
            {USAGE_RANGES.map((r) => (
              <Button key={r} size="xs" variant={range === r ? "primary" : "ghost"} aria-pressed={range === r} onClick={() => setRange(r)}>
                {t(`account.range_${r}`)}
              </Button>
            ))}
          </div>
        </div>
      </div>

      <div className="flex flex-col gap-2">
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          <StatCard
            label={t("usageStats.totalCost")}
            value={shown(money(totals.cost))}
            hint={t("usageStats.totalCostHint")}
            note={known && totals.unpricedRequests > 0 ? t("usageStats.unpricedNote", { count: totals.unpricedRequests }) : undefined}
          />
          <StatCard label={t("usageStats.totalRequests")} value={shown(fmt.count(totals.requests))} />
          <StatCard label={t("usageStats.totalTokens")} value={shown(fmt.compact(totals.tokens))} hint={t("usageStats.totalTokensHint")} />
          <StatCard label={t("usageStats.cacheHitRate")} value={shown(fmt.ratio(hitRate))} hint={t("usageStats.cacheHitRateHint")} />
        </div>
        <button
          type="button"
          aria-expanded={moreOpen}
          onClick={() => setMoreOpen((open) => !open)}
          className="flex w-fit items-center gap-1 self-end rounded-md px-1.5 py-0.5 text-caption-1-medium text-text-secondary transition-colors duration-150 hover:text-text-primary"
        >
          {t("usageStats.moreMetrics")}
          <ChevronDown
            aria-hidden
            className={cx("size-3.5 transition-transform duration-150 motion-reduce:transition-none", moreOpen && "rotate-180")}
          />
        </button>
        <Collapsible open={moreOpen} seconds={0.2}>
          <div data-usage-more>
            {moreMetrics.length > 0 ? (
              <dl className="grid grid-flow-row-dense grid-cols-2 gap-x-6 gap-y-3 rounded-2xl border border-border-secondary px-4 py-3 sm:grid-cols-4">
                {moreMetrics.map(({ key, ...metricProps }) => (
                  <Metric key={key} {...metricProps} />
                ))}
              </dl>
            ) : (
              <p className="rounded-2xl border border-border-secondary px-4 py-3 text-body-2-regular text-text-tertiary">
                {known ? t("account.noUsage") : PLACEHOLDER}
              </p>
            )}
          </div>
        </Collapsible>
      </div>

      {/* px-3, not px-4: 53 columns of 10px cells + 3px gaps are 686px, and the
          settings column leaves 684px inside px-4 — a 2px horizontal scroll. */}
      <section className="flex flex-col gap-2 rounded-2xl border border-border-secondary px-3 py-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="flex flex-col">
            <span className="text-body-2-medium text-text-primary">{t("usageStats.heatmap")}</span>
            <span className="text-caption-1-regular text-text-tertiary">{t("usageStats.heatmapSub")}</span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <PillTabList aria-label={t("usageStats.heatMetric")}>
              {HEAT_METRICS.map((m) => (
                <PillTab key={m} variant="gray" isSelected={metric === m} onSelect={() => setMetric(m)}>
                  {t(`usageStats.metric_${m}`)}
                </PillTab>
              ))}
            </PillTabList>
            <PillTabList aria-label={t("usageStats.heatGranularity")}>
              {(["day", "week"] as const).map((mode) => (
                <PillTab key={mode} variant="gray" isSelected={heatMode === mode} onSelect={() => setHeatMode(mode)}>
                  {t(mode === "day" ? "account.daily" : "account.weekly")}
                </PillTab>
              ))}
            </PillTabList>
          </div>
        </div>
        <div className="overflow-x-auto">
          <div className="flex w-max flex-col gap-1">
            {heatMode === "day" ? (
              <div className="flex gap-[3px]" role="img" aria-label={t("usageStats.heatmap")} data-heat-metric={metric}>
                {grid.map((column) => (
                  <div key={column[0].day} className="flex flex-col gap-[3px]">
                    {column.map((cell) => (
                      <Cell
                        key={cell.day}
                        level={cell.level}
                        future={cell.future}
                        title={cell.future ? undefined : `${cell.day} · ${metricValue(cell.value, cell.day)}`}
                      />
                    ))}
                  </div>
                ))}
              </div>
            ) : (
              <div className="flex gap-[3px]" role="img" aria-label={t("usageStats.heatmap")} data-heat-metric={metric}>
                {weeks.map((week) => (
                  <Cell
                    key={week.start}
                    level={week.level}
                    title={t("usageStats.weekTitle", { day: week.start, value: metricValue(week.value) })}
                  />
                ))}
              </div>
            )}
            <div className="flex gap-[3px]">
              {/* A label sticks out past its 10px column; one starting in the last
                  two columns would run past the grid and scroll the heatmap. */}
              {months.map((month, i) => (
                <span key={grid[i][0].day} className="w-2.5 shrink-0 overflow-visible whitespace-nowrap text-caption-1-regular text-text-tertiary">
                  {month != null && i < months.length - 2 ? t("account.month", { month }) : ""}
                </span>
              ))}
            </div>
          </div>
        </div>
        <div className="flex items-center justify-end gap-1 text-caption-1-regular text-text-tertiary" aria-hidden>
          <span>{t("usageStats.less")}</span>
          {([0, 1, 2, 3, 4] as const).map((level) => (
            <Cell key={level} level={level} />
          ))}
          <span>{t("usageStats.more")}</span>
        </div>
      </section>

      <div className="flex flex-col gap-2">
        <PillTabList aria-label={t("usageStats.tabs")}>
          {USAGE_TABS.map((id) => (
            <PillTab key={id} variant="gray" isSelected={tab === id} onSelect={() => setTab(id)}>
              {t(`usageStats.tab_${id}`)}
            </PillTab>
          ))}
        </PillTabList>
        {known ? (
          <AccountUsageTabs
            tab={tab}
            rows={filtered}
            priceModels={priceModels}
            eventsFilter={eventsFilter}
            reloadKey={reloadKey}
            onPricesUpdated={() => void load()}
          />
        ) : (
          <p className="rounded-2xl border border-border-secondary px-4 py-6 text-center text-body-2-regular text-text-tertiary">
            {data === null ? (loading ? t("account.loading") : PLACEHOLDER) : t("account.scanning")}
          </p>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 px-1">
        <p className="text-caption-1-regular text-text-tertiary">
          {data?.scanning ? t("account.scanning") : t("account.localNote")}
        </p>
        <div className="flex items-center gap-1">
          <Button size="xs" variant="ghost" disabled={rescanPercent != null || loading} onClick={() => void rescan()}>
            <span className="flex items-center gap-1.5">
              {rescanPercent != null && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
              {rescanPercent != null ? t("usageStats.rescanning", { percent: rescanPercent }) : t("usageStats.rescan")}
            </span>
          </Button>
          <Button
            size="xs"
            variant="ghost"
            disabled={loading}
            onClick={() =>
              void refreshAction
                .start(async () => {
                  if (!(await load())) throw new Error("usage refresh failed");
                })
                .catch(() => {
                  // The failure is already shown in the panel's alert row.
                })
            }
          >
            <span className="flex items-center gap-1.5">
              <ActionFeedbackIcon icon={RefreshCw} feedback={refreshAction.feedback} spin iconClassName="size-3.5" />
              {t("account.refreshUsage")}
            </span>
          </Button>
        </div>
      </div>
      {rescanError && (
        <p role="alert" className="px-1 text-body-2-regular text-text-error-primary">
          {t("usageStats.rescanFailed", { detail: rescanError })}
        </p>
      )}
      {error && (
        <p role="alert" className="px-1 text-body-2-regular text-text-error-primary">
          {t("account.usageFailed", { detail: error })}
        </p>
      )}
    </div>
  );
}
