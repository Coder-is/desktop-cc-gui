/**
 * Runs one multi-model review: reviewers in parallel as read-only background
 * turns (the same bot-turn pipeline as 定时任务 with permission "ask": Claude-
 * family engines get a Read/Glob/Grep whitelist, Codex its audited read-only
 * sandbox, anything else is refused by the backend), then evidence checks,
 * merge, an optional judge turn, and a computed verdict.
 */
import { create } from "zustand";
import i18n from "@/lib/i18n";
import { ipc, type EngineInfo, type GitReviewScope } from "@/lib/ipc";
import { errorText } from "@/lib/errors";
import { runBotTurn, type BotTurnHandle } from "@/features/bot-team/agent-run";
import { CLI_DISPLAY_NAMES } from "@/components/foundations/icons/engine-brands";
import {
  applyJudge,
  buildJudgePrompt,
  buildReviewerPrompt,
  chooseDepth,
  decideVerdict,
  mergeFindings,
  parseJudgeOutput,
  parseReviewerOutput,
  verifyFinding,
  type Depth,
  type EvidenceSource,
  type MergedFinding,
  type RawFinding,
  type ReviewScope,
  type VerdictResult,
} from "./review-core";
import { workspacePathOf } from "@/features/git/diff-comments";
import type { DiffTarget } from "@/features/git/store";

/** Engines that can run a read-only review turn. */
export function reviewEngines(engines: EngineInfo[]): EngineInfo[] {
  return engines.filter((e) => e.enabled && e.available && (e.supportsToolConstraints === true || e.id === "codex"));
}

/** Prefer different vendors (the diversity is the point), Claude as judge. */
const PREFERRED = ["claude", "codex", "gemini", "agy", "kimi", "codebuddy", "pi", "omp", "grok", "qoder"];

export function pickReviewers(engines: EngineInfo[], count: number): { reviewers: string[]; judge: string | null } {
  const ids = reviewEngines(engines).map((e) => e.id);
  const ordered = [...PREFERRED.filter((id) => ids.includes(id)), ...ids.filter((id) => !PREFERRED.includes(id))];
  const reviewers = ordered.slice(0, Math.max(1, count));
  const judge = reviewers.length >= 2 ? (ordered.includes("claude") ? "claude" : ordered[0]) : null;
  return { reviewers, judge };
}

export type ReviewerStatus = "queued" | "running" | "done" | "failed";

export interface ReviewerState {
  engine: string;
  label: string;
  status: ReviewerStatus;
  findings: number;
  error?: string;
}

export type ReviewPhase = "collecting" | "reviewing" | "verifying" | "judging" | "done" | "failed" | "cancelled";

export interface ReviewRun {
  id: string;
  workspacePath: string;
  scope: ReviewScope;
  phase: ReviewPhase;
  depth: Depth;
  files: string[];
  /** Changed file → the diff that shows its change. */
  targets: Record<string, DiffTarget>;
  reviewers: ReviewerState[];
  judge: { engine: string; status: ReviewerStatus; error?: string } | null;
  findings: MergedFinding[];
  verdict: VerdictResult | null;
  error?: string;
  startedAt: number;
}

/** What the next review of a workspace covers. A branch or commit once
 *  picked stays picked while the user looks at the other kinds. */
export interface ScopeChoice {
  kind: ReviewScope["kind"];
  base: string | null;
  commit: { sha: string; subject: string } | null;
}

export const DEFAULT_CHOICE: ScopeChoice = { kind: "uncommitted", base: null, commit: null };

/** The chosen scope, or null while its branch or commit is still missing. */
export function chosenScope({ kind, base, commit }: ScopeChoice): ReviewScope | null {
  if (kind === "branch") return base === null ? null : { kind, base };
  if (kind === "commit") return commit && { kind, ...commit };
  return { kind };
}

interface ReviewStore {
  /** Latest run per workspace. */
  runs: Record<string, ReviewRun>;
  choices: Record<string, ScopeChoice>;
  choose: (workspacePath: string, patch: Partial<ScopeChoice>) => void;
  set: (run: ReviewRun) => void;
  patch: (workspacePath: string, id: string, patch: (run: ReviewRun) => Partial<ReviewRun>) => void;
}

