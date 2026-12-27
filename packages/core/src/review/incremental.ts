import { reviewMaxFilesRange, type RepoConfig } from "@codraoss/schema";
import { logger } from "../logger";
import { DIFF_CACHE_TTL_SECONDS } from "../constants";
import type { FileDiff } from "../diff";
import type { ReviewFormatter, ReviewGitProvider, ReviewRuntime } from "../ports";
import { applyConvergenceSummaryNote, type ConvergencePolicyDecision } from "./convergence";
import {
  getDiffFiles,
  getIncrementalDiffFiles,
  isValidCommitSha,
} from "./diff-cache";

export type ReviewDiffMode = "full" | "incremental";
export type ReviewDiffPhase = "prepare" | "review" | "finalize";

export type ReviewDiffResult = {
  files: FileDiff[];
  skipped: number;
  mode: ReviewDiffMode;
  isIncremental: boolean;
  previousCommitSha: string | null;
  headSha: string | null;
  modeStateUnknown?: boolean;
};

export class IncrementalDiffUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "IncrementalDiffUnavailableError";
  }
}

export function reviewDiffModeCacheKey(jobId: string): string {
  return `diff:${jobId}:mode`;
}

function normalizeSha(sha: string | null | undefined): string {
  return sha?.trim() ?? "";
}

async function persistDiffMode(
  env: Pick<ReviewRuntime, "kv">,
  jobId: string,
  mode: ReviewDiffMode,
): Promise<void> {
  try {
    await env.kv.put(reviewDiffModeCacheKey(jobId), mode, {
      expirationTtl: DIFF_CACHE_TTL_SECONDS,
    });
  } catch (error) {
    logger.warn(
      `Failed to record review diff mode (${mode}) for job ${jobId}`,
      error instanceof Error ? error : new Error(String(error)),
    );
  }
}

async function loadFullDiff(
  env: Pick<ReviewRuntime, "kv">,
  job: { id: string; owner: string; repo: string; prNumber: number },
  github: Pick<ReviewGitProvider, "getPullRequestDiff">,
  config: RepoConfig,
  maxFiles: number,
  headSha: string,
  modeStateUnknown = false,
): Promise<ReviewDiffResult> {
  const full = await getDiffFiles(env, job, github, config, maxFiles);
  return {
    ...full,
    mode: "full",
    isIncremental: false,
    previousCommitSha: null,
    headSha: headSha || null,
    ...(modeStateUnknown ? { modeStateUnknown: true } : {}),
  };
}

/**
 * Shared diff loader for prepare, phase, and finalize so all three phases
 * always agree on the reviewed file set.
 *
 * Uses `getIncrementalDiffFiles` only when `config.review.incremental === true`
 * and `job.previousCommitSha` and `headSha` are distinct valid hex SHAs.
 * Persists the committed diff mode (`diff:<jobId>:mode`) so `review` and
 * `finalize` never silently widen an incremental job to the full PR diff.
 */
export async function getReviewDiffFiles(
  env: Pick<ReviewRuntime, "kv">,
  job: {
    id: string;
    owner: string;
    repo: string;
    prNumber: number;
    commitSha?: string | null;
    previousCommitSha?: string | null;
    fileCount?: number | null;
  },
  github: Pick<ReviewGitProvider, "getPullRequestDiff" | "getCompareDiff">,
  config: RepoConfig,
  prHeadSha: string | null | undefined,
  maxFiles: number = reviewMaxFilesRange.default,
  options?: { phase?: ReviewDiffPhase },
): Promise<ReviewDiffResult> {
  const phase = options?.phase ?? "prepare";
  const prevSha = normalizeSha(job.previousCommitSha);
  const headSha = normalizeSha(job.commitSha || prHeadSha);

  if (
    config.review.incremental !== true ||
    !isValidCommitSha(prevSha) ||
    !isValidCommitSha(headSha) ||
    prevSha.toLowerCase() === headSha.toLowerCase()
  ) {
    return loadFullDiff(env, job, github, config, maxFiles, headSha);
  }

  let storedMode: string | null = null;
  let modeReadFailed = false;
  try {
    storedMode = await env.kv.get(reviewDiffModeCacheKey(job.id));
  } catch (error) {
    modeReadFailed = true;
    logger.warn(
      `Failed to read review diff mode for job ${job.id}; falling back to full PR diff`,
      error instanceof Error ? error : new Error(String(error)),
    );
  }

  if (modeReadFailed) {
    if (phase === "prepare") {
      await persistDiffMode(env, job.id, "full");
    }
    return loadFullDiff(
      env,
      job,
      github,
      config,
      maxFiles,
      headSha,
      phase === "finalize",
    );
  }

  if (storedMode === "full") {
    return loadFullDiff(env, job, github, config, maxFiles, headSha);
  }

  const modeCommittedIncremental = storedMode === "incremental";
  try {
    const incremental = await getIncrementalDiffFiles(
      env,
      job,
      github,
      config,
      prevSha,
      headSha,
      maxFiles,
    );
    if (!modeCommittedIncremental && phase === "prepare") {
      await persistDiffMode(env, job.id, "incremental");
    }
    return {
      ...incremental,
      mode: "incremental",
      isIncremental: true,
      previousCommitSha: prevSha,
      headSha,
    };
  } catch (error) {
    const range = `${prevSha.slice(0, 7)}..${headSha.slice(0, 7)}`;
    if (modeCommittedIncremental && phase !== "prepare") {
      logger.warn(
        `Incremental diff unavailable for job ${job.id} (${range}) during ${phase}; refusing to widen to full PR diff`,
        {
          jobId: job.id,
          phase,
          previousCommitSha: prevSha,
          headSha,
          error: error instanceof Error ? error.message : String(error),
        },
      );
      throw new IncrementalDiffUnavailableError(
        `Incremental diff for job ${job.id} (${range}) is no longer available during ${phase}; refusing to widen to the full PR diff.`,
        { cause: error },
      );
    }

    logger.warn(
      `Failed to fetch incremental diff for job ${job.id} (${range}); falling back to full PR diff`,
      {
        jobId: job.id,
        phase,
        previousCommitSha: prevSha,
        headSha,
        error: error instanceof Error ? error.message : String(error),
      },
    );
    await persistDiffMode(env, job.id, "full");
    const unknownPriorMode =
      phase === "finalize" && storedMode == null && (job.fileCount ?? 0) > 0;
    return loadFullDiff(
      env,
      job,
      github,
      config,
      maxFiles,
      headSha,
      unknownPriorMode,
    );
  }
}

