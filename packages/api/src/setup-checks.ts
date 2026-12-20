import { queryRows } from "@codraoss/db/client";
import { listLlmProviderSecrets } from "@codraoss/db/model-configs";
import { GitHubClient } from "@codraoss/provider-github";
import type { PlatformDeps } from "./create-deps";
import type { PlatformPort, SetupCheckProbeResult, SetupChecksPort } from "./ports";
import {
  CheckTimeoutError,
  classifyPostgresFailure,
  withCheckTimeout,
} from "./setup-checks-errors";
import {
  DEFAULT_GITHUB_CHECK_TIMEOUT_MS,
  readWebhookDeliverySummary,
  runGitHubAppCheck,
  runWebhookCheck,
} from "./setup-checks-integrations";
import { runModelProvidersCheck } from "./setup-checks-providers";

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
    const info = classifyPostgresFailure(error, `connection timed out after ${latencyMs}ms`);

    options.logger?.warn("Setup check failed: postgres", {
      error: error instanceof Error ? error.name : "unknown",
      ...(info.code ? { code: info.code } : {}),
      timedOut: info.timedOut,
      coldStartLikely: info.coldStartLikely,
      latencyMs,
    });

    const explanation =
      info.code === "28P01" ||
      info.code === "28000" ||
      info.code === "57P03" ||
      info.code === "CONNECTION_CLOSED" ||
      info.timedOut
        ? `${info.reason}.`
        : info.code === "3D000"
          ? "Configured PostgreSQL database does not exist (3D000)."
          : info.code === "42P01"
            ? "PostgreSQL is reachable, but required schema tables are missing (42P01)."
            : info.code
              ? `PostgreSQL connection check failed (${info.code}).`
              : "PostgreSQL connection check failed.";

    return {
      status: "failed",
      explanation,
      nextStep: info.nextStep,
      details: {
        latencyMs,
        timedOut: info.timedOut,
        coldStartLikely: info.coldStartLikely,
        ...(info.code ? { code: info.code } : {}),
      },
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
