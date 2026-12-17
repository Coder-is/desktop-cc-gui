import { useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import TriangleAlert from "lucide-react/dist/esm/icons/triangle-alert";
import { Button } from "@/components/base/buttons/button";
import { Checkbox } from "@/components/base/checkbox/checkbox";
import { ModalShell } from "@/components/dialogs";
import { CLI_DISPLAY_NAMES } from "@/components/foundations/icons/engine-brands";
import { ipc } from "@/lib/ipc";
import { newId } from "@/lib/id";
import { parseCcplError } from "@/features/settings/CcplAccountSection";
import type {
  CcplLoginLink,
  ChannelLink,
  DeepLinkRejection,
  DeepLinkRisk,
  PendingDeepLink,
} from "./api";
import {
  channelContext,
  hostOf,
  importCcplLogin,
  importChannel,
  maskSecret,
  type CcplImportResult,
  type ChannelContext,
  type ChannelImportResult,
} from "./import";

type Phase = "confirm" | "running" | "done";

interface DialogProps {
  link: PendingDeepLink;
  /** Links queued behind this one. */
  waiting: number;
  /** Closed: confirmed, cancelled or dismissed. The host acknowledges the link. */
  onClose: () => void;
}

/**
 * Confirmation for one ccgui:// link (deep_link.rs). Shows everything the
 * link carries — full address, token / key masked to head 6 + tail 4, engine,
 * model, remark — with the warnings in the warning color; nothing runs until
 * 导入 is clicked, and no button takes the initial focus (the dialog can open
 * while the user is typing elsewhere). A failed import keeps the dialog open
 * with the reason; success switches it to a short result.
 */
export function DeepLinkDialog({ link, waiting, onClose }: DialogProps) {
  if (link.error || !link.request) {
    return <RejectedLinkDialog rejection={link.error} waiting={waiting} onClose={onClose} />;
  }
  if (link.request.action === "ccpl-login") {
    return <CcplLoginDialog link={link} request={link.request} waiting={waiting} onClose={onClose} />;
  }
  return <ChannelDialog link={link} request={link.request} waiting={waiting} onClose={onClose} />;
}

function Shell({
  title,
  busy,
  onClose,
  children,
  footer,
}: {
  title: string;
  busy: boolean;
  onClose: () => void;
  children: ReactNode;
  footer: ReactNode;
}) {
  return (
    <ModalShell
      label={title}
      // Escape / outside press must not abandon an import halfway.
      onClose={() => {
        if (!busy) onClose();
      }}
      className="max-h-[calc(100vh-48px)] w-[520px] max-w-[calc(100vw-32px)] overflow-y-auto p-5"
    >
      <p className="text-title-3-medium text-text-primary">{title}</p>
      <div className="mt-3 flex flex-col gap-3">{children}</div>
      <div className="mt-5 flex items-center justify-end gap-2">{footer}</div>
    </ModalShell>
  );
}

function Waiting({ count }: { count: number }) {
  const { t } = useTranslation();
  if (count <= 0) return null;
  return (
    <span className="mr-auto text-caption-1-regular text-text-tertiary">
      {t("deepLink.waiting", { count })}
    </span>
  );
}

function Details({ rows }: { rows: Array<{ label: string; value: string; mono?: boolean }> }) {
  return (
    <dl className="grid grid-cols-[96px_minmax(0,1fr)] gap-x-3 gap-y-1.5 rounded-lg bg-background-secondary-default px-3 py-2.5 text-body-2-regular">
      {rows.map((row) => (
        <div key={row.label} className="contents">
          <dt className="text-text-tertiary">{row.label}</dt>
          <dd className={row.mono ? "break-all font-mono text-text-primary" : "break-words text-text-primary"}>
            {row.value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function Warnings({ items }: { items: string[] }) {
  if (items.length === 0) return null;
  return (
    <ul className="flex flex-col gap-1.5 rounded-lg bg-background-tertiary-warning px-3 py-2.5" data-testid="deep-link-warnings">
      {items.map((text) => (
        <li key={text} className="flex items-start gap-2 text-body-2-regular text-text-warning-primary">
          <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
          <span>{text}</span>
        </li>
      ))}
    </ul>
  );
}

function ErrorLine({ text }: { text: string | null }) {
  if (!text) return null;
  return (
    <p role="alert" className="text-body-2-regular text-text-error-primary">
      {text}
    </p>
  );
}

function riskText(t: TFunction, risk: DeepLinkRisk, baseUrl: string, name: string | undefined): string {
  switch (risk) {
    case "insecureHttp":
      return t("deepLink.risk.insecureHttp");
    case "privateHost":
      return t("deepLink.risk.privateHost", { host: hostOf(baseUrl) });
    case "nameHostMismatch":
      return t("deepLink.risk.nameHostMismatch", { name: name ?? "", host: hostOf(baseUrl) });
  }
}

function engineName(engine: string): string {
  return CLI_DISPLAY_NAMES[engine] ?? engine;
}

function ConfirmButtons({
  phase,
  disabled,
  onCancel,
  onConfirm,
}: {
  phase: Phase;
  disabled?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useTranslation();
  return (
    <>
      <Button variant="secondary" size="small" disabled={phase === "running"} onClick={onCancel}>
        {t("common.cancel")}
      </Button>
      <Button size="small" disabled={disabled || phase === "running"} onClick={onConfirm}>
        {phase === "running" ? t("deepLink.importing") : t("deepLink.import")}
      </Button>
    </>
  );
}

function DoneButton({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  return (
    <Button size="small" autoFocus onClick={onClose}>
      {t("deepLink.done")}
    </Button>
  );
}

// ── ccpl login ──────────────────────────────────────────────────────────────

/** Same wording as 设置 → 账号 for the same backend errors. */
export function ccplLoginErrorText(t: TFunction, e: unknown): string {
  const err = parseCcplError(e);
  if (err.message === "invalid_url") return t("ccplAccount.invalidUrl");
  if (err.message === "insecure_url") return t("ccplAccount.insecureUrl");
  if (err.message === "invalid_token") return t("ccplAccount.invalidToken");
  if (err.message === "not_ccpl_api") return t("ccplAccount.notCcplApi");
  if (err.network) return t("ccplAccount.networkError", { detail: err.network });
  if (err.status === 401 || err.status === 403) {
    return t("ccplAccount.tokenRejected", { detail: err.message || err.status });
  }
  return err.message || t("ccplAccount.unknownError");
}

function CcplLoginDialog({
  link,
  request,
  waiting,
  onClose,
}: DialogProps & { request: CcplLoginLink }) {
  const { t } = useTranslation();
  const [phase, setPhase] = useState<Phase>("confirm");
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<CcplImportResult | null>(null);

  const confirm = async () => {
    setPhase("running");
    setError(null);
    try {
      setResult(await importCcplLogin(request));
      setPhase("done");
    } catch (e) {
      setError(ccplLoginErrorText(t, e));
      setPhase("confirm");
    }
  };

  if (phase === "done" && result) {
    const engines = result.written.map(engineName).join(" / ");
    return (
      <Shell title={t("deepLink.doneTitle")} busy={false} onClose={onClose} footer={<><Waiting count={waiting} /><DoneButton onClose={onClose} /></>}>
        <p className="text-body-2-regular text-state-success-text">
          {result.written.length > 0
            ? t("deepLink.ccplDone", { engines })
            : t("deepLink.ccplDoneNoEngine")}
        </p>
        {result.geminiViaAgy && <p className="text-body-2-regular text-text-secondary">{t("ccplAccount.geminiViaAgy")}</p>}
        {result.removed.length > 0 && (
          <p className="text-body-2-regular text-text-secondary">
            {t("ccplAccount.removedStale", { engines: result.removed.map(engineName).join(" / ") })}
          </p>
        )}
        {result.quotaPending && <p className="text-body-2-regular text-text-secondary">{t("ccplAccount.quotaPendingNote")}</p>}
        {result.applyError && <ErrorLine text={t("ccplAccount.applyFailed", { detail: result.applyError })} />}
        {result.written.length > 0 && (
          <p className="text-body-2-regular text-text-tertiary">{t("deepLink.ccplSwitchHint")}</p>
        )}
      </Shell>
    );
  }

  const warnings = (link.risks ?? []).map((risk) => riskText(t, risk, request.baseUrl, request.name));
  if (link.replacesAccount) {
    warnings.push(
      link.replacesAccount.username
        ? t("deepLink.replacesAccount", {
            username: link.replacesAccount.username,
            server: link.replacesAccount.baseUrl,
          })
        : t("deepLink.replacesAccountNoName", { server: link.replacesAccount.baseUrl }),
    );
  }
  const rows = [
    ...(request.name ? [{ label: t("deepLink.field.name"), value: request.name }] : []),
    { label: t("deepLink.field.server"), value: request.baseUrl, mono: true },
    { label: t("deepLink.field.token"), value: maskSecret(request.token), mono: true },
  ];
  return (
    <Shell
      title={t("deepLink.ccplTitle")}
      busy={phase === "running"}
      onClose={onClose}
      footer={
        <>
          <Waiting count={waiting} />
          <ConfirmButtons phase={phase} onCancel={onClose} onConfirm={() => void confirm()} />
        </>
      }
    >
      <p className="text-body-2-regular text-text-secondary">{t("deepLink.intro")}</p>
      <Details rows={rows} />
      <Warnings items={warnings} />
      <p className="text-body-2-regular text-text-secondary">{t("deepLink.ccplWhat")}</p>
      <ErrorLine text={error} />
    </Shell>
  );
}

// ── channel ─────────────────────────────────────────────────────────────────

function ChannelDialog({
  link,
  request,
  waiting,
  onClose,
}: DialogProps & { request: ChannelLink }) {
  const { t } = useTranslation();
  const [phase, setPhase] = useState<Phase>("confirm");
  const [error, setError] = useState<string | null>(null);
  const [context, setContext] = useState<ChannelContext | null>(null);
  const [target, setTarget] = useState<"new" | "overwrite">("new");
  const [activate, setActivate] = useState(false);
  const [result, setResult] = useState<ChannelImportResult | null>(null);
  // One id per dialog: retrying after a failed write updates the same new
  // channel instead of adding another.
  const [freshId] = useState(newId);
  const engine = engineName(request.engine);

  useEffect(() => {
    let cancelled = false;
    // Local config read (same-name channel, engine switched off): no network, no writes.
    Promise.resolve()
      .then(() => ipc.getCliConfig())
      .then((config) => {
        if (!cancelled) setContext(channelContext(config, request));
      })
      .catch(() => {
        if (!cancelled) setContext(channelContext(null, request));
      });
    return () => {
      cancelled = true;
    };
  }, [request]);

  const overwrite = target === "overwrite" && !!context?.sameName;
  const canActivate = !!context && !context.engineDisabled;

  const confirm = async () => {
    if (!context) return;
    setPhase("running");
    setError(null);
    try {
      const id = overwrite && context.sameName ? context.sameName.id : freshId;
      setResult(await importChannel(request, id, activate && canActivate));
      setPhase("done");
    } catch (e) {
      setError(t("deepLink.channelFailed", { detail: e instanceof Error ? e.message : String(e) }));
      setPhase("confirm");
    }
  };

  if (phase === "done" && result) {
    return (
      <Shell title={t("deepLink.doneTitle")} busy={false} onClose={onClose} footer={<><Waiting count={waiting} /><DoneButton onClose={onClose} /></>}>
        <p className="text-body-2-regular text-state-success-text">
          {overwrite
            ? t("deepLink.channelDoneOverwrite", { engine, name: request.name })
            : t("deepLink.channelDone", { engine, name: request.name })}
        </p>
        <p className="text-body-2-regular text-text-secondary">
          {result.activated ? t("deepLink.channelDoneActive") : t("deepLink.channelDoneListed", { engine })}
        </p>
      </Shell>
    );
  }

  const warnings = (link.risks ?? []).map((risk) => riskText(t, risk, request.baseUrl, request.name));
  const rows = [
    { label: t("deepLink.field.engine"), value: engine },
    { label: t("deepLink.field.name"), value: request.name },
    { label: t("deepLink.field.baseUrl"), value: request.baseUrl, mono: true },
    { label: t("deepLink.field.apiKey"), value: maskSecret(request.apiKey), mono: true },
    { label: t("deepLink.field.model"), value: request.model ?? t("deepLink.modelDefault"), mono: !!request.model },
    ...(request.remark ? [{ label: t("deepLink.field.remark"), value: request.remark }] : []),
  ];
  const busy = phase === "running";
  return (
    <Shell
      title={t("deepLink.channelTitle", { engine })}
      busy={busy}
      onClose={onClose}
      footer={
        <>
          <Waiting count={waiting} />
          <ConfirmButtons
            phase={phase}
            disabled={!context}
            onCancel={onClose}
            onConfirm={() => void confirm()}
          />
        </>
      }
    >
      <p className="text-body-2-regular text-text-secondary">{t("deepLink.intro")}</p>
      <Details rows={rows} />
      <Warnings items={warnings} />
      {context?.sameName && (
        <div className="flex flex-col gap-2 rounded-lg border border-border-button-default px-3 py-2.5">
          <p className="text-body-2-regular text-text-primary">
            {context.sameName.current
              ? t("deepLink.sameNameCurrent", { name: context.sameName.name })
              : t("deepLink.sameName", { name: context.sameName.name })}
            {context.sameName.baseUrl && (
              <span className="ml-1 break-all font-mono text-text-tertiary">{context.sameName.baseUrl}</span>
            )}
          </p>
          <div className="flex flex-wrap items-center gap-2" role="group" aria-label={t("deepLink.sameNameChoice")}>
            <Button
              size="xs"
              variant={target === "overwrite" ? "primary" : "ghost"}
              aria-pressed={target === "overwrite"}
              disabled={busy}
              onClick={() => setTarget("overwrite")}
            >
              {t("deepLink.overwrite")}
            </Button>
            <Button
              size="xs"
              variant={target === "new" ? "primary" : "ghost"}
              aria-pressed={target === "new"}
              disabled={busy}
              onClick={() => setTarget("new")}
            >
              {t("deepLink.saveAsNew")}
            </Button>
          </div>
          <p className="text-caption-1-regular text-text-tertiary">
            {target === "overwrite" ? t("deepLink.overwriteHint") : t("deepLink.saveAsNewHint")}
          </p>
        </div>
      )}
      <Checkbox
        size="sm"
        isSelected={activate && canActivate}
        isDisabled={!canActivate || busy}
        onChange={setActivate}
        hint={
          context?.engineDisabled
            ? t("deepLink.activateEngineDisabled", { engine })
            : t("deepLink.activateHint")
        }
      >
        {t("deepLink.activate")}
      </Checkbox>
      <p className="text-body-2-regular text-text-secondary">{t("deepLink.channelWhat", { engine })}</p>
      <ErrorLine text={error} />
    </Shell>
  );
}

// ── refused link ────────────────────────────────────────────────────────────

function RejectedLinkDialog({
  rejection,
  waiting,
  onClose,
}: {
  rejection?: DeepLinkRejection;
  waiting: number;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const code = rejection?.code ?? "malformed";
  return (
    <Shell
      title={t("deepLink.rejectedTitle")}
      busy={false}
      onClose={onClose}
      footer={
        <>
          <Waiting count={waiting} />
          <Button size="small" variant="secondary" onClick={onClose}>
            {t("common.close")}
          </Button>
        </>
      }
    >
      <p role="alert" className="text-body-2-regular text-text-error-primary">
        {t(`deepLink.reject.${code}`)}
        {rejection?.param && <> {t("deepLink.rejectParam", { param: rejection.param })}</>}
      </p>
      <p className="text-body-2-regular text-text-secondary">{t("deepLink.rejectedHint")}</p>
    </Shell>
  );
}
