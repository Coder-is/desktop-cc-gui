import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ModelOption } from "@/components/application/ai-chat/cli-menu";
import type { ChannelOption } from "@/components/application/ai-chat/engine-model-panel";
import { ipc, type CliConfig, type EngineCatalog, type EngineInfo } from "@/lib/ipc";
import { CLI_DISPLAY_NAMES } from "@/components/foundations/icons/engine-brands";
import { useCliVersionStatuses } from "@/features/settings/useCliVersionStatus";
import {
  CLI_CONFIG_CHANGED_EVENT,
  isPseudoProvider,
  providerEntries,
  providerExtraModels,
  providerFamilyModels,
  providerModel,
  PSEUDO_LOCAL,
  type EngineId,
} from "@/features/settings/providers";

// Stable fallbacks: a fresh `{}` per render would re-run every effect and
// memo keyed on `catalogs`/`pending` below.
const EMPTY_CATALOGS: Record<string, EngineCatalog> = {};
const EMPTY_PENDING: Record<string, true> = {};

/** Probe identity: an engine whose availability flips (CLI installed or
 *  removed) is worth one fresh probe even in the same workspace. */
const probeKey = (engine: EngineInfo) => `${engine.id}:${engine.available ? 1 : 0}`;

/** A local catalog older than this is fetched again when its engine's model
 *  list is shown (see `refreshIfStale`). The CLIs' own lists change without
 *  any app change — Codex pulls the account's model list from OpenAI, so a new
 *  GPT model shows up there one day — while the picker only probed once per
 *  session: an app left running kept yesterday's list until a restart. */
export const CATALOG_STALE_MS = 10 * 60 * 1000;

/** What the composer's model picker consumes from [`useEngineModels`]. */
export interface EngineModelsState {
  catalogs: Record<string, EngineCatalog>;
  modelsByEngine: Record<string, ModelOption[]>;
  channelsByEngine: Record<string, ChannelOption[]>;
  refresh: () => Promise<void>;
  /** The engine's model list is being shown (its model panel opened): fetch
   *  its local catalog again in the background when the one on hand is older
   *  than {@link CATALOG_STALE_MS}. Nothing happens for a fresh or in-flight
   *  one, or in a remote (WSL) workspace. */
  refreshIfStale: (engineId: string) => void;
  pendingEngines: Record<string, true>;
}

/** Provider configs and per-engine model catalogs feeding the CLI menu's
 * per-engine model flyouts, plus the pin effect that repairs unset or stale
 * stored model picks. */

/** Raw record of a channel. `channelId` empty → engine `section.current`. */
function channelRaw(
  engineId: string,
  cliConfig: CliConfig | null,
  channelId?: string,
): unknown {
  const section = cliConfig?.[engineId as EngineId];
  const id = (channelId || section?.current || "").trim();
  if (!id || isPseudoProvider(id)) return undefined;
  return section?.providers?.[id];
}

function configuredModel(
  engineId: string,
  cliConfig: CliConfig | null,
  channelId?: string,
): string {
  const raw = channelRaw(engineId, cliConfig, channelId);
  return raw ? providerModel(engineId as EngineId, raw).trim() : "";
}

/** Catalog ids can be `provider/model` composites (DSH's session/modelCatalog
 *  flattens to them) while the channel's configured model is stored bare —
 *  the same model then listed twice: once raw, once catalogued. Resolve a
 *  bare id to its unique composite catalog entry so the two collapse into
 *  one row. */
function resolveCompositeId(id: string, catalogIds: string[]): string {
  if (!id || id.includes("/")) return id;
  const matches = catalogIds.filter((cid) => cid.endsWith(`/${id}`));
  return matches.length === 1 ? matches[0] : id;
}

