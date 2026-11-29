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

async function getOrFetchCachedDiff(
  env: Pick<ReviewRuntime, "kv">,
  cacheKey: string,
  fetchDiff: () => Promise<string>,
  cacheFailureMessage: string,
): Promise<string> {
  const cached = await env.kv.get(cacheKey);
  if (cached != null) {
    return cached;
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
  if (!previousCommitSha?.trim() || !newHeadSha?.trim()) {
    throw new Error("Incremental diff requires non-empty commit SHAs");
  }

  const rawDiff = await getOrFetchCachedDiff(
    env,
    incrementalDiffCacheKey(job.id, previousCommitSha, newHeadSha),
    () =>
      github.getCompareDiff(
        job.owner,
        job.repo,
        previousCommitSha,
        newHeadSha,
      ),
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
    `Failed to cache reconstructed diff for job ${job.id}`,
  );
}
