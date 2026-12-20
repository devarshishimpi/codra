import type { ParsedReviewComment } from "@codraoss/schema";
import { logger } from "../logger";
import type { ReviewRuntime } from "../ports";

/** Persists posted comment flags, GitHub thread node IDs, and finding dispositions for a finalized review. */
export async function recordPostedReviewOutcomes(params: {
  env: Pick<ReviewRuntime, "fileReviews">;
  jobId: string;
  review: { postedIndices?: number[]; threadNodeIds?: Record<number, string> };
  finalComments: ParsedReviewComment[];
  dispositions: Map<string, string>;
  verifyReasons: Map<string, string>;
}): Promise<void> {
  const { env, jobId, review, finalComments, dispositions, verifyReasons } = params;

  if (review.postedIndices && review.postedIndices.length > 0) {
    const postedFingerprints = review.postedIndices
      .map((index) => finalComments[index]?.fingerprint)
      .filter((fingerprint): fingerprint is string => Boolean(fingerprint));
    await env.fileReviews.markCommentsPosted(jobId, postedFingerprints);

    if (review.threadNodeIds) {
      const byFingerprint = new Map<string, string>();
      for (const index of review.postedIndices) {
        const fingerprint = finalComments[index]?.fingerprint;
        const threadNodeId = review.threadNodeIds[index];
        if (fingerprint && threadNodeId) {
          const existing = byFingerprint.get(fingerprint);
          if (existing !== undefined && existing !== threadNodeId) {
            logger.warn(
              "Duplicate fingerprint across posted comments; keeping first thread node ID",
              {
                jobId,
                fingerprint,
                existingThreadNodeId: existing,
                skippedThreadNodeId: threadNodeId,
              },
            );
            continue;
          }
          byFingerprint.set(fingerprint, threadNodeId);
        }
      }
      if (byFingerprint.size > 0) {
        try {
          await env.fileReviews.setCommentThreadNodeIds(jobId, byFingerprint);
        } catch (error) {
          logger.warn("Could not record GitHub thread node IDs", {
            jobId,
            threadCount: byFingerprint.size,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
  }

  try {
    const withReasons = new Map<
      string,
      { disposition: string | null; reason: string | null }
    >();
    for (const fingerprint of new Set([
      ...dispositions.keys(),
      ...verifyReasons.keys(),
    ])) {
      withReasons.set(fingerprint, {
        disposition: dispositions.get(fingerprint) ?? null,
        reason: verifyReasons.get(fingerprint) ?? null,
      });
    }
    await env.fileReviews.markCommentDispositions(jobId, withReasons);
  } catch (error) {
    logger.warn("Could not record finding dispositions", {
      jobId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
