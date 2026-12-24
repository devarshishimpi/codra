import { logger } from "../logger";
import type { FileDiff } from "../diff";
import type {
  RejectedExemplar,
  RepoGuidanceEntry,
} from "../prompts/file-review";
import type {
  ParsedReviewComment,
  RepoConfig,
} from "@codraoss/schema";
import type {
  FileReviewRow,
  PullRequestRecord,
  ReviewGitProvider,
  ReviewModel,
  ReviewRuntime,
} from "../ports";
import type { TokenTracker } from "../token-tracker";
import { DIFF_CACHE_TTL_SECONDS } from "../constants";
import {
  DEFAULT_MAX_GUIDANCE_REQUESTS,
  loadRepoGuidance,
  type GuidanceFile,
  type RepoGuidance,
} from "./guidance";
import type { PersistedReviewJob } from "./phase-control";
import {
  canInheritParentFileReview,
  isAwaitingAsyncReview,
} from "./retry-policy";
import {
  persistCompletedReview,
  reviewAndPersistFile,
} from "./file-runner";

const GUIDANCE_BUDGET_RESERVE = 6;

function isValidCachedGuidanceFile(entry: unknown): entry is GuidanceFile {
  if (!entry || typeof entry !== "object") return false;
  const candidate = entry as Record<string, unknown>;
  return (
    typeof candidate.path === "string" &&
    typeof candidate.directory === "string" &&
    typeof candidate.content === "string"
  );
}

function isValidCachedGuidance(parsed: unknown): parsed is RepoGuidance {
  if (!parsed || typeof parsed !== "object") return false;
  const candidate = parsed as Record<string, unknown>;
  return (
    Array.isArray(candidate.files) &&
    candidate.files.every(isValidCachedGuidanceFile)
  );
}

export async function loadPhaseRepoGuidance(
  env: Pick<ReviewRuntime, "kv">,
  job: PersistedReviewJob,
  github: Pick<ReviewGitProvider, "getRepoFile">,
  ref: string,
  files: ReadonlyArray<{ path: string }>,
  tracker: TokenTracker,
): Promise<RepoGuidance | null> {
  if (!github.getRepoFile || files.length === 0) return null;

  const cacheKey = `guidance:${job.id}:${ref}`;
  try {
    const cached = await env.kv.get(cacheKey);
    if (cached != null) {
      const parsed: unknown = JSON.parse(cached);
      if (isValidCachedGuidance(parsed)) return parsed;
      logger.warn(
        `Invalid cached repository guidance shape for job ${job.id}; fetching from GitHub`,
      );
    }
  } catch (error) {
    logger.warn(
      `Failed to read cached repository guidance for job ${job.id}; fetching from GitHub`,
      error instanceof Error ? error : new Error(String(error)),
    );
  }

  const remainingBudget = tracker.remainingSafeBudget();
  const maxRequests = Number.isFinite(remainingBudget)
    ? Math.min(
        DEFAULT_MAX_GUIDANCE_REQUESTS,
        Math.max(0, remainingBudget - GUIDANCE_BUDGET_RESERVE),
      )
    : DEFAULT_MAX_GUIDANCE_REQUESTS;
  if (maxRequests === 0) {
    logger.warn(
      `Skipping repository guidance discovery for job ${job.id}; tight subrequest budget`,
      { remainingSafeBudget: remainingBudget },
    );
    return null;
  }

  try {
    const guidance = await loadRepoGuidance(
      github,
      { owner: job.owner, repo: job.repo, ref, files },
      { maxRequests },
    );
    // Avoid poisoning the 6h KV cache when a tight-budget continuation truncated candidates.
    const shouldCache = !(
      guidance.requestsTruncated && maxRequests < DEFAULT_MAX_GUIDANCE_REQUESTS
    );
    if (shouldCache) {
      try {
        await env.kv.put(cacheKey, JSON.stringify(guidance), {
          expirationTtl: DIFF_CACHE_TTL_SECONDS,
        });
      } catch (error) {
        logger.warn(
          `Failed to cache repository guidance for job ${job.id}`,
          error instanceof Error ? error : new Error(String(error)),
        );
      }
    }
    return guidance;
  } catch (error) {
    logger.warn(
      `Failed to load repository guidance for job ${job.id}; continuing without it`,
      error instanceof Error ? error : new Error(String(error)),
    );
    return null;
  }
}

