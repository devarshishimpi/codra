import { logger } from "@codraoss/core/logger";
import { withTimeout } from "@codraoss/core/timeout";
import {
  ProviderRequestError,
  providerErrorMessage,
  jsonOnlyPrompts,
  type ModelResponse,
} from "../types";
import type { ModelSamplingConfig } from "@codraoss/schema";
import { assertPublicBaseUrl } from "../url-guard";
import { MODEL_TIMEOUT_MAX_MS, resolveOutputTokenCeiling } from "../limits";
import { profileSampling } from "./profile-sampling";

const OPENAI_TIMEOUT_MS = MODEL_TIMEOUT_MAX_MS;
const OPENAI_DEFAULT_OUTPUT_TOKENS = 4096;
const OPENAI_REASONING_DEFAULT_OUTPUT_TOKENS = 8192;
const OPENAI_MAX_OUTPUT_TOKENS = 16_384;

export interface OpenAIResponse {
  choices?: Array<{
    finish_reason?: string | null;
    message?: {
      content?: string | Array<{ text?: string; type?: string }>;
      reasoning_content?: string;
    };
  }>;
  output_text?: string;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    input_tokens?: number;
    output_tokens?: number;
  };
}

function normalizeOpenAiModelId(model: string): string {
  let normalized = model.trim().toLowerCase();
  if (normalized.startsWith("ft:")) {
    normalized = normalized.slice(3).split(":")[0] ?? normalized;
  }
  const slashIdx = normalized.lastIndexOf("/");
  if (slashIdx !== -1) {
    normalized = normalized.slice(slashIdx + 1);
  }
  return normalized;
}

export function isOpenAIReasoningModel(model: string): boolean {
  const base = normalizeOpenAiModelId(model);
  if (/^o[1-9](?:$|[-.])/.test(base)) {
    return true;
  }
  if (/^gpt-[56](?:$|[-.])/.test(base) && !base.includes("-chat")) {
    return true;
  }
  return false;
}

export type OpenAIReasoningEffort = "low" | "medium" | "high";

/**
 * Maps a profile's thinking budget to OpenAI's `reasoning_effort`. Numbers above 10000 tokens are
 * "high", above 3000 "medium", anything else "low"; "low", "medium" and "high" pass through. "off",
 * "auto", invalid numbers, and no budget return undefined, so the parameter is left out.
 */
export function reasoningEffortFor(
  thinkingBudget: ModelSamplingConfig["thinkingBudget"] | undefined,
): OpenAIReasoningEffort | undefined {
  if (typeof thinkingBudget === "number") {
    if (!Number.isFinite(thinkingBudget) || thinkingBudget < 0) {
      return undefined;
    }
    return thinkingBudget > 10000
      ? "high"
      : thinkingBudget > 3000
        ? "medium"
        : "low";
  }
  if (
    thinkingBudget === "low" ||
    thinkingBudget === "medium" ||
    thinkingBudget === "high"
  ) {
    return thinkingBudget;
  }
  return undefined;
}

function isEndpointDomain(baseUrl: string, domains: string[]): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return domains.some(
      (domain) => host === domain.toLowerCase() || host.endsWith(`.${domain.toLowerCase()}`),
    );
  } catch {
    return false;
  }
}

function resolveOpenAiEndpointTemperature(baseUrl: string, model: string): number {
  const lowerModel = model.toLowerCase();

  // Mistral AI native scale: 0.0 to 1.5. Midpoint is 0.75.
  if (
    isEndpointDomain(baseUrl, ["mistral.ai"]) ||
    lowerModel.includes("codestral") ||
    lowerModel.includes("ministral")
  ) {
    return 0.75;
  }

  // NVIDIA NIM / Build native scale: 0.0 to 1.0. Midpoint is 0.5.
  if (isEndpointDomain(baseUrl, ["nvidia.com"])) {
    return 0.5;
  }

  // Z.ai / GLM native scale: 0.0 to 1.0. Midpoint is 0.5.
  if (isEndpointDomain(baseUrl, ["z.ai", "bigmodel.cn"])) {
    return 0.5;
  }

  // Standard OpenAI / Azure 0.0 to 2.0 scale. Official midpoint is 1.0.
  return 1.0;
}

function extractOpenAiText(data: OpenAIResponse) {
  const choice = data?.choices?.[0];
  const messageContent = choice?.message?.content;
  if (typeof messageContent === "string" && messageContent.trim()) {
    return messageContent.trim();
  }
  if (Array.isArray(messageContent)) {
    const text = messageContent
      .filter((part) => part?.type === "text" || typeof part?.text === "string")
      .map((part) => (typeof part?.text === "string" ? part.text : ""))
      .join("")
      .trim();
    if (text) return text;
  }
  const outputText = data?.output_text;
  if (typeof outputText === "string") return outputText.trim();
  return "";
}

