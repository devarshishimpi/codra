import { createApiRouter, type ApiRouterDeps } from "@codraoss/api";
import type { CommentFeedbackInput } from "@codraoss/db/comment-feedback";
import { describe, expect, it, vi } from "vitest";
import { createTestEnv, uniqueName } from "../helpers";
import { signPayload } from "../mocks/fixtures";

type EnvWithDeps = ReturnType<typeof createTestEnv> & { deps: ApiRouterDeps };

function createFeedbackHarness(options?: {
  repositoryId?: number | null;
  failFeedback?: boolean;
}) {
  const feedbackEntries: CommentFeedbackInput[] = [];
  const clearedResolved: Array<{ repositoryId: number; commentIds: number[] }> = [];
  const enqueued: Array<Record<string, unknown>> = [];
  const warnLogger = vi.fn();
  const baseEnv = createTestEnv() as EnvWithDeps;
  const baseDeps = baseEnv.deps;

  const env = createTestEnv(
    {},
    {
      platform: {
        ...baseDeps.platform,
        enqueueReviewJob: vi.fn(async (msg: Record<string, unknown>) => {
          enqueued.push(msg);
        }),
        logger: { ...baseDeps.platform.logger, warn: warnLogger },
      },
      repositories: {
        ...baseDeps.repositories,
        webhookDeliveries: {
          ...baseDeps.repositories.webhookDeliveries,
          recordWebhookDelivery: vi.fn(async () => ({
            inserted: true,
            repositoryId: options && "repositoryId" in options ? (options.repositoryId ?? null) : 101,
          })),
        },
        commentFeedback: {
          ...baseDeps.repositories.commentFeedback,
          clearResolvedFeedback: vi.fn(async (_db: unknown, repositoryId: number, commentIds: number[]) => {
            if (options?.failFeedback) throw new Error("feedback storage unavailable");
            clearedResolved.push({ repositoryId, commentIds });
          }),
          recordCommentFeedback: vi.fn(async (_db: unknown, entries: CommentFeedbackInput[]) => {
            if (options?.failFeedback) throw new Error("feedback storage unavailable");
            feedbackEntries.push(...entries);
            return entries.length;
          }),
        },
      },
    },
  );

  const app = createApiRouter();
  async function sendWebhook(eventName: string, payload: unknown) {
    const body = JSON.stringify(payload);
    return app.request(
      "http://codra.test/webhook",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": eventName,
          "x-github-delivery": uniqueName("fb-lifecycle"),
          "x-hub-signature-256": await signPayload(env.GITHUB_APP_WEBHOOK_SECRET, body),
        },
        body,
      },
      env,
    );
  }

  return { env, feedbackEntries, clearedResolved, enqueued, warnLogger, sendWebhook };
}

