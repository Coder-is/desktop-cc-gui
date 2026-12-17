import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import CircleUser from "lucide-react/dist/esm/icons/circle-user";
import LogIn from "lucide-react/dist/esm/icons/log-in";
import LogOut from "lucide-react/dist/esm/icons/log-out";
import Settings from "lucide-react/dist/esm/icons/settings";
import UserRound from "lucide-react/dist/esm/icons/user-round";
import { cx } from "@/utils/cx";
import {
  Dropdown,
  DropdownDivider,
  DropdownItem,
  DropdownPopover,
  DropdownTrigger,
} from "@/components/base/dropdown/dropdown";
import { ipc } from "@/lib/ipc";
import { isWeb } from "@/lib/platform";
import { useChatStore } from "@/features/chat/store";
import { useAccountStore, type AccountQuota } from "./account-store";
import { useAccountAvatarImage } from "./account-avatar";
import { initials, localDay, money } from "./account-usage";
import { attentionEngines, useCliLifecycle } from "./cliLifecycle";

export const ACCOUNT_SETTINGS_PATH = "/settings?page=ccplAccount";

/** The user's picture when they set one (设置 → 账号), else a round initials
 *  badge; a person glyph when there is no name. */
export function AccountAvatar({ name, size = "sm" }: { name: string; size?: "sm" | "lg" }) {
  const image = useAccountAvatarImage();
  const box = size === "lg" ? "size-16" : "size-6";
  if (image) {
    return <img src={image} alt="" aria-hidden draggable={false} className={cx(box, "shrink-0 rounded-full object-cover select-none")} />;
  }
  // The small badge fits one full-width (CJK) character, not two.
  const letters = initials(name, size === "sm");
  return (
    <span
      aria-hidden
      className={cx(
        "flex shrink-0 items-center justify-center overflow-hidden whitespace-nowrap rounded-full bg-button-primary leading-none font-medium text-text-white select-none",
        box,
        size === "lg" ? "text-title-3-medium" : "text-caption-1-medium",
      )}
    >
      {letters || <UserRound className={size === "lg" ? "size-8" : "size-3.5"} />}
    </span>
  );
}

/** One-line quota state under the name; null before the 账号 page fetched it. */
export function quotaLine(t: (key: string, options?: Record<string, unknown>) => string, quota: AccountQuota | null) {
  if (!quota) return null;
  if (quota.quotaPending) return t("account.quotaPendingShort");
  const spent = `$${quota.dailySpent.toFixed(2)}`;
  return quota.dailyLimit > 0
    ? t("account.quotaToday", { spent, limit: `$${quota.dailyLimit.toFixed(2)}` })
    : t("account.quotaTodayUnlimited", { spent });
}

/**
 * Sidebar footer account entry (replaces the bare 设置 row): just the avatar
 * — the name lives in the tooltip and the menu header — opening a menu with
 * 个人资料 / 设置 / 退出登录 (or 登录 / 注册 when signed out). Reads only the
 * saved account and the last fetched quota — opening the menu never calls
 * the server.
 */
