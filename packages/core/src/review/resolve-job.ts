import type { ReviewJobMessage } from "@codraoss/schema";
import type {
  ChangeRequestWebhookPayload,
  CommentWebhookPayload,
  WebhookPayload,
} from "@codraoss/schema/webhook";
import { logger } from "../logger";
import type { ReviewRuntime } from "../ports";
import {
  normalizeFocusScope,
  parseCommentReviewCommand,
} from "./commands";
import {
  type PersistedReviewJob,
  hasCompletedStep,
} from "./phase-control";
import { resolveAndPersistPreviousCommitSha } from "./prepare";
import { extractReviewRequest } from "./request";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function isSynchronizeDelivery(
  env: Pick<ReviewRuntime, "webhooks">,
  deliveryId: string,
): Promise<boolean> {
  try {
    const delivery = await env.webhooks.getWebhookDelivery(deliveryId);
    if (!delivery) return false;
    const normalized = env.webhooks.normalizePayload(
      delivery.event_name,
      delivery.payload,
    );
    return (
      normalized?.eventName === "change_request" &&
      (normalized.payload as ChangeRequestWebhookPayload).action ===
        "synchronize"
    );
  } catch (error) {
    logger.warn(
      `Failed to inspect webhook delivery ${deliveryId} for synchronize detection`,
      error instanceof Error ? error : new Error(String(error)),
    );
    return false;
  }
}