export const useReviewStore = create<ReviewStore>((set) => ({
  runs: {},
  choices: {},
  choose: (workspacePath, patch) =>
    set((state) => ({
      choices: {
        ...state.choices,
        [workspacePath]: { ...(state.choices[workspacePath] ?? DEFAULT_CHOICE), ...patch },
      },
    })),
  set: (run) => set((state) => ({ runs: { ...state.runs, [run.workspacePath]: run } })),
  patch: (workspacePath, id, patch) =>
    set((state) => {
      const run = state.runs[workspacePath];
      if (!run || run.id !== id) return state;
      return { runs: { ...state.runs, [workspacePath]: { ...run, ...patch(run) } } };
    }),
}));

const MAX_DIFF_CHARS = 120_000;
const MAX_FILE_DIFF_CHARS = 40_000;
const MAX_READ_CHARS = 400_000;

interface Collected {
  files: string[];
  targets: Record<string, DiffTarget>;
  diff: string;
  omitted: string[];
  changedLines: number;
}

/** Takes patches while they fit into one prompt; the rest is only named. */
function collector() {
  const files: string[] = [];
  const targets: Record<string, DiffTarget> = {};
  const omitted: string[] = [];
  const parts: string[] = [];
  let size = 0;
  let changedLines = 0;
  return {
    add(rel: string, target: DiffTarget, patch: string | null, lines: number) {
      files.push(rel);
      targets[rel] = { ...target, fromReview: true };
      changedLines += lines;
      // A workspace can be a folder of the repository: name files its way.
      const piece = patch === null || rel === target.file ? patch : patch.split(target.file).join(rel);
      if (piece === null || piece.length > MAX_FILE_DIFF_CHARS || size + piece.length > MAX_DIFF_CHARS) {
        omitted.push(rel);
        return;
      }
      parts.push(piece);
      size += piece.length;
    },
    result: (): Collected => ({ files, targets, diff: parts.join("\n"), omitted, changedLines }),
  };
}

/** What a branch or one commit changed inside the workspace. */
async function collectScope(workspacePath: string, scope: GitReviewScope): Promise<Collected> {
  const [changes, root] = await Promise.all([ipc.gitScopeChanges(workspacePath, scope), ipc.gitRepoRoot(workspacePath)]);
  const collected = collector();
  for (const { path, patch, changedLines } of changes) {
    const rel = workspacePathOf(root, workspacePath, path);
    if (rel) collected.add(rel, { file: path, staged: false, scope }, patch, changedLines);
  }
  return collected.result();
}

/** Uncommitted changes (staged + unstaged + untracked) inside the workspace. */
async function collectChanges(workspacePath: string): Promise<Collected> {
  const [status, root] = await Promise.all([ipc.gitStatus(workspacePath), ipc.gitRepoRoot(workspacePath)]);
  const byPath = new Map<string, { repoPath: string; staged: boolean }>();
  for (const entry of status.staged) byPath.set(entry.path, { repoPath: entry.path, staged: true });
  // Unstaged edits on top of a staged file: the worktree version is what to review.
  for (const entry of [...status.unstaged, ...status.untracked]) byPath.set(entry.path, { repoPath: entry.path, staged: false });
  const collected = collector();
  for (const { repoPath, staged } of byPath.values()) {
    const rel = workspacePathOf(root, workspacePath, repoPath);
    if (!rel) continue;
    const target = { file: repoPath, staged };
    let text: string | null = null;
    try {
      text = await ipc.gitDiff(workspacePath, repoPath, staged);
      // Staged-only files show nothing in the worktree diff and vice versa.
      if (!text.trim() && !staged) {
        text = await ipc.gitDiff(workspacePath, repoPath, true);
        target.staged = true;
      }
    } catch {
      // Named without its diff; the reviewer reads the file itself.
    }
    const lines = text?.split("\n").filter((l) => /^[+-](?![+-]{2})/.test(l)).length ?? 0;
    collected.add(rel, target, text, lines);
  }
  return collected.result();
}

