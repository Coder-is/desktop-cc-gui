import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { ipc, type CliConfig, type OfficialConfigDraft } from "@/lib/ipc";
import { newId } from "@/lib/id";
import {
  PSEUDO_DISABLED,
  PSEUDO_LOCAL,
  notifyCliConfigChanged,
  providerEntries,
  stripConventionEnv,
  type EngineId,
  type ProviderEntry,
} from "./providers";
import type { ProviderFormValue } from "./ProviderDialog";
import { errorText } from "@/lib/errors";
/** Add (no entry) or edit (with entry) dialog state. */
type DialogState = { entry?: ProviderEntry } | null;

export interface CliConfigState {
  t: TFunction;
  config: CliConfig | null;
  engine: EngineId;
  error: string | null;
  busy: boolean;
  dialog: DialogState;
  setDialog: Dispatch<SetStateAction<DialogState>>;
  pendingDelete: ProviderEntry | null;
  setPendingDelete: Dispatch<SetStateAction<ProviderEntry | null>>;
  /** 官方配置 edit dialog open state (claude/codex/kimi/grok only). */
  officialEditing: boolean;
  setOfficialEditing: Dispatch<SetStateAction<boolean>>;
  /** Save the edited official files; returns the error message (dialog
   *  stays open) or null on success (dialog closed). Backend re-validates. */
  saveOfficialConfig: (files: OfficialConfigDraft[]) => Promise<string | null>;
  currentId: string;
  enabled: boolean;
  entries: ProviderEntry[];
  officialActive: boolean;
  mutate: <T>(fn: () => Promise<T>) => Promise<T | undefined>;
  activate: (id: string) => void;
  saveProvider: (value: ProviderFormValue) => void;
  confirmDelete: () => void;
}

/**
 * State + mutation funnel for CliConfigSection.
 *
 * Semantics (single source of truth is the backend's single `current`):
 *   - Each row carries a Switch showing whether it is current; flipping a
 *     switch on makes that channel current (single-select, radio-style).
 *     Flipping the current custom channel off falls back to 官方配置; the
 *     官方配置 switch can only be turned on, never off.
 *   - 停用 is a per-CLI state (the enable switch), not a channel row.
 *   - 官方配置 is the built-in fallback (the CLI's own config file) and
 *     sits directly below the enable switch, inside the disabled-overlay
 *     wrapper.
 */
export function useCliConfig(engine: EngineId): CliConfigState {
  const { t } = useTranslation();
  const [config, setConfig] = useState<CliConfig | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [dialog, setDialog] = useState<DialogState>(null);
  const [pendingDelete, setPendingDelete] = useState<ProviderEntry | null>(null);
  const [officialEditing, setOfficialEditing] = useState(false);
  useEffect(() => {
    let cancelled = false;
    ipc
      .getCliConfig()
      .then((c) => {
        if (!cancelled) setConfig(c);
      })
      .catch((e) => {
        if (!cancelled) setError(errorText(e));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Mutations go through one funnel: run → tell the chat tree → re-read.
  // Re-reading after each write keeps the UI on the backend's persisted
  // state (map order, current) instead of drifting on optimistic copies.
  const mutate = useCallback(async <T,>(fn: () => Promise<T>): Promise<T | undefined> => {
    setBusy(true);
    try {
      const result = await fn();
      notifyCliConfigChanged();
      setConfig(await ipc.getCliConfig());
      setError(null);
      return result;
    } catch (e) {
      setError(errorText(e));
      return undefined;
    } finally {
      setBusy(false);
    }
  }, []);

  const section = config?.[engine];
  // Unset current uses the CLI's own configuration without a channel overlay.
  const currentId = section?.current || PSEUDO_LOCAL;
  const enabled = currentId !== PSEUDO_DISABLED;
  const entries = useMemo(() => providerEntries(engine, section), [engine, section]);

  const activate = (id: string) => {
    if (id !== currentId) void mutate(() => ipc.setCurrentProvider(engine, id));
  };

  const saveProvider = (value: ProviderFormValue) => {
    const rawObj =
      dialog?.entry?.raw && typeof dialog.entry.raw === "object"
        ? (dialog.entry.raw as Record<string, unknown>)
        : {};
    let next: Record<string, unknown>;
    if (engine === "claude" || engine === "codex") {
      // The claude/codex dialogs own env/settingsConfig outright (JSON and
      // TOML editors); unknown top-level keys (source, customModels, …)
      // survive.
      next = { ...rawObj };
      for (const key of ["name", "remark", "baseUrl", "apiKey", "model", "settingsConfig", "env"]) {
        delete next[key];
      }
    } else {
      // stripConventionEnv keeps unknown fields (source, customModels, …), so
      // an edit never drops keys the form doesn't own.
      next = dialog?.entry ? stripConventionEnv(engine, rawObj) : {};
    }
    const put = (key: string, val: string) => {
      const trimmed = val.trim();
      if (trimmed) next[key] = trimmed;
    };
    put("name", value.name);
    put("remark", value.remark);
    put("baseUrl", value.baseUrl);
    put("apiKey", value.apiKey);
    if (engine === "claude") {
      // The JSON editor is the source of truth for env; the flat `model`
      // field is migrated into it (ANTHROPIC_MODEL) at dialog open.
      try {
        const parsed: unknown = JSON.parse(value.settingsJson || "{}");
        if (parsed && typeof parsed === "object" && Object.keys(parsed).length > 0) {
          next.settingsConfig = parsed;
        }
      } catch {
        // The dialog blocks submit on invalid JSON.
      }
    } else if (engine === "codex") {
      put("model", value.model);
      // The TOML/auth editors own settingsConfig.config/auth; any other
      // settingsConfig keys survive.
      const sc: Record<string, unknown> = {};
      const prevSc = rawObj.settingsConfig;
      if (prevSc && typeof prevSc === "object") {
        for (const [k, v] of Object.entries(prevSc)) {
          if (k !== "config" && k !== "auth") sc[k] = v;
        }
      }
      if (value.configToml.trim()) sc.config = value.configToml.trim();
      if (value.authJson.trim()) {
        try {
          sc.auth = JSON.parse(value.authJson);
        } catch {
          // The dialog blocks submit on invalid JSON.
        }
      }
      if (Object.keys(sc).length > 0) next.settingsConfig = sc;
    } else {
      put("model", value.model);
    }
    const id = dialog?.entry?.id ?? newId();
    setDialog(null);
    void mutate(() => ipc.upsertProvider(engine, id, next));
  };

  const confirmDelete = () => {
    if (!pendingDelete) return;
    const id = pendingDelete.id;
    setPendingDelete(null);
    void mutate(() => ipc.deleteProvider(engine, id));
  };

  const officialActive = currentId === PSEUDO_LOCAL;

  const saveOfficialConfig = useCallback(
    async (files: OfficialConfigDraft[]): Promise<string | null> => {
      setBusy(true);
      try {
        await ipc.officialConfigWrite(engine, files);
        setOfficialEditing(false);
        return null;
      } catch (e) {
        return errorText(e);
      } finally {
        setBusy(false);
      }
    },
    [engine],
  );

  return {
    t,
    config,
    engine,
    error,
    busy,
    dialog,
    setDialog,
    pendingDelete,
    setPendingDelete,
    officialEditing,
    setOfficialEditing,
    saveOfficialConfig,
    currentId,
    enabled,
    entries,
    officialActive,
    mutate,
    activate,
    saveProvider,
    confirmDelete,
  };
}
