import { describe, expect, it, vi } from "vitest";
import { jobOutcomes, jobSummarySchema } from "@codraoss/schema";
import { hexToBytes } from "@codraoss/schema/hex";
import { type DbClient, runWithDb } from "@codraoss/db/client";
import {
  type JobRow,
  findLatestDoneJobByCommitOrPrTitle,
  mapJob,
  markJobReverted,
} from "@codraoss/db/jobs";
import { createInMemoryRuntime } from "../packages/core/test/in-memory";

const JOB_ID = "11111111-2222-4333-8444-555555555555";
const COMMIT_SHA = "a".repeat(40);
const ISO = "2026-01-01T00:00:00.000Z";

function makeJobRow(overrides: Partial<JobRow> = {}): JobRow {
  return {
    id: JOB_ID,
    workflow_instance_id: null,
    installation_id: "42",
    owner: "acme",
    repo: "widgets",
    pr_number: 7,
    pr_title: "Add retry",
    pr_author: "octocat",
    commit_sha: COMMIT_SHA,
    base_sha: "b".repeat(40),
    trigger: "auto",
    status: "done",
    config_snapshot: null,
    check_run_id: null,
    check_run_completed_at: null,
    created_at: ISO,
    started_at: ISO,
    finished_at: ISO,
    lease_owner: null,
    lease_expires_at: null,
    heartbeat_at: null,
    recovery_count: 0,
    continuation_count: 0,
    last_queue_message_at: null,
    total_input_tokens: 10,
    total_output_tokens: 5,
    verdict: "approve",
    file_count: 1,
    comment_count: 0,
    error_msg: null,
    head_ref: "feat",
    base_ref: "main",
    summary_markdown: "LGTM",
    review_id: null,
    retry_of_job_id: null,
    review_round: 1,
    summary_model: null,
    overall_confidence_score: 0.9,
    steps: [],
    outcome: null,
    reverted_by_pr_number: null,
    reverted_at: null,
    ...overrides,
  };
}

const dummyEnv = {
  HYPERDRIVE: { connectionString: "postgresql://unused:unused@127.0.0.1:5432/unused" },
  APP_KV: {
    put: async () => {},
    get: async () => null,
    delete: async () => {},
  },
};

describe("job outcome schema & mapping", () => {
  it("supports nullable/optional outcome fields on jobSummarySchema", () => {
    expect(jobOutcomes).toEqual(["reverted"]);

    const base = mapJob(makeJobRow());
    expect(base.outcome).toBeNull();
    expect(base.revertedByPrNumber).toBeNull();
    expect(base.revertedAt).toBeNull();

    const reverted = mapJob(
      makeJobRow({
        outcome: "reverted",
        reverted_by_pr_number: 99,
        reverted_at: "2026-02-01T12:00:00.000Z",
      }),
    );
    expect(reverted.outcome).toBe("reverted");
    expect(reverted.revertedByPrNumber).toBe(99);
    expect(reverted.revertedAt).toBe("2026-02-01T12:00:00.000Z");

    const parsedDate = jobSummarySchema.parse({
      ...base,
      outcome: "reverted",
      revertedByPrNumber: 12,
      revertedAt: new Date("2026-03-01T00:00:00.000Z"),
    });
    expect(parsedDate.revertedAt).toBe("2026-03-01T00:00:00.000Z");

    expect(() =>
      jobSummarySchema.parse({ ...base, outcome: "unknown" }),
    ).toThrow();
  });
});

