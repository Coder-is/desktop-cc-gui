import { describe, expect, it } from "vitest";
import type { CliConfig } from "@/lib/ipc";
import type { ChannelLink } from "./api";
import { buildChannelRecord, channelContext, hostOf, maskSecret } from "./import";

const link = (patch: Partial<ChannelLink> = {}): ChannelLink => ({
  action: "channel",
  engine: "claude",
  name: "My Relay",
  baseUrl: "https://relay.example.com",
  apiKey: "sk-relay-0123456789abcdef",
  ...patch,
});

describe("maskSecret", () => {
  it("keeps the first 6 and last 4 characters", () => {
    expect(maskSecret("sk-ccpl-0123456789abcdef")).toBe("sk-ccp…cdef");
    expect(maskSecret("0123456789abc")).toBe("012345…9abc");
  });

  it("shows nothing of a secret too short to hide its middle", () => {
    expect(maskSecret("k-1")).toBe("••••••");
    expect(maskSecret("0123456789ab")).toBe("••••••");
    expect(maskSecret("")).toBe("••••••");
  });

  it("counts code points, not UTF-16 units", () => {
    expect(maskSecret("🔑🔑🔑🔑🔑🔑🔑🔑🔑🔑🔑🔑🔒")).toBe("🔑🔑🔑🔑🔑🔑…🔑🔑🔑🔒");
  });
});

describe("hostOf", () => {
  it("returns host and port, or empty for garbage", () => {
    expect(hostOf("http://10.0.0.5:8080/v1")).toBe("10.0.0.5:8080");
    expect(hostOf("not a url")).toBe("");
  });
});

describe("buildChannelRecord", () => {
  it("writes the flat fields the link carries, nothing more", () => {
    expect(buildChannelRecord(link())).toEqual({
      name: "My Relay",
      baseUrl: "https://relay.example.com",
      apiKey: "sk-relay-0123456789abcdef",
    });
    expect(buildChannelRecord(link({ engine: "grok", model: "grok-build", remark: "team" }))).toEqual({
      name: "My Relay",
      baseUrl: "https://relay.example.com",
      apiKey: "sk-relay-0123456789abcdef",
      model: "grok-build",
      remark: "team",
    });
  });

  it("gives a Codex channel the config.toml and auth.json the channel dialog writes", () => {
    const record = buildChannelRecord(
      link({ engine: "codex", name: "Relay \"A\"", baseUrl: "https://relay.example.com/v1", model: "gpt-6.1" }),
    );
    const settings = record.settingsConfig as { config: string; auth: Record<string, string> };
    expect(settings.auth).toEqual({ OPENAI_API_KEY: "sk-relay-0123456789abcdef" });
    expect(settings.config).toContain('model = "gpt-6.1"');
    expect(settings.config).toContain('base_url = "https://relay.example.com/v1"');
    expect(settings.config).toContain('name = "Relay \\"A\\""');
    expect(settings.config).toContain('wire_api = "responses"');
    expect(record.model).toBe("gpt-6.1");
    // No model: no model line, the CLI's own default applies.
    const bare = buildChannelRecord(link({ engine: "codex" }));
    expect((bare.settingsConfig as { config: string }).config).not.toMatch(/^model =/m);
  });
});

describe("channelContext", () => {
  const config = {
    claude: {
      providers: { abc: { name: "my relay ", baseUrl: "https://old.example.com" }, def: { name: "Other" } },
      current: "def",
    },
    kimi: { providers: {}, current: "__disabled__" },
  } as unknown as CliConfig;

  it("finds a channel of the same name, ignoring case and spaces around it", () => {
    expect(channelContext(config, link())).toEqual({
      sameName: { id: "abc", name: "my relay", baseUrl: "https://old.example.com", current: false },
      engineDisabled: false,
    });
    expect(channelContext(config, link({ name: "other" })).sameName).toMatchObject({ id: "def", current: true });
    expect(channelContext(config, link({ name: "New" })).sameName).toBeNull();
  });

  it("reports an engine switched off in settings", () => {
    expect(channelContext(config, link({ engine: "kimi" })).engineDisabled).toBe(true);
    expect(channelContext(null, link())).toEqual({ sameName: null, engineDisabled: false });
  });
});
