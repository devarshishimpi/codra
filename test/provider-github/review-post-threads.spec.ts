import { beforeEach, describe, expect, it, vi } from "vitest";
import { GitHubClient, GitHubService, postReview } from "@codraoss/provider-github";
import { setLoggerSink } from "@codraoss/core/logger";
import type { ReviewComment } from "@codraoss/core/ports";

const comment = (over: Partial<ReviewComment> = {}): ReviewComment => ({
  path: "src/app.ts",
  line: 12,
  body: "Something is wrong here.",
  ...over,
});

const jsonRes = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });

const warnMessages: Array<{ msg: string; data?: unknown }> = [];

beforeEach(() => {
  warnMessages.length = 0;
  setLoggerSink({
    info: () => {},
    warn: (msg, data) => warnMessages.push({ msg, data }),
    error: () => {},
    debug: () => {},
  });
});

describe("postReview GraphQL thread node ID extraction", () => {
  it("maps each posted comment index to its pullRequestThread.id via node(id)", async () => {
    const client = new GitHubClient({} as never, "123");
    vi.spyOn(client as any, "request").mockResolvedValue(
      jsonRes({ id: 101, node_id: "PRR_101" }),
    );
    const graphqlSpy = vi.spyOn(client, "graphql").mockResolvedValue({
      node: {
        comments: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [
            { path: "src/a.ts", line: 10, body: "First finding", diffSide: "RIGHT", pullRequestThread: { id: "PRRT_a" } },
            { path: "src/c.ts", line: 30, body: "Third finding", diffSide: "RIGHT", pullRequestThread: { id: "PRRT_c" } },
          ],
        },
      },
    });

    const review = await client.createReview("acme", "widgets", 7, {
      commitSha: "abc123",
      event: "COMMENT",
      body: "summary",
      comments: [
        comment({ path: "src/a.ts", line: 10, body: "First finding" }),
        comment({ path: "src/b.ts", line: 0, position: 0, body: "Unaddressable" }),
        comment({ path: "src/c.ts", line: 30, body: "Third finding" }),
      ],
    });

    expect(graphqlSpy).toHaveBeenCalledWith(
      expect.stringContaining("pullRequestThread"),
      expect.objectContaining({ reviewId: "PRR_101", after: null }),
      expect.objectContaining({
        allowPartialData: true,
        retry: { maxRetries: 0, retryServerErrors: false },
      }),
    );
    expect(review).toEqual({
      id: 101,
      postedIndices: [0, 2],
      threadNodeIds: { 0: "PRRT_a", 2: "PRRT_c" },
    });
  });

  it("propagates threadNodeIds through GitHubService.createReview", async () => {
    const service = new GitHubService({} as never, "123");
    const internalClient = (service as unknown as { client: GitHubClient }).client;
    vi.spyOn(internalClient as any, "request").mockResolvedValue(
      jsonRes({ id: 202, node_id: "PRR_202" }),
    );
    vi.spyOn(internalClient, "graphql").mockResolvedValue({
      node: {
        comments: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [
            { path: "src/app.ts", line: 12, body: "Something is wrong here.", pullRequestThread: { id: "PRRT_svc" } },
          ],
        },
      },
    });

    const review = await service.createReview("acme", "widgets", 7, {
      commitSha: "abc123",
      event: "COMMENT",
      body: "summary",
      comments: [comment()],
    });
    expect(review).toEqual({ id: 202, postedIndices: [0], threadNodeIds: { 0: "PRRT_svc" } });
  });

  it("preserves 422 salvage behavior and maps threadNodeIds only for salvaged indices", async () => {
    const client = new GitHubClient({} as never, "123");
    let call = 0;
    vi.spyOn(client as any, "request").mockImplementation(async () => {
      call += 1;
      if (call === 1) {
        return jsonRes(
          { message: "Validation Failed", errors: [{ field: "comments[1].line" }] },
          422,
        );
      }
      return jsonRes({ id: 303, node_id: "PRR_303" });
    });
    vi.spyOn(client, "graphql").mockResolvedValue({
      node: {
        comments: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [
            { path: "src/good.ts", line: 10, body: "Valid comment", pullRequestThread: { id: "PRRT_good" } },
          ],
        },
      },
    });

    const review = await client.createReview("acme", "widgets", 7, {
      commitSha: "abc123",
      event: "COMMENT",
      body: "summary",
      comments: [
        comment({ path: "src/good.ts", line: 10, body: "Valid comment" }),
        comment({ path: "src/bad.ts", line: 99, body: "Out of diff comment" }),
      ],
    });
    expect(review).toEqual({ id: 303, postedIndices: [0], threadNodeIds: { 0: "PRRT_good" } });
  });

  it("skips GraphQL lookup when all comments are dropped (422 fallback or empty)", async () => {
    const graphql = vi.fn();
    const request = vi
      .fn()
      .mockResolvedValueOnce(jsonRes({ message: "line must be part of the diff" }, 422))
      .mockResolvedValueOnce(jsonRes({ id: 404, node_id: "PRR_404" }));

    const review = await postReview(
      { request, requestAndCheck: request, graphql },
      "acme",
      "widgets",
      7,
      { commitSha: "abc123", event: "COMMENT", body: "summary", comments: [comment()] },
    );
    expect(review).toEqual({ id: 404, postedIndices: [] });
    expect(graphql).not.toHaveBeenCalled();
  });

  it("paginates PR review fallback (>20 reviews) and feeds review.id into node pagination (>100 comments)", async () => {
    const graphql = vi
      .fn()
      .mockResolvedValueOnce({
        repository: {
          pullRequest: {
            reviews: {
              pageInfo: { hasPreviousPage: true, startCursor: "rev-cursor-1" },
              nodes: [{ id: "PRR_other", databaseId: 999, comments: { nodes: [] } }],
            },
          },
        },
      })
      .mockResolvedValueOnce({
        repository: {
          pullRequest: {
            reviews: {
              pageInfo: { hasPreviousPage: false, startCursor: null },
              nodes: [
                {
                  id: "PRR_505",
                  databaseId: 505,
                  comments: {
                    pageInfo: { hasNextPage: true, endCursor: "c-page-1" },
                    nodes: [
                      { path: "src/a.ts", line: 1, body: "First", pullRequestThread: { id: "PRRT_1" } },
                    ],
                  },
                },
              ],
            },
          },
        },
      })
      .mockResolvedValueOnce({
        node: {
          comments: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              { path: "src/b.ts", line: 2, body: "Second", pullRequestThread: { id: "PRRT_2" } },
            ],
          },
        },
      });
    const request = vi.fn().mockResolvedValue(jsonRes({ id: 505 }));

    const review = await postReview(
      { request, requestAndCheck: request, graphql },
      "acme",
      "widgets",
      7,
      {
        commitSha: "abc123",
        event: "COMMENT",
        body: "summary",
        comments: [
          comment({ path: "src/a.ts", line: 1, body: "First" }),
          comment({ path: "src/b.ts", line: 2, body: "Second" }),
        ],
      },
    );

    expect(graphql).toHaveBeenCalledTimes(3);
    expect(graphql).toHaveBeenNthCalledWith(
      3,
      expect.stringContaining("node(id: $reviewId)"),
      { reviewId: "PRR_505", after: "c-page-1" },
      expect.any(Object),
    );
    expect(review.threadNodeIds).toEqual({ 0: "PRRT_1", 1: "PRRT_2" });
  });

  it("exits pagination early once all posted comments are matched", async () => {
    const graphql = vi.fn().mockResolvedValueOnce({
      node: {
        comments: {
          pageInfo: { hasNextPage: true, endCursor: "cursor-unused" },
          nodes: [{ path: "src/a.ts", line: 1, body: "First", pullRequestThread: { id: "PRRT_1" } }],
        },
      },
    });
    const request = vi.fn().mockResolvedValue(jsonRes({ id: 606, node_id: "PRR_606" }));

    const review = await postReview(
      { request, requestAndCheck: request, graphql },
      "acme",
      "widgets",
      7,
      { commitSha: "abc123", event: "COMMENT", body: "summary", comments: [comment({ path: "src/a.ts", line: 1, body: "First" })] },
    );

    expect(graphql).toHaveBeenCalledTimes(1);
    expect(review.threadNodeIds).toEqual({ 0: "PRRT_1" });
  });

  it("warns when pagination cap is exhausted with hasNextPage still true", async () => {
    const graphql = vi.fn().mockImplementation(async (_q, vars: { after: string | null }) => ({
      node: {
        comments: {
          pageInfo: { hasNextPage: true, endCursor: `next-${vars.after ?? "0"}` },
          nodes: [],
        },
      },
    }));
    const request = vi.fn().mockResolvedValue(jsonRes({ id: 607, node_id: "PRR_607" }));

    const review = await postReview(
      { request, requestAndCheck: request, graphql },
      "acme",
      "widgets",
      7,
      { commitSha: "abc123", event: "COMMENT", body: "summary", comments: [comment()] },
    );

    expect(graphql).toHaveBeenCalledTimes(10);
    expect(review).toEqual({ id: 607, postedIndices: [0] });
    expect(warnMessages).toContainEqual(
      expect.objectContaining({
        msg: expect.stringContaining("pagination cap"),
      }),
    );
  });

  it("handles null/non-array comments.nodes and partial GraphQL errors", async () => {
    const client = new GitHubClient({} as never, "123");
    vi.spyOn(client, "getInstallationToken").mockResolvedValue("tok");
    vi.spyOn(client as any, "request").mockResolvedValue(
      jsonRes({ id: 608, node_id: "PRR_608" }),
    );
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        jsonRes({
          data: {
            node: {
              comments: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  null,
                  "bad-entry",
                  { path: "src/app.ts", line: 12, body: "Something is wrong here.", pullRequestThread: { id: "PRRT_partial" } },
                ],
              },
            },
          },
          errors: [{ message: "Field 'author' is restricted" }],
        }),
      );

    const review = await client.createReview("acme", "widgets", 7, {
      commitSha: "abc123",
      event: "COMMENT",
      body: "summary",
      comments: [comment()],
    });
    fetchSpy.mockRestore();
    expect(review.threadNodeIds).toEqual({ 0: "PRRT_partial" });

    // Non-array comments.nodes degrades cleanly without throwing.
    const graphql = vi.fn().mockResolvedValue({ node: { comments: { nodes: null } } });
    const req = vi.fn().mockResolvedValue(jsonRes({ id: 609, node_id: "PRR_609" }));
    const empty = await postReview(
      { request: req, requestAndCheck: req, graphql },
      "acme",
      "widgets",
      7,
      { commitSha: "abc123", event: "COMMENT", body: "summary", comments: [comment()] },
    );
    expect(empty).toEqual({ id: 609, postedIndices: [0] });
  });

  it("handles CRLF normalization, diffSide separation, and skips ambiguous pass 3/4 matches", async () => {
    const graphql = vi.fn().mockResolvedValue({
      node: {
        comments: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [
            { path: "src/a.ts", line: 10, diffSide: "LEFT", body: "Left\r\nbody", pullRequestThread: { id: "PRRT_left" } },
            { path: "src/a.ts", line: 10, diffSide: "RIGHT", body: "Right\r\nbody", pullRequestThread: { id: "PRRT_right" } },
            // Two comments on same path/line with altered bodies -> pass 4 must NOT guess ambiguously.
            { path: "src/dup.ts", line: 5, diffSide: "RIGHT", body: "GitHub edited 1", pullRequestThread: { id: "PRRT_d1" } },
            { path: "src/dup.ts", line: 5, diffSide: "RIGHT", body: "GitHub edited 2", pullRequestThread: { id: "PRRT_d2" } },
          ],
        },
      },
    });
    const request = vi.fn().mockResolvedValue(jsonRes({ id: 610, node_id: "PRR_610" }));

    const review = await postReview(
      { request, requestAndCheck: request, graphql },
      "acme",
      "widgets",
      7,
      {
        commitSha: "abc123",
        event: "COMMENT",
        body: "summary",
        comments: [
          comment({ path: "src/a.ts", line: 10, side: "LEFT", body: "Left\nbody" }),
          comment({ path: "src/a.ts", line: 10, side: "RIGHT", body: "Right\nbody" }),
          comment({ path: "src/dup.ts", line: 5, side: "RIGHT", body: "Original 1" }),
          comment({ path: "src/dup.ts", line: 5, side: "RIGHT", body: "Original 2" }),
        ],
      },
    );

    expect(review.threadNodeIds).toEqual({ 0: "PRRT_left", 1: "PRRT_right" });
  });

  it("does not retry best-effort GraphQL on 5xx or secondary rate limits", async () => {
    const client = new GitHubClient({} as never, "123");
    vi.spyOn(client, "getInstallationToken").mockResolvedValue("tok");
    vi.spyOn(client as any, "request").mockResolvedValue(
      jsonRes({ id: 707, node_id: "PRR_707" }),
    );
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(jsonRes({ message: "You have exceeded a secondary rate limit" }, 403));

    const review = await client.createReview("acme", "widgets", 7, {
      commitSha: "abc123",
      event: "COMMENT",
      body: "summary",
      comments: [comment()],
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(review).toEqual({ id: 707, postedIndices: [0] });
    fetchSpy.mockRestore();
  });
});
