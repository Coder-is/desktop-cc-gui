/**
 * What confirming a ccgui:// link does. Nothing here runs before the user
 * clicks 导入 in the dialog: a ccpl login goes through the same
 * `ccpl_token_login` (GET /v1/me first) and channel writes as 设置 → 账号,
 * a channel goes through `upsert_provider` like the channel dialog.
 */
import { ipc, type CcplProvider, type CliConfig } from "@/lib/ipc";
import { applyCcplChannels, type CcplEngine } from "@/features/settings/ccplChannels";
import { notifyCliConfigChanged, PSEUDO_DISABLED, providerEntries } from "@/features/settings/providers";
import { buildCodexConfigToml } from "@/features/settings/providerPresets";
import { useAccountStore } from "@/features/settings/account-store";
import type { CcplLoginLink, ChannelLink } from "./api";

/** Head 6 + tail 4 code points; anything shorter than that shows nothing. */
export function maskSecret(secret: string): string {
  const chars = Array.from(secret);
  if (chars.length <= 12) return "••••••";
  return `${chars.slice(0, 6).join("")}…${chars.slice(-4).join("")}`;
}

/** Host[:port] of an address, for the warnings; "" when it does not parse. */
export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

/** The stored channel a link becomes. Only what the link carries: no model
 *  mapping or template settings are added, so a relay serving the CLI's own
 *  model ids keeps the CLI's model list. Codex also gets the config.toml /
 *  auth.json pair the channel dialog writes (`wire_api = "responses"`), the
 *  other engines take the flat fields (provider_files::env_mapping). */
export function buildChannelRecord(link: ChannelLink): Record<string, unknown> {
  const record: Record<string, unknown> = {
    name: link.name,
    baseUrl: link.baseUrl,
    apiKey: link.apiKey,
  };
  if (link.remark) record.remark = link.remark;
  if (link.model) record.model = link.model;
  if (link.engine === "codex") {
    record.settingsConfig = {
      config: buildCodexConfigToml(link.name, link.baseUrl, link.model ?? "", "responses"),
      auth: { OPENAI_API_KEY: link.apiKey },
    };
  }
  return record;
}

export interface ChannelContext {
  /** An existing channel of the same name (case-insensitive), if any;
   *  `current` when new chats use it right now. */
  sameName: { id: string; name: string; baseUrl: string; current: boolean } | null;
  /** The engine is switched off in 设置 → CLI: importing must not switch it back on. */
  engineDisabled: boolean;
}

/** Local config facts the channel dialog needs; a read only, no network. */
export function channelContext(config: CliConfig | null, link: ChannelLink): ChannelContext {
  const section = config?.[link.engine];
  const wanted = link.name.trim().toLowerCase();
  const match = providerEntries(link.engine, section).find((entry) => entry.name.trim().toLowerCase() === wanted);
  return {
    sameName: match
      ? { id: match.id, name: match.name, baseUrl: match.baseUrl, current: section?.current === match.id }
      : null,
    engineDisabled: section?.current === PSEUDO_DISABLED,
  };
}

export interface ChannelImportResult {
  id: string;
  activated: boolean;
}

/** Write the channel under `id` (a fresh id, or the same-name channel being
 *  overwritten); with `activate`, make it the engine's current channel. */
export async function importChannel(
  link: ChannelLink,
  id: string,
  activate: boolean,
): Promise<ChannelImportResult> {
  try {
    await ipc.upsertProvider(link.engine, id, buildChannelRecord(link));
    if (activate) await ipc.setCurrentProvider(link.engine, id);
  } finally {
    notifyCliConfigChanged();
  }
  return { id, activated: activate };
}

export interface CcplImportResult {
  username: string;
  written: CcplEngine[];
  removed: CcplEngine[];
  geminiViaAgy: boolean;
  quotaPending: boolean;
  /** Signed in, but writing the channels failed: the reason. */
  applyError: string | null;
}

/** Sign in with the link's token exactly as 设置 → 账号 does, then write the
 *  ccpl channel of every engine the token's groups serve. Channels are not
 *  made current (the dialog has no switch for it); 设置 → 账号 → 渠道 can.
 *  Throws when the server refuses the token: nothing is saved then. */
export async function importCcplLogin(link: CcplLoginLink): Promise<CcplImportResult> {
  const session = await ipc.ccplTokenLogin({ baseUrl: link.baseUrl, token: link.token });
  const result: CcplImportResult = {
    username: session.username,
    written: [],
    removed: [],
    geminiViaAgy: false,
    quotaPending: session.quotaPending,
    applyError: null,
  };
  try {
    const me = await ipc.ccplMe("24h").catch(() => null);
    const providers: CcplProvider | "" | readonly CcplProvider[] = me?.providers?.length
      ? me.providers
      : session.provider;
    const applied = await applyCcplChannels(session.baseUrl, session.token, session.username, false, providers);
    result.written = applied.written;
    result.removed = applied.removed;
    result.geminiViaAgy = !!applied.geminiViaAgy;
  } catch (e) {
    result.applyError = e instanceof Error ? e.message : String(e);
  }
  // The sidebar avatar menu follows the new account without a network call.
  await useAccountStore
    .getState()
    .load()
    .catch(() => {});
  return result;
}
