import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CliConfig, EngineCatalog, EngineInfo, ProviderSection } from "@/lib/ipc";
import { ipc } from "@/lib/ipc";
import "@/lib/i18n";
import i18n from "@/lib/i18n";
import { CATALOG_STALE_MS, useEngineModels, type EngineModelsState } from "./use-engine-models";
import { CLI_CONFIG_CHANGED_EVENT } from "@/features/settings/providers";

vi.mock("@/lib/ipc", () => ({
  ipc: {
    getCliConfig: vi.fn(async () => ({})),
    getAppSettings: vi.fn(async () => ({})),
    listEngineModels: vi.fn(async () => ({ models: [], authoritative: false })),
  },
}));

// Installed-CLI versions as the after-startup check left them.
// `let`: a test swaps in a new Map to stand for a store update (the hook keys
// effects on the snapshot identity, as with the real store).
let cliStatuses = new Map<string, { status: unknown }>();
vi.mock("@/features/settings/useCliVersionStatus", () => ({
  useCliVersionStatuses: () => cliStatuses,
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const ENGINE = { id: "omp", enabled: true, available: true } as EngineInfo;
// 模块级稳定引用:与应用内 zustand 提供的 engines 同形。探针记录存在 ref
// 里,数组身份抖动不再引发重复探测(见 use-engine-models 的探针 effect)。
const ENGINES = [ENGINE];
const WS_REMOTE = "//wsl$/Ubuntu/home/u/proj";

let container: HTMLDivElement;
let root: Root;
// 当前 render 的 engines(默认稳定引用;探针类用例按需替换)。
let engines: EngineInfo[] = ENGINES;
let latest: EngineModelsState;

const engineInfo = (id: string, available: boolean, enabled = true): EngineInfo => ({
  id,
  available,
  enabled,
  supportsImages: false,
  permissions: [],
});

const noopPin = async () => {};

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  engines = ENGINES;
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.mocked(ipc.listEngineModels).mockReset();
});

function Harness({
  models,
  pinModels,
  workspacePath,
  providers = {},
}: {
  models: Record<string, string>;
  pinModels: (updates: Record<string, string>, persist?: boolean) => Promise<void>;
  workspacePath?: string;
  /** Session-resolved channel per engine (what the picker refreshes on). */
  providers?: Record<string, string>;
}) {
  latest = useEngineModels(engines, models, pinModels, providers, workspacePath);
  return null;
}

async function render(props: Parameters<typeof Harness>[0]) {
  await act(async () => {
    root.render(<Harness {...props} />);
    // 探针 promise 落地 + catalog 入 store 后的二次 effect 都跑完。
    await Promise.resolve();
    await Promise.resolve();
  });
}

/** 让队列中的 promise 回调与随后的 re-render 全部落定:失控的探针循环
 *  会在这么长的窗口里打出成百上千次调用。 */
const settle = () =>
  act(async () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 80);
    await promise;
  });

/** 探针类用例的渲染入口:可换 engines,渲染后等窗口落定。 */
async function show(
  next: EngineInfo[] | null,
  workspacePath?: string,
  providers?: Record<string, string>,
) {
  if (next) engines = next;
  await render({ models: {}, pinModels: noopPin, workspacePath, providers });
  await settle();
}

