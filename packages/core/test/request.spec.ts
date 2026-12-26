import { describe, expect, it } from "vitest";
import { defaultRepoConfig, type ParsedReviewComment } from "@codraoss/schema";
import { extractReviewRequest } from "../src/review/request";
import { buildBatchReviewPrompts, buildFileReviewPrompts } from "../src/prompts/file-review";
import { applyFindingGates } from "../src/review/gate-pipeline";
import { createInMemoryRuntime } from "./in-memory";

describe("extractReviewRequest mention hardening", () => {
  const baseCommentPayload = {
    action: "created" as const,
    installationId: "123",
    repository: { owner: "acme", name: "widgets" },
    issue: { number: 7, isChangeRequest: true },
  };

  it("ignores bot comments and self-mentions to prevent trigger loops", () => {
    expect(
      extractReviewRequest({
        eventName: "comment",
        payload: {
          ...baseCommentPayload,
          comment: { body: "@codra review", author: "some-bot[bot]", isBot: true },
        },
        botUsername: "codra-app",
        config: defaultRepoConfig,
      }),
    ).toBeNull();

    expect(
      extractReviewRequest({
        eventName: "comment",
        payload: {
          ...baseCommentPayload,
          comment: { body: "@codra review", author: "codra-app" },
        },
        botUsername: "codra-app",
        config: defaultRepoConfig,
      }),
    ).toBeNull();
  });

  it("matches case-insensitively with token boundaries and ignores code blocks, quotes, emails, and bare mentions", () => {
    const cases: Array<{ body: string; expected: boolean }> = [
      { body: "@Codra Review please", expected: true },
      { body: "Please run @CODRA-APP", expected: true },
      { body: "Hey @my-codra-bot review", expected: true },
      { body: "Thanks @my-codra-bot!", expected: false },
      { body: "Ping @codra-bot review", expected: false },
      { body: "Contact user@codra.dev", expected: false },
      { body: "```\n@codra review\n```", expected: false },
      { body: "Run `@codra review` to trigger", expected: false },
      { body: "> @codra review\nLooks fine", expected: false },
    ];

    for (const testCase of cases) {
      const req = extractReviewRequest({
        eventName: "comment",
        payload: {
          ...baseCommentPayload,
          comment: { body: testCase.body, author: "human-dev", isBot: false },
        },
        botUsername: "my-codra-bot",
        config: defaultRepoConfig,
      });
      expect(Boolean(req), `body=${JSON.stringify(testCase.body)}`).toBe(testCase.expected);
    }
  });

  it("respects custom mention_trigger without falling back to @codra review", () => {
    const customConfig = {
      ...defaultRepoConfig,
      review: { ...defaultRepoConfig.review, mention_trigger: "!please-review" },
    };

    expect(
      extractReviewRequest({
        eventName: "comment",
        payload: {
          ...baseCommentPayload,
          comment: { body: "@codra review", author: "human-dev", isBot: false },
        },
        botUsername: "codra-app",
        config: customConfig,
      }),
    ).toBeNull();

    expect(
      extractReviewRequest({
        eventName: "comment",
        payload: {
          ...baseCommentPayload,
          comment: { body: "!please-review", author: "human-dev", isBot: false },
        },
        botUsername: "codra-app",
        config: customConfig,
      })?.trigger,
    ).toBe("mention");
  });

  it("extracts focused review category and rejects incomplete or invalid review commands", () => {
    const focused = extractReviewRequest({
      eventName: "comment",
      payload: {
        ...baseCommentPayload,
        comment: {
          body: "@codra-app review focus SECURITY",
          author: "human-dev",
          isBot: false,
        },
      },
      botUsername: "codra-app",
      config: defaultRepoConfig,
    });
    expect(focused?.trigger).toBe("mention");
    expect(focused?.focus).toEqual(["security"]);

    const fullReview = extractReviewRequest({
      eventName: "comment",
      payload: {
        ...baseCommentPayload,
        comment: { body: "@codra-app review", author: "human-dev", isBot: false },
      },
      botUsername: "codra-app",
      config: defaultRepoConfig,
    });
    expect(fullReview?.trigger).toBe("mention");
    expect(fullReview?.focus).toBeUndefined();

    const customConfig = {
      ...defaultRepoConfig,
      review: { ...defaultRepoConfig.review, mention_trigger: "!review-bot" },
    };
    const customFocused = extractReviewRequest({
      eventName: "comment",
      payload: {
        ...baseCommentPayload,
        comment: {
          body: "!review-bot review focus performance",
          author: "human-dev",
          isBot: false,
        },
      },
      botUsername: "codra-app",
      config: customConfig,
    });
    expect(customFocused?.focus).toEqual(["performance"]);

    for (const body of [
      "@codra-app review focus",
      "@codra-app review focus style",
      "@codra-app review unknown",
      "```\n@codra-app review focus security\n```",
      "> @codra-app review focus security",
    ]) {
      expect(
        extractReviewRequest({
          eventName: "comment",
          payload: {
            ...baseCommentPayload,
            comment: { body, author: "human-dev", isBot: false },
          },
          botUsername: "codra-app",
          config: defaultRepoConfig,
        }),
        `body=${JSON.stringify(body)}`,
      ).toBeNull();
    }
  });
});

