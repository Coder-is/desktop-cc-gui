import type { TFunction } from "i18next";
import type { GitReviewScope } from "@/lib/ipc";

/** Short name of what a branch or commit is compared with, for headers. */
export function reviewScopeLabel(t: TFunction, scope: GitReviewScope): string {
  return scope.kind === "branch"
    ? t("review.scope.against", { base: scope.base })
    : t("review.scope.oneCommit", { sha: scope.sha.slice(0, 7) });
}
