import type { TFunction } from "i18next";
import { ipc, type NetworkCheckResult } from "@/lib/ipc";
import { formatFileSize } from "@/utils/image-meta";
import { parseDraftSessionKey } from "./persistence";

/**
 * 网络检查 of a stalled turn (store/stall-watch.ts): once a run has waited on
 * the model for `STALL_WARN_MS` with no data, the watchdog asks the desktop
 * host (src-tauri/src/network_check.rs) whether it can still reach the
 * session's channel through the proxy the engine CLIs inherit. The result
 * turns "可能是网络或上游问题" into a specific finding in the tail indicator
 * and in the auto-stop notice.
 *
 * One check per quiet spell (keyed by the spell's `since`); the indicator's
 * 重新检查 runs another for the same spell. Kept per session key at module
 * level, read by the indicator on its own clock, like the live output meter.
 */

export interface StallNetworkCheck {
  /** The quiet spell (its stall `since`) this check belongs to. */
  since: number;
  status: "checking" | "done";
  /** The host's answer; null while checking or when the check itself failed. */
  result: NetworkCheckResult | null;
}

const checks = new Map<string, StallNetworkCheck>();
/** Bumped per started check: a slower, older answer must not overwrite a newer one. */
let generation = 0;
const generations = new Map<string, number>();

/** Engine of a session key (`engine/sessionId` or `new:engine:path`); "" when unknown. */
export function engineOfKey(key: string): string {
  const draft = parseDraftSessionKey(key);
  if (draft) return draft.engine;
  const slash = key.indexOf("/");
  return slash > 0 ? key.slice(0, slash) : "";
}

/** The check for session `key`'s quiet spell `since`; undefined when none ran for it. */
export function networkCheckFor(key: string, since?: number): StallNetworkCheck | undefined {
  const check = checks.get(key);
  if (!check || (since !== undefined && check.since !== since)) return undefined;
  return check;
}

/**
 * Check the network for session `key`'s quiet spell `since`. A check already
 * run (or running) for the same spell is reused unless `force` (重新检查).
 * `providerId` is the channel the turn was sent with (null = the engine's
 * current one, which the host resolves exactly like a send).
 */
export function startNetworkCheck(
  key: string,
  since: number,
  providerId: string | null,
  force = false,
): void {
  const existing = checks.get(key);
  if (existing && existing.since === since && (existing.status === "checking" || !force)) return;
  const engine = engineOfKey(key);
  if (!engine) return;
  const mine = ++generation;
  generations.set(key, mine);
  checks.set(key, { since, status: "checking", result: null });
  const settle = (result: NetworkCheckResult | null) => {
    if (generations.get(key) !== mine) return;
    checks.set(key, { since, status: "done", result });
  };
  // A check must never get in the way of the stop it informs: a synchronous
  // throw from the bridge counts as a failed check, like a rejected one.
  let pending: Promise<NetworkCheckResult>;
  try {
    pending = ipc.networkCheck(engine, providerId);
  } catch (error) {
    pending = Promise.reject(error);
  }
  void pending.then(settle, (error: unknown) => {
    console.warn("[chat] network check failed", error);
    settle(null);
  });
}

/** Forget session `key`'s check (its turn ended). */
export function dropNetworkCheck(key: string): void {
  checks.delete(key);
  generations.delete(key);
}

/** Session keys with a check on record. */
export function networkCheckKeys(): string[] {
  return [...checks.keys()];
}

/** Test hook. */
export function resetStallNetwork(): void {
  checks.clear();
  generations.clear();
}

export interface NetworkFinding {
  /** Short words for the tail indicator; null = nothing specific to say. */
  short: string | null;
  /** Full sentence for the hint and the auto-stop notice. */
  detail: string;
}

/** What a finished check says, in the user's words: always about the request
 *  address; the proxy only as the route, or as the reason when it is down.
 *  Reachable says nothing about the turn itself — the check sends next to
 *  nothing — so for a turn that sends a lot (`largeRequest`, in bytes) that is
 *  named instead. */
export function describeNetworkCheck(
  result: NetworkCheckResult | null,
  t: TFunction,
  largeRequest: number | null = null,
): NetworkFinding {
  if (!result) {
    return { short: null, detail: t("chat.netCheckIncomplete") };
  }
  const target = result.target ?? "";
  const proxy = result.proxy ?? "";
  const detail = result.detail ?? "";
  const source = result.targetSource ? t(`chat.netCheckSource.${result.targetSource}`) : "";
  const via = proxy ? t("chat.netCheckVia", { proxy }) : "";
  const params = { target, proxy, detail, source, via };
  switch (result.outcome) {
    case "ok": {
      const size = largeRequest === null ? "" : formatFileSize(largeRequest);
      const note = size ? t("chat.netCheckOkLarge", { size }) : t("chat.netCheckOkSmall");
      return {
        short: size
          ? t("chat.netCheckOkShortLarge", { target, size })
          : t("chat.netCheckOkShort", params),
        detail:
          result.status === null
            ? t("chat.netCheckOkSocks", { ...params, note, ms: result.elapsedMs ?? 0 })
            : t("chat.netCheckOk", { ...params, note, status: result.status, ms: result.elapsedMs ?? 0 }),
      };
    }
    case "unknown_target":
      return { short: null, detail: t("chat.netCheckUnknownTarget") };
    case "proxy_unreachable":
      return target
        ? { short: t("chat.netCheckProxyDownShort", params), detail: t("chat.netCheckProxyDown", params) }
        : {
            short: t("chat.netCheckProxyDownNoTargetShort", params),
            detail: t("chat.netCheckProxyDownNoTarget", params),
          };
    case "dns":
      return { short: t("chat.netCheckDnsShort", params), detail: t("chat.netCheckDns", params) };
    case "tls":
      return { short: t("chat.netCheckTlsShort", params), detail: t("chat.netCheckTls", params) };
    case "timeout":
      return { short: t("chat.netCheckTimeoutShort", params), detail: t("chat.netCheckTimeout", params) };
    case "connect":
      return {
        short: t("chat.netCheckConnectShort", params),
        // A proxy that is up but cannot reach the address gets said so plainly.
        detail: t(proxy ? "chat.netCheckConnectViaProxy" : "chat.netCheckConnect", params),
      };
    default:
      return { short: null, detail: t("chat.netCheckError", params) };
  }
}
