import { createApiRouter } from "@codraoss/api";
import { defaultRepoConfig } from "@codraoss/schema";
import { describe, expect, it, vi } from "vitest";
import { createMockPRWebhook, createTestEnv, uniqueName } from "../helpers";
import { signPayload } from "../mocks/fixtures";

function createMockWebhookEnv(options?: {
  enabled?: boolean;
  labels?: boolean;
  repositoryId?: number | null;
  findLatestDoneJobByCommitOrPrTitle?: ReturnType<typeof vi.fn>;
  markJobReverted?: ReturnType<typeof vi.fn>;
  warnLogger?: ReturnType<typeof vi.fn>;
}) {
  const baseEnv = createTestEnv();
  const baseDeps = (baseEnv as any).deps;
  const findLatestDoneJobByCommitOrPrTitle =
    options?.findLatestDoneJobByCommitOrPrTitle ?? vi.fn(async () => null);
  const markJobReverted = options?.markJobReverted ?? vi.fn(async () => {});
  const warnLogger = options?.warnLogger ?? vi.fn();

  const env = createTestEnv(
    {},
    {
      repositories: {
        ...baseDeps.repositories,
        webhookDeliveries: {
          ...baseDeps.repositories.webhookDeliveries,
          recordWebhookDelivery: vi.fn(async () => ({
            inserted: true,
            repositoryId:
              options && "repositoryId" in options ? options.repositoryId : 42,
          })),
        },
        jobs: {
          ...baseDeps.repositories.jobs,
          findLatestDoneJobByCommitOrPrTitle,
          markJobReverted,
        },
      },
      config: {
        ...baseDeps.config,
        loadRepoConfig: vi.fn(async () => ({
          enabled: options?.enabled ?? true,
          parsedJson: {
            ...defaultRepoConfig,
            review: {
              ...defaultRepoConfig.review,
              labels: options?.labels ?? false,
            },
          },
        })),
      },
      platform: {
        ...baseDeps.platform,
        logger: {
          ...baseDeps.platform.logger,
          warn: warnLogger,
        },
      },
    },
  );

  return {
    env,
    findLatestDoneJobByCommitOrPrTitle,
    markJobReverted,
    warnLogger,
  };
}

async function postWebhook(
  app: ReturnType<typeof createApiRouter>,
  env: ReturnType<typeof createTestEnv>,
  payload: unknown,
) {
  const body = JSON.stringify(payload);
  const signature = await signPayload(env.GITHUB_APP_WEBHOOK_SECRET, body);
  return app.request(
    "http://codra.test/webhook",
    {
      method: "POST",
      headers: {
        "x-github-event": "pull_request",
        "x-github-delivery": uniqueName("revert-unit"),
        "x-hub-signature-256": signature,
        "content-type": "application/json",
      },
      body,
    },
    env,
  );
}

