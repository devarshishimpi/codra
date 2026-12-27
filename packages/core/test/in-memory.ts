import {
  defaultRepoConfig,
  reviewCategories,
  reviewSettingsSchema,
  type RepoConfig,
  type ReviewSettings,
} from "@codraoss/schema";
import type {
  BulkFileReviewInput,
  FileReviewRow,
  JobLeaseClaim,
  JobRow,
  PersistedReviewJob,
  ReviewRuntime,
} from "../src/ports";
import {
  createInMemoryThreadStore,
  createMockFormatter,
  createMockGitHub,
  createMockModel,
  defaultTestNormalizePayload,
  TokenTrackerStub,
} from "./in-memory-mocks";

export type Recorded = {
  /** Every port write, in order, so a test can assert on the sequence rather than the end state. */
  calls: string[];
  jobs: Map<string, PersistedReviewJob>;
  fileReviews: Map<string, FileReviewRow>;
  kv: Map<string, string>;
  postedReviews: Array<{
    body: string;
    comments: Array<{ path: string; body: string }>;
  }>;
  checkRuns: Array<{ title: string; status?: string; conclusion?: string }>;
  telemetry: unknown[];
};

const ISO = "2026-01-01T00:00:00.000Z";

export function makeJob(
  overrides: Partial<PersistedReviewJob> = {},
): PersistedReviewJob {
  return {
    id: "11111111-2222-4333-8444-555555555555",
    owner: "acme", repo: "widgets", installationId: "42",
    prNumber: 7, prTitle: "Add a retry", prAuthor: "octocat",
    commitSha: "a".repeat(40), previousCommitSha: null, trigger: "auto", status: "queued", verdict: null,
    fileCount: 0, commentCount: 0, totalInputTokens: 0, totalOutputTokens: 0,
        createdAt: ISO, updatedAt: ISO, startedAt: null, finishedAt: null,
        errorMessage: null, steps: [], checkRunId: null, configSnapshot: null,
        ...overrides, reviewRound: overrides.reviewRound ?? 1,
  };
}

export const SAMPLE_DIFF = `diff --git a/src/retry.ts b/src/retry.ts
index 1111111..2222222 100644
--- a/src/retry.ts
+++ b/src/retry.ts
@@ -1,3 +1,6 @@
 export function retry() {
+  const delay = 1000;
+  return delay;
 }
diff --git a/src/log.ts b/src/log.ts
index 3333333..4444444 100644
--- a/src/log.ts
+++ b/src/log.ts
@@ -1,2 +1,4 @@
 export function log(message: string) {
+  console.log(message);
 }
`;

export type ModelBehaviour = {
  /** Findings the model "reports" per file path. */
  findingsByPath?: Record<
    string,
    Array<{ title: string; body: string; line: number; evidence?: string }>
  >;
  /** Verdicts the verifier returns, keyed by candidate index. Absent means it keeps everything. */
  verifyVerdicts?: Record<number, "keep" | "drop">;
  failEveryCall?: Error;
};