/** Reasons a scope cannot be compared (git_review.rs). */
const SCOPE_ERRORS = ["NO_COMMITS", "UNKNOWN_BASE", "UNKNOWN_COMMIT", "NO_MERGE_BASE"];

function reviewError(error: unknown): string {
  const text = errorText(error).trim();
  return SCOPE_ERRORS.includes(text) ? i18n.t(`review.scopeError.${text}`) : text;
}

function joinPath(root: string, rel: string): string {
  const sep = root.includes("\\") && !root.includes("/") ? "\\" : "/";
  return `${root.replace(/[\\/]+$/, "")}${sep}${sep === "\\" ? rel.replace(/\//g, "\\") : rel}`;
}

function evidenceSource(workspacePath: string, collected: Collected): EvidenceSource {
  const cache = new Map<string, Promise<string | null>>();
  return {
    diff: collected.diff,
    changedFiles: new Set(collected.files),
    read: (file) => {
      let pending = cache.get(file);
      if (!pending) {
        pending = ipc
          .readFile(joinPath(workspacePath, file))
          .then((content) => (content.kind === "text" && content.text !== null ? content.text.slice(0, MAX_READ_CHARS) : null))
          .catch(() => null);
        cache.set(file, pending);
      }
      return pending;
    },
  };
}

const active = new Map<string, BotTurnHandle[]>();

function turn(engine: string, workspacePath: string, prompt: string): BotTurnHandle {
  return runBotTurn({
    engine,
    workspacePath,
    sessionId: null,
    prompt,
    model: null,
    providerId: null,
    // Read-only, no network: the backend refuses engines that cannot enforce it.
    permissionMode: "review",
    memoryBot: null,
  });
}

function languageName(): string {
  const lang = i18n.language;
  return lang.startsWith("zh") ? "简体中文" : lang.startsWith("ko") ? "한국어" : "English";
}

export interface StartReviewOptions {
  workspacePath: string;
  engines: EngineInfo[];
  scope: ReviewScope;
  /** Override the depth-chosen reviewer engines. */
  reviewers?: string[];
}

