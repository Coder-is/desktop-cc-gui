/**
 * 「全部引擎」的两个写入对话框：同步到…（`McpHubSyncDialog`）与添加 MCP
 * （`McpHubAddDialog`）。两步：先选目标（添加还要先填定义），再在确认页看清楚
 * 要写什么——完整命令、参数与地址，env / 请求头的值打码，每个目标的文件路径和
 * 后端生成的片段——确认后才写。
 *
 * 片段由后端按同一份转换逻辑生成（`mcp_hub_plan`），前端不拼配置；写入时后端
 * 重新读取并比对定义指纹，确认之后源条目被改过就整体拒绝，界面回到选择页重读。
 */
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/base/buttons/button";
import { Checkbox } from "@/components/base/checkbox/checkbox";
import { Chip } from "@/components/base/chips/chip";
import { Input } from "@/components/base/input/input";
import { TextArea } from "@/components/base/input/textarea";
import { ModalShell } from "@/components/dialogs";
import { EngineIcon } from "@/components/foundations/icons/engine-icon";
import { mcpApi, McpHubError } from "./api";
import { engineLabel } from "./labels";
import type {
  McpHubApplyOutcome,
  McpHubDraft,
  McpHubMasked,
  McpHubPair,
  McpHubPlan,
  McpHubPlanTarget,
  McpHubServer,
  McpHubTarget,
} from "./types";

const PRE =
  "max-h-40 overflow-auto whitespace-pre rounded-lg bg-background-tertiary-default p-2 font-mono text-caption-1-regular text-text-primary";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function SummaryRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-start gap-3 py-1">
      <span className="w-20 shrink-0 text-caption-1-regular text-text-secondary">{label}</span>
      <span className="min-w-0 flex-1 break-all font-mono text-caption-1-regular text-text-primary">
        {children}
      </span>
    </div>
  );
}

function MaskedList({ items }: { items: McpHubMasked[] }) {
  const { t } = useTranslation();
  return (
    <span className="flex flex-col gap-0.5">
      {items.map((item) => (
        <span key={item.key} data-masked={item.masked ? "" : undefined}>
          {item.key} = {item.value}
          {item.masked ? (
            <span className="ml-1 font-sans text-text-tertiary">
              （{t("mcpHub.dialog.masked")}）
            </span>
          ) : null}
        </span>
      ))}
    </span>
  );
}

/** 将写入的定义：完整命令 / 参数 / 地址；env 与请求头只显示打码后的值。 */
export function DefinitionSummary({ plan }: { plan: McpHubPlan }) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col rounded-2lg border border-separator-border px-3 py-1.5">
      <SummaryRow label={t("mcpHub.dialog.name")}>{plan.name}</SummaryRow>
      <SummaryRow label={t("mcpHub.dialog.transport")}>
        {t(`mcpHub.transport.${plan.transport}`, { defaultValue: plan.transport })}
      </SummaryRow>
      {plan.command !== null ? (
        <SummaryRow label={t("mcpHub.dialog.command")}>{plan.command}</SummaryRow>
      ) : null}
      {plan.command !== null ? (
        <SummaryRow label={t("mcpHub.dialog.args")}>
          {plan.args.length > 0 ? (
            <span className="flex flex-col gap-0.5">
              {plan.args.map((arg, index) => (
                <span key={`${index}:${arg}`}>{arg}</span>
              ))}
            </span>
          ) : (
            <span className="font-sans text-text-tertiary">{t("mcpHub.dialog.argsNone")}</span>
          )}
        </SummaryRow>
      ) : null}
      {plan.cwd ? <SummaryRow label={t("mcpHub.dialog.cwd")}>{plan.cwd}</SummaryRow> : null}
      {plan.url ? <SummaryRow label={t("mcpHub.dialog.url")}>{plan.url}</SummaryRow> : null}
      {plan.env.length > 0 ? (
        <SummaryRow label={t("mcpHub.dialog.env")}>
          <MaskedList items={plan.env} />
        </SummaryRow>
      ) : null}
      {plan.headers.length > 0 ? (
        <SummaryRow label={t("mcpHub.dialog.headers")}>
          <MaskedList items={plan.headers} />
        </SummaryRow>
      ) : null}
      {plan.hasVarRefs ? (
        <p className="py-1 text-caption-1-regular text-text-tertiary">
          {t("mcpHub.dialog.varRefs")}
        </p>
      ) : null}
    </div>
  );
}

