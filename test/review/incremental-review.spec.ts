import { beforeEach, describe, expect, it, vi } from "vitest";
import { runReview, type ReviewJobRunResult } from "@codraoss/core";
import {
  defaultRepoConfig,
  repoConfigSchema,
  type ClaimType,
  type ParsedReviewComment,
  type RepoConfig,
} from "@codraoss/schema";
import { setLoggerSink } from "../../packages/core/src/logger";
import type { SuppressedFinding } from "../../packages/core/src/ports";
import { createInMemoryRuntime } from "../../packages/core/test/in-memory";
import {
  formatIncrementalSummaryNote,
  reviewDiffModeCacheKey,
} from "../../packages/core/src/review/incremental";
import { incrementalDiffCacheKey } from "../../packages/core/src/review/diff-cache";

const PREV_SHA = "1".repeat(40);
const HEAD_SHA = "2".repeat(40);

const FULL_PR_DIFF = `diff --git a/src/old.ts b/src/old.ts
index 1111111..2222222 100644
--- a/src/old.ts
+++ b/src/old.ts
@@ -1,2 +1,4 @@
 export function oldFn() {
+  return 1;
 }
diff --git a/src/new.ts b/src/new.ts
index 3333333..4444444 100644
--- a/src/new.ts
+++ b/src/new.ts
@@ -1,2 +1,4 @@
 export function newFn() {
+  return 2;
 }
`;

const INCREMENTAL_DIFF = `diff --git a/src/new.ts b/src/new.ts
index 3333333..4444444 100644
--- a/src/new.ts
+++ b/src/new.ts
@@ -1,2 +1,4 @@
 export function newFn() {
+  return 2;
 }
`;

const warnings: Array<{ message: string; meta?: unknown }> = [];
beforeEach(() => {
  warnings.length = 0;
  setLoggerSink({ info: () => {}, warn: (message, meta) => warnings.push({ message, meta }), error: () => {}, debug: () => {} });
});

const makeConfig = (overrides: Partial<RepoConfig["review"]> = {}): RepoConfig =>
  repoConfigSchema.parse({ ...defaultRepoConfig, review: { ...defaultRepoConfig.review, ...overrides } });

const makeComment = (overrides: Partial<ParsedReviewComment> = {}): ParsedReviewComment => ({
  path: "src/new.ts", line: 2, severity: "P1", category: "bugs",
  title: "Delta finding", body: "Issue introduced in latest commit.",
  confidenceScore: 0.9, evidence: "return 2;", fingerprint: "fp-new-1",
  ...overrides,
});

async function drive(runtime: Parameters<typeof runReview>[0], jobId: string, maxPhases = 10) {
  const results: ReviewJobRunResult[] = [];
  let next: { jobId: string; phase?: "prepare" | "review" | "finalize" } = { jobId, phase: "prepare" };
  for (let i = 0; i < maxPhases; i++) {
    const result = await runReview(runtime, next as never);
    results.push(result);
    if (result.action !== "next_phase") return results;
    next = { jobId: result.jobId ?? jobId, phase: result.phase };
  }
  throw new Error(`Review did not settle within ${maxPhases} phases`);
}

