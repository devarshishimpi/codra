import { logger } from "@codraoss/core/logger";
import type { GitHubRequestContext, GraphQLRequestOptions } from "./http";

export type PostedCommentPayload = {
  path: string;
  line?: number;
  side?: "LEFT" | "RIGHT";
  position?: number;
  body: string;
  databaseId?: number;
};

export type PostedCommentEntry = {
  originalIndex: number;
  comment: PostedCommentPayload;
};

type GraphQLCommentNode = {
  databaseId?: number | null;
  path?: string | null;
  line?: number | null;
  originalLine?: number | null;
  position?: number | null;
  originalPosition?: number | null;
  diffSide?: "LEFT" | "RIGHT" | string | null;
  body?: string | null;
  pullRequestThread?: { id?: string | null } | null;
};

type GraphQLReviewCommentConnection = {
  pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } | null;
  nodes?: unknown;
} | null;

const MAX_COMMENT_PAGES = 10;
const MAX_REVIEW_PAGES = 10;

const BEST_EFFORT_GRAPHQL_OPTIONS: GraphQLRequestOptions = {
  retry: { maxRetries: 0, retryServerErrors: false },
  allowPartialData: true,
};

const COMMENT_FIELDS = `
  databaseId
  path
  line
  originalLine
  position
  originalPosition
  diffSide
  body
  pullRequestThread {
    id
  }
`;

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
            ${COMMENT_FIELDS}
          }
        }
      }
    }
  }
`;

const REVIEW_COMMENTS_BY_PR_QUERY = `
  query GetPullRequestReviewThreads($owner: String!, $repo: String!, $pullNumber: Int!, $before: String) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $pullNumber) {
        reviews(last: 50, before: $before) {
          pageInfo {
            hasPreviousPage
            startCursor
          }
          nodes {
            id
            databaseId
            comments(first: 100) {
              pageInfo {
                hasNextPage
                endCursor
              }
              nodes {
                ${COMMENT_FIELDS}
              }
            }
          }
        }
      }
    }
  }
