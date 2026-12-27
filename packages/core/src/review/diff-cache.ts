import { reviewMaxFilesRange, type RepoConfig } from "@codraoss/schema";
import {
  filterReviewableFiles,
  parseUnifiedDiff,
  type FileDiff,
} from "../diff";
import type { ReviewGitProvider, ReviewRuntime } from "../ports";
import { logger } from "../logger";

import { DIFF_CACHE_TTL_SECONDS } from "../constants";

export function diffCacheKey(jobId: string) {
  return `diff:${jobId}`;
}

export function incrementalDiffCacheKey(
  jobId: string,
  previousCommitSha: string,
  newHeadSha: string,
) {
  return `diff:${jobId}:${previousCommitSha}..${newHeadSha}`;
}

export const COMMIT_SHA_RE = /^[0-9a-f]{4,40}$/i;

export function isValidCommitSha(sha: string | null | undefined): boolean {
  const normalized = sha?.trim() ?? "";
  return Boolean(normalized) && COMMIT_SHA_RE.test(normalized);
}

async function getOrFetchCachedDiff(
  env: Pick<ReviewRuntime, "kv">,
  cacheKey: string,
  fetchDiff: () => Promise<string>,
  cacheReadFailureMessage: string,
  cacheFailureMessage: string,
): Promise<string> {
  try {
    const cached = await env.kv.get(cacheKey);
    if (cached != null) {
      return cached;
    }
  } catch (error) {
    logger.warn(
      cacheReadFailureMessage,
      error instanceof Error ? error : new Error(String(error)),
    );
  }

  const rawDiff = await fetchDiff();
  try {
    await env.kv.put(cacheKey, rawDiff, {
      expirationTtl: DIFF_CACHE_TTL_SECONDS,
    });
  } catch (error) {
    logger.warn(
      cacheFailureMessage,
      error instanceof Error ? error : new Error(String(error)),
    );
  }
  return rawDiff;
}

export async function getDiffFiles(
  env: Pick<ReviewRuntime, "kv">,
  job: { id: string; owner: string; repo: string; prNumber: number },
  github: Pick<ReviewGitProvider, "getPullRequestDiff">,
  config: RepoConfig,
  maxFiles: number = reviewMaxFilesRange.default,
): Promise<{ files: FileDiff[]; skipped: number }> {
  const rawDiff = await getOrFetchCachedDiff(
    env,
    diffCacheKey(job.id),
    () => github.getPullRequestDiff(job.owner, job.repo, job.prNumber),
    `Failed to read cached PR diff for job ${job.id}; fetching from GitHub`,
    `Failed to cache PR diff for job ${job.id}; it will be re-fetched on the next phase`,
  );

  return filterReviewableFiles(
    parseUnifiedDiff(rawDiff, config.review),
    config.review,
    maxFiles,
  );
}

/**
 * Files changed between two commits of a PR, for incremental reviews on
 * synchronize events. Uses the same reviewable-file filtering and cache
 * handling as getDiffFiles, under a key that includes both SHAs so it never
 * shares an entry with the full PR diff.
 *
 * Note: Because this returns only the commit-to-commit diff, callers must still
 * supply PR-level context separately (PR title, PR description, and suppressed
 * findings).
 */
export async function getIncrementalDiffFiles(
  env: Pick<ReviewRuntime, "kv">,
  job: { id: string; owner: string; repo: string },
  github: Pick<ReviewGitProvider, "getCompareDiff">,
  config: RepoConfig,
  previousCommitSha: string,
  newHeadSha: string,
  maxFiles: number = reviewMaxFilesRange.default,
): Promise<{ files: FileDiff[]; skipped: number }> {
  const prevSha = previousCommitSha?.trim() ?? "";
  const headSha = newHeadSha?.trim() ?? "";
  if (!prevSha || !headSha) {
    throw new Error("Incremental diff requires non-empty commit SHAs");
  }
  if (!isValidCommitSha(prevSha) || !isValidCommitSha(headSha)) {
    throw new Error("Incremental diff requires valid hex commit SHAs");
  }
  if (prevSha.toLowerCase() === headSha.toLowerCase()) {
    return { files: [], skipped: 0 };
  }

  const rawDiff = await getOrFetchCachedDiff(
    env,
    incrementalDiffCacheKey(job.id, prevSha, headSha),
    () => github.getCompareDiff(job.owner, job.repo, prevSha, headSha),
    `Failed to read cached incremental diff for job ${job.id}; fetching from GitHub`,
    `Failed to cache incremental diff for job ${job.id}; it will be re-fetched on the next phase`,
  );

  return filterReviewableFiles(
    parseUnifiedDiff(rawDiff, config.review),
    config.review,
    maxFiles,
  );
}

export async function getOrFetchRawDiffForCompletedJob(
  env: Pick<ReviewRuntime, "kv">,
  job: {
    id: string;
    owner: string;
    repo: string;
    baseSha: string;
    commitSha: string;
  },
  github: Pick<ReviewGitProvider, "getCompareDiff">,
): Promise<string> {
  return getOrFetchCachedDiff(
    env,
    diffCacheKey(job.id),
    () =>
      github.getCompareDiff(job.owner, job.repo, job.baseSha, job.commitSha),
    `Failed to read cached reconstructed diff for job ${job.id}; fetching from GitHub`,
    `Failed to cache reconstructed diff for job ${job.id}`,
  );
}
