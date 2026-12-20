import { expect, it } from "vitest";
import { queryRows } from "@codraoss/db/client";
import {
  getPostedThreadsForPullRequest,
  markCommentsPosted,
  setCommentThreadNodeIds,
  upsertFileReview,
} from "@codraoss/db/file-reviews";
import { insertJob } from "@codraoss/db/jobs";
import type { ParsedReviewComment } from "@codraoss/schema";
import { createTestEnv, dbDescribe, sha, uniqueName } from "../helpers";

const env = createTestEnv();

const finding = (
  over: Partial<ParsedReviewComment> = {},
): ParsedReviewComment => ({
  path: "src/app.ts",
  line: 12,
  position: 1,
  severity: "P1",
  category: "quality",
  title: "Missing guard",
  body: "Check null before dereferencing.",
  fingerprint: "fp-thread-1",
  fingerprintV2: "fpv2-thread-1",
  anchorHash: "anchor-thread-1",
  ...over,
});

async function seedJob(repo: string, prNumber: number, commitSha: string) {
  const job = await insertJob(env, {
    installationId: "123",
    owner: "test-owner",
    repo,
    prNumber,
    prTitle: "Thread node ID PR",
    prAuthor: "author",
    commitSha,
    baseSha: sha("0"),
    trigger: "auto",
    headRef: "feature",
    baseRef: "main",
  });
  return job.id;
}

