import { logger } from "@codraoss/core/logger";
import {
  GitHubError,
  type GitHubRequestContext,
  withRetry,
} from "./http";

const RESOLVE_REVIEW_THREAD_MUTATION = `
  mutation ResolveReviewThread($threadId: ID!) {
    resolveReviewThread(input: { threadId: $threadId }) {
      thread {
        id
        isResolved
      }
    }
  }
`;

type ResolveReviewThreadResponse = {
  resolveReviewThread?: {
    thread?: {
      id?: string | null;
      isResolved?: boolean | null;
    } | null;
  } | null;
};

function isAlreadyResolvedError(error: unknown): boolean {
  if (error instanceof GitHubError) {
    return /already\s+resolved/i.test(`${error.message}\n${error.body}`);
  }
  if (error instanceof Error) {
    return /already\s+resolved/i.test(error.message);
  }
  return false;
}

/**
 * Resolves a GitHub pull request review thread via GraphQL.
 * Retries transient failures via `withRetry` and treats already-resolved threads as success.
 */
export async function resolveReviewThread(
  ctx: Pick<GitHubRequestContext, "graphql">,
  threadNodeId: string,
): Promise<void> {
  if (!threadNodeId || !ctx.graphql) return;

  try {
    await withRetry(`resolveReviewThread ${threadNodeId}`, async () => {
      const data = await ctx.graphql!<ResolveReviewThreadResponse>(
        RESOLVE_REVIEW_THREAD_MUTATION,
        { threadId: threadNodeId },
        { retry: 0 },
      );
      if (data?.resolveReviewThread?.thread?.isResolved === false) {
        throw new Error(
          `GitHub resolveReviewThread returned isResolved=false for ${threadNodeId}`,
        );
      }
    });
  } catch (error) {
    if (isAlreadyResolvedError(error)) {
      logger.debug("GitHub review thread was already resolved", {
        threadNodeId,
      });
      return;
    }
    throw error;
  }
}
