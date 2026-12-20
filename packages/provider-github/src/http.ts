import { logger } from "@codraoss/core/logger";
import { withTimeout } from "@codraoss/core/timeout";

const ALLOWED_ERROR_HEADERS = [
  "retry-after",
  "x-ratelimit-reset",
  "x-ratelimit-remaining",
  "x-ratelimit-limit",
  "x-github-request-id",
] as const;

const DEFAULT_MAX_RETRY_DELAY_MS = 60_000;

function sanitizeGitHubHeaders(
  headers?: Headers | Record<string, string | undefined>,
): Record<string, string> | undefined {
  if (!headers) return undefined;
  const out: Record<string, string> = {};
  if (typeof (headers as Headers).get === "function") {
    for (const key of ALLOWED_ERROR_HEADERS) {
      const value = (headers as Headers).get(key);
      if (typeof value === "string" && value.length > 0) {
        out[key] = value;
      }
    }
  } else {
    const allowed = new Set<string>(ALLOWED_ERROR_HEADERS);
    for (const [key, value] of Object.entries(headers)) {
      const lower = key.toLowerCase();
      if (allowed.has(lower) && typeof value === "string" && value.length > 0) {
        out[lower] = value;
      }
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export class GitHubError extends Error {
  public readonly headers?: Record<string, string>;

  constructor(
    public readonly status: number,
    public readonly body: string,
    public readonly path: string,
    message: string,
    headers?: Headers | Record<string, string | undefined>,
  ) {
    super(message);
    this.name = "GitHubError";
    this.headers = sanitizeGitHubHeaders(headers);
  }
}

export async function assertResponseOk(
  response: Response,
  path: string,
  action: string,
) {
  if (!response.ok) {
    let errText;
    try {
      errText = await response.text();
    } catch {
      errText = "<unreadable>";
    }
    throw new GitHubError(
      response.status,
      errText,
      path,
      `${action} failed with ${response.status}: ${errText}`,
      response.headers,
    );
  }
}

// 406 too_large beyond 20,000 lines diff cap.
export function isDiffTooLargeError(error: unknown): boolean {
  return (
    error instanceof GitHubError &&
    error.status === 406 &&
    /too_large|maximum number of lines/i.test(error.body ?? "")
  );
}

function getHeader(
  headers: Record<string, string> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  return headers[name.toLowerCase()];
}

function parseRetryAfterMs(raw: string | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed) * 1000;
  }
  const timestamp = Date.parse(trimmed);
  if (!Number.isNaN(timestamp)) {
    return Math.max(0, timestamp - Date.now());
  }
  return null;
}

function parseRateLimitResetMs(raw: string | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  return Math.max(0, Number(trimmed) * 1000 - Date.now()) + 1000;
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export type RetryOptions = {
  maxRetries?: number;
  maxDelayMs?: number;
  signal?: AbortSignal;
  retryServerErrors?: boolean;
};

export async function withRetry<T>(
  operation: string,
  fn: () => Promise<T>,
  maxRetriesOrOptions: number | RetryOptions = 2,
): Promise<T> {
  const opts: RetryOptions =
    typeof maxRetriesOrOptions === "number"
      ? { maxRetries: maxRetriesOrOptions }
      : maxRetriesOrOptions;
  const maxRetries = opts.maxRetries ?? 2;
  const maxDelayMs = opts.maxDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;
  const retryServerErrors = opts.retryServerErrors ?? true;
  const signal = opts.signal;

  let attempt = 0;
  while (true) {
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException("Aborted", "AbortError");
    }
    try {
      return await fn();
    } catch (error: any) {
      attempt++;
      const lowerBody =
        error instanceof GitHubError ? error.body?.toLowerCase() ?? "" : "";
      const retryAfterHeader =
        error instanceof GitHubError
          ? getHeader(error.headers, "retry-after")
          : undefined;
      const remainingHeader =
        error instanceof GitHubError
          ? getHeader(error.headers, "x-ratelimit-remaining")
          : undefined;
      const resetHeader =
        error instanceof GitHubError
          ? getHeader(error.headers, "x-ratelimit-reset")
          : undefined;

      const isSecondaryRateLimit =
        error instanceof GitHubError &&
        error.status === 403 &&
        (lowerBody.includes("secondary rate limit") ||
          lowerBody.includes("abuse detection"));

      const isPrimaryRateLimit =
        error instanceof GitHubError &&
        error.status === 403 &&
        (lowerBody.includes("rate limit exceeded") ||
          lowerBody.includes("api rate limit") ||
          remainingHeader === "0");

      const isRateLimit =
        isSecondaryRateLimit ||
        isPrimaryRateLimit ||
        (error instanceof GitHubError &&
          error.status === 403 &&
          retryAfterHeader !== undefined) ||
        (error instanceof GitHubError && error.status === 429);

      const isServerOrTimeoutError =
        (error instanceof GitHubError && error.status >= 500) ||
        error?.name === "TimeoutError" ||
        (typeof error?.message === "string" && error.message.includes("timeout"));

      const isRetryable =
        isRateLimit || (retryServerErrors && isServerOrTimeoutError);

      if (!isRetryable || attempt > maxRetries) {
        throw error;
      }

      const retryAfterMs = parseRetryAfterMs(retryAfterHeader);
      const resetMs =
        retryAfterMs === null && (isPrimaryRateLimit || remainingHeader === "0")
          ? parseRateLimitResetMs(resetHeader)
          : null;

      let delay: number;
      if (retryAfterMs !== null) {
        if (retryAfterMs > maxDelayMs) {
          throw error;
        }
        delay = retryAfterMs;
      } else if (resetMs !== null) {
        if (resetMs > maxDelayMs) {
          throw error;
        }
        delay = resetMs;
      } else {
        const base = isSecondaryRateLimit
          ? Math.pow(2, attempt) * 30_000
          : Math.pow(2, attempt) * 1_000;
        const jitterFactor = 0.9 + Math.random() * 0.2;
        delay = Math.min(maxDelayMs, Math.round(base * jitterFactor));
      }

      logger.warn(
        `Retrying GitHub operation ${operation} (attempt ${attempt}/${maxRetries}) in ${delay}ms`,
        {
          status: error instanceof GitHubError ? error.status : undefined,
          error: error.message,
        },
      );
      await sleepWithSignal(delay, signal);
    }
  }
}

export function installationCacheKey(installationId: string) {
  return `install:${installationId}`;
}

export function encodeGitHubContentPath(path: string) {
  return path
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

export function repoApiPath(owner: string, repo: string) {
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
}

export type GraphQLRequestOptions = {
  retry?: number | RetryOptions;
  allowPartialData?: boolean;
};

export async function executeGraphQL<T>(params: {
  getToken: () => Promise<string>;
  userAgent: string;
  timeoutMs: number;
  tracker?: { incrementSubrequests(count?: number): void };
  query: string;
  variables: Record<string, unknown>;
  options?: GraphQLRequestOptions;
}): Promise<T> {
  return withRetry(
    "graphql",
    async () => {
      const token = await params.getToken();

      if (params.tracker) params.tracker.incrementSubrequests(1);
      const response = await withTimeout(
        "GitHub GraphQL",
        params.timeoutMs,
        (signal) =>
          fetch("https://api.github.com/graphql", {
            method: "POST",
            signal,
            headers: {
              Authorization: `Bearer ${token}`,
              "User-Agent": params.userAgent,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              query: params.query,
              variables: params.variables,
            }),
          }),
      );

      await assertResponseOk(response, "/graphql", "GitHub GraphQL request");

      const payload = (await response.json()) as {
        data?: T;
        errors?: Array<{ message: string }>;
      };
      if (payload.errors?.length) {
        if (
          params.options?.allowPartialData &&
          payload.data !== undefined &&
          payload.data !== null
        ) {
          logger.warn("GitHub GraphQL returned partial errors", {
            error: payload.errors[0].message,
          });
          return payload.data;
        }
        throw new GitHubError(
          422,
          JSON.stringify(payload.errors),
          "/graphql",
          `GitHub GraphQL error: ${payload.errors[0].message}`,
        );
      }
      return payload.data as T;
    },
    params.options?.retry,
  );
}

// The authenticated-request surface the extracted diff-fetch and review-post helpers need.
// An implementation detail of GitHubClient, NOT new public API: `request`/`requestAndCheck` stay private on the class, which hands one of these to the free functions.
export type GitHubRequestContext = {
  request(path: string, init?: RequestInit, accept?: string): Promise<Response>;
  requestAndCheck(
    path: string,
    init?: RequestInit,
    accept?: string,
  ): Promise<Response>;
  graphql?<T>(
    query: string,
    variables: Record<string, unknown>,
    options?: GraphQLRequestOptions,
  ): Promise<T>;
};