describe("review.focus prompt and gate wiring", () => {
  const sampleFile = {
    path: "src/auth.ts",
    previousPath: null,
    status: "modified" as const,
    isBinary: false,
    isNew: false,
    isDeleted: false,
    isTruncated: false,
    originalLineCount: 3,
    lineCount: 3,
    additions: 1,
    deletions: 0,
    patch: "+const q = `SELECT * FROM u WHERE id = ${id}`;",
    hunks: [
      {
        header: "@@ -1,2 +1,3 @@",
        lines: [{ kind: "add" as const, oldLineNumber: undefined, newLineNumber: 2, position: 1, content: "const q = `SELECT * FROM u WHERE id = ${id}`;" }],
      },
    ],
  };

  it("includes focused category directive only when review.focus is a strict subset", () => {
    const defaultPrompt = buildFileReviewPrompts({
      file: sampleFile, prTitle: "Auth", prDescription: null, config: defaultRepoConfig.review,
    });
    expect(defaultPrompt.userPrompt).not.toContain("Focused review categories:");

    const focusedConfig = { ...defaultRepoConfig.review, focus: ["security" as const] };
    const focusedPrompt = buildFileReviewPrompts({
      file: sampleFile, prTitle: "Auth", prDescription: null, config: focusedConfig,
    });
    expect(focusedPrompt.userPrompt).toContain("Focused review categories: security.");

    const focusedBatch = buildBatchReviewPrompts({
      files: [sampleFile], prTitle: "Auth", prDescription: null, config: focusedConfig,
    });
    expect(focusedBatch.userPrompt).toContain("Focused review categories: security.");
  });

  it("filters off-category findings in applyFindingGates when focus is restricted", async () => {
    const { runtime, recorded } = createInMemoryRuntime();
    const job = [...recorded.jobs.values()][0]!;
    const comments: ParsedReviewComment[] = [
      { path: "src/auth.ts", line: 2, severity: "P1", category: "quality", claimType: "sql_injection", title: "SQLi", body: "SQL injection", evidence: "const q", fingerprint: "fp-sec" },
      { path: "src/auth.ts", line: 2, severity: "P1", category: "bugs", claimType: "missing_await", title: "Missing await", body: "Missing await", evidence: "const q", fingerprint: "fp-bug" },
      { path: "src/auth.ts", line: 2, severity: "P1", category: "security", claimType: "other", title: "Auth bypass", body: "Bypass", evidence: "const q", fingerprint: "fp-sec2" },
    ];
    const focusedRepoConfig = { ...defaultRepoConfig, review: { ...defaultRepoConfig.review, focus: ["security" as const], min_confidence: 0 } };
    const result = await applyFindingGates({
      env: runtime,
      job,
      config: focusedRepoConfig,
      files: [sampleFile],
      model: { verifyFindings: async () => ({ rawText: '{"verdicts":[]}', inputTokens: 0, outputTokens: 0, modelUsed: "test", provider: "test" }) },
      effectiveMaxComments: 10,
      reviewedComments: comments,
      reviews: [],
    });
    expect(result.finalComments.map((c) => c.fingerprint).sort()).toEqual(["fp-sec", "fp-sec2"]);
  });
});
