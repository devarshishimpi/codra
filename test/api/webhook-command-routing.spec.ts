import { describe, expect, it, vi } from "vitest";
import { createApiRouter, type ApiRouterDeps, type QuotaCheckInput } from "@codraoss/api";
import { extractReviewRequest } from "@codraoss/core";
import { normalizeGitHubWebhook } from "@codraoss/provider-github";
import { defaultRepoConfig, type RepoConfig } from "@codraoss/schema";
import { signPayload } from "../mocks/fixtures";

const queryRowsMock = vi.fn();
vi.mock("../../packages/db/src/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../packages/db/src/client")>();
  return { ...actual, queryRows: (...args: unknown[]) => queryRowsMock(...args) };
});
import { findExistingJobForHead } from "../../packages/db/src/jobs";

const WEBHOOK_SECRET = "test-webhook-secret";

function createMockWebhookDeps(opts: {
  config?: RepoConfig;
  checkQuota?: (input: QuotaCheckInput) => Promise<{ allowed: true } | { allowed: false; reason?: string }>;
}) {
  const queued: unknown[] = [];
  const quotaCalls: QuotaCheckInput[] = [];
  const config = opts.config ?? defaultRepoConfig;

  const deps: ApiRouterDeps = {
    repositories: {
      accounts: {} as never,
      jobs: {
        findExistingJobForHead: async () => null,
        insertJob: async () => ({ id: "job-1", status: "queued" }),
        supersedeOlderJobs: async () => 0,
      } as never,
      fileReviews: {} as never,
      commentFeedback: {} as never,
      modelConfigs: {} as never,
      repoConfigs: {} as never,
      appSettings: {} as never,
      stats: {} as never,
      webhookDeliveries: {
        recordWebhookDelivery: async () => ({ inserted: true, repositoryId: 1 }),
      } as never,
      recurringFindings: {} as never,
    },
    gitProvider: {
      getAppInstallationUrl: async () => "",
      listInstallations: async () => [],
      createService: () => ({}),
    },
    config: {
      loadRepoConfig: async () => ({ parsedJson: config, enabled: true }),
    } as never,
    modelRunner: {} as never,
    sessionStore: {} as never,
    platform: {
      enqueueReviewJob: async (msg: unknown) => {
        queued.push(msg);
      },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    } as never,
    authProvider: {} as never,
    webhook: {
      verifySignature: async (signature: string | null, rawBody: string) =>
        signature === (await signPayload(WEBHOOK_SECRET, rawBody)),
      normalizePayload: (eventName: string, payload: unknown) => normalizeGitHubWebhook(eventName, payload),
      extractReviewRequest: (input: Parameters<typeof extractReviewRequest>[0]) => extractReviewRequest(input),
    } as never,
    checkQuota: async (input) => {
      quotaCalls.push(input);
      return opts.checkQuota ? opts.checkQuota(input) : { allowed: true };
    },
  };

  const env = {
    deps,
    APP_URL: "https://codra.test",
    ENVIRONMENT: "test",
    GITHUB_APP_WEBHOOK_SECRET: WEBHOOK_SECRET,
    BOT_USERNAME: "codra-app",
  };

  return { env, queued, quotaCalls };
}

async function postIssueComment(
  app: ReturnType<typeof createApiRouter>,
  env: Record<string, unknown>,
  bodyText: string,
  deliveryId: string,
) {
  const payload = JSON.stringify({
    action: "created",
    installation: { id: 12345 },
    repository: { name: "widgets", owner: { login: "acme" } },
    issue: { number: 42, pull_request: { url: "https://api.github.com/repos/acme/widgets/pulls/42" } },
    comment: { id: 777, body: bodyText, user: { login: "human-dev", type: "User" } },
  });
  return app.request("http://codra.test/webhook", {
    method: "POST",
    headers: {
      "x-github-event": "issue_comment",
      "x-github-delivery": deliveryId,
      "x-hub-signature-256": await signPayload(WEBHOOK_SECRET, payload),
      "content-type": "application/json",
    },
    body: payload,
  }, env as never);
}

