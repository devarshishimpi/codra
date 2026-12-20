import { queryRows } from "@codraoss/db/client";
import type { DbEnv } from "@codraoss/db/env";
import type { PlatformPort, SetupCheckProbeResult } from "./ports";
import {
  classifyDbReadFailure,
  isTimeoutFailure,
  readHttpStatus,
  withCheckTimeout,
} from "./setup-checks-errors";

export const DEFAULT_GITHUB_CHECK_TIMEOUT_MS = 8_000;
export const DEFAULT_INTEGRATION_DB_TIMEOUT_MS = 10_000;

function isKeyParseFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (
    error.name === "InvalidCharacterError" ||
    error.name === "DOMException" ||
    error.name === "DataError"
  ) {
    return true;
  }
  const lower = error.message.toLowerCase();
  return (
    lower.includes("pkcs") ||
    lower.includes("pem") ||
    lower.includes("private key") ||
    lower.includes("atob") ||
    lower.includes("importkey")
  );
}

export async function runGitHubAppCheck(input: {
  appId?: string;
  privateKey?: string;
  clientId?: string;
  clientSecret?: string;
  authCallbackUrl?: string;
  listInstallations: () => Promise<any[]>;
  timeoutMs?: number;
  logger?: PlatformPort["logger"];
}): Promise<SetupCheckProbeResult> {
  const missing: string[] = [];
  if (!input.appId?.trim()) missing.push("GITHUB_APP_ID");
  if (!input.privateKey?.trim()) missing.push("APP_PRIVATE_KEY");
  if (!input.clientId?.trim()) missing.push("GITHUB_CLIENT_ID");
  if (!input.clientSecret?.trim()) missing.push("GITHUB_CLIENT_SECRET");
  if (!input.authCallbackUrl?.trim()) missing.push("AUTH_CALLBACK_URL");

  if (missing.length > 0) {
    return {
      status: "failed",
      explanation: `GitHub App configuration is missing: ${missing.join(", ")}.`,
      nextStep: `Set ${missing.join(", ")} in your runtime environment secrets and variables.`,
    };
  }

  const timeoutMs = input.timeoutMs ?? DEFAULT_GITHUB_CHECK_TIMEOUT_MS;
  try {
    const installations = await withCheckTimeout(input.listInstallations, timeoutMs);
    const installationCount = Array.isArray(installations) ? installations.length : 0;
    return {
      status: "passed",
      explanation:
        installationCount > 0
          ? `GitHub App credentials verified with GitHub API (${installationCount} installation(s) accessible).`
          : "GitHub App credentials verified with GitHub API, with 0 installations yet.",
      nextStep:
        installationCount > 0
          ? "No action needed."
          : "Install the GitHub App on at least one repository from the Repos page.",
      details: { installationCount },
    };
  } catch (error) {
    const status = readHttpStatus(error);
    input.logger?.warn("Setup check failed: github_app", {
      error: error instanceof Error ? error.name : "unknown",
      ...(status !== undefined ? { status } : {}),
    });

    if (isTimeoutFailure(error)) {
      return {
        status: "failed",
        explanation: `Timed out reaching GitHub API after ${timeoutMs}ms while verifying GitHub App access.`,
        nextStep: "Check outbound network access to api.github.com and retry.",
      };
    }
    if (status === 401 || status === 403) {
      return {
        status: "failed",
        explanation: `GitHub rejected the GitHub App authentication request (HTTP ${status}).`,
        nextStep: "Verify GITHUB_APP_ID matches APP_PRIVATE_KEY in your GitHub App settings.",
        details: { httpStatus: status },
      };
    }
    if (status !== undefined && status >= 500) {
      return {
        status: "failed",
        explanation: `GitHub API returned an upstream error (HTTP ${status}) while verifying GitHub App access.`,
        nextStep: "Wait a moment and retry, or check GitHub API status.",
        details: { httpStatus: status },
      };
    }
    if (isKeyParseFailure(error)) {
      return {
        status: "failed",
        explanation: "GitHub App private key (APP_PRIVATE_KEY) could not be parsed.",
        nextStep: "Ensure APP_PRIVATE_KEY contains a valid PEM-encoded PKCS#1 or PKCS#8 RSA private key.",
      };
    }
    return {
      status: "failed",
      explanation: "Could not verify GitHub App access with the GitHub API.",
      nextStep: "Verify GITHUB_APP_ID, APP_PRIVATE_KEY, and outbound network access to api.github.com.",
    };
  }
}