export function AccountMenu({ onNavigate }: { onNavigate: (path: string) => void }) {
  const { t } = useTranslation();
  const status = useAccountStore((s) => s.status);
  const quota = useAccountStore((s) => s.quota);
  const localToday = useAccountStore((s) => s.localToday);
  const load = useAccountStore((s) => s.load);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    void load();
  }, [load]);

  const signedIn = !!status?.signedIn;
  const name = signedIn ? status!.username || t("account.unnamed") : "";
  // CLIs waiting for an install / update (cliLifecycle.ts): a red dot on the
  // avatar and a count on 设置, which then opens the first such CLI's page.
  const engines = useChatStore((s) => s.engines);
  const lifecycle = useCliLifecycle(engines);
  const attention = isWeb ? [] : attentionEngines(engines, lifecycle);
  const settingsPath = attention.length > 0 ? `/settings?page=cli:${attention[0]}` : "/settings";
  const go = (path: string) => {
    setOpen(false);
    onNavigate(path);
  };
  const logout = async () => {
    setOpen(false);
    try {
      await ipc.ccplLogout();
    } finally {
      // Re-read the saved account: gone after a successful logout, unchanged
      // (still signed in) if removing the file failed.
      await load();
    }
  };
  const line = signedIn ? quotaLine(t, quota) : null;
  // This device's spend today (local CLI logs), as of the 账号 page's last
  // query; a figure from an earlier day is not "today" any more.
  const localSpend =
    signedIn && localToday && localToday.cost != null && localToday.day === localDay(new Date())
      ? t("usageStats.localToday", { cost: money(localToday.cost) })
      : null;
  const detail = [line, localSpend].filter(Boolean).join(" · ") || null;
  const baseLabel = signedIn ? t("account.menuLabel", { name }) : t("account.signInOrRegister");
  const triggerLabel =
    attention.length > 0
      ? `${baseLabel} · ${t("account.cliAttention", { n: attention.length })}`
      : baseLabel;

  return (
    <Dropdown isOpen={open} onOpenChange={setOpen}>
      <DropdownTrigger
        aria-label={triggerLabel}
        className="relative flex size-8 shrink-0 items-center justify-center rounded-full transition-colors duration-150 ease hover:bg-background-secondary-hover"
      >
        {/* The visible row is only the avatar, so the name (or 登录 / 注册)
            stays reachable on hover. The react-aria trigger drops `title`,
            hence the full-size inner span carrying it. */}
        <span
          title={signedIn ? name : t("account.signInOrRegister")}
          className="flex size-full items-center justify-center"
        >
          {signedIn ? (
            <AccountAvatar name={name} />
          ) : (
            <CircleUser className="size-5 shrink-0 text-foreground-icon-secondary" aria-hidden />
          )}
        </span>
        {attention.length > 0 && (
          <span
            aria-hidden
            className="pointer-events-none absolute top-0.5 right-0.5 size-2 rounded-full bg-text-error-primary ring-2 ring-background-secondary-default"
          />
        )}
      </DropdownTrigger>
      <DropdownPopover aria-label={t("account.title")} placement="top start" offset={6}>
        {signedIn && (
          <>
            <div className="flex items-center gap-2 px-2 py-1.5">
              <AccountAvatar name={name} />
              <div className="flex min-w-0 flex-col">
                <span className="truncate text-body-2-medium text-text-primary">{name}</span>
                {detail && (
                  <span className="truncate text-caption-1-regular text-text-tertiary" title={detail}>
                    {detail}
                  </span>
                )}
              </div>
            </div>
            <DropdownDivider />
          </>
        )}
        {signedIn ? (
          <DropdownItem onSelect={() => go(ACCOUNT_SETTINGS_PATH)}>
            <UserRound className="size-4 text-foreground-icon-secondary" aria-hidden />
            <span className="text-body-2-regular">{t("account.profile")}</span>
          </DropdownItem>
        ) : (
          <DropdownItem onSelect={() => go(ACCOUNT_SETTINGS_PATH)}>
            <LogIn className="size-4 text-foreground-icon-secondary" aria-hidden />
            <span className="text-body-2-regular">{t("account.signInOrRegister")}</span>
          </DropdownItem>
        )}
        <DropdownItem onSelect={() => go(settingsPath)}>
          <Settings className="size-4 text-foreground-icon-secondary" aria-hidden />
          <span className="text-body-2-regular">{t("settings.title")}</span>
          {attention.length > 0 && (
            <span
              title={t("account.cliAttention", { n: attention.length })}
              className="ml-auto flex h-4 min-w-4 items-center justify-center rounded-full bg-text-error-primary px-1 text-[11px] leading-none font-medium text-text-white"
            >
              {attention.length}
            </span>
          )}
        </DropdownItem>
        {signedIn && (
          <>
            <DropdownDivider />
            <DropdownItem onSelect={() => void logout()}>
              <LogOut className="size-4 text-foreground-icon-secondary" aria-hidden />
              <span className="text-body-2-regular">{t("account.logout")}</span>
            </DropdownItem>
          </>
        )}
      </DropdownPopover>
    </Dropdown>
  );
}
