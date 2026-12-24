import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  defaultRepoConfig,
  reviewConfigSchema,
  type ParsedReviewComment,
} from "@codraoss/schema";
import { runReview, type ReviewJobRunResult } from "@codraoss/core";
import { buildAnchorHash } from "@codraoss/core/fingerprint";
import { parseUnifiedDiff } from "@codraoss/core/diff";
import { setLoggerSink } from "@codraoss/core/logger";
import type { FileReviewRow, PostedThread } from "../../packages/core/src/ports/file-reviews";
import { runWithDb, type DbClient } from "@codraoss/db/client";
import { makeFileReviewStore } from "@codraoss/db/repositories";
import {
  getResolvedThreadFeedback,
  recordResolvedThreadFeedback,
} from "../../packages/db/src/file-reviews-findings";
import {
  MAX_AUTO_RESOLVE_THREADS,
  resolveStaleThreads,
} from "../../packages/core/src/review/resolve-threads";
import { createInMemoryRuntime } from "../../packages/core/test/in-memory";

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

const SAMPLE_TWO_FILE_DIFF = `diff --git a/src/a.ts b/src/a.ts
index 1111111..2222222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,2 +1,3 @@
 export function a() {
+  const safeValue = sanitize(input);
   return safeValue;
 }
diff --git a/src/b.ts b/src/b.ts
index 3333333..4444444 100644
--- a/src/b.ts
+++ b/src/b.ts
@@ -1,2 +1,3 @@
 export function b() {
+  const stillBad = eval(raw);
   return stillBad;
 }
`;

const makeThread = (
  id: string,
  over: Partial<PostedThread> = {},
): PostedThread => ({
  github_thread_node_id: id,
  path: "src/a.ts",
  line: 2,
  fingerprint: `fp-${id}`,
  fingerprint_v2: `fpv2-${id}`,
  anchor_hash: buildAnchorHash(`removed-${id}()`),
  title: `Title ${id}`,
  ...over,
});

