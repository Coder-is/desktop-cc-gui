import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/lib/i18n";

type Listener = (event: { payload: unknown }) => void;
const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listeners: new Map<string, Set<(event: { payload: unknown }) => void>>(),
}));
vi.mock("@/lib/transport", () => ({
  isWeb: false,
  webToken: null,
  invoke: mocks.invoke,
  listen: vi.fn(async (name: string, cb: Listener) => {
    let set = mocks.listeners.get(name);
    if (!set) mocks.listeners.set(name, (set = new Set()));
    set.add(cb);
    return () => set!.delete(cb);
  }),
  serverVersion: async () => null,
  disposeWebBridgeForTests: () => {},
}));

import { DeepLinkHost } from "./DeepLinkHost";
import { resetDeepLinksForTests } from "./queue";
import { resetCcplMigrationForTests } from "@/features/settings/ccplChannels";
import type { PendingDeepLink } from "./api";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const KEY = "sk-relay-0123456789abcdef";
const TOKEN = "sk-ccpl-0123456789abcdef";

const channelLink = (id: number, patch: Record<string, unknown> = {}): PendingDeepLink => ({
  id,
  request: {
    action: "channel",
    engine: "codex",
    name: "My Relay",
    baseUrl: "https://relay.example.com/v1",
    apiKey: KEY,
    ...patch,
  } as PendingDeepLink["request"],
});

/** Backend stand-in: the queue (acked links drop out) plus config and ccpl commands. */
let backendQueue: PendingDeepLink[] = [];
let cliConfig: Record<string, unknown> = {};
let calls: Array<{ command: string; args: Record<string, unknown> | undefined }> = [];
let ccplLogin: () => Promise<unknown>;

let container: HTMLDivElement;
let root: Root | null = null;

// The host lazy-loads the dialog; load it once up front so a test's few
// event-loop turns are not spent waiting for the module graph to transform.
beforeAll(async () => {
  await import("./DeepLinkDialog");
}, 60_000);

beforeEach(() => {
  resetDeepLinksForTests();
  resetCcplMigrationForTests();
  void i18n.changeLanguage("zh");
  backendQueue = [];
  cliConfig = {};
  calls = [];
  mocks.listeners.clear();
  ccplLogin = async () => ({
    baseUrl: "https://pool.example.com",
    username: "bob",
    token: TOKEN,
    quotaPending: false,
    provider: "anthropic",
  });
  mocks.invoke.mockReset().mockImplementation(async (command: string, args?: Record<string, unknown>) => {
    calls.push({ command, args });
    switch (command) {
      case "deep_link_pending":
        return backendQueue.map((link) => ({ ...link }));
      case "deep_link_ack":
        backendQueue = backendQueue.filter((link) => link.id !== args?.id);
        return undefined;
      case "get_cli_config":
        return cliConfig;
      case "ccpl_token_login":
        return ccplLogin();
      case "ccpl_me":
        return { providers: ["anthropic"] };
      case "ccpl_account_status":
        return { signedIn: true, baseUrl: "https://pool.example.com", username: "bob", tokenHint: "", provider: "anthropic" };
      default:
        return undefined;
    }
  });
  container = document.createElement("div");
  document.body.appendChild(container);
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  container.remove();
});

