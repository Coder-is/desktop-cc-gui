import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/lib/i18n";
import type { NetworkCheckResult } from "@/lib/ipc";
import {
  describeNetworkCheck,
  dropNetworkCheck,
  engineOfKey,
  networkCheckFor,
  resetStallNetwork,
  startNetworkCheck,
} from "./stall-network";

const networkCheck = vi.hoisted(() => vi.fn());
vi.mock("@/lib/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ipc")>()),
  ipc: { networkCheck },
}));

const KEY = "claude/s-1";

function result(patch: Partial<NetworkCheckResult>): NetworkCheckResult {
  return {
    outcome: "ok",
    target: "relay.example.com",
    targetSource: "channel",
    proxy: null,
    proxyReachable: null,
    status: 401,
    elapsedMs: 230,
    detail: null,
    ...patch,
  };
}

beforeEach(async () => {
  await i18n.changeLanguage("zh");
  resetStallNetwork();
  networkCheck.mockReset().mockResolvedValue(result({}));
});

afterEach(() => {
  resetStallNetwork();
});

describe("engineOfKey", () => {
  it("reads the engine of native and pending session keys", () => {
    expect(engineOfKey("claude/abc")).toBe("claude");
    expect(engineOfKey("new:codex:D:\\work\\ccpl")).toBe("codex");
    expect(engineOfKey("")).toBe("");
  });
});

describe("startNetworkCheck", () => {
  it("runs one check per quiet spell and keeps its answer", async () => {
    startNetworkCheck(KEY, 1000, "relay-a");
    expect(networkCheckFor(KEY, 1000)?.status).toBe("checking");
    startNetworkCheck(KEY, 1000, "relay-a");
    await vi.waitFor(() => expect(networkCheckFor(KEY, 1000)?.status).toBe("done"));
    expect(networkCheck).toHaveBeenCalledTimes(1);
    expect(networkCheck).toHaveBeenCalledWith("claude", "relay-a");
    expect(networkCheckFor(KEY, 1000)?.result?.outcome).toBe("ok");
    // Another spell is a different check; the old one is not its answer.
    expect(networkCheckFor(KEY, 2000)).toBeUndefined();
  });

  it("checks again only when asked (重新检查), never while one runs", async () => {
    startNetworkCheck(KEY, 1000, null);
    startNetworkCheck(KEY, 1000, null, true);
    expect(networkCheck).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(networkCheckFor(KEY)?.status).toBe("done"));
    startNetworkCheck(KEY, 1000, null, true);
    expect(networkCheck).toHaveBeenCalledTimes(2);
    expect(networkCheckFor(KEY)?.status).toBe("checking");
  });

  it("lets a newer check win over a slower older answer", async () => {
    let answerOld: (value: NetworkCheckResult) => void = () => {};
    networkCheck.mockImplementationOnce(() => new Promise((resolve) => (answerOld = resolve)));
    startNetworkCheck(KEY, 1000, null);
    startNetworkCheck(KEY, 2000, null);
    await vi.waitFor(() => expect(networkCheckFor(KEY, 2000)?.status).toBe("done"));
    answerOld(result({ outcome: "timeout" }));
    await Promise.resolve();
    expect(networkCheckFor(KEY)?.since).toBe(2000);
    expect(networkCheckFor(KEY)?.result?.outcome).toBe("ok");
  });

  it("treats a failing bridge as an unfinished check", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    networkCheck.mockImplementationOnce(() => {
      throw new Error("no bridge");
    });
    startNetworkCheck(KEY, 1000, null);
    await vi.waitFor(() => expect(networkCheckFor(KEY)?.status).toBe("done"));
    expect(networkCheckFor(KEY)?.result).toBeNull();
  });

  it("skips keys it cannot tell the engine of, and forgets dropped sessions", async () => {
    startNetworkCheck("garbage", 1000, null);
    expect(networkCheck).not.toHaveBeenCalled();
    startNetworkCheck(KEY, 1000, null);
    dropNetworkCheck(KEY);
    expect(networkCheckFor(KEY)).toBeUndefined();
  });
});

