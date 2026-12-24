import { expect, it } from "vitest";
import { queryRows } from "@codraoss/db/client";
import {
  recordCommentFeedback,
  upsertDashboardFeedback,
} from "@codraoss/db/comment-feedback";
import {
  bulkUpsertFileReviews,
  markCommentsPosted,
} from "@codraoss/db/file-reviews";
import { insertJob } from "@codraoss/db/jobs";
import {
  dismissRecurringFinding,
  getRecurringFindings,
} from "@codraoss/db/recurring-findings";
import type { ParsedReviewComment } from "@codraoss/schema";
import { createTestEnv, dbDescribe, sha, uniqueName } from "../helpers";

const env = createTestEnv();

async function seedComment(input: {
  owner?: string;
  repo: string;
  prNumber: number;
  commitSeed: string;
  path: string;
  title: string;
  claimType: string | null;
  fingerprint: string;
  fingerprintV2?: string | null;
  posted?: boolean;
  daysAgo?: number;
}) {
  const job = await insertJob(env, {
    installationId: "123",
    owner: input.owner ?? "test-owner",
    repo: input.repo,
    prNumber: input.prNumber,
    prTitle: `PR ${input.prNumber}`,
    prAuthor: "author",
    commitSha: sha(input.commitSeed),
    baseSha: sha("base"),
    trigger: "auto",
    headRef: "feature",
    baseRef: "main",
  });

  const comment: ParsedReviewComment = {
    path: input.path,
    line: 10,
    position: 10,
    severity: "P2",
    category: "bugs",
    title: input.title,
    body: "Recurring finding body.",
    confidenceScore: 0.8,
    evidence: "await fetchData();",
    fingerprint: input.fingerprint,
    fingerprintV2: input.fingerprintV2 ?? undefined,
    claimType: (input.claimType ?? "other") as ParsedReviewComment["claimType"],
    source: "llm",
  };

  await bulkUpsertFileReviews(env, job.id, [
    {
      filePath: input.path,
      fileStatus: "done",
      modelUsed: "gemini-3.5-flash",
      modelProvider: "google",
      diffLineCount: 12,
      rawAiOutput: '{"files":[]}',
      parsedComments: [comment],
      inputTokens: 10,
      outputTokens: 5,
      durationMs: 100,
      verdict: "comment",
      fileSummary: "Found issue",
      overallCorrectness: "patch is incorrect",
      confidenceScore: 0.8,
      errorMessage: null,
      batchSize: 1,
    },
  ]);

  if (input.claimType === null) {
    await queryRows(
      env,
      `
        UPDATE review_comments rc
        SET claim_type = NULL
        FROM file_reviews fr
        WHERE fr.id = rc.file_review_id
          AND fr.job_id = $1::uuid
      `,
      [job.id],
    );
  }

  if (input.posted !== false) {
    await markCommentsPosted(env, job.id, [input.fingerprint]);
  }

  if (input.daysAgo && input.daysAgo > 0) {
    await queryRows(
      env,
      `
        UPDATE file_reviews
        SET created_at = now() - ($2::int * interval '1 day')
        WHERE job_id = $1::uuid
      `,
      [job.id, input.daysAgo],
    );
  }

  const [repoRow] = await queryRows<{ id: number }>(
    env,
    `SELECT repository_id AS id FROM jobs WHERE id = $1::uuid`,
    [job.id],
  );

  return { jobId: job.id, repositoryId: repoRow.id };
}

