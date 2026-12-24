import { afterEach, describe, expect, it, vi } from "vitest";
import { getStats, trendBucketDays } from "@codraoss/db/stats";
import {
  completeJob,
  failJob,
  insertJob,
  markJobReverted,
} from "@codraoss/db/jobs";
import * as dbClient from "@codraoss/db/client";
import * as fileReviews from "@codraoss/db/file-reviews";
import { statsSchema } from "@codraoss/schema";
import { createTestEnv, dbDescribe, sha, uniqueName } from "../helpers";

const env = createTestEnv();

function mockGetStatsQueries(options: {
  completedJobs: number;
  revertedJobs: number;
  totalJobs?: number;
  trendRevertedJobs?: number;
}) {
  const totalJobs = options.totalJobs ?? options.completedJobs;
  const trendReverted = options.trendRevertedJobs ?? options.revertedJobs;

  vi.spyOn(fileReviews, "getModelUsageStats").mockResolvedValue([]);
  return vi
    .spyOn(dbClient, "queryRows")
    .mockImplementation(async (_env, sql) => {
      if (sql.includes("AS completed_jobs")) {
        return [
          {
            jobs: totalJobs,
            input_tokens: 100,
            output_tokens: 50,
            comments: 2,
            completed_jobs: options.completedJobs,
            reverted_jobs: options.revertedJobs,
          },
        ] as any;
      }
      if (sql.includes("FROM buckets")) {
        return [
          {
            day: "2026-12-20",
            end_day: "2026-12-20",
            jobs: totalJobs,
            input_tokens: 100,
            output_tokens: 50,
            comments: 2,
            reverted_jobs: trendReverted,
          },
        ] as any;
      }
      if (sql.includes("AVG(EXTRACT")) {
        return [
          {
            avg_duration_ms: null,
            p95_duration_ms: null,
            avg_confidence: null,
          },
        ] as any;
      }
      return [] as any;
    });
}

describe("stats revert rate and schema defaults", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns null revertRate when there are 0 completed jobs", async () => {
    const querySpy = mockGetStatsQueries({
      completedJobs: 0,
      revertedJobs: 0,
      totalJobs: 2,
    });

    const stats = await getStats(env, 7, "UTC");

    expect(stats.reverts).toEqual({
      revertedJobs: 0,
      completedJobs: 0,
      revertRate: null,
    });
    expect(stats.trend[0]?.revertedJobs).toBe(0);
    expect(querySpy).toHaveBeenCalled();
  });

  it("computes revertRate from revertedJobs / completedJobs and maps trend revertedJobs", async () => {
    const querySpy = mockGetStatsQueries({
      completedJobs: 8,
      revertedJobs: 2,
      totalJobs: 10,
      trendRevertedJobs: 2,
    });

    const stats = await getStats(env, 30, "UTC");

    expect(stats.reverts).toEqual({
      revertedJobs: 2,
      completedJobs: 8,
      revertRate: 0.25,
    });
    expect(stats.trend[0]?.revertedJobs).toBe(2);

    const bucketSql = querySpy.mock.calls
      .map((call) => call[1])
      .find((sql) => sql.includes("FROM buckets"));
    expect(bucketSql).toContain("j.status = 'done' AND j.outcome = 'reverted'");
  });

  it("defaults reverts and trend revertedJobs when omitted in statsSchema.parse", () => {
    const parsed = statsSchema.parse({
      totals: { jobs: 1, inputTokens: 10, outputTokens: 5, comments: 0 },
      trend: [
        {
          day: "2026-12-20",
          endDay: "2026-12-20",
          jobs: 1,
          inputTokens: 10,
          outputTokens: 5,
          comments: 0,
        },
      ],
      trendBucketDays: 1,
      verdicts: [],
      models: [],
      topRepos: [],
      statuses: [],
      triggers: [],
      severities: [],
      categories: [],
      performance: {
        avgDurationMs: null,
        p95DurationMs: null,
        avgConfidence: null,
      },
    });

    expect(parsed.trend[0]?.revertedJobs).toBe(0);
    expect(parsed.reverts).toEqual({
      revertedJobs: 0,
      completedJobs: 0,
      revertRate: null,
    });
  });
});

