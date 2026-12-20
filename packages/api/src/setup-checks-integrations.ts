import type { LlmProviderSecret } from "@codraoss/schema";
import { queryRows } from "@codraoss/db/client";
import type { DbEnv } from "@codraoss/db/env";
import {
  assertPublicBaseUrl,
  decryptLlmApiKey,
  listProviderModels,
} from "@codraoss/models";
import type { PlatformPort, SetupCheckProbeResult } from "./ports";

export const DEFAULT_GITHUB_CHECK_TIMEOUT_MS = 8_000;

export class CheckTimeoutError extends Error {
  constructor(public readonly timeoutMs: number) {
    super(`Setup check timed out after ${timeoutMs}ms`);
    this.name = "CheckTimeoutError";
  }
}

export async function withCheckTimeout<T>(
  operation: () => Promise<T>,
  timeoutMs: number,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const run = Promise.resolve().then(() => operation());
  // Prevent unhandledRejection when a slow probe fails after the timeout branch wins.
  run.catch(() => {});

  try {
    return await Promise.race([
      run,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new CheckTimeoutError(timeoutMs)), timeoutMs);
        (timer as unknown as { unref?: () => void }).unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function readErrorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && code.length > 0 ? code : undefined;
}

function readHttpStatus(error: unknown): number | undefined {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" && Number.isFinite(status) ? status : undefined;
}

export function isTimeoutFailure(error: unknown): boolean {
  if (error instanceof CheckTimeoutError) return true;
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
    return true;
  }
  const code = readErrorCode(error);
  if (code === "ETIMEDOUT" || code === "CONNECT_TIMEOUT" || code === "ESOCKETTIMEDOUT" || code === "57014") {
    return true;
  }
  const message = error instanceof Error ? error.message.toLowerCase() : "";
  return message.includes("timed out") || message.includes("timeout");
}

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

export async function readWebhookDeliverySummary(db: DbEnv): Promise<{
  totalCount: number;
  latestEventName: string | null;
  latestReceivedAt: string | null;
}> {
  const [row] = await queryRows<{
    total_count: number;
    latest_event_name: string | null;
    latest_received_at: string | null;
  }>(
    db,
    `
      WITH latest AS (
        SELECT event_name, received_at::text AS received_at
        FROM webhook_deliveries
        ORDER BY received_at DESC
        LIMIT 1
      )
      SELECT
        (SELECT COUNT(*)::int FROM webhook_deliveries) AS total_count,
        (SELECT event_name FROM latest) AS latest_event_name,
        (SELECT received_at FROM latest) AS latest_received_at
    `,
  );

  return {
    totalCount: Number(row?.total_count ?? 0),
    latestEventName: row?.latest_event_name ?? null,
    latestReceivedAt: row?.latest_received_at ?? null,
  };
}

