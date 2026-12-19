import {
  DEFAULT_MENTION_TRIGGER,
  reviewSeverities,
  type RepoConfig,
} from "@codraoss/schema";
import type { PersistedReviewJob } from "./phase-control";

export type ReviewSeverity = (typeof reviewSeverities)[number];

export type ConvergencePolicyDecision = {
  exceeded: boolean;
  action: "none" | "restrict" | "stop";
  effectiveMinSeverity: ReviewSeverity;
  /** Hook for incremental diff (#172): true when restrict mode or config prefers incremental diffing. */
  preferIncrementalDiff: boolean;
  reviewRound: number;
  maxReviewRounds: number;
};

/**
 * Raise a minimum severity threshold by one tier toward P0:
 * `nit -> P3 -> P2 -> P1 -> P0 -> P0`.
 */
export function tightenSeverity(severity: ReviewSeverity): ReviewSeverity {
  const index = reviewSeverities.indexOf(severity);
  if (index <= 0) return "P0";
  return reviewSeverities[index - 1];
}

/**
 * Convergence policy only applies to auto-triggered reviews past `max_review_rounds`.
 * Explicit `mention` and manual `retry` jobs always run normally.
 */
export function isRoundCapExceeded(
  job: Pick<PersistedReviewJob, "trigger" | "reviewRound">,
  config: RepoConfig,
): boolean {
  const maxReviewRounds = config.review.max_review_rounds ?? 3;
  const reviewRound = job.reviewRound ?? 1;
  return job.trigger === "auto" && reviewRound > maxReviewRounds;
}

/** Evaluate convergence policy for the current job and repository config. */
export function evaluateConvergencePolicy(
  job: Pick<PersistedReviewJob, "trigger" | "reviewRound">,
  config: RepoConfig,
): ConvergencePolicyDecision {
  const maxReviewRounds = config.review.max_review_rounds ?? 3;
  const reviewRound = job.reviewRound ?? 1;
  const baseMinSeverity = config.review.min_severity ?? "P2";

  if (!isRoundCapExceeded(job, config)) {
    return {
      exceeded: false,
      action: "none",
      effectiveMinSeverity: baseMinSeverity,
      preferIncrementalDiff: Boolean(config.review.incremental),
      reviewRound,
      maxReviewRounds,
    };
  }

  const convergenceAction = config.review.convergence_action ?? "restrict";
  if (convergenceAction === "stop") {
    return {
      exceeded: true,
      action: "stop",
      effectiveMinSeverity: baseMinSeverity,
      preferIncrementalDiff: Boolean(config.review.incremental),
      reviewRound,
      maxReviewRounds,
    };
  }

  return {
    exceeded: true,
    action: "restrict",
    effectiveMinSeverity: tightenSeverity(baseMinSeverity),
    preferIncrementalDiff: true,
    reviewRound,
    maxReviewRounds,
  };
}

/** Summary used for both the completed job record and neutral GitHub check run when paused. */
export function formatConvergenceStopSummary(config: RepoConfig): string {
  const maxReviewRounds = config.review.max_review_rounds ?? 3;
  if (config.review.mention_trigger === false) {
    return `Auto-review paused after round ${maxReviewRounds}. Mention triggers are disabled; request a manual review from the dashboard.`;
  }
  const mention = config.review.mention_trigger || DEFAULT_MENTION_TRIGGER;
  return `Auto-review paused after round ${maxReviewRounds}. Mention ${mention} to request a manual review.`;
}

/** Markdown note appended to the PR review overview when restrict mode tightens severity. */
export function formatConvergenceNote(
  reviewRound: number,
  maxReviewRounds: number,
): string {
  return `> **Note:** This is review round ${reviewRound} on this PR (cap: ${maxReviewRounds}). Severity has been tightened to focus on higher-impact issues. Consider changing approach or requesting a human review if findings persist.`;
}

/** Append the restrict-mode convergence note to a formatted review overview when applicable. */
export function applyConvergenceSummaryNote(
  summary: string,
  decision: Pick<
    ConvergencePolicyDecision,
    "action" | "reviewRound" | "maxReviewRounds"
  >,
): string {
  if (decision.action !== "restrict") return summary;
  return `${summary}\n\n${formatConvergenceNote(decision.reviewRound, decision.maxReviewRounds)}`;
}
