/** Channel records written after signing in to a ccpl account: a `ccpl`
 *  channel for the engine the token's group serves (Claude, Codex, Grok or
 *  Antigravity), built from the account-only `ccpl` presets
 *  (providerPresets.ts; not offered in the manual channel picker) with the
 *  account's server and token. A fixed id keeps a re-login (or a rotated
 *  token) updating the same channel instead of piling up copies.
 *
 *  A ccpl token belongs to exactly one group and the group's type decides the
 *  client it accepts, so the same token written into the other engines would
 *  only be rejected there. When the type is unknown (old server, lookup
 *  failed) Claude, Codex and Grok are written as before. 反重力（Gemini）分组写进
 *  「反重力」引擎（agy）的渠道，见 ccplEnginesFor。 */

import { ipc, type CcplProvider } from "@/lib/ipc";
import { notifyCliConfigChanged, providerExtraModels } from "./providers";
import {
  CLAUDE_MODEL_ENV_KEYS,
  PRESETS,
  buildCodexConfigToml,
  claudeTemplateJson,
  type ProviderPreset,
} from "./providerPresets";

export const CCPL_CHANNEL_ID = "ccpl-account";
/** Every engine a ccpl channel can be written to (also what stale-channel
 *  cleanup and the account page's 渠道 card walk). */
export const CCPL_ENGINES = ["claude", "codex", "grok", "agy"] as const;
export type CcplEngine = (typeof CCPL_ENGINES)[number];
/** Written when the token's group type is unknown (old server, lookup
 *  failed): the engines older app versions wrote. Antigravity stays out — an
 *  agy channel on a server without a 反重力 group could only fail. */
const CCPL_UNKNOWN_GROUP_ENGINES: readonly CcplEngine[] = ["claude", "codex", "grok"];

/** Engines a token with these group types works with: a token can have a
 *  Claude group plus a Codex group. No known type writes the old three. */
export function ccplEnginesForAll(providers: readonly (CcplProvider | "")[]): readonly CcplEngine[] {
  const known = providers.filter((p): p is CcplProvider => !!p);
  if (known.length === 0) return CCPL_UNKNOWN_GROUP_ENGINES;
  return CCPL_ENGINES.filter((engine) => known.some((p) => ccplEnginesFor(p).includes(engine)));
}

/** Engines a token of this group type works with.
 *  反重力（Gemini）分组走「反重力」引擎：ccpl 在 Gemini 原生接口（/v1beta）上服务它，agy 带渠道的
 *  令牌和地址、加只本次生效的 modelProvider=gemini 启动，不用本机 Google 登录（src-tauri 的
 *  engine/agy.rs）。不再经 Codex 的 OpenAI 接口用 Gemini：ccpl 的反重力分组只放官方反重力 CLI。 */
export function ccplEnginesFor(provider: CcplProvider | ""): readonly CcplEngine[] {
  switch (provider) {
    case "anthropic":
      return ["claude"];
    case "codex":
      return ["codex"];
    case "grok":
      return ["grok"];
    case "antigravity":
      return ["agy"];
    default:
      return CCPL_UNKNOWN_GROUP_ENGINES;
  }
}

/** ccpl 反重力分组能用的模型：号池里的号（Ultra）开 agy 会话时实际提供的那几个（36 线上
 *  2026-12-16 核对，agy 报的可用列表为 gemini-4-neon / carbon / hydrogen、claude-opus-5-5 /
 *  claude-sonnet-5-5，外加 orchestrator）。gemini-4-argon 12-01 起号上已不提供（Google 并入
 *  Carbon），反重力上也没有 GPT——ccpl 的 GPT 型号在 Codex 号池，走 Codex 引擎。
 *  第一个是反重力渠道的模型，其余写进渠道的 extraModels，反重力引擎的模型列表里都能选到。
 *  Claude 不在 agy 的 Gemini API 目录里，发送时 src-tauri 的 engine/agy.rs 把它写成 agy 的
 *  自定义模型地址（gemini-api://models/<id>），请求照样发到这个渠道。 */
export const CCPL_AGY_MODELS = [
  "gemini-4-neon",
  "gemini-4-carbon",
  "gemini-4-hydrogen",
  "claude-opus-5-5",
  "claude-sonnet-5-5",
] as const;

/** 旧版写进反重力 ccpl 渠道的模型（只有 Gemini）。 */
const LEGACY_CCPL_AGY_MODELS: readonly string[] = ["gemini-4-neon", "gemini-4-carbon", "gemini-4-argon", "gemini-4-hydrogen"];

