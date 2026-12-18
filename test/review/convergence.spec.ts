import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  evaluateConvergencePolicy,
  formatConvergenceNote,
  formatConvergenceStopSummary,
  isRoundCapExceeded,
  runReview,
  tightenSeverity,
  type ReviewJobRunResult,
} from "@codraoss/core";
import {
  defaultRepoConfig,
  repoConfigSchema,
  reviewConfigSchema,
  type ParsedReviewComment,
  type RepoConfig,
} from "@codraoss/schema";
import { setLoggerSink } from "../../packages/core/src/logger";
import { createInMemoryRuntime } from "../../packages/core/test/in-memory";

beforeEach(() => {
  setLoggerSink({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} });
});

function makeConfig(reviewOverrides: Partial<RepoConfig["review"]> = {}): RepoConfig {
  return repoConfigSchema.parse({
    ...defaultRepoConfig,
    review: { ...defaultRepoConfig.review, ...reviewOverrides },
  });
}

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

function createRuntimeWithFindings(params: {
  config: RepoConfig;
  trigger?: "auto" | "mention" | "retry";
  reviewRound: number;
  commentsByPath: Record<string, ParsedReviewComment[]>;
}) {
  const { runtime, recorded } = createInMemoryRuntime({
    config: params.config,
    job: { trigger: params.trigger ?? "auto", reviewRound: params.reviewRound },
  });

  const baseCreateModel = runtime.createModel;
  const reviewFileSpy = vi.fn();
  const reviewFilesSpy = vi.fn();
  const verifyFindingsSpy = vi.fn();

  runtime.createModel = (jobId, tracker) => {
    const inner = baseCreateModel(jobId, tracker);
    return {
      ...inner,
      reviewFile: async (input) => {
        reviewFileSpy(input.file.path);
        const comments = params.commentsByPath[input.file.path] ?? [];
        return {
          rawText: JSON.stringify({ comments }),
          inputTokens: 100,
          outputTokens: 20,
          modelUsed: "fake/model",
          provider: "fake",
          reviewedLineCount: input.file.lineCount,
          wasPromptTruncated: false,
          userPrompt: "prompt",
          parsed: {
            comments,
            verdict: comments.length > 0 ? "comment" : "approve",
            fileSummary: `Reviewed ${input.file.path}`,
          },
        } as never;
      },
      reviewFiles: async (input) => {
        reviewFilesSpy(input.files.map((f) => f.path));
        const reviews = new Map(
          input.files.map((file) => {
            const comments = params.commentsByPath[file.path] ?? [];
            return [
              file.path,
              {
                comments,
                verdict: comments.length > 0 ? "comment" : "approve",
                fileSummary: `Reviewed ${file.path}`,
              },
            ];
          }),
        );
        return {
          rawText: "batch",
          inputTokens: 200,
          outputTokens: 40,
          modelUsed: "fake/model",
          provider: "fake",
          userPrompt: "prompt",
          batch: { reviews, missing: [] },
        } as never;
      },
      verifyFindings: async (input) => {
        verifyFindingsSpy(input.candidates.length);
        return inner.verifyFindings(input);
      },
    };
  };

  const checkRunUpdates: Array<{ title: string; summary: string; status?: string; conclusion?: string }> = [];
  const baseCreateGitHub = runtime.createGitHub;
  runtime.createGitHub = (installationId, tracker) => {
    const inner = baseCreateGitHub(installationId, tracker);
    return {
      ...inner,
      updateCheckRun: async (owner, repo, checkRunId, payload) => {
        checkRunUpdates.push(payload);
        return inner.updateCheckRun(owner, repo, checkRunId, payload);
      },
    };
  };

  const completedJobs: Array<Parameters<typeof runtime.jobs.completeJob>[1]> = [];
  const baseCompleteJob = runtime.jobs.completeJob;
  runtime.jobs.completeJob = async (jobId, input) => {
    completedJobs.push(input);
    return baseCompleteJob(jobId, input);
  };

  return {
    runtime,
    recorded,
    jobId: [...recorded.jobs.keys()][0],
    reviewFileSpy,
    reviewFilesSpy,
    verifyFindingsSpy,
    checkRunUpdates,
    completedJobs,
  };
}

describe("convergence schema config", () => {
  it("defaults max_review_rounds to 3 and convergence_action to restrict", () => {
    const parsed = reviewConfigSchema.parse({});
    expect(parsed.max_review_rounds).toBe(3);
    expect(parsed.convergence_action).toBe("restrict");
  });

  it("validates max_review_rounds bounds (1..20) and convergence_action enum", () => {
    expect(reviewConfigSchema.parse({ max_review_rounds: 1, convergence_action: "stop" })).toMatchObject({
      max_review_rounds: 1,
      convergence_action: "stop",
    });
    expect(reviewConfigSchema.parse({ max_review_rounds: 20 }).max_review_rounds).toBe(20);
    expect(() => reviewConfigSchema.parse({ max_review_rounds: 0 })).toThrow();
    expect(() => reviewConfigSchema.parse({ max_review_rounds: 21 })).toThrow();
    expect(() => reviewConfigSchema.parse({ max_review_rounds: 2.5 })).toThrow();
    expect(() => reviewConfigSchema.parse({ convergence_action: "pause" })).toThrow();
  });
});

