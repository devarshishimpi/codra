import { createApiRouter } from "@codraoss/api";
import { completeJob, getJob, insertJob } from "@codraoss/db/jobs";
import { createMockPRWebhook, createTestEnv, uniqueName } from "../helpers";

import { signPayload } from "../mocks/fixtures";

describe("Webhook Handling Suite", () => {
  const env = createTestEnv();
  const app = createApiRouter();

  // Invariant: handling a webhook must never call GitHub -- that's what keeps it inside GitHub's
  // 10s delivery timeout (review work happens later, in the Workflow). Spy rather than stub so a
  // future GitHub call surfaces the URL instead of hanging on a real fetch.
  const githubRequests: string[] = [];
  const originalFetch = globalThis.fetch;

  beforeAll(() => {
    // Records and passes through: the DB driver is free to use fetch, only github.com is the concern.
    globalThis.fetch = ((
      input: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1],
    ) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      try {
        const host = new URL(url, "https://codra.test").hostname.toLowerCase();
        if (host === "github.com" || host.endsWith(".github.com")) {
          githubRequests.push(url);
        }
      } catch {
        // Ignore unparseable URL strings in test spy.
      }
      return originalFetch(input, init);
    }) as typeof fetch;
  });

  afterAll(() => {
    globalThis.fetch = originalFetch;
    expect(githubRequests).toEqual([]);
  });

  beforeEach(() => {
    (env.REVIEW_QUEUE as any).sent.length = 0;
  });

  it("rejects webhooks with invalid signatures", async () => {
    const payload = JSON.stringify(createMockPRWebhook());
    const response = await app.request(
      "http://codra.test/webhook",
      {
        method: "POST",
        headers: {
          "x-github-event": "pull_request",
          "x-github-delivery": "delivery-inv",
          "x-hub-signature-256": "sha256=invalid",
        },
        body: payload,
      },
      env,
    );

    expect(response.status).toBe(401);
  });

  it("rejects signed malformed webhook JSON with a 400", async () => {
    const body = '{"not": "valid"';
    const signature = await signPayload(env.GITHUB_APP_WEBHOOK_SECRET, body);

    const response = await app.request(
      "http://codra.test/webhook",
      {
        method: "POST",
        headers: {
          "x-github-event": "pull_request",
          "x-github-delivery": uniqueName("malformed"),
          "x-hub-signature-256": signature,
          "content-type": "application/json",
        },
        body,
      },
      env,
    );

    expect(response.status).toBe(400);
  });

  it("accepts valid pull_request.opened and queues a job", async () => {
    const repoName = uniqueName("repo");
    const rawPayload = createMockPRWebhook({
      action: "opened",
      repository: { name: repoName, owner: { login: "test-owner" } },
    });
    rawPayload.pull_request.head.sha = "a".repeat(40);
    rawPayload.pull_request.base.sha = "b".repeat(40);
    const body = JSON.stringify(rawPayload);
    const signature = await signPayload(env.GITHUB_APP_WEBHOOK_SECRET, body);

    const response = await app.request(
      "http://codra.test/webhook",
      {
        method: "POST",
        headers: {
          "x-github-event": "pull_request",
          "x-github-delivery": uniqueName("delivery"),
          "x-hub-signature-256": signature,
          "content-type": "application/json",
        },
        body,
      },
      env,
    );

    const json = (await response.json()) as any;
    expect(response.status).toBe(202);
    expect(json.ok).toBe(true);
    expect(json.message).toBe("queued");
    expect(json.job.status).toBe("queued");

    const queue = env.REVIEW_QUEUE as any;
    expect(queue.sent).toHaveLength(1);
    expect(queue.sent[0].jobId).toBe(json.job.id);
    expect(queue.sent[0].deliveryId).toBeDefined();
    expect(queue.sent[0].phase).toBe("prepare");
    expect(queue.sent[0].eventName).toBeUndefined();
    expect(queue.sent[0].payload).toBeUndefined();
  });

  it("rejects GitHub webhooks posted to the site root", async () => {
    const repoName = uniqueName("root-repo");
    const rawPayload = createMockPRWebhook({
      action: "opened",
      repository: { name: repoName, owner: { login: "test-owner" } },
    });
    rawPayload.pull_request.head.sha = "c".repeat(40);
    rawPayload.pull_request.base.sha = "d".repeat(40);
    const body = JSON.stringify(rawPayload);
    const signature = await signPayload(env.GITHUB_APP_WEBHOOK_SECRET, body);

    const response = await app.request(
      "http://codra.test/",
      {
        method: "POST",
        headers: {
          "x-github-event": "pull_request",
          "x-github-delivery": uniqueName("root-delivery"),
          "x-hub-signature-256": signature,
          "content-type": "application/json",
        },
        body,
      },
      env,
    );

    expect(response.status).toBe(404);

    const queue = env.REVIEW_QUEUE as any;
    expect(queue.sent).toHaveLength(0);
  });

  it("acknowledges unsupported GitHub events without queueing review work", async () => {
    const rawPayload = createMockPRWebhook({
      action: "opened",
      repository: {
        name: uniqueName("repo-check-suite"),
        owner: { login: "test-owner" },
      },
    });
    const body = JSON.stringify(rawPayload);
    const signature = await signPayload(env.GITHUB_APP_WEBHOOK_SECRET, body);

    const response = await app.request(
      "http://codra.test/webhook",
      {
        method: "POST",
        headers: {
          "x-github-event": "check_suite",
          "x-github-delivery": uniqueName("check-suite"),
          "x-hub-signature-256": signature,
          "content-type": "application/json",
        },
        body,
      },
      env,
    );

    const json = (await response.json()) as any;
    expect(response.status).toBe(202);
    expect(json.ok).toBe(true);
    expect(json.ignored).toBe(true);
    expect(json.eventName).toBe("check_suite");

    const queue = env.REVIEW_QUEUE as any;
    expect(queue.sent).toHaveLength(0);
  });

  it("ignores webhooks for draft PRs", async () => {
    const draftPayload = createMockPRWebhook({
      action: "opened",
      pull_request: {
        draft: true,
        number: 99,
        head: { sha: "abc" },
        base: { sha: "def" },
        user: { login: "a" },
      },
    });
    const body = JSON.stringify(draftPayload);
    const signature = await signPayload(env.GITHUB_APP_WEBHOOK_SECRET, body);

    const response = await app.request(
      "http://codra.test/webhook",
      {
        method: "POST",
        headers: {
          "x-github-event": "pull_request",
          "x-github-delivery": uniqueName("draft"),
          "x-hub-signature-256": signature,
        },
        body,
      },
      env,
    );

    const json = (await response.json()) as any;
    expect(response.status).toBe(202);
    expect(json.ignored).toBe(true);

    const queue = env.REVIEW_QUEUE as any;
    expect(queue.sent).toHaveLength(0);
  });

  it("rejects signed non-object JSON payloads (null, array, primitive) with 400", async () => {
    for (const raw of ["null", "[1, 2]", '"hello"']) {
      const signature = await signPayload(env.GITHUB_APP_WEBHOOK_SECRET, raw);
      const response = await app.request(
        "http://codra.test/webhook",
        {
          method: "POST",
          headers: {
            "x-github-event": "pull_request",
            "x-github-delivery": uniqueName("non-obj"),
            "x-hub-signature-256": signature,
            "content-type": "application/json",
          },
          body: raw,
        },
        env,
      );
      expect(response.status).toBe(400);
    }
  });

  it("enforces quota on mention-triggered issue_comment webhooks", async () => {
    const throttledEnv = createTestEnv(
      {},
      {
        async checkQuota() {
          return { allowed: false, reason: "plan limit" };
        },
      },
    );
    const commentPayload = {
      action: "created",
      installation: { id: 12345 },
      repository: {
        name: uniqueName("repo-comment-quota"),
        owner: { login: "test-owner" },
      },
      issue: {
        number: 1,
        pull_request: { url: "https://api.github.com/repos/test-owner/test-repo/pulls/1" },
      },
      comment: {
        id: 124,
        body: "@codra review",
        user: { login: "human-dev", type: "User" },
      },
    };
    const body = JSON.stringify(commentPayload);
    const signature = await signPayload(throttledEnv.GITHUB_APP_WEBHOOK_SECRET, body);

    const response = await app.request(
      "http://codra.test/webhook",
      {
        method: "POST",
        headers: {
          "x-github-event": "issue_comment",
          "x-github-delivery": uniqueName("comment-quota"),
          "x-hub-signature-256": signature,
          "content-type": "application/json",
        },
        body,
      },
      throttledEnv,
    );

    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({
      ok: true,
      ignored: true,
      reason: "quota_exceeded",
    });
    expect((throttledEnv.REVIEW_QUEUE as any).sent).toHaveLength(0);
  });

  it("enqueues mention trigger from issue_comment with canonical comment eventName", async () => {
    const commentPayload = {
      action: "created",
      installation: { id: 12345 },
      repository: {
        name: uniqueName("repo-comment"),
        owner: { login: "test-owner" },
      },
      issue: {
        number: 1,
        pull_request: { url: "https://api.github.com/repos/test-owner/test-repo/pulls/1" },
      },
      comment: {
        id: 123,
        body: "@codra review",
      },
    };
    const body = JSON.stringify(commentPayload);
    const signature = await signPayload(env.GITHUB_APP_WEBHOOK_SECRET, body);

    const response = await app.request(
      "http://codra.test/webhook",
      {
        method: "POST",
        headers: {
          "x-github-event": "issue_comment",
          "x-github-delivery": uniqueName("comment-mention"),
          "x-hub-signature-256": signature,
          "content-type": "application/json",
        },
        body,
      },
      env,
    );

    const json = (await response.json()) as any;
    expect(response.status).toBe(202);
    expect(json.message).toBe("queued");

    const queue = env.REVIEW_QUEUE as any;
    expect(queue.sent).toHaveLength(1);
    expect(queue.sent[0].payload).toBeUndefined();
    expect(queue.sent[0].eventName).toBe("comment");
    expect(queue.sent[0].deliveryId).toBeDefined();
  });

  async function deliverRevertCloseWebhook(
    repoName: string,
    originalPrTitle: string,
    originalCommitSha: string,
    revertPrNumber: number,
    merged: boolean,
  ) {
    const job = await insertJob(env, {
      installationId: "12345", owner: "test-owner", repo: repoName, prNumber: revertPrNumber - 1,
      prTitle: originalPrTitle, prAuthor: "dev-author", commitSha: originalCommitSha,
      baseSha: "f".repeat(40), trigger: "auto", headRef: "feature", baseRef: "main",
    });
    await completeJob(env, job.id, {
      verdict: "approve", fileCount: 1, commentCount: 0, totalInputTokens: 10, totalOutputTokens: 5,
      summaryMarkdown: "LGTM", reviewId: null, summaryModel: "test-model",
    });
    const body = JSON.stringify(createMockPRWebhook({
      action: "closed",
      repository: { name: repoName, owner: { login: "test-owner" } },
      pull_request: {
        number: revertPrNumber, title: `Revert "${originalPrTitle}"`,
        body: `This reverts commit ${originalCommitSha}.`, user: { login: "dev-author" },
        head: { sha: "a".repeat(40), ref: "revert-pr" }, base: { sha: "b".repeat(40), ref: "main" },
        draft: false, merged,
      },
    }));
    const response = await app.request("http://codra.test/webhook", {
      method: "POST",
      headers: {
        "x-github-event": "pull_request",
        "x-github-delivery": uniqueName("revert-close"),
        "x-hub-signature-256": await signPayload(env.GITHUB_APP_WEBHOOK_SECRET, body),
        "content-type": "application/json",
      },
      body,
    }, env);
    expect(response.status).toBe(202);
    return getJob(env, job.id);
  }

  it("marks a matching done job reverted on merged revert PR and ignores unmerged close", async () => {
    const reverted = await deliverRevertCloseWebhook(
      uniqueName("repo-revert-merged"), "Add feature X", "e".repeat(40), 11, true,
    );
    expect(reverted?.outcome).toBe("reverted");
    expect(reverted?.reverted_by_pr_number).toBe(11);

    const unmerged = await deliverRevertCloseWebhook(
      uniqueName("repo-revert-unmerged"), "Add feature Y", "c".repeat(40), 21, false,
    );
    expect(unmerged?.outcome).toBeNull();
    expect(unmerged?.reverted_by_pr_number).toBeNull();
  });
});
