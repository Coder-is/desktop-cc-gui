/**
 * Quota data for the settings channel rows and the composer limits card:
 * official subscription limits (Claude / Codex), the ccpl account's daily
 * quota and third-party channels' balances / Coding Plans. One in-memory
 * store, so the settings page and the composer show the same numbers.
 *
 * When lookups happen (AGENTS.md: nothing sensitive on mount, focus or a
 * timer):
 * - official limits read the CLI's own login, so opening a page only reads
 *   the secret-free cache file (`readOfficialCache`); a live lookup
 *   (`lookupOfficial`) runs only on the user's click (refresh, 查看额度) or
 *   when the composer limits popover opens, behind the existing consent
 *   prompt (`withCredentialConsent`; declined = no more prompts this run);
 * - third-party balances use the channel's own saved key with the service
 *   that issued it: on CLI page open (the backend answers from its 5-minute
 *   cache when it can) and on refresh;
 * - the ccpl daily quota reuses `ccpl_me` and mirrors the answer into the
 *   account store (avatar menu, 账号 page).
 * Nothing polls.
 */
import { create } from "zustand";
import {
  ipc,
  type ChannelQuota,
  type ChannelQuotaService,
  type OfficialLimits,
  type OfficialLimitsProvider,
} from "@/lib/ipc";
import { withCredentialConsent } from "@/lib/credential-consent";
import { errorText } from "@/lib/errors";
import { isWeb } from "@/lib/transport";
import { useAccountStore } from "@/features/settings/account-store";

/** Engines whose official configuration has subscription limits to read. */
const OFFICIAL_PROVIDERS: Record<string, OfficialLimitsProvider> = {
  claude: "claude",
  codex: "codex",
};

/** Official limits only exist on the desktop: the web bridge does not route
 *  the credential-reading commands. */
export function officialProviderOf(engine: string): OfficialLimitsProvider | null {
  return isWeb ? null : (OFFICIAL_PROVIDERS[engine] ?? null);
}

/** The backend's missing-consent refusal (mirrors CONSENT_PREFIX in
 *  lib/credential-consent.ts and CONSENT_REQUIRED in usage_limits/consent.rs). */
const CONSENT_REQUIRED = "CredentialConsentRequired: ";

/** Opening a page reuses a ccpl quota read this recently. */
export const CCPL_PAGE_MAX_AGE_MS = 5 * 60_000;
/** Opening the composer limits popover reuses one read this recently. */
export const CCPL_POPOVER_MAX_AGE_MS = 60_000;

export interface ChannelSlot {
  result: ChannelQuota | null;
  loading: boolean;
  /** The lookup itself failed (IPC), as text. */
  failure: string | null;
}

export interface OfficialSlot {
  result: OfficialLimits | null;
  loading: boolean;
  declined: boolean;
  failure: string | null;
  /** The cache file has been read (or a live lookup made). */
  checked: boolean;
}

export interface CcplSlot {
  loading: boolean;
  fetchedAt: number | null;
  /** Raw `ccpl_me` error (JSON text, see ccpl_account.rs). */
  failure: string | null;
}

interface QuotaStore {
  /** engine → channel id → service, for channels with a quota to show. */
  services: Record<string, Record<string, ChannelQuotaService>>;
  channels: Record<string, ChannelSlot>;
  official: Partial<Record<OfficialLimitsProvider, OfficialSlot>>;
  ccpl: CcplSlot;
  loadServices: (engine: string) => Promise<Record<string, ChannelQuotaService>>;
  /** Resolves false when the answer is a failure. */
  loadChannel: (engine: string, id: string, refresh: boolean) => Promise<boolean>;
  readOfficialCache: (provider: OfficialLimitsProvider) => Promise<void>;
  lookupOfficial: (provider: OfficialLimitsProvider, refresh: boolean) => Promise<boolean>;
  /** Skips the request when a read younger than `maxAgeMs` exists. */
  loadCcpl: (maxAgeMs: number) => Promise<boolean>;
}

export const channelSlotKey = (engine: string, id: string) => `${engine}\n${id}`;

const EMPTY_OFFICIAL: OfficialSlot = {
  result: null,
  loading: false,
  declined: false,
  failure: null,
  checked: false,
};

const inflight = new Map<string, Promise<boolean>>();

/** One request per key at a time: a second caller shares the first one. */
function once(key: string, run: () => Promise<boolean>): Promise<boolean> {
  const running = inflight.get(key);
  if (running) return running;
  const promise = run().finally(() => inflight.delete(key));
  inflight.set(key, promise);
  return promise;
}

