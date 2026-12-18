import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { cx } from "@/utils/cx";
import { cliProgressPercent, type CliDownloadProgress } from "./useCliVersionStatus";

/** Megabytes with one decimal, for the download progress line. */
function megabytes(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(1);
}

/** "已下载 x / y MB（z%）" when the size is known, "已下载 x MB" when it is
 *  not (npm reports what it has fetched, never a total); null before the
 *  first byte. */
export function cliRunProgressText(t: TFunction, progress: CliDownloadProgress | null): string | null {
  if (!progress || progress.done <= 0) return null;
  const percent = cliProgressPercent(progress);
  if (percent === null || progress.total === null) {
    return t("settings.cliUpdateDownloadProgressUnknown", { done: megabytes(progress.done) });
  }
  return t("settings.cliUpdateDownloadProgress", {
    done: megabytes(progress.done),
    total: megabytes(progress.total),
    percent,
  });
}

/**
 * A run's progress bar: fills with the download when its size is known;
 * otherwise (no bytes yet, npm's unknown total, unpacking after the
 * download) a segment slides across so a run that is still working never
 * looks frozen. Reduced motion keeps the segment still.
 */
export function CliRunProgressBar({
  progress,
  className,
}: {
  progress: CliDownloadProgress | null;
  className?: string;
}) {
  const { t } = useTranslation();
  const percent = cliProgressPercent(progress);
  const determinate = percent !== null && percent < 100;
  return (
    <div
      role="progressbar"
      aria-label={t("settings.cliUpdateDownloadProgressLabel")}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={determinate ? percent : undefined}
      className={cx(
        "relative h-1.5 w-full overflow-hidden rounded-full bg-background-tertiary-default",
        className,
      )}
    >
      {determinate ? (
        <div
          className="h-full rounded-full bg-button-primary transition-[width] duration-150 ease-out"
          style={{ width: `${percent}%` }}
        />
      ) : (
        <div
          data-indeterminate=""
          className="absolute inset-y-0 left-0 w-2/5 rounded-full bg-button-primary animate-progress-indeterminate motion-reduce:animate-none"
        />
      )}
    </div>
  );
}
