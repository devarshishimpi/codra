import { queryRows } from "@codraoss/db/client";
import { listLlmProviderSecrets } from "@codraoss/db/model-configs";
import { GitHubClient } from "@codraoss/provider-github";
import type { PlatformDeps } from "./create-deps";
import type { PlatformPort, SetupCheckProbeResult, SetupChecksPort } from "./ports";
import {
  CheckTimeoutError,
  DEFAULT_GITHUB_CHECK_TIMEOUT_MS,
  isTimeoutFailure,
  readErrorCode,
  readWebhookDeliverySummary,
  runGitHubAppCheck,
  runModelProvidersCheck,
  runWebhookCheck,
  withCheckTimeout,
} from "./setup-checks-integrations";

export const DEFAULT_DB_CHECK_TIMEOUT_MS = 10_000;
export const DEFAULT_COLD_START_THRESHOLD_MS = 1_500;

export {
  CheckTimeoutError,
  DEFAULT_GITHUB_CHECK_TIMEOUT_MS,
  withCheckTimeout,
  runGitHubAppCheck,
  runWebhookCheck,
  runModelProvidersCheck,
  readWebhookDeliverySummary,
};

export async function runPostgresCheck(
  probe: () => Promise<void>,
  options: {
    timeoutMs?: number;
    coldStartThresholdMs?: number;
    logger?: PlatformPort["logger"];
  } = {},
): Promise<SetupCheckProbeResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_DB_CHECK_TIMEOUT_MS;
  const coldStartThresholdMs =
    options.coldStartThresholdMs ?? DEFAULT_COLD_START_THRESHOLD_MS;
  const startedAt = Date.now();

  try {
    await withCheckTimeout(probe, timeoutMs);
    const latencyMs = Date.now() - startedAt;
    const coldStartLikely = latencyMs >= coldStartThresholdMs;
    return {
      status: "passed",
      explanation: coldStartLikely
        ? `PostgreSQL responded in ${latencyMs}ms (likely woken from a serverless cold start).`
        : `PostgreSQL connection succeeded (${latencyMs}ms).`,
      nextStep: coldStartLikely
        ? "No action needed; subsequent queries should respond faster while warm."
        : "No action needed.",
      details: { latencyMs, coldStartLikely },
    };
  } catch (error) {
    const latencyMs = Date.now() - startedAt;
    const code = readErrorCode(error);
    const timedOut = isTimeoutFailure(error);
    const coldStartLikely =
      timedOut || code === "57P03" || code === "CONNECTION_CLOSED";

    options.logger?.warn("Setup check failed: postgres", {
      error: error instanceof Error ? error.name : "unknown",
      ...(code ? { code } : {}),
      timedOut,
      coldStartLikely,
      latencyMs,
    });

    if (timedOut) {
      return {
        status: "failed",
        explanation: `PostgreSQL connection timed out after ${latencyMs}ms (database may still be waking from a suspended cold start or is unreachable).`,
        nextStep:
          "Wait a few seconds for serverless PostgreSQL to finish waking and run the check again, or verify database connectivity.",
        details: { latencyMs, timedOut: true, coldStartLikely: true },
      };
    }

    if (code === "57P03") {
      return {
        status: "failed",
        explanation:
          "PostgreSQL is currently starting up (cold start in progress).",
        nextStep:
          "Wait a few seconds for the database to finish starting and run the check again.",
        details: { latencyMs, timedOut: false, coldStartLikely: true, code },
      };
    }

    if (code === "28P01" || code === "28000") {
      return {
        status: "failed",
        explanation: "PostgreSQL rejected the configured database credentials.",
        nextStep:
          "Verify your database username and password in DATABASE_URL or Hyperdrive settings.",
        details: { latencyMs, timedOut: false, coldStartLikely: false, code },
      };
    }

    if (code === "3D000") {
      return {
        status: "failed",
        explanation: "Configured PostgreSQL database does not exist.",
        nextStep:
          "Verify the database name in DATABASE_URL or Hyperdrive and run database migrations.",
        details: { latencyMs, timedOut: false, coldStartLikely: false, code },
      };
    }

    if (code) {
      return {
        status: "failed",
        explanation: `PostgreSQL connection check failed (${code}).`,
        nextStep:
          "Verify PostgreSQL is running and reachable from this runtime.",
        details: { latencyMs, timedOut: false, coldStartLikely, code },
      };
    }

    return {
      status: "failed",
      explanation: "PostgreSQL connection check failed.",
      nextStep:
        "Check PostgreSQL availability and connection configuration, then retry.",
      details: { latencyMs, timedOut: false, coldStartLikely: false },
    };
  }
}

export function createSharedSetupChecks(
  p: PlatformDeps,
  overrides?: Partial<SetupChecksPort>,
): SetupChecksPort {
  const appConfig = {
    APP_KV: p.kv,
    APP_PRIVATE_KEY: p.appPrivateKey,
    GITHUB_APP_ID: p.githubAppId,
    BOT_USERNAME: p.botUsername,
    GITHUB_APP_SLUG: p.githubAppSlug,
    GITHUB_CLIENT_ID: p.githubClientId,
    GITHUB_CLIENT_SECRET: p.githubClientSecret,
    AUTH_CALLBACK_URL: p.authCallbackUrl,
  };

  return {
    runtime: overrides?.runtime ?? "unknown",
    checkGitHubApp:
      overrides?.checkGitHubApp ??
      (() =>
        runGitHubAppCheck({
          appId: p.githubAppId,
          privateKey: p.appPrivateKey,
          clientId: p.githubClientId,
          clientSecret: p.githubClientSecret,
          authCallbackUrl: p.authCallbackUrl,
          listInstallations: () => GitHubClient.listInstallations(appConfig),
          logger: p.logger,
        })),
    checkWebhook:
      overrides?.checkWebhook ??
      (() =>
        runWebhookCheck({
          webhookSecret: p.githubAppWebhookSecret,
          appUrl: p.appUrl,
          readDeliverySummary: () => readWebhookDeliverySummary(p.db),
          logger: p.logger,
        })),
    checkModelProviders:
      overrides?.checkModelProviders ??
      (() =>
        runModelProvidersCheck({
          listProviderSecrets: () => listLlmProviderSecrets(p.db),
          getSecret: p.getSecret,
          cloudflareAiEnabled: p.cloudflareAiEnabled !== false,
          hasAiBinding: Boolean(p.aiBinding),
          logger: p.logger,
        })),
    checkQueueWorker:
      overrides?.checkQueueWorker ??
      (async () => ({
        status: "unavailable",
        explanation:
          "Queue and worker verification is unavailable in this runtime.",
        nextStep:
          "Run Codra with a Cloudflare Worker or Node/BullMQ adapter to inspect queue and worker status.",
      })),
    checkPostgres:
      overrides?.checkPostgres ??
      (() =>
        runPostgresCheck(
          p.health?.database ??
            (async () => {
              await queryRows(p.db, "SELECT 1");
            }),
          { logger: p.logger },
        )),
  };
}
