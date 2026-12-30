import { useState } from "react";
import { useTranslation } from "react-i18next";
import ArrowLeft from "lucide-react/dist/esm/icons/arrow-left";
import Check from "lucide-react/dist/esm/icons/check";
import { Button } from "@/components/base/buttons/button";
import { IconButton } from "@/components/base/buttons/icon-button";
import { useChatStore } from "@/features/chat/store";
import { joinPath, useFilesStore } from "@/features/files/store";
import { reviewScopeLabel } from "@/features/git/review-scope-label";
import { useGitStore } from "@/features/git/store";
import { useDiffComments } from "@/features/git/diff-comments";
import { cx } from "@/utils/cx";
import { counted, type MergedFinding } from "./review-core";
import {
  cancelReview,
  chosenScope,
  DEFAULT_CHOICE,
  reviewEngines,
  startReview,
  useReviewStore,
  type ReviewRun,
} from "./review-runner";
import { ScopeBar } from "./ScopeBar";

const VERDICT_TONE = {
  pass: "text-state-success-text",
  fix: "text-text-warning-primary",
  reject: "text-text-error-primary",
  failed: "text-text-error-primary",
} as const;

/** 多模型代码审查：progress, computed verdict with the rules that fired, and
 *  findings — counted ones first, then the ones that do not count and why.
 *  Checked findings become diff review comments (the 「发给 Agent」 flow). */
export function ReviewPane({ workspacePath, onBack }: { workspacePath: string; onBack: () => void }) {
  const { t } = useTranslation();
  const run = useReviewStore((s) => s.runs[workspacePath]);
  const scope = chosenScope(useReviewStore((s) => s.choices[workspacePath]) ?? DEFAULT_CHOICE);
  const engines = useChatStore((s) => s.engines);
  const usable = reviewEngines(engines);
  const busy = run !== undefined && !["done", "failed", "cancelled"].includes(run.phase);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-1 border-b border-separator-border px-2 py-1.5">
        <IconButton icon={ArrowLeft} size="small" aria-label={t("git.back")} onClick={onBack} />
        <span className="min-w-0 flex-1 truncate text-body-2-medium text-text-primary">{t("review.tabTitle")}</span>
        {busy ? (
          <Button size="xs" variant="ghost" onClick={() => cancelReview(workspacePath)}>
            {t("review.cancel")}
          </Button>
        ) : (
          <Button
            size="xs"
            variant="primary"
            disabled={usable.length === 0 || scope === null}
            onClick={() => scope && void startReview({ workspacePath, engines, scope })}
          >
            {run ? t("review.rerun") : t("review.start")}
          </Button>
        )}
      </div>
      <ScopeBar workspacePath={workspacePath} disabled={busy} />
      <div className="min-h-0 flex-1 overflow-auto px-4 py-3">
        {!run ? (
          <Intro usable={usable.map((e) => e.id)} />
        ) : (
          <RunView run={run} />
        )}
      </div>
    </div>
  );
}

function Intro({ usable }: { usable: string[] }) {
  const { t } = useTranslation();
  return (
    <div className="flex max-w-2xl flex-col gap-2 text-body-2-regular text-text-secondary">
      <p>{t("review.intro")}</p>
      <p className="text-caption-1-regular text-text-tertiary">{t("review.costNote")}</p>
      {usable.length === 0 && <p className="text-text-error-primary">{t("review.noEngines")}</p>}
    </div>
  );
}