export function useEngineModels(
  engines: EngineInfo[],
  models: Record<string, string>,
  pinModels: (updates: Record<string, string>, persist?: boolean) => Promise<void>,
  /** Session-resolved channel per engine; falls back to `section.current`. */
  providers: Record<string, string> = {},
  workspacePath?: string,
): EngineModelsState {
  const { t } = useTranslation();
  // Installed CLI versions (cliLifecycle.ts): a model the CLI doesn't list
  // while a newer CLI exists gets a "needs a CLI update" line.
  const cliStatuses = useCliVersionStatuses();
  const [cliConfig, setCliConfig] = useState<CliConfig | null>(null);
  // A catalog is a property of the *context*, not of every workspace: the
  // backend answers from the local CLIs unless the workspace is a remote one
  // (a WSL distro's CLIs answer differently), so all local workspaces share
  // one catalog while each remote workspace carries its own. Caching per
  // workspace instead made refresh act on the active workspace alone — every
  // other (already cached) workspace kept serving its stale list until the
  // user refreshed it there too.
  const [localCatalogs, setLocalCatalogs] = useState<Record<string, EngineCatalog>>(
    {},
  );
  const [remoteCatalogsByWs, setRemoteCatalogsByWs] = useState<
    Record<string, Record<string, EngineCatalog>>
  >({});
  // Which context a workspace's probes answered from. Until a workspace has
  // answered once it stays unresolved and gets probed (its context cannot be
  // guessed from the shared local bucket).
  const [contextByWs, setContextByWs] = useState<Record<string, "local" | "remote">>(
    {},
  );
  const wsKey = workspacePath ?? "";
  // Engine-level custom models (设置 → CLI → 自定义模型): user-added ids
  // merged into the picker next to the CLI's catalog.
  const [customModels, setCustomModels] = useState<Record<string, string[]>>({});
  // Engines whose catalog probe is still in flight: the picker shows whatever
  // it already knows (usually just the configured model) until it lands, so
  // the panel needs to say "still loading" instead of looking truncated.
  const [pendingByWs, setPendingByWs] = useState<Record<string, Record<string, true>>>({});
  // Probes already dispatched, keyed by workspace — see the probe effect.
  const probedByWs = useRef<Record<string, Set<string>>>({});
  // When each engine's shared local catalog landed: `refreshIfStale` re-asks
  // one once it is older than CATALOG_STALE_MS. Remote (WSL) catalogs are not
  // re-asked on their own (see refreshIfStale), so they need no timestamp.
  const localFetchedAt = useRef<Record<string, number>>({});

  // Provider configs feed the model picker's per-engine model lists.
  useEffect(() => {
    ipc.getCliConfig().then(setCliConfig).catch(() => {});
  }, []);
  // The settings CLI page mutates provider config and custom models outside
  // this tree; refetch so the picker tracks both immediately.
  useEffect(() => {
    const reload = () => {
      ipc.getCliConfig().then(setCliConfig).catch(() => {});
      ipc
        .getAppSettings()
        .then((s) => setCustomModels(s.customModels ?? {}))
        .catch(() => {});
    };
    reload();
    window.addEventListener(CLI_CONFIG_CHANGED_EVENT, reload);
    return () => window.removeEventListener(CLI_CONFIG_CHANGED_EVENT, reload);
  }, []);
  // Catalog for the active workspace. Until the workspace's context is known
  // the shared local catalog proves nothing about it (it may be a remote one),
  // so the picker starts empty there and fills as the workspace's probes land.
  const context = wsKey === "" ? "local" : contextByWs[wsKey];
  const catalogs =
    context === "remote"
      ? (remoteCatalogsByWs[wsKey] ?? EMPTY_CATALOGS)
      : context === "local"
        ? localCatalogs
        : EMPTY_CATALOGS;
  const pending = pendingByWs[wsKey] ?? EMPTY_PENDING;
  // File one probe answer. A `remote` flag means the answer came from a distro
  // CLI: that workspace is a remote context and keeps its own bucket — which is
  // exactly what stops a distro list from leaking into the shared local one.
  // Everything else is local data for the one catalog every local workspace
  // shares, flag cleared (an engine-derived catalog is blank for a remote
  // workspace by contract, so its flag is local information).
  const applyCatalog = useCallback(
    (engineId: string, ws: string, list: EngineCatalog) => {
      if (list.remote === true && ws !== "") {
        setContextByWs((prev) => (prev[ws] === "remote" ? prev : { ...prev, [ws]: "remote" }));
        setRemoteCatalogsByWs((prev) => ({
          ...prev,
          [ws]: { ...(prev[ws] ?? {}), [engineId]: list },
        }));
        return;
      }
      localFetchedAt.current[engineId] = Date.now();
      if (ws !== "") {
        setContextByWs((prev) => (prev[ws] === "local" ? prev : { ...prev, [ws]: "local" }));
      }
      setLocalCatalogs((prev) => ({
        ...prev,
        [engineId]: list.remote ? { ...list, remote: false } : list,
      }));
    },
    [],
  );
  // Live pending flags, keyed by workspace: the picker shows what it already
  // knows (usually just the configured model) until a probe lands, so the panel
  // says "still loading" instead of looking truncated. Both directions go
  // through here so a probe's start and settle can never disagree (a set flag
  // replaced rather than merged would outlive its probe).
  const markPending = useCallback(
    (ws: string, engineId: string, running: boolean) =>
      setPendingByWs((prev) => {
        const bucket = prev[ws] ?? {};
        if (running === (engineId in bucket)) return prev;
        const next = { ...bucket };
        if (running) next[engineId] = true;
        else delete next[engineId];
        return { ...prev, [ws]: next };
      }),
    [],
  );
  // Model catalogs for every engine (pi/omp probe their CLI; others return
  // empty and fall back to provider-config models below). The CLI menu's
  // per-engine model flyouts all read from this map. `force` skips the
  // backend's short-lived catalog cache (a re-check that must see the CLI's
  // current answer, not the one cached a minute ago). `ws` is the active
  // workspace unless a local-only re-check names the shared local context ("").
  const probeCatalog = useCallback(
    (engineId: string, force = false, ws = wsKey) => {
      markPending(ws, engineId, true);
      return ipc
        .listEngineModels(engineId, ws || undefined, force || undefined)
        .then((list) => applyCatalog(engineId, ws, list))
        .catch(() => {})
        .finally(() => markPending(ws, engineId, false));
    },
    [wsKey, applyCatalog, markPending],
  );
  useEffect(() => {
    // One probe per engine (per workspace, per availability state). A probe
    // that resolves without a catalog — a down DSH host, for instance —
    // must not be re-dispatched by a re-render: with `pending` in the deps
    // the flag leaving the map re-ran this effect and refired the probe, so
    // a dead host got one `session/modelCatalog` call per render (~200/s).
    // Retrying is explicit (`refresh`) or follows an availability flip.
    //
    // 停用 (设置 → CLI 管理) means the engine must not be launched at all:
    // every consumer of these catalogs (the picker, the plugin agent catalog)
    // already hides disabled engines, and the probe itself runs the CLI
    // (`opencode models`, `mcode acp`), so probing one would spawn a process
    // the user turned off. Re-enabling flips `enabled` and the effect picks
    // the engine up — it was never added to `probed`.
    const probed = (probedByWs.current[wsKey] ??= new Set<string>());
    engines
      .filter(
        (engine) =>
          engine.enabled &&
          !(engine.id in catalogs) &&
          !probed.has(probeKey(engine)),
      )
      .forEach((engine) => {
        probed.add(probeKey(engine));
        probeCatalog(engine.id);
      });
  }, [engines, catalogs, wsKey, probeCatalog]);

  // An engine's default channel changed (设置 → CLI, or ccpl sign-in / sync
  // writing a channel): fetch its catalog once more. Some catalogs follow the
  // channel — Antigravity on a Gemini API key channel lists the channel's
  // models, under the official login the local Google account's — and the
  // probe effect above never re-asks an engine it already has. The backend
  // caches per channel mode, so engines whose catalog ignores the channel get
  // their cached answer without respawning the CLI.
  const defaultChannels = useRef<Record<string, string> | null>(null);
  useEffect(() => {
    if (!cliConfig) return;
    const next: Record<string, string> = {};
    for (const engine of engines) {
      next[engine.id] = String(cliConfig[engine.id as EngineId]?.current ?? "").trim();
    }
    const prev = defaultChannels.current;
    defaultChannels.current = next;
    if (!prev) return;
    for (const engine of engines) {
      if (!engine.enabled || !(engine.id in prev) || prev[engine.id] === next[engine.id]) continue;
      // Not probed yet in this context: the probe effect above fetches it.
      if (!(engine.id in catalogs)) continue;
      void probeCatalog(engine.id);
    }
  }, [cliConfig, engines, catalogs, probeCatalog]);

  // A CLI's version changed (installed / updated from the app, or a version
  // probe found a different one): its model list may have changed with it —
  // a new CLI is what lists a new model — so fetch it again, past the backend
  // cache. Unknown → known is not a change (first check of a session). The
  // versions are the local CLIs', so only the shared local catalog is
  // re-asked — through the active workspace when that one is local, so the
  // panel's loading line lands in the bucket the picker reads.
  const seenVersions = useRef<Record<string, string> | null>(null);
  useEffect(() => {
    const next: Record<string, string> = {};
    for (const [engineId, entry] of cliStatuses) {
      const version = entry.status?.localVersion;
      if (version) next[engineId] = version;
    }
    const prev = seenVersions.current;
    seenVersions.current = next;
    if (!prev) return;
    for (const engine of engines) {
      const before = prev[engine.id];
      const after = next[engine.id];
      if (!before || !after || before === after) continue;
      if (!engine.enabled || !(engine.id in localCatalogs)) continue;
      void probeCatalog(engine.id, true, context === "local" ? wsKey : "");
    }
  }, [cliStatuses, engines, localCatalogs, context, wsKey, probeCatalog]);

  const refreshIfStale = useCallback(
    (engineId: string) => {
      // Local catalogs only: a failed re-probe there falls back to the last
      // list the CLI gave, while a WSL distro's catalog has nothing to fall
      // back on and would shrink to the configured model (its refresh button
      // still re-asks it). First-time catalogs are the probe effect's job; one
      // in flight is already on its way.
      if (context !== "local" || !(engineId in catalogs) || engineId in pending) return;
      if (!engines.some((engine) => engine.id === engineId && engine.enabled)) return;
      const fetchedAt = localFetchedAt.current[engineId];
      if (fetchedAt !== undefined && Date.now() - fetchedAt < CATALOG_STALE_MS) return;
      void probeCatalog(engineId, true);
    },
    [catalogs, pending, engines, context, probeCatalog],
  );

  // Per-engine model lists for the CLI menu flyouts: the backend catalog
  // plus the session (or engine-default) channel's configured model — spawn
  // injects that channel's env, including claude; native files stay official.
  const modelsByEngine = useMemo(() => {
    const result: Record<string, ModelOption[]> = {};
    for (const engine of engines) {
      const catalog = catalogs[engine.id]?.models ?? [];
      const catalogIds = catalog.map((m) => m.id);
      const configured = resolveCompositeId(
        configuredModel(engine.id, cliConfig, providers[engine.id]),
        catalogIds,
      );
      const families = providerFamilyModels(
        engine.id,
        channelRaw(engine.id, cliConfig, providers[engine.id]),
      );
      // 渠道模型在前，渠道声明的额外模型（extraModels，比如 ccpl 反重力渠道的其余 Gemini 模型）紧跟其后。
      const providerModels = [
        ...(configured ? [configured] : []),
        ...providerExtraModels(channelRaw(engine.id, cliConfig, providers[engine.id])),
      ];
      const current = resolveCompositeId(models[engine.id]?.trim() ?? "", catalogIds);
      // Remote workspace (WSL distro): local channel/custom models cannot
      // run there — the distro CLI's own list is the entire menu.
      if (catalogs[engine.id]?.remote) {
        result[engine.id] = catalog.map((m) => ({
          id: m.id,
          label: m.name || m.id,
          description: m.description ?? undefined,
          provider: m.provider,
        }));
        continue;
      }
      // Channel model leads (it is what the CLI would run unprompted), the
      // backend catalog follows, then engine-level custom models, and the
      // current-override append last so the selection never vanishes.
      const known = [
        ...new Set([
          ...providerModels,
          ...catalog.map((m) => m.id),
          ...(customModels[engine.id] ?? []),
          ...(current ? [current] : []),
        ]),
      ];
      const byId = new Map(catalog.map((m) => [m.id, m]));
      // A model the CLI's own list doesn't name (added by hand, or picked
      // earlier) while a newer CLI is out: it may well be one this CLI version
      // is too old for — say so before the send fails (gpt-6.3-astra on
      // Codex 0.171 is the case: the newer CLI lists it, the old one rejects it).
      const cliBehind =
        catalog.length > 0 && cliStatuses.get(engine.id)?.status?.updateAvailable === true;
      const channelIds = new Set(providerModels);
      result[engine.id] = known.map((m) => {
        const entry = byId.get(m);
        // The CLI's alias rows (Default/Opus/…) describe the CLI's OWN
        // settings — the official channel's. Under another channel the alias
        // runs that channel's mapped id (spawn injects its env), so the row
        // has to name it; without this the list kept showing the official
        // mapping after a channel switch.
        const mapped = families[m];
        const needsNewerCli = cliBehind && !entry && !mapped && !channelIds.has(m);
        return {
          id: m,
          label: mapped ?? (entry?.name || m),
          description: mapped
            ? // The CLI menu's own row shape ("Custom Opus model"): family is
              // the alias id, capitalized the way the CLI displays it.
              t("chat.customFamilyModel", {
                family: m.charAt(0).toUpperCase() + m.slice(1),
              })
            : needsNewerCli
              ? t("chat.modelNeedsCliUpdate", { engine: CLI_DISPLAY_NAMES[engine.id] ?? engine.id })
              : entry?.description ?? undefined,
          // Channel/override ids keep the "provider/model" shape, so the
          // prefix stands in when the catalog doesn't name the provider.
          provider: entry?.provider ?? (m.includes("/") ? m.slice(0, m.indexOf("/")) : undefined),
        };
      });
    }
    return result;
  }, [engines, cliConfig, catalogs, wsKey, models, customModels, providers, t, cliStatuses]);
  // Selectable ids WITHOUT the current-override append: what the channel,
  // the backend catalog, and the custom model list can actually serve.
  const knownIdsByEngine = useMemo(() => {
    const result: Record<string, Set<string>> = {};
    for (const engine of engines) {
      // Pin/invalidation follows the engine default, not the session channel —
      // opening a session on another channel must not rewrite defaultModels.
      const configured = configuredModel(engine.id, cliConfig);
      const ids = new Set((catalogs[engine.id]?.models ?? []).map((m) => m.id));
      // Remote workspace: only the distro CLI's list is selectable — no
      // local channel/custom ids. Custom ids stay selectable past the
      // authoritative-catalog reset on local workspaces only.
      if (!catalogs[engine.id]?.remote) {
        if (configured) ids.add(configured);
        // 渠道的额外模型也算能用：否则权威目录会把选好的额外模型重置掉。
        for (const id of providerExtraModels(channelRaw(engine.id, cliConfig))) ids.add(id);
        for (const id of customModels[engine.id] ?? []) ids.add(id);
      }
      result[engine.id] = ids;
    }
    return result;
  }, [engines, cliConfig, catalogs, wsKey, customModels]);
  // Official + custom channels for the flyout. Skip the list when the engine
  // has no in-app channels — a lone 官方配置 row is noise.
  const channelsByEngine = useMemo(() => {
    const result: Record<string, ChannelOption[]> = {};
    const official: ChannelOption = {
      id: PSEUDO_LOCAL,
      label: t("settings.cliOfficial"),
    };
    for (const engine of engines) {
      const customs = providerEntries(
        engine.id as EngineId,
        cliConfig?.[engine.id as EngineId],
      ).map((entry) => ({ id: entry.id, label: entry.name }));
      result[engine.id] = customs.length > 0 ? [official, ...customs] : [];
    }
    return result;
  }, [engines, cliConfig, t]);
  // No "default" pseudo entry: an unset selection would hide which model
  // actually runs. Pin it to the first entry — the CLI's effective default.
  // An authoritative catalog also invalidates stale stored picks (leftovers
  // from older, broader catalogs) that the CLI's model flag cannot resolve.
  // All engines' pins are computed first and written in ONE store action:
  useEffect(() => {
    const updates: Record<string, string> = {};
    for (const engine of engines) {
      // Remote catalogs (WSL 发行版) are display-only: `models` is a single
      // global record, so a pin from a distro catalog would (a) put a
      // distro-only id into every local tab's picker and (b) on returning
      // to a local workspace, trip the authoritative-catalog reset below
      // and persist that id over the user's saved default. 远端 catalog
      // 永不触发 pin;用户在远端的模型选择走引擎端 resume,不落地。
      if (catalogs[engine.id]?.remote === true) continue;
      const stored = models[engine.id]?.trim();
      const fallback =
        configuredModel(engine.id, cliConfig) ||
        catalogs[engine.id]?.models[0]?.id ||
        customModels[engine.id]?.[0];
      if (!fallback) continue;
      if (!stored) {
        updates[engine.id] = fallback;
        continue;
      }
      const catalog = catalogs[engine.id];
      if (
        catalog?.authoritative &&
        catalog.models.length > 0 &&
        !knownIdsByEngine[engine.id]?.has(stored)
      ) {
        updates[engine.id] = fallback;
      }
    }
    if (Object.keys(updates).length > 0) void pinModels(updates);
  }, [engines, models, cliConfig, catalogs, wsKey, customModels, knownIdsByEngine, pinModels]);

  // Manual refresh from the flyout: re-read provider configs and re-probe the
  // catalogs. The probe effect skips engines already probed, so settings edits
  // otherwise only land after an app restart. Scope = the active workspace's
  // context plus every remote context already cached: all local workspaces
  // share one catalog, so refreshing any of them covers the rest, while each
  // remote (distro) workspace keeps its own and would otherwise stay stale.
  const refresh = useCallback(async () => {
    await ipc.getCliConfig().then(setCliConfig).catch(() => {});
    // Local context first — probed with the active workspace when that one is
    // local, so the spinner lands in the bucket the picker reads — then every
    // cached remote context, each of which owns its own catalog.
    const targets = [
      context === "remote" ? "" : wsKey,
      ...Object.keys(contextByWs).filter((ws) => contextByWs[ws] === "remote"),
    ];
    // Collect every probe before awaiting: the requests must all be in flight
    // at once. (An await inside the building loops would serialize them.)
    const probes: Promise<void>[] = [];
    for (const ws of targets) {
      // 停用 engines stay out of the refresh too — same reason as the probe
      // effect: the request spawns the CLI, and disabled engines are hidden
      // from everything the flyout shows.
      for (const engine of engines.filter((e) => e.enabled)) {
        markPending(ws, engine.id, true);
        probes.push(
          ipc
            .listEngineModels(engine.id, ws || undefined, true)
            .then((list) => applyCatalog(engine.id, ws, list))
            .catch(() => {
              // A failed probe keeps the stale catalog rather than blanking the
              // flyout.
            })
            .finally(() => markPending(ws, engine.id, false)),
        );
      }
    }
    await Promise.all(probes);
  }, [engines, wsKey, context, applyCatalog, markPending, contextByWs]);

  return {
    catalogs,
    modelsByEngine,
    channelsByEngine,
    refresh,
    refreshIfStale,
    pendingEngines: pending,
  };
}