const makeFileReview = (
  jobId: string,
  filePath: string,
  fileStatus: "done" | "failed" | "skipped",
): FileReviewRow => ({
  id: `fr-${filePath}`,
  job_id: jobId,
  file_path: filePath,
  file_status: fileStatus,
  model_used: "fake/model",
  diff_line_count: 2,
  diff_input: null,
  raw_ai_output: null,
  parsed_comments: [],
  input_tokens: 10,
  output_tokens: 5,
  duration_ms: 10,
  verdict: fileStatus === "done" ? "approve" : null,
  file_summary: fileStatus === "done" ? "ok" : null,
  overall_correctness: null,
  confidence_score: null,
  error_msg: fileStatus === "failed" ? "timed out" : null,
  model_provider: null,
  transient_error_count: fileStatus === "failed" ? 1 : 0,
  async_request_id: null,
  async_model: null,
  withheld_counts: {},
  batch_size: 1,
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

describe("reviewConfigSchema auto_resolve_threads", () => {
  it("defaults auto_resolve_threads to true and allows disabling it", () => {
    expect(defaultRepoConfig.review.auto_resolve_threads).toBe(true);
    expect(reviewConfigSchema.parse({}).auto_resolve_threads).toBe(true);
    expect(
      reviewConfigSchema.parse({ auto_resolve_threads: false })
        .auto_resolve_threads,
    ).toBe(false);
  });
});

describe("resolveStaleThreads", () => {
  it("resolves stale threads, skips unchanged/re-raised/already-resolved/unreviewed-file threads, and records feedback", async () => {
    const files = parseUnifiedDiff(SAMPLE_TWO_FILE_DIFF);
    const staleAnchor = buildAnchorHash("const oldBug = unsafeCall();");
    const unchangedAnchor = buildAnchorHash("const stillBad = eval(raw);");

    const resolveReviewThread = vi.fn().mockResolvedValue(undefined);
    const recordResolvedThreadFeedback = vi.fn().mockResolvedValue(undefined);

    const result = await resolveStaleThreads({
      env: {
        fileReviews: {
          getPostedThreadsForPullRequest: async () => [
            makeThread("PRRT_stale", { fingerprint: "fp-stale", fingerprint_v2: "fpv2-stale", anchor_hash: staleAnchor }),
            makeThread("PRRT_unchanged", { path: "src/b.ts", anchor_hash: unchangedAnchor }),
            makeThread("PRRT_reraised_v1", { fingerprint: "fp-reraised-v1" }),
            makeThread("PRRT_reraised_v2", { fingerprint_v2: "fpv2-reraised-v2" }),
            makeThread("PRRT_already_resolved", { fingerprint: "fp-already" }),
            makeThread("PRRT_already_resolved_v2", { fingerprint: "fp-other", fingerprint_v2: "fpv2-already" }),
            makeThread("PRRT_different_anchor", { fingerprint: "fp-shared", fingerprint_v2: "fpv2-diff-line", anchor_hash: staleAnchor }),
            makeThread("PRRT_skipped_file", { path: "src/skipped-by-incremental.ts" }),
          ],
          getResolvedThreadFeedback: async () => [
            { fingerprint: "fp-already", fingerprint_v2: null, anchor_hash: buildAnchorHash("removed-PRRT_already_resolved()") },
            { fingerprint: "fp-v2-only", fingerprint_v2: "fpv2-already", anchor_hash: null },
            { fingerprint: "fp-shared", fingerprint_v2: null, anchor_hash: buildAnchorHash("otherRemovedLine();") },
          ],
          recordResolvedThreadFeedback,
        } as never,
      },
      jobId: "job-1",
      files,
      finalComments: [
        { path: "src/a.ts", line: 2, severity: "P1", category: "security", title: "Re-raised by v1", body: "Still present", fingerprint: "fp-reraised-v1", fingerprintV2: "fpv2-new" },
        { path: "src/a.ts", line: 2, severity: "P1", category: "security", title: "Reworded title", body: "Still present", fingerprint: "fp-reworded", fingerprintV2: "fpv2-reraised-v2" },
      ] as ParsedReviewComment[],
      github: { resolveReviewThread },
    });

    expect(result).toEqual({ resolvedCount: 2, failedCount: 0 });
    expect(resolveReviewThread).toHaveBeenCalledTimes(2);
    expect(resolveReviewThread).toHaveBeenCalledWith("PRRT_stale");
    expect(resolveReviewThread).toHaveBeenCalledWith("PRRT_different_anchor");
    expect(recordResolvedThreadFeedback).toHaveBeenCalledWith("job-1", [
      { fingerprint: "fp-stale", fingerprintV2: "fpv2-stale", anchorHash: staleAnchor },
      { fingerprint: "fp-shared", fingerprintV2: "fpv2-diff-line", anchorHash: staleAnchor },
    ]);
  });

  it("caps auto-resolution mutations per finalize run", async () => {
    const files = parseUnifiedDiff(SAMPLE_TWO_FILE_DIFF);
    const resolveReviewThread = vi.fn().mockResolvedValue(undefined);
    const staleThreads = Array.from({ length: MAX_AUTO_RESOLVE_THREADS + 5 }, (_, idx) =>
      makeThread(`PRRT_cap_${idx}`, { fingerprint: `fp-cap-${idx}`, fingerprint_v2: `fpv2-cap-${idx}`, anchor_hash: buildAnchorHash(`removedLine(${idx});`) }),
    );
    const result = await resolveStaleThreads({
      env: { fileReviews: { getPostedThreadsForPullRequest: async () => staleThreads, getResolvedThreadFeedback: async () => [], recordResolvedThreadFeedback: vi.fn().mockResolvedValue(undefined) } as never },
      jobId: "job-cap",
      files,
      finalComments: [],
      github: { resolveReviewThread },
    });
    expect(result).toEqual({ resolvedCount: MAX_AUTO_RESOLVE_THREADS, failedCount: 0 });
    expect(resolveReviewThread).toHaveBeenCalledTimes(MAX_AUTO_RESOLVE_THREADS);
  });

  it("logs a warning on GraphQL error, skips recording failed thread, and continues resolving remaining stale threads", async () => {
    const files = parseUnifiedDiff(SAMPLE_TWO_FILE_DIFF);
    const resolveReviewThread = vi.fn().mockRejectedValueOnce(new Error("GraphQL 502 Bad Gateway")).mockResolvedValueOnce(undefined);
    const recordResolvedThreadFeedback = vi.fn().mockResolvedValue(undefined);
    const okAnchor = buildAnchorHash("removed2();");

    const result = await resolveStaleThreads({
      env: {
        fileReviews: {
          getPostedThreadsForPullRequest: async () => [makeThread("PRRT_fail"), makeThread("PRRT_ok", { fingerprint: "fp-ok", fingerprint_v2: "fpv2-ok", anchor_hash: okAnchor })],
          getResolvedThreadFeedback: async () => [],
          recordResolvedThreadFeedback,
        } as never,
      },
      jobId: "job-err",
      files,
      finalComments: [],
      github: { resolveReviewThread },
    });

    expect(result).toEqual({ resolvedCount: 1, failedCount: 1 });
    expect(resolveReviewThread).toHaveBeenCalledTimes(2);
    expect(recordResolvedThreadFeedback).toHaveBeenCalledWith("job-err", [{ fingerprint: "fp-ok", fingerprintV2: "fpv2-ok", anchorHash: okAnchor }]);
    expect(warnLogs).toContainEqual(expect.objectContaining({ msg: "Failed to resolve stale GitHub review thread", data: expect.objectContaining({ jobId: "job-err", threadNodeId: "PRRT_fail" }) }));
  });
});

describe("runFinalizePhase auto-resolve integration", () => {
  it("resolves stale prior threads after completeJob when enabled", async () => {
    const { runtime, recorded } = createInMemoryRuntime();
    const jobId = [...recorded.jobs.keys()][0];
    const staleAnchor = buildAnchorHash("const oldFixedLine = true;");

    vi.spyOn(
      runtime.fileReviews,
      "getPostedThreadsForPullRequest",
    ).mockResolvedValue([
      makeThread("PRRT_prior_stale", {
        path: "src/retry.ts",
        fingerprint: "fp-fixed-in-commit-2",
        fingerprint_v2: "fpv2-fixed-in-commit-2",
        anchor_hash: staleAnchor,
      }),
    ]);
    const recordFeedbackSpy = vi.fn().mockResolvedValue(undefined);
    runtime.fileReviews.getResolvedThreadFeedback = vi
      .fn()
      .mockResolvedValue([]);
    runtime.fileReviews.recordResolvedThreadFeedback = recordFeedbackSpy;

    const results = await drive(runtime, jobId);

    expect(results.at(-1)).toEqual({ action: "ack" });
    const completeIdx = recorded.calls.indexOf("completeJob");
    const resolveIdx = recorded.calls.indexOf(
      "resolveReviewThread:PRRT_prior_stale",
    );
    expect(completeIdx).toBeGreaterThan(-1);
    expect(resolveIdx).toBeGreaterThan(completeIdx);
    expect(recordFeedbackSpy).toHaveBeenCalledWith(jobId, [
      {
        fingerprint: "fp-fixed-in-commit-2",
        fingerprintV2: "fpv2-fixed-in-commit-2",
        anchorHash: staleAnchor,
      },
    ]);
  });

  it("does not resolve prior threads for files whose review failed or was skipped", async () => {
    for (const status of ["failed", "skipped"] as const) {
      const { runtime, recorded } = createInMemoryRuntime();
      const jobId = [...recorded.jobs.keys()][0];
      vi.spyOn(runtime.fileReviews, "getFileReviewsForJobs").mockResolvedValue([
        makeFileReview(jobId, "src/retry.ts", status),
        makeFileReview(jobId, "src/log.ts", "done"),
      ]);
      vi.spyOn(runtime.fileReviews, "getPostedThreadsForPullRequest").mockResolvedValue([
        makeThread(`PRRT_${status}_file`, { path: "src/retry.ts" }),
        makeThread("PRRT_done_file", { path: "src/log.ts" }),
      ]);
      runtime.fileReviews.getResolvedThreadFeedback = vi.fn().mockResolvedValue([]);
      runtime.fileReviews.recordResolvedThreadFeedback = vi.fn().mockResolvedValue(undefined);

      await runReview(runtime, { deliveryId: "test-delivery", jobId, phase: "finalize" });

      expect(recorded.calls).not.toContain(`resolveReviewThread:PRRT_${status}_file`);
      expect(recorded.calls).toContain("resolveReviewThread:PRRT_done_file");
    }
  });

  it("skips thread resolution when auto_resolve_threads is false", async () => {
    const { runtime, recorded } = createInMemoryRuntime({
      config: {
        ...defaultRepoConfig,
        review: {
          ...defaultRepoConfig.review,
          auto_resolve_threads: false,
        },
      },
    });
    const jobId = [...recorded.jobs.keys()][0];
    const getThreadsSpy = vi
      .spyOn(runtime.fileReviews, "getPostedThreadsForPullRequest")
      .mockResolvedValue([
        makeThread("PRRT_should_not_resolve", { path: "src/retry.ts" }),
      ]);

    const results = await drive(runtime, jobId);

    expect(results.at(-1)).toEqual({ action: "ack" });
    expect(getThreadsSpy).not.toHaveBeenCalled();
    expect(recorded.calls).not.toContain(
      "resolveReviewThread:PRRT_should_not_resolve",
    );
  });

  it("never fails the review job when thread resolution throws during finalize", async () => {
    const { runtime, recorded } = createInMemoryRuntime();
    const jobId = [...recorded.jobs.keys()][0];
    vi.spyOn(
      runtime.fileReviews,
      "getPostedThreadsForPullRequest",
    ).mockRejectedValue(new Error("DB connection lost"));

    const results = await drive(runtime, jobId);

    expect(results.at(-1)).toEqual({ action: "ack" });
    expect(recorded.jobs.get(jobId)?.status).toBe("done");
    expect(warnLogs).toContainEqual(
      expect.objectContaining({
        msg: expect.stringContaining(
          `Post-review thread resolution failed for job ${jobId}`,
        ),
      }),
    );
  });
});

describe("DB comment_feedback helpers for resolved threads", () => {
  it("queries and inserts resolved feedback via repository and SQL helpers", async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const expectedResolved = [
      { fingerprint: "fp-1", fingerprint_v2: "fpv2-1", anchor_hash: "ah-1" },
    ];
    const fakeClient: DbClient = {
      async query<T>(sqlText: string, params: unknown[] = []) {
        queries.push({ sql: sqlText, params });
        return (sqlText.includes("SELECT DISTINCT") ? expectedResolved : []) as T[];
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
        const resolved = await store.getResolvedThreadFeedback!("job-2");
        expect(resolved).toEqual(expectedResolved);
        expect(queries[0].sql).toContain("cf.outcome = 'resolved'");
        expect(queries[0].sql).toContain("AND cf.pr_number = me.pr_number");
        expect(queries[0].sql).not.toContain("cf.pr_number IS NULL");
        expect(queries[0].params).toEqual(["job-2"]);

        await store.recordResolvedThreadFeedback!("job-2", []);
        expect(queries).toHaveLength(1);

        await recordResolvedThreadFeedback(fakeEnv, "job-2", [
          { fingerprint: "fp-1", fingerprintV2: "fpv2-1", anchorHash: "ah-1" },
          { fingerprint: "fp-1", fingerprintV2: "fpv2-1", anchorHash: "ah-1" },
        ]);
        expect(queries).toHaveLength(2);
        expect(queries[1].sql).toContain("INSERT INTO comment_feedback");
        expect(queries[1].sql).toContain("'resolved'");
        expect(queries[1].sql).toContain("'auto_resolve'");
        expect(queries[1].params).toEqual([
          "job-2",
          ["fp-1"],
          ["ah-1"],
          ["fpv2-1"],
        ]);

        expect(await getResolvedThreadFeedback(fakeEnv, "job-2")).toEqual(
          expectedResolved,
        );
      },
      fakeClient,
    );
  });
});