describe("tightenSeverity", () => {
  it.each([
    ["nit", "P3"],
    ["P3", "P2"],
    ["P2", "P1"],
    ["P1", "P0"],
    ["P0", "P0"],
  ] as const)("tightens %s -> %s", (input, expected) => {
    expect(tightenSeverity(input)).toBe(expected);
  });
});

describe("evaluateConvergencePolicy", () => {
  it("does not trigger when reviewRound <= max_review_rounds", () => {
    const config = makeConfig({ max_review_rounds: 3, convergence_action: "restrict", min_severity: "P2", incremental: false });
    expect(evaluateConvergencePolicy({ trigger: "auto", reviewRound: 1 }, config)).toEqual({
      exceeded: false, action: "none", effectiveMinSeverity: "P2", preferIncrementalDiff: false, reviewRound: 1, maxReviewRounds: 3,
    });
    expect(evaluateConvergencePolicy({ trigger: "auto", reviewRound: 3 }, config)).toEqual({
      exceeded: false, action: "none", effectiveMinSeverity: "P2", preferIncrementalDiff: false, reviewRound: 3, maxReviewRounds: 3,
    });
  });

  it("applies restrict policy when auto review exceeds max_review_rounds", () => {
    const config = makeConfig({ max_review_rounds: 3, convergence_action: "restrict", min_severity: "P2", incremental: false });
    expect(evaluateConvergencePolicy({ trigger: "auto", reviewRound: 4 }, config)).toEqual({
      exceeded: true, action: "restrict", effectiveMinSeverity: "P1", preferIncrementalDiff: true, reviewRound: 4, maxReviewRounds: 3,
    });
  });

  it("applies stop policy when auto review exceeds max_review_rounds", () => {
    const config = makeConfig({ max_review_rounds: 2, convergence_action: "stop", min_severity: "P3" });
    expect(evaluateConvergencePolicy({ trigger: "auto", reviewRound: 3 }, config)).toEqual({
      exceeded: true, action: "stop", effectiveMinSeverity: "P3", preferIncrementalDiff: false, reviewRound: 3, maxReviewRounds: 2,
    });
  });

  it.each(["mention", "retry"] as const)(
    "bypasses convergence policy for %s trigger even past the cap",
    (trigger) => {
      const restrictConfig = makeConfig({ max_review_rounds: 2, convergence_action: "restrict", min_severity: "P2" });
      const stopConfig = makeConfig({ max_review_rounds: 2, convergence_action: "stop", min_severity: "P2" });
      expect(isRoundCapExceeded({ trigger, reviewRound: 5 }, restrictConfig)).toBe(false);
      expect(evaluateConvergencePolicy({ trigger, reviewRound: 5 }, restrictConfig)).toMatchObject({
        exceeded: false, action: "none", effectiveMinSeverity: "P2",
      });
      expect(evaluateConvergencePolicy({ trigger, reviewRound: 5 }, stopConfig)).toMatchObject({
        exceeded: false, action: "none", effectiveMinSeverity: "P2",
      });
    },
  );

  it("formats stop summary with configured mention trigger or fallback", () => {
    expect(formatConvergenceStopSummary(makeConfig({ max_review_rounds: 3, mention_trigger: "@codra-app" }))).toBe(
      "Auto-review paused after round 3. Mention @codra-app to request a manual review.",
    );
    expect(formatConvergenceStopSummary(makeConfig({ max_review_rounds: 4, mention_trigger: "@custom-bot" }))).toBe(
      "Auto-review paused after round 4. Mention @custom-bot to request a manual review.",
    );
    expect(formatConvergenceStopSummary(makeConfig({ max_review_rounds: 2, mention_trigger: false }))).toBe(
      "Auto-review paused after round 2. Mention @codra-app to request a manual review.",
    );
  });
});