describe("findLatestDoneJobByCommitOrPrTitle & markJobReverted (mocked DbClient)", () => {
  it("queries commit_sha as BYTEA via hexToBytes first and skips pr_title when matched", async () => {
    const row = makeJobRow({ outcome: null });
    const query = vi.fn().mockResolvedValueOnce([row]);
    const client: DbClient = {
      query,
      transaction: async (fn) => fn(client),
    };

    const result = await runWithDb(dummyEnv, () =>
      findLatestDoneJobByCommitOrPrTitle(dummyEnv, {
        owner: "acme",
        repo: "widgets",
        commitSha: COMMIT_SHA,
        prTitle: "Add retry",
      }),
    client);

    expect(result?.id).toBe(JOB_ID);
    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain("r.owner = $1 AND r.repo = $2");
    expect(sql).toContain("j.commit_sha = $3");
    expect(sql).toContain("j.status = 'done'");
    expect(params).toEqual(["acme", "widgets", hexToBytes(COMMIT_SHA)]);
  });

  it("falls back to pr_title using repositoryId when commit_sha has no match", async () => {
    const row = makeJobRow({ pr_title: "Squashed PR" });
    const query = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([row]);
    const client: DbClient = {
      query,
      transaction: async (fn) => fn(client),
    };

    const result = await runWithDb(dummyEnv, () =>
      findLatestDoneJobByCommitOrPrTitle(dummyEnv, {
        repositoryId: 42,
        owner: "acme",
        repo: "widgets",
        commitSha: "f".repeat(40),
        prTitle: "Squashed PR",
      }),
    client);

    expect(result?.id).toBe(JOB_ID);
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[0][0]).toContain("j.repository_id = $1");
    expect(query.mock.calls[0][1]).toEqual([42, hexToBytes("f".repeat(40))]);
    expect(query.mock.calls[1][0]).toContain("j.pr_title = $2");
    expect(query.mock.calls[1][1]).toEqual([42, "Squashed PR"]);
  });

  it("returns null without querying when neither commitSha nor prTitle is provided", async () => {
    const query = vi.fn();
    const client: DbClient = {
      query,
      transaction: async (fn) => fn(client),
    };

    const result = await runWithDb(dummyEnv, () =>
      findLatestDoneJobByCommitOrPrTitle(dummyEnv, {
        owner: "acme",
        repo: "widgets",
        commitSha: null,
        prTitle: "   ",
      }),
    client);

    expect(result).toBeNull();
    expect(query).not.toHaveBeenCalled();
  });

  it("skips commit_sha for odd-length, non-hex, and <7-char SHAs and trims prTitle", async () => {
    const row = makeJobRow({ pr_title: "Squashed PR" });
    for (const invalidSha of ["abc", "g".repeat(40), "deadbe"]) {
      const query = vi.fn().mockResolvedValueOnce([row]);
      const client: DbClient = {
        query,
        transaction: async (fn) => fn(client),
      };

      const result = await runWithDb(
        dummyEnv,
        () =>
          findLatestDoneJobByCommitOrPrTitle(dummyEnv, {
            owner: "acme",
            repo: "widgets",
            commitSha: invalidSha,
            prTitle: "  Squashed PR  ",
          }),
        client,
      );

      expect(result?.id).toBe(JOB_ID);
      expect(query).toHaveBeenCalledTimes(1);
      expect(query.mock.calls[0][0]).toContain("j.pr_title = $3");
      expect(query.mock.calls[0][1]).toEqual(["acme", "widgets", "Squashed PR"]);
    }
  });

  it("matches abbreviated 7-39 hex SHAs via lowercase prefix LIKE and falls back to prTitle", async () => {
    const row = makeJobRow({ outcome: null });
    const queryMatch = vi.fn().mockResolvedValueOnce([row]);
    const clientMatch: DbClient = {
      query: queryMatch,
      transaction: async (fn) => fn(clientMatch),
    };

    const matched = await runWithDb(
      dummyEnv,
      () =>
        findLatestDoneJobByCommitOrPrTitle(dummyEnv, {
          owner: "acme",
          repo: "widgets",
          commitSha: "  DEADBEEF12  ",
        }),
      clientMatch,
    );

    expect(matched?.id).toBe(JOB_ID);
    expect(queryMatch).toHaveBeenCalledTimes(1);
    expect(queryMatch.mock.calls[0][0]).toContain(
      "encode(j.commit_sha, 'hex') LIKE $3 || '%'",
    );
    expect(queryMatch.mock.calls[0][1]).toEqual(["acme", "widgets", "deadbeef12"]);

    const queryFallback = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([row]);
    const clientFallback: DbClient = {
      query: queryFallback,
      transaction: async (fn) => fn(clientFallback),
    };

    const fellBack = await runWithDb(
      dummyEnv,
      () =>
        findLatestDoneJobByCommitOrPrTitle(dummyEnv, {
          owner: "acme",
          repo: "widgets",
          commitSha: "abcdef1",
          prTitle: "Add retry",
        }),
      clientFallback,
    );

    expect(fellBack?.id).toBe(JOB_ID);
    expect(queryFallback).toHaveBeenCalledTimes(2);
    expect(queryFallback.mock.calls[0][1]).toEqual(["acme", "widgets", "abcdef1"]);
    expect(queryFallback.mock.calls[1][1]).toEqual(["acme", "widgets", "Add retry"]);
  });

  it("accepts 64-char SHA-256 commitSha values for commit_sha lookup", async () => {
    const sha256 = "c".repeat(64);
    const row = makeJobRow({ commit_sha: sha256 });
    const query = vi.fn().mockResolvedValueOnce([row]);
    const client: DbClient = {
      query,
      transaction: async (fn) => fn(client),
    };

    const result = await runWithDb(
      dummyEnv,
      () =>
        findLatestDoneJobByCommitOrPrTitle(dummyEnv, {
          owner: "acme",
          repo: "widgets",
          commitSha: sha256,
        }),
      client,
    );

    expect(result?.id).toBe(JOB_ID);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][0]).toContain("j.commit_sha = $3");
    expect(query.mock.calls[0][1]).toEqual(["acme", "widgets", hexToBytes(sha256)]);
  });

  it("issues first-write-wins markJobReverted SQL update", async () => {
    const query = vi.fn().mockResolvedValueOnce([]);
    const client: DbClient = {
      query,
      transaction: async (fn) => fn(client),
    };

    await runWithDb(dummyEnv, () => markJobReverted(dummyEnv, JOB_ID, 88), client);

    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain("outcome = 'reverted'");
    expect(sql).toContain("reverted_by_pr_number = COALESCE(reverted_by_pr_number, $2)");
    expect(sql).toContain("reverted_at = COALESCE(reverted_at, now())");
    expect(params).toEqual([JOB_ID, 88]);
  });
});

