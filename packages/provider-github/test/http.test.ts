import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { GitHubError, assertResponseOk, withRetry } from "../src/http";
import { logger } from "@codraoss/core/logger";

describe("GitHubError", () => {
  it("extracts allowlisted serializable headers and drops sensitive ones", () => {
    const headers = new Headers({
      "x-ratelimit-reset": "1700000000",
      "retry-after": "60",
      "set-cookie": "session=secret",
      "x-oauth-scopes": "repo",
    });
    const error = new GitHubError(
      403,
      "API rate limit exceeded",
      "/repos/owner/repo",
      "Request failed",
      headers,
    );

    expect(error.status).toBe(403);
    expect(error.body).toBe("API rate limit exceeded");
    expect(error.path).toBe("/repos/owner/repo");
    expect(error.message).toBe("Request failed");
    expect(error.headers).toEqual({
      "x-ratelimit-reset": "1700000000",
      "retry-after": "60",
    });
    expect(JSON.parse(JSON.stringify(error.headers))).toEqual({
      "x-ratelimit-reset": "1700000000",
      "retry-after": "60",
    });
  });

  it("handles omitted headers gracefully", () => {
    const error = new GitHubError(404, "Not Found", "/path", "Not found error");
    expect(error.headers).toBeUndefined();
  });
});

describe("assertResponseOk", () => {
  it("passes without throwing when response is ok", async () => {
    const response = new Response("ok", { status: 200 });
    await expect(assertResponseOk(response, "/test", "Test")).resolves.toBeUndefined();
  });

  it("throws GitHubError carrying allowlisted response headers on error", async () => {
    const headers = new Headers({
      "x-ratelimit-reset": "1700005000",
      "retry-after": "30",
      "set-cookie": "secret=1",
    });
    const response = new Response("API rate limit exceeded for user ID 12345", {
      status: 403,
      headers,
    });

    let caughtError: unknown;
    try {
      await assertResponseOk(response, "/repos/owner/repo/pulls", "Get PR");
    } catch (err) {
      caughtError = err;
    }

    expect(caughtError).toBeInstanceOf(GitHubError);
    const gitHubError = caughtError as GitHubError;
    expect(gitHubError.status).toBe(403);
    expect(gitHubError.body).toContain("API rate limit exceeded");
    expect(gitHubError.path).toBe("/repos/owner/repo/pulls");
    expect(gitHubError.headers).toEqual({
      "x-ratelimit-reset": "1700005000",
      "retry-after": "30",
    });
  });
});