describe("convergence policy in review lifecycle", () => {
  const sampleComments: Record<string, ParsedReviewComment[]> = {
    "src/retry.ts": [
      {
        path: "src/retry.ts",
        line: 2,
        severity: "P1",
        category: "bugs",
        title: "P1 issue",
        body: "High-impact defect.",
        confidenceScore: 0.9,
        evidence: "const delay = 1000;",
        fingerprint: "fp-p1",
      },
      {
        path: "src/retry.ts",
        line: 3,
        severity: "P2",
        category: "quality",
        title: "P2 issue",
        body: "Medium-impact issue.",
        confidenceScore: 0.9,
        evidence: "return delay;",
        fingerprint: "fp-p2",
      },
    ],
  };

  it("uses normal thresholds and summary when reviewRound <= max_review_rounds", async () => {
    const config = makeConfig({ max_review_rounds: 3, convergence_action: "restrict", min_severity: "P2" });
    const ctx = createRuntimeWithFindings({ config, trigger: "auto", reviewRound: 3, commentsByPath: sampleComments });
    await drive(ctx.runtime, ctx.jobId);

    expect(ctx.recorded.jobs.get(ctx.jobId)!.status).toBe("done");
    expect(ctx.recorded.postedReviews).toHaveLength(1);
    expect(ctx.recorded.postedReviews[0].comments.map((c) => c.body)).toEqual([
      expect.stringContaining("P1 issue"),
      expect.stringContaining("P2 issue"),
    ]);
    expect(ctx.recorded.postedReviews[0].body).not.toContain("Severity has been tightened");
  });

  it("restrict mode tightens min_severity by 1 tier and appends convergence note when reviewRound > cap", async () => {
    const config = makeConfig({ max_review_rounds: 3, convergence_action: "restrict", min_severity: "P2" });
    const ctx = createRuntimeWithFindings({ config, trigger: "auto", reviewRound: 4, commentsByPath: sampleComments });
    await drive(ctx.runtime, ctx.jobId);

    expect(ctx.recorded.jobs.get(ctx.jobId)!.status).toBe("done");
    expect(ctx.recorded.postedReviews).toHaveLength(1);
    expect(ctx.recorded.postedReviews[0].comments.map((c) => c.body)).toEqual([expect.stringContaining("P1 issue")]);
    const expectedNote = formatConvergenceNote(4, 3);
    expect(ctx.recorded.postedReviews[0].body).toContain(expectedNote);
    expect(ctx.completedJobs).toHaveLength(1);
    expect(ctx.completedJobs[0].summaryMarkdown).toContain(expectedNote);
  });

  it("restrict mode tightens per-language min_severity overrides when past cap", async () => {
    const config = makeConfig({
      max_review_rounds: 2,
      convergence_action: "restrict",
      min_severity: "P2",
      language_gates: { TypeScript: { min_severity: "P2" } },
    });
    const ctx = createRuntimeWithFindings({ config, trigger: "auto", reviewRound: 3, commentsByPath: sampleComments });
    await drive(ctx.runtime, ctx.jobId);

    expect(ctx.recorded.postedReviews).toHaveLength(1);
    expect(ctx.recorded.postedReviews[0].comments.map((c) => c.body)).toEqual([expect.stringContaining("P1 issue")]);
  });

  it("stop mode completes cleanly with neutral check run and skips LLM when reviewRound > cap", async () => {
    const config = makeConfig({ max_review_rounds: 3, convergence_action: "stop", mention_trigger: "@codra-app" });
    const ctx = createRuntimeWithFindings({ config, trigger: "auto", reviewRound: 4, commentsByPath: sampleComments });
    const results = await drive(ctx.runtime, ctx.jobId);

    expect(results).toEqual([{ action: "ack" }]);
    expect(ctx.reviewFileSpy).not.toHaveBeenCalled();
    expect(ctx.reviewFilesSpy).not.toHaveBeenCalled();
    expect(ctx.verifyFindingsSpy).not.toHaveBeenCalled();
    expect(ctx.recorded.calls).not.toContain("getPullRequestDiff");
    expect(ctx.recorded.postedReviews).toEqual([]);

    const job = ctx.recorded.jobs.get(ctx.jobId)!;
    expect(job.status).toBe("done");
    expect(job.fileCount).toBe(0);
    expect(job.commentCount).toBe(0);
    expect(job.steps.find((s) => s.name === "Preparation")?.status).toBe("done");
    expect(job.steps.find((s) => s.name === "Reviewing Files")?.status).toBe("done");

    const expectedSummary = "Auto-review paused after round 3. Mention @codra-app to request a manual review.";
    expect(ctx.completedJobs).toEqual([
      {
        verdict: "comment",
        fileCount: 0,
        commentCount: 0,
        totalInputTokens: 0,
        totalOutputTokens: 0,
        summaryMarkdown: expectedSummary,
        reviewId: null,
        summaryModel: null,
        errorMessage: null,
      },
    ]);
    expect(ctx.checkRunUpdates.at(-1)).toMatchObject({
      status: "completed",
      conclusion: "neutral",
      title: "Auto-review paused",
      summary: expectedSummary,
    });
    expect(ctx.recorded.calls).toContain("markJobCheckRunCompleted");
  });

  it.each(["mention", "retry"] as const)(
    "bypasses stop and restrict cap for %s trigger",
    async (trigger) => {
      const config = makeConfig({ max_review_rounds: 2, convergence_action: "stop", min_severity: "P2" });
      const ctx = createRuntimeWithFindings({ config, trigger, reviewRound: 5, commentsByPath: sampleComments });
      const results = await drive(ctx.runtime, ctx.jobId);

      expect(results.map((r) => r.action)).toEqual(["next_phase", "next_phase", "ack"]);
      expect(ctx.recorded.postedReviews).toHaveLength(1);
      expect(ctx.recorded.postedReviews[0].comments).toHaveLength(2);
      expect(ctx.recorded.postedReviews[0].body).not.toContain("Severity has been tightened");
    },
  );
});
