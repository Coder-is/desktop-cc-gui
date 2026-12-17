import { useMemo } from "react";
import { useTranslation } from "react-i18next";

/** Number / label formatting shared by the 账号 usage panel and its tables,
 *  following the UI language. */
export function useUsageFormat() {
  const { t, i18n } = useTranslation();
  return useMemo(() => {
    const compactFormat = new Intl.NumberFormat(i18n.language, { notation: "compact", maximumFractionDigits: 1 });
    const countFormat = new Intl.NumberFormat(i18n.language);
    return {
      /** 32.5B, 1.2K */
      compact: (value: number) => compactFormat.format(value),
      /** 275,383 */
      count: (value: number) => countFormat.format(value),
      /** Exact below 10,000, compact above: table cells stay narrow. */
      tokens: (value: number) => (Math.abs(value) < 10_000 ? countFormat.format(value) : compactFormat.format(value)),
      /** Cache hit rate and similar ratios: 95.0% */
      ratio: (share: number | null) => (share == null ? "—" : `${(share * 100).toFixed(1)}%`),
      /** Share of a whole in the insights: 75% */
      share: (share: number) => `${Math.round(share * 100)}%`,
      /** ≈49 tok/s, or — when unknown. */
      speed: (speed: number | null | undefined) =>
        speed == null ? "—" : t("usageStats.speedValue", { value: Math.round(speed) }),
      engine: (id: string) => t(`settings.engines.${id}`, { defaultValue: id }),
    };
  }, [i18n.language, t]);
}

export type UsageFormat = ReturnType<typeof useUsageFormat>;

const pad = (n: number) => String(n).padStart(2, "0");

/** Local time of a response: `14:58:06` today, `12-15 14:58` this year,
 *  `2025-12-15 14:58` before. */
export function responseTime(tsMs: number, now: Date): string {
  const date = new Date(tsMs);
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const sameYear = date.getFullYear() === now.getFullYear();
  if (sameYear && date.getMonth() === now.getMonth() && date.getDate() === now.getDate()) {
    return `${time}:${pad(date.getSeconds())}`;
  }
  const day = `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  return sameYear ? `${day} ${time}` : `${date.getFullYear()}-${day} ${time}`;
}