describe("useEngineModels channel models", () => {
  const EMPTY_SECTION: ProviderSection = { providers: {}, current: null };
  const cliConfigWith = (claude: ProviderSection): CliConfig => ({
    claude,
    kimi: EMPTY_SECTION,
    grok: EMPTY_SECTION,
    codex: EMPTY_SECTION,
    pi: EMPTY_SECTION,
    omp: EMPTY_SECTION,
    dsh: EMPTY_SECTION,
    agy: EMPTY_SECTION,
    opencode: EMPTY_SECTION,
    qoder: EMPTY_SECTION,
    "qoder-cn": EMPTY_SECTION,
    minimax: EMPTY_SECTION,
    codebuddy: EMPTY_SECTION,
  });

  it("切换渠道后别名行改指该渠道映射的模型", async () => {
    // 报告的问题:选中渠道 ss2a 后模型列表仍是官方 settings.json 解析出的行
    // （后端 catalog 只认 CLI 自己的配置）。渠道自己的 ANTHROPIC_DEFAULT_*_MODEL
    // 才是这次选择真正会跑的 id，切渠道必须让别名行跟着换。
    vi.mocked(ipc.getCliConfig).mockResolvedValue(
      cliConfigWith({
        current: "c1",
        providers: {
          c1: {
            name: "one",
            settingsConfig: { env: { ANTHROPIC_DEFAULT_OPUS_MODEL: "one-opus" } },
          },
          c2: {
            name: "two",
            settingsConfig: { env: { ANTHROPIC_DEFAULT_OPUS_MODEL: "two-opus" } },
          },
        },
      }),
    );
    vi.mocked(ipc.listEngineModels).mockResolvedValue({
      models: [
        { id: "default", name: "Default", description: "Use the default model" },
        { id: "opus", name: "official-opus", description: "Custom Opus model" },
      ],
      authoritative: true,
    } as unknown as EngineCatalog);

    await show([engineInfo("claude", true)], undefined, { claude: "c1" });
    const opusLabel = () =>
      latest.modelsByEngine.claude?.find((model) => model.id === "opus")?.label;
    expect(opusLabel()).toBe("one-opus");
    // The remapped row carries the CLI menu's own subtitle, translated.
    expect(
      latest.modelsByEngine.claude?.find((model) => model.id === "opus")?.description,
    ).toBe(i18n.t("chat.customFamilyModel", { family: "Opus" }));

    await show(null, undefined, { claude: "c2" });
    expect(opusLabel()).toBe("two-opus");
  });

  it("CodeBuddy 动态返回真实模型且渠道配置模型置顶", async () => {
    vi.mocked(ipc.getCliConfig).mockResolvedValue({
      ...cliConfigWith(EMPTY_SECTION),
      codebuddy: {
        current: "cb1",
        providers: {
          cb1: {
            name: "guomo",
            model: "glm-5.3",
          },
        },
      },
    });
    vi.mocked(ipc.listEngineModels).mockResolvedValue({
      models: [
        { id: "custom:kimi-k3", name: "Kimi K3" },
        { id: "hy4-preview", name: "Hunyuan 4 Preview" },
        { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro" },
      ],
      authoritative: true,
    } as unknown as EngineCatalog);

    await show([engineInfo("codebuddy", true)], undefined, { codebuddy: "cb1" });
    const ids = latest.modelsByEngine.codebuddy?.map((m) => m.id);
    expect(ids).toEqual(["glm-5.3", "custom:kimi-k3", "hy4-preview", "deepseek-v4-pro"]);
  });

  it("DSH 渠道裸模型 id 与目录的 provider/model 复合 id 合并为一行", async () => {
    // 报告的问题:DSH 选择器里 deepseek-v4-pro(渠道配置的裸 id)与
    // DeepSeek-V4-Pro(catalog 的 deepseek-official/deepseek-v4-pro)重复出现。
    vi.mocked(ipc.getCliConfig).mockResolvedValue({
      ...cliConfigWith(EMPTY_SECTION),
      dsh: {
        current: "ch1",
        providers: { ch1: { name: "Deepseek", model: "deepseek-v4-pro" } },
      },
    });
    vi.mocked(ipc.listEngineModels).mockResolvedValue({
      models: [
        {
          id: "deepseek-official/deepseek-v4-pro",
          name: "DeepSeek-V4-Pro",
          description: "Stronger agentic coding",
          provider: "deepseek-official",
        },
        {
          id: "deepseek-official/deepseek-flash",
          name: "DeepSeek-V41-Flash",
          provider: "deepseek-official",
        },
      ],
      authoritative: true,
    } as unknown as EngineCatalog);

    await show([engineInfo("dsh", true)]);
    const rows = latest.modelsByEngine.dsh ?? [];
    expect(rows).toHaveLength(2);
    expect(rows[0]?.id).toBe("deepseek-official/deepseek-v4-pro");
    expect(rows[0]?.label).toBe("DeepSeek-V4-Pro");
    expect(rows[0]?.description).toBe("Stronger agentic coding");
  });

  it("渠道的 extraModels 跟在渠道模型后面，选中后不被权威目录重置", async () => {
    // ccpl 账号写的反重力渠道：model 是第一个 Gemini 模型，其余 Gemini 模型放在 extraModels 里。
    vi.mocked(ipc.getCliConfig).mockResolvedValue({
      ...cliConfigWith(EMPTY_SECTION),
      agy: {
        current: "ccpl-account",
        providers: {
          "ccpl-account": { name: "ccpl", model: "gemini-4-neon", extraModels: ["gemini-4-carbon", "gemini-4-neon", "", "gemini-4-argon"] },
        },
      },
    });
    vi.mocked(ipc.listEngineModels).mockResolvedValue({
      models: [{ id: "gemini-3.8-flash-high", name: "Gemini 3.8 Flash (High)" }],
      authoritative: true,
    } as unknown as EngineCatalog);
    const pinModels = vi.fn(async () => {});
    engines = [engineInfo("agy", true)];
    await render({ models: { agy: "gemini-4-argon" }, pinModels });
    await settle();
    expect(latest.modelsByEngine.agy?.map((m) => m.id)).toEqual([
      "gemini-4-neon",
      "gemini-4-carbon",
      "gemini-4-argon",
      "gemini-3.8-flash-high",
    ]);
    expect(pinModels).not.toHaveBeenCalled();
  });

  it("a hand-added model the CLI doesn't list is flagged while a newer CLI is out", async () => {
    // Codex 0.171 does not list gpt-6.3-astra (0.177 does) and rejects it.
    vi.mocked(ipc.getCliConfig).mockResolvedValue(cliConfigWith(EMPTY_SECTION));
    vi.mocked(ipc.getAppSettings).mockResolvedValue({ customModels: { codex: ["gpt-6.3-astra"] } } as never);
    vi.mocked(ipc.listEngineModels).mockResolvedValue({
      models: [{ id: "gpt-6.2-sol", name: "gpt-6.2-sol", provider: "codex" }],
      authoritative: true,
    } as unknown as EngineCatalog);
    cliStatuses.set("codex", { status: { installed: true, updateAvailable: true } });
    engines = [engineInfo("codex", true)];
    await render({ models: { codex: "gpt-6.2-sol" }, pinModels: noopPin });
    await settle();
    const rows = latest.modelsByEngine.codex ?? [];
    expect(rows.find((m) => m.id === "gpt-6.3-astra")?.description).toBe(
      i18n.t("chat.modelNeedsCliUpdate", { engine: "Codex CLI" }),
    );
    // Models the CLI itself lists are not flagged.
    expect(rows.find((m) => m.id === "gpt-6.2-sol")?.description).toBeUndefined();

    // Up to date: nothing to say.
    cliStatuses.set("codex", { status: { installed: true, updateAvailable: false } });
    await render({ models: { codex: "gpt-6.2-sol" }, pinModels: noopPin });
    await settle();
    expect(latest.modelsByEngine.codex?.find((m) => m.id === "gpt-6.3-astra")?.description).toBeUndefined();
    cliStatuses.clear();
    vi.mocked(ipc.getAppSettings).mockResolvedValue({} as never);
  });
});

describe("useEngineModels pin effect", () => {
  it("远端(remote)catalog 只做展示:永不触发 pin,不污染全局 models / persisted 默认", async () => {
    vi.mocked(ipc.listEngineModels).mockResolvedValue({
      models: [{ id: "remote-m1", name: "Remote M1" }],
      authoritative: true,
      remote: true,
    } as unknown as EngineCatalog);
    const pinModels = vi.fn(async () => {});
    // stored 与远端 catalog 不相交 —— 修复前这里会 volatile pin,进而在
    // 切回本地工作区时被 persisted pin 覆盖用户保存的默认模型。
    await render({ models: { omp: "user-pick" }, pinModels, workspacePath: WS_REMOTE });
    expect(pinModels).not.toHaveBeenCalled();
  });

  it("本地 authoritative catalog 仍重置过期 stored pick(persist 默认值不变)", async () => {
    vi.mocked(ipc.listEngineModels).mockResolvedValue({
      models: [{ id: "m1", name: "M1" }],
      authoritative: true,
    } as unknown as EngineCatalog);
    const pinModels = vi.fn(async () => {});
    await render({ models: { omp: "stale-id" }, pinModels });
    expect(pinModels).toHaveBeenCalledWith({ omp: "m1" });
  });
});

describe("useEngineModels probe dispatch", () => {
  it("探针失败只派发一次:不会被 pending 抖动反复重发", async () => {
    vi.mocked(ipc.listEngineModels).mockRejectedValue(new Error("DSH host 未运行"));
    await show([engineInfo("dsh", true)]);
    expect(ipc.listEngineModels).toHaveBeenCalledTimes(1);
    expect(latest.pendingEngines).toEqual({});
  });

  it("另一引擎的 catalog 落地不会连带重试失败引擎", async () => {
    vi.mocked(ipc.listEngineModels).mockImplementation(async (id: string) => {
      if (id === "dsh") throw new Error("DSH host 未运行");
      return { models: [{ id: "pi/m1", provider: "pi" }], authoritative: true };
    });
    await show([engineInfo("dsh", true), engineInfo("pi", true)]);
    expect(ipc.listEngineModels).toHaveBeenCalledTimes(2);
    expect(latest.catalogs.pi?.models[0]?.id).toBe("pi/m1");
    await settle();
    expect(ipc.listEngineModels).toHaveBeenCalledTimes(2);
  });

  it("refresh 重探所有引擎(失败者也算)", async () => {
    vi.mocked(ipc.listEngineModels).mockRejectedValue(new Error("down"));
    await show([engineInfo("dsh", true)]);
    expect(ipc.listEngineModels).toHaveBeenCalledTimes(1);
    vi.mocked(ipc.listEngineModels).mockResolvedValue({
      models: [{ id: "deepseek/x", provider: "deepseek" }],
      authoritative: true,
    });
    await act(async () => {
      await latest.refresh();
    });
    expect(ipc.listEngineModels).toHaveBeenCalledTimes(2);
    expect(latest.catalogs.dsh?.models[0]?.id).toBe("deepseek/x");
  });

  it("引擎可用性翻转后允许再探一次", async () => {
    vi.mocked(ipc.listEngineModels).mockRejectedValue(new Error("missing CLI"));
    await show([engineInfo("dsh", false)]);
    expect(ipc.listEngineModels).toHaveBeenCalledTimes(1);
    await show([engineInfo("dsh", true)]);
    expect(ipc.listEngineModels).toHaveBeenCalledTimes(2);
  });

  it("停用引擎不探测（其 CLI 不被拉起），重新启用后补探", async () => {
    // 报告的问题:停用 opencode 后每次启动应用仍会跑一次 `opencode models`
    // ——探针按引擎全集派发,没看 enable 开关。停用只该挡住发消息,不该还去
    // 拉一个用户明确关掉的 CLI。
    vi.mocked(ipc.listEngineModels).mockResolvedValue({
      models: [{ id: "opencode/big-pickle", provider: "opencode" }],
      authoritative: true,
    });
    await show([engineInfo("opencode", true, false)]);
    expect(ipc.listEngineModels).not.toHaveBeenCalled();

    // 手动刷新也只覆盖启用的引擎。
    await act(async () => {
      await latest.refresh();
    });
    expect(ipc.listEngineModels).not.toHaveBeenCalled();

    // 重新启用后补探一次,并拿到目录。
    await show([engineInfo("opencode", true)]);
    expect(ipc.listEngineModels).toHaveBeenCalledTimes(1);
    expect(latest.catalogs.opencode?.models[0]?.id).toBe("opencode/big-pickle");
  });

  it("探针记录按工作区隔离", async () => {
    vi.mocked(ipc.listEngineModels).mockRejectedValue(new Error("down"));
    await show([engineInfo("dsh", true)], "/ws-a");
    expect(ipc.listEngineModels).toHaveBeenCalledTimes(1);
    await show(null, "/ws-b");
    expect(ipc.listEngineModels).toHaveBeenCalledTimes(2);
    expect(vi.mocked(ipc.listEngineModels).mock.calls.map((call) => call[1])).toEqual([
      "/ws-a",
      "/ws-b",
    ]);
  });

  it("引擎的默认渠道换了就重探它的目录，渠道没变的引擎不重探", async () => {
    // 报告的问题：ccpl 同步启动后才把反重力切到 Gemini API Key 渠道，模型列表还是官方登录时
    // 取的那份，之前选的官方模型不会被重置——直到重启应用或手动刷新。
    const section = (current: string | null): ProviderSection => ({
      current,
      providers: current ? { [current]: { name: "ccpl", model: "gemini-4-neon" } } : {},
    });
    const config = (agy: string | null): CliConfig =>
      ({ agy: section(agy), codex: section("relay") }) as unknown as CliConfig;
    vi.mocked(ipc.getCliConfig).mockResolvedValue(config(null));
    vi.mocked(ipc.listEngineModels).mockResolvedValue({ models: [{ id: "m1", provider: "google" }], authoritative: false });
    await show([engineInfo("agy", true), engineInfo("codex", true)]);
    const probes = () => vi.mocked(ipc.listEngineModels).mock.calls.map((call) => call[0]);
    expect(probes().sort()).toEqual(["agy", "codex"]);

    vi.mocked(ipc.getCliConfig).mockResolvedValue(config("ccpl-account"));
    await act(async () => {
      window.dispatchEvent(new Event(CLI_CONFIG_CHANGED_EVENT));
    });
    await settle();
    expect(probes().sort()).toEqual(["agy", "agy", "codex"]);

    // 配置重读但渠道没变：不再探。
    await act(async () => {
      window.dispatchEvent(new Event(CLI_CONFIG_CHANGED_EVENT));
    });
    await settle();
    expect(probes()).toHaveLength(3);
    vi.mocked(ipc.getCliConfig).mockResolvedValue({} as CliConfig);
  });

  it("模型列表打开时目录太旧就重取（绕过后端缓存），新的不重取", async () => {
    // 报告的问题：OpenAI 出了 gpt-6.3-astra，Codex CLI 自己的列表已经有了，开着的
    // CC GUI 还是启动那天取的旧列表，要重启才看得到。
    vi.mocked(ipc.listEngineModels).mockResolvedValue({
      models: [{ id: "gpt-6.2-sol", provider: "codex" }],
      authoritative: true,
    } as EngineCatalog);
    await show([engineInfo("codex", true)]);
    expect(ipc.listEngineModels).toHaveBeenCalledTimes(1);

    // 刚取过：打开列表不重取。
    await act(async () => latest.refreshIfStale("codex"));
    await settle();
    expect(ipc.listEngineModels).toHaveBeenCalledTimes(1);
    // 没取过目录的引擎交给首次探测，这里不管。
    await act(async () => latest.refreshIfStale("kimi"));
    expect(ipc.listEngineModels).toHaveBeenCalledTimes(1);

    vi.mocked(ipc.listEngineModels).mockResolvedValue({
      models: [{ id: "gpt-6.3-astra", provider: "codex" }, { id: "gpt-6.2-sol", provider: "codex" }],
      authoritative: true,
    } as EngineCatalog);
    const later = Date.now() + CATALOG_STALE_MS + 1;
    const clock = vi.spyOn(Date, "now").mockReturnValue(later);
    try {
      await act(async () => latest.refreshIfStale("codex"));
      await settle();
    } finally {
      clock.mockRestore();
    }
    expect(ipc.listEngineModels).toHaveBeenCalledTimes(2);
    // 第三个参数 force：后端两分钟的目录缓存不能挡住这次重取。
    expect(vi.mocked(ipc.listEngineModels).mock.calls[1]?.[2]).toBe(true);
    expect(latest.catalogs.codex?.models.map((m) => m.id)).toEqual(["gpt-6.3-astra", "gpt-6.2-sol"]);
  });

  it("CLI 版本变了（应用里更新过）就重取它的目录；同版本或从未知到已知不重取", async () => {
    vi.mocked(ipc.listEngineModels).mockResolvedValue({
      models: [{ id: "gpt-6.2-sol", provider: "codex" }],
      authoritative: true,
    } as EngineCatalog);
    cliStatuses = new Map();
    await show([engineInfo("codex", true)]);
    expect(ipc.listEngineModels).toHaveBeenCalledTimes(1);

    // 第一次查到版本（未知 → 已知）：不算变化。
    cliStatuses = new Map([["codex", { status: { localVersion: "codex-cli 0.171.0" } }]]);
    await show(null);
    expect(ipc.listEngineModels).toHaveBeenCalledTimes(1);

    // 更新到新版：重取一次，带 force。
    cliStatuses = new Map([["codex", { status: { localVersion: "codex-cli 0.177.4" } }]]);
    await show(null);
    expect(ipc.listEngineModels).toHaveBeenCalledTimes(2);
    expect(vi.mocked(ipc.listEngineModels).mock.calls[1]?.[2]).toBe(true);

    // 同一版本的新快照（只是加载状态变了）：不再重取。
    cliStatuses = new Map([["codex", { status: { localVersion: "codex-cli 0.177.4" } }]]);
    await show(null);
    expect(ipc.listEngineModels).toHaveBeenCalledTimes(2);
    cliStatuses = new Map();
  });

  it("远端（WSL）工作区不自动重取：目录太旧也不动；本机 CLI 换版本只重取本地目录", async () => {
    // 发行版目录探测失败只会退回配置里的那一个模型（没有上次结果兜底），自动重取
    // 会把列表缩没；本机 CLI 的版本也和发行版里的 CLI 无关。
    const catalogFor = (ws?: string): EngineCatalog =>
      ws === WS_REMOTE
        ? ({ models: [{ id: "distro-m", provider: "codex" }], authoritative: true, remote: true } as EngineCatalog)
        : ({ models: [{ id: "gpt-6.2-sol", provider: "codex" }], authoritative: true } as EngineCatalog);
    vi.mocked(ipc.listEngineModels).mockImplementation(async (_engine, ws) => catalogFor(ws));
    cliStatuses = new Map([["codex", { status: { localVersion: "codex-cli 0.171.0" } }]]);
    await show([engineInfo("codex", true)], "/ws-local");
    await show(null, WS_REMOTE);
    expect(latest.catalogs.codex?.models[0]?.id).toBe("distro-m");
    vi.mocked(ipc.listEngineModels).mockClear();

    const later = Date.now() + CATALOG_STALE_MS + 1;
    const clock = vi.spyOn(Date, "now").mockReturnValue(later);
    try {
      await act(async () => latest.refreshIfStale("codex"));
      await settle();
    } finally {
      clock.mockRestore();
    }
    expect(ipc.listEngineModels).not.toHaveBeenCalled();

    // 在远端工作区里本机 Codex 更新了：重取的是本地目录（不带工作区），不是发行版的。
    cliStatuses = new Map([["codex", { status: { localVersion: "codex-cli 0.177.4" } }]]);
    await show(null, WS_REMOTE);
    expect(vi.mocked(ipc.listEngineModels).mock.calls).toEqual([["codex", undefined, true]]);
    expect(latest.catalogs.codex?.models[0]?.id).toBe("distro-m");
    cliStatuses = new Map();
  });
});

describe("useEngineModels refresh scope", () => {
  it("刷新模型全局生效:本地工作区共用一份目录,刷新后切到别的工作区也是新目录", async () => {
    vi.mocked(ipc.listEngineModels).mockResolvedValue({
      models: [{ id: "stale-m", provider: "pi" }],
      authoritative: true,
    } as unknown as EngineCatalog);
    // 两个本地工作区各探一次(靠首次应答认定是本地上下文),之后共用同一份目录。
    await show([engineInfo("omp", true)], "/ws-a");
    await show(null, "/ws-b");
    expect(latest.catalogs.omp?.models[0]?.id).toBe("stale-m");

    vi.mocked(ipc.listEngineModels).mockClear();
    vi.mocked(ipc.listEngineModels).mockResolvedValue({
      models: [{ id: "fresh-m", provider: "pi" }],
      authoritative: true,
    } as unknown as EngineCatalog);
    // 在 /ws-b 刷新 —— 修复前这里只更新当前工作区的桶,/ws-a 会一直停在旧目录。
    await act(async () => {
      await latest.refresh();
    });
    expect(latest.catalogs.omp?.models[0]?.id).toBe("fresh-m");

    // 回到另一个本地工作区读到的也是刷新后的目录。
    await show(null, "/ws-a");
    expect(latest.catalogs.omp?.models[0]?.id).toBe("fresh-m");
  });

  it("远端(发行版)目录独立成桶,刷新时两个上下文一并更新", async () => {
    const catalogFor = (ws?: string): EngineCatalog =>
      ws === WS_REMOTE
        ? ({ models: [{ id: "distro-m", provider: "pi" }], authoritative: true, remote: true } as EngineCatalog)
        : ({ models: [{ id: "local-m", provider: "pi" }], authoritative: true } as EngineCatalog);
    vi.mocked(ipc.listEngineModels).mockImplementation(async (_engine, ws) => catalogFor(ws));
    await show([engineInfo("omp", true)], "/ws-local");
    expect(latest.catalogs.omp?.models[0]?.id).toBe("local-m");

    await show(null, WS_REMOTE);
    expect(latest.catalogs.omp?.models[0]?.id).toBe("distro-m");

    // 刷新:本地上下文 + 已缓存的远端上下文都在范围内。
    vi.mocked(ipc.listEngineModels).mockImplementation(async (_engine, ws) =>
      ws === WS_REMOTE
        ? ({ models: [{ id: "distro-new", provider: "pi" }], authoritative: true, remote: true } as EngineCatalog)
        : ({ models: [{ id: "local-new", provider: "pi" }], authoritative: true } as EngineCatalog),
    );
    await act(async () => {
      await latest.refresh();
    });
    expect(latest.catalogs.omp?.models[0]?.id).toBe("distro-new");

    // 回到本地工作区:本地目录同样刷新过,且没有被发行版目录污染。
    await show(null, "/ws-other");
    expect(latest.catalogs.omp?.models[0]?.id).toBe("local-new");
  });
});
