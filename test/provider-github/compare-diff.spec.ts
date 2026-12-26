import { afterEach, describe, expect, it, vi } from "vitest";
import { GitHubClient, GitHubError } from "@codraoss/provider-github";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function makeClient() {
  const client = new GitHubClient(
    {
      APP_KV: { get: async () => null, put: async () => {}, delete: async () => {} },
    } as unknown as ConstructorParameters<typeof GitHubClient>[0],
    "42",
  );
  vi.spyOn(client, "getInstallationToken").mockResolvedValue("fake-token");
  return client;
}

function mockCompareJsonFallback(jsonPayload: unknown) {
  const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
    const accept = new Headers(init?.headers).get("Accept");
    if (accept === "application/vnd.github.v3.diff") {
      return new Response(
        JSON.stringify({ message: "Diff exceeded the maximum number of lines", errors: [{ code: "too_large" }] }),
        { status: 406, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(JSON.stringify(jsonPayload), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
  globalThis.fetch = fetchMock as typeof globalThis.fetch;
  return fetchMock;
}

const sampleFile = (index: number) => ({
  filename: `src/file-${index}.ts`,
  status: "modified",
  patch: "@@ -1,1 +1,1 @@\n-old\n+new",
});

describe("GitHubClient.getCompareDiff incomplete/diverged guards", () => {
  it("returns the raw unified diff unchanged when GitHub serves v3.diff", async () => {
    const fetchMock = vi.fn(async () => new Response("diff --git a/a.ts b/a.ts\n", { status: 200 }));
    globalThis.fetch = fetchMock as typeof globalThis.fetch;

    const client = makeClient();
    await expect(client.getCompareDiff("acme", "widgets", "aaa111", "bbb222")).resolves.toContain(
      "diff --git a/a.ts b/a.ts",
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("rebuilds JSON diff when compare status is ahead and within GitHub limits", async () => {
    mockCompareJsonFallback({ status: "ahead", total_commits: 2, files: [sampleFile(0)] });
    const diff = await makeClient().getCompareDiff("acme", "widgets", "aaa111", "bbb222");
    expect(diff).toContain("src/file-0.ts");
  });

  it.each(["diverged", "behind"] as const)("rejects %s compare responses", async (status) => {
    mockCompareJsonFallback({ status, total_commits: 1, files: [sampleFile(0)] });
    await expect(makeClient().getCompareDiff("acme", "widgets", "aaa111", "bbb222")).rejects.toThrow(
      new RegExp(status, "i"),
    );
  });

  it("rejects compare JSON truncated at 300 files or 250 commits", async () => {
    const files300 = Array.from({ length: 300 }, (_, i) => sampleFile(i));
    mockCompareJsonFallback({ status: "ahead", total_commits: 1, files: files300 });
    await expect(makeClient().getCompareDiff("acme", "widgets", "aaa111", "bbb222")).rejects.toThrow(
      /truncated/i,
    );

    mockCompareJsonFallback({ status: "ahead", total_commits: 250, files: [sampleFile(0)] });
    await expect(makeClient().getCompareDiff("acme", "widgets", "aaa111", "bbb222")).rejects.toThrow(
      /truncated/i,
    );

    const commits250 = Array.from({ length: 250 }, () => ({}));
    mockCompareJsonFallback({ status: "ahead", commits: commits250, files: [sampleFile(0)] });
    await expect(makeClient().getCompareDiff("acme", "widgets", "aaa111", "bbb222")).rejects.toThrow(
      /truncated/i,
    );
  });

  it("propagates non-406 GitHub errors without falling back to JSON compare", async () => {
    const fetchMock = vi.fn(async () => new Response("Not Found", { status: 404 }));
    globalThis.fetch = fetchMock as typeof globalThis.fetch;

    await expect(makeClient().getCompareDiff("acme", "widgets", "aaa111", "bbb222")).rejects.toBeInstanceOf(
      GitHubError,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