/**
 * Guard against marking unrelated PR files as failed during `finalize` when
 * diff-mode KV state could not be read or was evicted and the fallback full PR
 * diff size disagrees with the prepared `job.fileCount`.
 */
export function assertFinalizeDiffConsistent(
  diffResult: ReviewDiffResult,
  job: { id: string; fileCount?: number | null },
  existingReviews: ReadonlyArray<{ file_path: string }>,
): void {
  if (!diffResult.modeStateUnknown) return;
  const preparedCount = job.fileCount ?? 0;
  if (preparedCount <= 0) return;

  const reviewedPaths = new Set(existingReviews.map((r) => r.file_path));
  const wouldMarkMissing = diffResult.files.some(
    (file) => !reviewedPaths.has(file.path),
  );
  if (wouldMarkMissing && diffResult.files.length !== preparedCount) {
    throw new IncrementalDiffUnavailableError(
      `Cannot verify review diff mode for job ${job.id} during finalize (prepared ${preparedCount} files, full PR diff has ${diffResult.files.length}); refusing to mark unrelated files failed.`,
    );
  }
}

export function formatIncrementalSummaryNote(
  previousCommitSha: string,
  headSha: string,
): string {
  const prev7 = previousCommitSha.slice(0, 7);
  const head7 = headSha.slice(0, 7);
  return `> **Incremental review:** Reviewed changes in \`${prev7}..${head7}\` since the previous reviewed commit.`;
}

export function applyIncrementalSummaryNote(
  summary: string,
  diffResult: Pick<
    ReviewDiffResult,
    "isIncremental" | "previousCommitSha" | "headSha"
  >,
): string {
  if (
    !diffResult.isIncremental ||
    !diffResult.previousCommitSha ||
    !diffResult.headSha
  ) {
    return summary;
  }
  return `${summary}\n\n${formatIncrementalSummaryNote(
    diffResult.previousCommitSha,
    diffResult.headSha,
  )}`;
}

export function formatFinalReviewSummary(input: {
  formatter: Pick<ReviewFormatter, "formatReviewOverview">;
  commitSha: string;
  postedFindings: number;
  files: ReadonlyArray<{ lineCount: number }>;
  withheldFindings: number;
  filesFailed: number;
  convergence: Pick<
    ConvergencePolicyDecision,
    "action" | "reviewRound" | "maxReviewRounds"
  >;
  diffResult: Pick<
    ReviewDiffResult,
    "isIncremental" | "previousCommitSha" | "headSha"
  >;
}): string {
  const overview = input.formatter.formatReviewOverview({
    commitSha: input.commitSha,
    postedFindings: input.postedFindings,
    filesReviewed: input.files.length,
    linesReviewed: input.files.reduce((sum, file) => sum + file.lineCount, 0),
    withheldFindings: input.withheldFindings,
    filesFailed: input.filesFailed,
  });
  return applyIncrementalSummaryNote(
    applyConvergenceSummaryNote(overview, input.convergence),
    input.diffResult,
  );
}
