import { describe, expect, it } from "vitest";
import { DEFAULT_MENTION_TRIGGER, defaultRepoConfig, reviewCategories } from "@codraoss/schema";
import { parseCommentReviewCommand, parseReviewCommandText } from "../src/review/commands";
import { resolveQueuedJob } from "../src/review/resolve-job";
import { createInMemoryRuntime } from "./in-memory";

const MOCK_RAW_COMMENT = {
  action: "created",
  installation: { id: 12345 },
  repository: { name: "widgets", owner: { login: "acme" } },
  issue: { number: 42, pull_request: { url: "https://api.github.com/repos/acme/widgets/pulls/42" } },
  comment: { id: 999, body: "@codra-app review" },
};

const MOCK_PR = {
  number: 42, title: "Add feature", body: "PR body", draft: false,
  head: { sha: "3333333333333333333333333333333333333333", ref: "feat" },
  base: { sha: "4444444444444444444444444444444444444444", ref: "main" },
  user: { login: "alice" },
};

describe("parseReviewCommandText", () => {
  const opts = { mentionTrigger: DEFAULT_MENTION_TRIGGER, botUsername: "codra-app" };

  it("parses bare mention, review, conversational mentions, and polite prose as full reviews", () => {
    const cases = [
      "@codra-app",
      "Please run @CODRA-APP",
      "@codra-app review",
      "@codra review",
      "@Codra Review please",
      "@codra review please check this diff",
      "@codra-app review!",
      "@codra-app can you take a look at this PR?",
    ];
    for (const body of cases) {
      expect(parseReviewCommandText(body, opts), body).toEqual({ kind: "full" });
    }
    expect(
      parseReviewCommandText("Hey @my-codra-bot review", {
        mentionTrigger: DEFAULT_MENTION_TRIGGER,
        botUsername: "my-codra-bot",
      }),
    ).toEqual({ kind: "full" });
  });

  it("parses review focus <category> case-insensitively for all supported categories", () => {
    for (const category of reviewCategories) {
      expect(parseReviewCommandText(`@codra-app review focus ${category.toUpperCase()}`, opts)).toEqual({
        kind: "focus", category,
      });
      expect(parseReviewCommandText(`@codra review focus ${category}.`, opts)).toEqual({
        kind: "focus", category,
      });
      expect(
        parseReviewCommandText(`@my-codra-bot review focus ${category}\nThanks!`, {
          mentionTrigger: DEFAULT_MENTION_TRIGGER,
          botUsername: "my-codra-bot",
        }),
      ).toEqual({ kind: "focus", category });
    }
  });

  it("respects custom mention_trigger without falling back to default aliases", () => {
    const custom = { mentionTrigger: "!please-review", botUsername: "codra-app" };
    expect(parseReviewCommandText("@codra review focus security", custom)).toEqual({ kind: "none" });
    expect(parseReviewCommandText("!please-review", custom)).toEqual({ kind: "full" });
    expect(parseReviewCommandText("!please-review review", custom)).toEqual({ kind: "full" });
    expect(parseReviewCommandText("!please-review review focus performance", custom)).toEqual({
      kind: "focus", category: "performance",
    });

    const invalid = parseReviewCommandText("!please-review review focus style", custom);
    expect(invalid.kind).toBe("invalid");
    if (invalid.kind === "invalid") {
      expect(invalid.reason).toBe("unsupported_category");
      expect(invalid.message).toContain("!please-review");
      expect(invalid.message).not.toContain("@codra-app");
      expect(invalid.message).toContain("security, bugs, performance, correctness, quality");
    }
  });

  it("returns helpful invalid results for incomplete or unrecognized commands", () => {
    const missing = parseReviewCommandText("@codra-app review focus", opts);
    expect(missing.kind).toBe("invalid");
    if (missing.kind === "invalid") {
      expect(missing.reason).toBe("missing_category");
      expect(missing.message).toContain("Missing focus category");
      expect(missing.message).toContain("security, bugs, performance, correctness, quality");
    }

    const unsupported = parseReviewCommandText("@codra review focus style", opts);
    expect(unsupported.kind).toBe("invalid");
    if (unsupported.kind === "invalid") {
      expect(unsupported.reason).toBe("unsupported_category");
      expect(unsupported.input).toBe("style");
      expect(unsupported.message).toContain("style");
    }

    for (const [body, reason] of [
      ["@codra-app review focus __proto__", "unsupported_category"],
      ["@codra-app review focus security bugs", "unknown_command"],
      ["@codra-app review summary", "unknown_command"],
      ["@codra-app review security", "unknown_command"],
    ] as const) {
      const res = parseReviewCommandText(body, opts);
      expect(res.kind, body).toBe("invalid");
      if (res.kind === "invalid") expect(res.reason, body).toBe(reason);
    }
  });

  it("strips HTML comments, fenced code (incl. nested & unclosed), multi-line inline code, and blockquotes", () => {
    for (const body of [
      "```\n@codra-app review focus security\n```",
      "~~~\n@codra review focus\n~~~",
      "````md\n```\n@codra-app review focus security\n```\n@codra-app review focus bugs\n````",
      "```\n@codra-app review focus security\nnever closed",
      "<!-- @codra-app review focus security -->",
      "<!-- unclosed @codra-app review focus bugs",
      "Run `@codra-app\nreview focus style` to try it",
      "Run ``@codra-app `review` focus security`` here",
      "> @codra-app review focus\nLooks good",
      "Thanks @codra\nReview looks great!",
      "Contact user@codra.dev",
    ]) {
      expect(parseReviewCommandText(body, opts), body).toEqual({ kind: "none" });
    }
    expect(parseReviewCommandText("> @codra-app review focus style\n@codra-app review focus security", opts)).toEqual({ kind: "focus", category: "security" });
    expect(parseReviewCommandText("<!-- note --> @codra-app review focus bugs", opts)).toEqual({ kind: "focus", category: "bugs" });
  });

  it("supports review please focus, multi-mention precedence, reply sanitization, and candidate dedup", () => {
    expect(parseReviewCommandText("@codra-app review please focus security", opts)).toEqual({ kind: "focus", category: "security" });
    expect(parseReviewCommandText("@codra review please focus", opts).kind).toBe("invalid");
    expect(parseReviewCommandText("@codra review please focus style", opts).kind).toBe("invalid");

    // Multi-mention precedence: focus > invalid > full
    expect(parseReviewCommandText("Thanks @codra-app!\n@codra-app review focus performance", opts)).toEqual({ kind: "focus", category: "performance" });
    const invalidWins = parseReviewCommandText("Thanks @codra-app!\n@codra-app review focus style", opts);
    expect(invalidWins.kind).toBe("invalid");
    const focusBeatsInvalid = parseReviewCommandText("@codra-app review focus bad\n@codra-app review focus quality", opts);
    expect(focusBeatsInvalid).toEqual({ kind: "focus", category: "quality" });

    // Sanitize newlines, control chars, backticks, and @mentions in echoed reply text
    const ping = parseReviewCommandText("@codra-app review @everyone\x07\t@org/team", opts);
    expect(ping.kind).toBe("invalid");
    if (ping.kind === "invalid") {
      expect(ping.message).not.toContain("@everyone");
      expect(ping.message).not.toContain("@org/team");
      expect(ping.message).not.toContain("\x07");
      expect(ping.message).toContain("[at]everyone");
    }

    // Duplicate botUsername matching DEFAULT_MENTION_TRIGGER case-insensitively still works cleanly
    expect(parseReviewCommandText("@CODRA-APP review focus bugs", { mentionTrigger: DEFAULT_MENTION_TRIGGER, botUsername: "CODRA-APP" })).toEqual({ kind: "focus", category: "bugs" });
  });
});

