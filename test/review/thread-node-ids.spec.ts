import { beforeEach, describe, expect, it, vi } from "vitest";
import { runReview, type ReviewJobRunResult } from "@codraoss/core";
import { setLoggerSink } from "@codraoss/core/logger";
import { runWithDb, type DbClient } from "@codraoss/db/client";
import {
  getPostedThreadsForPullRequest,
  setCommentThreadNodeIds,
} from "@codraoss/db/file-reviews";
import { makeFileReviewStore } from "@codraoss/db/repositories";
import { recordPostedReviewOutcomes } from "../../packages/core/src/review/finalize-outcomes";
import { createInMemoryRuntime, makeJob } from "../../packages/core/test/in-memory";

const warnLogs: Array<{ msg: string; data?: unknown }> = [];

beforeEach(() => {
  warnLogs.length = 0;
  setLoggerSink({
    info: () => {},
    warn: (msg, data) => warnLogs.push({ msg, data }),
    error: () => {},
    debug: () => {},
  });
});

async function drive(
  runtime: Parameters<typeof runReview>[0],
  jobId: string,
  maxPhases = 10,
) {
  const results: ReviewJobRunResult[] = [];
  let next: { jobId: string; phase?: "prepare" | "review" | "finalize" } = {
    jobId,
    phase: "prepare",
  };

  for (let i = 0; i < maxPhases; i++) {
    const result = await runReview(runtime, next as never);
    results.push(result);
    if (result.action !== "next_phase") return results;
    next = { jobId: result.jobId ?? jobId, phase: result.phase };
  }
  throw new Error(`Review did not settle within ${maxPhases} phases`);
}