/** Start a review; the store holds progress and the result. */
export async function startReview(options: StartReviewOptions): Promise<void> {
  const { workspacePath, scope } = options;
  cancelReview(workspacePath);
  const store = useReviewStore.getState();
  const id = `rv${Date.now().toString(36)}`;
  const live = (patch: (run: ReviewRun) => Partial<ReviewRun>) => useReviewStore.getState().patch(workspacePath, id, patch);
  const current = () => useReviewStore.getState().runs[workspacePath];
  const cancelled = () => current()?.id !== id || current()?.phase === "cancelled";
  store.set({
    id,
    workspacePath,
    scope,
    phase: "collecting",
    depth: "standard",
    files: [],
    targets: {},
    reviewers: [],
    judge: null,
    findings: [],
    verdict: null,
    startedAt: Date.now(),
  });
  try {
    const collected =
      scope.kind === "uncommitted" ? await collectChanges(workspacePath) : await collectScope(workspacePath, scope);
    if (cancelled()) return;
    if (collected.files.length === 0) {
      const base = scope.kind === "branch" ? scope.base : undefined;
      live(() => ({ phase: "failed", error: i18n.t(`review.noChanges.${scope.kind}`, { base }) }));
      return;
    }
    const { depth, reviewers: wanted } = chooseDepth(collected.files, collected.changedLines);
    const picked = pickReviewers(options.engines, options.reviewers?.length ?? wanted);
    const engines = options.reviewers?.length ? options.reviewers : picked.reviewers;
    if (engines.length === 0) {
      live(() => ({ phase: "failed", error: i18n.t("review.noEngines") }));
      return;
    }
    const judgeEngine = engines.length >= 2 ? picked.judge ?? engines[0] : null;
    const label = (engine: string) => CLI_DISPLAY_NAMES[engine] ?? engine;
    live(() => ({
      phase: "reviewing",
      depth,
      files: collected.files,
      targets: collected.targets,
      reviewers: engines.map((engine) => ({ engine, label: label(engine), status: "running", findings: 0 })),
      judge: judgeEngine ? { engine: judgeEngine, status: "queued" } : null,
    }));
    const prompt = buildReviewerPrompt({ ...collected, scope, language: languageName() });
    const handles = engines.map((engine) => turn(engine, workspacePath, prompt));
    active.set(workspacePath, handles);
    const outputs = await Promise.all(
      handles.map(async (handle, index) => {
        const engine = engines[index];
        const mark = (patch: Partial<ReviewerState>) =>
          live((run) => ({ reviewers: run.reviewers.map((r, i) => (i === index ? { ...r, ...patch } : r)) }));
        try {
          const result = await handle.promise;
          const findings = parseReviewerOutput(result.text);
          if (findings === null) {
            mark({ status: "failed", error: i18n.t("review.unreadableAnswer") });
            return null;
          }
          mark({ status: "done", findings: findings.length });
          return { reviewer: label(engine), findings };
        } catch (error) {
          mark({ status: "failed", error: String((error as Error)?.message ?? error) });
          return null;
        }
      }),
    );
    if (cancelled()) return;
    const succeeded = outputs.filter((o): o is { reviewer: string; findings: RawFinding[] } => o !== null);

    live(() => ({ phase: "verifying" }));
    const source = evidenceSource(workspacePath, collected);
    let findings = mergeFindings(succeeded);
    findings = await Promise.all(findings.map(async (f) => ({ ...f, ...(await verifyFinding(f, source)) })));
    if (cancelled()) return;

    // The judge only weighs findings that can count; with one reviewer there
    // is nothing to arbitrate (nexus-ops light depth: no judge).
    const contested = findings.filter((f) => f.verified && !f.preExisting && f.severity !== "nit");
    if (judgeEngine && succeeded.length >= 2 && contested.length > 0) {
      live((run) => ({ phase: "judging", judge: run.judge && { ...run.judge, status: "running" } }));
      const handle = turn(judgeEngine, workspacePath, buildJudgePrompt(contested, succeeded.length, languageName(), scope));
      active.set(workspacePath, [handle]);
      try {
        const decisions = parseJudgeOutput((await handle.promise).text);
        if (decisions) {
          const judged = new Map((await applyJudge(contested, decisions, source)).map((f) => [f.id, f]));
          findings = findings.map((f) => judged.get(f.id) ?? f);
          live((run) => ({ judge: run.judge && { ...run.judge, status: "done" } }));
        } else {
          // Fallback (nexus-ops): without a readable judge, every verified finding stands.
          live((run) => ({ judge: run.judge && { ...run.judge, status: "failed", error: i18n.t("review.unreadableAnswer") } }));
        }
      } catch (error) {
        live((run) => ({ judge: run.judge && { ...run.judge, status: "failed", error: String((error as Error)?.message ?? error) } }));
      }
      if (cancelled()) return;
    } else {
      live((run) => ({ judge: run.judge && { ...run.judge, status: "done" } }));
    }

    const verdict = decideVerdict(findings, succeeded.length);
    live(() => ({ phase: "done", findings: sortFindings(findings), verdict }));
  } catch (error) {
    if (!cancelled()) live(() => ({ phase: "failed", error: reviewError(error) }));
  } finally {
    if (current()?.id === id) active.delete(workspacePath);
  }
}

const ORDER = { P0: 0, P1: 1, nit: 2 } as const;

function sortFindings(findings: MergedFinding[]): MergedFinding[] {
  const weight = (f: MergedFinding) =>
    (f.verified && !f.preExisting && f.decision !== "reject" ? 0 : 10) + ORDER[f.finalSeverity] - (f.reporters.length > 1 ? 0.5 : 0);
  return [...findings].sort((a, b) => weight(a) - weight(b));
}

export function cancelReview(workspacePath: string): void {
  for (const handle of active.get(workspacePath) ?? []) handle.interrupt();
  active.delete(workspacePath);
  const run = useReviewStore.getState().runs[workspacePath];
  if (run && run.phase !== "done" && run.phase !== "failed" && run.phase !== "cancelled") {
    useReviewStore.getState().patch(workspacePath, run.id, () => ({ phase: "cancelled" }));
  }
}
