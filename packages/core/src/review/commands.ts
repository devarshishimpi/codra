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

type ParsedCandidateMatch = {
  result: ReviewCommandResult;
  priority: number;
};

const SUPPORTED_CATEGORIES: readonly string[] = reviewCategories;
const SUPPORTED_CATEGORIES_LIST = reviewCategories.join(", ");

const BOUNDARY_PREFIX = "(?:^|(?<![a-zA-Z0-9_@.-]))";
const BOUNDARY_SUFFIX = "(?=$|(?![a-zA-Z0-9_-])(?!(?:\\.[a-zA-Z0-9_-])))";

/**
 * Normalize `review.focus` into a sorted deduplicated subset, or `null` when
 * the configuration represents a full review (empty or covering all categories).
 */
export function normalizeFocusScope(
  focus: readonly string[] | null | undefined,
): string[] | null {
  if (!focus?.length) return null;
  const unique = [
    ...new Set(focus.map((c) => c.trim().toLowerCase()).filter(Boolean)),
  ].sort();
  return unique.length === 0 || unique.length >= reviewCategories.length
    ? null
    : unique;
}

function stripHtmlComments(text: string): string {
  let result = "", index = 0;
  while (index < text.length) {
    const start = text.indexOf("<!--", index);
    if (start === -1) return result + text.slice(index);
    result += text.slice(index, start) + " ";
    const end = text.indexOf("-->", start + 4);
    if (end === -1) return result;
    index = end + 3;
  }
  return result;
}