function buildWebhookUrl(appUrl: string | undefined): string | null {
  if (!appUrl?.trim()) return null;
  try {
    const parsed = new URL(appUrl.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    const base = parsed.toString().replace(/\/+$/, "");
    return `${base}/webhook`;
  } catch {
    return null;
  }
}

export async function runWebhookCheck(input: {
  webhookSecret?: string;
  appUrl?: string;
  readDeliverySummary: () => Promise<{
    totalCount: number;
    latestEventName: string | null;
    latestReceivedAt: string | null;
  }>;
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

  try {
    const summary = await input.readDeliverySummary();
    if (summary.totalCount > 0) {
      return {
        status: "passed",
        explanation: `Webhook secret is configured and ${summary.totalCount} webhook delivery(s) have been recorded (latest: ${summary.latestEventName ?? "event"}).`,
        nextStep: "No action needed.",
        details: {
          secretConfigured: true,
          totalDeliveries: summary.totalCount,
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
      details: { secretConfigured: true, totalDeliveries: 0, webhookUrl },
    };
  } catch (error) {
    input.logger?.warn("Setup check unavailable: webhook delivery history", {
      error: error instanceof Error ? error.name : "unknown",
    });
    return {
      status: "unavailable",
      explanation:
        "Webhook secret is configured, but recorded webhook deliveries cannot be inspected because PostgreSQL is unavailable.",
      nextStep: "Resolve the PostgreSQL check first, then re-run this check.",
      details: { secretConfigured: true, webhookUrl },
    };
  }
}

function classifyProviderVerificationError(error: unknown): string {
  if (isTimeoutFailure(error)) return "request timed out";
  const message = error instanceof Error ? error.message : "";
  if (message.includes("401") || message.includes("403")) {
    return "authentication failed (HTTP 401/403)";
  }
  if (message.toLowerCase().includes("base url") || message.toLowerCase().includes("https")) {
    return "invalid or non-public base URL";
  }
  return "credential verification failed";
}

export async function runModelProvidersCheck(input: {
  listProviderSecrets: () => Promise<LlmProviderSecret[]>;
  getSecret: (key: string) => Promise<string | null>;
  cloudflareAiEnabled: boolean;
  hasAiBinding: boolean;
  verifyProviderModels?: typeof listProviderModels;
  logger?: PlatformPort["logger"];
}): Promise<SetupCheckProbeResult> {
  let providers: LlmProviderSecret[];
  try {
    providers = await input.listProviderSecrets();
  } catch (error) {
    input.logger?.warn("Setup check unavailable: model_providers", {
      error: error instanceof Error ? error.name : "unknown",
    });
    return {
      status: "unavailable",
      explanation: "Cannot inspect model provider credentials because PostgreSQL is unavailable.",
      nextStep: "Resolve the PostgreSQL check first, then re-run this check.",
    };
  }

  const enabled = providers.filter((provider) => provider.enabled);
  if (enabled.length === 0) {
    return {
      status: "failed",
      explanation: "No enabled model providers are configured.",
      nextStep: "Add and enable at least one model provider in Model Settings.",
      details: { enabledCount: 0 },
    };
  }

  const verifyModels = input.verifyProviderModels ?? listProviderModels;
  const passed: string[] = [];
  const unavailable: string[] = [];
  const failures: Array<{ name: string; reason: string }> = [];

  for (const provider of enabled) {
    if (provider.apiFormat === "cloudflare-workers-ai") {
      if (input.cloudflareAiEnabled && input.hasAiBinding) {
        passed.push(provider.name);
      } else {
        unavailable.push(provider.name);
      }
      continue;
    }

    if (!provider.encryptedApiKey) {
      failures.push({ name: provider.name, reason: "missing saved API key" });
      continue;
    }

    let apiKey: string;
    try {
      apiKey = await decryptLlmApiKey({ getSecret: input.getSecret }, provider.encryptedApiKey);
    } catch (error) {
      const msg = error instanceof Error ? error.message : "";
      failures.push({
        name: provider.name,
        reason: msg.includes("LLM_CONFIG_ENCRYPTION_KEY")
          ? "LLM_CONFIG_ENCRYPTION_KEY is missing or invalid"
          : "could not decrypt saved API key",
      });
      continue;
    }

    if (provider.apiFormat === "vertex") {
      if (!provider.baseUrl?.trim()) {
        failures.push({ name: provider.name, reason: "missing Vertex AI base URL" });
        continue;
      }
      try {
        assertPublicBaseUrl(provider.baseUrl, "vertex");
        passed.push(provider.name);
      } catch {
        failures.push({ name: provider.name, reason: "invalid or non-public base URL" });
      }
      continue;
    }

    try {
      await verifyModels({
        apiFormat: provider.apiFormat,
        baseUrl: provider.baseUrl,
        apiKey,
      });
      passed.push(provider.name);
    } catch (error) {
      failures.push({
        name: provider.name,
        reason: classifyProviderVerificationError(error),
      });
    }
  }

  const details = {
    enabledCount: enabled.length,
    passedCount: passed.length,
    failedCount: failures.length,
    unavailableCount: unavailable.length,
  };

  if (failures.length > 0) {
    const summary = failures.map((f) => `${f.name} (${f.reason})`).join("; ");
    return {
      status: "failed",
      explanation: `Model provider check failed for: ${summary}.`,
      nextStep:
        "Update the failing provider API key in Model Settings or verify LLM_CONFIG_ENCRYPTION_KEY.",
      details,
    };
  }

  if (passed.length > 0) {
    const extra =
      unavailable.length > 0
        ? ` (${unavailable.join(", ")} unavailable in this runtime)`
        : "";
    return {
      status: "passed",
      explanation: `Verified credentials for enabled model provider(s): ${passed.join(", ")}${extra}.`,
      nextStep: "No action needed.",
      details,
    };
  }

  return {
    status: "unavailable",
    explanation: `Enabled model provider(s) (${unavailable.join(", ")}) cannot run in this runtime.`,
    nextStep:
      "Configure and enable an external provider (OpenAI, Anthropic, or Google Gemini) for this runtime.",
    details,
  };
}