function statusText(
  t: ReturnType<typeof useTranslation>["t"],
  target: McpHubPlanTarget,
  transport: string,
): string {
  return t(`mcpHub.dialog.status.${target.status}`, {
    engine: engineLabel(target.engine),
    transport: t(`mcpHub.transport.${transport}`, { defaultValue: transport }),
  });
}

/** 确认页：每个要写的目标——文件路径、片段与不会写入的字段。 */
function ConfirmTargets({ plan, sources }: { plan: McpHubPlan; sources: string[] }) {
  const { t } = useTranslation();
  const chosen = plan.targets.filter((target) => sources.includes(target.source));
  return (
    <div className="flex flex-col gap-2">
      {chosen.map((target) => (
        <div key={target.source} className="flex flex-col gap-1.5">
          <p className="flex items-center gap-1.5 text-caption-1-medium text-text-primary">
            <EngineIcon engine={target.engine} size={14} />
            {engineLabel(target.engine)}
          </p>
          {target.status === "available" ? (
            <>
              <p className="break-all text-caption-1-regular text-text-secondary">
                {t("mcpHub.dialog.writeTo", { path: target.path })}
              </p>
              <pre className={PRE}>{target.snippet}</pre>
              {target.dropped.length > 0 ? (
                <p className="text-caption-1-regular text-text-tertiary">
                  {t("mcpHub.dialog.dropped", {
                    engine: engineLabel(target.engine),
                    fields: target.dropped.join(", "),
                  })}
                </p>
              ) : null}
            </>
          ) : (
            <p className="text-caption-1-regular text-text-tertiary">
              {statusText(t, target, plan.transport)}
            </p>
          )}
        </div>
      ))}
    </div>
  );
}

function Results({ results }: { results: McpHubApplyOutcome[] }) {
  const { t } = useTranslation();
  return (
    <ul className="flex flex-col gap-1">
      {results.map((result) => (
        <li
          key={result.source}
          role={result.ok ? undefined : "alert"}
          className={
            result.ok
              ? "text-caption-1-regular text-state-success-text"
              : "text-caption-1-regular text-text-error-primary"
          }
        >
          {result.ok
            ? t("mcpHub.dialog.result.ok", { engine: engineLabel(result.engine) })
            : t("mcpHub.dialog.result.failed", {
                engine: engineLabel(result.engine),
                message: result.message ?? result.code ?? "",
              })}
        </li>
      ))}
    </ul>
  );
}