dbDescribe("stats trend bucketing", () => {
  it("collapses long ranges into evenly spaced buckets with no gaps", async () => {
    for (const days of [7, 14, 30, 90]) {
      const width = trendBucketDays(days);
      const stats = await getStats(env, days, "Asia/Kolkata");

      expect(stats.trendBucketDays).toBe(width);
      // Range spans `days + 1` calendar days (the rolling window starts mid-day), split by width.
      expect(stats.trend).toHaveLength(Math.ceil((days + 1) / width));
      expect(stats.trend.length).toBeLessThanOrEqual(15);

      for (const point of stats.trend) {
        expect(point.endDay >= point.day).toBe(true);
        expect(point.revertedJobs).toBeGreaterThanOrEqual(0);
      }
      // Buckets are contiguous and ascending.
      for (let i = 1; i < stats.trend.length; i += 1) {
        expect(stats.trend[i].day > stats.trend[i - 1].endDay).toBe(true);
      }
    }
  }, 60_000);

  it("includes completed and reverted job counts in reverts and trend buckets", async () => {
    const repo = uniqueName("stats-revert");
    const before = await getStats(env, 7, "UTC");

    const doneJob = await insertJob(env, {
      installationId: "123",
      owner: "test-owner",
      repo,
      prNumber: 1,
      prTitle: "Non-reverted PR",
      prAuthor: "author",
      commitSha: sha("a1"),
      baseSha: sha("b1"),
      trigger: "auto",
      headRef: "feat-1",
      baseRef: "main",
    });
    await completeJob(env, doneJob.id, {
      verdict: "approve",
      fileCount: 1,
      commentCount: 0,
      totalInputTokens: 10,
      totalOutputTokens: 5,
      summaryMarkdown: "ok",
      reviewId: null,
      summaryModel: null,
    });

    const revertedJob = await insertJob(env, {
      installationId: "123",
      owner: "test-owner",
      repo,
      prNumber: 2,
      prTitle: "Reverted PR",
      prAuthor: "author",
      commitSha: sha("a2"),
      baseSha: sha("b2"),
      trigger: "auto",
      headRef: "feat-2",
      baseRef: "main",
    });
    await completeJob(env, revertedJob.id, {
      verdict: "comment",
      fileCount: 1,
      commentCount: 1,
      totalInputTokens: 10,
      totalOutputTokens: 5,
      summaryMarkdown: "needs changes",
      reviewId: null,
      summaryModel: null,
    });
    await markJobReverted(env, revertedJob.id, 99);

    const failedRevertedJob = await insertJob(env, {
      installationId: "123",
      owner: "test-owner",
      repo,
      prNumber: 3,
      prTitle: "Failed reverted PR",
      prAuthor: "author",
      commitSha: sha("a3"),
      baseSha: sha("b3"),
      trigger: "auto",
      headRef: "feat-3",
      baseRef: "main",
    });
    await failJob(env, failedRevertedJob.id, "boom");
    await markJobReverted(env, failedRevertedJob.id, 100);

    const stats = await getStats(env, 7, "UTC");
    expect(stats.reverts.completedJobs).toBeGreaterThanOrEqual(
      before.reverts.completedJobs + 2,
    );
    expect(stats.reverts.revertedJobs).toBeGreaterThanOrEqual(
      before.reverts.revertedJobs + 1,
    );
    expect(stats.reverts.revertRate).toBeCloseTo(
      stats.reverts.revertedJobs / stats.reverts.completedJobs,
      10,
    );
    expect(
      stats.trend.reduce((sum, bucket) => sum + bucket.revertedJobs, 0),
    ).toBeGreaterThanOrEqual(1);
    expect(stats.reverts.revertedJobs).toBeLessThanOrEqual(
      stats.reverts.completedJobs,
    );
  }, 60_000);
});
