import type {
  WebhookEventName,
  WebhookPayload,
  CommentWebhookPayload,
  ChangeRequestWebhookPayload,
} from "@codraoss/schema/webhook";
import type { RepoConfig } from "@codraoss/schema";
import { parseCommentReviewCommand, type ReviewCategory } from "./commands";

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
  focus?: ReviewCategory[];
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
    const command = parseCommentReviewCommand({
      payload,
      botUsername: input.botUsername,
      config: input.config,
    });

    if (command.kind !== "full" && command.kind !== "focus") {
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
      ...(command.kind === "focus" ? { focus: [command.category] } : {}),
    };
  }

  return null;
}