async function flush() {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function mount() {
  root = createRoot(container);
  await act(async () => root!.render(<DeepLinkHost />));
  await flush();
}

function dialog(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[role="dialog"]');
}

function button(text: string): HTMLButtonElement {
  const found = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(
    (b) => b.textContent?.trim() === text,
  );
  if (!found) throw new Error(`button not rendered: ${text}`);
  return found;
}

async function click(element: HTMLElement) {
  await act(async () => element.click());
  await flush();
}

function commands(name: string) {
  return calls.filter((call) => call.command === name);
}

describe("DeepLinkHost / channel links", () => {
  it("lists every field with the key masked and the warnings highlighted, and writes nothing yet", async () => {
    backendQueue = [
      {
        ...channelLink(1, { name: "OpenAI", baseUrl: "http://10.0.0.5:8080/v1", model: "gpt-6.1", remark: "团队共用" }),
        risks: ["insecureHttp", "privateHost", "nameHostMismatch"],
      },
    ];
    await mount();
    const text = dialog()?.textContent ?? "";
    expect(text).toContain(i18n.t("deepLink.channelTitle", { engine: "Codex CLI" }));
    expect(text).toContain("Codex CLI");
    expect(text).toContain("OpenAI");
    expect(text).toContain("http://10.0.0.5:8080/v1");
    expect(text).toContain("sk-rel…cdef");
    expect(document.body.innerHTML).not.toContain(KEY);
    expect(text).toContain("gpt-6.1");
    expect(text).toContain("团队共用");
    const warnings = document.querySelector('[data-testid="deep-link-warnings"]');
    expect(warnings?.querySelectorAll("li")).toHaveLength(3);
    expect(warnings?.innerHTML).toContain("text-text-warning-primary");
    expect(warnings?.textContent).toContain(i18n.t("deepLink.risk.insecureHttp"));
    expect(warnings?.textContent).toContain(i18n.t("deepLink.risk.privateHost", { host: "10.0.0.5:8080" }));
    expect(warnings?.textContent).toContain(
      i18n.t("deepLink.risk.nameHostMismatch", { name: "OpenAI", host: "10.0.0.5:8080" }),
    );
    const activate = dialog()!.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(activate.checked).toBe(false);
    // Opening the dialog only read the local config.
    expect(calls.map((call) => call.command).sort()).toEqual(["deep_link_pending", "get_cli_config"]);
    // No button grabs the initial focus.
    expect(document.activeElement?.tagName).not.toBe("BUTTON");
  });

  it("shows the default-model note when the link has no model and no warnings when there are none", async () => {
    backendQueue = [channelLink(1)];
    await mount();
    expect(dialog()?.textContent).toContain(i18n.t("deepLink.modelDefault"));
    expect(document.querySelector('[data-testid="deep-link-warnings"]')).toBeNull();
  });

  it("imports only on confirm, without switching unless asked, then acknowledges the link", async () => {
    backendQueue = [channelLink(1, { model: "gpt-6.1", remark: "r" })];
    await mount();
    await click(button(i18n.t("deepLink.import")));
    const [upsert] = commands("upsert_provider");
    expect(upsert.args?.engine).toBe("codex");
    expect(typeof upsert.args?.id).toBe("string");
    expect(upsert.args?.json).toMatchObject({
      name: "My Relay",
      baseUrl: "https://relay.example.com/v1",
      apiKey: KEY,
      model: "gpt-6.1",
      remark: "r",
      settingsConfig: { auth: { OPENAI_API_KEY: KEY } },
    });
    expect(commands("set_current_provider")).toHaveLength(0);
    expect(dialog()?.textContent).toContain(i18n.t("deepLink.channelDone", { engine: "Codex CLI", name: "My Relay" }));
    expect(commands("deep_link_ack")).toHaveLength(0);
    await click(button(i18n.t("deepLink.done")));
    expect(commands("deep_link_ack").map((call) => call.args?.id)).toEqual([1]);
    expect(dialog()).toBeNull();
  });

  it("switches to the imported channel when the box is checked", async () => {
    backendQueue = [channelLink(1)];
    await mount();
    await click(dialog()!.querySelector<HTMLInputElement>('input[type="checkbox"]')!);
    await click(button(i18n.t("deepLink.import")));
    const [upsert] = commands("upsert_provider");
    expect(commands("set_current_provider").map((call) => call.args)).toEqual([
      { engine: "codex", id: upsert.args?.id },
    ]);
    expect(dialog()?.textContent).toContain(i18n.t("deepLink.channelDoneActive"));
  });

  it("cancelling writes nothing and moves on", async () => {
    backendQueue = [channelLink(1)];
    await mount();
    await click(button(i18n.t("common.cancel")));
    expect(commands("upsert_provider")).toHaveLength(0);
    expect(commands("deep_link_ack").map((call) => call.args?.id)).toEqual([1]);
    expect(dialog()).toBeNull();
  });

  it("asks what to do with a channel of the same name: save as new by default, or overwrite", async () => {
    cliConfig = {
      codex: { providers: { existing: { name: "my relay", baseUrl: "https://old.example.com" } }, current: null },
    };
    backendQueue = [channelLink(1), channelLink(2, { baseUrl: "https://relay2.example.com/v1" })];
    await mount();
    expect(dialog()?.textContent).toContain(i18n.t("deepLink.sameName", { name: "my relay" }));
    expect(button(i18n.t("deepLink.saveAsNew")).getAttribute("aria-pressed")).toBe("true");
    await click(button(i18n.t("deepLink.import")));
    expect(commands("upsert_provider")[0].args?.id).not.toBe("existing");
    await click(button(i18n.t("deepLink.done")));

    // Second link: overwrite the existing channel in place.
    await click(button(i18n.t("deepLink.overwrite")));
    expect(dialog()?.textContent).toContain(i18n.t("deepLink.overwriteHint"));
    await click(button(i18n.t("deepLink.import")));
    expect(commands("upsert_provider")[1].args).toMatchObject({
      engine: "codex",
      id: "existing",
      json: { baseUrl: "https://relay2.example.com/v1" },
    });
    expect(dialog()?.textContent).toContain(
      i18n.t("deepLink.channelDoneOverwrite", { engine: "Codex CLI", name: "My Relay" }),
    );
  });

  it("does not offer switching to an engine turned off in settings", async () => {
    cliConfig = { kimi: { providers: {}, current: "__disabled__" } };
    backendQueue = [channelLink(1, { engine: "kimi" })];
    await mount();
    const activate = dialog()!.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(activate.disabled).toBe(true);
    expect(dialog()?.textContent).toContain(i18n.t("deepLink.activateEngineDisabled", { engine: "Kimi CLI" }));
  });

  it("keeps the dialog open with the reason when the write fails", async () => {
    backendQueue = [channelLink(1)];
    const base = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === "upsert_provider") {
        calls.push({ command, args });
        throw new Error("disk full");
      }
      return base(command, args);
    });
    await mount();
    await click(button(i18n.t("deepLink.import")));
    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toBe(
      i18n.t("deepLink.channelFailed", { detail: "disk full" }),
    );
    expect(button(i18n.t("deepLink.import")).disabled).toBe(false);
    expect(commands("deep_link_ack")).toHaveLength(0);
  });
});