function DialogFrame({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  return (
    <ModalShell
      onClose={onClose}
      label={title}
      className="flex max-h-[85vh] w-[560px] max-w-[94vw] flex-col"
      dialogClassName="flex min-h-0 flex-col gap-3"
    >
      <h3 className="shrink-0 truncate text-title-3-medium text-text-primary">{title}</h3>
      {children}
    </ModalShell>
  );
}

/** 写入完成后的统一收尾：全部成功就关掉并报告，部分失败留在对话框里显示结果。 */
function useApply(onWritten: (message: string) => void, onClose: () => void) {
  const { t } = useTranslation();
  const [writing, setWriting] = useState(false);
  const [results, setResults] = useState<McpHubApplyOutcome[] | null>(null);
  const run = async (
    apply: () => Promise<McpHubApplyOutcome[]>,
    onConflict: (message: string) => void,
  ) => {
    setWriting(true);
    try {
      const outcome = await apply();
      if (outcome.every((result) => result.ok)) {
        onWritten(
          t("mcpHub.dialog.result.written", {
            engines: outcome.map((result) => engineLabel(result.engine)).join(", "),
          }),
        );
        onClose();
        return;
      }
      setResults(outcome);
      // 部分成功也要让列表重读。
      if (outcome.some((result) => result.ok)) onWritten("");
    } catch (error) {
      const code = error instanceof McpHubError ? error.code : "internal";
      onConflict(
        code === "conflict"
          ? t("mcpHub.dialog.error.conflict")
          : t("mcpHub.dialog.error.write", { message: errorMessage(error) }),
      );
    } finally {
      setWriting(false);
    }
  };
  return { writing, results, run };
}

// ===== 同步到… =====

export function McpHubSyncDialog({
  server,
  onClose,
  onWritten,
}: {
  server: McpHubServer;
  onClose: () => void;
  onWritten: (message: string) => void;
}) {
  const { t } = useTranslation();
  const sources = useMemo(
    () => server.presences.filter((presence) => !presence.invalid),
    [server],
  );
  const [fromSource, setFromSource] = useState(sources[0]?.source ?? "");
  const [plan, setPlan] = useState<McpHubPlan | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [step, setStep] = useState<"choose" | "confirm">("choose");
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const { writing, results, run } = useApply(onWritten, onClose);

  useEffect(() => {
    if (!fromSource) return;
    let cancelled = false;
    setPlan(null);
    mcpApi
      .hubPlan({ name: server.name, fromSource })
      .then((next) => {
        if (cancelled) return;
        setPlan(next);
        setSelected(
          next.targets.filter((target) => target.status === "available").map((target) => target.source),
        );
      })
      .catch((loadError: unknown) => {
        if (!cancelled) setError(t("mcpHub.dialog.error.load", { message: errorMessage(loadError) }));
      });
    return () => {
      cancelled = true;
    };
  }, [server.name, fromSource, reloadKey, t]);

  // 可写目标逐个给勾选框；只读引擎不占一排排灰掉的勾选框，合成一句说明。
  const candidates = (plan?.targets ?? []).filter(
    (target) => target.status !== "is_source" && target.status !== "readonly",
  );
  const readonlyEngines = (plan?.targets ?? [])
    .filter((target) => target.status === "readonly")
    .map((target) => engineLabel(target.engine));
  const toggle = (source: string, on: boolean) =>
    setSelected((list) => (on ? [...list, source] : list.filter((item) => item !== source)));

  const confirm = () => {
    if (!plan) return;
    setError(null);
    void run(
      () =>
        mcpApi.hubApply({
          name: plan.name,
          fromSource,
          specFingerprint: plan.specFingerprint,
          targets: selected,
        }),
      (message) => {
        setError(message);
        setStep("choose");
        setReloadKey((key) => key + 1);
      },
    );
  };

  return (
    <DialogFrame title={t("mcpHub.dialog.syncTitle", { name: server.name })} onClose={onClose}>
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pr-1">
        {error ? (
          <p role="alert" className="text-body-2-regular text-text-error-primary">
            {error}
          </p>
        ) : null}
        {step === "choose" && sources.length > 1 ? (
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-caption-1-regular text-text-secondary">
              {t("mcpHub.dialog.from")}
            </span>
            {sources.map((presence) => (
              <Chip
                key={presence.source}
                selected={presence.source === fromSource}
                onClick={() => {
                  setError(null);
                  setFromSource(presence.source);
                }}
              >
                <span className="flex items-center gap-1">
                  <EngineIcon engine={presence.engine} size={12} />
                  {engineLabel(presence.engine)}
                </span>
              </Chip>
            ))}
          </div>
        ) : null}
        {plan === null && !error ? (
          <p className="text-body-2-regular text-text-tertiary">{t("mcpHub.dialog.loading")}</p>
        ) : null}
        {plan ? <DefinitionSummary plan={plan} /> : null}
        {plan && step === "choose" ? (
          <div className="flex flex-col gap-2">
            <span className="text-caption-1-medium text-text-secondary">
              {t("mcpHub.dialog.targets")}
            </span>
            {candidates.map((target) => (
              <Checkbox
                key={target.source}
                isSelected={selected.includes(target.source)}
                isDisabled={target.status !== "available"}
                onChange={(on) => toggle(target.source, on)}
                hint={target.status === "available" ? target.path : statusText(t, target, plan.transport)}
              >
                {engineLabel(target.engine)}
              </Checkbox>
            ))}
            {readonlyEngines.length > 0 ? (
              <p className="text-caption-1-regular text-text-tertiary">
                {t("mcpHub.dialog.readonlyEngines", { engines: readonlyEngines.join(", ") })}
              </p>
            ) : null}
          </div>
        ) : null}
        {plan && step === "confirm" ? (
          <>
            <p className="text-caption-1-regular text-text-secondary">
              {t("mcpHub.dialog.confirmIntro")}
            </p>
            <ConfirmTargets plan={plan} sources={selected} />
          </>
        ) : null}
        {results ? <Results results={results} /> : null}
      </div>
      <div className="flex shrink-0 justify-end gap-2">
        {step === "confirm" && !results ? (
          <Button variant="secondary" size="small" disabled={writing} onClick={() => setStep("choose")}>
            {t("mcpHub.dialog.back")}
          </Button>
        ) : (
          <Button variant="secondary" size="small" onClick={onClose}>
            {results ? t("common.close") : t("common.cancel")}
          </Button>
        )}
        {step === "choose" ? (
          <Button
            size="small"
            disabled={!plan || selected.length === 0}
            onClick={() => setStep("confirm")}
          >
            {t("mcpHub.dialog.next")}
          </Button>
        ) : results ? null : (
          <Button size="small" disabled={writing || selected.length === 0} onClick={confirm}>
            {t("mcpHub.dialog.confirm")}
          </Button>
        )}
      </div>
    </DialogFrame>
  );
}

// ===== 添加 MCP =====

type Transport = McpHubDraft["transport"];

/** `KEY=VALUE` / `名称: 值` 每行一个；空行跳过。返回出错的行号（从 1 开始）。 */
export function parsePairs(text: string, separator: "=" | ":"): McpHubPair[] | number {
  const pairs: McpHubPair[] = [];
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.trim()) continue;
    const at = line.indexOf(separator);
    if (at <= 0) return index + 1;
    const key = line.slice(0, at).trim();
    if (!key) return index + 1;
    const value = line.slice(at + 1);
    pairs.push({ key, value: separator === ":" ? value.trim() : value });
  }
  return pairs;
}