describe("webhook review command routing", () => {
  const app = createApiRouter();

  it("ignores plain PR comments without calling quota or enqueueing", async () => {
    const { env, queued, quotaCalls } = createMockWebhookDeps({});
    const res = await postIssueComment(app, env, "Looks good to me!", "d-plain");
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ ok: true, ignored: true });
    expect(queued).toHaveLength(0);
    expect(quotaCalls).toHaveLength(0);
  });

  it("checks quota and enqueues invalid review commands when allowed", async () => {
    const { env, queued, quotaCalls } = createMockWebhookDeps({});
    const res = await postIssueComment(app, env, "@codra-app review focus style", "d-invalid-ok");
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ ok: true, message: "queued" });
    expect(quotaCalls).toHaveLength(1);
    expect(quotaCalls[0]?.action).toBe("reviews.enqueue");
    expect(queued).toHaveLength(1);
    expect((queued[0] as { eventName: string }).eventName).toBe("comment");
  });

  it("throttles invalid review commands when quota rejects", async () => {
    const { env, queued, quotaCalls } = createMockWebhookDeps({
      checkQuota: async () => ({ allowed: false, reason: "rate_limited" }),
    });
    const res = await postIssueComment(app, env, "@codra-app review focus", "d-invalid-quota");
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ ok: true, ignored: true, reason: "quota_exceeded" });
    expect(quotaCalls).toHaveLength(1);
    expect(queued).toHaveLength(0);
  });

  it("scopes findExistingJobForHead SQL lookup by normalized focus for mention jobs", async () => {
    queryRowsMock.mockImplementation(async (_env: unknown, query: string, params: unknown[]) => {
      expect(query).toContain("LIMIT $6");
      expect(params[5]).toBe(20);
      return [
        {
          id: "00000000-0000-4000-8000-000000000001", repository_id: 1, installation_id: "123", owner: "acme", repo: "widgets",
          pr_number: 42, pr_title: "T", pr_author: "a", commit_sha: new Uint8Array(20),
          trigger: "mention", status: "done", verdict: "approve", file_count: 1, comment_count: 0,
          total_input_tokens: 0, total_output_tokens: 0, created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z", started_at: null, finished_at: null,
          error_msg: null, steps: [], check_run_id: null, review_round: 1,
          config_snapshot: { ...defaultRepoConfig, review: { ...defaultRepoConfig.review, focus: [...defaultRepoConfig.review.focus] } },
        },
        {
          id: "00000000-0000-4000-8000-000000000002", repository_id: 1, installation_id: "123", owner: "acme", repo: "widgets",
          pr_number: 42, pr_title: "T", pr_author: "a", commit_sha: new Uint8Array(20),
          trigger: "mention", status: "done", verdict: "comment", file_count: 1, comment_count: 1,
          total_input_tokens: 0, total_output_tokens: 0, created_at: "2026-01-01T00:01:00Z",
          updated_at: "2026-01-01T00:01:00Z", started_at: null, finished_at: null,
          error_msg: null, steps: [], check_run_id: null, review_round: 1,
          config_snapshot: { ...defaultRepoConfig, review: { ...defaultRepoConfig.review, focus: ["security"] } },
        },
      ];
    });
    const dbEnv = {} as never;

    const full = await findExistingJobForHead(dbEnv, {
      owner: "acme", repo: "widgets", prNumber: 42, commitSha: "a".repeat(40), trigger: "mention", focus: null,
    });
    expect(full?.id).toBe("00000000-0000-4000-8000-000000000001");

    const sec = await findExistingJobForHead(dbEnv, {
      owner: "acme", repo: "widgets", prNumber: 42, commitSha: "a".repeat(40), trigger: "mention", focus: ["SECURITY"],
    });
    expect(sec?.id).toBe("00000000-0000-4000-8000-000000000002");

    const perf = await findExistingJobForHead(dbEnv, {
      owner: "acme", repo: "widgets", prNumber: 42, commitSha: "a".repeat(40), trigger: "mention", focus: ["performance"],
    });
    expect(perf).toBeNull();
  });
});