dbDescribe("review_comments github_thread_node_id persistence", () => {
  it("has column github_thread_node_id and partial index from migration 007", async () => {
    const cols = await queryRows<{ column_name: string; is_nullable: string }>(
      env,
      `SELECT column_name, is_nullable
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'review_comments'
         AND column_name = 'github_thread_node_id'`,
    );
    expect(cols).toEqual([
      { column_name: "github_thread_node_id", is_nullable: "YES" },
    ]);

    const indexes = await queryRows<{ indexname: string }>(
      env,
      `SELECT indexname
       FROM pg_indexes
       WHERE schemaname = 'public'
         AND tablename = 'review_comments'
         AND indexname = 'review_comments_thread_node_id_idx'`,
    );
    expect(indexes).toHaveLength(1);
  });

  it("persists github_thread_node_id only for posted comments without overwriting existing IDs", async () => {
    const repo = uniqueName("thread-node-set");
    const jobId = await seedJob(repo, 10, sha("1"));
    const postedComment = finding({ fingerprint: "fp-posted" });
    const unpostedComment = finding({
      line: 24,
      title: "Unposted finding",
      fingerprint: "fp-unposted",
    });

    await upsertFileReview(env, jobId, {
      filePath: "src/app.ts",
      fileStatus: "done",
      modelUsed: "test-model",
      diffLineCount: 10,
      diffInput: null,
      rawAiOutput: null,
      parsedComments: [postedComment, unpostedComment],
      inputTokens: 10,
      outputTokens: 5,
      durationMs: 25,
      verdict: "comment",
      fileSummary: "summary",
      errorMessage: null,
    });

    await markCommentsPosted(env, jobId, ["fp-posted"]);
    await setCommentThreadNodeIds(
      env,
      jobId,
      new Map([
        ["fp-posted", "PRRT_first"],
        ["fp-unposted", "PRRT_should_ignore"],
      ]),
    );
    // Repeat call with a different ID must NOT overwrite the already-stored ID.
    await setCommentThreadNodeIds(
      env,
      jobId,
      new Map([["fp-posted", "PRRT_overwrite"]]),
    );

    const rows = await queryRows<{
      fingerprint: string;
      posted: boolean;
      github_thread_node_id: string | null;
    }>(
      env,
      `SELECT rc.fingerprint, rc.posted, rc.github_thread_node_id
       FROM review_comments rc
       JOIN file_reviews fr ON fr.id = rc.file_review_id
       WHERE fr.job_id = $1::uuid
       ORDER BY rc.id ASC`,
      [jobId],
    );

    expect(rows).toEqual([
      {
        fingerprint: "fp-posted",
        posted: true,
        github_thread_node_id: "PRRT_first",
      },
      {
        fingerprint: "fp-unposted",
        posted: false,
        github_thread_node_id: null,
      },
    ]);
  });

  it("queries prior posted threads for the same PR and isolates current job and other PRs", async () => {
    const repo = uniqueName("thread-node-query");
    const otherRepo = uniqueName("thread-node-other-repo");

    const job1 = await seedJob(repo, 20, sha("a"));
    const job2 = await seedJob(repo, 20, sha("b"));
    const otherPrJob = await seedJob(repo, 21, sha("c"));
    const otherRepoJob = await seedJob(otherRepo, 20, sha("d"));

    await upsertFileReview(env, job1, {
      filePath: "src/app.ts",
      fileStatus: "done",
      modelUsed: "test-model",
      diffLineCount: 10,
      diffInput: null,
      rawAiOutput: null,
      parsedComments: [finding({ fingerprint: "fp-j1" })],
      inputTokens: 1,
      outputTokens: 1,
      durationMs: 1,
      verdict: "comment",
      fileSummary: "ok",
      errorMessage: null,
    });
    await markCommentsPosted(env, job1, ["fp-j1"]);
    await setCommentThreadNodeIds(
      env,
      job1,
      new Map([["fp-j1", "PRRT_job1"]]),
    );

    await upsertFileReview(env, job2, {
      filePath: "src/app.ts",
      fileStatus: "done",
      modelUsed: "test-model",
      diffLineCount: 10,
      diffInput: null,
      rawAiOutput: null,
      parsedComments: [finding({ line: 30, fingerprint: "fp-j2" })],
      inputTokens: 1,
      outputTokens: 1,
      durationMs: 1,
      verdict: "comment",
      fileSummary: "ok",
      errorMessage: null,
    });
    await markCommentsPosted(env, job2, ["fp-j2"]);
    await setCommentThreadNodeIds(
      env,
      job2,
      new Map([["fp-j2", "PRRT_job2"]]),
    );

    await upsertFileReview(env, otherPrJob, {
      filePath: "src/app.ts",
      fileStatus: "done",
      modelUsed: "test-model",
      diffLineCount: 10,
      diffInput: null,
      rawAiOutput: null,
      parsedComments: [finding({ fingerprint: "fp-other-pr" })],
      inputTokens: 1,
      outputTokens: 1,
      durationMs: 1,
      verdict: "comment",
      fileSummary: "ok",
      errorMessage: null,
    });
    await markCommentsPosted(env, otherPrJob, ["fp-other-pr"]);
    await setCommentThreadNodeIds(
      env,
      otherPrJob,
      new Map([["fp-other-pr", "PRRT_other_pr"]]),
    );

    await upsertFileReview(env, otherRepoJob, {
      filePath: "src/app.ts",
      fileStatus: "done",
      modelUsed: "test-model",
      diffLineCount: 10,
      diffInput: null,
      rawAiOutput: null,
      parsedComments: [finding({ fingerprint: "fp-other-repo" })],
      inputTokens: 1,
      outputTokens: 1,
      durationMs: 1,
      verdict: "comment",
      fileSummary: "ok",
      errorMessage: null,
    });
    await markCommentsPosted(env, otherRepoJob, ["fp-other-repo"]);
    await setCommentThreadNodeIds(
      env,
      otherRepoJob,
      new Map([["fp-other-repo", "PRRT_other_repo"]]),
    );

    expect(await getPostedThreadsForPullRequest(env, job1)).toEqual([
      expect.objectContaining({
        github_thread_node_id: "PRRT_job2",
        path: "src/app.ts",
        line: 30,
        fingerprint: "fp-j2",
      }),
    ]);

    expect(await getPostedThreadsForPullRequest(env, job2)).toEqual([
      expect.objectContaining({
        github_thread_node_id: "PRRT_job1",
        path: "src/app.ts",
        line: 12,
        fingerprint: "fp-j1",
        fingerprint_v2: "fpv2-thread-1",
        anchor_hash: "anchor-thread-1",
        title: "Missing guard",
      }),
    ]);
  });
});
