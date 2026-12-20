import { describe, expect, it, vi, beforeEach } from "vitest";
import { GitHubClient, GitHubService, postReview } from "@codraoss/provider-github";
import { setLoggerSink } from "@codraoss/core/logger";
import type { ReviewComment } from "@codraoss/core/ports";

const comment = (over: Partial<ReviewComment> = {}): ReviewComment => ({
  path: "src/app.ts",
  line: 12,
  body: "Something is wrong here.",
  ...over,
});

beforeEach(() => {
  setLoggerSink({
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {},
  });
});

describe("postReview GraphQL thread node ID extraction", () => {
  it("maps each posted comment index to its pullRequestThread.id via node(id)", async () => {
    const client = new GitHubClient({} as never, "123");
    vi.spyOn(client as any, "request").mockResolvedValue(
      new Response(JSON.stringify({ id: 101, node_id: "PRR_101" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const graphqlSpy = vi
      .spyOn(client, "graphql")
      .mockResolvedValue({
        node: {
          comments: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                path: "src/a.ts",
                line: 10,
                originalLine: 10,
                position: null,
                originalPosition: null,
                body: "First finding",
                pullRequestThread: { id: "PRRT_a" },
              },
              {
                path: "src/c.ts",
                line: 30,
                originalLine: 30,
                position: null,
                originalPosition: null,
                body: "Third finding",
                pullRequestThread: { id: "PRRT_c" },
              },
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
        // Unaddressable: dropped before POST, so index 1 is omitted.
        comment({ path: "src/b.ts", line: 0, position: 0, body: "Unaddressable" }),
        comment({ path: "src/c.ts", line: 30, body: "Third finding" }),
      ],
    });

    expect(graphqlSpy).toHaveBeenCalledTimes(1);
    expect(graphqlSpy).toHaveBeenCalledWith(
      expect.stringContaining("pullRequestThread"),
      expect.objectContaining({ reviewId: "PRR_101", after: null }),
    );
    expect(review.id).toBe(101);
    expect(review.postedIndices).toEqual([0, 2]);
    expect(review.threadNodeIds).toEqual({
      0: "PRRT_a",
      2: "PRRT_c",
    });
  });

  it("propagates threadNodeIds through GitHubService.createReview", async () => {
    const service = new GitHubService({} as never, "123");
    const internalClient = (service as unknown as { client: GitHubClient }).client;
    vi.spyOn(internalClient as any, "request").mockResolvedValue(
      new Response(JSON.stringify({ id: 202, node_id: "PRR_202" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.spyOn(internalClient, "graphql").mockResolvedValue({
      node: {
        comments: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [
            {
              path: "src/app.ts",
              line: 12,
              originalLine: 12,
              body: "Something is wrong here.",
              pullRequestThread: { id: "PRRT_svc" },
            },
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

    expect(review).toEqual({
      id: 202,
      postedIndices: [0],
      threadNodeIds: { 0: "PRRT_svc" },
    });
  });

  it("preserves 422 salvage behavior and maps threadNodeIds only for salvaged indices", async () => {
    const client = new GitHubClient({} as never, "123");
    let call = 0;
    vi.spyOn(client as any, "request").mockImplementation(async () => {
      call += 1;
      if (call === 1) {
        return new Response(
          JSON.stringify({
            message: "Validation Failed",
            errors: [
              {
                resource: "PullRequestReviewComment",
                field: "comments[1].line",
                code: "custom",
                message: "line must be part of the diff",
              },
            ],
          }),
          { status: 422 },
        );
      }
      return new Response(JSON.stringify({ id: 303, node_id: "PRR_303" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.spyOn(client, "graphql").mockResolvedValue({
      node: {
        comments: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [
            {
              path: "src/good.ts",
              line: 10,
              originalLine: 10,
              body: "Valid comment",
              pullRequestThread: { id: "PRRT_good" },
            },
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

    expect(review.id).toBe(303);
    expect(review.postedIndices).toEqual([0]);
    expect(review.threadNodeIds).toEqual({ 0: "PRRT_good" });
  });

  it("skips GraphQL lookup when all comments are dropped (422 fallback or empty)", async () => {
    const graphql = vi.fn();
    const request = vi
      .fn()
      .mockResolvedValueOnce(
        new Response('{"message":"line must be part of the diff"}', {
          status: 422,
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 404, node_id: "PRR_404" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );

    const review = await postReview(
      {
        request,
        requestAndCheck: request,
        graphql,
      },
      "acme",
      "widgets",
      7,
      {
        commitSha: "abc123",
        event: "COMMENT",
        body: "summary",
        comments: [comment()],
      },
    );

    expect(review).toEqual({ id: 404, postedIndices: [] });
    expect(graphql).not.toHaveBeenCalled();
  });

  it("falls back to repository.pullRequest.reviews when REST response omits node_id", async () => {
    const graphql = vi.fn().mockResolvedValue({
      repository: {
        pullRequest: {
          reviews: {
            nodes: [
              {
                databaseId: 505,
                comments: {
                  nodes: [
                    {
                      path: "src/app.ts",
                      line: 12,
                      originalLine: 12,
                      body: "Something is wrong here.",
                      pullRequestThread: { id: "PRRT_fallback" },
                    },
                  ],
                },
              },
            ],
          },
        },
      },
    });
    const request = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ id: 505 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const review = await postReview(
      { request, requestAndCheck: request, graphql },
      "acme",
      "widgets",
      7,
      {
        commitSha: "abc123",
        event: "COMMENT",
        body: "summary",
        comments: [comment()],
      },
    );

    expect(review).toEqual({
      id: 505,
      postedIndices: [0],
      threadNodeIds: { 0: "PRRT_fallback" },
    });
  });

  it("follows GraphQL pagination when comments span multiple pages", async () => {
    const graphql = vi
      .fn()
      .mockResolvedValueOnce({
        node: {
          comments: {
            pageInfo: { hasNextPage: true, endCursor: "cursor-1" },
            nodes: [
              {
                path: "src/a.ts",
                line: 1,
                body: "First",
                pullRequestThread: { id: "PRRT_1" },
              },
            ],
          },
        },
      })
      .mockResolvedValueOnce({
        node: {
          comments: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                path: "src/b.ts",
                line: 2,
                body: "Second",
                pullRequestThread: { id: "PRRT_2" },
              },
            ],
          },
        },
      });
    const request = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ id: 606, node_id: "PRR_606" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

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

    expect(graphql).toHaveBeenCalledTimes(2);
    expect(review.threadNodeIds).toEqual({ 0: "PRRT_1", 1: "PRRT_2" });
  });

  it("does not fail the review if GraphQL lookup throws", async () => {
    const request = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ id: 707, node_id: "PRR_707" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const graphql = vi.fn().mockRejectedValue(new Error("GraphQL 502 Bad Gateway"));

    const review = await postReview(
      { request, requestAndCheck: request, graphql },
      "acme",
      "widgets",
      7,
      {
        commitSha: "abc123",
        event: "COMMENT",
        body: "summary",
        comments: [comment()],
      },
    );

    expect(request).toHaveBeenCalledTimes(1);
    expect(graphql).toHaveBeenCalledTimes(1);
    expect(review).toEqual({ id: 707, postedIndices: [0] });
  });
});