describe("describeNetworkCheck", () => {
  const t = i18n.t.bind(i18n);

  it("names the request address first, and does not blame the upstream for a check that sends next to nothing", () => {
    expect(describeNetworkCheck(result({}), t)).toEqual({
      short: "能连上 relay.example.com，还没收到回复",
      detail: "能连上 relay.example.com（渠道地址，HTTP 401，230 毫秒）：本机到请求地址是通的。检查只发了一个很小的请求，看不出这一轮的内容有没有传完、上游有没有开始处理；一直这样可以重试或换个渠道。",
    });
    expect(describeNetworkCheck(result({ proxy: "http://127.0.0.1:7890" }), t).detail).toContain(
      "（渠道地址，HTTP 401，230 毫秒，经代理 http://127.0.0.1:7890）",
    );
    expect(
      describeNetworkCheck(result({ proxy: "socks5h://127.0.0.1:7891", status: null }), t).detail,
    ).toContain("经代理 socks5h://127.0.0.1:7891 能连上 relay.example.com（渠道地址，230 毫秒）");
  });

  it("names the size of a large request, which may still be on its way", () => {
    const large = 28.1 * 1024 * 1024;
    expect(describeNetworkCheck(result({}), t, large)).toEqual({
      short: "能连上 relay.example.com，请求约 28.1 MB，可能还在传",
      detail: "能连上 relay.example.com（渠道地址，HTTP 401，230 毫秒）：本机到请求地址是通的。这次请求约 28.1 MB，网络慢时光传完就要几分钟；压缩对话后会小很多。",
    });
    // An address that cannot be reached is the reason, whatever the size.
    const down = result({ outcome: "timeout", status: null });
    expect(describeNetworkCheck(down, t, large)).toEqual(describeNetworkCheck(down, t));
  });

  it("says where the address came from", () => {
    const from = (targetSource: NetworkCheckResult["targetSource"]) =>
      describeNetworkCheck(result({ targetSource }), t).detail;
    expect(from("cli_config")).toContain("（CLI 配置里的地址，");
    expect(from("env")).toContain("（环境变量里的地址，");
    expect(from("default")).toContain("（CLI 默认地址，");
  });

  it("a proxy that works but cannot reach the address is said plainly", () => {
    const finding = describeNetworkCheck(
      result({ outcome: "connect", proxy: "http://127.0.0.1:7890", proxyReachable: true, status: null, elapsedMs: null, detail: "unsuccessful tunnel" }),
      t,
    );
    expect(finding.short).toBe("连不上 relay.example.com");
    expect(finding.detail).toBe(
      "代理 http://127.0.0.1:7890 能用，但经它连不上请求地址 relay.example.com（渠道地址）：unsuccessful tunnel。问题在代理到这个地址的这一段（代理线路或目标服务）。",
    );
    const direct = describeNetworkCheck(result({ outcome: "connect", status: null, elapsedMs: null, detail: "connection refused" }), t);
    expect(direct.detail).toBe("连不上请求地址 relay.example.com（渠道地址）：connection refused。");
  });

  it("a dead proxy is named as the reason the address is unreachable", () => {
    const finding = describeNetworkCheck(
      result({ outcome: "proxy_unreachable", proxy: "http://127.0.0.1:7890", proxyReachable: false, status: null, elapsedMs: null, detail: "connection refused" }),
      t,
    );
    expect(finding.short).toBe("连不上 relay.example.com：代理 http://127.0.0.1:7890 没有响应");
    expect(finding.detail).toContain("设置 → 网络代理");
    expect(finding.detail).toContain("connection refused");
    const noTarget = describeNetworkCheck(
      result({ outcome: "proxy_unreachable", target: null, targetSource: null, proxy: "http://127.0.0.1:7890", proxyReachable: false, status: null, elapsedMs: null, detail: "refused" }),
      t,
    );
    expect(noTarget.short).toBe("代理 http://127.0.0.1:7890 没有响应");
  });

  it("names the failing step for the address", () => {
    const failing = (outcome: NetworkCheckResult["outcome"]) =>
      describeNetworkCheck(result({ outcome, status: null, elapsedMs: null, detail: "x" }), t).short;
    expect(failing("dns")).toBe("解析不了 relay.example.com");
    expect(failing("connect")).toBe("连不上 relay.example.com");
    expect(failing("tls")).toBe("relay.example.com 加密连接失败");
    expect(failing("timeout")).toBe("relay.example.com 没有响应");
    expect(failing("error")).toBeNull();
  });

  it("never offers a working proxy as the answer when the address is unknown", () => {
    const unknown = { outcome: "unknown_target", target: null, targetSource: null, status: null } as const;
    const direct = describeNetworkCheck(result(unknown), t);
    expect(direct.short).toBeNull();
    expect(direct.detail).toContain("看不出这个会话请求的地址");
    const proxied = describeNetworkCheck(result({ ...unknown, proxy: "http://127.0.0.1:7890", proxyReachable: true }), t);
    expect(proxied).toEqual(direct);
  });

  it("an unfinished check says so", () => {
    expect(describeNetworkCheck(null, t)).toEqual({ short: null, detail: "网络检查没有完成。" });
  });
});
