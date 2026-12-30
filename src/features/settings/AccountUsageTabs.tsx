import { Fragment, useEffect, useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import Loader2 from "lucide-react/dist/esm/icons/loader-2";
import RefreshCw from "lucide-react/dist/esm/icons/refresh-cw";
import { Button } from "@/components/base/buttons/button";
import { ActionFeedbackIcon, useActionFeedback } from "@/components/base/action-feedback";
import { InfoTip } from "@/components/base/tooltip/tooltip";
import { EngineIcon } from "@/components/foundations/icons/engine-icon";
import { cx } from "@/utils/cx";
import {
  ipc,
  type AccountModelPrice,
  type AccountModelPrices,
  type AccountUsageEventsPage,
  type AccountUsageRow,
} from "@/lib/ipc";
import {
  cacheHitRate,
  folderName,
  groupByModel,
  groupByProject,
  money,
  outputSpeed,
  perMillion,
  SPEED_MIN_OUTPUT,
  type GroupUsage,
} from "./account-usage";
import { responseTime, useUsageFormat, type UsageFormat } from "./useUsageFormat";

export type UsageTab = "requests" | "models" | "projects" | "prices";
export const USAGE_TABS: readonly UsageTab[] = ["requests", "models", "projects", "prices"];

/** Responses per 请求明细 page (the backend allows up to 500). */
export const REQUEST_PAGE_SIZE = 50;

/** What the 请求明细 page lists: the panel's range and filters. */
export interface UsageEventsFilter {
  from: string;
  to: string;
  tzOffsetMinutes: number;
  engine: string | null;
  model: string | null;
}

const TH = "px-2 py-1.5 font-normal whitespace-nowrap";
const TD = "px-2 py-1.5 whitespace-nowrap";
const NUM = "text-right tabular-nums";

function Empty({ children }: { children: ReactNode }) {
  return (
    <p className="rounded-2xl border border-border-secondary px-4 py-6 text-center text-body-2-regular text-text-tertiary">
      {children}
    </p>
  );
}

function Table({ children, minWidth }: { children: ReactNode; minWidth: string }) {
  return (
    <div className="overflow-x-auto rounded-2xl border border-border-secondary">
      <table className={cx("w-full text-body-2-regular", minWidth)}>{children}</table>
    </div>
  );
}

function EngineModel({ engine, model, fmt }: { engine: string; model: string; fmt: UsageFormat }) {
  return (
    <span className="flex min-w-0 items-center gap-1.5" title={`${fmt.engine(engine)} · ${model}`}>
      <EngineIcon engine={engine} size={14} className="block shrink-0" />
      <span className="truncate font-mono text-text-primary">{model || "—"}</span>
    </span>
  );
}

function Cost({ cost, fine }: { cost: number | null | undefined; fine?: boolean }) {
  const { t } = useTranslation();
  return cost == null ? (
    <span className="text-text-tertiary" title={t("usageStats.noPriceTitle")}>
      —
    </span>
  ) : (
    <span className="text-text-primary">{money(cost, fine)}</span>
  );
}

// ── 请求明细 ─────────────────────────────────────────────────────────────────

function RequestLog({
  filter,
  reloadKey,
  fmt,
}: {
  filter: UsageEventsFilter;
  reloadKey: number;
  fmt: UsageFormat;
}) {
  const { t } = useTranslation();
  const filterKey = `${filter.from}|${filter.to}|${filter.tzOffsetMinutes}|${filter.engine ?? ""}|${filter.model ?? ""}`;
  // The page belongs to one filter: a new filter starts at its first page
  // without a second fetch for the stale page.
  const [paging, setPaging] = useState({ key: filterKey, page: 0 });
  const page = paging.key === filterKey ? paging.page : 0;
  const [data, setData] = useState<AccountUsageEventsPage | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    ipc
      .accountUsageEvents({
        from: filter.from,
        to: filter.to,
        tzOffsetMinutes: filter.tzOffsetMinutes,
        engine: filter.engine,
        model: filter.model,
        offset: page * REQUEST_PAGE_SIZE,
        limit: REQUEST_PAGE_SIZE,
      })
      .then((next) => {
        if (!cancelled) setData(next);
      })
      .catch((reason) => {
        if (!cancelled) setError(String(reason));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // filterKey covers every field of `filter`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filterKey, page, reloadKey]);

  const now = new Date();
  const rows = data?.rows ?? [];
  const total = data?.total ?? 0;
  const offset = data?.offset ?? 0;
  const missingDuration = rows.some((row) => row.durationMs == null && row.output >= SPEED_MIN_OUTPUT);
  const goTo = (next: number) => setPaging({ key: filterKey, page: next });

  if (error) {
    return (
      <p role="alert" className="px-1 text-body-2-regular text-text-error-primary">
        {t("usageStats.requestsFailed", { detail: error })}
      </p>
    );
  }
  if (!data) return <Empty>{t("usageStats.loadingRequests")}</Empty>;
  if (total === 0) return <Empty>{t("usageStats.noRequests")}</Empty>;
  return (
    <div className="flex flex-col gap-2">
      {/* Fits the ~720px settings column: the engine rides in the model cell
          (icon, name on hover) and model / project are capped by an inner
          block — max-width on a table cell itself does not bound the column. */}
      <Table minWidth="min-w-[600px]">
        <thead>
          <tr className="text-left text-caption-1-regular text-text-tertiary">
            <th className={TH}>{t("usageStats.colTime")}</th>
            <th className={TH}>{t("usageStats.colModel")}</th>
            <th className={TH}>{t("usageStats.colProject")}</th>
            <th className={cx(TH, "text-right")}>{t("usageStats.colInput")}</th>
            <th className={cx(TH, "text-right")}>{t("usageStats.colOutput")}</th>
            <th className={cx(TH, "text-right")}>{t("usageStats.colCacheRead")}</th>
            <th className={cx(TH, "text-right")}>{t("usageStats.colCost")}</th>
            <th className={cx(TH, "text-right")}>
              <span className="inline-flex items-center gap-1">
                {t("usageStats.colSpeed")}
                <InfoTip label={t("usageStats.speedHint")} />
              </span>
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => {
            const speed = outputSpeed(row.output, row.durationMs);
            return (
              <tr key={`${row.tsMs}-${index}`} className="border-t border-border-secondary" data-usage-request>
                <td className={cx(TD, "tabular-nums text-text-secondary")} title={new Date(row.tsMs).toLocaleString()}>
                  {responseTime(row.tsMs, now)}
                </td>
                <td className={TD}>
                  <div className="max-w-[160px]">
                    <EngineModel engine={row.engine} model={row.model} fmt={fmt} />
                  </div>
                </td>
                <td className={cx(TD, "text-text-secondary")} title={row.project ?? undefined}>
                  <div className="max-w-[100px] truncate">{row.project ? folderName(row.project) : "—"}</div>
                </td>
                <td className={cx(TD, NUM, "text-text-primary")}>{fmt.tokens(row.input)}</td>
                <td className={cx(TD, NUM, "text-text-primary")}>{fmt.tokens(row.output)}</td>
                <td className={cx(TD, NUM, "text-text-secondary")}>{fmt.tokens(row.cacheRead)}</td>
                <td className={cx(TD, NUM)}>
                  <Cost cost={row.cost} fine />
                </td>
                <td
                  className={cx(TD, NUM, speed == null ? "text-text-tertiary" : "text-text-primary")}
                  title={row.durationMs != null ? t("usageStats.durationTitle", { seconds: (row.durationMs / 1000).toFixed(1) }) : undefined}
                  data-usage-speed
                >
                  {fmt.speed(speed)}
                </td>
              </tr>
            );
          })}
        </tbody>
      </Table>
      <div className="flex flex-wrap items-center justify-between gap-2 px-1">
        <span className="text-caption-1-regular text-text-tertiary">
          {t("usageStats.pageRange", {
            from: fmt.count(offset + 1),
            to: fmt.count(offset + rows.length),
            total: fmt.count(total),
          })}
        </span>
        <div className="flex items-center gap-1">
          {loading && <Loader2 className="size-3.5 animate-spin text-foreground-icon-secondary" aria-hidden />}
          <Button size="xs" variant="ghost" disabled={loading || page === 0} onClick={() => goTo(page - 1)}>
            {t("usageStats.prevPage")}
          </Button>
          <Button
            size="xs"
            variant="ghost"
            disabled={loading || (page + 1) * REQUEST_PAGE_SIZE >= total}
            onClick={() => goTo(page + 1)}
          >
            {t("usageStats.nextPage")}
          </Button>
        </div>
      </div>
      {missingDuration && <p className="px-1 text-caption-1-regular text-text-tertiary">{t("usageStats.missingDuration")}</p>}
    </div>
  );
}

// ── 按模型 / 按项目 ──────────────────────────────────────────────────────────

function GroupCells({ group, fmt }: { group: GroupUsage; fmt: UsageFormat }) {
  return (
    <>
      <td className={cx(TD, NUM, "text-text-primary")}>{fmt.count(group.requests)}</td>
      <td className={cx(TD, NUM, "text-text-primary")}>{fmt.tokens(group.tokens)}</td>
      <td className={cx(TD, NUM, "text-text-secondary")}>{fmt.ratio(cacheHitRate(group))}</td>
      <td className={cx(TD, NUM)}>
        <Cost cost={group.cost} />
      </td>
    </>
  );
}

function GroupHead({ first }: { first: string }) {
  const { t } = useTranslation();
  return (
    <thead>
      <tr className="text-left text-caption-1-regular text-text-tertiary">
        <th className={TH}>{first}</th>
        <th className={cx(TH, "text-right")}>{t("usageStats.colRequests")}</th>
        <th className={cx(TH, "text-right")}>{t("usageStats.colTokens")}</th>
        <th className={cx(TH, "text-right")}>{t("usageStats.colCacheHit")}</th>
        <th className={cx(TH, "text-right")}>{t("usageStats.colCost")}</th>
      </tr>
    </thead>
  );
}

function ModelTable({ rows, fmt }: { rows: AccountUsageRow[]; fmt: UsageFormat }) {
  const { t } = useTranslation();
  const groups = useMemo(() => groupByModel(rows), [rows]);
  if (groups.length === 0) return <Empty>{t("account.noUsage")}</Empty>;
  return (
    <Table minWidth="min-w-[560px]">
      <GroupHead first={t("usageStats.colModel")} />
      <tbody>
        {groups.map((group) => (
          <tr key={`${group.engine}\u0000${group.model}`} className="border-t border-border-secondary" data-usage-group>
            <td className={cx(TD, "max-w-[320px]")}>
              <EngineModel engine={group.engine} model={group.model} fmt={fmt} />
            </td>
            <GroupCells group={group} fmt={fmt} />
          </tr>
        ))}
      </tbody>
    </Table>
  );
}

function ProjectTable({ rows, fmt }: { rows: AccountUsageRow[]; fmt: UsageFormat }) {
  const { t } = useTranslation();
  const groups = useMemo(() => groupByProject(rows), [rows]);
  if (groups.length === 0) return <Empty>{t("account.noUsage")}</Empty>;
  return (
    <Table minWidth="min-w-[560px]">
      <GroupHead first={t("usageStats.colProject")} />
      <tbody>
        {groups.map((group) => (
          <tr key={group.project ?? "\u0000"} className="border-t border-border-secondary" data-usage-group>
            <td className={cx(TD, "max-w-[320px] truncate")} title={group.project ?? undefined}>
              {group.project ? (
                <span className="text-text-primary">{folderName(group.project)}</span>
              ) : (
                <span className="text-text-tertiary">{t("usageStats.unknownProject")}</span>
              )}
            </td>
            <GroupCells group={group} fmt={fmt} />
          </tr>
        ))}
      </tbody>
    </Table>
  );
}

// ── 价格 ────────────────────────────────────────────────────────────────────

type Rates = Pick<AccountModelPrice, "input" | "output" | "cacheRead" | "cacheWrite">;

/** 输入 / 输出 / 缓存读 / 缓存写. A cache price the table lacks is costed at
 *  the input price, so that one is shown, marked `*`. */
function RateCells({ rates }: { rates: Rates | undefined }) {
  const { t } = useTranslation();
  const cache = (value: number | null | undefined) =>
    value == null && rates?.input != null ? (
      <span className="text-text-tertiary" title={t("usageStats.cacheAtInputTitle")}>
        {perMillion(rates.input)}*
      </span>
    ) : (
      perMillion(value)
    );
  return (
    <>
      <td className={cx(TD, NUM, "text-text-primary")}>{perMillion(rates?.input)}</td>
      <td className={cx(TD, NUM, "text-text-primary")}>{perMillion(rates?.output)}</td>
      <td className={cx(TD, NUM, "text-text-secondary")}>{cache(rates?.cacheRead)}</td>
      <td className={cx(TD, NUM, "text-text-secondary")}>{cache(rates?.cacheWrite)}</td>
    </>
  );
}

function PriceTab({
  models,
  reloadKey,
  onPricesUpdated,
}: {
  /** Models in use (the panel's range and engine), most tokens first. */
  models: { engine: string; model: string }[];
  /** The panel reloads after a new table lands (「更新价格」, or the daily
   *  download when the page opens): read the prices again with it. */
  reloadKey: number;
  onPricesUpdated: () => void;
}) {
  const { t } = useTranslation();
  const fmt = useUsageFormat();
  const [data, setData] = useState<AccountModelPrices | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const update = useActionFeedback({ spin: true });
  const ids = useMemo(() => [...new Set(models.map((m) => m.model))], [models]);
  const idsKey = ids.join("\n");

  useEffect(() => {
    let cancelled = false;
    setError(null);
    ipc
      .accountUsagePrices(ids)
      .then((next) => {
        if (!cancelled) setData(next);
      })
      .catch((reason) => {
        if (!cancelled) setError(String(reason));
      });
    return () => {
      cancelled = true;
    };
    // idsKey stands for `ids`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idsKey, reloadKey]);

  const runUpdate = () => {
    setUpdateError(null);
    void update
      .start(async () => {
        await ipc.accountUsageUpdatePrices();
        onPricesUpdated();
      })
      .catch((reason) => setUpdateError(String(reason)));
  };

  const info = data?.info;
  const priceOf = new Map((data?.models ?? []).map((row) => [row.model, row]));
  const engineOf = new Map(models.map((m) => [m.model, m.engine]));
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2 px-1">
        <span className="text-caption-1-regular text-text-secondary">
          {info
            ? info.source === "online" && info.updatedAt
              ? t("usageStats.priceSourceOnline", { date: new Date(info.updatedAt).toLocaleDateString() })
              : t("usageStats.priceSourceBundled", { date: info.snapshotDate })
            : "—"}
          <span className="text-text-tertiary"> · {t("usageStats.priceUnit")}</span>
        </span>
        <Button size="xs" variant="ghost" disabled={update.feedback === "running"} onClick={runUpdate}>
          <span className="flex items-center gap-1.5">
            <ActionFeedbackIcon icon={RefreshCw} feedback={update.feedback} spin iconClassName="size-3.5" />
            {t("usageStats.updatePrices")}
          </span>
        </Button>
      </div>
      {updateError && (
        <p role="alert" className="px-1 text-body-2-regular text-text-error-primary">
          {t("usageStats.updatePricesFailed", { detail: updateError })}
        </p>
      )}
      {error ? (
        <p role="alert" className="px-1 text-body-2-regular text-text-error-primary">
          {t("usageStats.pricesFailed", { detail: error })}
        </p>
      ) : ids.length === 0 ? (
        <Empty>{t("account.noUsage")}</Empty>
      ) : (
        <Table minWidth="min-w-[640px]">
          <thead>
            <tr className="text-left text-caption-1-regular text-text-tertiary">
              <th className={TH}>{t("usageStats.colModel")}</th>
              <th className={TH}>{t("usageStats.colMatched")}</th>
              <th className={cx(TH, "text-right")}>{t("usageStats.colPriceInput")}</th>
              <th className={cx(TH, "text-right")}>{t("usageStats.colPriceOutput")}</th>
              <th className={cx(TH, "text-right")}>{t("usageStats.colPriceCacheRead")}</th>
              <th className={cx(TH, "text-right")}>{t("usageStats.colPriceCacheWrite")}</th>
            </tr>
          </thead>
          <tbody>
            {ids.map((id) => {
              const price = priceOf.get(id);
              const known = price?.input != null;
              return (
                <Fragment key={id}>
                  <tr className="border-t border-border-secondary" data-usage-price={known ? "known" : "missing"}>
                    <td className={cx(TD, "max-w-[260px]")}>
                      <EngineModel engine={engineOf.get(id) ?? ""} model={id} fmt={fmt} />
                    </td>
                    <td className={cx(TD, "max-w-[220px] truncate font-mono text-caption-1-regular text-text-secondary")}>
                      {!price ? (
                        "…"
                      ) : known ? (
                        <span title={price.matched ?? undefined}>{price.matched}</span>
                      ) : (
                        <span className="rounded bg-background-tertiary-default px-1.5 py-0.5 font-sans text-text-warning-primary">
                          {t("usageStats.noPrice")}
                        </span>
                      )}
                    </td>
                    <RateCells rates={price} />
                  </tr>
                  {/* No line above: these rates belong to the model on top. */}
                  {price?.longContext?.map((long) => (
                    <tr key={long.above} data-usage-price="long">
                      <td
                        colSpan={2}
                        className={cx(TD, "pl-7 text-caption-1-regular text-text-tertiary")}
                        title={t("usageStats.longPromptTitle")}
                      >
                        {t("usageStats.longPrompt", { size: `${long.above / 1000}K` })}
                      </td>
                      <RateCells rates={long} />
                    </tr>
                  ))}
                </Fragment>
              );
            })}
          </tbody>
        </Table>
      )}
      <p className="px-1 text-caption-1-regular text-text-tertiary">{t("usageStats.pricesNote")}</p>
    </div>
  );
}

/** The panel's lower half: whichever of 请求明细 / 按模型 / 按项目 / 价格 is
 *  selected, over the panel's range and filters. */
export function AccountUsageTabs({
  tab,
  rows,
  priceModels,
  eventsFilter,
  reloadKey,
  onPricesUpdated,
}: {
  tab: UsageTab;
  /** Rows under the panel's range and filters (model / project tables). */
  rows: AccountUsageRow[];
  priceModels: { engine: string; model: string }[];
  eventsFilter: UsageEventsFilter;
  /** Bumped after each successful reload of the panel. */
  reloadKey: number;
  onPricesUpdated: () => void;
}) {
  const fmt = useUsageFormat();
  if (tab === "requests") return <RequestLog filter={eventsFilter} reloadKey={reloadKey} fmt={fmt} />;
  if (tab === "models") return <ModelTable rows={rows} fmt={fmt} />;
  if (tab === "projects") return <ProjectTable rows={rows} fmt={fmt} />;
  return <PriceTab models={priceModels} reloadKey={reloadKey} onPricesUpdated={onPricesUpdated} />;
}