export type WebhookDeliverySummary = {
  hasDeliveries?: boolean;
  totalCount?: number;
  latestEventName: string | null;
  latestReceivedAt: string | null;
};

export async function readWebhookDeliverySummary(
  db: DbEnv,
): Promise<WebhookDeliverySummary> {
  const [row] = await queryRows<{
    event_name: string;
    received_at: string | null;
  }>(
    db,
    `
      SELECT event_name, received_at::text AS received_at
      FROM webhook_deliveries
      ORDER BY received_at DESC
      LIMIT 1
    `,
  );

  return {
    hasDeliveries: Boolean(row),
    latestEventName: row?.event_name ?? null,
    latestReceivedAt: row?.received_at ?? null,
  };
}

function buildWebhookUrl(appUrl: string | undefined): string | null {
  if (!appUrl?.trim()) return null;
  try {
    const parsed = new URL(appUrl.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    const basePath = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin}${basePath}/webhook`;
  } catch {
    return null;
  }
}

export async function runWebhookCheck(input: {
  webhookSecret?: string;
  appUrl?: string;
  readDeliverySummary: () => Promise<WebhookDeliverySummary>;
  dbTimeoutMs?: number;
  logger?: PlatformPort["logger"];
}): Promise<SetupCheckProbeResult> {
  if (!input.webhookSecret?.trim()) {
    return {
      status: "failed",
      explanation:
        "GITHUB_APP_WEBHOOK_SECRET is not configured, so incoming GitHub webhooks cannot be verified.",
      nextStep: "Set GITHUB_APP_WEBHOOK_SECRET to match your GitHub App webhook secret.",
      details: { secretConfigured: false },
    };
  }

  const webhookUrl = buildWebhookUrl(input.appUrl);
  if (!webhookUrl) {
    return {
      status: "failed",
      explanation: "APP_URL is missing or invalid, so the webhook endpoint URL cannot be verified.",
      nextStep: "Set APP_URL to the public HTTP/HTTPS base URL of your Codra deployment.",
      details: { secretConfigured: true },
    };
  }

  const dbTimeoutMs = input.dbTimeoutMs ?? DEFAULT_INTEGRATION_DB_TIMEOUT_MS;
  try {
    const summary = await withCheckTimeout(input.readDeliverySummary, dbTimeoutMs);
    const hasDeliveries = summary.hasDeliveries ?? (summary.totalCount ?? 0) > 0;
    if (hasDeliveries) {
      const countText =
        summary.totalCount !== undefined
          ? `${summary.totalCount} webhook delivery(s)`
          : "recorded webhook delivery activity";
      return {
        status: "passed",
        explanation: `Webhook secret is configured and ${countText} found (latest: ${summary.latestEventName ?? "event"}).`,
        nextStep: "No action needed.",
        details: {
          secretConfigured: true,
          hasDeliveries: true,
          ...(summary.totalCount !== undefined
            ? { totalDeliveries: summary.totalCount }
            : {}),
          latestEventName: summary.latestEventName,
          latestReceivedAt: summary.latestReceivedAt,
          webhookUrl,
        },
      };
    }

    return {
      status: "unavailable",
      explanation:
        "Webhook secret is configured, but no webhook deliveries have been recorded yet to verify live delivery.",
      nextStep: `Confirm your GitHub App webhook URL is set to ${webhookUrl} and trigger a pull request event.`,
      details: { secretConfigured: true, hasDeliveries: false, webhookUrl },
    };
  } catch (error) {
    const dbFailure = classifyDbReadFailure(
      error,
      "Webhook secret is configured, but recorded webhook deliveries could not be inspected",
      dbTimeoutMs,
    );
    input.logger?.warn("Setup check unavailable: webhook delivery history", {
      error: error instanceof Error ? error.name : "unknown",
      ...(dbFailure.details.dbErrorCode ? { code: dbFailure.details.dbErrorCode } : {}),
    });
    return {
      status: "unavailable",
      explanation: dbFailure.explanation,
      nextStep: dbFailure.nextStep,
      details: { secretConfigured: true, webhookUrl, ...dbFailure.details },
    };
  }
}
