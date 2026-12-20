import { createSharedApiDeps } from "@codraoss/api";
import { queryRows } from "@codraoss/db/client";
import type { AppBindings } from "./env";
import { CloudflareSessionStore } from "./sessions";
import { createReviewRuntime } from "./adapters";
import { createWorkerSetupChecks } from "./adapters/setup-checks";
import { logger } from "./core/logger";
import { getOrFetchRawDiffForCompletedJob } from "./core/review";

export function createApiRouterDeps(env: AppBindings, _ctx: ExecutionContext) {
  const db = { HYPERDRIVE: env.HYPERDRIVE, APP_KV: env.APP_KV, workerMode: true };
  return createSharedApiDeps({
    sessionStore: new CloudflareSessionStore(env.APP_KV),
    kv: env.APP_KV,
    db,
    identityProvider: env.IDENTITY_PROVIDER,
    enqueueReviewJob: async (input) => await env.REVIEW_QUEUE.send(input),
    terminateJobWorkflow: async (job) => {
      if (job.workflowInstanceId) {
        try {
          const instance = await env.REVIEW_WORKFLOW.get(
            job.workflowInstanceId,
          );
          await instance.terminate();
        } catch (e) {
          /* ignore */
        }
      }
    },
    scheduleBestEffortJobMaintenance: (execCtx) => {
      try {
        execCtx?.waitUntil(
          import("./core/job-recovery").then((m) =>
            m.runBestEffortJobMaintenance(env),
          ),
        );
      } catch {
        /* ignore */
      }
    },
    createReviewRuntime: () => createReviewRuntime(env),
    getOrFetchRawDiffForCompletedJob,
    logger,
    getSecret: async (key) =>
      (env[key as keyof AppBindings] as string | undefined) ?? null,
    aiBinding: env.AI,
    cloudflareAiEnabled: true,
    appUrl: env.APP_URL,
    botUsername: env.BOT_USERNAME,
    environment: env.ENVIRONMENT,
    authCallbackUrl: env.AUTH_CALLBACK_URL,
    githubClientId: env.GITHUB_CLIENT_ID,
    githubClientSecret: env.GITHUB_CLIENT_SECRET,
    githubAppSlug: env.GITHUB_APP_SLUG,
    dashboardAllowedUsers: env.DASHBOARD_ALLOWED_USERS,
    appPrivateKey: env.APP_PRIVATE_KEY,
    githubAppId: env.GITHUB_APP_ID,
    githubAppWebhookSecret: env.GITHUB_APP_WEBHOOK_SECRET,
    llmConfigEncryptionKey: env.LLM_CONFIG_ENCRYPTION_KEY,
    cfApiToken: env.CF_API_TOKEN,
    cfAccountId: env.CF_ACCOUNT_ID,
    health: {
      // clock_timestamp() is VOLATILE, so Hyperdrive cannot serve a cached result during an origin outage.
      // Closures stay per-request on Workers so I/O promises are never shared across request contexts.
      database: async () => {
        await queryRows(db, "SELECT clock_timestamp()");
      },
      kv: async () => {
        await env.APP_KV.get("__health_check__");
      },
    },
    setupChecks: createWorkerSetupChecks(env),
  });
}
