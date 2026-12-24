import { beforeEach, describe, expect, it, vi } from "vitest";
import { jobSummarySchema, type ReviewJobMessage } from "@codraoss/schema";
import { hexToBytes } from "@codraoss/schema/hex";
import { type DbClient, runWithDb } from "@codraoss/db/client";
import {
  type JobRow,
  findPreviousCompletedCommitSha,
  insertJob,
  mapJob,
} from "@codraoss/db/jobs";
import { makeJobStore } from "@codraoss/db/repositories";
import type { ReviewRuntime } from "../../packages/core/src/ports";
import { runReview } from "@codraoss/core";
import { setLoggerSink } from "../../packages/core/src/logger";
import { createInMemoryRuntime } from "../../packages/core/test/in-memory";

const SHA_1 = "1".repeat(40);
const SHA_2 = "2".repeat(40);
const SHA_3 = "3".repeat(40);
const SHA_4 = "4".repeat(40);
const BASE_SHA = "0".repeat(40);
const ISO = "2026-01-01T00:00:00.000Z";
const JOB_UUID = "11111111-2222-4333-8444-555555555555";

function makeJobRow(overrides: Partial<JobRow> = {}): JobRow {
  return {
    id: JOB_UUID, workflow_instance_id: null, installation_id: "42",
    owner: "acme", repo: "widgets", pr_number: 7, pr_title: "Add retry",
    pr_author: "octocat", commit_sha: SHA_2, base_sha: BASE_SHA,
    previous_commit_sha: null, trigger: "auto", status: "queued",
    config_snapshot: null, check_run_id: null, check_run_completed_at: null,
    created_at: ISO, started_at: null, finished_at: null, lease_owner: null,
    lease_expires_at: null, heartbeat_at: null, recovery_count: 0,
    continuation_count: 0, last_queue_message_at: null, total_input_tokens: 0,
    total_output_tokens: 0, verdict: null, file_count: 0, comment_count: 0,
    error_msg: null, head_ref: "feat", base_ref: "main", summary_markdown: null,
    review_id: null, retry_of_job_id: null, review_round: 1, summary_model: null,
    overall_confidence_score: null, steps: [], outcome: null,
    reverted_by_pr_number: null, reverted_at: null, ...overrides,
  };
}

const dummyEnv = {
  HYPERDRIVE: { connectionString: "postgresql://unused:unused@127.0.0.1:5432/unused" },
  APP_KV: { put: async () => {}, get: async () => null, delete: async () => {} },
};

function makeChangeRequestDelivery(
  action: "opened" | "synchronize" | "reopened" | "ready_for_review",
  commitSha: string,
) {
  return {
    delivery_id: `del-${action}-${commitSha.slice(0, 6)}`,
    event_name: "change_request",
    payload: {
      action,
      installationId: "42",
      repository: { owner: "acme", name: "widgets" },
      changeRequest: {
        number: 7, title: "Add a retry", author: "octocat",
        head: { sha: commitSha, ref: "feature" },
        base: { sha: BASE_SHA, ref: "main" },
        draft: false, body: null,
      },
    },
  };
}

async function seedJob(
  runtime: ReviewRuntime,
  commitSha: string,
  opts: { trigger?: "auto" | "mention" | "retry"; done?: boolean } = {},
) {
  const job = await runtime.jobs.insertJob({
    installationId: "42", owner: "acme", repo: "widgets", prNumber: 7,
    prTitle: "PR", prAuthor: "octocat", commitSha, baseSha: BASE_SHA,
    trigger: opts.trigger ?? "auto", headRef: "feature", baseRef: "main",
  });
  if (opts.done) {
    await runtime.jobs.completeJob(job.id, {
      verdict: "approve", fileCount: 1, commentCount: 0,
      totalInputTokens: 1, totalOutputTokens: 1,
      summaryMarkdown: "ok", reviewId: null, summaryModel: null,
    });
  }
  return job;
}

