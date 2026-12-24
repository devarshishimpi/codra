import { afterEach, describe, expect, it, vi } from "vitest";
import { ModelProfileSchema, type ModelSamplingConfig } from "@codraoss/schema";
import { ModelRegistryService } from "../../src/registry/service";
import {
  isOpenAIReasoningModel,
  reasoningEffortFor,
  reviewWithOpenAI,
  callOpenAi,
} from "../../src/providers/openai";

describe("OpenAI provider adapter", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const input = {
    systemPrompt: "You are a code reviewer.",
    userPrompt: "Review this pull request diff.",
  };

  const dummyReviewResponse = JSON.stringify({
    choices: [
      {
        message: {
          content:
            '{"findings":[],"overall_correctness":"patch is correct","overall_explanation":"ok","overall_confidence_score":0.9}',
        },
      },
    ],
    usage: {
      prompt_tokens: 15,
      completion_tokens: 25,
    },
  });

  function mockOpenAiResponse() {
    return new Response(dummyReviewResponse, {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }

  const getRequestBody = (fetchMock: {
    mock: { calls: unknown[][] };
  }): Record<string, unknown> => {
    const calls = fetchMock.mock.calls;
    const callArgs = calls[calls.length - 1];
    const init = callArgs[1] as RequestInit;
    return JSON.parse(String(init.body));
  };

  describe("isOpenAIReasoningModel", () => {
    it("returns true for OpenAI reasoning models including gpt-5, gateway prefixes, and fine-tunes", () => {
      const reasoningModels = [
        "o1", "o1-mini", "o1-preview", "o3", "o3-mini", "o4-mini", "o9", "o3.5",
        "gpt-5", "gpt-5-mini", "gpt-5-nano", "gpt-5.1", "gpt-6", "gpt-6-preview",
        "gpt-6.2", "openai/o3-mini", "azure/gpt-5", "openrouter/openai/gpt-6",
        "ft:o4-mini:org:name:abc", "ft:openai/gpt-5:org:codra:xyz",
        "  O1  ", "O3-MINI", "GPT-6-TURBO",
      ];

      for (const model of reasoningModels) {
        expect(
          isOpenAIReasoningModel(model),
          `expected ${model} to be recognized as reasoning model`,
        ).toBe(true);
      }
    });

    it("returns false for standard, chat, and non-OpenAI reasoning models", () => {
      const nonReasoningModels = [
        "gpt-4o", "gpt-4o-mini", "gpt-4.1", "gpt-5-chat", "gpt-5-chat-latest",
        "gpt-6-chat", "openai/gpt-5-chat-latest", "ft:gpt-5-chat:org:codra:abc",
        "gpt-4-turbo", "gpt-3.5-turbo", "chatgpt-4o-latest", "o0", "o10", "o1x",
        "gpt-7", "gpt-50", "claude-3-5-sonnet", "gemini-2.5-flash",
        "custom-model", "custom-reasoning", "deepseek-reasoning", "CUSTOM-MODEL-REASONING", "",
      ];

      for (const model of nonReasoningModels) {
        expect(
          isOpenAIReasoningModel(model),
          `expected ${model} not to be recognized as reasoning model`,
        ).toBe(false);
      }
    });
  });

  describe("callOpenAi request body construction", () => {
    it("constructs payload correctly for reasoning models (e.g. o1)", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockOpenAiResponse());

      await callOpenAi(
        {
          apiKey: "test-api-key",
          baseUrl: "https://api.openai.com/v1",
          providerName: "OpenAI",
        },
        "o1",
        input,
      );

      const body = getRequestBody(fetchSpy);

      expect(body.model).toBe("o1");
      // Uses role: "developer" instead of "system"
      const messages = body.messages as Array<{ role: string; content: string }>;
      expect(messages).toHaveLength(2);
      expect(messages[0].role).toBe("developer");
      expect(messages[0].content).toContain("You are a code reviewer.");
      expect(messages[1].role).toBe("user");
      expect(messages[1].content).toContain("Review this pull request diff.");

      // Uses max_completion_tokens
      expect(body.max_completion_tokens).toBeDefined();
      expect(typeof body.max_completion_tokens).toBe("number");
      // Does not send temperature, max_tokens, or top_p
      expect(body.temperature).toBeUndefined();
      expect(body.max_tokens).toBeUndefined();
      expect(body.top_p).toBeUndefined();
      // Keeps JSON object response format
      expect(body.response_format).toEqual({ type: "json_object" });
    });

    it("constructs payload correctly for o3-mini, o4-mini, and gpt-6 reasoning models", async () => {
      for (const model of ["o3-mini", "o4-mini", "gpt-6"]) {
        const fetchSpy = vi
          .spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(mockOpenAiResponse());

        await callOpenAi(
          {
            apiKey: "test-api-key",
            baseUrl: "https://api.openai.com/v1",
            providerName: "OpenAI",
          },
          model,
          input,
        );

        const body = getRequestBody(fetchSpy);

        expect(body.model).toBe(model);
        const messages = body.messages as Array<{ role: string; content: string }>;
        expect(messages[0].role).toBe("developer");
        expect(messages[0].content).toContain("You are a code reviewer.");
        expect(messages[1].role).toBe("user");
        expect(messages[1].content).toContain("Review this pull request diff.");
        expect(body.max_completion_tokens).toBeDefined();
        expect(body.temperature).toBeUndefined();
        expect(body.max_tokens).toBeUndefined();
        expect(body.top_p).toBeUndefined();
        vi.restoreAllMocks();
      }
    });

    it("constructs payload correctly for standard non-reasoning models (e.g. gpt-4o)", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockOpenAiResponse());

      await callOpenAi(
        {
          apiKey: "test-api-key",
          baseUrl: "https://api.openai.com/v1",
          providerName: "OpenAI",
        },
        "gpt-4o",
        input,
      );

      const body = getRequestBody(fetchSpy);

      expect(body.model).toBe("gpt-4o");
      // Uses role: "system"
      const messages = body.messages as Array<{ role: string; content: string }>;
      expect(messages).toHaveLength(2);
      expect(messages[0].role).toBe("system");
      expect(messages[0].content).toContain("You are a code reviewer.");
      expect(messages[1].role).toBe("user");
      expect(messages[1].content).toContain("Review this pull request diff.");

      // Uses max_tokens and temperature
      expect(body.max_tokens).toBeDefined();
      expect(typeof body.max_tokens).toBe("number");
      expect(body.temperature).toBeDefined();
      expect(typeof body.temperature).toBe("number");
      // Does not send max_completion_tokens
      expect(body.max_completion_tokens).toBeUndefined();
      expect(body.response_format).toEqual({ type: "json_object" });
    });

    it("constructs legacy user-only payload without response_format for o1-mini and o1-preview variants including fine-tunes", async () => {
      for (const model of ["o1-mini", "o1-preview", "o1-mini-2024-09-12", "openai/o1-mini", "openai/o1-preview", "ft:o1-mini:org:codra:abc123"]) {
        vi.spyOn(ModelRegistryService.getInstance(), "findProfile").mockReturnValue(undefined);
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockOpenAiResponse());
        await reviewWithOpenAI({ apiKey: "test-api-key", baseUrl: "https://api.openai.com/v1", providerName: "OpenAI" }, model, input);
        const body = getRequestBody(fetchSpy);
        expect(body.model).toBe(model);
        expect(body.max_completion_tokens).toBe(8192);
        expect(body.temperature).toBeUndefined();
        expect(body.max_tokens).toBeUndefined();
        expect(body.response_format).toBeUndefined();
        expect(body.reasoning_effort).toBeUndefined();
        const messages = body.messages as Array<{ role: string; content: string }>;
        expect(messages).toHaveLength(1);
        expect(messages[0].role).toBe("user");
        expect(messages[0].content).toContain("You are a code reviewer.");
        expect(messages[0].content).toContain("Review this pull request diff.");
        vi.restoreAllMocks();
      }
    });

    it("clamps outputBudgetTokens and falls back cleanly on zero or non-finite values", async () => {
      const cases = [
        ["o3-mini", 2048, "max_completion_tokens", 8192],
        ["o3-mini", 12000, "max_completion_tokens", 12000],
        ["o3-mini", 32000, "max_completion_tokens", 16384],
        ["o3-mini", 0, "max_completion_tokens", 8192],
        ["o3-mini", Number.NaN, "max_completion_tokens", 8192],
        ["gpt-4o", 10000, "max_tokens", 10000],
        ["gpt-4o-mini", 25000, "max_tokens", 16384],
        ["gpt-4o-mini", 0, "max_tokens", 4096],
        ["gpt-4o-mini", Number.POSITIVE_INFINITY, "max_tokens", 4096],
      ] as const;
      for (const [model, outputBudgetTokens, field, expected] of cases) {
        vi.spyOn(ModelRegistryService.getInstance(), "findProfile").mockReturnValue(undefined);
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockOpenAiResponse());
        await reviewWithOpenAI({ apiKey: "test-api-key", baseUrl: "https://api.openai.com/v1", providerName: "OpenAI" }, model, { ...input, outputBudgetTokens });
        expect(getRequestBody(fetchSpy)[field]).toBe(expected);
        vi.restoreAllMocks();
      }
    });

    it("rejects reasoning-only and truncated length responses instead of returning reasoning prose", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: "length",
                message: {
                  content: "",
                  reasoning_content: "Let me think step by step...",
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );

      await expect(
        reviewWithOpenAI(
          {
            apiKey: "test-api-key",
            baseUrl: "https://api.openai.com/v1",
            providerName: "OpenAI",
          },
          "o3-mini",
          input,
        ),
      ).rejects.toThrow(/reasoning-only response.*finish_reason=length/i);
    });
  });

  describe("reasoning_effort from profile thinkingBudget", () => {
    function stubProfile(
      model: string,
      thinkingBudget?: ModelSamplingConfig["thinkingBudget"],
    ) {
      const profile =
        thinkingBudget === undefined
          ? undefined
          : ModelProfileSchema.parse({
              id: model,
              provider: "openai",
              displayName: model,
              sampling: { temperature: 0.7, thinkingBudget },
              prompts: {},
              schema: {},
              limits: {},
              verification: {},
            });

      vi.spyOn(ModelRegistryService.getInstance(), "findProfile").mockReturnValue(
        profile,
      );
    }

    async function requestBodyFor(
      model: string,
      thinkingBudget?: ModelSamplingConfig["thinkingBudget"],
    ) {
      stubProfile(model, thinkingBudget);
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockOpenAiResponse());

      try {
        await callOpenAi(
          {
            apiKey: "test-api-key",
            baseUrl: "https://api.openai.com/v1",
            providerName: "OpenAI",
          },
          model,
          input,
        );

        return getRequestBody(fetchSpy);
      } finally {
        vi.restoreAllMocks();
      }
    }

    it("maps numeric budgets at the 3000 and 10000 boundaries", () => {
      expect(reasoningEffortFor(0)).toBe("low");
      expect(reasoningEffortFor(3000)).toBe("low");
      expect(reasoningEffortFor(3001)).toBe("medium");
      expect(reasoningEffortFor(10000)).toBe("medium");
      expect(reasoningEffortFor(10001)).toBe("high");
    });

    it("passes low, medium, and high through and ignores off, auto, undefined, and invalid numbers", () => {
      expect(reasoningEffortFor("low")).toBe("low");
      expect(reasoningEffortFor("medium")).toBe("medium");
      expect(reasoningEffortFor("high")).toBe("high");
      expect(reasoningEffortFor("off")).toBeUndefined();
      expect(reasoningEffortFor("auto")).toBeUndefined();
      expect(reasoningEffortFor(undefined)).toBeUndefined();
      expect(reasoningEffortFor(-1)).toBeUndefined();
      expect(reasoningEffortFor(Number.NaN)).toBeUndefined();
      expect(reasoningEffortFor(Number.POSITIVE_INFINITY)).toBeUndefined();
    });

    it("sends reasoning_effort for supported reasoning models with numeric budgets including 0", async () => {
      expect((await requestBodyFor("o3-mini", 20000)).reasoning_effort).toBe("high");
      expect((await requestBodyFor("o4-mini", 5000)).reasoning_effort).toBe("medium");
      expect((await requestBodyFor("o3", 1000)).reasoning_effort).toBe("low");
      expect((await requestBodyFor("o3", 0)).reasoning_effort).toBe("low");
    });

    it("parses and passes through low, medium, and high string budgets via ModelProfileSchema", async () => {
      expect((await requestBodyFor("gpt-6", "low")).reasoning_effort).toBe("low");
      expect((await requestBodyFor("gpt-6", "medium")).reasoning_effort).toBe("medium");
      expect((await requestBodyFor("gpt-6", "high")).reasoning_effort).toBe("high");
    });

    it("omits reasoning_effort when unconfigured, off, auto, or invalid and avoids provider-specific thinking toggles on OpenAI", async () => {
      expect(await requestBodyFor("o3")).not.toHaveProperty("reasoning_effort");
      expect(await requestBodyFor("o3", "auto")).not.toHaveProperty("reasoning_effort");

      const offBody = await requestBodyFor("o3", "off");
      expect(offBody).not.toHaveProperty("reasoning_effort");
      expect(offBody).not.toHaveProperty("thinking");
      expect(offBody).not.toHaveProperty("chat_template_kwargs");

      for (const invalidBudget of [-5, Number.NaN]) {
        const baseProfile = ModelProfileSchema.parse({
          id: "o3", provider: "openai", displayName: "o3",
          sampling: { temperature: 0.7 }, prompts: {}, schema: {}, limits: {}, verification: {},
        });
        vi.spyOn(ModelRegistryService.getInstance(), "findProfile").mockReturnValue({
          ...baseProfile,
          sampling: { ...baseProfile.sampling, thinkingBudget: invalidBudget as ModelSamplingConfig["thinkingBudget"] },
        });
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockOpenAiResponse());
        await reviewWithOpenAI({ apiKey: "test-api-key", baseUrl: "https://api.openai.com/v1", providerName: "OpenAI" }, "o3", input);
        expect(getRequestBody(fetchSpy)).not.toHaveProperty("reasoning_effort");
        vi.restoreAllMocks();
      }
    });

    it("does not send reasoning_effort to standard models or legacy o1-mini/o1-preview", async () => {
      expect(await requestBodyFor("gpt-4o", 20000)).not.toHaveProperty("reasoning_effort");
      expect(await requestBodyFor("gpt-4o", "high")).not.toHaveProperty("reasoning_effort");
      expect(await requestBodyFor("o1-mini", 20000)).not.toHaveProperty("reasoning_effort");
      expect(await requestBodyFor("o1-preview", "high")).not.toHaveProperty("reasoning_effort");
    });

    it("strips mocked topP on reasoning models while sending it on standard models", async () => {
      const makeProfile = (model: string) =>
        ModelProfileSchema.parse({
          id: model,
          provider: "openai",
          displayName: model,
          sampling: { temperature: 0.5, topP: 0.85 },
          prompts: {},
          schema: {},
          limits: {},
          verification: {},
        });

      vi.spyOn(ModelRegistryService.getInstance(), "findProfile").mockReturnValue(
        makeProfile("o3-mini"),
      );
      let fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockOpenAiResponse());
      await reviewWithOpenAI(
        { apiKey: "k", baseUrl: "https://api.openai.com/v1", providerName: "OpenAI" },
        "o3-mini",
        input,
      );
      expect(getRequestBody(fetchSpy).top_p).toBeUndefined();
      vi.restoreAllMocks();

      vi.spyOn(ModelRegistryService.getInstance(), "findProfile").mockReturnValue(
        makeProfile("gpt-4o"),
      );
      fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(mockOpenAiResponse());
      await reviewWithOpenAI(
        { apiKey: "k", baseUrl: "https://api.openai.com/v1", providerName: "OpenAI" },
        "gpt-4o",
        input,
      );
      expect(getRequestBody(fetchSpy).top_p).toBe(0.85);
    });
  });
});
