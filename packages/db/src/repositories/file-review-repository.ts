import type { FileReviewStore } from "@codraoss/core/ports";
import type { DbEnv } from "../env";
import {
  getResolvedThreadFeedback,
  recordResolvedThreadFeedback,
} from "../file-reviews-findings";
import {
  bulkInheritFileReviews,
  bulkMarkFilesFailed,
  bulkRecordRetryableFileReviewFailures,
  bulkUpsertFileReviews,
  getFileReviewsForJobs,
  getPostedThreadsForPullRequest,
  getSuppressedFindings,
  markCommentDispositions,
  markCommentsPosted,
  recordRetryableFileReviewFailure,
  setCommentThreadNodeIds,
  upsertFileReview,
} from "../file-reviews";

export function makeFileReviewStore(env: DbEnv): FileReviewStore {
  return {
    upsertFileReview: (jobId, input) => upsertFileReview(env, jobId, input),
    recordRetryableFileReviewFailure: (jobId, input) =>
      recordRetryableFileReviewFailure(env, jobId, input),
    getFileReviewsForJobs: (jobIds) => getFileReviewsForJobs(env, jobIds),

    bulkInheritFileReviews: (input) => bulkInheritFileReviews(env, input),
    bulkUpsertFileReviews: (jobId, inputs) =>
      bulkUpsertFileReviews(env, jobId, inputs),
    bulkRecordRetryableFileReviewFailures: (jobId, inputs, opts) =>
      bulkRecordRetryableFileReviewFailures(env, jobId, inputs, opts),
    bulkMarkFilesFailed: (jobId, files, opts) =>
      bulkMarkFilesFailed(env, jobId, files, opts),

    getSuppressedFindings: (jobId) => getSuppressedFindings(env, jobId),
    markCommentsPosted: (jobId, fingerprints) =>
      markCommentsPosted(env, jobId, fingerprints),
    setCommentThreadNodeIds: (jobId, byFingerprint) =>
      setCommentThreadNodeIds(env, jobId, byFingerprint),
    getPostedThreadsForPullRequest: (jobId) =>
      getPostedThreadsForPullRequest(env, jobId),
    getResolvedThreadFeedback: (jobId) =>
      getResolvedThreadFeedback(env, jobId),
    recordResolvedThreadFeedback: (jobId, entries) =>
      recordResolvedThreadFeedback(env, jobId, entries),
    markCommentDispositions: (jobId, byFingerprint) =>
      markCommentDispositions(env, jobId, byFingerprint),
  };
}