describe("DeepLinkHost / ccpl login links", () => {
  const ccplLink: PendingDeepLink = {
    id: 7,
    request: { action: "ccpl-login", baseUrl: "https://pool.example.com", token: TOKEN, name: "Team Pool" },
  };

  it("shows the masked token and the account it would replace, and contacts nobody before confirm", async () => {
    backendQueue = [{ ...ccplLink, replacesAccount: { baseUrl: "https://old.example.com", username: "alice" } }];
    await mount();
    const text = dialog()?.textContent ?? "";
    expect(text).toContain(i18n.t("deepLink.ccplTitle"));
    expect(text).toContain("Team Pool");
    expect(text).toContain("https://pool.example.com");
    expect(text).toContain("sk-ccp…cdef");
    expect(document.body.innerHTML).not.toContain(TOKEN);
    expect(document.querySelector('[data-testid="deep-link-warnings"]')?.textContent).toContain(
      i18n.t("deepLink.replacesAccount", { username: "alice", server: "https://old.example.com" }),
    );
    expect(calls.map((call) => call.command)).toEqual(["deep_link_pending"]);
  });

  it("signs in through ccpl_token_login, writes the token's channels and does not switch them", async () => {
    backendQueue = [ccplLink];
    await mount();
    await click(button(i18n.t("deepLink.import")));
    expect(commands("ccpl_token_login").map((call) => call.args)).toEqual([
      { form: { baseUrl: "https://pool.example.com", token: TOKEN } },
    ]);
    expect(commands("upsert_provider").map((call) => [call.args?.engine, call.args?.id])).toEqual([
      ["claude", "ccpl-account"],
    ]);
    expect(commands("set_current_provider")).toHaveLength(0);
    expect(dialog()?.textContent).toContain(i18n.t("deepLink.ccplDone", { engines: "Claude Code" }));
    expect(dialog()?.textContent).toContain(i18n.t("deepLink.ccplSwitchHint"));
  });

  it("keeps the dialog open with the server's reason when the token is refused", async () => {
    backendQueue = [ccplLink];
    ccplLogin = async () => {
      throw JSON.stringify({ status: 401, message: "invalid api key" });
    };
    await mount();
    await click(button(i18n.t("deepLink.import")));
    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toBe(
      i18n.t("ccplAccount.tokenRejected", { detail: "invalid api key" }),
    );
    expect(commands("upsert_provider")).toHaveLength(0);
    expect(commands("deep_link_ack")).toHaveLength(0);
    expect(button(i18n.t("deepLink.import")).disabled).toBe(false);
  });
});

