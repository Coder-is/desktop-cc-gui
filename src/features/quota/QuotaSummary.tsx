/**
 * Quota on a settings channel row, right of the name and before the switch:
 * at most two short lines ("5 小时剩余 94%" / "每周 41%"), a figure with 10 %
 * or less left in the error colour, reset and read times in the hover text.
 * Loading is a small spinner, a failure a quiet 「查询失败」 whose hover text
 * gives the reason, and a channel with nothing to show renders nothing.
 */
import { useTranslation } from "react-i18next";
import Loader2 from "lucide-react/dist/esm/icons/loader-2";
import RefreshCw from "lucide-react/dist/esm/icons/refresh-cw";
import { ActionFeedbackIcon, useActionFeedback } from "@/components/base/action-feedback";
import { Button } from "@/components/base/buttons/button";
import { cx } from "@/utils/cx";
import { failedTooltip, summaryLines, summaryTooltip, type QuotaView } from "./format";

const BOX = "flex max-w-[45%] shrink-0 flex-col items-end text-right text-caption-1-regular leading-4";

/** Keeps a click inside the summary from activating the row around it. */
const stop = (event: { stopPropagation: () => void }) => event.stopPropagation();

export function QuotaSummary({
  view,
  onOffer,
}: {
  view: QuotaView;
  /** 查看额度: the explicit official-limits lookup. */
  onOffer?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const now = Date.now();
  switch (view.kind) {
    case "none":
      return null;
    case "loading":
      return (
        <span
          role="status"
          aria-label={t("quota.loading")}
          title={t("quota.loading")}
          data-testid="quota-summary"
          data-state="loading"
          className="flex size-4 shrink-0 items-center justify-center text-foreground-icon-tertiary"
        >
          <Loader2 className="size-3.5 animate-spin" aria-hidden />
        </span>
      );
    case "offer":
      if (!onOffer) return null;
      return (
        <button
          type="button"
          data-testid="quota-summary"
          data-state="offer"
          title={t("quota.offerTitle")}
          onClick={(event) => {
            stop(event);
            onOffer();
          }}
          onKeyDown={stop}
          className="shrink-0 cursor-pointer rounded-md px-1 text-caption-1-regular text-text-brand-secondary outline-none hover:underline focus-visible:ring-2 focus-visible:ring-border-focus-ring"
        >
          {t("quota.offer")}
        </button>
      );
    case "declined":
      return (
        <span
          data-testid="quota-summary"
          data-state="declined"
          title={t(onOffer ? "quota.declinedTitle" : "quota.reasonConsent")}
          className={cx(BOX, "text-text-tertiary")}
        >
          {onOffer ? (
            <button
              type="button"
              onClick={(event) => {
                stop(event);
                onOffer();
              }}
              onKeyDown={stop}
              className="cursor-pointer rounded-md px-1 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-border-focus-ring"
            >
              {t("quota.declined")}
            </button>
          ) : (
            t("quota.declined")
          )}
        </span>
      );
    case "unavailable":
      return (
        <span
          data-testid="quota-summary"
          data-state="unavailable"
          title={view.reason}
          className={cx(BOX, "text-text-tertiary")}
        >
          {view.label}
        </span>
      );
    case "failed":
      return (
        <span
          data-testid="quota-summary"
          data-state="failed"
          title={failedTooltip(t, view.reason, view.retryAt, now)}
          className={cx(BOX, "text-text-tertiary")}
        >
          {t("quota.failed")}
        </span>
      );
    case "data": {
      const lines = summaryLines(t, view.data);
      if (lines.length === 0) return null;
      return (
        <span
          data-testid="quota-summary"
          data-state={view.data.failure ? "stale" : "data"}
          title={summaryTooltip(t, view.data, now, i18n.language)}
          className={cx(BOX, "tabular-nums text-text-secondary")}
        >
          {lines.map((segments, line) => (
            <span key={line} className="max-w-full truncate">
              {segments.map((segment, index) => (
                <span key={index}>
                  {index > 0 && <span className="text-text-tertiary"> · </span>}
                  <span className={cx(segment.low && "text-text-error-primary")} data-low={segment.low || undefined}>
                    {segment.text}
                  </span>
                </span>
              ))}
            </span>
          ))}
        </span>
      );
    }
  }
}

/** The page's 刷新额度: spins while every source is re-read; the check only
 *  when all of them answered (ui-ux-spec §4.1). */
export function QuotaRefreshButton({ onRefresh }: { onRefresh: () => Promise<boolean> }) {
  const { t } = useTranslation();
  const feedback = useActionFeedback({ spin: true });
  const run = () => {
    let failed = false;
    void feedback
      .start(
        async () => {
          failed = !(await onRefresh());
        },
        () => failed,
      )
      .catch(() => {});
  };
  return (
    <Button
      iconOnly
      size="small"
      variant="ghost"
      aria-label={t("quota.refresh")}
      title={t("quota.refresh")}
      data-testid="quota-refresh"
      disabled={feedback.feedback === "running"}
      onClick={run}
    >
      <ActionFeedbackIcon icon={RefreshCw} feedback={feedback.feedback} spin iconClassName="size-[18px]" />
    </Button>
  );
}
