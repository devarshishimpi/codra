import { expect, it } from "vitest";
import {
  cancelJob,
  completeJob,
  failJob,
  findExistingJobForHead,
  findPreviousCompletedCommitSha,
  getJobDetail,
  insertJob,
  setJobPreviousCommitSha,
  supersedeOlderJobs,
} from "@codraoss/db/jobs";
import { queryRows } from "@codraoss/db/client";
import { createTestEnv, dbDescribe, sha, uniqueName } from "../helpers";

const env = createTestEnv();

async function createJob(input: {
  owner?: string;
  repo: string;
  prNumber: number;
  commitSha: string;
  previousCommitSha?: string | null;
  trigger?: "auto" | "mention" | "retry";
}) {
  return insertJob(env, {
    installationId: "123",
    owner: input.owner ?? "test-owner",
    repo: input.repo,
    prNumber: input.prNumber,
    prTitle: "Incremental PR",
    prAuthor: "author",
    commitSha: input.commitSha,
    baseSha: sha("0"),
    previousCommitSha: input.previousCommitSha ?? null,
    trigger: input.trigger ?? "auto",
    headRef: "feature",
    baseRef: "main",
  });
}

async function markDone(jobId: string) {
  await completeJob(env, jobId, {
    verdict: "approve",
    fileCount: 1,
    commentCount: 0,
    totalInputTokens: 10,
    totalOutputTokens: 5,
    summaryMarkdown: "LGTM",
    reviewId: null,
    summaryModel: null,
  });
}