function lines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/** 与后端同一套规则（`mcp/hub/mod.rs`）：前端先拦常见错误给本地化提示，后端仍会再校验。 */
const NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HEADER_KEY_RE = /^[A-Za-z0-9_-]+$/;
const URL_RE = /^https?:\/\/\S+$/i;

export function McpHubAddDialog({
  targets,
  onClose,
  onWritten,
}: {
  targets: McpHubTarget[];
  onClose: () => void;
  onWritten: (message: string) => void;
}) {
  const { t } = useTranslation();
  const writable = targets.filter((target) => target.writable);
  const [name, setName] = useState("");
  const [transport, setTransport] = useState<Transport>("stdio");
  const [command, setCommand] = useState("");
  const [args, setArgs] = useState("");
  const [env, setEnv] = useState("");
  const [url, setUrl] = useState("");
  const [headers, setHeaders] = useState("");
  const [selected, setSelected] = useState<string[]>(() => writable.map((target) => target.source));
  const [plan, setPlan] = useState<McpHubPlan | null>(null);
  const [draft, setDraft] = useState<McpHubDraft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [planning, setPlanning] = useState(false);
  const { writing, results, run } = useApply(onWritten, onClose);

  const supports = (target: McpHubTarget) => target.transports.includes(transport);
  const chosen = selected.filter((source) =>
    writable.some((target) => target.source === source && supports(target)),
  );
  const ready =
    name.trim().length > 0 &&
    (transport === "stdio" ? command.trim().length > 0 : url.trim().length > 0) &&
    chosen.length > 0;

  const next = async () => {
    setError(null);
    if (!NAME_RE.test(name.trim())) {
      setError(t("mcpHub.dialog.form.badName"));
      return;
    }
    let nextDraft: McpHubDraft;
    if (transport === "stdio") {
      const parsed = parsePairs(env, "=");
      if (typeof parsed === "number") {
        setError(t("mcpHub.dialog.form.badEnvLine", { line: parsed }));
        return;
      }
      const badKey = parsed.find((pair) => !ENV_KEY_RE.test(pair.key));
      if (badKey) {
        setError(t("mcpHub.dialog.form.badEnvKey", { key: badKey.key }));
        return;
      }
      nextDraft = { transport, command: command.trim(), args: lines(args), env: parsed };
    } else {
      if (!URL_RE.test(url.trim())) {
        setError(t("mcpHub.dialog.form.badUrl"));
        return;
      }
      const parsed = parsePairs(headers, ":");
      if (typeof parsed === "number") {
        setError(t("mcpHub.dialog.form.badHeaderLine", { line: parsed }));
        return;
      }
      const badKey = parsed.find((pair) => !HEADER_KEY_RE.test(pair.key));
      if (badKey) {
        setError(t("mcpHub.dialog.form.badHeaderKey", { key: badKey.key }));
        return;
      }
      nextDraft = { transport, url: url.trim(), headers: parsed };
    }
    setPlanning(true);
    try {
      setPlan(await mcpApi.hubPlan({ name: name.trim(), draft: nextDraft }));
      setDraft(nextDraft);
    } catch (planError) {
      setError(errorMessage(planError));
    } finally {
      setPlanning(false);
    }
  };

  const writableNow = plan
    ? chosen.filter((source) =>
        plan.targets.some((target) => target.source === source && target.status === "available"),
      )
    : [];

  const confirm = () => {
    if (!plan || !draft) return;
    setError(null);
    void run(
      () =>
        mcpApi.hubApply({
          name: plan.name,
          draft,
          specFingerprint: plan.specFingerprint,
          targets: writableNow,
        }),
      (message) => {
        setError(message);
        setPlan(null);
      },
    );
  };

  return (
    <DialogFrame title={t("mcpHub.dialog.addTitle")} onClose={onClose}>
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pr-1">
        {error ? (
          <p role="alert" className="text-body-2-regular text-text-error-primary">
            {error}
          </p>
        ) : null}
        {plan === null ? (
          <>
            <Input
              label={t("mcpHub.dialog.form.name")}
              placeholder={t("mcpHub.dialog.form.namePlaceholder")}
              hint={t("mcpHub.dialog.form.nameHint")}
              value={name}
              onChange={setName}
              size="small"
              autoFocus
            />
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-caption-1-regular text-text-secondary">
                {t("mcpHub.dialog.form.transport")}
              </span>
              {(["stdio", "http", "sse"] as const).map((value) => (
                <Chip key={value} selected={transport === value} onClick={() => setTransport(value)}>
                  {t(`mcpHub.transport.${value}`)}
                </Chip>
              ))}
            </div>
            {transport === "stdio" ? (
              <>
                <Input
                  label={t("mcpHub.dialog.form.command")}
                  placeholder={t("mcpHub.dialog.form.commandPlaceholder")}
                  value={command}
                  onChange={setCommand}
                  size="small"
                />
                <TextArea
                  label={t("mcpHub.dialog.form.args")}
                  placeholder={t("mcpHub.dialog.form.argsPlaceholder")}
                  value={args}
                  onChange={setArgs}
                  rows={3}
                />
                <TextArea
                  label={t("mcpHub.dialog.form.env")}
                  placeholder={t("mcpHub.dialog.form.envPlaceholder")}
                  value={env}
                  onChange={setEnv}
                  rows={2}
                />
              </>
            ) : (
              <>
                <Input
                  label={t("mcpHub.dialog.form.url")}
                  placeholder={t("mcpHub.dialog.form.urlPlaceholder")}
                  value={url}
                  onChange={setUrl}
                  size="small"
                />
                <TextArea
                  label={t("mcpHub.dialog.form.headers")}
                  placeholder={t("mcpHub.dialog.form.headersPlaceholder")}
                  value={headers}
                  onChange={setHeaders}
                  rows={2}
                />
              </>
            )}
            <div className="flex flex-col gap-2">
              <span className="text-caption-1-medium text-text-secondary">
                {t("mcpHub.dialog.form.engines")}
              </span>
              {writable.map((target) => (
                <Checkbox
                  key={target.source}
                  isSelected={supports(target) && selected.includes(target.source)}
                  isDisabled={!supports(target)}
                  onChange={(on) =>
                    setSelected((list) =>
                      on ? [...list, target.source] : list.filter((item) => item !== target.source),
                    )
                  }
                  hint={
                    supports(target)
                      ? target.path
                      : t("mcpHub.dialog.form.transportUnsupported", {
                          engine: engineLabel(target.engine),
                          transport: t(`mcpHub.transport.${transport}`),
                        })
                  }
                >
                  {engineLabel(target.engine)}
                </Checkbox>
              ))}
            </div>
          </>
        ) : (
          <>
            <p className="text-caption-1-regular text-text-secondary">
              {t("mcpHub.dialog.confirmIntro")}
            </p>
            <DefinitionSummary plan={plan} />
            <ConfirmTargets plan={plan} sources={chosen} />
          </>
        )}
        {results ? <Results results={results} /> : null}
      </div>
      <div className="flex shrink-0 justify-end gap-2">
        {plan !== null && !results ? (
          <Button variant="secondary" size="small" disabled={writing} onClick={() => setPlan(null)}>
            {t("mcpHub.dialog.back")}
          </Button>
        ) : (
          <Button variant="secondary" size="small" onClick={onClose}>
            {results ? t("common.close") : t("common.cancel")}
          </Button>
        )}
        {plan === null ? (
          <Button size="small" disabled={!ready || planning} onClick={() => void next()}>
            {t("mcpHub.dialog.next")}
          </Button>
        ) : results ? null : (
          <Button
            size="small"
            disabled={writing || writableNow.length === 0}
            onClick={confirm}
          >
            {t("mcpHub.dialog.confirm")}
          </Button>
        )}
      </div>
    </DialogFrame>
  );
}