describe("parseCommentReviewCommand", () => {
  const basePayload = {
    action: "created" as const,
    installationId: "123",
    repository: { owner: "acme", name: "widgets" },
    issue: { number: 7, isChangeRequest: true },
  };

  it("ignores non-PR, non-created, bot-authored, and disabled-trigger comments", () => {
    expect(parseCommentReviewCommand({
      payload: { ...basePayload, issue: { number: 7, isChangeRequest: false }, comment: { body: "@codra-app review focus security", author: "dev" } },
      botUsername: "codra-app", config: defaultRepoConfig,
    })).toEqual({ kind: "none" });

    expect(parseCommentReviewCommand({
      payload: { ...basePayload, action: "edited" as unknown as "created", comment: { body: "@codra-app review focus", author: "dev" } },
      botUsername: "codra-app", config: defaultRepoConfig,
    })).toEqual({ kind: "none" });

    expect(parseCommentReviewCommand({
      payload: { ...basePayload, comment: { body: "@codra-app review focus", author: "codra-app[bot]" } },
      botUsername: "codra-app", config: defaultRepoConfig,
    })).toEqual({ kind: "none" });

    expect(parseCommentReviewCommand({
      payload: { ...basePayload, comment: { body: "@codra-app review focus security", author: "dev" } },
      botUsername: "codra-app", config: { ...defaultRepoConfig, review: { ...defaultRepoConfig.review, mention_trigger: false } },
    })).toEqual({ kind: "none" });
  });
});