describe("Webhook revert tracking (unit)", () => {
  const app = createApiRouter();

  it("looks up and marks the original done job reverted on merged revert PR even when labels are disabled", async () => {
    const originalSha = "a".repeat(40);
    const findLatestDoneJobByCommitOrPrTitle = vi.fn(async () => ({
      id: "job-original-1",
    }));
    const markJobReverted = vi.fn(async () => {});
    const { env } = createMockWebhookEnv({
      labels: false,
      repositoryId: 77,
      findLatestDoneJobByCommitOrPrTitle,
      markJobReverted,
    });

    const response = await postWebhook(
      app,
      env,
      createMockPRWebhook({
        action: "closed",
        repository: { owner: { login: "octocat" }, name: "codra" },
        pull_request: {
          number: 98,
          title: 'Revert "Add caching layer"',
          body: `This reverts commit ${originalSha}.`,
          user: { login: "octocat" },
          head: { sha: "b".repeat(40), ref: "revert-50" },
          base: { sha: "c".repeat(40), ref: "main" },
          draft: false,
          merged: true,
        },
      }),
    );

    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ ok: true, ignored: true });
    expect(findLatestDoneJobByCommitOrPrTitle).toHaveBeenCalledWith(
      expect.anything(),
      {
        repositoryId: 77,
        owner: "octocat",
        repo: "codra",
        commitSha: originalSha,
        prTitle: "Add caching layer",
      },
    );
    expect(markJobReverted).toHaveBeenCalledWith(
      expect.anything(),
      "job-original-1",
      98,
    );
    expect((env.REVIEW_QUEUE as any).sent).toHaveLength(0);
  });

  it("skips revert lookup when closed PR is not merged", async () => {
    const findLatestDoneJobByCommitOrPrTitle = vi.fn();
    const markJobReverted = vi.fn();
    const { env } = createMockWebhookEnv({
      findLatestDoneJobByCommitOrPrTitle,
      markJobReverted,
    });

    const response = await postWebhook(
      app,
      env,
      createMockPRWebhook({
        action: "closed",
        pull_request: {
          number: 99,
          title: 'Revert "Add caching layer"',
          body: `This reverts commit ${"a".repeat(40)}.`,
          user: { login: "octocat" },
          head: { sha: "b".repeat(40), ref: "revert-50" },
          base: { sha: "c".repeat(40), ref: "main" },
          draft: false,
          merged: false,
        },
      }),
    );

    expect(response.status).toBe(202);
    expect(findLatestDoneJobByCommitOrPrTitle).not.toHaveBeenCalled();
    expect(markJobReverted).not.toHaveBeenCalled();
  });

  it("skips revert lookup for non-revert merged PRs and opened revert PRs", async () => {
    const findLatestDoneJobByCommitOrPrTitle = vi.fn();
    const markJobReverted = vi.fn();
    const { env } = createMockWebhookEnv({
      findLatestDoneJobByCommitOrPrTitle,
      markJobReverted,
    });

    const mergedNormal = await postWebhook(
      app,
      env,
      createMockPRWebhook({
        action: "closed",
        pull_request: {
          number: 100,
          title: "Fix revert detector formatting",
          body: "Standard bugfix PR.",
          user: { login: "octocat" },
          head: { sha: "b".repeat(40), ref: "fix-format" },
          base: { sha: "c".repeat(40), ref: "main" },
          draft: false,
          merged: true,
        },
      }),
    );
    expect(mergedNormal.status).toBe(202);

    const openedRevert = await postWebhook(
      app,
      env,
      createMockPRWebhook({
        action: "opened",
        pull_request: {
          number: 101,
          title: 'Revert "Add caching layer"',
          body: `This reverts commit ${"a".repeat(40)}.`,
          user: { login: "octocat" },
          head: { sha: "b".repeat(40), ref: "revert-50" },
          base: { sha: "c".repeat(40), ref: "main" },
          draft: false,
          merged: false,
        },
      }),
    );
    expect(openedRevert.status).toBe(202);

    expect(findLatestDoneJobByCommitOrPrTitle).not.toHaveBeenCalled();
    expect(markJobReverted).not.toHaveBeenCalled();
  });

  it("does not mark anything when no done job matches, and swallows repository errors best-effort", async () => {
    const warnLogger = vi.fn();
    const markJobReverted = vi.fn();
    const { env: notFoundEnv } = createMockWebhookEnv({
      findLatestDoneJobByCommitOrPrTitle: vi.fn(async () => null),
      markJobReverted,
      warnLogger,
    });

    const notFoundResp = await postWebhook(
      app,
      notFoundEnv,
      createMockPRWebhook({
        action: "closed",
        pull_request: {
          number: 102,
          title: 'Revert "Missing job"',
          body: null,
          user: { login: "octocat" },
          head: { sha: "b".repeat(40), ref: "revert-missing" },
          base: { sha: "c".repeat(40), ref: "main" },
          draft: false,
          merged: true,
        },
      }),
    );
    expect(notFoundResp.status).toBe(202);
    expect(markJobReverted).not.toHaveBeenCalled();
    expect(warnLogger).not.toHaveBeenCalled();

    const failingWarn = vi.fn();
    const { env: failingEnv } = createMockWebhookEnv({
      findLatestDoneJobByCommitOrPrTitle: vi.fn(async () => {
        throw new Error("DB connection failed");
      }),
      warnLogger: failingWarn,
    });

    const errorResp = await postWebhook(
      app,
      failingEnv,
      createMockPRWebhook({
        action: "closed",
        pull_request: {
          number: 103,
          title: 'Revert "Add caching layer"',
          body: null,
          user: { login: "octocat" },
          head: { sha: "b".repeat(40), ref: "revert-fail" },
          base: { sha: "c".repeat(40), ref: "main" },
          draft: false,
          merged: true,
        },
      }),
    );
    expect(errorResp.status).toBe(202);
    expect(await errorResp.json()).toEqual({ ok: true, ignored: true });
    expect(failingWarn).toHaveBeenCalledWith(
      "Could not record revert outcome",
      expect.objectContaining({
        prNumber: 103,
        error: "DB connection failed",
      }),
    );
  });

  it("skips revert lookup for invalid PR numbers or disabled repositories", async () => {
    const findLatestDoneJobByCommitOrPrTitle = vi.fn();
    const markJobReverted = vi.fn();
    const { env: enabledEnv } = createMockWebhookEnv({
      findLatestDoneJobByCommitOrPrTitle,
      markJobReverted,
    });

    for (const badNumber of [0, -1, 1.5, Number.NaN]) {
      const resp = await postWebhook(
        app,
        enabledEnv,
        createMockPRWebhook({
          action: "closed",
          pull_request: {
            number: badNumber,
            title: 'Revert "Add caching layer"',
            body: `This reverts commit ${"a".repeat(40)}.`,
            user: { login: "octocat" },
            head: { sha: "b".repeat(40), ref: "revert" },
            base: { sha: "c".repeat(40), ref: "main" },
            draft: false,
            merged: true,
          },
        }),
      );
      expect(resp.status).toBe(202);
    }

    const { env: disabledEnv } = createMockWebhookEnv({
      enabled: false,
      findLatestDoneJobByCommitOrPrTitle,
      markJobReverted,
    });
    const disabledResp = await postWebhook(
      app,
      disabledEnv,
      createMockPRWebhook({
        action: "closed",
        pull_request: {
          number: 104,
          title: 'Revert "Add caching layer"',
          body: `This reverts commit ${"a".repeat(40)}.`,
          user: { login: "octocat" },
          head: { sha: "b".repeat(40), ref: "revert" },
          base: { sha: "c".repeat(40), ref: "main" },
          draft: false,
          merged: true,
        },
      }),
    );
    expect(disabledResp.status).toBe(202);
    expect(await disabledResp.json()).toEqual({
      ok: true,
      ignored: true,
      reason: "repository_disabled",
    });

    expect(findLatestDoneJobByCommitOrPrTitle).not.toHaveBeenCalled();
    expect(markJobReverted).not.toHaveBeenCalled();
  });
});