describe("review thread node ID persistence and lookup", () => {
  it("persists github_thread_node_id in finalize right after markCommentsPosted and exposes prior PR threads", async () => {
    const { runtime, recorded } = createInMemoryRuntime({
      model: {
        findingsByPath: {
          "src/retry.ts": [
            {
              title: "Hard-coded delay",
              body: "Extract the 1000ms delay into a constant.",
              line: 2,
              evidence: "const delay = 1000;",
            },
          ],
        },
      },
    });
    const firstJobId = [...recorded.jobs.keys()][0];

    await drive(runtime, firstJobId);

    const markIdx = recorded.calls.indexOf("markCommentsPosted:1");
    const setIdx = recorded.calls.indexOf("setCommentThreadNodeIds:1");
    expect(markIdx).toBeGreaterThan(-1);
    expect(setIdx).toBe(markIdx + 1);

    // Current job should NOT see its own threads as "prior" threads.
    expect(
      await runtime.fileReviews.getPostedThreadsForPullRequest(firstJobId),
    ).toEqual([]);

    // A later job on the same PR sees the prior posted thread.
    const secondJob = makeJob({
      id: "22222222-3333-4444-8555-666666666666",
      commitSha: "b".repeat(40),
    });
    recorded.jobs.set(secondJob.id, secondJob);

    const samePrThreads =
      await runtime.fileReviews.getPostedThreadsForPullRequest(secondJob.id);
    expect(samePrThreads).toEqual([
      expect.objectContaining({
        github_thread_node_id: "PRRT_mock_0",
        path: "src/retry.ts",
        line: 2,
        title: "Hard-coded delay",
      }),
    ]);

    // A job on a different PR in the same repo must NOT see threads from PR #7.
    const otherPrJob = makeJob({
      id: "33333333-4444-4555-8666-777777777777",
      prNumber: 99,
      commitSha: "c".repeat(40),
    });
    recorded.jobs.set(otherPrJob.id, otherPrJob);
    expect(
      await runtime.fileReviews.getPostedThreadsForPullRequest(otherPrJob.id),
    ).toEqual([]);
  });

  it("completes the review even if setCommentThreadNodeIds throws during finalize", async () => {
    const { runtime, recorded } = createInMemoryRuntime({
      model: {
        findingsByPath: {
          "src/retry.ts": [
            {
              title: "Hard-coded delay",
              body: "Extract it.",
              line: 2,
              evidence: "const delay = 1000;",
            },
          ],
        },
      },
    });
    const jobId = [...recorded.jobs.keys()][0];
    vi.spyOn(runtime.fileReviews, "setCommentThreadNodeIds").mockRejectedValue(
      new Error("DB timeout"),
    );

    const results = await drive(runtime, jobId);

    expect(results.at(-1)).toEqual({ action: "ack" });
    expect(recorded.jobs.get(jobId)?.status).toBe("done");
    expect(warnLogs).toContainEqual(
      expect.objectContaining({
        msg: "Could not record GitHub thread node IDs",
        data: expect.objectContaining({ jobId, threadCount: 1 }),
      }),
    );
  });

  it("warns on duplicate fingerprints in posted comments and keeps the first thread node ID", async () => {
    const setCommentThreadNodeIds = vi.fn().mockResolvedValue(undefined);
    const markCommentsPosted = vi.fn().mockResolvedValue(undefined);
    const markCommentDispositions = vi.fn().mockResolvedValue(undefined);

    await recordPostedReviewOutcomes({
      env: {
        fileReviews: {
          markCommentsPosted,
          setCommentThreadNodeIds,
          markCommentDispositions,
        } as never,
      },
      jobId: "job-dup",
      review: {
        postedIndices: [0, 1],
        threadNodeIds: { 0: "PRRT_first", 1: "PRRT_second" },
      },
      finalComments: [
        {
          path: "src/a.ts",
          line: 1,
          severity: "P1",
          category: "quality",
          title: "Dup",
          body: "first",
          fingerprint: "fp-shared",
        },
        {
          path: "src/b.ts",
          line: 2,
          severity: "P1",
          category: "quality",
          title: "Dup",
          body: "second",
          fingerprint: "fp-shared",
        },
      ],
      dispositions: new Map(),
      verifyReasons: new Map(),
    });

    expect(setCommentThreadNodeIds).toHaveBeenCalledWith(
      "job-dup",
      new Map([["fp-shared", "PRRT_first"]]),
    );
    expect(warnLogs).toContainEqual(
      expect.objectContaining({
        msg: expect.stringContaining("Duplicate fingerprint"),
        data: expect.objectContaining({
          fingerprint: "fp-shared",
          existingThreadNodeId: "PRRT_first",
          skippedThreadNodeId: "PRRT_second",
        }),
      }),
    );
  });

  it("wires setCommentThreadNodeIds and getPostedThreadsForPullRequest through DB repository and SQL helpers", async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const expectedThreads = [
      {
        github_thread_node_id: "PRRT_kwDO_1",
        path: "src/app.ts",
        line: 12,
        fingerprint: "fp-1",
        fingerprint_v2: "fp2-1",
        anchor_hash: "anchor-1",
        title: "Null check",
      },
    ];
    const fakeClient: DbClient = {
      async query<T>(sqlText: string, params: unknown[] = []) {
        queries.push({ sql: sqlText, params });
        if (sqlText.includes("SELECT DISTINCT ON")) {
          return expectedThreads as T[];
        }
        return [] as T[];
      },
      async transaction(fn) {
        return fn(fakeClient);
      },
    };
    const fakeEnv = {} as never;
    const store = makeFileReviewStore(fakeEnv);

    await runWithDb(
      fakeEnv,
      async () => {
        await store.setCommentThreadNodeIds("job-1", new Map());
        expect(queries).toHaveLength(0);

        await setCommentThreadNodeIds(
          fakeEnv,
          "job-1",
          new Map([["fp-1", "PRRT_kwDO_1"]]),
        );
        expect(queries).toHaveLength(1);
        expect(queries[0].sql).toContain("SET github_thread_node_id = t.thread_node_id");
        expect(queries[0].sql).toContain("AND rc.posted");
        expect(queries[0].sql).toContain("AND rc.github_thread_node_id IS NULL");
        expect(queries[0].params).toEqual([
          "job-1",
          ["fp-1"],
          ["PRRT_kwDO_1"],
        ]);

        const threads = await store.getPostedThreadsForPullRequest("job-2");
        expect(threads).toEqual(expectedThreads);
        expect(queries[1].sql).toContain("rc.github_thread_node_id IS NOT NULL");
        expect(queries[1].sql).toContain("AND rc.posted");
        expect(queries[1].sql).toContain("WHERE j.id <> $1::uuid");
        expect(queries[1].params).toEqual(["job-2"]);

        const directThreads = await getPostedThreadsForPullRequest(fakeEnv, "job-2");
        expect(directThreads).toEqual(expectedThreads);
      },
      fakeClient,
    );
  });
});