`;

function normalizeBody(body: string | null | undefined): string {
  return (body ?? "").replace(/\r\n/g, "\n");
}

function collectValidCommentNodes(rawNodes: unknown): GraphQLCommentNode[] {
  if (!Array.isArray(rawNodes)) return [];
  const valid: GraphQLCommentNode[] = [];
  for (const item of rawNodes) {
    if (item && typeof item === "object") {
      valid.push(item as GraphQLCommentNode);
    }
  }
  return valid;
}

function matchesCommentLocation(
  entry: PostedCommentPayload,
  node: GraphQLCommentNode,
): boolean {
  if (typeof entry.line === "number") {
    const lineMatches =
      node.line === entry.line || node.originalLine === entry.line;
    if (!lineMatches) return false;
    if (entry.side && node.diffSide != null) {
      return node.diffSide === entry.side;
    }
    return true;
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
        Boolean(node && typeof node === "object") &&
        typeof node.pullRequestThread?.id === "string" &&
        node.pullRequestThread.id.length > 0,
    ),
  );

  const assignGreedy = (
    predicate: (entry: PostedCommentEntry, node: GraphQLCommentNode) => boolean,
  ) => {
    for (const node of [...unmatchedNodes]) {
      const match = postedEntries.find(
        (entry) => !matchedIndices.has(entry.originalIndex) && predicate(entry, node),
      );
      if (!match) continue;
      matchedIndices.add(match.originalIndex);
      unmatchedNodes.delete(node);
      threadNodeIds[match.originalIndex] = node.pullRequestThread.id;
    }
  };

  const assignUniqueOnly = (
    predicate: (entry: PostedCommentEntry, node: GraphQLCommentNode) => boolean,
  ) => {
    const remainingEntries = postedEntries.filter(
      (entry) => !matchedIndices.has(entry.originalIndex),
    );
    const remainingNodes = [...unmatchedNodes];
    const uniquePairs: Array<{ entry: PostedCommentEntry; node: typeof remainingNodes[number] }> = [];

    for (const entry of remainingEntries) {
      const matchingNodes = remainingNodes.filter((node) => predicate(entry, node));
      if (matchingNodes.length !== 1) continue;
      const candidateNode = matchingNodes[0];
      const matchingEntries = remainingEntries.filter((e) => predicate(e, candidateNode));
      if (matchingEntries.length === 1) {
        uniquePairs.push({ entry, node: candidateNode });
      }
    }

    for (const { entry, node } of uniquePairs) {
      matchedIndices.add(entry.originalIndex);
      unmatchedNodes.delete(node);
      threadNodeIds[entry.originalIndex] = node.pullRequestThread.id;
    }
  };

  // Pass 0: databaseId if caller supplied it.
  assignGreedy(
    (entry, node) =>
      typeof entry.comment.databaseId === "number" &&
      node.databaseId === entry.comment.databaseId,
  );
  // Pass 1: path + line/position (+ diffSide) + normalized body.
  assignGreedy(
    (entry, node) =>
      node.path === entry.comment.path &&
      matchesCommentLocation(entry.comment, node) &&
      normalizeBody(node.body) === normalizeBody(entry.comment.body),
  );
  // Pass 2: path + line/position (+ diffSide) + trimmed normalized body.
  assignGreedy(
    (entry, node) =>
      node.path === entry.comment.path &&
      matchesCommentLocation(entry.comment, node) &&
      normalizeBody(node.body).trim() === normalizeBody(entry.comment.body).trim(),
  );
  // Pass 3 & 4: only unambiguously unique 1-to-1 matches among remaining candidates.
  assignUniqueOnly(
    (entry, node) =>
      node.path === entry.comment.path &&
      normalizeBody(node.body) === normalizeBody(entry.comment.body),
  );
  assignUniqueOnly(
    (entry, node) =>
      node.path === entry.comment.path &&
      matchesCommentLocation(entry.comment, node),
  );

  return threadNodeIds;
}

async function paginateReviewCommentsByNodeId(
  graphql: NonNullable<GitHubRequestContext["graphql"]>,
  params: {
    owner: string;
    repo: string;
    pullNumber: number;
    reviewId: number;
    reviewNodeId: string;
    postedEntries: PostedCommentEntry[];
    initialNodes?: GraphQLCommentNode[];
    initialAfter?: string | null;
  },
): Promise<Record<number, string>> {
  const nodes: GraphQLCommentNode[] = [...(params.initialNodes ?? [])];
  let resolved = matchThreadNodeIds(params.postedEntries, nodes);
  if (Object.keys(resolved).length >= params.postedEntries.length) {
    return resolved;
  }

  let after: string | null = params.initialAfter ?? null;
  for (let page = 0; page < MAX_COMMENT_PAGES; page += 1) {
    const data: {
      node?: { comments?: GraphQLReviewCommentConnection } | null;
    } = await graphql(
      REVIEW_COMMENTS_BY_NODE_QUERY,
      { reviewId: params.reviewNodeId, after },
      BEST_EFFORT_GRAPHQL_OPTIONS,
    );
    const comments = data?.node?.comments;
    nodes.push(...collectValidCommentNodes(comments?.nodes));
    resolved = matchThreadNodeIds(params.postedEntries, nodes);
    if (Object.keys(resolved).length >= params.postedEntries.length) {
      return resolved;
    }
    const hasNext = Boolean(comments?.pageInfo?.hasNextPage);
    const endCursor = comments?.pageInfo?.endCursor ?? null;
    if (!hasNext || !endCursor) {
      return resolved;
    }
    if (page === MAX_COMMENT_PAGES - 1) {
      logger.warn(
        "Hit GraphQL pagination cap while fetching review comment thread node IDs",
        {
          owner: params.owner,
          repo: params.repo,
          pullNumber: params.pullNumber,
          reviewId: params.reviewId,
          pagesFetched: MAX_COMMENT_PAGES,
          matchedCount: Object.keys(resolved).length,
          expectedCount: params.postedEntries.length,
        },
      );
      return resolved;
    }
    after = endCursor;
  }
  return resolved;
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
    let resolved: Record<number, string> = {};
    if (params.reviewNodeId) {
      resolved = await paginateReviewCommentsByNodeId(ctx.graphql, {
        ...params,
        reviewNodeId: params.reviewNodeId,
      });
    } else {
      let before: string | null = null;
      for (let page = 0; page < MAX_REVIEW_PAGES; page += 1) {
        const data: {
          repository?: {
            pullRequest?: {
              reviews?: {
                pageInfo?: { hasPreviousPage?: boolean; startCursor?: string | null } | null;
                nodes?: unknown;
              } | null;
            } | null;
          } | null;
        } = await ctx.graphql(
          REVIEW_COMMENTS_BY_PR_QUERY,
          {
            owner: params.owner,
            repo: params.repo,
            pullNumber: params.pullNumber,
            before,
          },
          BEST_EFFORT_GRAPHQL_OPTIONS,
        );
        const reviewsConn = data?.repository?.pullRequest?.reviews;
        const reviewNodes = Array.isArray(reviewsConn?.nodes) ? reviewsConn.nodes : [];
        const match = reviewNodes.find(
          (r): r is {
            id?: string | null;
            databaseId?: number | null;
            comments?: GraphQLReviewCommentConnection;
          } => Boolean(r && typeof r === "object" && (r as { databaseId?: unknown }).databaseId === params.reviewId),
        );
        if (match) {
          const initialNodes = collectValidCommentNodes(match.comments?.nodes);
          resolved = matchThreadNodeIds(params.postedEntries, initialNodes);
          const hasNext = Boolean(match.comments?.pageInfo?.hasNextPage);
          const endCursor = match.comments?.pageInfo?.endCursor ?? null;
          if (
            hasNext &&
            endCursor &&
            match.id &&
            Object.keys(resolved).length < params.postedEntries.length
          ) {
            resolved = await paginateReviewCommentsByNodeId(ctx.graphql, {
              ...params,
              reviewNodeId: match.id,
              initialNodes,
              initialAfter: endCursor,
            });
          }
          break;
        }
        const hasPrev = Boolean(reviewsConn?.pageInfo?.hasPreviousPage);
        const startCursor = reviewsConn?.pageInfo?.startCursor ?? null;
        if (!hasPrev || !startCursor) break;
        before = startCursor;
      }
    }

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
