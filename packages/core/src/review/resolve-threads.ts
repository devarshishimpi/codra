import type { ParsedReviewComment } from "@codraoss/schema";
import type { FileDiff } from "../diff";
import { buildAnchorHash } from "../fingerprint";
import { logger } from "../logger";
import type { ReviewGitProvider, ReviewRuntime } from "../ports";
import type {
  PostedThread,
  ResolvedThreadFeedback,
  ResolvedThreadFeedbackInput,
} from "../ports/file-reviews";

export const MAX_AUTO_RESOLVE_THREADS = 25;

function buildAddedAnchorsByPath(
  files: readonly FileDiff[],
): Map<string, Set<string>> {
  const byPath = new Map<string, Set<string>>();
  for (const file of files) {
    const anchors = new Set<string>();
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        if (line.kind === "add") {
          anchors.add(buildAnchorHash(line.content));
        }
      }
    }
    byPath.set(file.path, anchors);
  }
  return byPath;
}

function isAlreadyResolved(
  thread: PostedThread,
  resolvedFeedback: readonly ResolvedThreadFeedback[],
): boolean {
  return resolvedFeedback.some((entry) => {
    if (
      thread.fingerprint_v2 &&
      entry.fingerprint_v2 &&
      thread.fingerprint_v2 === entry.fingerprint_v2
    ) {
      return true;
    }
    if (
      thread.fingerprint &&
      entry.fingerprint &&
      thread.fingerprint === entry.fingerprint
    ) {
      return Boolean(
        entry.anchor_hash &&
          thread.anchor_hash &&
          entry.anchor_hash === thread.anchor_hash,
      );
    }
    return false;
  });
}

function isReRaised(
  thread: PostedThread,
  activeFingerprints: ReadonlySet<string>,
  activeFingerprintsV2: ReadonlySet<string>,
): boolean {
  if (thread.fingerprint && activeFingerprints.has(thread.fingerprint)) {
    return true;
  }
  if (
    thread.fingerprint_v2 &&
    activeFingerprintsV2.has(thread.fingerprint_v2)
  ) {
    return true;
  }
  return false;
}

/**
 * Resolves prior Codra review threads on a PR when their finding was not re-raised
 * and its anchored line is no longer present in the reviewed files' added diff lines.
 */
export async function resolveStaleThreads(params: {
  env: Pick<ReviewRuntime, "fileReviews">;
  jobId: string;
  files: readonly FileDiff[];
  finalComments: readonly ParsedReviewComment[];
  github: Pick<ReviewGitProvider, "resolveReviewThread">;
}): Promise<{ resolvedCount: number; failedCount: number }> {
  const { env, jobId, files, finalComments, github } = params;
  if (!github.resolveReviewThread || files.length === 0) {
    return { resolvedCount: 0, failedCount: 0 };
  }

  const priorThreads =
    await env.fileReviews.getPostedThreadsForPullRequest(jobId);
  if (priorThreads.length === 0) {
    return { resolvedCount: 0, failedCount: 0 };
  }

  const resolvedFeedback = env.fileReviews.getResolvedThreadFeedback
    ? await env.fileReviews.getResolvedThreadFeedback(jobId)
    : [];

  const activeFingerprints = new Set(
    finalComments
      .map((comment) => comment.fingerprint)
      .filter((fp): fp is string => Boolean(fp)),
  );
  const activeFingerprintsV2 = new Set(
    finalComments
      .map((comment) => comment.fingerprintV2)
      .filter((fp): fp is string => Boolean(fp)),
  );
  const addedAnchorsByPath = buildAddedAnchorsByPath(files);

  const staleThreads = priorThreads.filter((thread) => {
    if (!thread.github_thread_node_id || !thread.anchor_hash) {
      return false;
    }
    if (isAlreadyResolved(thread, resolvedFeedback)) {
      return false;
    }
    if (isReRaised(thread, activeFingerprints, activeFingerprintsV2)) {
      return false;
    }
    // Never mark threads stale for files omitted from `files` (e.g. skipped by incremental diffing or caps).
    const fileAddedAnchors = addedAnchorsByPath.get(thread.path);
    if (!fileAddedAnchors) {
      return false;
    }
    return !fileAddedAnchors.has(thread.anchor_hash);
  });

  if (staleThreads.length === 0) {
    return { resolvedCount: 0, failedCount: 0 };
  }

  const candidates = staleThreads.slice(0, MAX_AUTO_RESOLVE_THREADS);
  if (staleThreads.length > candidates.length) {
    logger.warn("Capping stale thread auto-resolution batch", {
      jobId,
      totalStale: staleThreads.length,
      cap: MAX_AUTO_RESOLVE_THREADS,
    });
  }

  const resolvedEntries: ResolvedThreadFeedbackInput[] = [];
  let failedCount = 0;

  for (const thread of candidates) {
    try {
      await github.resolveReviewThread(thread.github_thread_node_id);
      resolvedEntries.push({
        // `comment_feedback.fingerprint` is NOT NULL, so fall back to v2/thread node ID when v1 is absent.
        fingerprint:
          thread.fingerprint ??
          thread.fingerprint_v2 ??
          thread.github_thread_node_id,
        fingerprintV2: thread.fingerprint_v2,
        anchorHash: thread.anchor_hash,
      });
    } catch (error) {
      failedCount += 1;
      logger.warn("Failed to resolve stale GitHub review thread", {
        jobId,
        threadNodeId: thread.github_thread_node_id,
        path: thread.path,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (
    resolvedEntries.length > 0 &&
    env.fileReviews.recordResolvedThreadFeedback
  ) {
    try {
      await env.fileReviews.recordResolvedThreadFeedback(
        jobId,
        resolvedEntries,
      );
    } catch (error) {
      logger.warn("Failed to record resolved thread feedback", {
        jobId,
        resolvedCount: resolvedEntries.length,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return { resolvedCount: resolvedEntries.length, failedCount };
}
