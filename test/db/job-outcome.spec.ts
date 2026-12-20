import { expect, it } from "vitest";
import {
  completeJob,
  failJob,
  findLatestDoneJobByCommitOrPrTitle,
  getJobDetail,
  insertJob,
  markJobReverted,
} from "@codraoss/db/jobs";
import { queryRows } from "@codraoss/db/client";
import { createTestEnv, dbDescribe, sha, uniqueName } from "../helpers";

const env = createTestEnv();

async function createAndMaybeCompleteJob(input: {
  owner?: string;
  repo: string;
  prNumber: number;
  prTitle: string;
  commitSha: string;
  done?: boolean;
}) {
  const job = await insertJob(env, {
    installationId: "123",
    owner: input.owner ?? "test-owner",
    repo: input.repo,
    prNumber: input.prNumber,
    prTitle: input.prTitle,
    prAuthor: "author",
    commitSha: input.commitSha,
    baseSha: sha("b"),
    trigger: "auto",
    headRef: "feature",
    baseRef: "main",
  });

  if (input.done) {
    await completeJob(env, job.id, {
      verdict: "comment",
      fileCount: 1,
      commentCount: 1,
      totalInputTokens: 10,
      totalOutputTokens: 5,
      summaryMarkdown: "done",
      reviewId: null,
      summaryModel: null,
    });
  }

  return job;
}

dbDescribe("job outcome and revert detection", () => {
  it("finds the latest done job by commitSha and ignores non-done jobs", async () => {
    const repo = uniqueName("outcome-commit");
    const targetSha = sha("a1");

    const doneJob = await createAndMaybeCompleteJob({
      repo,
      prNumber: 10,
      prTitle: "Add feature",
      commitSha: targetSha,
      done: true,
    });

    const failedJob = await createAndMaybeCompleteJob({
      repo,
      prNumber: 10,
      prTitle: "Add feature",
      commitSha: targetSha,
      done: false,
    });
    await failJob(env, failedJob.id, "boom");

    const found = await findLatestDoneJobByCommitOrPrTitle(env, {
      owner: "test-owner",
      repo,
      commitSha: targetSha,
      prTitle: "Different title",
    });

    expect(found?.id).toBe(doneJob.id);
    expect(found?.outcome).toBeNull();
    expect(found?.revertedByPrNumber).toBeNull();
    expect(found?.revertedAt).toBeNull();
  });

  it("falls back to prTitle when commitSha does not match (squash merge)", async () => {
    const repo = uniqueName("outcome-title-fallback");
    const title = "Fix race condition in queue";

    const older = await createAndMaybeCompleteJob({
      repo,
      prNumber: 21,
      prTitle: title,
      commitSha: sha("11"),
      done: true,
    });
    const newer = await createAndMaybeCompleteJob({
      repo,
      prNumber: 21,
      prTitle: title,
      commitSha: sha("22"),
      done: true,
    });

    // Ensure distinct created_at ordering even within the same millisecond.
    await queryRows(
      env,
      "UPDATE jobs SET created_at = now() - interval '1 minute' WHERE id = $1",
      [older.id],
    );

    const found = await findLatestDoneJobByCommitOrPrTitle(env, {
      owner: "test-owner",
      repo,
      commitSha: sha("99"),
      prTitle: title,
    });

    expect(found?.id).toBe(newer.id);
  });

  it("marks a job reverted idempotently and exposes outcome fields on getJobDetail", async () => {
    const repo = uniqueName("outcome-mark-reverted");
    const job = await createAndMaybeCompleteJob({
      repo,
      prNumber: 33,
      prTitle: "Refactor worker",
      commitSha: sha("33"),
      done: true,
    });

    await markJobReverted(env, job.id, 44);
    const afterFirst = await getJobDetail(env, job.id);
    expect(afterFirst?.outcome).toBe("reverted");
    expect(afterFirst?.revertedByPrNumber).toBe(44);
    expect(afterFirst?.revertedAt).toEqual(expect.any(String));

    await markJobReverted(env, job.id, 45);
    const afterSecond = await getJobDetail(env, job.id);
    expect(afterSecond?.revertedByPrNumber).toBe(44);
    expect(afterSecond?.revertedAt).toBe(afterFirst?.revertedAt);
  });

  it("isolates lookups across repositories and supports repositoryId filtering", async () => {
    const repoA = uniqueName("outcome-repo-a");
    const repoB = uniqueName("outcome-repo-b");
    const sharedSha = sha("ab");
    const sharedTitle = "Shared PR title";

    const jobA = await createAndMaybeCompleteJob({
      repo: repoA,
      prNumber: 1,
      prTitle: sharedTitle,
      commitSha: sharedSha,
      done: true,
    });
    const jobB = await createAndMaybeCompleteJob({
      repo: repoB,
      prNumber: 1,
      prTitle: sharedTitle,
      commitSha: sharedSha,
      done: true,
    });

    const [{ repository_id: repoAId }] = await queryRows<{
      repository_id: number;
    }>(env, "SELECT repository_id FROM jobs WHERE id = $1", [jobA.id]);

    const foundByOwnerRepo = await findLatestDoneJobByCommitOrPrTitle(env, {
      owner: "test-owner",
      repo: repoB,
      commitSha: sharedSha,
      prTitle: sharedTitle,
    });
    expect(foundByOwnerRepo?.id).toBe(jobB.id);

    const foundByRepoId = await findLatestDoneJobByCommitOrPrTitle(env, {
      repositoryId: repoAId,
      owner: "test-owner",
      repo: repoA,
      commitSha: sha("cd"),
      prTitle: sharedTitle,
    });
    expect(foundByRepoId?.id).toBe(jobA.id);

    const notFound = await findLatestDoneJobByCommitOrPrTitle(env, {
      owner: "test-owner",
      repo: uniqueName("outcome-repo-missing"),
      commitSha: sharedSha,
      prTitle: sharedTitle,
    });
    expect(notFound).toBeNull();
  });

  it("finds a done job by abbreviated 7-39 char commitSha prefix and falls back to prTitle", async () => {
    const repo = uniqueName("outcome-abbrev-sha");
    const fullSha = `deadbeef1234${"0".repeat(28)}`;
    const job = await createAndMaybeCompleteJob({
      repo,
      prNumber: 55,
      prTitle: "Prefix lookup PR",
      commitSha: fullSha,
      done: true,
    });

    const foundShort = await findLatestDoneJobByCommitOrPrTitle(env, {
      owner: "test-owner",
      repo,
      commitSha: "DEADBEE",
      prTitle: "Other title",
    });
    expect(foundShort?.id).toBe(job.id);

    const foundMedium = await findLatestDoneJobByCommitOrPrTitle(env, {
      owner: "test-owner",
      repo,
      commitSha: "deadbeef1234",
      prTitle: "Other title",
    });
    expect(foundMedium?.id).toBe(job.id);

    const foundFallback = await findLatestDoneJobByCommitOrPrTitle(env, {
      owner: "test-owner",
      repo,
      commitSha: "1234567",
      prTitle: "Prefix lookup PR",
    });
    expect(foundFallback?.id).toBe(job.id);
  });
});
