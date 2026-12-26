import { reviewMaxFilesRange, type RepoConfig } from "@codraoss/schema";
import { logger } from "../logger";
import { DIFF_CACHE_TTL_SECONDS } from "../constants";
import type { FileDiff } from "../diff";
import type { ReviewGitProvider, ReviewRuntime } from "../ports";
import { getDiffFiles, getIncrementalDiffFiles } from "./diff-cache";

const COMMIT_SHA_RE = /^[0-9a-f]{4,40}$/i;

export type ReviewDiffMode = "full" | "incremental";

export type ReviewDiffResult = {
  files: FileDiff[];
  skipped: number;
  mode: ReviewDiffMode;
  isIncremental: boolean;
  previousCommitSha: string | null;
  headSha: string | null;
};

export function incrementalFallbackCacheKey(jobId: string): string {
  return `diff:${jobId}:incremental-fallback`;
}

function normalizeSha(sha: string | null | undefined): string {
  return sha?.trim() ?? "";
}

function isValidCommitSha(sha: string): boolean {
  return Boolean(sha) && COMMIT_SHA_RE.test(sha);
}

async function loadFullDiff(
  env: Pick<ReviewRuntime, "kv">,
  job: { id: string; owner: string; repo: string; prNumber: number },
  github: Pick<ReviewGitProvider, "getPullRequestDiff">,
  config: RepoConfig,
  maxFiles: number,
  headSha: string,
): Promise<ReviewDiffResult> {
  const full = await getDiffFiles(env, job, github, config, maxFiles);
  return {
    ...full,
    mode: "full",
    isIncremental: false,
    previousCommitSha: null,
    headSha: headSha || null,
  };
}

/**
 * Shared diff loader for prepare, phase, and finalize so all three phases
 * always agree on the reviewed file set.
 *
 * Uses `getIncrementalDiffFiles` only when `config.review.incremental === true`
 * and both `job.previousCommitSha` and `headSha` are valid hex SHAs. Any
 * failure (or missing/invalid SHA, or prior fallback marker in KV) falls back
 * gracefully to the full PR diff via `getDiffFiles`.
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
  },
  github: Pick<ReviewGitProvider, "getPullRequestDiff" | "getCompareDiff">,
  config: RepoConfig,
  prHeadSha: string | null | undefined,
  maxFiles: number = reviewMaxFilesRange.default,
): Promise<ReviewDiffResult> {
  const prevSha = normalizeSha(job.previousCommitSha);
  const headSha = normalizeSha(job.commitSha || prHeadSha);

  if (
    config.review.incremental !== true ||
    !isValidCommitSha(prevSha) ||
    !isValidCommitSha(headSha)
  ) {
    return loadFullDiff(env, job, github, config, maxFiles, headSha);
  }

  const fallbackKey = incrementalFallbackCacheKey(job.id);
  try {
    const fallbackMarker = await env.kv.get(fallbackKey);
    if (fallbackMarker != null) {
      return loadFullDiff(env, job, github, config, maxFiles, headSha);
    }
  } catch (error) {
    logger.warn(
      `Failed to read incremental fallback state for job ${job.id}; proceeding with incremental diff attempt`,
      error instanceof Error ? error : new Error(String(error)),
    );
  }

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
    return {
      ...incremental,
      mode: "incremental",
      isIncremental: true,
      previousCommitSha: prevSha,
      headSha,
    };
  } catch (error) {
    logger.warn(
      `Failed to fetch incremental diff for job ${job.id} (${prevSha.slice(0, 7)}..${headSha.slice(0, 7)}); falling back to full PR diff`,
      {
        jobId: job.id,
        previousCommitSha: prevSha,
        headSha,
        error: error instanceof Error ? error.message : String(error),
      },
    );
    try {
      await env.kv.put(fallbackKey, "1", {
        expirationTtl: DIFF_CACHE_TTL_SECONDS,
      });
    } catch (kvError) {
      logger.warn(
        `Failed to record incremental diff fallback for job ${job.id}`,
        kvError instanceof Error ? kvError : new Error(String(kvError)),
      );
    }
    return loadFullDiff(env, job, github, config, maxFiles, headSha);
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