const isGeminiModel = (model: string) => model.trim().toLowerCase().startsWith("gemini");

function ccplPreset(engine: CcplEngine): ProviderPreset | undefined {
  return PRESETS[engine]?.find((preset) => preset.name === "ccpl");
}

/** Server root without a trailing slash or /v1. */
function rootOf(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  return trimmed.replace(/\/v1$/, "");
}

export function buildCcplChannels(
  baseUrl: string,
  token: string,
  username: string,
): Record<CcplEngine, Record<string, unknown>> {
  const root = rootOf(baseUrl);
  const v1 = `${root}/v1`;
  const remark = username ? `ccpl · ${username}` : "ccpl";
  const claudeEnv = ccplPreset("claude")?.env ?? {};
  // Empty by design (see the ccpl Codex preset): no pinned model, the Codex
  // CLI's own model list and default apply.
  const codexModel = ccplPreset("codex")?.model ?? "";
  const grokModel = ccplPreset("grok")?.model || "grok-build";
  const [agyModel, ...agyExtra] = CCPL_AGY_MODELS;
  return {
    claude: {
      name: "ccpl",
      remark,
      baseUrl: root,
      apiKey: token,
      settingsConfig: JSON.parse(
        claudeTemplateJson(root, token, claudeEnv, { nativeModels: ccplPreset("claude")?.nativeModels }),
      ) as unknown,
    },
    codex: {
      name: "ccpl",
      remark,
      baseUrl: v1,
      apiKey: token,
      ...(codexModel ? { model: codexModel } : {}),
      settingsConfig: {
        config: buildCodexConfigToml("ccpl", v1, codexModel, "responses"),
        auth: { OPENAI_API_KEY: token },
      },
    },
    grok: {
      name: "ccpl",
      remark,
      baseUrl: v1,
      apiKey: token,
      model: grokModel,
    },
    // 服务器根地址（agy 自己拼 /v1beta）+ 令牌：发送时映射成 GOOGLE_GEMINI_BASE_URL / GEMINI_API_KEY
    // （provider_files::env_mapping）。其余模型放 extraModels，模型列表里跟在 model 后面。
    agy: {
      name: "ccpl",
      remark,
      baseUrl: root,
      apiKey: token,
      model: agyModel,
      extraModels: agyExtra,
    },
  };
}

export interface CcplApplyResult {
  written: CcplEngine[];
  /** Other engines' ccpl channels removed because they carried this very
   *  token, which their group would reject. */
  removed: CcplEngine[];
  /** 令牌能用反重力分组、反重力引擎的 ccpl 渠道已写入（登录提示据此告诉用户 Gemini 去反重力里选）。 */
  geminiViaAgy?: boolean;
}

/** Write the channel(s) for the token's group; with `activate`, also make
 *  them current. When the group type is known, ccpl channels left on the other
 *  engines by an earlier sign-in are removed if they still carry this token
 *  (they cannot work); channels the user re-pointed at another token stay.
 *  Throws on the first failed write. */
export async function applyCcplChannels(
  baseUrl: string,
  token: string,
  username: string,
  activate: boolean,
  provider: CcplProvider | "" | readonly CcplProvider[] = "",
): Promise<CcplApplyResult> {
  const providers: readonly (CcplProvider | "")[] = typeof provider === "string" ? [provider] : provider;
  const channels = buildCcplChannels(baseUrl, token, username);
  const targets = ccplEnginesForAll(providers);
  const result: CcplApplyResult = { written: [], removed: [] };
  try {
    for (const engine of targets) {
      await ipc.upsertProvider(engine, CCPL_CHANNEL_ID, channels[engine]);
      if (activate) await ipc.setCurrentProvider(engine, CCPL_CHANNEL_ID);
      result.written.push(engine);
    }
    if (result.written.includes("agy")) result.geminiViaAgy = true;
    if (providers.some(Boolean)) {
      const stale = CCPL_ENGINES.filter((engine) => !targets.includes(engine));
      if (stale.length > 0) {
        const config = await ipc.getCliConfig();
        for (const engine of stale) {
          const existing = config[engine]?.providers?.[CCPL_CHANNEL_ID] as { apiKey?: unknown } | undefined;
          if (existing && existing.apiKey === token) {
            await ipc.deleteProvider(engine, CCPL_CHANNEL_ID);
            result.removed.push(engine);
          }
        }
      }
    }
  } finally {
    notifyCliConfigChanged();
  }
  return result;
}

