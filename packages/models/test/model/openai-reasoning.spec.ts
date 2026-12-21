import { afterEach, describe, expect, it, vi } from "vitest";
import { ModelProfileSchema, type ModelSamplingConfig } from "@codraoss/schema";
import {
  isOpenAIReasoningModel,
  reasoningEffortFor,
  reviewWithOpenAI,
} from "@codraoss/models/openai";
import { ModelRegistryService } from "../../src/registry/service";

describe("OpenAI reasoning and standard request handling", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const baseConfig = {
    apiKey: "test-api-key",
    baseUrl: "https://api.openai.com/v1",
    providerName: "OpenAI",
  };

  const input = {
    systemPrompt: "You are a strict code reviewer.",
    userPrompt: "Review the diff for correctness bugs.",
  };

  const reviewPayload = JSON.stringify({
    findings: [],
    overall_correctness: "patch is correct",
    overall_explanation: "No issues found.",
    overall_confidence_score: 0.95,
  });

  function okResponse() {
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: reviewPayload } }],
        usage: { prompt_tokens: 12, completion_tokens: 24 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }

  function stubProfile(
    model: string,
    sampling: Partial<ModelSamplingConfig> | undefined,
  ) {
    const profile = sampling
      ? ModelProfileSchema.parse({
          id: model,
          provider: "openai",
          displayName: model,
          sampling: { temperature: 0.7, ...sampling },
          prompts: {},
          schema: {},
          limits: {},
          verification: {},
        })
      : undefined;

    vi.spyOn(ModelRegistryService.getInstance(), "findProfile").mockReturnValue(
      profile,
    );
  }

  async function captureRequestBody(
    model: string,
    options: {
      sampling?: Partial<ModelSamplingConfig>;
      outputBudgetTokens?: number;
      baseUrl?: string;
    } = {},
  ): Promise<Record<string, unknown>> {
    if ("sampling" in options) {
      stubProfile(model, options.sampling);
    }

    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(okResponse());

    await reviewWithOpenAI(
      {
        ...baseConfig,
        ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
      },
      model,
      {
        ...input,
        ...(options.outputBudgetTokens !== undefined
          ? { outputBudgetTokens: options.outputBudgetTokens }
          : {}),
      },
    );

    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    return JSON.parse(String(init.body)) as Record<string, unknown>;
  }

  describe("isOpenAIReasoningModel", () => {
    it.each([
      "o1",
      "o1-mini",
      "o1-preview",
      "o3",
      "o3-mini",
      "o4-mini",
      "o9",
      "o3.5",
      "gpt-5",
      "gpt-5-mini",
      "gpt-5-nano",
      "gpt-5.1",
      "gpt-6",
      "gpt-6-preview",
      "gpt-6.2",
      "  O3-MINI  ",
      "GPT-6",
      "openai/o3-mini",
      "azure/gpt-5",
      "openrouter/openai/gpt-6",
      "ft:o4-mini:org:codra:abc123",
      "ft:openai/gpt-5:org:codra:xyz",
    ])("returns true for reasoning model %s", (model) => {
      expect(isOpenAIReasoningModel(model)).toBe(true);
    });

    it.each([
      "gpt-4o",
      "gpt-4o-mini",
      "gpt-4.1",
      "gpt-4-turbo",
      "gpt-3.5-turbo",
      "chatgpt-4o-latest",
      "gpt-5-chat",
      "gpt-5-chat-latest",
      "gpt-6-chat",
      "openai/gpt-5-chat-latest",
      "ft:gpt-5-chat:org:codra:abc",
      "o0",
      "o10",
      "o1x",
      "gpt-7",
      "gpt-50",
      "custom-model",
      "custom-reasoning",
      "deepseek-reasoning",
      "claude-3-5-sonnet",
      "gemini-2.5-flash",
      "",
    ])("returns false for non-reasoning or custom model %s", (model) => {
      expect(isOpenAIReasoningModel(model)).toBe(false);
    });
  });

  describe("reasoning model request payloads", () => {
    it.each(["o1", "o3", "o3-mini", "o4-mini", "gpt-5", "gpt-6"])(
      "uses developer role, max_completion_tokens, json_object, and omits temperature/max_tokens for %s",
      async (model) => {
        const body = await captureRequestBody(model, {
          sampling: { temperature: 0.4, topP: 0.9 },
        });

        expect(body.model).toBe(model);
        expect(body.max_completion_tokens).toBe(8192);
        expect(body).not.toHaveProperty("temperature");
        expect(body).not.toHaveProperty("max_tokens");
        expect(body).not.toHaveProperty("top_p");
        expect(body.response_format).toEqual({ type: "json_object" });

        const messages = body.messages as Array<{ role: string; content: string }>;
        expect(messages).toHaveLength(2);
        expect(messages[0]?.role).toBe("developer");
        expect(messages[0]?.content).toContain(input.systemPrompt);
        expect(messages[1]?.role).toBe("user");
        expect(messages[1]?.content).toContain(input.userPrompt);
      },
    );

    it("clamps reasoning output ceiling between default 8192 and max 16384", async () => {
      const belowFloor = await captureRequestBody("o3-mini", {
        outputBudgetTokens: 2048,
      });
      expect(belowFloor.max_completion_tokens).toBe(8192);
      vi.restoreAllMocks();

      const withinRange = await captureRequestBody("o3-mini", {
        outputBudgetTokens: 12000,
      });
      expect(withinRange.max_completion_tokens).toBe(12000);
      vi.restoreAllMocks();

      const aboveMax = await captureRequestBody("o3-mini", {
        outputBudgetTokens: 32000,
      });
      expect(aboveMax.max_completion_tokens).toBe(16384);
    });

    it.each(["o1-mini", "o1-preview", "o1-mini-2024-09-12", "openai/o1-preview"])(
      "keeps legacy single-user payload without response_format or reasoning_effort for %s",
      async (model) => {
        const body = await captureRequestBody(model, {
          sampling: { thinkingBudget: 20000 },
        });

        expect(body.max_completion_tokens).toBe(8192);
        expect(body).not.toHaveProperty("temperature");
        expect(body).not.toHaveProperty("max_tokens");
        expect(body).not.toHaveProperty("response_format");
        expect(body).not.toHaveProperty("reasoning_effort");

        const messages = body.messages as Array<{ role: string; content: string }>;
        expect(messages).toHaveLength(1);
        expect(messages[0]?.role).toBe("user");
        expect(messages[0]?.content).toContain(input.systemPrompt);
        expect(messages[0]?.content).toContain(input.userPrompt);
      },
    );
  });

  describe("standard model request payloads", () => {
    it.each(["gpt-4o", "gpt-4o-mini", "gpt-5-chat-latest", "custom-model"])(
      "uses system role, temperature, max_tokens, json_object, and omits max_completion_tokens for %s",
      async (model) => {
        const body = await captureRequestBody(model, { sampling: undefined });

        expect(body.model).toBe(model);
        expect(body.temperature).toBe(1.0);
        expect(body.max_tokens).toBe(4096);
        expect(body).not.toHaveProperty("max_completion_tokens");
        expect(body).not.toHaveProperty("reasoning_effort");
        expect(body.response_format).toEqual({ type: "json_object" });

        const messages = body.messages as Array<{ role: string; content: string }>;
        expect(messages).toHaveLength(2);
        expect(messages[0]?.role).toBe("system");
        expect(messages[0]?.content).toContain(input.systemPrompt);
        expect(messages[1]?.role).toBe("user");
        expect(messages[1]?.content).toContain(input.userPrompt);
      },
    );

    it("forwards profile sampling and clamps max_tokens between 4096 and 16384", async () => {
      const custom = await captureRequestBody("gpt-4o", {
        sampling: { temperature: 0.3, topP: 0.85, thinkingBudget: "high" },
        outputBudgetTokens: 10000,
      });

      expect(custom.temperature).toBe(0.3);
      expect(custom.top_p).toBe(0.85);
      expect(custom.max_tokens).toBe(10000);
      expect(custom).not.toHaveProperty("reasoning_effort");
      expect(custom).not.toHaveProperty("max_completion_tokens");
      expect(custom.response_format).toEqual({ type: "json_object" });
      vi.restoreAllMocks();

      const capped = await captureRequestBody("gpt-4o-mini", {
        sampling: undefined,
        outputBudgetTokens: 25000,
      });
      expect(capped.max_tokens).toBe(16384);
    });
  });

  describe("reasoningEffortFor and reasoning_effort payload mapping", () => {
    it.each<[ModelSamplingConfig["thinkingBudget"] | undefined, "low" | "medium" | "high"]>([
      [0, "low"],
      [1, "low"],
      [3000, "low"],
      [3001, "medium"],
      [6000, "medium"],
      [10000, "medium"],
      [10001, "high"],
      [50000, "high"],
      ["low", "low"],
      ["medium", "medium"],
      ["high", "high"],
    ])("maps thinkingBudget %s to %s", (budget, expected) => {
      expect(reasoningEffortFor(budget)).toBe(expected);
    });

    it.each([
      "off" as const,
      "auto" as const,
      undefined,
      -1,
      -100,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ])("omits reasoning effort for %s", (budget) => {
      expect(reasoningEffortFor(budget)).toBeUndefined();
    });

    it.each<[ModelSamplingConfig["thinkingBudget"], "low" | "medium" | "high"]>([
      [0, "low"],
      [3000, "low"],
      [3001, "medium"],
      [10000, "medium"],
      [10001, "high"],
      ["low", "low"],
      ["medium", "medium"],
      ["high", "high"],
    ])(
      "includes reasoning_effort when request uses budget %s",
      async (thinkingBudget, expected) => {
        const body = await captureRequestBody("o4-mini", {
          sampling: { thinkingBudget },
        });
        expect(body.reasoning_effort).toBe(expected);
        expect(body.response_format).toEqual({ type: "json_object" });
      },
    );

    it.each<[string, Partial<ModelSamplingConfig> | undefined]>([
      ["absent profile", undefined],
      ["off budget", { thinkingBudget: "off" }],
      ["auto budget", { thinkingBudget: "auto" }],
    ])("omits reasoning_effort from request body for %s", async (_label, sampling) => {
      const body = await captureRequestBody("gpt-6", { sampling });
      expect(body).not.toHaveProperty("reasoning_effort");
      expect(body.response_format).toEqual({ type: "json_object" });
    });

    it("omits reasoning_effort when a mocked profile carries an invalid negative or NaN budget", async () => {
      for (const invalidBudget of [-5, Number.NaN]) {
        vi.spyOn(ModelRegistryService.getInstance(), "findProfile").mockReturnValue({
          id: "o3",
          provider: "openai",
          displayName: "o3",
          sampling: {
            temperature: 0.7,
            thinkingBudget: invalidBudget as ModelSamplingConfig["thinkingBudget"],
          },
          prompts: { style: "calibrated", systemPromptAdditions: [], instructionFocus: [] },
          schema: { format: "strict_json_schema", flattenCodeLocation: false },
          limits: { maxConcurrentCalls: 3, rpmLimit: 15 },
          verification: {
            sensitivity: "strict",
            downgradeUnverifiedToP3: false,
            dropUndecidable: true,
            strictDiffOnly: true,
          },
          gates: {
            maxComments: 5,
            minSeverity: "P2",
            minConfidence: 0.7,
            suppressTestFiles: true,
          },
          topology: {
            mode: "unified",
            maxDiffLinesPerFile: 1000,
            maxDiffChars: 300000,
            jsonFirst: false,
            verifierFullContext: true,
          },
        });

        const fetchMock = vi
          .spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(okResponse());

        await reviewWithOpenAI(baseConfig, "o3", input);

        const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        expect(body).not.toHaveProperty("reasoning_effort");
        vi.restoreAllMocks();
      }
    });
  });
});
