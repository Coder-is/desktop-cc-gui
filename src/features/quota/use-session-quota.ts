/**
 * The composer limits card's plan section for the active session: official
 * configuration → the subscription limits; the ccpl account's channel →
 * today's quota; a third-party channel → its balance or Coding Plan.
 * Nothing is looked up until `load` runs (the popover opens, its refresh).
 */
import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { SessionMeta } from "@/lib/ipc";
import { isWeb } from "@/lib/transport";
import { sessionKey, useChatStore, type ActiveSession } from "@/features/chat/store";
import { resolveSessionProvider } from "@/features/chat/store/stream";
import { PSEUDO_LOCAL } from "@/features/settings/providers";
import {
  CCPL_POPOVER_MAX_AGE_MS,
  channelSlotKey,
  officialProviderOf,
  useQuotaStore,
} from "./quota-store";
import { channelSlotView, officialSlotView, useCcplView } from "./use-cli-quota";
import {
  EMPTY_CARD,
  channelView,
  officialView,
  quotaCard,
  serviceName,
  type QuotaCard,
} from "./format";

/** The channel a session runs with, resolved the way a send resolves it
 *  (the tab's pick, the session's own, its row, the engine's current);
 *  null = the official configuration. The `provider` half of
 *  store/selection.ts's sessionSelection, without the model walk. */
export function sessionChannel(
  active: ActiveSession,
  activeProvider: string | null | undefined,
  sessions: Pick<SessionMeta, "engine" | "sessionId" | "provider">[],
  engineCurrent: string | undefined,
): string | null {
  const own = resolveSessionProvider(active, { activeProvider });
  const row =
    own === undefined && active.sessionId
      ? sessions.find((item) => item.engine === active.engine && item.sessionId === active.sessionId)
          ?.provider
      : undefined;
  const channel = own ?? row ?? engineCurrent;
  return channel && channel !== PSEUDO_LOCAL ? channel : null;
}

type SessionSource =
  | { kind: "official"; provider: "claude" | "codex" }
  | { kind: "ccpl" }
  | { kind: "channel"; id: string }
  | null;

export interface SessionQuota {
  card: QuotaCard;
  /** Look the quota up: `false` when the popover opens, `true` on refresh. */
  load: (refresh: boolean) => Promise<void>;
}

export function useSessionQuota(active: ActiveSession | null): SessionQuota {
  const { t, i18n } = useTranslation();
  const engine = active?.engine ?? "";
  const key = active ? sessionKey(active.engine, active.sessionId, active.workspacePath) : "";
  // Narrow selections: a stream flush of this session re-renders nothing here.
  const activeProvider = useChatStore((s) => (key ? s.bySession[key]?.activeProvider : undefined));
  const sessions = useChatStore((s) => s.sessions);
  const engineCurrent = useChatStore((s) => (engine ? s.providers[engine] : undefined));
  const channel = useMemo(
    () => (active ? sessionChannel(active, activeProvider, sessions, engineCurrent) : null),
    [active, activeProvider, engineCurrent, sessions],
  );
  const provider = officialProviderOf(engine);
  const services = useQuotaStore((s) => (engine ? s.services[engine] : undefined));
  const channelSlot = useQuotaStore((s) =>
    channel ? s.channels[channelSlotKey(engine, channel)] : undefined,
  );
  const officialSlot = useQuotaStore((s) => (provider ? s.official[provider] : undefined));
  const ccplViewAt = useCcplView(t);

  const source: SessionSource = useMemo(() => {
    if (!active) return null;
    if (!channel) return provider ? { kind: "official", provider } : null;
    const service = services?.[channel];
    if (service === "ccpl") return isWeb ? null : { kind: "ccpl" };
    return service ? { kind: "channel", id: channel } : null;
  }, [active, channel, provider, services]);

  const load = useCallback(
    async (refresh: boolean) => {
      if (!active) return;
      const store = useQuotaStore.getState();
      if (!channel) {
        if (provider) await store.lookupOfficial(provider, refresh);
        return;
      }
      // Which service the channel belongs to is only known after asking
      // (the channel may have been added since the last look).
      const service = (await store.loadServices(engine))[channel];
      if (service === "ccpl") {
        if (!isWeb) await store.loadCcpl(refresh ? 0 : CCPL_POPOVER_MAX_AGE_MS);
      } else if (service) {
        await store.loadChannel(engine, channel, refresh);
      }
    },
    [active, channel, engine, provider],
  );

  // "Resets in …" is minute-grained: `minute` (otherwise unused) re-dates the
  // card at most once a minute, so a stream flush re-rendering the footer
  // reuses it.
  const minute = Math.floor(Date.now() / 60_000);
  const card = useMemo(() => {
    const now = Date.now();
    if (source?.kind === "official") {
      return quotaCard(t, officialView(t, officialSlotView(t, officialSlot)), null, now, i18n.language);
    }
    if (source?.kind === "ccpl") return quotaCard(t, ccplViewAt(now), "ccpl", now, i18n.language);
    if (source?.kind === "channel") {
      const name = serviceName(t, services?.[source.id] ?? "", channelSlot?.result?.host);
      return quotaCard(t, channelView(t, channelSlotView(t, channelSlot)), name, now, i18n.language);
    }
    return EMPTY_CARD;
  }, [ccplViewAt, channelSlot, i18n.language, minute, officialSlot, services, source, t]);
  return { card, load };
}