describe("DeepLinkHost / queue", () => {
  it("shows one dialog at a time, oldest first, and picks up links that arrive later", async () => {
    backendQueue = [channelLink(1, { name: "First" }), channelLink(2, { name: "Second" })];
    await mount();
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    expect(dialog()?.textContent).toContain("First");
    expect(dialog()?.textContent).toContain(i18n.t("deepLink.waiting", { count: 1 }));

    // A third link arrives while the first dialog is open.
    backendQueue.push(channelLink(3, { name: "Third" }));
    await act(async () => {
      for (const cb of mocks.listeners.get("deep-link://pending") ?? []) cb({ payload: null });
    });
    await flush();
    expect(dialog()?.textContent).toContain("First");
    expect(dialog()?.textContent).toContain(i18n.t("deepLink.waiting", { count: 2 }));

    await click(button(i18n.t("common.cancel")));
    expect(dialog()?.textContent).toContain("Second");
    await click(button(i18n.t("common.cancel")));
    expect(dialog()?.textContent).toContain("Third");
    expect(dialog()?.textContent).not.toContain(i18n.t("deepLink.waiting", { count: 1 }));
    await click(button(i18n.t("common.cancel")));
    expect(dialog()).toBeNull();
    expect(commands("deep_link_ack").map((call) => call.args?.id)).toEqual([1, 2, 3]);
  });

  it("does not bring back a closed link while its acknowledgement is still on the way", async () => {
    backendQueue = [channelLink(1, { name: "First" }), channelLink(2, { name: "Second" })];
    const base = mocks.invoke.getMockImplementation()!;
    let releaseAck: () => void = () => {};
    mocks.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === "deep_link_ack") {
        calls.push({ command, args });
        // The backend has not dropped the link yet.
        await new Promise<void>((resolve) => (releaseAck = resolve));
        backendQueue = backendQueue.filter((link) => link.id !== args?.id);
        return undefined;
      }
      return base(command, args);
    });
    await mount();
    await click(button(i18n.t("common.cancel")));
    // A new link arrives and the pull still lists the closed one.
    backendQueue.push(channelLink(3, { name: "Third" }));
    await act(async () => {
      for (const cb of mocks.listeners.get("deep-link://pending") ?? []) cb({ payload: null });
    });
    await flush();
    expect(dialog()?.textContent).toContain("Second");
    expect(dialog()?.textContent).toContain(i18n.t("deepLink.waiting", { count: 1 }));
    await act(async () => releaseAck());
    await flush();
    expect(dialog()?.textContent).toContain("Second");
  });

  it("explains a refused link and imports nothing", async () => {
    backendQueue = [{ id: 3, error: { code: "unknownEngine", param: "engine" } }];
    await mount();
    const alert = dialog()?.querySelector('[role="alert"]')?.textContent ?? "";
    expect(alert).toContain(i18n.t("deepLink.reject.unknownEngine"));
    expect(alert).toContain(i18n.t("deepLink.rejectParam", { param: "engine" }));
    await click(button(i18n.t("common.close")));
    expect(commands("deep_link_ack").map((call) => call.args?.id)).toEqual([3]);
    expect(commands("upsert_provider")).toHaveLength(0);
    expect(dialog()).toBeNull();
  });
});