dbDescribe("previous_commit_sha persistence and resolution", () => {
  it("persists previousCommitSha on insertJob and exposes it on getJobDetail and findExistingJobForHead", async () => {
    const repo = uniqueName("prev-sha-insert");
    const prevSha = sha("1");
    const headSha = sha("2");

    const withoutPrev = await createJob({ repo, prNumber: 1, commitSha: prevSha });
    expect(withoutPrev.previousCommitSha).toBeNull();

    const withPrev = await createJob({
      repo,
      prNumber: 2,
      commitSha: headSha,
      previousCommitSha: prevSha,
    });
    expect(withPrev.previousCommitSha).toBe(prevSha);

    const detail = await getJobDetail(env, withPrev.id);
    expect(detail?.previousCommitSha).toBe(prevSha);

    const found = await findExistingJobForHead(env, {
      owner: "test-owner",
      repo,
      prNumber: 2,
      commitSha: headSha,
      trigger: "auto",
    });
    expect(found?.previousCommitSha).toBe(prevSha);
  });

  it("returns null on first push when no prior job exists for the PR", async () => {
    const repo = uniqueName("prev-sha-first");
    const first = await createJob({ repo, prNumber: 10, commitSha: sha("a") });

    const prev = await findPreviousCompletedCommitSha(env, {
      owner: "test-owner",
      repo,
      prNumber: 10,
      excludeJobId: first.id,
    });
    expect(prev).toBeNull();
  });

  it("returns the commitSha of the most recently completed job on the same PR", async () => {
    const repo = uniqueName("prev-sha-done");
    const job1 = await createJob({ repo, prNumber: 11, commitSha: sha("1") });
    await markDone(job1.id);

    const job2 = await createJob({ repo, prNumber: 11, commitSha: sha("2") });
    await markDone(job2.id);

    await queryRows(
      env,
      "UPDATE jobs SET created_at = now() - interval '2 minutes' WHERE id = $1",
      [job1.id],
    );
    await queryRows(
      env,
      "UPDATE jobs SET created_at = now() - interval '1 minute' WHERE id = $1",
      [job2.id],
    );

    const job3 = await createJob({ repo, prNumber: 11, commitSha: sha("3") });
    const prev = await findPreviousCompletedCommitSha(env, {
      owner: "test-owner",
      repo,
      prNumber: 11,
      excludeJobId: job3.id,
    });
    expect(prev).toBe(sha("2"));
  });

  it("returns null when the most recent prior job was superseded instead of falling back to an older done job", async () => {
    const repo = uniqueName("prev-sha-superseded");
    const job1 = await createJob({ repo, prNumber: 12, commitSha: sha("1") });
    await markDone(job1.id);

    const job2 = await createJob({ repo, prNumber: 12, commitSha: sha("2") });
    const job3 = await createJob({ repo, prNumber: 12, commitSha: sha("3") });
    await supersedeOlderJobs(env, {
      installationId: "123",
      owner: "test-owner",
      repo,
      prNumber: 12,
      newJobId: job3.id,
    });

    await queryRows(
      env,
      "UPDATE jobs SET created_at = now() - interval '2 minutes' WHERE id = $1",
      [job1.id],
    );
    await queryRows(
      env,
      "UPDATE jobs SET created_at = now() - interval '1 minute' WHERE id = $1",
      [job2.id],
    );

    const prev = await findPreviousCompletedCommitSha(env, {
      owner: "test-owner",
      repo,
      prNumber: 12,
      excludeJobId: job3.id,
    });
    expect(prev).toBeNull();
  });

  it("returns null when the most recent prior job is failed, cancelled, or still queued", async () => {
    const repo = uniqueName("prev-sha-non-done");

    const donePr1 = await createJob({ repo, prNumber: 1, commitSha: sha("1") });
    await markDone(donePr1.id);
    const failedPr1 = await createJob({ repo, prNumber: 1, commitSha: sha("2") });
    await failJob(env, failedPr1.id, "boom");
    await queryRows(
      env,
      "UPDATE jobs SET created_at = now() - interval '2 minutes' WHERE id = $1",
      [donePr1.id],
    );
    await queryRows(
      env,
      "UPDATE jobs SET created_at = now() - interval '1 minute' WHERE id = $1",
      [failedPr1.id],
    );
    const syncAfterFail = await createJob({ repo, prNumber: 1, commitSha: sha("3") });
    expect(
      await findPreviousCompletedCommitSha(env, {
        owner: "test-owner",
        repo,
        prNumber: 1,
        excludeJobId: syncAfterFail.id,
      }),
    ).toBeNull();

    const cancelledPr2 = await createJob({ repo, prNumber: 2, commitSha: sha("4") });
    await cancelJob(env, cancelledPr2.id);
    await queryRows(
      env,
      "UPDATE jobs SET created_at = now() - interval '1 minute' WHERE id = $1",
      [cancelledPr2.id],
    );
    const syncAfterCancel = await createJob({ repo, prNumber: 2, commitSha: sha("5") });
    expect(
      await findPreviousCompletedCommitSha(env, {
        owner: "test-owner",
        repo,
        prNumber: 2,
        excludeJobId: syncAfterCancel.id,
      }),
    ).toBeNull();

    const queuedPr3 = await createJob({ repo, prNumber: 3, commitSha: sha("6") });
    await queryRows(
      env,
      "UPDATE jobs SET created_at = now() - interval '1 minute' WHERE id = $1",
      [queuedPr3.id],
    );
    const syncAfterQueued = await createJob({ repo, prNumber: 3, commitSha: sha("7") });
    expect(
      await findPreviousCompletedCommitSha(env, {
        owner: "test-owner",
        repo,
        prNumber: 3,
        excludeJobId: syncAfterQueued.id,
      }),
    ).toBeNull();
  });

  it("isolates lookups across repositories and pull request numbers", async () => {
    const repoA = uniqueName("prev-sha-repo-a");
    const repoB = uniqueName("prev-sha-repo-b");

    const jobA1 = await createJob({ repo: repoA, prNumber: 1, commitSha: sha("a") });
    await markDone(jobA1.id);

    const jobB1 = await createJob({ repo: repoB, prNumber: 1, commitSha: sha("b") });
    await markDone(jobB1.id);

    const jobA2 = await createJob({ repo: repoA, prNumber: 2, commitSha: sha("c") });
    expect(
      await findPreviousCompletedCommitSha(env, {
        owner: "test-owner",
        repo: repoA,
        prNumber: 2,
        excludeJobId: jobA2.id,
      }),
    ).toBeNull();
    expect(
      await findPreviousCompletedCommitSha(env, {
        owner: "test-owner",
        repo: repoA,
        prNumber: 1,
      }),
    ).toBe(sha("a"));
    expect(
      await findPreviousCompletedCommitSha(env, {
        owner: "test-owner",
        repo: repoB,
        prNumber: 1,
      }),
    ).toBe(sha("b"));
  });

  it("setJobPreviousCommitSha sets once on active jobs and ignores terminal jobs", async () => {
    const repo = uniqueName("prev-sha-update");
    const activeJob = await createJob({ repo, prNumber: 20, commitSha: sha("1") });

    await setJobPreviousCommitSha(env, activeJob.id, sha("a"));
    await setJobPreviousCommitSha(env, activeJob.id, sha("b"));
    const detail = await getJobDetail(env, activeJob.id);
    expect(detail?.previousCommitSha).toBe(sha("a"));

    const doneJob = await createJob({ repo, prNumber: 21, commitSha: sha("2") });
    await markDone(doneJob.id);
    await setJobPreviousCommitSha(env, doneJob.id, sha("c"));
    const doneDetail = await getJobDetail(env, doneJob.id);
    expect(doneDetail?.previousCommitSha).toBeNull();
  });
});