describe("resolveQueuedJob review commands", () => {
  const makeDelivery = (id: string, body: string) => [
    id,
    { delivery_id: id, event_name: "issue_comment", payload: { ...MOCK_RAW_COMMENT, comment: { id: 101, body } } },
  ] as const;

  it("clones configSnapshot with focused category without mutating repo config (default & custom trigger)", async () => {
    const repoConfig = { ...defaultRepoConfig, review: { ...defaultRepoConfig.review, focus: [...defaultRepoConfig.review.focus] } };
    const originalFocus = [...repoConfig.review.focus];
    const deliveries = new Map<string, any>([makeDelivery("d-focus", "@codra-app review focus Security")]);
    const { runtime } = createInMemoryRuntime({
      noDefaultJob: true, config: repoConfig, deliveries,
      githubClients: { forInstallation: () => ({ getPullRequest: async () => MOCK_PR, removeIssueLabelsIfPresent: async () => {} }) },
    });

    const result = await resolveQueuedJob(runtime, { deliveryId: "d-focus", eventName: "issue_comment" });
    expect(result?.job.trigger).toBe("mention");
    expect(result?.job.configSnapshot?.review.focus).toEqual(["security"]);
    expect(repoConfig.review.focus).toEqual(originalFocus);

    const customConfig = { ...defaultRepoConfig, review: { ...defaultRepoConfig.review, mention_trigger: "!code-check" } };
    const customDeliveries = new Map<string, any>([makeDelivery("d-custom", "!code-check review focus bugs")]);
    const { runtime: customRuntime } = createInMemoryRuntime({
      noDefaultJob: true, config: customConfig, deliveries: customDeliveries,
      githubClients: { forInstallation: () => ({ getPullRequest: async () => MOCK_PR, removeIssueLabelsIfPresent: async () => {} }) },
    });
    const customResult = await resolveQueuedJob(customRuntime, { deliveryId: "d-custom", eventName: "issue_comment" });
    expect(customResult?.job.configSnapshot?.review.focus).toEqual(["bugs"]);
  });

  const normalizeWithCommentId = (_eventName: string, payload: unknown) => {
    const ic = payload as typeof MOCK_RAW_COMMENT;
    return {
      eventName: "comment" as const,
      payload: {
        action: "created" as const,
        installationId: String(ic.installation.id),
        repository: { owner: ic.repository.owner.login, name: ic.repository.name },
        issue: { number: ic.issue.number, isChangeRequest: Boolean(ic.issue.pull_request) },
        comment: { id: ic.comment.id, body: ic.comment.body },
      },
    };
  };

  it("posts concise reply comment and skips job creation for invalid commands", async () => {
    const replies: Array<{ owner: string; repo: string; prNumber: number; body: string }> = [];
    let getPrCalls = 0;
    const deliveries = new Map<string, any>([
      makeDelivery("d-missing", "@codra-app review focus"),
      makeDelivery("d-cat", "@codra review focus style"),
    ]);
    const { runtime, recorded } = createInMemoryRuntime({
      noDefaultJob: true, deliveries, normalizePayload: normalizeWithCommentId,
      githubClients: {
        forInstallation: () => ({
          getPullRequest: async () => { getPrCalls += 1; return MOCK_PR; },
          removeIssueLabelsIfPresent: async () => {},
          createIssueComment: async (owner: string, repo: string, prNumber: number, body: string) => {
            replies.push({ owner, repo, prNumber, body });
          },
        }),
      },
    });

    await expect(resolveQueuedJob(runtime, { deliveryId: "d-missing", eventName: "issue_comment" })).resolves.toBeNull();
    await expect(resolveQueuedJob(runtime, { deliveryId: "d-cat", eventName: "issue_comment" })).resolves.toBeNull();
    expect(getPrCalls).toBe(0);
    expect(recorded.jobs.size).toBe(0);
    expect(replies).toHaveLength(2);
    expect(replies[0]).toMatchObject({ owner: "acme", repo: "widgets", prNumber: 42 });
    expect(replies[0]?.body).toContain("Missing focus category");
    expect(replies[0]?.body).toContain("security, bugs, performance, correctness, quality");
    expect(replies[0]?.body).toContain("<!-- codra-cmd-reply:101 -->");
    expect(replies[1]?.body).toContain("style");
  });

  it("skips duplicate invalid-command reply when idempotency marker already exists", async () => {
    let createCalls = 0;
    const deliveries = new Map<string, any>([makeDelivery("d-dup-reply", "@codra-app review focus style")]);
    const { runtime, recorded } = createInMemoryRuntime({
      noDefaultJob: true, deliveries, normalizePayload: normalizeWithCommentId,
      githubClients: {
        forInstallation: () => ({
          getPullRequest: async () => MOCK_PR,
          removeIssueLabelsIfPresent: async () => {},
          listIssueComments: async () => [{ id: 500, body: "Earlier reply\n<!-- codra-cmd-reply:101 -->" }],
          createIssueComment: async () => { createCalls += 1; },
        }),
      },
    });
    await expect(resolveQueuedJob(runtime, { deliveryId: "d-dup-reply", eventName: "issue_comment" })).resolves.toBeNull();
    expect(createCalls).toBe(0);
    expect(recorded.jobs.size).toBe(0);
  });

  it("scopes same-SHA mention deduplication by normalized focus", async () => {
    const deliveries = new Map<string, any>([
      makeDelivery("d-full", "@codra-app review"),
      makeDelivery("d-sec-1", "@codra-app review focus security"),
      makeDelivery("d-sec-live-dup", "@codra-app review focus SECURITY"),
      makeDelivery("d-perf", "@codra-app review focus performance"),
      makeDelivery("d-sec-after-superseded", "@codra-app review focus security"),
    ]);
    const { runtime, recorded } = createInMemoryRuntime({
      noDefaultJob: true, deliveries,
      githubClients: { forInstallation: () => ({ getPullRequest: async () => MOCK_PR, removeIssueLabelsIfPresent: async () => {} }) },
    });

    const fullJob = await resolveQueuedJob(runtime, { deliveryId: "d-full", eventName: "issue_comment" });
    const secJob = await resolveQueuedJob(runtime, { deliveryId: "d-sec-1", eventName: "issue_comment" });
    const secLiveDup = await resolveQueuedJob(runtime, { deliveryId: "d-sec-live-dup", eventName: "issue_comment" });
    const perfJob = await resolveQueuedJob(runtime, { deliveryId: "d-perf", eventName: "issue_comment" });
    const secAfter = await resolveQueuedJob(runtime, { deliveryId: "d-sec-after-superseded", eventName: "issue_comment" });

    expect(fullJob?.job.id).not.toBe(secJob?.job.id);
    expect(secLiveDup?.job.id).toBe(secJob?.job.id);
    expect(secJob?.job.id).not.toBe(perfJob?.job.id);
    // Superseded secJob matches normalized focus ["security"] and is skipped as terminal.
    expect(secAfter).toBeNull();
    expect(recorded.jobs.size).toBe(3);
  });

  it("handles reply failure, missing createIssueComment, and quoted/code-block invalid commands gracefully", async () => {
    const deliveries = new Map<string, any>([makeDelivery("d-fail", "@codra-app review focus bad")]);
    const { runtime: failingRuntime, recorded: failingRec } = createInMemoryRuntime({
      noDefaultJob: true, deliveries,
      githubClients: { forInstallation: () => ({ getPullRequest: async () => MOCK_PR, removeIssueLabelsIfPresent: async () => {}, createIssueComment: async () => { throw new Error("GitHub 500"); } }) },
    });
    await expect(resolveQueuedJob(failingRuntime, { deliveryId: "d-fail", eventName: "issue_comment" })).resolves.toBeNull();
    expect(failingRec.jobs.size).toBe(0);

    const { runtime: noMethodRuntime, recorded: noMethodRec } = createInMemoryRuntime({
      noDefaultJob: true, deliveries,
      githubClients: { forInstallation: () => ({ getPullRequest: async () => MOCK_PR, removeIssueLabelsIfPresent: async () => {} }) },
    });
    await expect(resolveQueuedJob(noMethodRuntime, { deliveryId: "d-fail", eventName: "issue_comment" })).resolves.toBeNull();
    expect(noMethodRec.jobs.size).toBe(0);

    let replyCount = 0;
    const ignoredDeliveries = new Map<string, any>([
      makeDelivery("d-quoted", "> @codra-app review focus style\nLooks good"),
      makeDelivery("d-code", "```\n@codra-app review focus\n```"),
    ]);
    const { runtime: ignoredRuntime, recorded: ignoredRec } = createInMemoryRuntime({
      noDefaultJob: true, deliveries: ignoredDeliveries,
      githubClients: { forInstallation: () => ({ getPullRequest: async () => MOCK_PR, removeIssueLabelsIfPresent: async () => {}, createIssueComment: async () => { replyCount += 1; } }) },
    });
    await expect(resolveQueuedJob(ignoredRuntime, { deliveryId: "d-quoted", eventName: "issue_comment" })).resolves.toBeNull();
    await expect(resolveQueuedJob(ignoredRuntime, { deliveryId: "d-code", eventName: "issue_comment" })).resolves.toBeNull();
    expect(replyCount).toBe(0);
    expect(ignoredRec.jobs.size).toBe(0);
  });
});