describe("previousCommitSha schema and DB mapping", () => {
  it("supports nullable/optional previousCommitSha on jobSummarySchema and maps BYTEA rows", () => {
    const unset = mapJob(makeJobRow({ previous_commit_sha: null }));
    expect(unset.previousCommitSha).toBeNull();
    expect(mapJob(makeJobRow({ previous_commit_sha: `\\x${SHA_1.toUpperCase()}` })).previousCommitSha).toBe(SHA_1);
    expect(mapJob(makeJobRow({ previous_commit_sha: hexToBytes(SHA_1) })).previousCommitSha).toBe(SHA_1);
    expect(jobSummarySchema.parse({ ...unset, previousCommitSha: undefined }).previousCommitSha).toBeUndefined();
  });

  it("queries latest prior job by PR and returns commitSha only when status is done", async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce([{ status: "done", commit_sha: hexToBytes(SHA_1) }])
      .mockResolvedValueOnce([{ status: "superseded", commit_sha: hexToBytes(SHA_1) }])
      .mockResolvedValueOnce([{ status: "failed", commit_sha: hexToBytes(SHA_1) }])
      .mockResolvedValueOnce([]);
    const client: DbClient = { query, transaction: async (fn) => fn(client) };
    const lookup = { owner: "acme", repo: "widgets", prNumber: 7, excludeJobId: "22222222-2222-4333-8444-555555555555" };

    expect(await runWithDb(dummyEnv, () => findPreviousCompletedCommitSha(dummyEnv, lookup), client)).toBe(SHA_1);
    expect(query.mock.calls[0][0]).toContain("ORDER BY j.created_at DESC, j.id DESC");
    expect(query.mock.calls[0][0]).toContain("LIMIT 1");

    for (let i = 0; i < 3; i++) {
      expect(await runWithDb(dummyEnv, () => findPreviousCompletedCommitSha(dummyEnv, lookup), client)).toBeNull();
    }
  });

  it("persists previousCommitSha via JobStore runtime-agnostically and validates hex input", async () => {
    const query = vi.fn().mockResolvedValue([]);
    const client: DbClient = { query, transaction: async (fn) => fn(client) };
    const store = makeJobStore(dummyEnv);

    await runWithDb(dummyEnv, async () => {
      await store.setJobPreviousCommitSha(JOB_UUID, null);
      expect(query).not.toHaveBeenCalled();

      await store.setJobPreviousCommitSha(JOB_UUID, SHA_1);
      expect(query).toHaveBeenCalledTimes(1);
      expect(query.mock.calls[0][0]).toContain("previous_commit_sha = $2");
      expect(query.mock.calls[0][0]).toContain("status IN ('queued', 'running')");
      expect(query.mock.calls[0][0]).toContain("previous_commit_sha IS NULL");
      expect(query.mock.calls[0][1]).toEqual([JOB_UUID, hexToBytes(SHA_1)]);
    }, client);

    for (const invalidSha of ["not-hex", "deadbeef", "a".repeat(41)]) {
      await expect(
        runWithDb(
          dummyEnv,
          () => store.setJobPreviousCommitSha(JOB_UUID, invalidSha),
          client,
        ),
      ).rejects.toThrow(/Invalid commit SHA hex string/);
    }

    const sha256 = "f".repeat(64);
    await runWithDb(
      dummyEnv,
      () => store.setJobPreviousCommitSha(JOB_UUID, sha256),
      client,
    );
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[1][1]).toEqual([JOB_UUID, hexToBytes(sha256)]);

    const insertQuery = vi
      .fn()
      .mockResolvedValueOnce([{ id: 1 }])
      .mockResolvedValueOnce([makeJobRow({ previous_commit_sha: hexToBytes(SHA_1) })]);
    const insertClient: DbClient = {
      query: insertQuery,
      transaction: async (fn) => fn(insertClient),
    };
    const inserted = await runWithDb(
      dummyEnv,
      () =>
        insertJob(dummyEnv, {
          installationId: "42", owner: "acme", repo: "widgets", prNumber: 7,
          prTitle: "PR", prAuthor: "octocat", commitSha: SHA_2, baseSha: BASE_SHA,
          previousCommitSha: SHA_1, trigger: "auto", headRef: "feat", baseRef: "main",
        }),
      insertClient,
    );
    expect(inserted.previousCommitSha).toBe(SHA_1);
    expect(insertQuery.mock.calls[1][1]).toContainEqual(hexToBytes(SHA_1));
  });
});