/** Model ids earlier app versions wrote into the ccpl Claude channel: the
 *  generic template's tier defaults, the old 4.5 ccpl preset and the short-lived
 *  5.5 one. A value outside this set was typed by the user and is kept. */
const LEGACY_CCPL_MODEL_IDS = new Set([
  "claude-opus-5",
  "claude-sonnet-4-6",
  "claude-haiku-4-5-20251001",
  "claude-opus-4-5",
  "claude-sonnet-4-5",
  "claude-haiku-4-5",
  "claude-opus-5-5",
  "claude-sonnet-5-5",
  "claude-haiku-5-5",
]);

/** The ccpl Claude channel's settings without the model mapping earlier
 *  versions wrote (see the preset's nativeModels): legacy tier/model env values
 *  and the template's top-level `model: "opus"`. Values the user changed stay.
 *  Returns null when there is nothing to strip. */
export function withoutLegacyCcplModels(settings: unknown): Record<string, unknown> | null {
  if (!settings || typeof settings !== "object") return null;
  const next = { ...(settings as Record<string, unknown>) };
  let changed = false;
  if (next.model === "opus") {
    delete next.model;
    changed = true;
  }
  if (next.env && typeof next.env === "object") {
    const env = { ...(next.env as Record<string, unknown>) };
    for (const key of CLAUDE_MODEL_ENV_KEYS) {
      const value = env[key];
      if (typeof value === "string" && LEGACY_CCPL_MODEL_IDS.has(value)) {
        delete env[key];
        changed = true;
      }
    }
    next.env = env;
  }
  return changed ? next : null;
}

let migrated = false;

/** The Codex model earlier app versions pinned on the ccpl Codex channel. OpenAI
 *  no longer serves it to ChatGPT accounts (400 model_not_found through the
 *  pool), yet it led the Codex model list. Any other value was set by the user
 *  and is kept. */
const LEGACY_CCPL_CODEX_MODEL = "gpt-5.1-codex";

/** The ccpl Codex channel without that legacy pin: no `model` field and no
 *  `model = "gpt-5.1-codex"` line in its config.toml (everything else stays).
 *  Returns null when there is nothing to strip. */
export function withoutLegacyCcplCodexModel(
  channel: Record<string, unknown> | undefined,
): Record<string, unknown> | null {
  if (!channel) return null;
  const next: Record<string, unknown> = { ...channel };
  let changed = false;
  if (next.model === LEGACY_CCPL_CODEX_MODEL) {
    delete next.model;
    changed = true;
  }
  const settings = next.settingsConfig;
  if (settings && typeof settings === "object") {
    const config = (settings as Record<string, unknown>).config;
    if (typeof config === "string") {
      const stripped = config.replace(/^[ \t]*model[ \t]*=[ \t]*"gpt-5\.1-codex"[ \t]*(?:\r?\n|$)/m, "");
      if (stripped !== config) {
        next.settingsConfig = { ...(settings as Record<string, unknown>), config: stripped };
        changed = true;
      }
    }
  }
  return changed ? next : null;
}

/** The ccpl Antigravity channel with today's model list (adds the Claude models,
 *  drops gemini-4-argon, which the pool no longer serves) when it still lists
 *  exactly what earlier versions wrote — the four Gemini 4 models, in any
 *  order. The channel's own `model` (its default) stays unless it is the
 *  dropped argon; the rest of CCPL_AGY_MODELS becomes `extraModels`. A list
 *  the user edited is left alone. Returns null when there is nothing to
 *  change. */
export function withCurrentCcplAgyModels(
  channel: Record<string, unknown> | undefined,
): Record<string, unknown> | null {
  if (!channel) return null;
  const model = typeof channel.model === "string" ? channel.model.trim() : "";
  const listed = [...new Set([model, ...providerExtraModels(channel)].filter(Boolean))];
  const legacy = listed.length === LEGACY_CCPL_AGY_MODELS.length && listed.every((m) => LEGACY_CCPL_AGY_MODELS.includes(m));
  if (!legacy) return null;
  // 默认模型照旧；默认的若是 argon（号池已不提供）换成列表第一个。
  const current: readonly string[] = CCPL_AGY_MODELS;
  const keep = current.includes(model) ? model : CCPL_AGY_MODELS[0];
  return { ...channel, model: keep, extraModels: current.filter((m) => m !== keep) };
}

