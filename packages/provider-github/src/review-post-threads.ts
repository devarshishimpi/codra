import { logger } from "@codraoss/core/logger";
import type { GitHubRequestContext } from "./http";

export type PostedCommentPayload = {
  path: string;
  line?: number;
  side?: "LEFT" | "RIGHT";
  position?: number;
  body: string;
};

export type PostedCommentEntry = {
  originalIndex: number;
  comment: PostedCommentPayload;
};

type GraphQLCommentNode = {
  path?: string | null;
  line?: number | null;
  originalLine?: number | null;
  position?: number | null;
  originalPosition?: number | null;
  body?: string | null;
  pullRequestThread?: { id?: string | null } | null;
};

const REVIEW_COMMENTS_BY_NODE_QUERY = `
  query GetReviewCommentThreads($reviewId: ID!, $after: String) {
    node(id: $reviewId) {
      ... on PullRequestReview {
        comments(first: 100, after: $after) {
          pageInfo {
            hasNextPage
            endCursor
          }
          nodes {
            path
            line
            originalLine
            position
            originalPosition
            body
            pullRequestThread {
              id
            }
          }
        }
      }
    }
  }
`;

const REVIEW_COMMENTS_BY_PR_QUERY = `
  query GetPullRequestReviewThreads($owner: String!, $repo: String!, $pullNumber: Int!) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $pullNumber) {
        reviews(last: 20) {
          nodes {
            databaseId
            comments(first: 100) {
              nodes {
                path
                line
                originalLine
                position
                originalPosition
                body
                pullRequestThread {
                  id
                }
              }
            }
          }
        }
      }
    }
  }
`;

function matchesCommentLocation(
  entry: PostedCommentPayload,
  node: GraphQLCommentNode,
): boolean {
  if (typeof entry.line === "number") {
    return node.line === entry.line || node.originalLine === entry.line;
  }
  if (typeof entry.position === "number") {
    return (
      node.position === entry.position ||
      node.originalPosition === entry.position
    );
  }
  return false;
}

function matchThreadNodeIds(
  postedEntries: PostedCommentEntry[],
  commentNodes: GraphQLCommentNode[],
): Record<number, string> {
  const threadNodeIds: Record<number, string> = {};
  const matchedIndices = new Set<number>();
  const unmatchedNodes = new Set(
    commentNodes.filter(
      (node): node is GraphQLCommentNode & { pullRequestThread: { id: string } } =>
        typeof node.pullRequestThread?.id === "string" &&
        node.pullRequestThread.id.length > 0,
    ),
  );

  const assignPass = (
    predicate: (entry: PostedCommentEntry, node: GraphQLCommentNode) => boolean,
  ) => {
    for (const node of [...unmatchedNodes]) {
      const match = postedEntries.find(
        (entry) => !matchedIndices.has(entry.originalIndex) && predicate(entry, node),
      );
      if (!match) continue;
      matchedIndices.add(match.originalIndex);
      unmatchedNodes.delete(node);
      threadNodeIds[match.originalIndex] = node.pullRequestThread!.id!;
    }
  };

  // Match strictly first (path + line/position + exact body), then relax for GitHub normalization.
  assignPass(
    (entry, node) =>
      node.path === entry.comment.path &&
      matchesCommentLocation(entry.comment, node) &&
      node.body === entry.comment.body,
  );
  assignPass(
    (entry, node) =>
      node.path === entry.comment.path &&
      matchesCommentLocation(entry.comment, node) &&
      (node.body ?? "").trim() === entry.comment.body.trim(),
  );
  assignPass(
    (entry, node) =>
      node.path === entry.comment.path && node.body === entry.comment.body,
  );
  assignPass(
    (entry, node) =>
      node.path === entry.comment.path &&
      matchesCommentLocation(entry.comment, node),
  );

  return threadNodeIds;
}

async function fetchReviewCommentNodes(
  graphql: NonNullable<GitHubRequestContext["graphql"]>,
  params: {
    owner: string;
    repo: string;
    pullNumber: number;
    reviewId: number;
    reviewNodeId?: string;
  },
): Promise<GraphQLCommentNode[]> {
  if (params.reviewNodeId) {
    const nodes: GraphQLCommentNode[] = [];
    let after: string | null = null;
    for (let page = 0; page < 10; page += 1) {
      const data: {
        node?: {
          comments?: {
            pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
            nodes?: GraphQLCommentNode[];
          };
        } | null;
      } = await graphql(REVIEW_COMMENTS_BY_NODE_QUERY, {
        reviewId: params.reviewNodeId,
        after,
      });
      const comments = data?.node?.comments;
      if (comments?.nodes) nodes.push(...comments.nodes);
      if (!comments?.pageInfo?.hasNextPage || !comments.pageInfo.endCursor) {
        break;
      }
      after = comments.pageInfo.endCursor;
    }
    return nodes;
  }

  const data = await graphql<{
    repository?: {
      pullRequest?: {
        reviews?: {
          nodes?: Array<{
            databaseId?: number | null;
            comments?: { nodes?: GraphQLCommentNode[] };
          }>;
        };
      };
    };
  }>(REVIEW_COMMENTS_BY_PR_QUERY, {
    owner: params.owner,
    repo: params.repo,
    pullNumber: params.pullNumber,
  });

  const reviews = data?.repository?.pullRequest?.reviews?.nodes ?? [];
  const matchingReview = reviews.find((r) => r.databaseId === params.reviewId);
  return matchingReview?.comments?.nodes ?? [];
}

/** Best-effort GraphQL lookup mapping each posted comment's caller index to its pullRequestThread.id. */
export async function fetchThreadNodeIdsBestEffort(
  ctx: GitHubRequestContext,
  params: {
    owner: string;
    repo: string;
    pullNumber: number;
    reviewId: number;
    reviewNodeId?: string;
    postedEntries: PostedCommentEntry[];
  },
): Promise<Record<number, string> | undefined> {
  if (params.postedEntries.length === 0 || !ctx.graphql) return undefined;

  try {
    const commentNodes = await fetchReviewCommentNodes(ctx.graphql, params);
    const resolved = matchThreadNodeIds(params.postedEntries, commentNodes);
    return Object.keys(resolved).length > 0 ? resolved : undefined;
  } catch (error) {
    logger.warn("Failed to fetch GitHub review thread node IDs", {
      owner: params.owner,
      repo: params.repo,
      pullNumber: params.pullNumber,
      reviewId: params.reviewId,
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}