export const useQuotaStore = create<QuotaStore>((set, get) => {
  const patchChannel = (key: string, patch: Partial<ChannelSlot>) =>
    set((state) => ({
      channels: {
        ...state.channels,
        [key]: { ...(state.channels[key] ?? { result: null, loading: false, failure: null }), ...patch },
      },
    }));
  const patchOfficial = (provider: OfficialLimitsProvider, patch: Partial<OfficialSlot>) =>
    set((state) => ({
      official: { ...state.official, [provider]: { ...(state.official[provider] ?? EMPTY_OFFICIAL), ...patch } },
    }));
  const patchCcpl = (patch: Partial<CcplSlot>) => set((state) => ({ ccpl: { ...state.ccpl, ...patch } }));

  return {
    services: {},
    channels: {},
    official: {},
    ccpl: { loading: false, fetchedAt: null, failure: null },

    loadServices: async (engine) => {
      let map: Record<string, ChannelQuotaService> = {};
      try {
        map = (await ipc.channelQuotaServices(engine)) ?? {};
      } catch {
        // An unreadable config shows no quotas; the page reports the config
        // error itself.
      }
      set((state) => ({ services: { ...state.services, [engine]: map } }));
      return map;
    },

    loadChannel: (engine, id, refresh) => {
      const key = channelSlotKey(engine, id);
      return once(`channel\n${key}\n${refresh}`, async () => {
        patchChannel(key, { loading: true });
        try {
          const result = await ipc.channelQuotaGet(engine, id, refresh);
          patchChannel(key, { result, loading: false, failure: null });
          return result.status !== "error";
        } catch (error) {
          patchChannel(key, { loading: false, failure: errorText(error) });
          return false;
        }
      });
    },

    readOfficialCache: async (provider) => {
      if (isWeb) return;
      try {
        const response = await ipc.usageLimitsCached([provider]);
        const cached = response.providers.find((item) => item.id === provider) ?? null;
        // A live answer from this run (the composer, a refresh) is newer.
        const current = get().official[provider]?.result ?? null;
        patchOfficial(provider, { result: current ?? cached, checked: true });
      } catch {
        patchOfficial(provider, { checked: true });
      }
    },

    lookupOfficial: (provider, refresh) => {
      if (isWeb) return Promise.resolve(false);
      return once(`official\n${provider}`, async () => {
        patchOfficial(provider, { loading: true });
        try {
          const response = await withCredentialConsent(
            () => ipc.usageLimitsGet([provider], refresh),
            "host",
          );
          const result = response.providers.find((item) => item.id === provider) ?? null;
          patchOfficial(provider, {
            result: result ?? get().official[provider]?.result ?? null,
            loading: false,
            declined: false,
            failure: null,
            checked: true,
          });
          return result?.status === "ok";
        } catch (error) {
          const text = errorText(error);
          // Declined in the prompt (or earlier this run): a state, not a failure.
          const declined = text.startsWith(CONSENT_REQUIRED);
          patchOfficial(provider, {
            loading: false,
            declined,
            failure: declined ? null : text,
            checked: true,
          });
          return false;
        }
      });
    },

    loadCcpl: (maxAgeMs) => {
      if (isWeb) return Promise.resolve(false);
      return once("ccpl", async () => {
        const account = useAccountStore.getState();
        if (!account.status) await account.load();
        if (!useAccountStore.getState().status?.signedIn) return false;
        const { fetchedAt } = get().ccpl;
        if (useAccountStore.getState().quota && fetchedAt && Date.now() - fetchedAt < maxAgeMs) {
          return true;
        }
        patchCcpl({ loading: true });
        try {
          const me = await ipc.ccplMe("24h");
          useAccountStore.getState().setMe(me);
          patchCcpl({ loading: false, fetchedAt: Date.now(), failure: null });
          return true;
        } catch (error) {
          patchCcpl({ loading: false, failure: String(error) });
          return false;
        }
      });
    },
  };
});

/** Test hook. */
export function resetQuotaStoreForTests() {
  inflight.clear();
  useQuotaStore.setState({
    services: {},
    channels: {},
    official: {},
    ccpl: { loading: false, fetchedAt: null, failure: null },
  });
}

// The 账号 page reads the same `/v1/me` on open and on its own clicks: a
// quota it brings in is as fresh as one read here, so date it now and drop a
// stale failure (the rows and the reuse window both follow).
useAccountStore.subscribe((state, previous) => {
  if (state.quota && state.quota !== previous.quota) {
    useQuotaStore.setState((store) => ({
      ccpl: { ...store.ccpl, fetchedAt: Date.now(), failure: null },
    }));
  }
});
