import {
  DEFAULT_MENTION_TRIGGER,
  reviewCategories,
  type RepoConfig,
} from "@codraoss/schema";
import type { CommentWebhookPayload } from "@codraoss/schema/webhook";

export type ReviewCategory = (typeof reviewCategories)[number];

export type ReviewCommandInvalidReason =
  | "missing_category"
  | "unsupported_category"
  | "unknown_command";

export type ReviewCommandResult =
  | { kind: "none" }
  | { kind: "full" }
  | { kind: "focus"; category: ReviewCategory }
  | {
      kind: "invalid";
      reason: ReviewCommandInvalidReason;
      message: string;
      input?: string;
    };

type MentionCandidate = {
  prefix: string;
  requiresReviewKeyword: boolean;
};

const SUPPORTED_CATEGORIES: readonly string[] = reviewCategories;
const SUPPORTED_CATEGORIES_LIST = reviewCategories.join(", ");

const BOUNDARY_PREFIX = "(?:^|(?<![a-zA-Z0-9_@.-]))";
const BOUNDARY_SUFFIX = "(?=$|(?![a-zA-Z0-9_-])(?!(?:\\.[a-zA-Z0-9_-])))";

export function stripQuotedAndCode(body: string): string {
  return body
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/~~~[\s\S]*?~~~/g, " ")
    .replace(/`[^`\n]+`/g, " ")
    .replace(/^[ \t]*>.*$/gm, " ");
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isBotCommentAuthor(
  comment: CommentWebhookPayload["comment"],
  botUsername: string,
): boolean {
  if (comment.isBot) return true;
  const author = comment.author?.trim().toLowerCase();
  if (!author) return false;
  const bot = botUsername.trim().toLowerCase();
  if (!bot) return false;
  return author === bot || author === `${bot}[bot]`;
}

function buildMentionCandidates(
  mentionTrigger: string,
  botUsername?: string,
): MentionCandidate[] {
  const trimmedTrigger = mentionTrigger.trim();
  if (!trimmedTrigger) return [];

  if (trimmedTrigger !== DEFAULT_MENTION_TRIGGER) {
    return [{ prefix: trimmedTrigger, requiresReviewKeyword: false }];
  }

  const trimmedBot = botUsername?.trim() ?? "";
  return [
    { prefix: trimmedTrigger, requiresReviewKeyword: false },
    { prefix: "@codra", requiresReviewKeyword: true },
    ...(trimmedBot
      ? [{ prefix: `@${trimmedBot}`, requiresReviewKeyword: true }]
      : []),
  ];
}

function findMatchedCommandLine(
  sanitizedBody: string,
  mentionTrigger: string,
  botUsername?: string,
): string | null {
  const candidates = buildMentionCandidates(mentionTrigger, botUsername);

  for (const candidate of candidates) {
    const suffix = candidate.requiresReviewKeyword
      ? `[ \\t]+review${BOUNDARY_SUFFIX}`
      : BOUNDARY_SUFFIX;
    const pattern = new RegExp(
      `${BOUNDARY_PREFIX}${escapeRegExp(candidate.prefix)}${suffix}`,
      "i",
    );
    const match = pattern.exec(sanitizedBody);
    if (!match) continue;

    const afterMatch = sanitizedBody.slice(match.index + match[0].length);
    const sameLineRest = afterMatch.split(/\r?\n/, 1)[0] ?? "";
    return candidate.requiresReviewKeyword
      ? `review${sameLineRest}`
      : sameLineRest;
  }

  return null;
}

function sanitizeForReply(value: string): string {
  return value.replace(/`/g, "").trim().slice(0, 64);
}

function formatUsageHint(trigger: string): string {
  return `Usage: \`${trigger}\`, \`${trigger} review\`, or \`${trigger} review focus <category>\`.\nSupported categories: ${SUPPORTED_CATEGORIES_LIST}.`;
}

function cleanToken(token: string): string {
  return token.replace(/[.,!?;:]+$/g, "");
}

function invalidResult(
  trigger: string,
  reason: ReviewCommandInvalidReason,
  message: string,
  input?: string,
): ReviewCommandResult {
  return {
    kind: "invalid",
    reason,
    message: `${message} ${formatUsageHint(trigger)}`,
    ...(input !== undefined ? { input } : {}),
  };
}

