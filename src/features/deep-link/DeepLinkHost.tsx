import { lazy, Suspense, useEffect, useSyncExternalStore } from "react";
import { deepLinkSnapshot, finishDeepLink, startDeepLinks, subscribeDeepLinks } from "./queue";

// Loaded on the first link: it reuses the account page's ccpl error parsing,
// which must not pull 设置 → 账号 into the startup bundle.
const DeepLinkDialog = lazy(() =>
  import("./DeepLinkDialog").then((module) => ({ default: module.DeepLinkDialog })),
);

/**
 * Mounted once at the app root, desktop only (App.tsx): listens for queued
 * ccgui:// links and shows their confirmation dialogs one at a time, oldest
 * first. Mounting only reads the queue; nothing is imported without a click.
 */
export function DeepLinkHost() {
  useEffect(() => startDeepLinks(), []);
  const { current, waiting } = useSyncExternalStore(subscribeDeepLinks, deepLinkSnapshot);
  if (!current) return null;
  return (
    <Suspense fallback={null}>
      {/* Keyed by link: the next link gets a fresh dialog, not this one's state. */}
      <DeepLinkDialog
        key={current.id}
        link={current}
        waiting={waiting}
        onClose={() => finishDeepLink(current.id)}
      />
    </Suspense>
  );
}
