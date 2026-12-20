import type { LlmProviderSecret } from "@codraoss/schema";
import {
  assertPublicBaseUrl,
  decryptLlmApiKey,
  listProviderModels,
} from "@codraoss/models";
import type { PlatformPort, SetupCheckProbeResult } from "./ports";
import {
  classifyDbReadFailure,
  isTimeoutFailure,
  readHttpStatus,
  withCheckTimeout,
} from "./setup-checks-errors";

const DEFAULT_MODEL_DB_TIMEOUT_MS = 10_000;

function classifyProviderVerificationError(error: unknown): string {
  if (isTimeoutFailure(error)) return "request timed out";
  const status = readHttpStatus(error);
  if (status === 401 || status === 403) {
    return `authentication failed (HTTP ${status})`;
  }
  if (status !== undefined && status >= 500) {
    return `provider returned HTTP ${status}`;
  }
  if (status !== undefined) {
    return `provider request failed (HTTP ${status})`;
  }
  const message = error instanceof Error ? error.message : "";
  const structuredAuth = message.match(/failed with (401|403)\b/);
  if (structuredAuth) {
    return `authentication failed (HTTP ${structuredAuth[1]})`;
  }
  const lower = message.toLowerCase();
  if (lower.includes("base url") || lower.includes("https")) {
    return "invalid or non-public base URL";
  }
  return "credential verification failed";
}

type ProviderCheckOutcome =
  | { kind: "passed"; name: string }
  | { kind: "unavailable"; name: string }
  | { kind: "failed"; name: string; reason: string };

async function verifySingleProvider(
  provider: LlmProviderSecret,
  input: {
    getSecret: (key: string) => Promise<string | null>;
    cloudflareAiEnabled: boolean;
    hasAiBinding: boolean;
    verifyModels: typeof listProviderModels;
  },
): Promise<ProviderCheckOutcome> {
  if (provider.apiFormat === "cloudflare-workers-ai") {
    return input.cloudflareAiEnabled && input.hasAiBinding
      ? { kind: "passed", name: provider.name }
      : { kind: "unavailable", name: provider.name };
  }
  if (!provider.encryptedApiKey) {
    return { kind: "failed", name: provider.name, reason: "missing saved API key" };
  }

  let apiKey: string;
  try {
    apiKey = await decryptLlmApiKey({ getSecret: input.getSecret }, provider.encryptedApiKey);
  } catch (error) {
    const msg = error instanceof Error ? error.message : "";
    return {
      kind: "failed",
      name: provider.name,
      reason: msg.includes("LLM_CONFIG_ENCRYPTION_KEY")
        ? "LLM_CONFIG_ENCRYPTION_KEY is missing or invalid"
        : "could not decrypt saved API key",
    };
  }

  if (provider.apiFormat === "vertex") {
    if (!provider.baseUrl?.trim()) {
      return { kind: "failed", name: provider.name, reason: "missing Vertex AI base URL" };
    }
    try {
      assertPublicBaseUrl(provider.baseUrl, "vertex");
      return { kind: "passed", name: provider.name };
    } catch {
      return { kind: "failed", name: provider.name, reason: "invalid or non-public base URL" };
    }
  }

  try {
    await input.verifyModels({
      apiFormat: provider.apiFormat,
      baseUrl: provider.baseUrl,
      apiKey,
    });
    return { kind: "passed", name: provider.name };
  } catch (error) {
    return {
      kind: "failed",
      name: provider.name,
      reason: classifyProviderVerificationError(error),
    };
  }
}

export async function runModelProvidersCheck(input: {
  listProviderSecrets: () => Promise<LlmProviderSecret[]>;
  getSecret: (key: string) => Promise<string | null>;
  cloudflareAiEnabled: boolean;
  hasAiBinding: boolean;
  verifyProviderModels?: typeof listProviderModels;
  dbTimeoutMs?: number;
  logger?: PlatformPort["logger"];
}): Promise<SetupCheckProbeResult> {
  const dbTimeoutMs = input.dbTimeoutMs ?? DEFAULT_MODEL_DB_TIMEOUT_MS;
  let providers: LlmProviderSecret[];
  try {
    providers = await withCheckTimeout(input.listProviderSecrets, dbTimeoutMs);
  } catch (error) {
    const dbFailure = classifyDbReadFailure(
      error,
      "Cannot inspect model provider credentials",
      dbTimeoutMs,
    );
    input.logger?.warn("Setup check unavailable: model_providers", {
      error: error instanceof Error ? error.name : "unknown",
      ...(dbFailure.details.dbErrorCode ? { code: dbFailure.details.dbErrorCode } : {}),
    });
    return {
      status: "unavailable",
      explanation: dbFailure.explanation,
      nextStep: dbFailure.nextStep,
      details: dbFailure.details,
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
  const outcomes = await Promise.all(
    enabled.map((provider) =>
      verifySingleProvider(provider, {
        getSecret: input.getSecret,
        cloudflareAiEnabled: input.cloudflareAiEnabled,
        hasAiBinding: input.hasAiBinding,
        verifyModels,
      }),
    ),
  );

  const passed: string[] = [];
  const unavailable: string[] = [];
  const failures: Array<{ name: string; reason: string }> = [];
  for (const outcome of outcomes) {
    if (outcome.kind === "passed") passed.push(outcome.name);
    else if (outcome.kind === "unavailable") unavailable.push(outcome.name);
    else failures.push({ name: outcome.name, reason: outcome.reason });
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
