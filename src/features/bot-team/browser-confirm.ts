/**
 * 例行任务使用浏览器前的逐次确认。
 *
 * 定时任务可以在用户不在场时触发；驱动浏览器意味着用用户已登录的账号去
 * 操作网页，属于不能在定时轮询里自动执行的敏感操作（AGENTS.md「安全敏感
 * 行为」）。所以每次运行前都弹出确认；没人确认时按超时自动拒绝，这次运行
 * 记为取消，不会一直挂着堵住同一个 Bot 后面的任务。
 *
 * 形状同 features/mcp/probe-confirm.ts：RoutineBrowserConfirmHost 渲染当前
 * 请求；并发的请求串行排队，不会互相覆盖。
 */

export interface RoutineBrowserConfirmRequest {
  botName: string;
  routineName: string;
}

/** No answer within this long counts as "no" (the user is away). */
export const ROUTINE_BROWSER_CONFIRM_TIMEOUT_MS = 10 * 60 * 1000;

let pending: ((ok: boolean) => void) | null = null;
/** Stable snapshot for useSyncExternalStore (a new object only on change). */
let snapshot: RoutineBrowserConfirmRequest | null = null;
const listeners = new Set<() => void>();
let chain: Promise<unknown> = Promise.resolve();

function emit() {
  for (const cb of listeners) cb();
}

export function subscribeRoutineBrowserConfirm(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function currentRoutineBrowserConfirm(): RoutineBrowserConfirmRequest | null {
  return snapshot;
}

export function answerRoutineBrowserConfirm(ok: boolean): void {
  const resolve = pending;
  pending = null;
  snapshot = null;
  emit();
  resolve?.(ok);
}

function ask(request: RoutineBrowserConfirmRequest, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled && pending === finish) answerRoutineBrowserConfirm(false);
    }, timeoutMs);
    function finish(ok: boolean) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    }
    pending = finish;
    snapshot = { ...request };
    emit();
  });
}

/** Resolve true once the user allowed this one run to use the browser;
 * false when they skipped it or did not answer in time. */
export function confirmRoutineBrowser(
  request: RoutineBrowserConfirmRequest,
  timeoutMs = ROUTINE_BROWSER_CONFIRM_TIMEOUT_MS,
): Promise<boolean> {
  const asked = chain.catch(() => undefined).then(() => ask(request, timeoutMs));
  chain = asked;
  return asked;
}

export function resetRoutineBrowserConfirmForTests(): void {
  pending = null;
  snapshot = null;
  chain = Promise.resolve();
  emit();
}
