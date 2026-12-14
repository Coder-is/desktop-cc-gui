/** composer CLI 菜单选项过滤(纯函数便于单测):
 *  - 关闭的引擎不出现;
 *  - 未安装(本机探针 available=false)的引擎不出现;
 *  - 接管工作区(allowedEngines 非 null,由 workspace-ui 桥提供)只留列表内
 *    的 CLI,可用态按列表内与否,不按本机 `command -v`。 */
import { workspaceAllowedEngines } from "../workspace-ui-bridge";
import type { EngineInfo } from "@/lib/ipc";
import { orderByStoredKeys } from "@/lib/cli-nav-order";
import type { EngineLifecycle } from "@/components/application/ai-chat/cli-menu";

export interface EngineOption {
  id: string;
  label: string;
  available: boolean;
  disabled: boolean;
  disabledReason: string;
  /** Install / update prompt (see CliMenu). */
  lifecycle?: EngineLifecycle;
}

export function filterEngineOptions(
  engines: EngineInfo[],
  allowedEngines: string[] | null,
  t: (key: string) => string,
): EngineOption[] {
  const allowed = allowedEngines === null ? null : new Set(allowedEngines);
  return engines.flatMap((e) => {
    if (!e.enabled) return [];
    if (allowed && !allowed.has(e.id)) return [];
    const delegated = allowed !== null;
    if (!delegated && !e.available) return [];
    return [
      {
        id: e.id,
        label: t(`settings.engines.${e.id}`),
        available: delegated || e.available,
        disabled: false,
        disabledReason: t("chat.engineNotInstalled"),
      },
    ];
  });
}

/** Picker order follows the settings CLI 管理 rail's drag order (same
 *  localStorage list, keyed "cli:<engineId>"); engines missing from the
 *  stored list keep their registry order at the end. */
export function orderEngineOptions(
  options: EngineOption[],
  cliNavOrder: string[],
): EngineOption[] {
  return orderByStoredKeys(
    options.map((option) => ({ key: `cli:${option.id}`, option })),
    cliNavOrder,
  ).map((entry) => entry.option);
}

/** Composer menu only (never the tab/send choice — see filterEngineOptions):
 *  installed engines with an update carry it, and the not-installed CLIs that
 *  have an install prompt (`lifecycle` holds them, Claude Code / Codex) are
 *  appended as install rows. Workspaces whose engines are delegated to a
 *  remote host (`allowedEngines` set) get no install rows: installing here
 *  would not change what that host runs. */
export function withCliLifecycle(
  options: EngineOption[],
  engines: EngineInfo[],
  lifecycle: Record<string, EngineLifecycle & { kind: "install" | "update" }>,
  allowedEngines: string[] | null,
  t: (key: string) => string,
): EngineOption[] {
  const withUpdates = options.map((option) => {
    const state = lifecycle[option.id];
    return state?.kind === "update" ? { ...option, lifecycle: state } : option;
  });
  if (allowedEngines !== null) return withUpdates;
  const listed = new Set(withUpdates.map((option) => option.id));
  const installRows = engines.flatMap((engine) => {
    const state = lifecycle[engine.id];
    if (state?.kind !== "install" || listed.has(engine.id)) return [];
    return [
      {
        id: engine.id,
        label: t(`settings.engines.${engine.id}`),
        available: false,
        // Not `disabled`: the row is the way in to installing it.
        disabled: false,
        disabledReason: t("chat.engineNotInstalled"),
        lifecycle: state,
      },
    ];
  });
  return [...withUpdates, ...installRows];
}

export function workspaceEngineOptions(
  engines: EngineInfo[],
  workspacePath: string,
  t: (key: string) => string,
): EngineOption[] {
  return filterEngineOptions(engines, workspaceAllowedEngines(workspacePath), t);
}