export async function executeFileReviewTask(params: {
  env: ReviewRuntime;
  job: PersistedReviewJob;
  file: FileDiff;
  pr: PullRequestRecord;
  config: RepoConfig;
  totalLineCount: number;
  model: ReviewModel;
  resolveFailureModelProvider: () => Promise<string | null>;
  existingReview?: FileReviewRow | null;
  inherited?: FileReviewRow | null;
  rejectedExemplars: readonly RejectedExemplar[];
  changelogExcerpt?: string | null;
  fileContextFor: () => Promise<string | null>;
  repoGuidance?: readonly RepoGuidanceEntry[];
  currentReviews: Map<string, FileReviewRow>;
}): Promise<{ terminal: number; awaitingAsync: number }> {
  const {
    env,
    job,
    file,
    pr,
    config,
    totalLineCount,
    model,
    resolveFailureModelProvider,
    existingReview,
    inherited,
    rejectedExemplars,
    changelogExcerpt,
    fileContextFor,
    repoGuidance = [],
    currentReviews,
  } = params;

  const awaitingReview =
    existingReview && isAwaitingAsyncReview(existingReview)
      ? existingReview
      : null;

  if (awaitingReview) {
    const poll = await model.pollReviewBatch({
      model: awaitingReview.async_model ?? awaitingReview.model_used,
      requestId: awaitingReview.async_request_id!,
      file,
      config,
    });
    if (poll.status === "pending") {
      return { terminal: 0, awaitingAsync: 1 };
    }
    if (poll.status === "failed") {
      logger.warn(
        `Async batch poll failed for ${file.path}; falling back to synchronous review`,
        {
          error:
            poll.error instanceof Error
              ? poll.error.message
              : String(poll.error),
        },
      );
      await reviewAndPersistFile(
        env,
        job,
        file,
        pr,
        config,
        totalLineCount,
        model,
        resolveFailureModelProvider,
        existingReview ?? undefined,
        rejectedExemplars,
        changelogExcerpt,
        await fileContextFor(),
        repoGuidance,
      );
      return { terminal: 1, awaitingAsync: 0 };
    }
    await persistCompletedReview(env, job, file, poll.response);
    return { terminal: 1, awaitingAsync: 0 };
  }

  if (!inherited) {
    const submitted = await model.submitReviewBatch({
      file,
      fileContext: await fileContextFor(),
      prTitle: pr.title ?? null,
      prDescription: pr.body ?? null,
      changelogExcerpt,
      config,
      totalLineCount,
      compactPrompt: (existingReview?.transient_error_count ?? 0) > 0,
      ...(repoGuidance.length > 0 ? { repoGuidance } : {}),
    });
    if (submitted) {
      await env.fileReviews.upsertFileReview(job.id, {
        filePath: file.path,
        fileStatus: "pending",
        modelUsed: submitted.model,
        modelProvider: null,
        diffLineCount: file.lineCount,
        diffInput: null,
        rawAiOutput: null,
        parsedComments: [],
        inputTokens: null,
        outputTokens: null,
        durationMs: null,
        verdict: null,
        fileSummary: null,
        overallCorrectness: null,
        confidenceScore: null,
        errorMessage: null,
        asyncRequestId: submitted.requestId,
        asyncModel: submitted.model,
      });
      return { terminal: 0, awaitingAsync: 1 };
    }
    await reviewAndPersistFile(
      env,
      job,
      file,
      pr,
      config,
      totalLineCount,
      model,
      resolveFailureModelProvider,
      existingReview ?? undefined,
      rejectedExemplars,
      changelogExcerpt,
      await fileContextFor(),
      repoGuidance,
    );
    return { terminal: 1, awaitingAsync: 0 };
  }

  if (!canInheritParentFileReview(config, inherited)) {
    logger.info(
      `Ignoring inherited review for ${file.path}; parent model ${inherited.model_used} is not in the current model strategy`,
    );
    await reviewAndPersistFile(
      env,
      job,
      file,
      pr,
      config,
      totalLineCount,
      model,
      resolveFailureModelProvider,
      existingReview ?? undefined,
      rejectedExemplars,
      changelogExcerpt,
      await fileContextFor(),
      repoGuidance,
    );
    return { terminal: 1, awaitingAsync: 0 };
  }

  await env.fileReviews.upsertFileReview(job.id, {
    filePath: file.path,
    fileStatus: "done",
    modelUsed: inherited.model_used,
    modelProvider: inherited.model_provider,
    diffLineCount: inherited.diff_line_count,
    diffInput: inherited.diff_input,
    rawAiOutput: inherited.raw_ai_output,
    parsedComments: inherited.parsed_comments as ParsedReviewComment[],
    inputTokens: inherited.input_tokens,
    outputTokens: inherited.output_tokens,
    durationMs: inherited.duration_ms,
    verdict: inherited.verdict,
    fileSummary: inherited.file_summary,
    overallCorrectness: inherited.overall_correctness,
    confidenceScore: inherited.confidence_score,
    errorMessage: null,
  });
  currentReviews.set(file.path, inherited);
  return { terminal: 1, awaitingAsync: 0 };
}