describe("in-memory JobStore revert methods", () => {
  it("finds done jobs by commit or PR title and marks them reverted idempotently", async () => {
    const { runtime, recorded, now } = createInMemoryRuntime({
      job: {
        id: JOB_ID,
        status: "done",
        prTitle: "Ship feature",
        commitSha: COMMIT_SHA,
      },
    });

    const byCommit = await runtime.jobs.findLatestDoneJobByCommitOrPrTitle({
      owner: "acme",
      repo: "widgets",
      commitSha: COMMIT_SHA,
    });
    expect(byCommit?.id).toBe(JOB_ID);

    const byTitle = await runtime.jobs.findLatestDoneJobByCommitOrPrTitle({
      owner: "acme",
      repo: "widgets",
      commitSha: "deadbeef",
      prTitle: "  Ship feature  ",
    });
    expect(byTitle?.id).toBe(JOB_ID);

    await runtime.jobs.markJobReverted(JOB_ID, 101);
    const first = recorded.jobs.get(JOB_ID);
    expect(first?.outcome).toBe("reverted");
    expect(first?.revertedByPrNumber).toBe(101);
    expect(first?.revertedAt).toEqual(expect.any(String));

    now.value += 60_000;
    await runtime.jobs.markJobReverted(JOB_ID, 202);
    const second = recorded.jobs.get(JOB_ID);
    expect(second?.revertedByPrNumber).toBe(101);
    expect(second?.revertedAt).toBe(first?.revertedAt);
  });
});