export function createInMemoryRuntime(
  seed: {
    job?: Partial<PersistedReviewJob>;
    noDefaultJob?: boolean;
    settings?: Partial<ReviewSettings>;
    config?: RepoConfig;
    model?: ModelBehaviour;
    deliveries?: Map<string, { delivery_id: string; event_name: string; payload: unknown }>;
    githubClients?: any;
    normalizePayload?: (eventName: string, payload: unknown) => { eventName: any; payload: any } | null;
  } = {},
): { runtime: ReviewRuntime; recorded: Recorded; now: { value: number } } {
  const config = seed.config ?? defaultRepoConfig;
  const job = makeJob({ configSnapshot: config, ...seed.job });
  const model = seed.model ?? {};

  const recorded: Recorded = {
    calls: [],
    jobs: seed.noDefaultJob ? new Map() : new Map([[job.id, job]]),
    fileReviews: new Map(),
    kv: new Map(),
    postedReviews: [],
    checkRuns: [],
    telemetry: [],
  };
  const record = (name: string) => recorded.calls.push(name);
  const threadStore = createInMemoryThreadStore(recorded.jobs);

  const now = { value: 1_700_000_000_000 };

  const settings = reviewSettingsSchema.parse({
    maxFiles: 25,
    ...seed.settings,
  });

  const toRow = (j: PersistedReviewJob): JobRow => ({
    ...j,
    status: j.status,
    check_run_id: j.checkRunId ?? null,
  });
  const patch = (jobId: string, changes: Partial<PersistedReviewJob>) => {
    const existing = recorded.jobs.get(jobId);
    if (existing) recorded.jobs.set(jobId, { ...existing, ...changes });
  };
  const setStep = (jobId: string, name: string, status: "pending" | "running" | "done" | "failed") => {
    const existing = recorded.jobs.get(jobId);
    if (!existing) return;
    const steps = existing.steps.filter((step) => step.name !== name);
    recorded.jobs.set(jobId, {
      ...existing,
      steps: [...steps, { name, status, startedAt: ISO, finishedAt: status === "done" ? ISO : null }],
    });
  };

  const emptyRow = (jobId: string, input: { filePath: string; diffLineCount?: number }): FileReviewRow => ({
    id: `fr-${input.filePath}`, job_id: jobId, file_path: input.filePath, file_status: "pending",
    model_used: "fake/model", diff_line_count: input.diffLineCount ?? 0, diff_input: null,
    raw_ai_output: null, parsed_comments: [], input_tokens: null, output_tokens: null,
    duration_ms: null, verdict: null, file_summary: null, overall_correctness: null,
    confidence_score: null, error_msg: null, model_provider: null, transient_error_count: 0,
    async_request_id: null, async_model: null, withheld_counts: {}, batch_size: null,
  });

  const runtime: ReviewRuntime = {
    kv: {
      get: async (key) => recorded.kv.get(key) ?? null,
      put: async (key, value) => { recorded.kv.set(key, value); },
    },
    clock: { now: () => now.value },
    ids: { randomUUID: () => "lease-owner-0001" },

    botUsername: "codra-bot",

    jobs: {
      mapJob: (row) => recorded.jobs.get(String(row.id))!,
      getJobForProcessing: async (jobId) => {
        const found = recorded.jobs.get(jobId);
        return found ? toRow(found) : null;
      },
      claimJobLease: async (jobId): Promise<JobLeaseClaim> => {
        record("claimJobLease");
        const found = recorded.jobs.get(jobId);
        if (!found) return { status: "missing" };
        patch(jobId, { status: found.status === "queued" ? "running" : found.status });
        return { status: "claimed", row: toRow(recorded.jobs.get(jobId)!) };
      },
      heartbeatJobLease: async () => { record("heartbeat"); },
      releaseJobLease: async () => { record("releaseJobLease"); },
      markJobContinuationQueued: async () => 1,
      resetJobContinuationCount: async () => {},
      getOtherRunningJobsCount: async () => 0,
      recoverExpiredJobLeases: async () => ({ requeuedJobIds: [], failedJobs: [] }),
      getTerminalJobsNeedingCheckRunCompletion: async () => [],
      hasPendingMaintenanceWork: async () => false,
      clearSystemActive: async () => {},
      setJobWorkflowInstance: async () => {},
      setJobPullRequestMeta: async (jobId, meta) => { patch(jobId, meta); },
      insertJob: async (input) => {
        record("insertJob");
        const newJob = makeJob({ id: `job-${recorded.jobs.size + 1}`, ...input });
        recorded.jobs.set(newJob.id, newJob);
        return newJob;
      },
      findExistingJobForHead: async (input) => {
        if (input.trigger !== "mention" || input.focus === undefined) return null;
        const norm = (f?: readonly string[] | null) => {
          const u = [...new Set((f ?? []).map((c) => c.trim().toLowerCase()).filter(Boolean))].sort();
          return u.length === 0 || u.length >= reviewCategories.length ? null : u;
        };
        const target = norm(input.focus);
        return [...recorded.jobs.values()].filter((j) => {
          if (j.owner !== input.owner || j.repo !== input.repo || j.prNumber !== input.prNumber || j.commitSha !== input.commitSha || j.trigger !== input.trigger) return false;
          const s = norm(j.configSnapshot?.review?.focus);
          return s === null || target === null ? s === target : s.length === target.length && s.every((v, i) => v === target[i]);
        }).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0] ?? null;
      },
      findLatestDoneJobByCommitOrPrTitle: async (input) => {
        const done = [...recorded.jobs.values()]
          .filter((j) => j.status === "done" && j.owner === input.owner && j.repo === input.repo)
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        const sha = input.commitSha?.trim().toLowerCase();
        if (sha && (sha.length === 40 || sha.length === 64) && /^[0-9a-f]+$/.test(sha)) {
          const match = done.find((j) => j.commitSha.toLowerCase() === sha);
          if (match) return match;
        }
        const prTitle = input.prTitle?.trim();
        return prTitle ? (done.find((j) => j.prTitle === prTitle) ?? null) : null;
      },
      findPreviousCompletedCommitSha: async (input) => {
        const candidates = [...recorded.jobs.values()]
          .map((j, index) => ({ job: j, index }))
          .filter(({ job: j }) =>
            j.owner === input.owner && j.repo === input.repo &&
            j.prNumber === input.prNumber && j.id !== input.excludeJobId)
          .sort((a, b) => b.job.createdAt.localeCompare(a.job.createdAt) || b.index - a.index);
        const latest = candidates[0]?.job;
        return latest?.status === "done" ? (latest.commitSha || null) : null;
      },
      setJobPreviousCommitSha: async (jobId, previousCommitSha) => {
        record("setJobPreviousCommitSha");
        const existing = recorded.jobs.get(jobId);
        if (existing && (existing.status === "queued" || existing.status === "running") && !existing.previousCommitSha && previousCommitSha) {
          patch(jobId, { previousCommitSha });
        }
      },
      updateJobCheckRun: async (jobId, checkRunId) => { patch(jobId, { checkRunId }); },
      markJobCheckRunCompleted: async () => { record("markJobCheckRunCompleted"); },
      markJobReverted: async (jobId, revertedByPrNumber) => {
        record("markJobReverted");
        const existing = recorded.jobs.get(jobId);
        patch(jobId, {
          outcome: "reverted",
          revertedByPrNumber: existing?.revertedByPrNumber ?? revertedByPrNumber,
          revertedAt: existing?.revertedAt ?? new Date(now.value).toISOString(),
        });
      },
      completePreparationStep: async (jobId, fileCount) => {
        record("completePreparationStep");
        patch(jobId, { fileCount });
        setStep(jobId, "Preparation", "done");
      },
      updateJobStep: async (jobId, stepName, update) => {
        record(`step:${stepName}:${update.status}`);
        setStep(jobId, stepName, update.status);
      },
      completeJob: async (jobId, input) => {
        record("completeJob");
        patch(jobId, {
          status: "done",
          verdict: input.verdict,
          commentCount: input.commentCount,
          fileCount: input.fileCount,
          totalInputTokens: input.totalInputTokens,
          totalOutputTokens: input.totalOutputTokens,
        });
      },
      failJob: async (jobId, errorMessage) => {
        record("failJob");
        patch(jobId, { status: "failed", errorMessage });
      },
      supersedeOlderJobs: async (input) => {
        let count = 0;
        for (const [id, existing] of recorded.jobs.entries()) {
          if (
            existing.installationId === input.installationId && existing.owner === input.owner &&
            existing.repo === input.repo && existing.prNumber === input.prNumber &&
            id !== input.newJobId && (existing.status === "queued" || existing.status === "running")
          ) {
            patch(id, { status: "superseded" });
            count += 1;
          }
        }
        return count;
      },
    },

    fileReviews: {
      upsertFileReview: async (jobId, input) => {
        record(`upsert:${input.filePath}:${input.fileStatus}`);
        recorded.fileReviews.set(input.filePath, {
          ...emptyRow(jobId, input),
          file_status: input.fileStatus,
          model_used: input.modelUsed,
          model_provider: input.modelProvider ?? null,
          diff_line_count: input.diffLineCount,
          raw_ai_output: input.rawAiOutput,
          parsed_comments: input.parsedComments,
          input_tokens: input.inputTokens,
          output_tokens: input.outputTokens,
          duration_ms: input.durationMs,
          verdict: input.verdict,
          file_summary: input.fileSummary,
          confidence_score: input.confidenceScore ?? null,
          error_msg: input.errorMessage,
          withheld_counts: input.withheldCounts ?? {},
          batch_size: 1,
        });
        threadStore.trackComments(jobId, input.filePath, input.parsedComments);
      },
      recordRetryableFileReviewFailure: async (_jobId, input) => {
        record(`transientFailure:${input.filePath}`);
        const existing = recorded.fileReviews.get(input.filePath);
        const count =
          (existing?.transient_error_count ?? 0) +
          (input.countsAsAttempt === false ? 0 : 1);
        recorded.fileReviews.set(input.filePath, {
          ...(existing ?? emptyRow(_jobId, input)),
          transient_error_count: count,
          error_msg: input.errorMessage,
        });
        return count;
      },
      getFileReviewsForJobs: async () => [...recorded.fileReviews.values()],

      bulkInheritFileReviews: async () => [],
      bulkUpsertFileReviews: async (jobId, inputs: BulkFileReviewInput[]) => {
        record(`bulkUpsert:${inputs.length}`);
        for (const input of inputs) {
          recorded.fileReviews.set(input.filePath, {
            ...emptyRow(jobId, input),
            file_status: input.fileStatus,
            model_used: input.modelUsed,
            model_provider: input.modelProvider ?? null,
            diff_line_count: input.diffLineCount,
            raw_ai_output: input.rawAiOutput,
            parsed_comments: input.parsedComments,
            input_tokens: input.inputTokens,
            output_tokens: input.outputTokens,
            duration_ms: input.durationMs,
            verdict: input.verdict,
            file_summary: input.fileSummary,
            confidence_score: input.confidenceScore ?? null,
            error_msg: input.errorMessage,
            batch_size: input.batchSize,
          });
          threadStore.trackComments(jobId, input.filePath, input.parsedComments);
        }
      },
      bulkRecordRetryableFileReviewFailures: async (_jobId, inputs) =>
        inputs.map((input) => ({
          filePath: input.filePath,
          transientErrorCount: 1,
        })),
      bulkMarkFilesFailed: async (jobId, files, opts) => {
        record(`bulkMarkFailed:${files.length}`);
        for (const file of files) {
          recorded.fileReviews.set(file.filePath, {
            ...emptyRow(jobId, file),
            file_status: "failed",
            model_used: opts.modelUsed,
            error_msg: opts.errorMessage,
          });
        }
      },

      getSuppressedFindings: async () => [],
      markCommentsPosted: async (jobId, fingerprints) => {
        record(`markCommentsPosted:${fingerprints.length}`);
        threadStore.markPosted(jobId, fingerprints);
      },
      setCommentThreadNodeIds: async (jobId, byFingerprint) => {
        record(`setCommentThreadNodeIds:${byFingerprint.size}`);
        threadStore.setThreadNodeIds(jobId, byFingerprint);
      },
      getPostedThreadsForPullRequest: async (jobId) =>
        threadStore.getPostedThreadsForPullRequest(jobId),
      markCommentDispositions: async (_jobId, byFingerprint) => {
        record(`markDispositions:${byFingerprint.size}`);
      },
    },

    settings: { getReviewSettings: async () => settings },
    webhooks: {
      getWebhookDelivery: async (deliveryId: string) =>
        seed.deliveries?.get(deliveryId) ?? null,
      normalizePayload: seed.normalizePayload ?? defaultTestNormalizePayload,
    },
    learning: {
      getRepositoryIdForJob: async () => 1,
      getRejectedExemplars: async () => [],
    },
    modelConfigs: {
      getResolvedModelConfig: async () => ({ providerName: "fake" }),
    },
    repoConfig: {
      loadRepoConfig: async () => ({ parsedJson: config, enabled: true }),
    },
    telemetry: {
      send: async (event) => {
        recorded.telemetry.push(event);
      },
    },

    createTokenTracker: () => new TokenTrackerStub() as never,
    createGitHub: () => createMockGitHub({ job, recorded, record }),
    createModel: () => createMockModel({ model, record }),
    createFormatter: () => createMockFormatter(),

    githubClients: seed.githubClients ?? {
      forInstallation: () => ({
        getPullRequest: async () => ({
          number: 1, title: "PR Title", body: "PR Body", draft: false,
          head: { sha: "a".repeat(40), ref: "feature" },
          base: { sha: "b".repeat(40), ref: "main" },
          user: { login: "pr-author" },
        }),
        removeIssueLabelsIfPresent: async () => {},
      }),
    },
    modelErrors: {
      isRetryableModelError: (error) =>
        error instanceof Error && error.message.includes("transient"),
      nextChainIndexOf: () => null,
    },
  };

  return { runtime, recorded, now };
}