function RunView({ run }: { run: ReviewRun }) {
  const { t } = useTranslation();
  const { scope } = run;
  const live = run.findings.filter(counted);
  const rest = run.findings.filter((f) => !counted(f));
  return (
    <div className="flex flex-col gap-4">
      <section className="flex flex-col gap-1.5" aria-label={t("review.progress")}>
        <p className="text-caption-1-medium text-text-secondary">
          {t(`review.phase.${run.phase}`)}
          {` · ${scope.kind === "uncommitted" ? t("review.scope.uncommitted") : reviewScopeLabel(t, scope)}`}
          {run.files.length > 0 && ` · ${t("review.fileCount", { count: run.files.length })} · ${t(`review.depth.${run.depth}`)}`}
        </p>
        <ul className="flex flex-wrap gap-2">
          {run.reviewers.map((reviewer) => (
            <li
              key={reviewer.engine}
              title={reviewer.error}
              className="rounded-md border border-separator-border px-2 py-0.5 text-caption-1-regular text-text-secondary"
            >
              {reviewer.label} · {t(`review.status.${reviewer.status}`)}
              {reviewer.status === "done" && ` · ${reviewer.findings}`}
            </li>
          ))}
          {run.judge && (
            <li
              title={run.judge.error}
              className="rounded-md border border-dashed border-separator-border px-2 py-0.5 text-caption-1-regular text-text-tertiary"
            >
              {t("review.judge")} · {t(`review.status.${run.judge.status}`)}
            </li>
          )}
        </ul>
        {run.error && (
          <p role="alert" className="text-caption-1-regular text-text-error-primary">
            {run.error}
          </p>
        )}
      </section>

      {run.verdict && (
        <section className="flex flex-col gap-1" aria-label={t("review.verdictLabel")}>
          <p className={cx("text-title-3-medium", VERDICT_TONE[run.verdict.verdict])}>
            {scope.kind === "uncommitted" || run.verdict.verdict === "failed"
              ? t(`review.verdict.${run.verdict.verdict}`)
              : t(`review.verdictFor.${scope.kind}.${run.verdict.verdict}`)}
          </p>
          <p className="text-caption-1-regular text-text-tertiary">
            {run.verdict.rules.map((rule) => t(`review.rule.${rule}`)).join(" · ")}
          </p>
        </section>
      )}

      {run.phase === "done" && (
        <Findings live={live} rest={rest} run={run} />
      )}
    </div>
  );
}

function Findings({ live, rest, run }: { live: MergedFinding[]; rest: MergedFinding[]; run: ReviewRun }) {
  const { t } = useTranslation();
  const { workspacePath } = run;
  const add = useDiffComments((s) => s.add);
  const [picked, setPicked] = useState<Set<string>>(() => new Set(live.filter((f) => f.finalSeverity !== "nit").map((f) => f.id)));
  const [sent, setSent] = useState(false);
  if (live.length === 0 && rest.length === 0) {
    return <p className="text-body-2-regular text-text-secondary">{t("review.noFindings")}</p>;
  }
  const toComments = () => {
    for (const finding of live.filter((f) => picked.has(f.id))) {
      const quote = finding.evidence.find((e) => e.file === finding.file)?.quote.split("\n") ?? [];
      add(workspacePath, {
        path: finding.file,
        from: Math.max(1, finding.line),
        to: Math.max(1, finding.line),
        removed: false,
        quote,
        text: [`[${finding.finalSeverity}] ${finding.title}`, finding.trigger && `${t("review.trigger")}: ${finding.trigger}`, finding.suggestion]
          .filter(Boolean)
          .join("\n"),
      });
    }
    setSent(true);
  };
  return (
    <div className="flex flex-col gap-4">
      {live.length > 0 && (
        <section className="flex flex-col gap-2">
          <div className="flex items-center gap-2">
            <h3 className="flex-1 text-body-2-medium text-text-primary">{t("review.counted", { count: live.length })}</h3>
            {sent ? (
              <span className="flex items-center gap-1 text-caption-1-regular text-state-success-text">
                <Check className="size-3.5" aria-hidden />
                {t("review.addedToComments")}
              </span>
            ) : (
              <Button size="xs" variant="primary" disabled={picked.size === 0} onClick={toComments}>
                {t("review.toComments", { count: picked.size })}
              </Button>
            )}
          </div>
          {live.map((finding) => (
            <FindingCard
              key={finding.id}
              finding={finding}
              run={run}
              checked={picked.has(finding.id)}
              onToggle={(on) =>
                setPicked((current) => {
                  const next = new Set(current);
                  if (on) next.add(finding.id);
                  else next.delete(finding.id);
                  return next;
                })
              }
            />
          ))}
        </section>
      )}
      {rest.length > 0 && (
        <details className="flex flex-col gap-2">
          <summary className="cursor-pointer text-body-2-medium text-text-secondary">
            {t("review.notCounted", { count: rest.length })}
          </summary>
          <div className="mt-2 flex flex-col gap-2">
            {rest.map((finding) => (
              <FindingCard key={finding.id} finding={finding} run={run} />
            ))}
          </div>
        </details>
      )}
    </div>
  );
}