/**
 * Parse a PR comment body for a Codra review command.
 *
 * Strips fenced/inline code and blockquotes before matching so examples and
 * quoted comments never trigger jobs or error replies.
 *
 * Supported forms after the configured `mentionTrigger`:
 * - bare mention (no command) -> full review
 * - conversational mention without a `review` subcommand -> full review
 * - `review` (optionally followed by polite prose like `please ...`) -> full review
 * - `review focus <category>` (case-insensitive, category in `reviewCategories`) -> focused review
 * - incomplete/invalid `review` command (`review focus`, `review focus <bad>`, `review <unknown>`) -> invalid
 */
export function parseReviewCommandText(
  body: string,
  options: {
    mentionTrigger: string;
    botUsername?: string;
  },
): ReviewCommandResult {
  const trigger = options.mentionTrigger.trim();
  if (!trigger) return { kind: "none" };

  const sanitizedBody = stripQuotedAndCode(body);
  const commandLine = findMatchedCommandLine(
    sanitizedBody,
    trigger,
    options.botUsername,
  );
  if (commandLine === null) {
    return { kind: "none" };
  }

  const normalizedLine = commandLine.replace(/^[ \t]*[,:;]?[ \t]*/, "").trim();
  if (!normalizedLine) {
    return { kind: "full" };
  }

  const rawTokens = normalizedLine.split(/\s+/);
  const firstToken = cleanToken(rawTokens[0] ?? "").toLowerCase();

  // Conversational mentions without a `review` subcommand preserve existing full-review behavior.
  if (firstToken !== "review") {
    return { kind: "full" };
  }

  const subTokens = rawTokens.slice(1);
  if (subTokens.length === 0) {
    return { kind: "full" };
  }

  const secondRaw = subTokens[0] ?? "";
  const secondToken = cleanToken(secondRaw).toLowerCase();

  // Preserve punctuation-only tails (e.g., "@codra review!") and polite prose (e.g., "@codra review please check this diff").
  if (!secondToken || secondToken === "please") {
    return { kind: "full" };
  }

  if (secondToken === "focus") {
    const rawCategory = subTokens[1];
    const cleanedCategory = rawCategory ? cleanToken(rawCategory) : "";
    if (!cleanedCategory) {
      return invalidResult(trigger, "missing_category", "Missing focus category.");
    }

    const extraTokens = subTokens
      .slice(2)
      .map(cleanToken)
      .filter((t) => t.length > 0);
    if (extraTokens.length > 0) {
      const displayCommand = sanitizeForReply(`review ${subTokens.join(" ")}`);
      return invalidResult(
        trigger,
        "unknown_command",
        `Unrecognized review command \`${displayCommand}\`.`,
        displayCommand,
      );
    }

    const normalizedCategory = cleanedCategory.toLowerCase();
    if (!SUPPORTED_CATEGORIES.includes(normalizedCategory)) {
      const displayCategory = sanitizeForReply(cleanedCategory);
      return invalidResult(
        trigger,
        "unsupported_category",
        `Unsupported review focus category \`${displayCategory}\`.`,
        displayCategory,
      );
    }

    return { kind: "focus", category: normalizedCategory as ReviewCategory };
  }

  const displayCommand = sanitizeForReply(`review ${subTokens.join(" ")}`);
  return invalidResult(
    trigger,
    "unknown_command",
    `Unrecognized review command \`${displayCommand}\`.`,
    displayCommand,
  );
}

export function parseCommentReviewCommand(input: {
  payload: CommentWebhookPayload;
  botUsername: string;
  config: RepoConfig;
}): ReviewCommandResult {
  const mentionTrigger = input.config.review.mention_trigger;
  if (
    !input.payload.issue.isChangeRequest ||
    input.payload.action !== "created" ||
    !mentionTrigger ||
    isBotCommentAuthor(input.payload.comment, input.botUsername)
  ) {
    return { kind: "none" };
  }

  return parseReviewCommandText(input.payload.comment.body, {
    mentionTrigger,
    botUsername: input.botUsername,
  });
}
