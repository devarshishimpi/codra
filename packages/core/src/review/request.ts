import type {
  WebhookEventName,
  WebhookPayload,
  CommentWebhookPayload,
  ChangeRequestWebhookPayload,
} from "@codraoss/schema/webhook";
import { DEFAULT_MENTION_TRIGGER, type RepoConfig } from "@codraoss/schema";

function stripQuotedAndCode(body: string): string {
  return body
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/~~~[\s\S]*?~~~/g, " ")
    .replace(/`[^`\n]+`/g, " ")
    .replace(/^[ \t]*>.*$/gm, " ");
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasMentionTrigger(body: string, trigger: string): boolean {
  const trimmed = trigger.trim();
  if (!trimmed) return false;
  const pattern = new RegExp(
    `(?:^|(?<![a-zA-Z0-9_@.-]))${escapeRegExp(trimmed)}(?=$|(?![a-zA-Z0-9_-])(?!(?:\\.[a-zA-Z0-9_-])))`,
    "i",
  );
  return pattern.test(body);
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

function shouldTriggerFromChangeRequest(
  action: ChangeRequestWebhookPayload["action"],
  config: RepoConfig["review"],
) {
  return (config.on as string[]).includes(action);
}

export type ReviewRequest = {
  installationId: string;
  owner: string;
  repo: string;
  prNumber: number;
  prTitle: string | null;
  prAuthor: string | null;
  commitSha: string;
  baseSha: string;
  headRef: string | null;
  baseRef: string | null;
  trigger: "auto" | "mention";
};

export function extractReviewRequest(input: {
  eventName: WebhookEventName;
  payload: WebhookPayload;
  botUsername: string;
  config: RepoConfig;
}): ReviewRequest | null {
  if (input.eventName === "change_request") {
    const payload = input.payload as ChangeRequestWebhookPayload;
    if (input.config.review.ignore_drafts && payload.changeRequest.draft) {
      return null;
    }
    if (!shouldTriggerFromChangeRequest(payload.action, input.config.review)) {
      return null;
    }

    return {
      installationId: payload.installationId,
      owner: payload.repository.owner,
      repo: payload.repository.name,
      prNumber: payload.changeRequest.number,
      prTitle: payload.changeRequest.title,
      prAuthor: payload.changeRequest.author,
      commitSha: payload.changeRequest.head.sha,
      baseSha: payload.changeRequest.base.sha,
      headRef: payload.changeRequest.head.ref,
      baseRef: payload.changeRequest.base.ref,
      trigger: "auto" as const,
    };
  }

  if (input.eventName === "comment") {
    const payload = input.payload as CommentWebhookPayload;
    const mentionTrigger = input.config.review.mention_trigger;

    if (
      !payload.issue.isChangeRequest ||
      payload.action !== "created" ||
      !mentionTrigger ||
      isBotCommentAuthor(payload.comment, input.botUsername)
    ) {
      return null;
    }

    const sanitizedBody = stripQuotedAndCode(payload.comment.body);
    const triggers =
      mentionTrigger === DEFAULT_MENTION_TRIGGER
        ? [
            mentionTrigger,
            "@codra review",
            ...(input.botUsername ? [`@${input.botUsername} review`] : []),
          ]
        : [mentionTrigger];

    const matchesTrigger = triggers.some((trigger) =>
      hasMentionTrigger(sanitizedBody, trigger),
    );

    if (!matchesTrigger) {
      return null;
    }

    return {
      installationId: payload.installationId,
      owner: payload.repository.owner,
      repo: payload.repository.name,
      prNumber: payload.issue.number,
      prTitle: null,
      prAuthor: null,
      commitSha: "",
      baseSha: "",
      headRef: null,
      baseRef: null,
      trigger: "mention" as const,
    };
  }

  return null;
}
