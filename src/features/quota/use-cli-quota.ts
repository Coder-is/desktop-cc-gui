/**
 * Quota of one CLI settings page: the 官方配置 row (Claude / Codex
 * subscription limits) and the channel rows (ccpl daily quota, third-party
 * balances / Coding Plans), plus the page's refresh. See quota-store.ts for
 * when lookups run.
 */
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { requestCredentialConsent } from "@/lib/credential-consent";
import { isWeb } from "@/lib/transport";
import { useAccountStore } from "@/features/settings/account-store";
import type { ProviderEntry } from "@/features/settings/providers";
import {
  CCPL_PAGE_MAX_AGE_MS,
  channelSlotKey,
  officialProviderOf,
  useQuotaStore,
  type ChannelSlot,
  type OfficialSlot,
} from "./quota-store";
import { ccplReason, ccplView, channelView, officialView, type QuotaView } from "./format";

const NONE: QuotaView = { kind: "none" };

/** Re-render once a minute while `active`, so "resets in …" stays honest.
 *  Display only: the tick never looks anything up. */
export function useMinuteTick(active: boolean): void {
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setTick((n) => n + 1), 60_000);
    return () => window.clearInterval(timer);
  }, [active]);
}

function internalReason(t: TFunction, failure: string | null): string | null {
  return failure ? t("quota.reasonInternal", { detail: failure }) : null;
}

export function channelSlotView(t: TFunction, slot: ChannelSlot | undefined) {
  return slot && { ...slot, failure: internalReason(t, slot.failure) };
}

export function officialSlotView(t: TFunction, slot: OfficialSlot | undefined) {
  return slot && { ...slot, failure: internalReason(t, slot.failure) };
}

/** The ccpl account's daily quota as a view; nothing on the web (the account
 *  commands are desktop-only). */
export function useCcplView(t: TFunction): (now: number) => QuotaView {
  const status = useAccountStore((s) => s.status);
  const quota = useAccountStore((s) => s.quota);
  const ccpl = useQuotaStore((s) => s.ccpl);
  return useCallback(
    (now: number) =>
      isWeb
        ? NONE
        : ccplView(
            {
              signedIn: Boolean(status?.signedIn),
              quota,
              loading: ccpl.loading,
              fetchedAt: ccpl.fetchedAt,
              failure: ccpl.failure ? ccplReason(t, ccpl.failure) : null,
            },
            now,
          ),
    [ccpl, quota, status, t],
  );
}

export interface CliPageQuota {
  /** Quota of a channel row; "none" when it has nothing to show. */
  rowView: (id: string) => QuotaView;
  /** Quota of the 官方配置 row (Claude / Codex subscription limits). */
  officialView: QuotaView;
  /** The page has a quota source to refresh. */
  refreshable: boolean;
  /** Re-read every source of this page; false when any lookup failed. */
  refresh: () => Promise<boolean>;
  /** 查看额度 on the official row: one live lookup (consent first). */
  offer: () => void;
}

/**
 * One CLI settings page. While the engine is enabled, opening the page (and
 * every config re-read after an edit) asks for the third-party balances —
 * the backend answers from its 5-minute cache when it can — and the ccpl
 * quota (reused when read in the last 5 minutes); the official limits come
 * from the cache file only. A disabled engine looks nothing up (the page is
 * masked).
 */
export function useCliPageQuota(
  engine: string,
  enabled: boolean,
  entries: ProviderEntry[],
): CliPageQuota {
  const { t } = useTranslation();
  const provider = officialProviderOf(engine);
  const services = useQuotaStore((s) => s.services[engine]);
  const channels = useQuotaStore((s) => s.channels);
  const officialSlot = useQuotaStore((s) => (provider ? s.official[provider] : undefined));
  const ccplViewAt = useCcplView(t);
  useMinuteTick(enabled);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    const store = useQuotaStore.getState();
    void store.loadServices(engine).then((map) => {
      if (cancelled) return;
      for (const [id, service] of Object.entries(map)) {
        if (service !== "ccpl") void store.loadChannel(engine, id, false);
        else if (!isWeb) void store.loadCcpl(CCPL_PAGE_MAX_AGE_MS);
      }
    });
    if (provider) void store.readOfficialCache(provider);
    return () => {
      cancelled = true;
    };
  }, [engine, enabled, entries, provider]);

  const refresh = useCallback(async () => {
    const store = useQuotaStore.getState();
    const map = await store.loadServices(engine);
    const jobs: Promise<boolean>[] = [];
    for (const [id, service] of Object.entries(map)) {
      // The ccpl account commands are desktop-only.
      if (service === "ccpl") {
        if (!isWeb) jobs.push(store.loadCcpl(0));
      } else {
        jobs.push(store.loadChannel(engine, id, true));
      }
    }
    if (provider) jobs.push(store.lookupOfficial(provider, true));
    const results = await Promise.all(jobs);
    return results.every(Boolean);
  }, [engine, provider]);

  const offer = useCallback(() => {
    if (!provider) return;
    const store = useQuotaStore.getState();
    if (!store.official[provider]?.declined) {
      void store.lookupOfficial(provider, false);
      return;
    }
    // Declined earlier this run: the lookup alone would not ask again, so
    // this click asks explicitly (the same disclosure prompt).
    void requestCredentialConsent("host")
      .then((granted) => {
        if (granted) void useQuotaStore.getState().lookupOfficial(provider, false);
      })
      .catch(() => {});
  }, [provider]);

  const now = Date.now();
  const rowView = (id: string): QuotaView => {
    if (!enabled) return NONE;
    const service = services?.[id];
    if (!service) return NONE;
    if (service === "ccpl") return ccplViewAt(now);
    return channelView(t, channelSlotView(t, channels[channelSlotKey(engine, id)]));
  };
  const sources = Object.values(services ?? {}).filter((service) => service !== "ccpl" || !isWeb);
  return {
    rowView,
    officialView: enabled && provider ? officialView(t, officialSlotView(t, officialSlot)) : NONE,
    refreshable: enabled && (provider !== null || sources.length > 0),
    refresh,
    offer,
  };
}
