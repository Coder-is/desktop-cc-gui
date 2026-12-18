import { lazy, Suspense, useEffect, useState } from "react";
import { LazyMotion, domAnimation } from "motion/react";
import { HashRouter, Route, Routes } from "react-router-dom";
import ChatPage from "@/features/chat/ChatPage";
import { ChatImagePreviewHost } from "@/features/chat/components/ChatImagePreviewHost";
import { CommandPalette } from "@/features/commands/CommandPalette";
import PluginPageHost from "@/features/plugins/manager/PluginPageHost";
import { PluginOverlayHost } from "@/features/plugins/runtime/overlay-host";
import { bindSystemThemeSync, bindThemeChangePersistence } from "@/features/settings/theme";
import { UpdateToast } from "@/features/update/UpdateToast";
import { useUpdateStore } from "@/features/update/store";
import { announceReleaseAfterUpgrade } from "@/features/update/upgrade-announcement";
import { CredentialConsentDialogHost, GrantAccessDialogHost } from "@/components/dialogs";
import { McpProbeConfirmHost } from "@/features/mcp/McpProbeConfirmHost";
import { RoutineBrowserConfirmHost } from "@/features/bot-team/components/RoutineBrowserConfirmHost";
import { startPluginSystem } from "@/features/plugins";
import { CloseConfirmDialogHost } from "@/components/dialogs";
import { installCloseConfirm } from "@/lib/close-confirm";
import { startShortcutRuntime } from "@/features/shortcuts/runtime";
import { startStallWatchdog } from "@/features/chat/stall-watchdog";
import { ShortcutsGuideModal } from "@/features/shortcuts/ShortcutsGuideModal";
import PetOverlayApp from "@/features/pet/PetOverlayApp";
import { PetRuntime } from "@/features/pet/PetRuntime";
import { ipc } from "@/lib/ipc";
import { isWeb } from "@/lib/platform";
import { readStoredBool } from "@/lib/storage";
import { WEB_ACCESS_AUTO_START_KEY } from "@/features/settings/web-access-keys";
import { NativeTitleTooltip } from "@/components/base/tooltip/native-title-tooltip";
import { syncCcplChannels } from "@/features/settings/ccplChannels";
import { CliLifecycleDialogHost } from "@/features/settings/CliLifecycleDialogHost";
import { CliRunToasts } from "@/features/settings/CliRunToasts";
import { DeepLinkHost } from "@/features/deep-link/DeepLinkHost";
import { checkCliVersionsAfterStartup } from "@/features/settings/cliLifecycle";
import { useChatStore } from "@/features/chat/store";

// Settings is a rare route; load it on demand so startup ships less JS.
// Warm the chunk shortly after startup so the first click has no fetch gap.
const loadSettingsPage = () => import("@/features/settings/SettingsPage");
const SettingsPage = lazy(loadSettingsPage);

export default function App() {
  const [overlay, setOverlay] = useState(() => window.location.hash === "#/pet-overlay");
  useEffect(() => {
    const update = () => setOverlay(window.location.hash === "#/pet-overlay");
    window.addEventListener("hashchange", update);
    return () => window.removeEventListener("hashchange", update);
  }, []);
  return (
    <>
      {overlay ? <PetOverlayApp /> : <MainApp />}
      <NativeTitleTooltip />
    </>
  );
}