export async function reviewWithOpenAI(
  config: {
    apiKey: string | null;
    baseUrl: string;
    providerName: string;
    timeoutMs?: number;
  },
  model: string,
  input: {
    systemPrompt: string;
    userPrompt: string;
    outputBudgetTokens?: number;
  },
  tracker?: { incrementSubrequests(count?: number): void },
): Promise<ModelResponse> {
  logger.info(`Calling OpenAI-format model: ${model}`);
  const timeoutMs = config.timeoutMs ?? OPENAI_TIMEOUT_MS;
  const baseModel = normalizeOpenAiModelId(model);
  const isReasoning = isOpenAIReasoningModel(model);
  const outputCeiling = resolveOutputTokenCeiling(
    input.outputBudgetTokens,
    OPENAI_MAX_OUTPUT_TOKENS,
    isReasoning
      ? OPENAI_REASONING_DEFAULT_OUTPUT_TOKENS
      : OPENAI_DEFAULT_OUTPUT_TOKENS,
  );

  assertPublicBaseUrl(config.baseUrl, config.providerName);
  const prompts = jsonOnlyPrompts(input);

  let baseUrl = config.baseUrl;
  while (baseUrl.endsWith("/")) {
    baseUrl = baseUrl.slice(0, -1);
  }
  const url = `${baseUrl}/chat/completions`;
  // The model's registered profile sets sampling; without one, the endpoint's own midpoint.
  const sampling = profileSampling(model);
  const temperature =
    sampling?.temperature ?? resolveOpenAiEndpointTemperature(baseUrl, model);

  const lowerModel = model.toLowerCase();
  const isNvidia = isEndpointDomain(baseUrl, ["nvidia.com"]);
  const isZai = isEndpointDomain(baseUrl, ["z.ai", "bigmodel.cn"]);

  const effectiveCeiling =
    isNvidia || lowerModel.includes("nemotron")
      ? Math.max(outputCeiling, 2048)
      : outputCeiling;

  // Legacy o1-mini and o1-preview reject `developer`/`system` roles, `reasoning_effort`, and `response_format`.
  const isLegacyO1 =
    baseModel === "o1-mini" ||
    baseModel.startsWith("o1-mini-") ||
    baseModel === "o1-preview" ||
    baseModel.startsWith("o1-preview-");
  const supportsReasoningEffort = isReasoning && !isLegacyO1;
  const reasoningEffort = supportsReasoningEffort
    ? reasoningEffortFor(sampling?.thinkingBudget)
    : undefined;

  const messages = isLegacyO1
    ? [{ role: "user", content: `${prompts.system}\n\n${prompts.user}` }]
    : [
        { role: isReasoning ? "developer" : "system", content: prompts.system },
        { role: "user", content: prompts.user },
      ];

  const bodyPayload: Record<string, unknown> = {
    model,
    messages,
    ...(isReasoning
      ? { max_completion_tokens: effectiveCeiling }
      : { temperature, max_tokens: effectiveCeiling }),
    ...(sampling?.topP !== undefined && !isReasoning ? { top_p: sampling.topP } : {}),
    ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
    ...(!isLegacyO1 ? { response_format: { type: "json_object" } } : {}),
  };

  if (isZai) {
    bodyPayload.thinking = { type: "disabled" };
  }
  // A profile with thinking off: Step-5 takes the same switch as GLM, and NVIDIA serves Nemotron 3.5's
  // reasoning toggle only through the chat template (left on, it can spend every token thinking).
  if (sampling?.thinkingBudget === "off") {
    if (lowerModel.includes("step-5")) bodyPayload.thinking = { type: "disabled" };
    if (lowerModel.includes("nemotron-3.5")) {
      bodyPayload.chat_template_kwargs = { enable_thinking: false };
    }
  }

  const maxRetries = 2;
  let lastError: Error | null = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (attempt > 0) {
      const backoffMs = 1500 * attempt + Math.floor(Math.random() * 500);
      await new Promise((r) => setTimeout(r, backoffMs));
    }

    if (tracker) tracker.incrementSubrequests(1);
    try {
      const response = await withTimeout("OpenAI API", timeoutMs, (signal) =>
        fetch(url, {
          method: "POST",
          signal,
          headers: {
            "content-type": "application/json",
            ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}),
          },
          body: JSON.stringify(bodyPayload),
        }),
      );

      if (response.status === 429 || response.status === 503) {
        const errorText = await response.text();
        lastError = new ProviderRequestError(
          config.providerName,
          response.status,
          providerErrorMessage(errorText),
        );
        if (attempt < maxRetries) {
          logger.warn(`OpenAI provider ${config.providerName} returned ${response.status}; retrying (attempt ${attempt + 1}/${maxRetries})...`);
          continue;
        }
        throw lastError;
      }

      if (!response.ok) {
        const errorText = await response.text();
        throw new ProviderRequestError(
          config.providerName,
          response.status,
          providerErrorMessage(errorText),
        );
      }

      const data = (await response.json()) as OpenAIResponse;
      const rawText = extractOpenAiText(data);
      if (!rawText) {
        const choice = data?.choices?.[0];
        const finishReason = choice?.finish_reason;
        const hasReasoningOnly =
          typeof choice?.message?.reasoning_content === "string" &&
          choice.message.reasoning_content.trim().length > 0;
        if (hasReasoningOnly) {
          throw new Error(
            `OpenAI provider returned a reasoning-only response${finishReason ? ` (finish_reason=${finishReason})` : ""}.`,
          );
        }
        if (finishReason) {
          throw new Error(
            `OpenAI provider returned an empty response (finish_reason=${finishReason}).`,
          );
        }
        throw new Error("OpenAI provider returned an empty response.");
      }

      return {
        rawText,
        inputTokens: data?.usage?.prompt_tokens ?? data?.usage?.input_tokens ?? 0,
        outputTokens:
          data?.usage?.completion_tokens ?? data?.usage?.output_tokens ?? 0,
        modelUsed: model,
        provider: config.providerName,
      };
    } catch (e: unknown) {
      if (attempt < maxRetries && (e instanceof TypeError || (e instanceof Error && e.message.includes("fetch failed")))) {
        lastError = e instanceof Error ? e : new Error(String(e));
        continue;
      }
      throw e;
    }
  }

  throw lastError ?? new Error("OpenAI request failed after retries.");
}

/** @deprecated Use {@link reviewWithOpenAI} instead. */
export const callOpenAi = reviewWithOpenAI;