function createHarness(params: {
  config?: RepoConfig;
  previousCommitSha?: string | null;
  commitSha?: string;
  trigger?: "auto" | "mention" | "retry";
  reviewRound?: number;
  prTitle?: string;
  prBody?: string;
  fullDiff?: string;
  incrementalDiff?: string | (() => Promise<string>);
  commentsByPath?: Record<string, ParsedReviewComment[]>;
  suppressedFindings?: SuppressedFinding[];
  rejectedExemplars?: Array<{ title: string; body: string; claim_type: ClaimType | null; context_snippet: string | null; path: string }>;
}) {
  const config = params.config ?? makeConfig({ incremental: true });
  const commitSha = params.commitSha ?? HEAD_SHA;
  const { runtime, recorded } = createInMemoryRuntime({
    config,
    job: {
      trigger: params.trigger ?? "auto", reviewRound: params.reviewRound ?? 1,
      commitSha, previousCommitSha: params.previousCommitSha ?? null,
      prTitle: params.prTitle ?? "Incremental PR Title",
    },
  });

  const jobId = [...recorded.jobs.keys()][0];
  const getPullRequestDiff = vi.fn(async () => params.fullDiff ?? FULL_PR_DIFF);
  const getCompareDiff = vi.fn(async () =>
    typeof params.incrementalDiff === "function" ? params.incrementalDiff() : (params.incrementalDiff ?? INCREMENTAL_DIFF),
  );

  const baseCreateGitHub = runtime.createGitHub;
  runtime.createGitHub = (installationId, tracker) => ({
    ...baseCreateGitHub(installationId, tracker),
    getPullRequest: async () => ({
      number: 7, title: params.prTitle ?? "Incremental PR Title",
      body: params.prBody ?? "Detailed PR description for context.",
      draft: false, head: { sha: commitSha, ref: "feature" }, base: { sha: "0".repeat(40), ref: "main" },
      user: { login: "octocat" },
    }),
    getPullRequestDiff,
    getCompareDiff,
  });

  const reviewedPaths: string[] = [];
  const modelContexts: Array<{ path: string; prTitle: string | null; prDescription: string | null; rejectedExemplars?: readonly unknown[] }> = [];
  const baseCreateModel = runtime.createModel;
  runtime.createModel = (id, tracker) => {
    const inner = baseCreateModel(id, tracker);
    return {
      ...inner,
      reviewFile: async (input) => {
        reviewedPaths.push(input.file.path);
        modelContexts.push({ path: input.file.path, prTitle: input.prTitle, prDescription: input.prDescription, rejectedExemplars: input.rejectedExemplars });
        const comments = params.commentsByPath?.[input.file.path] ?? [];
        return {
          rawText: JSON.stringify({ comments }), inputTokens: 100, outputTokens: 20,
          modelUsed: "fake/model", provider: "fake", reviewedLineCount: input.file.lineCount,
          wasPromptTruncated: false, userPrompt: "prompt",
          parsed: { comments, verdict: comments.length > 0 ? "comment" : "approve", fileSummary: `Reviewed ${input.file.path}` },
        } as never;
      },
      reviewFiles: async (input) => {
        for (const file of input.files) {
          reviewedPaths.push(file.path);
          modelContexts.push({ path: file.path, prTitle: input.prTitle, prDescription: input.prDescription, rejectedExemplars: input.rejectedExemplars });
        }
        const reviews = new Map(input.files.map((file) => {
          const comments = params.commentsByPath?.[file.path] ?? [];
          return [file.path, { comments, verdict: comments.length > 0 ? "comment" : "approve", fileSummary: `Reviewed ${file.path}` }];
        }));
        return {
          rawText: "batch", inputTokens: 200, outputTokens: 40,
          modelUsed: "fake/model", provider: "fake", userPrompt: "prompt",
          batch: { reviews, missing: [] },
        } as never;
      },
    };
  };

  if (params.suppressedFindings) {
    const rows = params.suppressedFindings;
    runtime.fileReviews.getSuppressedFindings = async () => rows;
  }
  if (params.rejectedExemplars) {
    const rows = params.rejectedExemplars;
    runtime.learning = { getRepositoryIdForJob: async () => 1, getRejectedExemplars: async () => rows };
  }

  const completedJobs: Array<Parameters<typeof runtime.jobs.completeJob>[1]> = [];
  const baseCompleteJob = runtime.jobs.completeJob;
  runtime.jobs.completeJob = async (id, input) => {
    completedJobs.push(input);
    return baseCompleteJob(id, input);
  };

  return { runtime, recorded, jobId, getPullRequestDiff, getCompareDiff, reviewedPaths, modelContexts, completedJobs };
}

