import { memo, useState } from "react";
import { useTranslation } from "react-i18next";
import { cx } from "@/utils/cx";
import type { DiffItem, DiffRow } from "./line-diff";

/** Rows past this per file wait behind a "show the rest" button. */
const ROW_BUDGET = 1500;

function Row({ row }: { row: DiffRow }) {
  const add = row.type === "add";
  const del = row.type === "del";
  return (
    <div
      className={cx(
        "flex items-baseline px-2 py-px",
        add && "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
        del && "bg-red-500/10 text-red-700 dark:text-red-300",
      )}
    >
      <span className="w-9 shrink-0 select-none pr-2 text-right text-[10px] tabular-nums text-text-quaternary">
        {row.oldNo ?? ""}
      </span>
      <span className="w-9 shrink-0 select-none pr-2 text-right text-[10px] tabular-nums text-text-quaternary">
        {row.newNo ?? ""}
      </span>
      <span className="w-4 shrink-0 select-none text-center font-bold">{add ? "+" : del ? "-" : " "}</span>
      <span className="flex-1 whitespace-pre-wrap break-all pl-1">{row.text || " "}</span>
    </div>
  );
}

/** One collapsed stretch of unchanged lines; expands in place. */
function Gap({ rows }: { rows: DiffRow[] }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  if (open) return <>{rows.map((row, i) => <Row key={i} row={row} />)}</>;
  return (
    <button
      type="button"
      onClick={() => setOpen(true)}
      className="flex w-full cursor-pointer items-center gap-2 bg-background-secondary-default/60 px-3 py-0.5 text-left text-[11px] text-text-tertiary hover:bg-background-secondary-hover hover:text-text-secondary"
    >
      {t("turnChanges.unchangedLines", { count: rows.length })}
    </button>
  );
}

/** A file's diff: changed rows with context, unchanged stretches folded. */
export const DiffBlock = memo(function DiffBlock({ items }: { items: DiffItem[] }) {
  const { t } = useTranslation();
  const [showAll, setShowAll] = useState(false);
  let budget = showAll ? Infinity : ROW_BUDGET;
  let hidden = 0;
  const shown: DiffItem[] = [];
  for (const item of items) {
    if (item.kind === "gap") {
      if (budget > 0) shown.push(item);
      continue;
    }
    if (budget >= item.rows.length) {
      shown.push(item);
      budget -= item.rows.length;
    } else {
      if (budget > 0) shown.push({ kind: "rows", rows: item.rows.slice(0, budget) });
      hidden += item.rows.length - Math.max(0, budget);
      budget = 0;
    }
  }
  return (
    <div className="overflow-x-auto py-1 font-mono text-[12px] leading-[1.6]" data-testid="turn-diff">
      {shown.map((item, i) =>
        item.kind === "gap" ? (
          <Gap key={i} rows={item.rows} />
        ) : (
          item.rows.map((row, j) => <Row key={`${i}:${j}`} row={row} />)
        ),
      )}
      {hidden > 0 && (
        <button
          type="button"
          onClick={() => setShowAll(true)}
          className="mx-3 my-1 cursor-pointer text-[11px] font-medium text-accent-500 hover:underline"
        >
          {t("turnChanges.showRest", { count: hidden })}
        </button>
      )}
    </div>
  );
});
