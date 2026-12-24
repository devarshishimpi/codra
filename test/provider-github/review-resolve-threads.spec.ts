import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  GitHubClient,
  GitHubError,
  GitHubService,
} from "@codraoss/provider-github";
import { setLoggerSink } from "@codraoss/core/logger";
import { resolveReviewThread } from "../../packages/provider-github/src/review-resolve-threads";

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

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("resolveReviewThread", () => {
  it("executes the resolveReviewThread GraphQL mutation with threadId", async () => {
    const graphql = vi.fn().mockResolvedValue({
      resolveReviewThread: {
        thread: { id: "PRRT_123", isResolved: true },
      },
    });

    await resolveReviewThread({ graphql }, "PRRT_123");

    expect(graphql).toHaveBeenCalledTimes(1);
    expect(graphql).toHaveBeenCalledWith(
      expect.stringContaining("resolveReviewThread"),
      { threadId: "PRRT_123" },
      { retry: 0 },
    );
  });

  it("wires resolveReviewThread through GitHubService", async () => {
    const service = new GitHubService({} as never, "123");
    const internalClient = (service as unknown as { client: GitHubClient })
      .client;
    const graphqlSpy = vi
      .spyOn(internalClient, "graphql")
      .mockResolvedValue({
        resolveReviewThread: {
          thread: { id: "PRRT_svc", isResolved: true },
        },
      });

    await service.resolveReviewThread("PRRT_svc");

    expect(graphqlSpy).toHaveBeenCalledWith(
      expect.stringContaining("mutation ResolveReviewThread"),
      { threadId: "PRRT_svc" },
      { retry: 0 },
    );
  });

  it("treats already-resolved GraphQL errors gracefully without throwing", async () => {
    const graphql = vi.fn().mockRejectedValue(
      new GitHubError(
        422,
        JSON.stringify([{ message: "Thread is already resolved" }]),
        "/graphql",
        "GitHub GraphQL error: Thread is already resolved",
      ),
    );

    await expect(
      resolveReviewThread({ graphql }, "PRRT_already"),
    ).resolves.toBeUndefined();
    expect(graphql).toHaveBeenCalledTimes(1);
  });

  it("retries transient errors via withRetry before succeeding", async () => {
    const graphql = vi
      .fn()
      .mockRejectedValueOnce(
        new GitHubError(
          429,
          "rate limited",
          "/graphql",
          "rate limited",
          { "retry-after": "0" },
        ),
      )
      .mockResolvedValueOnce({
        resolveReviewThread: {
          thread: { id: "PRRT_retry", isResolved: true },
        },
      });

    await expect(
      resolveReviewThread({ graphql }, "PRRT_retry"),
    ).resolves.toBeUndefined();
    expect(graphql).toHaveBeenCalledTimes(2);
    expect(warnMessages).toContainEqual(
      expect.objectContaining({
        msg: expect.stringContaining("Retrying GitHub operation resolveReviewThread PRRT_retry"),
      }),
    );
  });

  it("rethrows non-already-resolved GraphQL errors after retries are exhausted", async () => {
    const graphql = vi.fn().mockRejectedValue(
      new GitHubError(
        422,
        JSON.stringify([{ message: "Could not resolve to a node with the global id of 'PRRT_bad'" }]),
        "/graphql",
        "GitHub GraphQL error: Could not resolve to a node",
      ),
    );

    await expect(
      resolveReviewThread({ graphql }, "PRRT_bad"),
    ).rejects.toThrow("GitHub GraphQL error");
    expect(graphql).toHaveBeenCalledTimes(1);
  });

  it("throws when GitHub reports isResolved=false", async () => {
    const graphql = vi.fn().mockResolvedValue({
      resolveReviewThread: {
        thread: { id: "PRRT_false", isResolved: false },
      },
    });

    await expect(
      resolveReviewThread({ graphql }, "PRRT_false"),
    ).rejects.toThrow("isResolved=false");
  });

  it("treats already-resolved plain Error instances gracefully without throwing", async () => {
    const graphql = vi
      .fn()
      .mockRejectedValue(new Error("Review thread is already resolved"));

    await expect(
      resolveReviewThread({ graphql }, "PRRT_already_plain"),
    ).resolves.toBeUndefined();
    expect(graphql).toHaveBeenCalledTimes(1);
  });

  it("skips when threadNodeId is empty or graphql is unavailable", async () => {
    const graphql = vi.fn();
    await resolveReviewThread({ graphql }, "");
    await resolveReviewThread({}, "PRRT_no_gql");
    expect(graphql).not.toHaveBeenCalled();
  });
});