describe("incremental review wiring across prepare, phase, and finalize", () => {
  it("reviews only commit-delta files when review.incremental is true and previousCommitSha is valid", async () => {
    const ctx = createHarness({
      config: makeConfig({ incremental: true }),
      previousCommitSha: PREV_SHA,
      prTitle: "Refactor retry loop",
      prBody: "Explains the broader PR context.",
      rejectedExemplars: [{ title: "Avoid style nit", body: "nit", claim_type: "missing_await", context_snippet: null, path: "src/new.ts" }],
      commentsByPath: {
        "src/new.ts": [makeComment()],
        "src/old.ts": [makeComment({ path: "src/old.ts", title: "Old finding", evidence: "return 1;", fingerprint: "fp-old-1" })],
      },
    });

    const results = await drive(ctx.runtime, ctx.jobId);
    expect(results.map((r) => r.action)).toEqual(["next_phase", "next_phase", "ack"]);
    expect(ctx.getCompareDiff).toHaveBeenCalledTimes(1);
    expect(ctx.getCompareDiff).toHaveBeenCalledWith("acme", "widgets", PREV_SHA, HEAD_SHA);
    expect(ctx.getPullRequestDiff).not.toHaveBeenCalled();
    expect(ctx.recorded.kv.get(reviewDiffModeCacheKey(ctx.jobId))).toBe("incremental");

    expect(ctx.reviewedPaths).toEqual(["src/new.ts"]);
    expect(ctx.modelContexts).toEqual([{
      path: "src/new.ts", prTitle: "Refactor retry loop",
      prDescription: "Explains the broader PR context.",
      rejectedExemplars: [{ title: "Avoid style nit", claimType: "missing_await" }],
    }]);

    const expectedNote = formatIncrementalSummaryNote(PREV_SHA, HEAD_SHA);
    expect(ctx.recorded.jobs.get(ctx.jobId)!.status).toBe("done");
    expect(ctx.completedJobs[0].fileCount).toBe(1);
    expect(ctx.completedJobs[0].summaryMarkdown).toContain(expectedNote);
    expect(ctx.recorded.postedReviews[0].body).toContain(expectedNote);
    expect(ctx.recorded.postedReviews[0].comments.map((c) => c.path)).toEqual(["src/new.ts"]);
  });

  it("does not re-post suppressed findings (already posted or rejected) on incremental reviews", async () => {
    const ctx = createHarness({
      previousCommitSha: PREV_SHA,
      suppressedFindings: [
        { fingerprint: "fp-posted", fingerprint_v2: null, anchor_hash: "anchor-1", anchored: true },
        { fingerprint: "fp-rejected", fingerprint_v2: null, anchor_hash: null, anchored: false },
      ],
      commentsByPath: {
        "src/new.ts": [
          makeComment({ title: "Already posted issue", fingerprint: "fp-posted", anchorHash: "anchor-1" }),
          makeComment({ title: "Previously rejected issue", fingerprint: "fp-rejected" }),
          makeComment({ title: "Fresh issue", fingerprint: "fp-fresh" }),
        ],
      },
    });

    await drive(ctx.runtime, ctx.jobId);
    expect(ctx.reviewedPaths).toEqual(["src/new.ts"]);
    expect(ctx.recorded.postedReviews[0].comments).toHaveLength(1);
    expect(ctx.recorded.postedReviews[0].comments[0].body).toContain("Fresh issue");
    expect(ctx.completedJobs[0].summaryMarkdown).toContain(`${PREV_SHA.slice(0, 7)}..${HEAD_SHA.slice(0, 7)}`);
  });

  it("falls back to full PR diff when previousCommitSha is missing, invalid hex, or identical to headSha", async () => {
    for (const prevSha of [null, "not-a-valid-sha", HEAD_SHA.toUpperCase()]) {
      const ctx = createHarness({ previousCommitSha: prevSha, commitSha: HEAD_SHA });
      await drive(ctx.runtime, ctx.jobId);

      expect(ctx.getCompareDiff).not.toHaveBeenCalled();
      expect(ctx.getPullRequestDiff).toHaveBeenCalledTimes(1);
      expect(ctx.reviewedPaths.sort()).toEqual(["src/new.ts", "src/old.ts"]);
      expect(ctx.completedJobs[0].fileCount).toBe(2);
      expect(ctx.completedJobs[0].summaryMarkdown).not.toContain("Incremental review");
    }
  });

  it("falls back consistently across all phases when getCompareDiff throws during prepare", async () => {
    let attempts = 0;
    const ctx = createHarness({
      previousCommitSha: PREV_SHA,
      incrementalDiff: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("422 compare range unreachable after force-push");
        return INCREMENTAL_DIFF;
      },
    });

    await drive(ctx.runtime, ctx.jobId);
    expect(attempts).toBe(1);
    expect(ctx.getCompareDiff).toHaveBeenCalledTimes(1);
    expect(ctx.getPullRequestDiff).toHaveBeenCalledTimes(1);
    expect(ctx.recorded.kv.get(reviewDiffModeCacheKey(ctx.jobId))).toBe("full");
    expect(warnings.some((w) => w.message.includes("falling back to full PR diff"))).toBe(true);
    expect(ctx.reviewedPaths.sort()).toEqual(["src/new.ts", "src/old.ts"]);
    expect(ctx.completedJobs[0].summaryMarkdown).not.toContain("Incremental review");
  });

  it("refuses to widen to full PR diff or mark unrelated files failed when finalize loses incremental diff", async () => {
    let shouldFailCompare = false;
    const ctx = createHarness({
      previousCommitSha: PREV_SHA,
      incrementalDiff: async () => {
        if (shouldFailCompare) throw new Error("502 compare unavailable");
        return INCREMENTAL_DIFF;
      },
    });
    const bulkMarkSpy = vi.spyOn(ctx.runtime.fileReviews, "bulkMarkFilesFailed");

    await runReview(ctx.runtime, { jobId: ctx.jobId, deliveryId: "del-1", phase: "prepare" });
    await runReview(ctx.runtime, { jobId: ctx.jobId, deliveryId: "del-1", phase: "review" });

    // Simulate KV diff eviction + compare API failure right before finalize.
    ctx.recorded.kv.delete(incrementalDiffCacheKey(ctx.jobId, PREV_SHA, HEAD_SHA));
    shouldFailCompare = true;

    const finalizeResult = await runReview(ctx.runtime, { jobId: ctx.jobId, deliveryId: "del-1", phase: "finalize" });
    expect(finalizeResult).toEqual({ action: "ack" });
    const failedJob = ctx.recorded.jobs.get(ctx.jobId)!;
    expect(failedJob.status).toBe("failed");
    expect(failedJob.errorMessage).toMatch(/refusing to widen to the full PR diff/i);
    expect(ctx.getPullRequestDiff).not.toHaveBeenCalled();
    expect(bulkMarkSpy).not.toHaveBeenCalled();
    expect(ctx.recorded.postedReviews).toEqual([]);
  });

  it("falls back to full diff on KV mode read error in prepare/review and guards finalize against widening", async () => {
    const ctx = createHarness({ previousCommitSha: PREV_SHA });
    const baseGet = ctx.runtime.kv.get;
    ctx.runtime.kv.get = async (key) => {
      if (key === reviewDiffModeCacheKey(ctx.jobId)) throw new Error("kv read failed");
      return baseGet(key);
    };

    await drive(ctx.runtime, ctx.jobId);
    expect(ctx.getCompareDiff).not.toHaveBeenCalled();
    expect(ctx.getPullRequestDiff).toHaveBeenCalledTimes(1);
    expect(ctx.reviewedPaths.sort()).toEqual(["src/new.ts", "src/old.ts"]);
    expect(ctx.completedJobs[0].summaryMarkdown).not.toContain("Incremental review");

    // If an incremental job already prepared 1 file and KV mode read fails at finalize, refuse to mark unrelated files failed.
    const inc = createHarness({ previousCommitSha: PREV_SHA });
    const bulkMarkSpy = vi.spyOn(inc.runtime.fileReviews, "bulkMarkFilesFailed");
    await runReview(inc.runtime, { jobId: inc.jobId, deliveryId: "del-2", phase: "prepare" });
    await runReview(inc.runtime, { jobId: inc.jobId, deliveryId: "del-2", phase: "review" });
    const incBaseGet = inc.runtime.kv.get;
    inc.runtime.kv.get = async (key) => {
      if (key === reviewDiffModeCacheKey(inc.jobId)) throw new Error("kv read timeout");
      return incBaseGet(key);
    };

    const incResult = await runReview(inc.runtime, { jobId: inc.jobId, deliveryId: "del-2", phase: "finalize" });
    expect(incResult).toEqual({ action: "ack" });
    const failedInc = inc.recorded.jobs.get(inc.jobId)!;
    expect(failedInc.status).toBe("failed");
    expect(failedInc.errorMessage).toMatch(/refusing to mark unrelated files failed/i);
    expect(bulkMarkSpy).not.toHaveBeenCalled();
    expect(inc.recorded.postedReviews).toEqual([]);
  });

  it.each(["auto", "mention"] as const)(
    "keeps existing full-review behavior unchanged when review.incremental is false (%s trigger)",
    async (trigger) => {
      const ctx = createHarness({ config: makeConfig({ incremental: false }), previousCommitSha: PREV_SHA, trigger });
      await drive(ctx.runtime, ctx.jobId);

      expect(ctx.getCompareDiff).not.toHaveBeenCalled();
      expect(ctx.getPullRequestDiff).toHaveBeenCalledTimes(1);
      expect(ctx.reviewedPaths.sort()).toEqual(["src/new.ts", "src/old.ts"]);
      expect(ctx.recorded.kv.has(reviewDiffModeCacheKey(ctx.jobId))).toBe(false);
      expect(ctx.completedJobs[0].summaryMarkdown).toBe(`### Codra Review\nReviewed ${HEAD_SHA.slice(0, 7)}: 0 posted`);
    },
  );

  it("handles an empty incremental diff for distinct SHAs without falling back to the full PR diff", async () => {
    const ctx = createHarness({ previousCommitSha: PREV_SHA, incrementalDiff: "" });
    const results = await drive(ctx.runtime, ctx.jobId);

    expect(results.map((r) => r.action)).toEqual(["next_phase", "ack"]);
    expect(ctx.getCompareDiff).toHaveBeenCalledTimes(1);
    expect(ctx.getPullRequestDiff).not.toHaveBeenCalled();
    expect(ctx.completedJobs[0].fileCount).toBe(0);
    expect(ctx.completedJobs[0].summaryMarkdown).toContain(formatIncrementalSummaryNote(PREV_SHA, HEAD_SHA));
  });

  it("preserves both convergence and incremental notes when restrict policy applies", async () => {
    const ctx = createHarness({
      config: makeConfig({ incremental: true, max_review_rounds: 2, convergence_action: "restrict", min_severity: "P2" }),
      previousCommitSha: PREV_SHA,
      reviewRound: 3,
      commentsByPath: {
        "src/new.ts": [
          makeComment({ severity: "P1", title: "Important issue", fingerprint: "fp-p1" }),
          makeComment({ line: 3, severity: "P2", category: "quality", title: "Lower issue", fingerprint: "fp-p2" }),
        ],
      },
    });

    await drive(ctx.runtime, ctx.jobId);
    const summary = ctx.completedJobs[0].summaryMarkdown;
    expect(summary).toContain("Severity has been tightened");
    expect(summary).toContain(formatIncrementalSummaryNote(PREV_SHA, HEAD_SHA));
    expect(ctx.recorded.postedReviews[0].comments).toHaveLength(1);
  });
});