dbDescribe("getRecurringFindings", () => {
  it("clusters 4 posted occurrences across 3 PRs and computes falsePositiveRate", async () => {
    const repo = uniqueName("recurring-cluster");

    const s1 = await seedComment({
      repo,
      prNumber: 1,
      commitSeed: "c1",
      path: "src/a.ts",
      title: "Missing `await` on fetch!",
      claimType: "missing_await",
      fingerprint: "fp-1",
      fingerprintV2: "fpv2-1",
    });
    await seedComment({
      repo,
      prNumber: 2,
      commitSeed: "c2",
      path: "src/b.ts",
      title: "missing await on fetch",
      claimType: "missing_await",
      fingerprint: "fp-2",
      fingerprintV2: "fpv2-2",
    });
    await seedComment({
      repo,
      prNumber: 2,
      commitSeed: "c3",
      path: "src/c.ts",
      title: "Missing-await on fetch?",
      claimType: "missing_await",
      fingerprint: "fp-3",
    });
    await seedComment({
      repo,
      prNumber: 3,
      commitSeed: "c4",
      path: "src/d.ts",
      title: "  Missing Await On Fetch  ",
      claimType: "missing_await",
      fingerprint: "fp-4",
    });

    await recordCommentFeedback(env, [
      {
        repositoryId: s1.repositoryId,
        prNumber: 1,
        fingerprint: "fp-1",
        anchorHash: null,
        githubCommentId: 1001,
        outcome: "posted",
      },
      {
        repositoryId: s1.repositoryId,
        prNumber: 1,
        fingerprint: "fp-1",
        anchorHash: null,
        githubCommentId: 1001,
        outcome: "marked_right",
      },
      {
        repositoryId: s1.repositoryId,
        prNumber: 2,
        fingerprint: "reworded-fp-2",
        fingerprintV2: "fpv2-2",
        anchorHash: null,
        githubCommentId: 1002,
        outcome: "deleted",
      },
      {
        repositoryId: s1.repositoryId,
        prNumber: 3,
        fingerprint: "fp-4",
        anchorHash: null,
        githubCommentId: 1004,
        outcome: "deleted",
      },
      {
        repositoryId: s1.repositoryId,
        prNumber: 2,
        fingerprint: "fp-3",
        anchorHash: null,
        githubCommentId: 1003,
        outcome: "marked_right",
      },
    ]);

    await queryRows(
      env,
      `
        UPDATE comment_feedback
        SET created_at = now() - interval '45 days'
        WHERE repository_id = $1 AND github_comment_id = 1003
      `,
      [s1.repositoryId],
    );

    await upsertDashboardFeedback(env, {
      repositoryId: s1.repositoryId,
      prNumber: 3,
      fingerprint: "fp-4",
      anchorHash: null,
      jobId: s1.jobId,
      labelledBy: 42,
      outcome: "marked_wrong",
    });

    const findings = await getRecurringFindings(env, {
      owner: "test-owner",
      repo,
    });

    expect(findings).toHaveLength(1);
    expect(findings[0].clusterKey).toBe(
      "missing_await:missing await on fetch",
    );
    expect(findings[0].claimType).toBe("missing_await");
    expect(findings[0].normalizedTitle).toBe("missing await on fetch");
    expect(findings[0].occurrenceCount).toBe(4);
    expect(findings[0].distinctPrCount).toBe(3);
    expect(findings[0].markedRightCount).toBe(1);
    expect(findings[0].markedWrongCount).toBe(2);
    expect(findings[0].falsePositiveRate).toBeCloseTo(2 / 3);
    expect(findings[0].exampleTitles).toHaveLength(3);
    expect(findings[0].examplePaths).toEqual([
      "src/a.ts",
      "src/b.ts",
      "src/c.ts",
      "src/d.ts",
    ]);
  });

  it("excludes findings appearing only within a single PR when minPrs is 2", async () => {
    const repo = uniqueName("recurring-single-pr");

    for (let i = 1; i <= 4; i += 1) {
      await seedComment({
        repo,
        prNumber: 10,
        commitSeed: `sp-${i}`,
        path: `src/file-${i}.ts`,
        title: "Unhandled promise rejection",
        claimType: "unhandled_promise_rejection",
        fingerprint: `sp-fp-${i}`,
      });
    }

    const excluded = await getRecurringFindings(env, {
      owner: "test-owner",
      repo,
      minOccurrences: 3,
      minPrs: 2,
    });
    expect(excluded).toEqual([]);

    const included = await getRecurringFindings(env, {
      owner: "test-owner",
      repo,
      minOccurrences: 3,
      minPrs: 1,
    });
    expect(included).toHaveLength(1);
    expect(included[0].occurrenceCount).toBe(4);
    expect(included[0].distinctPrCount).toBe(1);
  });

  it("excludes comments outside the days window and unposted comments", async () => {
    const repo = uniqueName("recurring-window");

    for (let i = 1; i <= 3; i += 1) {
      await seedComment({
        repo,
        prNumber: i,
        commitSeed: `old-${i}`,
        path: `src/old-${i}.ts`,
        title: "Old finding",
        claimType: "swallowed_error",
        fingerprint: `old-fp-${i}`,
        daysAgo: 45,
      });
      await seedComment({
        repo,
        prNumber: i + 10,
        commitSeed: `unposted-${i}`,
        path: `src/unposted-${i}.ts`,
        title: "Unposted finding",
        claimType: "swallowed_error",
        fingerprint: `unposted-fp-${i}`,
        posted: false,
      });
    }

    const narrow = await getRecurringFindings(env, {
      owner: "test-owner",
      repo,
      days: 30,
    });
    expect(narrow).toEqual([]);

    const wider = await getRecurringFindings(env, {
      owner: "test-owner",
      repo,
      days: 60,
    });
    expect(wider).toHaveLength(1);
    expect(wider[0].normalizedTitle).toBe("old finding");
  });

  it("groups null claimType as unlabelled, orders by counts, and respects limit", async () => {
    const repo = uniqueName("recurring-order");

    for (let i = 1; i <= 3; i += 1) {
      await seedComment({
        repo,
        prNumber: i <= 2 ? i : 2,
        commitSeed: `null-${i}`,
        path: `src/null-${i}.ts`,
        title: "Generic style issue",
        claimType: null,
        fingerprint: `null-fp-${i}`,
      });
    }

    for (let i = 1; i <= 4; i += 1) {
      await seedComment({
        repo,
        prNumber: i,
        commitSeed: `sql-${i}`,
        path: `src/sql-${i}.ts`,
        title: "Possible SQL injection",
        claimType: "sql_injection",
        fingerprint: `sql-fp-${i}`,
      });
    }

    const all = await getRecurringFindings(env, {
      owner: "test-owner",
      repo,
      limit: 10,
    });
    expect(all).toHaveLength(2);
    expect(all[0].claimType).toBe("sql_injection");
    expect(all[1].claimType).toBe("unlabelled");
    expect(all[1].clusterKey).toBe("unlabelled:generic style issue");

    const limited = await getRecurringFindings(env, {
      owner: "test-owner",
      repo,
      limit: 1,
    });
    expect(limited).toHaveLength(1);
    expect(limited[0].claimType).toBe("sql_injection");
  });

  it("excludes empty-title clusters, handles dismissals per repo, and normalizes empty claim_type", async () => {
    const emptyRepo = uniqueName("recurring-empty-title");
    for (let i = 1; i <= 3; i += 1) {
      await seedComment({ repo: emptyRepo, prNumber: i, commitSeed: `punct-${i}`, path: `src/punct-${i}.ts`, title: "---!!!", claimType: "other", fingerprint: `punct-fp-${i}` });
    }
    expect(await getRecurringFindings(env, { owner: "test-owner", repo: emptyRepo })).toEqual([]);

    const repoA = uniqueName("recurring-dismiss-a");
    const repoB = uniqueName("recurring-dismiss-b");
    const seedCluster = async (repo: string, prefix: string, claimType: string, title: string) => {
      for (let i = 1; i <= 3; i += 1) {
        await seedComment({ repo, prNumber: i, commitSeed: `${prefix}-${i}`, path: `src/${prefix}-${i}.ts`, title, claimType, fingerprint: `${prefix}-fp-${i}` });
      }
    };
    await seedCluster(repoA, "da-m", "missing_await", "Missing await on fetch");
    await seedCluster(repoA, "da-s", "swallowed_error", "Swallowed error");
    await seedCluster(repoB, "db-m", "missing_await", "Missing await on fetch");

    const clusterKey = "missing_await:missing await on fetch";
    expect(await dismissRecurringFinding(env, { owner: "test-owner", repo: repoA, clusterKey, dismissedBy: 99 })).toBe(true);
    expect(await dismissRecurringFinding(env, { owner: "test-owner", repo: repoA, clusterKey, dismissedBy: 100 })).toBe(true);
    expect(await dismissRecurringFinding(env, { owner: "test-owner", repo: uniqueName("missing-repo"), clusterKey, dismissedBy: 99 })).toBe(false);

    const updatedRows = await queryRows<{ dismissed_by: string | number | null }>(
      env,
      `SELECT rfd.dismissed_by FROM recurring_finding_dismissals rfd JOIN repositories r ON r.id = rfd.repository_id WHERE r.owner = 'test-owner' AND r.repo = $1 AND rfd.cluster_key = $2`,
      [repoA, clusterKey],
    );
    expect(updatedRows).toHaveLength(1);
    expect(Number(updatedRows[0]?.dismissed_by)).toBe(100);

    expect((await getRecurringFindings(env, { owner: "test-owner", repo: repoA })).map((f) => f.clusterKey)).toEqual(["swallowed_error:swallowed error"]);
    expect((await getRecurringFindings(env, { owner: "test-owner", repo: repoA, includeDismissed: true })).map((f) => f.clusterKey).sort()).toEqual([clusterKey, "swallowed_error:swallowed error"]);
    expect((await getRecurringFindings(env, { owner: "test-owner", repo: repoB })).map((f) => f.clusterKey)).toEqual([clusterKey]);

    const emptyClaimRepo = uniqueName("recurring-empty-claim");
    await seedCluster(emptyClaimRepo, "empty-claim", "", "Empty claim type finding");
    expect((await getRecurringFindings(env, { owner: "test-owner", repo: emptyClaimRepo })).map((f) => f.clusterKey)).toEqual(["unlabelled:empty claim type finding"]);
    expect(await dismissRecurringFinding(env, { owner: "test-owner", repo: emptyClaimRepo, clusterKey: "unlabelled:empty claim type finding", dismissedBy: 77 })).toBe(true);
    expect(await getRecurringFindings(env, { owner: "test-owner", repo: emptyClaimRepo })).toEqual([]);
  });
});