function parseOpeningFence(
  line: string,
): { char: "`" | "~"; length: number } | null {
  const match = /^[ ]{0,3}(`{3,}|~{3,})/.exec(line);
  if (!match) return null;
  const seq = match[1];
  const char = seq[0] as "`" | "~";
  // Backtick info strings cannot contain backticks per CommonMark.
  if (char === "`" && line.slice(match[0].length).includes("`")) {
    return null;
  }
  return { char, length: seq.length };
}

function isClosingFence(
  line: string,
  fence: { char: "`" | "~"; length: number },
): boolean {
  const match = /^[ ]{0,3}(`+|~+)[ \t]*$/.exec(line);
  if (!match) return false;
  const seq = match[1];
  return seq[0] === fence.char && seq.length >= fence.length;
}

function stripFencedAndBlockquotes(text: string): string {
  const lines = text.split(/\r?\n/);
  const output: string[] = [];
  let activeFence: { char: "`" | "~"; length: number } | null = null;

  for (const line of lines) {
    if (activeFence) {
      if (isClosingFence(line, activeFence)) {
        activeFence = null;
      }
      output.push(" ");
      continue;
    }

    if (/^[ \t]*>/.test(line)) {
      output.push(" ");
      continue;
    }

    const opening = parseOpeningFence(line);
    if (opening) {
      activeFence = opening;
      output.push(" ");
      continue;
    }

    output.push(line);
  }

  return output.join("\n");
}

function stripInlineCodeSpans(text: string): string {
  const runs: Array<{ start: number; length: number }> = [];
  const runsByLength = new Map<number, number[]>();
  for (let i = 0; i < text.length; ) {
    if (text[i] !== "`") { i += 1; continue; }
    const start = i;
    while (i < text.length && text[i] === "`") i += 1;
    const length = i - start;
    const bucket = runsByLength.get(length);
    if (bucket) bucket.push(runs.length); else runsByLength.set(length, [runs.length]);
    runs.push({ start, length });
  }
  if (runs.length < 2) return text;
  const cursors = new Map<number, number>();
  let result = "", pos = 0;
  for (let runIdx = 0; runIdx < runs.length; ) {
    const open = runs[runIdx], bucket = runsByLength.get(open.length);
    if (!bucket) { runIdx += 1; continue; }
    let cursor = cursors.get(open.length) ?? 0;
    while (cursor < bucket.length && bucket[cursor] <= runIdx) cursor += 1;
    cursors.set(open.length, cursor);
    if (cursor < bucket.length) {
      const closeIdx = bucket[cursor], close = runs[closeIdx];
      result += text.slice(pos, open.start) + " ";
      pos = close.start + close.length;
      cursors.set(open.length, cursor + 1);
      runIdx = closeIdx + 1;
    } else {
      runIdx += 1;
    }
  }
  return result + text.slice(pos);
}

/**
 * Strip HTML comments, fenced code blocks (tracking fence char/length, nested
 * shorter fences, and unclosed fences to EOF), blockquotes, and single- or
 * multi-line inline code spans in linear time.
 */
export function stripQuotedAndCode(body: string): string {
  const withoutComments = stripHtmlComments(body);
  const withoutFencesAndQuotes = stripFencedAndBlockquotes(withoutComments);
  return stripInlineCodeSpans(withoutFencesAndQuotes);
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
  const raw: MentionCandidate[] = [
    { prefix: trimmedTrigger, requiresReviewKeyword: false },
    { prefix: "@codra", requiresReviewKeyword: true },
    ...(trimmedBot
      ? [{ prefix: `@${trimmedBot}`, requiresReviewKeyword: true }]
      : []),
  ];

  const primaryLower = trimmedTrigger.toLowerCase();
  const seen = new Set<string>();
  const deduped: MentionCandidate[] = [];

  for (const candidate of raw) {
    const prefixLower = candidate.prefix.toLowerCase();
    // Skip redundant `requiresReviewKeyword` alias that already matches the primary trigger directly.
    if (candidate.requiresReviewKeyword && prefixLower === primaryLower) {
      continue;
    }
    const key = `${prefixLower}|${candidate.requiresReviewKeyword}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(candidate);
  }

  return deduped;
}

function findAllMatchedCommandLines(
  sanitizedBody: string,
  mentionTrigger: string,
  botUsername?: string,
): string[] {
  const candidates = buildMentionCandidates(mentionTrigger, botUsername);
  const matches: Array<{ index: number; commandLine: string }> = [];
  const seenIndices = new Set<number>();

  for (const candidate of candidates) {
    const suffix = candidate.requiresReviewKeyword
      ? `[ \\t]+review${BOUNDARY_SUFFIX}`
      : BOUNDARY_SUFFIX;
    const pattern = new RegExp(
      `${BOUNDARY_PREFIX}${escapeRegExp(candidate.prefix)}${suffix}`,
      "gi",
    );

    let match: RegExpExecArray | null;
    while ((match = pattern.exec(sanitizedBody)) !== null) {
      if (match[0].length === 0) {
        pattern.lastIndex += 1;
        continue;
      }
      if (seenIndices.has(match.index)) continue;
      seenIndices.add(match.index);

      const afterMatch = sanitizedBody.slice(match.index + match[0].length);
      const sameLineRest = afterMatch.split(/\r?\n/, 1)[0] ?? "";
      matches.push({
        index: match.index,
        commandLine: candidate.requiresReviewKeyword
          ? `review${sameLineRest}`
          : sameLineRest,
      });
    }
  }

  matches.sort((a, b) => a.index - b.index);
  return matches.map((m) => m.commandLine);
}

function stripControlChars(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if ((code >= 0x00 && code <= 0x1f) || code === 0x7f) {
      out += " ";
    } else {
      out += value[i];
    }
  }
  return out;
}

function sanitizeForReply(value: string): string {
  return stripControlChars(value)
    .replace(/`/g, "")
    .replace(/\s+/g, " ")
    .replace(/@(?=[a-zA-Z0-9_/-])/g, "[at]")
    .trim()
    .slice(0, 64);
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

function parseFocusSubcommand(
  trigger: string,
  focusTail: string[],
  displayTail: string[],
): ReviewCommandResult {
  const rawCategory = focusTail[0];
  const cleanedCategory = rawCategory ? cleanToken(rawCategory) : "";
  if (!cleanedCategory) {
    return invalidResult(trigger, "missing_category", "Missing focus category.");
  }

  const extraTokens = focusTail
    .slice(1)
    .map(cleanToken)
    .filter((t) => t.length > 0);
  if (extraTokens.length > 0) {
    const displayCommand = sanitizeForReply(`review ${displayTail.join(" ")}`);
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

function classifyCommandLine(
  trigger: string,
  commandLine: string,
): ParsedCandidateMatch {
  const normalizedLine = commandLine.replace(/^[ \t]*[,:;]?[ \t]*/, "").trim();
  if (!normalizedLine) {
    return { result: { kind: "full" }, priority: 1 };
  }

  const rawTokens = normalizedLine.split(/\s+/);
  const firstToken = cleanToken(rawTokens[0] ?? "").toLowerCase();

  // Conversational mentions without a `review` subcommand preserve existing full-review behavior.
  if (firstToken !== "review") {
    return { result: { kind: "full" }, priority: 1 };
  }

  const subTokens = rawTokens.slice(1);
  if (subTokens.length === 0) {
    return { result: { kind: "full" }, priority: 2 };
  }

  const secondToken = cleanToken(subTokens[0] ?? "").toLowerCase();
  if (!secondToken) {
    return { result: { kind: "full" }, priority: 2 };
  }

  if (secondToken === "please") {
    const thirdToken = cleanToken(subTokens[1] ?? "").toLowerCase();
    if (thirdToken === "focus") {
      const res = parseFocusSubcommand(trigger, subTokens.slice(2), subTokens);
      return {
        result: res,
        priority: res.kind === "focus" ? 4 : 3,
      };
    }
    return { result: { kind: "full" }, priority: 2 };
  }

  if (secondToken === "focus") {
    const res = parseFocusSubcommand(trigger, subTokens.slice(1), subTokens);
    return {
      result: res,
      priority: res.kind === "focus" ? 4 : 3,
    };
  }

  const displayCommand = sanitizeForReply(`review ${subTokens.join(" ")}`);
  return {
    result: invalidResult(
      trigger,
      "unknown_command",
      `Unrecognized review command \`${displayCommand}\`.`,
      displayCommand,
    ),
    priority: 3,
  };
}

/**
 * Parse a PR comment body for a Codra review command.
 *
 * When a comment mentions the trigger multiple times, an explicit `review focus <category>`
 * command takes precedence over an explicit invalid command, which takes precedence over
 * a plain `review` or conversational mention.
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
  const commandLines = findAllMatchedCommandLines(
    sanitizedBody,
    trigger,
    options.botUsername,
  );
  if (commandLines.length === 0) {
    return { kind: "none" };
  }

  let best: ParsedCandidateMatch | null = null;
  for (const commandLine of commandLines) {
    const candidate = classifyCommandLine(trigger, commandLine);
    if (!best || candidate.priority > best.priority) {
      best = candidate;
      if (best.priority === 4) break;
    }
  }

  return best?.result ?? { kind: "none" };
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