function whyNotCounted(t: (key: string) => string, finding: MergedFinding): string | null {
  if (!finding.verified) return t(`review.unverified.${finding.unverified ?? "quote-mismatch"}`);
  if (finding.preExisting) return t("review.preExisting");
  if (finding.decision === "reject") return t("review.rejectedByJudge");
  return null;
}

function FindingCard({
  finding,
  run,
  checked,
  onToggle,
}: {
  finding: MergedFinding;
  run: ReviewRun;
  checked?: boolean;
  onToggle?: (on: boolean) => void;
}) {
  const { t } = useTranslation();
  const reason = whyNotCounted(t, finding);
  // Outside the change there is no diff to show: open the file itself.
  const open = () => {
    const target = run.targets[finding.file];
    if (target) return useGitStore.getState().openDiff(run.workspacePath, target);
    const range = finding.line > 0 ? { from: finding.line, to: finding.line } : undefined;
    void useFilesStore.getState().openFile(joinPath(run.workspacePath, finding.file), range);
  };
  return (
    <article className="flex gap-2 rounded-lg border border-separator-border px-3 py-2">
      {onToggle && (
        <input
          type="checkbox"
          className="mt-1"
          checked={checked}
          aria-label={t("review.pick")}
          onChange={(event) => onToggle(event.target.checked)}
        />
      )}
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span
            className={cx(
              "rounded px-1 text-caption-1-medium",
              finding.finalSeverity === "P0" && "bg-red-500/15 text-text-error-primary",
              finding.finalSeverity === "P1" && "bg-amber-500/15 text-text-warning-primary",
              finding.finalSeverity === "nit" && "bg-background-secondary-default text-text-tertiary",
            )}
          >
            {finding.finalSeverity}
          </span>
          <span className="text-body-2-medium text-text-primary">{finding.title}</span>
          {finding.reporters.length > 1 && (
            <span className="rounded bg-accent-500/15 px-1 text-caption-1-medium text-text-primary">{t("review.consensus")}</span>
          )}
        </div>
        <button
          type="button"
          onClick={open}
          className="w-fit cursor-pointer font-mono text-caption-1-regular text-text-tertiary hover:text-text-primary hover:underline"
        >
          {finding.file}
          {finding.line > 0 && `:${finding.line}`}
        </button>
        {finding.trigger && (
          <p className="text-caption-1-regular text-text-secondary">
            {t("review.trigger")}: {finding.trigger}
          </p>
        )}
        {finding.evidence[0] && (
          <pre className="code-typography max-h-32 overflow-auto rounded bg-background-secondary-default px-2 py-1 font-mono text-caption-1-regular whitespace-pre-wrap text-text-secondary">
            {finding.evidence[0].quote}
          </pre>
        )}
        {finding.suggestion && <p className="text-caption-1-regular text-text-secondary">{finding.suggestion}</p>}
        <p className="text-caption-1-regular text-text-tertiary">
          {t("review.raisedBy", { names: finding.reporters.join(" / ") })}
          {finding.decision === "downgrade" && ` · ${t("review.downgraded")}`}
          {finding.decision === "pending" && ` · ${t("review.pending")}`}
          {finding.decisionReason && ` · ${finding.decisionReason}`}
        </p>
        {reason && <p className="text-caption-1-regular text-text-warning-primary">{reason}</p>}
      </div>
    </article>
  );
}
