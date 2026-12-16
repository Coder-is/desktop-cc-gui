import { describe, expect, it, vi, beforeEach } from "vitest";

const upsertProvider = vi.fn(async (..._args: unknown[]) => {});
const setCurrentProvider = vi.fn(async (..._args: unknown[]) => {});
const deleteProvider = vi.fn(async (..._args: unknown[]) => {});
const getCliConfig = vi.fn(async () => ({}) as Record<string, unknown>);
const ccplMe = vi.fn(async (..._args: unknown[]) => ({}) as Record<string, unknown>);
vi.mock("@/lib/ipc", () => ({
  ipc: {
    upsertProvider: (...args: unknown[]) => upsertProvider(...args),
    setCurrentProvider: (...args: unknown[]) => setCurrentProvider(...args),
    deleteProvider: (...args: unknown[]) => deleteProvider(...args),
    getCliConfig: () => getCliConfig(),
    ccplMe: (...args: unknown[]) => ccplMe(...args),
  },
}));

import {
  applyCcplChannels,
  buildCcplChannels,
  ccplEnginesFor,
  CCPL_CHANNEL_ID,
  migrateCcplChannels,
  resetCcplMigrationForTests,
  syncCcplChannels,
  withCurrentCcplAgyModels,
  withoutLegacyCcplCodexModel,
  withoutLegacyCcplModels,
} from "./ccplChannels";
import { parseCcplError, usd } from "./CcplAccountSection";

/** 反重力号池的号实际提供的（36 线上 agy 会话报的可用列表）：没有 argon，也没有 GPT。 */
const AGY_EXTRA = ["gemini-4-carbon", "gemini-4-hydrogen", "claude-opus-5-5", "claude-sonnet-5-5"];
/** 旧版写进反重力渠道（更早写进 Codex 渠道）的 Gemini 列表。 */
const LEGACY_GEMINI = ["gemini-4-neon", "gemini-4-carbon", "gemini-4-argon", "gemini-4-hydrogen"];

