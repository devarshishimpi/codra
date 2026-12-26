import { createApiRouter, type ApiRouterDeps } from "@codraoss/api";
import { defaultRepoConfig, type JobSummary, type RepoConfig } from "@codraoss/schema";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createMockPRWebhook, createTestEnv, uniqueName } from "../helpers";
import { signPayload } from "../mocks/fixtures";

type EnvWithDeps = ReturnType<typeof createTestEnv> & { deps: ApiRouterDeps };

type StoredJob = JobSummary & {
  baseSha: string;
  headRef: string | null;
  baseRef: string | null;
};

type InsertJobInput = Parameters<ApiRouterDeps["repositories"]["jobs"]["insertJob"]>[1];

const NOW = "2026-11-18T10:00:00.000Z";
const DEFAULT_LABELS = { p1: "codra:p1", p2: "codra:p2", p3: "codra:p3" };

function createLifecycleHarness(options?: {
  enabled?: boolean;
  repoConfig?: RepoConfig;
  quotaAllowed?: boolean;
}) {
  const deliveries = new Set<string>();
  const jobs: StoredJob[] = [];
  const enqueued: Array<Record<string, unknown>> = [];
  const baseEnv = createTestEnv() as EnvWithDeps;
  const baseDeps = baseEnv.deps;
  const parsedConfig: RepoConfig = options?.repoConfig ?? {
    ...defaultRepoConfig,
    review: { ...defaultRepoConfig.review },
  };
  let seq = 0;

  const env = createTestEnv(
    {},
    {
      checkQuota: vi.fn(async () => ({
        allowed: options?.quotaAllowed ?? true,
        reason: options?.quotaAllowed === false ? "plan_limit" : undefined,
      })),
      config: {
        ...baseDeps.config,
        loadRepoConfig: vi.fn(async () => ({
          enabled: options?.enabled ?? true,
          parsedJson: parsedConfig,
        })),
      },
      platform: {
        ...baseDeps.platform,
        enqueueReviewJob: vi.fn(async (msg: Record<string, unknown>) => {
          enqueued.push(msg);
        }),
      },
      repositories: {
        ...baseDeps.repositories,
        webhookDeliveries: {
          ...baseDeps.repositories.webhookDeliveries,
          recordWebhookDelivery: vi.fn(async (_db: unknown, input: { deliveryId: string }) => {
            if (deliveries.has(input.deliveryId)) return { inserted: false, repositoryId: null };
            deliveries.add(input.deliveryId);
            return { inserted: true, repositoryId: 101 };
          }),
        },
        jobs: {
          ...baseDeps.repositories.jobs,
          findExistingJobForHead: vi.fn(async (_db: unknown, q: { owner: string; repo: string; prNumber: number; commitSha: string; trigger: "auto" | "mention" }) =>
            jobs.find((j) => j.owner === q.owner && j.repo === q.repo && j.prNumber === q.prNumber && j.commitSha === q.commitSha && j.trigger === q.trigger) ?? null,
          ),
          insertJob: vi.fn(async (_db: unknown, input: InsertJobInput) => {
            seq += 1;
            const job: StoredJob = {
              id: `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
              owner: input.owner,
              repo: input.repo,
              installationId: input.installationId,
              prNumber: input.prNumber,
              prTitle: input.prTitle,
              prAuthor: input.prAuthor,
              commitSha: input.commitSha,
              baseSha: input.baseSha,
              headRef: input.headRef,
              baseRef: input.baseRef,
              trigger: input.trigger,
              status: "queued",
              verdict: null,
              fileCount: 0,
              commentCount: 0,
              totalInputTokens: 0,
              totalOutputTokens: 0,
              createdAt: NOW,
              updatedAt: NOW,
              startedAt: null,
              finishedAt: null,
              errorMessage: null,
              steps: [],
              configSnapshot: input.configSnapshot ?? null,
              reviewRound: 1,
              outcome: null,
              revertedByPrNumber: null,
              revertedAt: null,
            };
            jobs.push(job);
            return job;
          }),
          supersedeOlderJobs: vi.fn(async (_db: unknown, q: { installationId: string; owner: string; repo: string; prNumber: number; newJobId: string }) => {
            let count = 0;
            for (const j of jobs) {
              if (j.owner === q.owner && j.repo === q.repo && j.prNumber === q.prNumber && j.id !== q.newJobId && (j.status === "queued" || j.status === "running")) {
                j.status = "superseded";
                count += 1;
              }
            }
            return count;
          }),
          findLatestDoneJobByCommitOrPrTitle: vi.fn(async (_db: unknown, q: { repositoryId?: number; owner: string; repo: string; commitSha?: string | null; prTitle?: string | null }) => {
            for (let i = jobs.length - 1; i >= 0; i -= 1) {
              const j = jobs[i];
              if (j.owner !== q.owner || j.repo !== q.repo || j.status !== "done") continue;
              if ((q.commitSha && j.commitSha.startsWith(q.commitSha)) || (q.prTitle && j.prTitle === q.prTitle)) return j;
            }
            return null;
          }),
          markJobReverted: vi.fn(async (_db: unknown, jobId: string, prNumber: number) => {
            const target = jobs.find((j) => j.id === jobId);
            if (target && target.outcome !== "reverted") {
              target.outcome = "reverted";
              target.revertedByPrNumber = prNumber;
            }
          }),
        },
      },
    },
  );

  const app = createApiRouter();
  async function sendWebhook(eventName: string, payload: unknown, opts?: { deliveryId?: string; signatureOverride?: string | null; rawBody?: string }) {
    const body = opts?.rawBody ?? JSON.stringify(payload);
    const sig = opts && "signatureOverride" in opts ? opts.signatureOverride : await signPayload(env.GITHUB_APP_WEBHOOK_SECRET, body);
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "x-github-event": eventName,
      "x-github-delivery": opts?.deliveryId ?? uniqueName("pr-lifecycle"),
    };
    if (sig != null) headers["x-hub-signature-256"] = sig;
    return app.request("http://codra.test/webhook", { method: "POST", headers, body }, env);
  }

  return { app, env, enqueued, jobs, sendWebhook };
}

describe("PR webhook lifecycle end-to-end (in-memory adapters)", () => {
  const githubRequests: string[] = [];
  const originalFetch = globalThis.fetch;

  beforeAll(() => {
    globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      try {
        const host = new URL(url, "https://codra.test").hostname.toLowerCase();
        if (host === "github.com" || host.endsWith(".github.com")) githubRequests.push(url);
      } catch {
        // Ignore unparseable URLs.
      }
      return originalFetch(input, init);
    }) as typeof fetch;
  });

  afterEach(() => {
    const seen = githubRequests.splice(0, githubRequests.length);
    expect(seen).toEqual([]);
  });

  afterAll(() => {
    globalThis.fetch = originalFetch;
  });

  it("validates required headers, HMAC signatures, and payload JSON", async () => {
    const h = createLifecycleHarness();
    expect((await h.app.request("http://codra.test/webhook", { method: "POST", body: "{}" }, h.env)).status).toBe(400);
    expect((await h.sendWebhook("pull_request", createMockPRWebhook(), { signatureOverride: "sha256=deadbeef" })).status).toBe(401);
    const otherSig = await signPayload(h.env.GITHUB_APP_WEBHOOK_SECRET, JSON.stringify({ other: true }));
    expect((await h.sendWebhook("pull_request", null, { rawBody: JSON.stringify(createMockPRWebhook()), signatureOverride: otherSig })).status).toBe(401);
    expect((await h.sendWebhook("pull_request", null, { rawBody: '{"broken":' })).status).toBe(400);
    expect(h.jobs).toHaveLength(0);
    expect(h.enqueued).toHaveLength(0);
  });

  it("runs opened -> delivery dedup -> head dedup -> synchronize supersede -> closed unmerged -> merged revert", async () => {
    const h = createLifecycleHarness({
      repoConfig: { ...defaultRepoConfig, review: { ...defaultRepoConfig.review, labels: DEFAULT_LABELS } },
    });
    const repo = uniqueName("lifecycle-repo");
    const head1 = "1".repeat(40);
    const head2 = "2".repeat(40);
    const baseSha = "0".repeat(40);
    const pr = (action: string, number: number, title: string, headSha: string, extra: Record<string, unknown> = {}) =>
      createMockPRWebhook({
        action,
        repository: { owner: { login: "acme" }, name: repo },
        pull_request: { number, title, user: { login: "alice" }, head: { sha: headSha, ref: "feat/billing" }, base: { sha: baseSha, ref: "main" }, draft: false, ...extra },
      });

    // 1. opened -> enqueues job 1
    const openDeliveryId = uniqueName("open");
    const openResp = await h.sendWebhook("pull_request", pr("opened", 42, "Add billing webhook handler", head1), { deliveryId: openDeliveryId });
    expect(openResp.status).toBe(202);
    expect((await openResp.json()) as any).toMatchObject({ ok: true, message: "queued" });
    expect(h.jobs).toHaveLength(1);
    expect(h.jobs[0].configSnapshot).toBeTruthy();
    expect(h.enqueued[0]).toMatchObject({ jobId: h.jobs[0].id, deliveryId: openDeliveryId, phase: "prepare" });

    // 2. duplicate delivery ID -> ignored
    const dupDelivResp = await h.sendWebhook("pull_request", pr("opened", 42, "Add billing webhook handler", head1), { deliveryId: openDeliveryId });
    expect(dupDelivResp.status).toBe(202);
    expect(await dupDelivResp.json()).toEqual({ ok: true, duplicate: true });
    expect(h.jobs).toHaveLength(1);

    // 3. duplicate PR head SHA -> deduped against existing job
    const dupHeadResp = await h.sendWebhook("pull_request", pr("synchronize", 42, "Add billing webhook handler", head1));
    expect(dupHeadResp.status).toBe(202);
    expect(await dupHeadResp.json()).toMatchObject({ ok: true, duplicate: true, job: { id: h.jobs[0].id } });
    expect(h.jobs).toHaveLength(1);
    expect(h.enqueued).toHaveLength(1);

    // 4. synchronize with new head -> inserts job 2 and supersedes job 1
    const syncDeliveryId = uniqueName("sync");
    expect((await h.sendWebhook("pull_request", pr("synchronize", 42, "Add billing webhook handler", head2), { deliveryId: syncDeliveryId })).status).toBe(202);
    expect(h.jobs).toHaveLength(2);
    expect(h.jobs[0].status).toBe("superseded");
    expect(h.jobs[1].status).toBe("queued");
    expect(h.enqueued[1]).toMatchObject({ jobId: h.jobs[1].id, deliveryId: syncDeliveryId, phase: "prepare" });

    // 5. unmerged close with labels -> queues cleanup, leaves outcome null
    h.jobs[1].status = "done";
    const closeResp = await h.sendWebhook("pull_request", pr("closed", 42, "Add billing webhook handler", head2, { merged: false }));
    expect(closeResp.status).toBe(202);
    expect(await closeResp.json()).toEqual({ ok: true, message: "queued" });
    expect(h.enqueued).toHaveLength(3);
    expect(h.jobs[1].outcome).toBeNull();

    // 6. merged revert PR -> marks job 2 reverted
    const revertDeliveryId = uniqueName("revert");
    expect((await h.sendWebhook("pull_request", pr("closed", 43, 'Revert "Add billing webhook handler"', "3".repeat(40), { body: `This reverts commit ${head2}.`, merged: true }), { deliveryId: revertDeliveryId })).status).toBe(202);
    expect(h.jobs[1].outcome).toBe("reverted");
    expect(h.jobs[1].revertedByPrNumber).toBe(43);

    // 7. duplicate revert delivery -> deduplicated
    const dupRevertResp = await h.sendWebhook("pull_request", pr("closed", 99, 'Revert "Add billing webhook handler"', "4".repeat(40), { body: `This reverts commit ${head2}.`, merged: true }), { deliveryId: revertDeliveryId });
    expect(await dupRevertResp.json()).toEqual({ ok: true, duplicate: true });
    expect(h.jobs[1].revertedByPrNumber).toBe(43);
  });

  it("enforces disabled repository, draft PR, mention, label cleanup, and quota rules", async () => {
    const disabled = createLifecycleHarness({ enabled: false });
    for (const action of ["opened", "synchronize", "closed"] as const) {
      const resp = await disabled.sendWebhook("pull_request", createMockPRWebhook({
        action,
        pull_request: { number: 11, title: 'Revert "Something"', body: `This reverts commit ${"a".repeat(40)}.`, user: { login: "dev" }, head: { sha: "b".repeat(40), ref: "feat" }, base: { sha: "c".repeat(40), ref: "main" }, draft: false, merged: action === "closed" },
      }));
      expect(await resp.json()).toEqual({ ok: true, ignored: true, reason: "repository_disabled" });
    }
    expect(disabled.enqueued).toHaveLength(0);

    const draftIgnored = createLifecycleHarness({ repoConfig: { ...defaultRepoConfig, review: { ...defaultRepoConfig.review, ignore_drafts: true, labels: false } } });
    expect(await (await draftIgnored.sendWebhook("pull_request", createMockPRWebhook({ action: "opened", pull_request: { number: 12, title: "WIP", user: { login: "dev" }, head: { sha: "d".repeat(40), ref: "wip" }, base: { sha: "e".repeat(40), ref: "main" }, draft: true } }))).json()).toEqual({ ok: true, ignored: true });
    expect(await (await draftIgnored.sendWebhook("pull_request", createMockPRWebhook({ action: "closed", pull_request: { number: 12, title: "WIP", user: { login: "dev" }, head: { sha: "d".repeat(40), ref: "wip" }, base: { sha: "e".repeat(40), ref: "main" }, draft: false, merged: false } }))).json()).toEqual({ ok: true, ignored: true });
    expect(draftIgnored.jobs).toHaveLength(0);
    expect(draftIgnored.enqueued).toHaveLength(0);

    const draftAllowed = createLifecycleHarness({ repoConfig: { ...defaultRepoConfig, review: { ...defaultRepoConfig.review, ignore_drafts: false } } });
    await draftAllowed.sendWebhook("pull_request", createMockPRWebhook({ action: "opened", pull_request: { number: 13, title: "Draft enabled", user: { login: "dev" }, head: { sha: "f".repeat(40), ref: "wip" }, base: { sha: "e".repeat(40), ref: "main" }, draft: true } }));
    expect(draftAllowed.jobs).toHaveLength(1);
    expect(draftAllowed.enqueued).toHaveLength(1);

    const quota = createLifecycleHarness({ quotaAllowed: false });
    expect(await (await quota.sendWebhook("pull_request", createMockPRWebhook({ action: "opened", pull_request: { number: 14, title: "Quota", user: { login: "dev" }, head: { sha: "7".repeat(40), ref: "q" }, base: { sha: "8".repeat(40), ref: "main" }, draft: false } }))).json()).toEqual({ ok: true, ignored: true, reason: "quota_exceeded" });
    expect(quota.enqueued).toHaveLength(0);

    const mention = createLifecycleHarness();
    const base = { action: "created", installation: { id: 12345 }, repository: { owner: { login: "acme" }, name: uniqueName("mention-repo") }, issue: { number: 20, pull_request: { url: "https://api.github.com/repos/acme/mention-repo/pulls/20" } } };
    for (const payload of [
      { ...base, comment: { id: 1, body: "@codra review", user: { login: `${mention.env.BOT_USERNAME}[bot]`, type: "Bot" } } },
      { ...base, comment: { id: 2, body: "> @codra review", user: { login: "alice", type: "User" } } },
      { ...base, comment: { id: 3, body: "```\n@codra review\n```", user: { login: "alice", type: "User" } } },
      { ...base, issue: { number: 21 }, comment: { id: 4, body: "@codra review", user: { login: "alice", type: "User" } } },
    ]) {
      expect(await (await mention.sendWebhook("issue_comment", payload)).json()).toEqual({ ok: true, ignored: true });
    }
    expect(mention.enqueued).toHaveLength(0);

    expect(await (await mention.sendWebhook("issue_comment", { ...base, comment: { id: 5, body: "@codra review", user: { login: "alice", type: "User" } } })).json()).toEqual({ ok: true, message: "queued" });
    expect(mention.enqueued).toHaveLength(1);
    expect(mention.enqueued[0].eventName).toBe("comment");
  });
});