function MainApp() {
  // Startup theme/language init lives in bootstrap.tsx; only the
  // theme-change listeners (with their own cleanup) are registered here.
  useEffect(() => bindThemeChangePersistence(), []);
  // bindSystemThemeSync keeps a "system" theme following OS color-scheme
  // flips app-wide — this used to live in the settings page, where it only
  // worked while Settings was open.
  useEffect(() => bindSystemThemeSync(), []);
  // Prefetch the settings chunk once startup work has settled.
  useEffect(() => {
    const id = setTimeout(() => void loadSettingsPage(), 2000);
    return () => clearTimeout(id);
  }, []);
  // Plugin system bootstrap: hardening + event bridge + builtin/installed
  // plugin activation. Failures are logged, never fatal to the host UI.
  useEffect(() => startPluginSystem(), []);
  // Intercept the window close button so quitting needs a confirmation.
  useEffect(() => installCloseConfirm(), []);
  // Global keyboard-shortcut runtime: one dispatcher handler binding the
  // configured keys to registered action handlers / palette commands.
  useEffect(() => startShortcutRuntime(), []);
  // A turn waiting on the model with no data for the configured time is
  // stopped (设置 → 通用 → 行为 → 无响应自动停止). App-level so a turn in a
  // background tab or behind a hidden window is watched too.
  useEffect(() => startStallWatchdog(), []);
  // 升级后首启：版本真的前进了就把这次更新的说明开成中心页签（「新版本」标记
  // 直到用户关掉页签；每个版本只宣布一次，见 upgrade-announcement.ts）。
  useEffect(() => {
    void announceReleaseAfterUpgrade();
  }, []);
  // Background update check after startup settles; dev builds skip it so
  // `tauri dev` doesn't nag about the published release being newer.
  useEffect(() => {
    if (import.meta.env.DEV) return;
    const id = setTimeout(() => void useUpdateStore.getState().checkForUpdates(), 3000);
    return () => clearTimeout(id);
  }, []);
  // 已登录 ccpl 账号：启动后问一次服务器令牌现在有哪些分组，把渠道补齐（比如加了反重力分组，
  // Codex 引擎里要出现 Gemini 模型），不用退出重登。账号菜单本身照旧不发网络请求。
  useEffect(() => {
    if (isWeb) return;
    const id = setTimeout(() => {
      void ipc
        .ccplAccountStatus()
        .then((status) => (status.signedIn ? syncCcplChannels(status) : false))
        .catch(() => {});
    }, 2500);
    return () => clearTimeout(id);
  }, []);
  // 已装 CLI 有没有新版：引擎列表出来后过几秒查一次（每个引擎一次 `--version`
  // 加一次 npm 源请求，按顺序跑），结果缓存 6 小时，只查版本号、不下载。输入框
  // 引擎菜单、左下角头像和设置页的红点都读这份结果（cliLifecycle.ts）。
  const enginesReady = useChatStore((s) => s.engines.length > 0);
  useEffect(() => {
    if (isWeb || !enginesReady) return;
    const id = setTimeout(
      () => void checkCliVersionsAfterStartup(useChatStore.getState().engines),
      8000,
    );
    return () => clearTimeout(id);
  }, [enginesReady]);
  // LAN web access autostart: starts the LAN bridge on launch when enabled in
  // settings. The persisted app setting is the source of truth (the backend
  // setup hook reads the same flag); the localStorage key is only a fallback
  // cache for when the settings read fails.
  useEffect(() => {
    if (isWeb) return;
    void ipc
      .getAppSettings()
      .then((s) => {
        const enabled =
          typeof s.webAccessAutoStart === "boolean"
            ? s.webAccessAutoStart
            : readStoredBool(WEB_ACCESS_AUTO_START_KEY, false);
        if (!enabled) return;
        void ipc.webAccessStatus().then((status) => {
          if (!status) {
            void ipc.webAccessStart().catch(() => {});
          }
        });
      })
      .catch(() => {
        if (!readStoredBool(WEB_ACCESS_AUTO_START_KEY, false)) return;
        void ipc.webAccessStatus().then((status) => {
          if (!status) {
            void ipc.webAccessStart().catch(() => {});
          }
        });
      });
  }, []);

  return (
    <LazyMotion features={domAnimation}>
      <HashRouter>
        {/* ChatPage stays mounted on every route; /settings only adds the
            modal overlay on top, so opening/closing settings never rebuilds
            the chat tree. */}
        <ChatPage />
        {/* ⌘K command palette (plan §4.2 #9); a pure projection of
            commandRegistry, mounted once for the whole app. */}
        <CommandPalette />
        <Routes>
          <Route
            path="/settings"
            element={
              <Suspense fallback={null}>
                <SettingsPage />
              </Suspense>
            }
          />
          {/* Plugin overlay pages (plan §4.2 #10); ChatPage stays mounted
              underneath, same as the /settings overlay. */}
          <Route path="/p/:pageId" element={<PluginPageHost />} />
        </Routes>
        {/* Non-modal plugin viewport mounts, independent of the route. */}
        <PluginOverlayHost />
      </HashRouter>
      {/* Floating cards, bottom right: CLI installs in progress (desktop),
          then the app update. z-105 outranks the fullscreen page shells
          (settings / plugin pages, z-100) so a card can be acted on without
          closing them; modals (z-110) stay above — they hide the rest of the
          app from assistive tech, so a card over their backdrop would be
          clickable but unannounced. */}
      <div className="pointer-events-none fixed bottom-4 right-4 z-105 flex w-80 flex-col gap-2 *:pointer-events-auto">
        {!isWeb && <CliRunToasts />}
        <UpdateToast />
      </div>
      <GrantAccessDialogHost />
      <CredentialConsentDialogHost />
      <McpProbeConfirmHost />
      <RoutineBrowserConfirmHost />
      <CloseConfirmDialogHost />
      {/* Pictures the transcript names open here, over the conversation. */}
      <ChatImagePreviewHost />
      {/* CLI install / update dialog opened from the composer menu, the
          first-run banner and the session error banner. */}
      {!isWeb && <CliLifecycleDialogHost />}
      {/* ccgui:// links opened in a browser: one confirmation at a time;
          the queue lives in the desktop backend, web clients never see it. */}
      {!isWeb && <DeepLinkHost />}
      <ShortcutsGuideModal />
      <PetRuntime />
    </LazyMotion>
  );
}
