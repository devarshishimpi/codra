import type {
  WebhookPayload,
  WebhookEventName,
} from "@codraoss/schema/webhook";
import type {
  PullRequestWebhookPayload,
  IssueCommentWebhookPayload,
} from "@codraoss/schema/github";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function normalizeGitHubWebhook(
  eventName: string,
  payload: unknown,
): { eventName: WebhookEventName; payload: WebhookPayload } | null {
  if (!isRecord(payload)) {
    return null;
  }

  if (eventName === "pull_request" || eventName === "change_request") {
    if (isRecord(payload.changeRequest) && isRecord(payload.repository)) {
      return { eventName: "change_request", payload: payload as unknown as WebhookPayload };
    }
    const prPayload = payload as unknown as PullRequestWebhookPayload;
    if (isRecord(prPayload.pull_request) && isRecord(prPayload.repository)) {
      return {
        eventName: "change_request",
        payload: {
          action: prPayload.action,
          installationId: String(
            prPayload.installation?.id ?? (prPayload as any).installationId ?? "",
          ),
          repository: {
            owner:
              typeof prPayload.repository?.owner === "string"
                ? prPayload.repository.owner
                : prPayload.repository?.owner?.login ?? "",
            name: prPayload.repository?.name ?? "",
          },
          changeRequest: {
            number: prPayload.pull_request.number,
            title: prPayload.pull_request.title,
            author: prPayload.pull_request.user?.login ?? "",
            head: {
              sha: prPayload.pull_request.head?.sha ?? "",
              ref: prPayload.pull_request.head?.ref ?? "",
            },
            base: {
              sha: prPayload.pull_request.base?.sha ?? "",
              ref: prPayload.pull_request.base?.ref ?? "",
            },
            draft: Boolean(prPayload.pull_request.draft),
            body: prPayload.pull_request.body ?? null,
            merged: Boolean(prPayload.pull_request.merged),
          },
        },
      };
    }
  }

  if (eventName === "issue_comment" || eventName === "comment") {
    if (
      isRecord(payload.issue) &&
      "isChangeRequest" in payload.issue &&
      isRecord(payload.comment) &&
      isRecord(payload.repository)
    ) {
      return { eventName: "comment", payload: payload as unknown as WebhookPayload };
    }
    const icPayload = payload as unknown as IssueCommentWebhookPayload;
    if (isRecord(icPayload.comment) && isRecord(icPayload.issue) && isRecord(icPayload.repository)) {
      const commentUser = isRecord(icPayload.comment.user)
        ? icPayload.comment.user
        : null;
      const author =
        typeof commentUser?.login === "string" ? commentUser.login : undefined;
      const isBot =
        commentUser?.type === "Bot" ||
        (author ? author.toLowerCase().endsWith("[bot]") : false);

      const rawCommentId = (icPayload.comment as { id?: unknown }).id;
      const commentId =
        typeof rawCommentId === "number" || typeof rawCommentId === "string"
          ? rawCommentId
          : undefined;

      return {
        eventName: "comment",
        payload: {
          action: icPayload.action,
          installationId: String(
            icPayload.installation?.id ?? (icPayload as any).installationId ?? "",
          ),
          repository: {
            owner:
              typeof icPayload.repository?.owner === "string"
                ? icPayload.repository.owner
                : icPayload.repository?.owner?.login ?? "",
            name: icPayload.repository?.name ?? "",
          },
          issue: {
            number: icPayload.issue.number,
            isChangeRequest: !!icPayload.issue.pull_request,
          },
          comment: {
            ...(commentId !== undefined ? { id: commentId } : {}),
            body: typeof icPayload.comment.body === "string" ? icPayload.comment.body : "",
            ...(author !== undefined ? { author } : {}),
            ...(commentUser !== null ? { isBot } : {}),
          },
        },
      };
    }
  }

  return null;
}