/** Once per app session: rewrite existing ccpl channels that still carry what
 *  earlier versions wrote — the Claude channel's legacy model mapping, the
 *  Codex channel's retired gpt-5.1-codex pin and the Antigravity channel's
 *  Gemini-only list — so a re-login is not needed to get the current models.
 *  Token, endpoint and anything user-edited stay as they are. */
export async function migrateCcplChannels(): Promise<boolean> {
  if (migrated) return false;
  migrated = true;
  try {
    const config = await ipc.getCliConfig();
    let changed = false;
    const claude = config.claude?.providers?.[CCPL_CHANNEL_ID] as
      | (Record<string, unknown> & { settingsConfig?: unknown })
      | undefined;
    const claudeSettings = withoutLegacyCcplModels(claude?.settingsConfig);
    if (claude && claudeSettings) {
      await ipc.upsertProvider("claude", CCPL_CHANNEL_ID, { ...claude, settingsConfig: claudeSettings });
      changed = true;
    }
    const codex = withoutLegacyCcplCodexModel(
      config.codex?.providers?.[CCPL_CHANNEL_ID] as Record<string, unknown> | undefined,
    );
    if (codex) {
      await ipc.upsertProvider("codex", CCPL_CHANNEL_ID, codex);
      changed = true;
    }
    const agy = withCurrentCcplAgyModels(config.agy?.providers?.[CCPL_CHANNEL_ID] as Record<string, unknown> | undefined);
    if (agy) {
      await ipc.upsertProvider("agy", CCPL_CHANNEL_ID, agy);
      changed = true;
    }
    if (changed) notifyCliConfigChanged();
    return changed;
  } catch {
    // Best effort: a failed read or write leaves the channel as it was.
    migrated = false;
    return false;
  }
}

/** Test hook: allow another migration run. */
export function resetCcplMigrationForTests() {
  migrated = false;
  synced = false;
}

let synced = false;

type CliConfigView = Record<string, { providers?: Record<string, unknown>; current?: unknown } | undefined>;

/** The token stored in any existing ccpl channel (the account status only has a hint). */
function storedCcplToken(config: CliConfigView): string {
  for (const engine of CCPL_ENGINES) {
    const channel = config[engine]?.providers?.[CCPL_CHANNEL_ID] as { apiKey?: unknown } | undefined;
    if (typeof channel?.apiKey === "string" && channel.apiKey) return channel.apiKey;
  }
  return "";
}

/** 旧版把反重力（Gemini）分组写在 Codex 的 ccpl 渠道里（model 或 extraModels 是 gemini-*）。 */
function codexCarriesGemini(config: CliConfigView): boolean {
  const codex = config.codex?.providers?.[CCPL_CHANNEL_ID] as { model?: unknown } | undefined;
  if (!codex) return false;
  const model = typeof codex.model === "string" ? codex.model : "";
  return [model, ...providerExtraModels(codex)].some(isGeminiModel);
}

/** Once per app session, for an account that is already signed in: ask the
 *  server which group types the token has now and bring the channels in line
 *  when they differ — a channel missing for an engine the token can use (the
 *  admin added a group later, or the account was signed in on a version that
 *  did not write that engine), or a Codex channel still carrying the Gemini
 *  models earlier versions put there for the 反重力 group. Re-applying moves
 *  Gemini to the Antigravity channel: the Codex channel loses those models, or
 *  is removed when the token has no Codex group. Without this, such users had
 *  to sign out and in again. An engine with no current channel gets the new
 *  one as current; an engine already pointing elsewhere is left alone. */
export async function syncCcplChannels(status: { baseUrl: string; username: string; provider: CcplProvider | "" }): Promise<boolean> {
  if (synced) return false;
  synced = true;
  try {
    const me = await ipc.ccplMe("24h").catch(() => null);
    const providers: readonly CcplProvider[] = me?.providers?.length ? me.providers : status.provider ? [status.provider] : [];
    if (providers.length === 0 || !status.baseUrl) return false;
    const config = (await ipc.getCliConfig()) as unknown as CliConfigView;
    const token = storedCcplToken(config);
    if (!token) return false;
    const targets = ccplEnginesForAll(providers);
    const missing = targets.filter((engine) => !config[engine]?.providers?.[CCPL_CHANNEL_ID]);
    if (missing.length === 0 && !codexCarriesGemini(config)) return false;
    await applyCcplChannels(status.baseUrl, token, status.username, false, providers);
    for (const engine of missing) {
      if (!config[engine]?.current) await ipc.setCurrentProvider(engine, CCPL_CHANNEL_ID);
    }
    return true;
  } catch {
    synced = false;
    return false;
  }
}