describe("synchronize previousCommitSha resolution in review flow", () => {
  beforeEach(() => {
    setLoggerSink({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} });
  });

  it("leaves previousCommitSha null on first push", async () => {
    const syncDelivery = makeChangeRequestDelivery("synchronize", SHA_1);
    const deliveries = new Map([[syncDelivery.delivery_id, syncDelivery]]);
    const { runtime, recorded } = createInMemoryRuntime({ noDefaultJob: true, deliveries });
    const job = await seedJob(runtime, SHA_1);

    const result = await runReview(runtime, {
      jobId: job.id, deliveryId: syncDelivery.delivery_id, phase: "prepare",
    });

    expect(result).toMatchObject({ action: "next_phase", phase: "review" });
    expect(recorded.jobs.get(job.id)?.previousCommitSha).toBeNull();
  });

  it("resolves and persists previousCommitSha across chained synchronize events after completed jobs", async () => {
    const sync2 = makeChangeRequestDelivery("synchronize", SHA_2);
    const sync3 = makeChangeRequestDelivery("synchronize", SHA_3);
    const deliveries = new Map([[sync2.delivery_id, sync2], [sync3.delivery_id, sync3]]);
    const { runtime, recorded } = createInMemoryRuntime({ noDefaultJob: true, deliveries });

    await seedJob(runtime, SHA_1, { done: true });
    const syncJob2 = await seedJob(runtime, SHA_2);
    await runReview(runtime, { jobId: syncJob2.id, deliveryId: sync2.delivery_id, phase: "prepare" });
    expect(recorded.jobs.get(syncJob2.id)?.previousCommitSha).toBe(SHA_1);

    await runtime.jobs.completeJob(syncJob2.id, {
      verdict: "approve", fileCount: 1, commentCount: 0,
      totalInputTokens: 1, totalOutputTokens: 1, summaryMarkdown: "ok", reviewId: null, summaryModel: null,
    });
    const syncJob3 = await seedJob(runtime, SHA_3);
    await runReview(runtime, { jobId: syncJob3.id, deliveryId: sync3.delivery_id, phase: "prepare" });
    expect(recorded.jobs.get(syncJob3.id)?.previousCommitSha).toBe(SHA_2);
  });

  it("leaves previousCommitSha null when the prior job was superseded or failed", async () => {
    const sync3 = makeChangeRequestDelivery("synchronize", SHA_3);
    const sync4 = makeChangeRequestDelivery("synchronize", SHA_4);
    const deliveries = new Map([[sync3.delivery_id, sync3], [sync4.delivery_id, sync4]]);
    const { runtime, recorded } = createInMemoryRuntime({ noDefaultJob: true, deliveries });

    await seedJob(runtime, SHA_1, { done: true });
    const job2 = await seedJob(runtime, SHA_2);
    const job3 = await seedJob(runtime, SHA_3);
    await runtime.jobs.supersedeOlderJobs({
      installationId: "42", owner: "acme", repo: "widgets", prNumber: 7, newJobId: job3.id,
    });
    expect(recorded.jobs.get(job2.id)?.status).toBe("superseded");

    await runReview(runtime, { jobId: job3.id, deliveryId: sync3.delivery_id, phase: "prepare" });
    expect(recorded.jobs.get(job3.id)?.previousCommitSha).toBeNull();

    await runtime.jobs.failJob(job3.id, "model failure");
    const job4 = await seedJob(runtime, SHA_4);
    await runReview(runtime, { jobId: job4.id, deliveryId: sync4.delivery_id, phase: "prepare" });
    expect(recorded.jobs.get(job4.id)?.previousCommitSha).toBeNull();
  });

  it("does not resolve previousCommitSha for non-synchronize events (reopened, ready_for_review, mention, retry)", async () => {
    const reopened = makeChangeRequestDelivery("reopened", SHA_2);
    const ready = makeChangeRequestDelivery("ready_for_review", SHA_3);
    const deliveries = new Map([[reopened.delivery_id, reopened], [ready.delivery_id, ready]]);
    const { runtime, recorded } = createInMemoryRuntime({ noDefaultJob: true, deliveries });
    await seedJob(runtime, SHA_1, { done: true });

    for (const [deliveryId, trigger, commitSha] of [
      [reopened.delivery_id, "auto", SHA_2],
      [ready.delivery_id, "auto", SHA_3],
      ["missing-del", "mention", SHA_2],
      ["missing-del-2", "retry", SHA_2],
    ] as const) {
      const job = await seedJob(runtime, commitSha, { trigger });
      await runReview(runtime, { jobId: job.id, deliveryId, phase: "prepare" });
      expect(recorded.jobs.get(job.id)?.previousCommitSha).toBeNull();
      await runtime.jobs.completeJob(job.id, {
        verdict: "approve", fileCount: 1, commentCount: 0,
        totalInputTokens: 1, totalOutputTokens: 1, summaryMarkdown: "ok", reviewId: null, summaryModel: null,
      });
    }
  });

  it("resolves previousCommitSha on raw webhook path (!message.jobId) and stays idempotent on retry", async () => {
    const syncDelivery = makeChangeRequestDelivery("synchronize", SHA_3);
    const { runtime, recorded } = createInMemoryRuntime({
      noDefaultJob: true,
      deliveries: new Map([[syncDelivery.delivery_id, syncDelivery]]),
    });
    await seedJob(runtime, SHA_1, { done: true });

    const res = await runReview(runtime, {
      deliveryId: "raw-sync-1",
      eventName: "pull_request",
      payload: {
        action: "synchronize",
        installation: { id: 42 },
        repository: { owner: { login: "acme" }, name: "widgets" },
        pull_request: {
          number: 7, title: "PR", user: { login: "octocat" },
          head: { sha: SHA_2, ref: "feature" }, base: { sha: BASE_SHA, ref: "main" },
          draft: false, body: null,
        },
      },
    } as ReviewJobMessage);

    expect(res).toMatchObject({ action: "next_phase", phase: "review" });
    const createdJob = recorded.jobs.get((res as { jobId: string }).jobId)!;
    expect(createdJob.previousCommitSha).toBe(SHA_1);

    // Calling runReview again with an already-persisted previousCommitSha skips re-writing.
    const callsBefore = recorded.calls.filter((c) => c === "setJobPreviousCommitSha").length;
    await runReview(runtime, {
      jobId: createdJob.id,
      deliveryId: syncDelivery.delivery_id,
      phase: "review",
    });
    expect(recorded.jobs.get(createdJob.id)?.previousCommitSha).toBe(SHA_1);
    expect(recorded.calls.filter((c) => c === "setJobPreviousCommitSha").length).toBe(callsBefore);
  });

  it("resolves previousCommitSha when resuming an in-flight duplicate raw webhook job and skips if Preparation is done", async () => {
    const { runtime, recorded } = createInMemoryRuntime({ noDefaultJob: true });
    await seedJob(runtime, SHA_1, { done: true });

    const inFlight = await seedJob(runtime, SHA_2);
    runtime.jobs.findExistingJobForHead = async () => recorded.jobs.get(inFlight.id) ?? null;

    const rawSyncMessage = {
      deliveryId: "raw-dup-1",
      eventName: "pull_request",
      payload: {
        action: "synchronize",
        installation: { id: 42 },
        repository: { owner: { login: "acme" }, name: "widgets" },
        pull_request: {
          number: 7, title: "PR", user: { login: "octocat" },
          head: { sha: SHA_2, ref: "feature" }, base: { sha: BASE_SHA, ref: "main" },
          draft: false, body: null,
        },
      },
    } as ReviewJobMessage;

    const res = await runReview(runtime, rawSyncMessage);
    expect(res).toMatchObject({ action: "next_phase", phase: "review", jobId: inFlight.id });
    expect(recorded.jobs.get(inFlight.id)?.previousCommitSha).toBe(SHA_1);

    // If Preparation is already done on an in-flight duplicate, do not re-resolve.
    const preparedDup = await seedJob(runtime, SHA_3);
    const existing = recorded.jobs.get(preparedDup.id)!;
    recorded.jobs.set(preparedDup.id, {
      ...existing,
      status: "running",
      steps: [{ name: "Preparation", status: "done", startedAt: ISO, finishedAt: ISO }],
    });
    runtime.jobs.findExistingJobForHead = async () => recorded.jobs.get(preparedDup.id) ?? null;

    await runReview(runtime, {
      ...rawSyncMessage,
      deliveryId: "raw-dup-2",
      payload: {
        ...(rawSyncMessage.payload as any),
        pull_request: { ...(rawSyncMessage.payload as any).pull_request, head: { sha: SHA_3, ref: "feature" } },
      },
    } as ReviewJobMessage);
    expect(recorded.jobs.get(preparedDup.id)?.previousCommitSha).toBeNull();
  });

  it("falls back cleanly to null when webhook delivery lookup fails", async () => {
    const { runtime, recorded } = createInMemoryRuntime({ noDefaultJob: true });
    runtime.webhooks.getWebhookDelivery = async () => {
      throw new Error("delivery read failed");
    };
    const job = await seedJob(runtime, SHA_2);

    const res = await runReview(runtime, {
      jobId: job.id, deliveryId: "failing-delivery", phase: "prepare",
    });

    expect(res).toMatchObject({ action: "next_phase", phase: "review" });
    expect(recorded.jobs.get(job.id)?.previousCommitSha).toBeNull();
  });
});