describe("withRetry", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("detects and retries primary rate limit HTTP 403 errors with 'rate limit exceeded'", async () => {
    let callCount = 0;
    const fn = vi.fn(async () => {
      callCount++;
      if (callCount === 1) {
        throw new GitHubError(
          403,
          "API rate limit exceeded for user ID 123",
          "/repos/owner/repo",
          "rate limit error",
        );
      }
      return "success";
    });

    const promise = withRetry("testPrimaryRateLimit", fn, 2);

    // Advance fake timers so the delay resolves
    await vi.runAllTimersAsync();

    const result = await promise;
    expect(result).toBe("success");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("detects and retries primary rate limit HTTP 403 errors with 'api rate limit'", async () => {
    let callCount = 0;
    const fn = vi.fn(async () => {
      callCount++;
      if (callCount === 1) {
        throw new GitHubError(
          403,
          "Request forbidden by administrative API rate limit",
          "/repos/owner/repo",
          "rate limit error",
        );
      }
      return "recovered";
    });

    const promise = withRetry("testApiRateLimit", fn, 2);
    await vi.runAllTimersAsync();

    const result = await promise;
    expect(result).toBe("recovered");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("throws primary rate limit error when maxRetries exceeded", async () => {
    const fn = vi.fn(async () => {
      throw new GitHubError(
        403,
        "API rate limit exceeded",
        "/repos/owner/repo",
        "persistent rate limit",
      );
    });

    const promise = withRetry("testMaxRetries", fn, 2);
    promise.catch(() => {});

    await vi.runAllTimersAsync();

    await expect(promise).rejects.toThrow("persistent rate limit");
    expect(fn).toHaveBeenCalledTimes(3); // 1 initial + 2 retries
  });

  it("respects x-ratelimit-reset header for delay calculation", async () => {
    const fixedNow = 1_000_000_000_000; // ms
    vi.setSystemTime(fixedNow);

    const resetSeconds = Math.floor(fixedNow / 1000) + 15; // 15 seconds into future
    const expectedDelay = 15 * 1000 + 1000; // 16,000 ms

    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const warnSpy = vi.spyOn(logger, "warn");

    let callCount = 0;
    const fn = vi.fn(async () => {
      callCount++;
      if (callCount === 1) {
        const headers = new Headers({
          "x-ratelimit-reset": String(resetSeconds),
        });
        throw new GitHubError(
          403,
          "API rate limit exceeded",
          "/repos/owner/repo",
          "Rate limit",
          headers,
        );
      }
      return "done";
    });

    const promise = withRetry("testRateLimitReset", fn, 2);

    // Flush microtasks without advancing fake timers
    await Promise.resolve();
    await Promise.resolve();

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining(`in ${expectedDelay}ms`),
      expect.any(Object),
    );
    expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), expectedDelay);

    await vi.advanceTimersByTimeAsync(expectedDelay);

    const result = await promise;
    expect(result).toBe("done");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("respects retry-after header for delay calculation", async () => {
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const warnSpy = vi.spyOn(logger, "warn");

    let callCount = 0;
    const fn = vi.fn(async () => {
      callCount++;
      if (callCount === 1) {
        const headers = new Headers({
          "retry-after": "45",
        });
        throw new GitHubError(
          429,
          "Too Many Requests",
          "/repos/owner/repo",
          "Too many requests",
          headers,
        );
      }
      return "done-retry-after";
    });

    const promise = withRetry("testRetryAfter", fn, 2);

    const expectedDelay = 45 * 1000; // 45,000 ms
    await Promise.resolve();
    await Promise.resolve();

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining(`in ${expectedDelay}ms`),
      expect.any(Object),
    );
    expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), expectedDelay);

    await vi.advanceTimersByTimeAsync(expectedDelay);

    const result = await promise;
    expect(result).toBe("done-retry-after");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("falls back to secondary rate limit backoff with jitter when no headers present", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5); // jitterFactor = 1.0
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const warnSpy = vi.spyOn(logger, "warn");

    let callCount = 0;
    const fn = vi.fn(async () => {
      callCount++;
      if (callCount === 1) {
        throw new GitHubError(
          403,
          "You have exceeded a secondary rate limit.",
          "/repos/owner/repo",
          "Secondary rate limit",
        );
      }
      return "secondary-ok";
    });

    const promise = withRetry("testSecondaryBackoff", fn, 2);

    const expectedDelay = Math.pow(2, 1) * 30000; // 60,000 ms
    await vi.waitFor(() => expect(setTimeoutSpy).toHaveBeenCalled());

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining(`in ${expectedDelay}ms`),
      expect.any(Object),
    );
    expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), expectedDelay);

    await vi.advanceTimersByTimeAsync(expectedDelay);

    const result = await promise;
    expect(result).toBe("secondary-ok");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("falls back to exponential backoff with jitter for other errors without headers", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5); // jitterFactor = 1.0
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const warnSpy = vi.spyOn(logger, "warn");

    let callCount = 0;
    const fn = vi.fn(async () => {
      callCount++;
      if (callCount === 1) {
        throw new GitHubError(
          500,
          "Internal Server Error",
          "/repos/owner/repo",
          "Server error",
        );
      }
      return "500-recovered";
    });

    const promise = withRetry("test500Backoff", fn, 2);

    const expectedDelay = Math.pow(2, 1) * 1000; // 2000 ms
    await vi.waitFor(() => expect(setTimeoutSpy).toHaveBeenCalled());

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining(`in ${expectedDelay}ms`),
      expect.any(Object),
    );
    expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), expectedDelay);

    await vi.advanceTimersByTimeAsync(expectedDelay);

    const result = await promise;
    expect(result).toBe("500-recovered");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("does not retry non-retryable 403 errors (e.g. permission denied)", async () => {
    const fn = vi.fn(async () => {
      throw new GitHubError(
        403,
        "Resource not accessible by integration",
        "/repos/owner/repo",
        "Forbidden",
      );
    });

    await expect(withRetry("testForbidden", fn, 2)).rejects.toThrow("Forbidden");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("prioritizes retry-after over x-ratelimit-reset and ignores x-ratelimit-reset on 5xx errors", async () => {
    const fixedNow = 1_000_000_000_000;
    vi.setSystemTime(fixedNow);
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");

    const farReset = String(Math.floor(fixedNow / 1000) + 3600);
    let callCount = 0;
    const fn = vi.fn(async () => {
      callCount++;
      if (callCount === 1) {
        throw new GitHubError(
          403,
          "secondary rate limit",
          "/repos/o/r",
          "Secondary",
          new Headers({ "retry-after": "10", "x-ratelimit-reset": farReset }),
        );
      }
      if (callCount === 2) {
        throw new GitHubError(
          502,
          "Bad Gateway",
          "/repos/o/r",
          "502",
          new Headers({ "x-ratelimit-reset": farReset, "x-ratelimit-remaining": "4999" }),
        );
      }
      return "ok";
    });

    const promise = withRetry("testPrecedence", fn, 2);
    await vi.waitFor(() => expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 10_000));
    await vi.advanceTimersByTimeAsync(10_000);

    // 502 attempt 2 must use exponential backoff (4000ms), NOT x-ratelimit-reset (3600s)
    await vi.waitFor(() => expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 4_000));
    await vi.advanceTimersByTimeAsync(4_000);

    await expect(promise).resolves.toBe("ok");
  });

  it("detects 403 rate limits from x-ratelimit-remaining: 0 even when body is <unreadable>, and parses HTTP-date retry-after", async () => {
    const fixedNow = 1_700_000_000_000;
    vi.setSystemTime(fixedNow);
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const httpDate = new Date(fixedNow + 12_000).toUTCString();

    let calls = 0;
    const fn = vi.fn(async () => {
      calls++;
      if (calls === 1) {
        throw new GitHubError(
          403,
          "<unreadable>",
          "/repos/o/r",
          "403",
          new Headers({ "x-ratelimit-remaining": "0", "retry-after": httpDate }),
        );
      }
      return "ok";
    });

    const promise = withRetry("testHttpDate", fn, 2);
    await Promise.resolve();
    await Promise.resolve();
    expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 12_000);
    await vi.advanceTimersByTimeAsync(12_000);
    await expect(promise).resolves.toBe("ok");
  });

  it("fails fast when retry-after or x-ratelimit-reset exceeds maxDelayMs", async () => {
    const fn = vi.fn(async () => {
      throw new GitHubError(
        429,
        "Too Many Requests",
        "/repos/o/r",
        "Long retry",
        new Headers({ "retry-after": "3600" }),
      );
    });

    await expect(withRetry("testCap", fn, 2)).rejects.toThrow("Long retry");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("skips 5xx/timeout retries when retryServerErrors is false and supports AbortSignal", async () => {
    const fn502 = vi.fn(async () => {
      throw new GitHubError(502, "Bad Gateway", "/repos/o/r", "Bad Gateway");
    });
    await expect(
      withRetry("testNoPost502", fn502, { retryServerErrors: false }),
    ).rejects.toThrow("Bad Gateway");
    expect(fn502).toHaveBeenCalledTimes(1);

    const controller = new AbortController();
    const fnAbort = vi.fn(async () => {
      throw new GitHubError(429, "Too Many Requests", "/r", "429", new Headers({ "retry-after": "30" }));
    });
    const abortedPromise = withRetry("testAbort", fnAbort, { signal: controller.signal });
    await vi.waitFor(() => expect(fnAbort).toHaveBeenCalledTimes(1));
    controller.abort(new Error("cancelled"));
    await expect(abortedPromise).rejects.toThrow("cancelled");
  });
});