export async function resolveQueuedJob(
  env: ReviewRuntime,
  message: ReviewJobMessage,
): Promise<{
  job: PersistedReviewJob;
  phase: "prepare" | "review" | "finalize";
} | null> {
  if (message.jobId) {
    const row = await env.jobs.getJobForProcessing(message.jobId);
    if (!row) return null;

    let job = env.jobs.mapJob(row);
    const phase = message.phase ?? "review";

    if (
      (job.status === "queued" || job.status === "running") &&
      !hasCompletedStep(job, "Preparation") &&
      job.trigger === "auto" &&
      !job.previousCommitSha &&
      message.deliveryId
    ) {
      const isSynchronize = await isSynchronizeDelivery(env, message.deliveryId);
      if (isSynchronize) {
        const previousCommitSha = await resolveAndPersistPreviousCommitSha(
          env,
          job,
          { isSynchronize: true },
        );
        if (previousCommitSha) {
          job = { ...job, previousCommitSha };
        }
      }
    }

    return { job, phase };
  }

  if (!message.eventName) {
    logger.warn("Queue message ignored: missing eventName");
    return null;
  }

  let eventName = message.eventName;
  let payload = message.payload as WebhookPayload | undefined;

  if (payload === undefined) {
    const delivery = await env.webhooks.getWebhookDelivery(message.deliveryId);
    if (!delivery) {
      logger.warn(
        `Queue message ignored: webhook delivery not found: ${message.deliveryId}`,
      );
      return null;
    }

    const rawEventName = delivery.event_name || eventName;
    const normalized = env.webhooks.normalizePayload(
      rawEventName,
      delivery.payload,
    );
    if (!normalized) {
      logger.info(
        `Queue message ignored: unsupported or malformed webhook event ${rawEventName}`,
      );
      return null;
    }

    eventName = normalized.eventName;
    payload = normalized.payload;
  } else {
    const normalized = env.webhooks.normalizePayload(eventName, payload);
    if (!normalized) {
      logger.info(
        `Queue message ignored: unsupported or malformed webhook event ${eventName}`,
      );
      return null;
    }

    eventName = normalized.eventName;
    payload = normalized.payload;
  }

  if (eventName !== "change_request" && eventName !== "comment") {
    logger.info(
      `Queue message ignored: unsupported webhook event ${eventName}`,
    );
    return null;
  }

  const installationId = String(payload?.installationId ?? "");
  if (
    !installationId ||
    !isPlainRecord(payload) ||
    !isPlainRecord(payload.repository)
  ) {
    logger.info(
      "Queue message ignored: missing installation or repository info",
    );
    return null;
  }

  const repoConfig = await env.repoConfig.loadRepoConfig({
    installationId,
    owner: payload.repository.owner,
    repo: payload.repository.name,
  });

  if (repoConfig.enabled === false) {
    logger.info(
      `Job ignored: repository ${payload.repository.owner}/${payload.repository.name} is disabled`,
    );
    return null;
  }

  const extracted = extractReviewRequest({
    eventName,
    payload,
    botUsername: env.botUsername,
    config: repoConfig.parsedJson,
  });

  if (!extracted) {
    if (eventName === "change_request") {
      const prPayload = payload as ChangeRequestWebhookPayload;
      if (
        prPayload.action === "closed" &&
        repoConfig.parsedJson.review.labels !== false
      ) {
        const labels = repoConfig.parsedJson.review.labels;
        const gh = env.githubClients.forInstallation(installationId);
        await gh.removeIssueLabelsIfPresent(
          prPayload.repository.owner,
          prPayload.repository.name,
          prPayload.changeRequest.number,
          [labels.p1, labels.p2, labels.p3],
        );
      }
    } else if (eventName === "comment") {
      const commentPayload = payload as CommentWebhookPayload;
      const command = parseCommentReviewCommand({
        payload: commentPayload,
        botUsername: env.botUsername,
        config: repoConfig.parsedJson,
      });
      if (command.kind === "invalid") {
        const gh = env.githubClients.forInstallation(installationId);
        const owner = commentPayload.repository.owner;
        const repo = commentPayload.repository.name;
        const prNumber = commentPayload.issue.number;
        const commentId = commentPayload.comment.id;
        const replyMarker =
          commentId !== undefined && String(commentId).trim() !== ""
            ? `<!-- codra-cmd-reply:${String(commentId).trim()} -->`
            : null;
        const replyBody = replyMarker
          ? `${command.message}\n${replyMarker}`
          : command.message;

        if (typeof gh.createIssueComment === "function") {
          if (replyMarker && typeof gh.listIssueComments === "function") {
            try {
              const existing = await gh.listIssueComments(owner, repo, prNumber);
              if (
                existing.some(
                  (c) =>
                    typeof c.body === "string" && c.body.includes(replyMarker),
                )
              ) {
                logger.info(
                  `Skipping duplicate invalid review command reply for ${owner}/${repo} PR #${prNumber} comment ${commentId}`,
                );
                return null;
              }
            } catch (error) {
              logger.warn(
                `Failed to check existing comments before invalid command reply for ${owner}/${repo} PR #${prNumber}`,
                error instanceof Error ? error : new Error(String(error)),
              );
            }
          }

          try {
            await gh.createIssueComment(owner, repo, prNumber, replyBody);
          } catch (error) {
            logger.warn(
              `Failed to post invalid review command reply for ${owner}/${repo} PR #${prNumber}`,
              error instanceof Error ? error : new Error(String(error)),
            );
          }
        } else {
          logger.warn(
            `Git provider does not support createIssueComment; skipping invalid review command reply for ${owner}/${repo} PR #${prNumber}`,
          );
        }
      }
    }
    return null;
  }

  let resolved = extracted;
  const githubClient = env.githubClients.forInstallation(installationId);
  if (eventName === "comment") {
    const pr = await githubClient.getPullRequest(
      extracted.owner,
      extracted.repo,
      extracted.prNumber,
    );
    resolved = {
      ...extracted,
      prTitle: pr.title,
      prAuthor: pr.user.login,
      commitSha: pr.head.sha,
      baseSha: pr.base.sha,
      headRef: pr.head.ref,
      baseRef: pr.base.ref,
    };
  }

  const configSnapshot = resolved.focus?.length
    ? {
        ...repoConfig.parsedJson,
        review: {
          ...repoConfig.parsedJson.review,
          focus: [...resolved.focus],
        },
      }
    : repoConfig.parsedJson;

  const isSynchronize =
    eventName === "change_request" &&
    (payload as ChangeRequestWebhookPayload).action === "synchronize";

  const duplicateJob = await env.jobs.findExistingJobForHead({
    owner: resolved.owner,
    repo: resolved.repo,
    prNumber: resolved.prNumber,
    commitSha: resolved.commitSha,
    trigger: resolved.trigger,
    ...(resolved.trigger === "mention"
      ? { focus: normalizeFocusScope(configSnapshot.review.focus) }
      : {}),
  });
  if (duplicateJob) {
    if (duplicateJob.status === "queued" || duplicateJob.status === "running") {
      let resumedJob = duplicateJob;
      if (
        isSynchronize &&
        !duplicateJob.previousCommitSha &&
        !hasCompletedStep(duplicateJob, "Preparation") &&
        duplicateJob.trigger === "auto"
      ) {
        const previousCommitSha = await resolveAndPersistPreviousCommitSha(
          env,
          duplicateJob,
          { isSynchronize: true },
        );
        if (previousCommitSha) {
          resumedJob = { ...duplicateJob, previousCommitSha };
        }
      }
      logger.info(
        `Resuming duplicate in-flight job ${duplicateJob.id} for ${resolved.owner}/${resolved.repo} PR #${resolved.prNumber}.`,
      );
      return { job: resumedJob, phase: message.phase ?? "prepare" };
    }

    logger.info(
      `Duplicate terminal job found for ${resolved.owner}/${resolved.repo} PR #${resolved.prNumber}, skipping.`,
    );
    return null;
  }

  const job = await env.jobs.insertJob({
    installationId: resolved.installationId,
    owner: resolved.owner,
    repo: resolved.repo,
    prNumber: resolved.prNumber,
    prTitle: resolved.prTitle,
    prAuthor: resolved.prAuthor,
    commitSha: resolved.commitSha,
    baseSha: resolved.baseSha,
    trigger: resolved.trigger,
    headRef: resolved.headRef,
    baseRef: resolved.baseRef,
    configSnapshot,
  });

  await env.jobs.supersedeOlderJobs({
    installationId: resolved.installationId,
    owner: resolved.owner,
    repo: resolved.repo,
    prNumber: resolved.prNumber,
    newJobId: job.id,
  });

  let persistedJob = job;
  if (isSynchronize) {
    const previousCommitSha = await resolveAndPersistPreviousCommitSha(
      env,
      job,
      { isSynchronize: true },
    );
    if (previousCommitSha) {
      persistedJob = { ...job, previousCommitSha };
    }
  }

  return { job: persistedJob, phase: "prepare" };
}
