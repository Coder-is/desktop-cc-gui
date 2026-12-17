import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import ImagePlus from "lucide-react/dist/esm/icons/image-plus";
import { Button } from "@/components/base/buttons/button";
import { cx } from "@/utils/cx";
import type { CcplAccountStatus, CcplMe } from "@/lib/ipc";
import { AccountAvatar, quotaLine } from "./AccountMenu";
import { avatarErrorCode, avatarFromFile, setAccountAvatarImage, useAccountAvatarImage } from "./account-avatar";
import { money, quotaUsage, untilQuotaReset } from "./account-usage";

function hostOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return baseUrl;
  }
}

/** 更换头像 / 恢复默认 under the profile avatar. The picture stays on this
 *  device (see account-avatar.ts). */
function AvatarControls() {
  const { t } = useTranslation();
  const image = useAccountAvatarImage();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const pick = async (file: File | undefined) => {
    if (!file) return;
    setBusy(true);
    setError(null);
    try {
      setAccountAvatarImage(await avatarFromFile(file));
    } catch (reason) {
      const code = avatarErrorCode(reason);
      setError(
        code === "not-image"
          ? t("account.avatarNotImage")
          : code === "too-large"
            ? t("account.avatarTooLarge")
            : t("account.avatarUnreadable"),
      );
    } finally {
      setBusy(false);
      // Picking the same file again must fire change again.
      if (input.current) input.current.value = "";
    }
  };

  return (
    <div className="flex flex-col items-center gap-1">
      <div className="flex items-center gap-1">
        <Button size="xs" variant="ghost" leadingIcon={ImagePlus} disabled={busy} onClick={() => input.current?.click()}>
          {t("account.avatarChange")}
        </Button>
        {image && (
          <Button
            size="xs"
            variant="ghost"
            disabled={busy}
            onClick={() => {
              setError(null);
              setAccountAvatarImage(null);
            }}
          >
            {t("account.avatarReset")}
          </Button>
        )}
      </div>
      <input
        ref={input}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        className="hidden"
        aria-label={t("account.avatarChange")}
        onChange={(event) => void pick(event.target.files?.[0])}
      />
      {error && (
        <span role="alert" className="text-caption-1-regular text-text-error-primary">
          {error}
        </span>
      )}
    </div>
  );
}

/** Avatar, name, @server and today's quota (the profile header). */
export function AccountProfileHeader({ status, me }: { status: CcplAccountStatus; me: CcplMe | null }) {
  const { t } = useTranslation();
  const name = status.username || t("account.unnamed");
  const line = quotaLine(t, me ? { quotaPending: me.quotaPending, dailyLimit: me.dailyLimit, dailySpent: me.dailySpent } : null);
  return (
    <div className="flex flex-col items-center gap-1.5 px-3 py-4">
      <AccountAvatar name={name} size="lg" />
      <AvatarControls />
      <span className="mt-1 text-title-3-medium text-text-primary">{name}</span>
      <span className="font-mono text-caption-1-regular text-text-tertiary">@{hostOf(status.baseUrl)}</span>
      {me && !me.quotaPending && me.dailyLimit > 0 ? (
        <QuotaBar spent={me.dailySpent} limit={me.dailyLimit} />
      ) : (
        line && (
          <span
            className={cx(
              "text-caption-1-regular",
              me?.quotaPending ? "text-text-error-primary" : "text-text-secondary",
            )}
          >
            {line}
          </span>
        )
      )}
    </div>
  );
}

const TONE_FILL = {
  normal: "bg-button-primary",
  warning: "bg-text-warning-primary",
  exceeded: "bg-text-error-primary",
} as const;

/** Re-render once a minute so the reset countdown stays honest while the page
 *  is open; the interval goes with the component. */
function useMinuteClock(): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

/** Daily quota as a bar plus "used x% · resets in …" (ccpl resets at 00:00
 *  Beijing time). Amber from 80%, red once the limit is reached. */
export function QuotaBar({ spent, limit }: { spent: number; limit: number }) {
  const { t } = useTranslation();
  const now = useMinuteClock();
  const usage = quotaUsage(spent, limit);
  const reset = untilQuotaReset(now);
  return (
    <div className="mt-1 flex w-full max-w-sm flex-col gap-1.5">
      <div
        role="progressbar"
        aria-label={t("account.quotaBarLabel")}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.min(100, usage.percent)}
        className="h-1.5 w-full overflow-hidden rounded-full bg-background-tertiary-default"
      >
        <div
          className={cx("h-full rounded-full transition-[width] duration-150 ease-out", TONE_FILL[usage.tone])}
          style={{ width: `${usage.ratio * 100}%` }}
        />
      </div>
      <div className="flex items-center justify-between gap-3 text-caption-1-regular">
        <span className={usage.tone === "normal" ? "text-text-secondary" : usage.tone === "warning" ? "text-text-warning-primary" : "text-text-error-primary"}>
          {usage.tone === "exceeded"
            ? t("account.quotaExceeded", { spent: money(spent), limit: money(limit) })
            : t("account.quotaUsed", { percent: usage.percent, spent: money(spent), limit: money(limit) })}
        </span>
        <span className="shrink-0 text-text-tertiary">
          {reset.hours > 0
            ? t("account.quotaResetsIn", { hours: reset.hours, minutes: reset.minutes })
            : t("account.quotaResetsInMinutes", { minutes: reset.minutes })}
        </span>
      </div>
    </div>
  );
}

/** The usage panel lives in its own module; re-exported for existing imports. */
export { AccountUsagePanel } from "./AccountUsagePanel";