describe("Webhook feedback event lifecycle", () => {
  it("records created, deleted, resolved, and unresolved bot comments while ignoring human/unmarked comments", async () => {
    const h = createFeedbackHarness();
    const botLogin = `${h.env.BOT_USERNAME}[bot]`;
    const repo = uniqueName("feedback-repo");
    const v2Body = 'Fix null check\n<!-- codra-fp: ["fp-v2-null","fp-v1-null","anchor-1"] -->';

    const created = await h.sendWebhook("pull_request_review_comment", {
      action: "created",
      installation: { id: 12345 },
      repository: { owner: { login: "acme" }, name: repo },
      pull_request: { number: 7 },
      comment: { id: 5001, body: v2Body, user: { login: botLogin } },
    });
    expect(created.status).toBe(202);
    expect(await created.json()).toEqual({ ok: true, feedback: true, recorded: 1 });

    const deleted = await h.sendWebhook("pull_request_review_comment", {
      action: "deleted",
      installation: { id: 12345 },
      repository: { owner: { login: "acme" }, name: repo },
      pull_request: { number: 7 },
      comment: { id: 5002, body: "Old\n<!-- codra-fp: legacy-fp-1 -->", user: { login: botLogin } },
    });
    expect(await deleted.json()).toEqual({ ok: true, feedback: true, recorded: 1 });

    const human = await h.sendWebhook("pull_request_review_comment", {
      action: "deleted",
      installation: { id: 12345 },
      repository: { owner: { login: "acme" }, name: repo },
      pull_request: { number: 7 },
      comment: { id: 5003, body: "<!-- codra-fp: should-ignore -->", user: { login: "human-reviewer" } },
    });
    expect(await human.json()).toEqual({ ok: true, feedback: true, recorded: 0 });

    const noMarker = await h.sendWebhook("pull_request_review_comment", {
      action: "created",
      installation: { id: 12345 },
      repository: { owner: { login: "acme" }, name: repo },
      pull_request: { number: 7 },
      comment: { id: 5004, body: "Plain summary comment", user: { login: botLogin } },
    });
    expect(await noMarker.json()).toEqual({ ok: true, feedback: true, recorded: 0 });

    const resolved = await h.sendWebhook("pull_request_review_thread", {
      action: "resolved",
      installation: { id: 12345 },
      repository: { owner: { login: "acme" }, name: repo },
      pull_request: { number: 7 },
      thread: {
        comments: [
          { id: 5001, body: v2Body, user: { login: botLogin } },
          { id: 5099, body: "<!-- codra-fp: human-copy -->", user: { login: "human-dev" } },
        ],
      },
    });
    expect(await resolved.json()).toEqual({ ok: true, feedback: true, recorded: 1 });

    const unresolved = await h.sendWebhook("pull_request_review_thread", {
      action: "unresolved",
      installation: { id: 12345 },
      repository: { owner: { login: "acme" }, name: repo },
      pull_request: { number: 7 },
      thread: { comments: [{ id: 5001, body: v2Body, user: { login: botLogin } }] },
    });
    expect(await unresolved.json()).toEqual({ ok: true, feedback: true, recorded: 1 });

    expect(h.clearedResolved).toEqual([{ repositoryId: 101, commentIds: [5001] }]);
    expect(h.feedbackEntries).toEqual([
      { repositoryId: 101, prNumber: 7, fingerprint: "fp-v1-null", anchorHash: "anchor-1", fingerprintV2: "fp-v2-null", githubCommentId: 5001, outcome: "posted" },
      { repositoryId: 101, prNumber: 7, fingerprint: "legacy-fp-1", anchorHash: "", fingerprintV2: null, githubCommentId: 5002, outcome: "deleted" },
      { repositoryId: 101, prNumber: 7, fingerprint: "fp-v1-null", anchorHash: "anchor-1", fingerprintV2: "fp-v2-null", githubCommentId: 5001, outcome: "resolved" },
      { repositoryId: 101, prNumber: 7, fingerprint: "fp-v1-null", anchorHash: "anchor-1", fingerprintV2: "fp-v2-null", githubCommentId: 5001, outcome: "unresolved" },
    ]);
    expect(h.enqueued).toHaveLength(0);
  });

  it("ignores unknown repositories and swallows feedback storage errors best-effort", async () => {
    const unknown = createFeedbackHarness({ repositoryId: null });
    const unknownResp = await unknown.sendWebhook("pull_request_review_comment", {
      action: "created",
      installation: { id: 12345 },
      repository: { owner: { login: "acme" }, name: uniqueName("unknown") },
      pull_request: { number: 3 },
      comment: { id: 9001, body: "<!-- codra-fp: fp-x -->", user: { login: `${unknown.env.BOT_USERNAME}[bot]` } },
    });
    expect(unknownResp.status).toBe(202);
    expect(await unknownResp.json()).toEqual({ ok: true, feedback: true, recorded: 0 });

    const failing = createFeedbackHarness({ failFeedback: true });
    const failResp = await failing.sendWebhook("pull_request_review_thread", {
      action: "unresolved",
      installation: { id: 12345 },
      repository: { owner: { login: "acme" }, name: uniqueName("fail-fb") },
      pull_request: { number: 3 },
      thread: { comments: [{ id: 9002, body: "<!-- codra-fp: fp-y -->", user: { login: `${failing.env.BOT_USERNAME}[bot]` } }] },
    });
    expect(failResp.status).toBe(202);
    expect(await failResp.json()).toEqual({ ok: true, feedback: true, recorded: 0 });
    expect(failing.warnLogger).toHaveBeenCalledWith(
      "Could not record comment feedback",
      expect.objectContaining({ eventName: "pull_request_review_thread", error: "feedback storage unavailable" }),
    );
  });
});