describe("buildCcplChannels", () => {
  const token = "sk-ccpl-abc123";
  const channels = buildCcplChannels("https://cc.example.com:9443/v1/", token, "alice");

  it("points Claude at the server root with the token in the settings env", () => {
    const claude = channels.claude as { baseUrl: string; apiKey: string; settingsConfig: { env: Record<string, string> } };
    expect(claude.baseUrl).toBe("https://cc.example.com:9443");
    expect(claude.apiKey).toBe(token);
    expect(claude.settingsConfig.env.ANTHROPIC_BASE_URL).toBe("https://cc.example.com:9443");
    expect(claude.settingsConfig.env.ANTHROPIC_AUTH_TOKEN).toBe(token);
    // 不映射模型：Claude Code 用自己的别名，列表显示什么就发什么。
    expect(claude.settingsConfig.env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBeUndefined();
    expect(claude.settingsConfig.env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBeUndefined();
    expect((claude.settingsConfig as Record<string, unknown>).model).toBeUndefined();
  });

  it("gives Codex /v1 with the Responses wire API and the token in auth.json, and no Gemini models", () => {
    const codex = channels.codex as { baseUrl: string; extraModels?: unknown; settingsConfig: { config: string; auth: Record<string, string> } };
    expect(codex.baseUrl).toBe("https://cc.example.com:9443/v1");
    expect(codex.settingsConfig.config).toContain('base_url = "https://cc.example.com:9443/v1"');
    expect(codex.settingsConfig.config).toContain('wire_api = "responses"');
    expect(codex.settingsConfig.auth.OPENAI_API_KEY).toBe(token);
    // Gemini 不再经 Codex 的 OpenAI 接口用：ccpl 的反重力分组只放官方反重力 CLI。
    expect(codex.extraModels).toBeUndefined();
  });

  it("gives Grok /v1 with the token", () => {
    expect(channels.grok).toMatchObject({ baseUrl: "https://cc.example.com:9443/v1", apiKey: token, name: "ccpl" });
  });

  it("gives Antigravity the server root, the token and the pool's Gemini and Claude models", () => {
    // 根地址：agy 自己拼 /v1beta；baseUrl / apiKey 发送时映射成 GOOGLE_GEMINI_BASE_URL / GEMINI_API_KEY。
    expect(channels.agy).toEqual({
      name: "ccpl",
      remark: "ccpl · alice",
      baseUrl: "https://cc.example.com:9443",
      apiKey: token,
      model: "gemini-4-neon",
      extraModels: AGY_EXTRA,
    });
  });
});

describe("applyCcplChannels", () => {
  beforeEach(() => {
    upsertProvider.mockClear();
    setCurrentProvider.mockClear();
    deleteProvider.mockClear();
    getCliConfig.mockReset().mockResolvedValue({});
  });

  it("maps each group type to the one engine it serves", () => {
    expect(ccplEnginesFor("anthropic")).toEqual(["claude"]);
    expect(ccplEnginesFor("codex")).toEqual(["codex"]);
    expect(ccplEnginesFor("grok")).toEqual(["grok"]);
    expect(ccplEnginesFor("antigravity")).toEqual(["agy"]);
    // 认不出分组类型（旧服务器）：照旧写 Claude / Codex / Grok，不写反重力。
    expect(ccplEnginesFor("")).toEqual(["claude", "codex", "grok"]);
  });

  it("writes every engine of a token that has a Claude and a Codex group", async () => {
    getCliConfig.mockResolvedValue({ grok: { providers: { [CCPL_CHANNEL_ID]: { apiKey: "sk-ccpl-both" } } } });
    const result = await applyCcplChannels("https://cc.example.com", "sk-ccpl-both", "bob", true, ["anthropic", "codex"]);
    expect(result).toEqual({ written: ["claude", "codex"], removed: ["grok"] });
    expect(upsertProvider.mock.calls.map((c) => c[0])).toEqual(["claude", "codex"]);
  });

  it("writes only the engine of a known group", async () => {
    const result = await applyCcplChannels("https://cc.example.com", "sk-ccpl-x", "bob", true, "codex");
    expect(upsertProvider.mock.calls.map((c) => [c[0], c[1]])).toEqual([["codex", CCPL_CHANNEL_ID]]);
    expect(setCurrentProvider.mock.calls).toEqual([["codex", CCPL_CHANNEL_ID]]);
    expect(result).toEqual({ written: ["codex"], removed: [] });
  });

  it("removes other engines' ccpl channels only when they carry the same token", async () => {
    getCliConfig.mockResolvedValue({
      claude: { providers: { [CCPL_CHANNEL_ID]: { apiKey: "sk-ccpl-x" } }, current: CCPL_CHANNEL_ID },
      grok: { providers: { [CCPL_CHANNEL_ID]: { apiKey: "sk-ccpl-other" } }, current: null },
    });
    const result = await applyCcplChannels("https://cc.example.com", "sk-ccpl-x", "bob", false, "codex");
    expect(deleteProvider.mock.calls).toEqual([["claude", CCPL_CHANNEL_ID]]);
    expect(result).toEqual({ written: ["codex"], removed: ["claude"] });
  });

  it("writes a Gemini-only token into Antigravity and drops its old Codex channel", async () => {
    // 旧版把只有反重力分组的令牌写在 Codex 渠道（默认模型 gemini-4-neon）：同一个令牌的旧渠道删掉。
    getCliConfig.mockResolvedValue({
      claude: { providers: { [CCPL_CHANNEL_ID]: { apiKey: "sk-ccpl-g" } }, current: null },
      codex: { providers: { [CCPL_CHANNEL_ID]: { apiKey: "sk-ccpl-g", model: "gemini-4-neon" } }, current: CCPL_CHANNEL_ID },
    });
    const result = await applyCcplChannels("https://cc.example.com", "sk-ccpl-g", "bob", true, "antigravity");
    expect(result).toEqual({ written: ["agy"], removed: ["claude", "codex"], geminiViaAgy: true });
    expect(setCurrentProvider.mock.calls).toEqual([["agy", CCPL_CHANNEL_ID]]);
    const [engine, , json] = upsertProvider.mock.calls[0] as [string, string, { model: string; extraModels: string[]; baseUrl: string; apiKey: string }];
    expect(engine).toBe("agy");
    expect(json).toMatchObject({ baseUrl: "https://cc.example.com", apiKey: "sk-ccpl-g", model: "gemini-4-neon" });
    expect(json.extraModels).toEqual(AGY_EXTRA);
  });

  it("keeps GPT in Codex and puts Gemini in Antigravity when the token has both groups", async () => {
    const result = await applyCcplChannels("https://cc.example.com", "sk-ccpl-cg", "bob", true, ["codex", "antigravity"]);
    expect(result).toEqual({ written: ["codex", "agy"], removed: [], geminiViaAgy: true });
    const codex = upsertProvider.mock.calls.find((c) => c[0] === "codex")![2] as {
      model?: unknown;
      extraModels?: unknown;
      settingsConfig: { config: string };
    };
    // No pinned model: the Codex CLI's own list and default apply, so a new GPT
    // model needs no app change (the old gpt-5.1-codex pin is no longer served).
    expect(codex.model).toBeUndefined();
    expect(codex.settingsConfig.config).not.toMatch(/^model\s*=/m);
    expect(codex.settingsConfig.config).toContain('wire_api = "responses"');
    expect(codex.extraModels).toBeUndefined();
    const agy = upsertProvider.mock.calls.find((c) => c[0] === "agy")![2] as { model: string };
    expect(agy.model).toBe("gemini-4-neon");
  });

  it("writes no Antigravity channel for a token without a 反重力 group", async () => {
    getCliConfig.mockResolvedValue({ agy: { providers: { [CCPL_CHANNEL_ID]: { apiKey: "sk-ccpl-c" } }, current: CCPL_CHANNEL_ID } });
    const result = await applyCcplChannels("https://cc.example.com", "sk-ccpl-c", "bob", true, ["anthropic", "codex"]);
    expect(upsertProvider.mock.calls.map((c) => c[0])).toEqual(["claude", "codex"]);
    // 分组被管理员撤掉后，带同一令牌、已经用不了的反重力渠道一并删掉。
    expect(result).toEqual({ written: ["claude", "codex"], removed: ["agy"] });
  });

  it("upserts one fixed-id channel per engine and activates when the group is unknown", async () => {
    await applyCcplChannels("https://cc.example.com", "sk-ccpl-x", "bob", true);
    expect(getCliConfig).not.toHaveBeenCalled();
    expect(deleteProvider).not.toHaveBeenCalled();
    expect(upsertProvider.mock.calls.map((c) => [c[0], c[1]])).toEqual([
      ["claude", CCPL_CHANNEL_ID],
      ["codex", CCPL_CHANNEL_ID],
      ["grok", CCPL_CHANNEL_ID],
    ]);
    expect(setCurrentProvider).toHaveBeenCalledTimes(3);
  });

  it("leaves the current channel alone without activate", async () => {
    await applyCcplChannels("https://cc.example.com", "sk-ccpl-x", "bob", false);
    expect(upsertProvider).toHaveBeenCalledTimes(3);
    expect(setCurrentProvider).not.toHaveBeenCalled();
  });
});

describe("parseCcplError", () => {
  it("reads the structured backend error", () => {
    const err = parseCcplError(JSON.stringify({ status: 401, message: "请输入验证码", captchaRequired: true }));
    expect(err).toMatchObject({ status: 401, message: "请输入验证码", captchaRequired: true });
  });

  it("keeps plain strings as the message", () => {
    expect(parseCcplError("boom").message).toBe("boom");
  });

  it("formats nano dollars", () => {
    expect(usd(1_234_000_000)).toBe("$1.23");
  });
});

describe("legacy ccpl model mapping", () => {
  const legacy = {
    model: "opus",
    alwaysThinkingEnabled: true,
    env: {
      ANTHROPIC_AUTH_TOKEN: "sk-ccpl-x",
      ANTHROPIC_BASE_URL: "https://cc.example.com",
      ANTHROPIC_BETAS: "context-1m-2025-08-07",
      ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus-4-5",
      ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-4-5",
      ANTHROPIC_DEFAULT_HAIKU_MODEL: "claude-haiku-4-5",
      ANTHROPIC_SMALL_FAST_MODEL: "claude-haiku-4-5",
    },
  };

  it("strips the mapping earlier versions wrote, keeping token, endpoint and 1M beta", () => {
    const next = withoutLegacyCcplModels(legacy)!;
    expect(next.model).toBeUndefined();
    expect(next.env).toEqual({
      ANTHROPIC_AUTH_TOKEN: "sk-ccpl-x",
      ANTHROPIC_BASE_URL: "https://cc.example.com",
      ANTHROPIC_BETAS: "context-1m-2025-08-07",
    });
    expect(next.alwaysThinkingEnabled).toBe(true);
  });

  it("keeps a mapping the user typed and reports nothing to do on a clean channel", () => {
    const custom = { env: { ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus-5-5[1m]" } };
    expect(withoutLegacyCcplModels(custom)).toBeNull();
    expect(withoutLegacyCcplModels({ env: { ANTHROPIC_AUTH_TOKEN: "t" } })).toBeNull();
    expect(withoutLegacyCcplModels(null)).toBeNull();
  });

  it("rewrites an existing ccpl Claude channel once, without re-login", async () => {
    resetCcplMigrationForTests();
    upsertProvider.mockClear();
    getCliConfig.mockResolvedValueOnce({
      claude: { current: CCPL_CHANNEL_ID, providers: { [CCPL_CHANNEL_ID]: { name: "ccpl", apiKey: "sk-ccpl-x", settingsConfig: legacy } } },
    });
    expect(await migrateCcplChannels()).toBe(true);
    const [engine, id, json] = upsertProvider.mock.calls[0] as [string, string, { apiKey: string; settingsConfig: { env: Record<string, string> } }];
    expect([engine, id, json.apiKey]).toEqual(["claude", CCPL_CHANNEL_ID, "sk-ccpl-x"]);
    expect(json.settingsConfig.env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBeUndefined();
    // Second run in the same session does nothing.
    expect(await migrateCcplChannels()).toBe(false);
    expect(upsertProvider).toHaveBeenCalledTimes(1);
  });

  it("drops the retired gpt-5.1-codex pin from an existing ccpl Codex channel, keeping the rest", async () => {
    resetCcplMigrationForTests();
    upsertProvider.mockClear();
    const config = `model = "gpt-5.1-codex"\nmodel_reasoning_effort = "xhigh"\nmodel_provider = "custom"\n\n[model_providers.custom]\nbase_url = "https://cc.example.com/v1"\nname = "ccpl"\nrequires_openai_auth = true\nwire_api = "responses"`;
    getCliConfig.mockResolvedValueOnce({
      codex: {
        current: CCPL_CHANNEL_ID,
        providers: {
          [CCPL_CHANNEL_ID]: { name: "ccpl", apiKey: "sk-ccpl-x", model: "gpt-5.1-codex", settingsConfig: { config, auth: { OPENAI_API_KEY: "sk-ccpl-x" } } },
        },
      },
    });
    expect(await migrateCcplChannels()).toBe(true);
    const [engine, id, json] = upsertProvider.mock.calls[0] as [
      string,
      string,
      { apiKey: string; model?: unknown; settingsConfig: { config: string; auth: unknown } },
    ];
    expect([engine, id, json.apiKey]).toEqual(["codex", CCPL_CHANNEL_ID, "sk-ccpl-x"]);
    expect(json.model).toBeUndefined();
    expect(json.settingsConfig.config).not.toMatch(/^model\s*=/m);
    // What the user set stays.
    expect(json.settingsConfig.config).toContain('model_reasoning_effort = "xhigh"');
    expect(json.settingsConfig.config).toContain('base_url = "https://cc.example.com/v1"');
    expect(json.settingsConfig.auth).toEqual({ OPENAI_API_KEY: "sk-ccpl-x" });
  });

  it("keeps a Codex model the user picked for the channel", () => {
    const mine = { model: "gpt-6.2-sol", settingsConfig: { config: 'model = "gpt-6.2-sol"\nwire_api = "responses"' } };
    expect(withoutLegacyCcplCodexModel(mine)).toBeNull();
    expect(withoutLegacyCcplCodexModel(undefined)).toBeNull();
  });

  it("brings the Gemini-only Antigravity list earlier versions wrote up to the pool's models", () => {
    const old = { name: "ccpl", apiKey: "sk-ccpl-x", baseUrl: "https://cc.example.com", model: "gemini-4-neon", extraModels: LEGACY_GEMINI.slice(1) };
    expect(withCurrentCcplAgyModels(old)).toEqual({ ...old, model: "gemini-4-neon", extraModels: AGY_EXTRA });
    // 默认模型照旧（顺序不同也算旧版写的）；默认是号池已不提供的 argon 时换成第一个。
    const carbon = { model: "gemini-4-carbon", extraModels: ["gemini-4-hydrogen", "gemini-4-neon", "gemini-4-argon"] };
    expect(withCurrentCcplAgyModels(carbon)).toEqual({
      model: "gemini-4-carbon",
      extraModels: ["gemini-4-neon", "gemini-4-hydrogen", "claude-opus-5-5", "claude-sonnet-5-5"],
    });
    const argon = { model: "gemini-4-argon", extraModels: ["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen"] };
    expect(withCurrentCcplAgyModels(argon)).toMatchObject({ model: "gemini-4-neon", extraModels: AGY_EXTRA });
  });

  it("leaves an Antigravity list the user edited, or one already current, alone", () => {
    expect(withCurrentCcplAgyModels({ model: "gemini-4-neon", extraModels: ["gemini-4-carbon"] })).toBeNull();
    expect(withCurrentCcplAgyModels({ model: "gemini-4-neon", extraModels: [...LEGACY_GEMINI.slice(1), "gemini-3.8-flash"] })).toBeNull();
    expect(withCurrentCcplAgyModels({ model: "gemini-4-neon", extraModels: AGY_EXTRA })).toBeNull();
    expect(withCurrentCcplAgyModels(undefined)).toBeNull();
  });

  it("updates an existing ccpl Antigravity channel once, without re-login", async () => {
    resetCcplMigrationForTests();
    upsertProvider.mockClear();
    getCliConfig.mockResolvedValueOnce({
      agy: {
        current: CCPL_CHANNEL_ID,
        providers: { [CCPL_CHANNEL_ID]: { name: "ccpl", apiKey: "sk-ccpl-x", model: "gemini-4-neon", extraModels: LEGACY_GEMINI.slice(1) } },
      },
    });
    expect(await migrateCcplChannels()).toBe(true);
    expect(upsertProvider.mock.calls).toEqual([
      ["agy", CCPL_CHANNEL_ID, { name: "ccpl", apiKey: "sk-ccpl-x", model: "gemini-4-neon", extraModels: AGY_EXTRA }],
    ]);
    expect(await migrateCcplChannels()).toBe(false);
    expect(upsertProvider).toHaveBeenCalledTimes(1);
  });
});

describe("syncCcplChannels", () => {
  const status = { baseUrl: "https://cc.example.com", username: "bob", provider: "anthropic" as const };
  beforeEach(() => {
    resetCcplMigrationForTests();
    upsertProvider.mockClear();
    setCurrentProvider.mockClear();
    deleteProvider.mockClear();
    getCliConfig.mockReset();
    ccplMe.mockReset();
  });

  it("moves Gemini from an old Codex channel to a new Antigravity channel", async () => {
    ccplMe.mockResolvedValue({ providers: ["anthropic", "codex", "antigravity"] });
    getCliConfig.mockResolvedValue({
      claude: { current: CCPL_CHANNEL_ID, providers: { [CCPL_CHANNEL_ID]: { apiKey: "sk-ccpl-old" } } },
      codex: {
        current: CCPL_CHANNEL_ID,
        providers: { [CCPL_CHANNEL_ID]: { apiKey: "sk-ccpl-old", model: "gpt-5.1-codex", extraModels: LEGACY_GEMINI } },
      },
    });
    expect(await syncCcplChannels(status)).toBe(true);
    const codex = upsertProvider.mock.calls.find((c) => c[0] === "codex")![2] as { apiKey: string; extraModels?: unknown };
    expect(codex.apiKey).toBe("sk-ccpl-old");
    expect(codex.extraModels).toBeUndefined();
    const agy = upsertProvider.mock.calls.find((c) => c[0] === "agy")![2] as { apiKey: string; model: string };
    expect(agy).toMatchObject({ apiKey: "sk-ccpl-old", model: "gemini-4-neon" });
    // 反重力原来没有渠道（官方登录）→ 新渠道设为当前，不再弹 Google 登录；已有的 Claude / Codex 当前渠道不动。
    expect(setCurrentProvider.mock.calls).toEqual([["agy", CCPL_CHANNEL_ID]]);
    expect(deleteProvider).not.toHaveBeenCalled();
    // 同一次启动只跑一次
    expect(await syncCcplChannels(status)).toBe(false);
  });

  it("strips Gemini from the Codex channel even when the Antigravity channel already exists", async () => {
    ccplMe.mockResolvedValue({ providers: ["codex", "antigravity"] });
    getCliConfig.mockResolvedValue({
      codex: { providers: { [CCPL_CHANNEL_ID]: { apiKey: "sk-ccpl-x", extraModels: ["gemini-4-carbon"] } } },
      agy: { current: "mine", providers: { [CCPL_CHANNEL_ID]: { apiKey: "sk-ccpl-x" }, mine: { name: "Mine" } } },
    });
    expect(await syncCcplChannels(status)).toBe(true);
    expect(upsertProvider.mock.calls.map((c) => c[0])).toEqual(["codex", "agy"]);
    expect((upsertProvider.mock.calls[0]![2] as { extraModels?: unknown }).extraModels).toBeUndefined();
    // 用户在反重力里选了别的渠道，不替他切回来。
    expect(setCurrentProvider).not.toHaveBeenCalled();
  });

  it("removes the old Codex channel of a Gemini-only token and makes Antigravity current", async () => {
    ccplMe.mockResolvedValue({ providers: ["anthropic", "antigravity"] });
    getCliConfig.mockResolvedValue({
      claude: { current: CCPL_CHANNEL_ID, providers: { [CCPL_CHANNEL_ID]: { apiKey: "sk-ccpl-x" } } },
      codex: { current: CCPL_CHANNEL_ID, providers: { [CCPL_CHANNEL_ID]: { apiKey: "sk-ccpl-x", model: "gemini-4-neon" } } },
    });
    expect(await syncCcplChannels(status)).toBe(true);
    expect(upsertProvider.mock.calls.map((c) => c[0])).toEqual(["claude", "agy"]);
    expect(deleteProvider.mock.calls).toEqual([["codex", CCPL_CHANNEL_ID]]);
    expect(setCurrentProvider.mock.calls).toEqual([["agy", CCPL_CHANNEL_ID]]);
  });

  it("does nothing when the channels already match the token's groups", async () => {
    ccplMe.mockResolvedValue({ providers: ["anthropic", "codex", "antigravity"] });
    getCliConfig.mockResolvedValue({
      claude: { providers: { [CCPL_CHANNEL_ID]: { apiKey: "sk-ccpl-x" } } },
      codex: { providers: { [CCPL_CHANNEL_ID]: { apiKey: "sk-ccpl-x", model: "gpt-5.1-codex" } } },
      agy: { providers: { [CCPL_CHANNEL_ID]: { apiKey: "sk-ccpl-x", model: "gemini-4-neon" } } },
    });
    expect(await syncCcplChannels(status)).toBe(false);
    expect(upsertProvider).not.toHaveBeenCalled();
  });

  it("does nothing without a stored token or when the server is unreachable", async () => {
    ccplMe.mockRejectedValue(new Error("offline"));
    getCliConfig.mockResolvedValue({});
    expect(await syncCcplChannels({ ...status, provider: "" })).toBe(false);
    expect(upsertProvider).not.toHaveBeenCalled();
  });
});
