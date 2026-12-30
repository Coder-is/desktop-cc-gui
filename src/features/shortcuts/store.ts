import { create } from "zustand";
import { ipc } from "@/lib/ipc";
import { shortcutActions, type ShortcutSettingKey } from "./actions";

/**
 * 快捷键设置的运行时镜像：dispatcher 在 keydown 热路径上同步读它，
 * 不能每次按键都 await getAppSettings。初始为空对象 → resolveShortcut
 * 回退默认键位，设置加载完成后热更新。
 */

interface ShortcutsState {
  values: Partial<Record<ShortcutSettingKey, string | null>>;
  reload: () => Promise<void>;
  /** 快捷键指南弹窗开关（命令面板 builtin:openShortcutsGuide 触发）。 */
  guideOpen: boolean;
  setGuideOpen: (open: boolean) => void;
}

export const useShortcutsStore = create<ShortcutsState>((set) => ({
  values: {},
  guideOpen: false,
  setGuideOpen: (open) => set({ guideOpen: open }),
  reload: async () => {
    const settings = await ipc.getAppSettings();
    set({
      // Every action of the table: one left out here would ignore what the
      // settings page saved for it.
      values: Object.fromEntries(
        shortcutActions.map(({ setting }) => [setting, settings[setting]]),
      ),
    });
  },
}));
