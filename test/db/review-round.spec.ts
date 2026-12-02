import { expect, it } from "vitest";
import {
  cancelJob,
  completeJob,
  failJob,
  insertJob,
  supersedeOlderJobs,
} from "@codraoss/db/jobs";
import { createTestEnv, dbDescribe, sha, uniqueName } from "../helpers";

const env = createTestEnv();

async function newJob(repo: string, prNumber: number, commitSeed: string) {
  return insertJob(env, {
    installationId: "123",
    owner: "test-owner",
    repo,
    prNumber,
    prTitle: "Review round",
    prAuthor: "author",
    commitSha: sha(commitSeed),
    baseSha: sha("base"),
    trigger: "auto",
    headRef: "feature",
    baseRef: "main",
  });
}

async function markDone(jobId: string) {
  await completeJob(env, jobId, {
    verdict: "comment",
    fileCount: 1,
    commentCount: 1,
    totalInputTokens: 1,
    totalOutputTokens: 1,
    summaryMarkdown: "done",
    reviewId: null,
    summaryModel: null,
  });
}

dbDescribe("insertJob review_round", () => {
  it("assigns reviewRound 1 to the first job on a pull request", async () => {
    const repo = uniqueName("review-round-first");
    const job = await newJob(repo, 7, "c1");
    expect(job.reviewRound).toBe(1);
  });

  it("increments after done or failed jobs, but not superseded or cancelled ones", async () => {
    const repo = uniqueName("review-round-inc");
    const first = await newJob(repo, 11, "c1");
    expect(first.reviewRound).toBe(1);

    const queuedIgnored = await newJob(repo, 11, "c-queued");
    expect(queuedIgnored.reviewRound).toBe(1);

    await markDone(first.id);
    const afterDone = await newJob(repo, 11, "c2");
    expect(afterDone.reviewRound).toBe(2);

    await failJob(env, afterDone.id, "review failed");
    const afterFailed = await newJob(repo, 11, "c3");
    expect(afterFailed.reviewRound).toBe(3);

    const cancelled = await newJob(repo, 11, "c-cancel");
    expect(cancelled.reviewRound).toBe(3);
    const cancelledOk = await cancelJob(env, cancelled.id);
    expect(cancelledOk).toBe(true);

    const afterCancelled = await newJob(repo, 11, "c4");
    expect(afterCancelled.reviewRound).toBe(3);

    const superseded = await newJob(repo, 11, "c-super");
    expect(superseded.reviewRound).toBe(3);
    const n = await supersedeOlderJobs(env, {
      installationId: "123",
      owner: "test-owner",
      repo,
      prNumber: 11,
      newJobId: afterCancelled.id,
    });
    expect(n).toBeGreaterThanOrEqual(1);

    const afterSuperseded = await newJob(repo, 11, "c5");
    expect(afterSuperseded.reviewRound).toBe(3);
  });

  it("counts rounds independently per pull request", async () => {
    const repo = uniqueName("review-round-pr");
    const pr1 = await newJob(repo, 1, "a1");
    await markDone(pr1.id);
    const pr1b = await newJob(repo, 1, "a2");
    const pr2 = await newJob(repo, 2, "b1");
    expect(pr1b.reviewRound).toBe(2);
    expect(pr2.reviewRound).toBe(1);
  });
});
