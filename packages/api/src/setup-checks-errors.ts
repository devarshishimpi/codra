import type { SetupCheckDetailValue } from "./ports";

const MAX_CAUSE_DEPTH = 4;

export class CheckTimeoutError extends Error {
  constructor(public readonly timeoutMs: number) {
    super(`Setup check timed out after ${timeoutMs}ms`);
    this.name = "CheckTimeoutError";
  }
}

export async function withCheckTimeout<T>(
  operation: () => Promise<T>,
  timeoutMs: number,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const run = Promise.resolve().then(() => operation());
  // Prevent unhandledRejection when a slow probe fails after the timeout branch wins.
  run.catch(() => {});

  try {
    return await Promise.race([
      run,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new CheckTimeoutError(timeoutMs)), timeoutMs);
        (timer as unknown as { unref?: () => void }).unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function walkErrorChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth <= MAX_CAUSE_DEPTH && current != null; depth += 1) {
    if (typeof current === "object" && seen.has(current)) break;
    if (typeof current === "object") seen.add(current);
    chain.push(current);
    current = (current as { cause?: unknown } | null)?.cause;
  }
  return chain;
}

export function readErrorCode(error: unknown): string | undefined {
  for (const item of walkErrorChain(error)) {
    const code = (item as { code?: unknown } | null)?.code;
    if (typeof code === "string" && code.length > 0) return code;
  }
  return undefined;
}

export function readHttpStatus(error: unknown): number | undefined {
  for (const item of walkErrorChain(error)) {
    const status = (item as { status?: unknown } | null)?.status;
    if (typeof status === "number" && Number.isFinite(status)) return status;
  }
  return undefined;
}

export function isTimeoutFailure(error: unknown): boolean {
  const code = readErrorCode(error);
  if (
    code === "ETIMEDOUT" ||
    code === "CONNECT_TIMEOUT" ||
    code === "ESOCKETTIMEDOUT" ||
    code === "57014"
  ) {
    return true;
  }
  for (const item of walkErrorChain(error)) {
    if (item instanceof CheckTimeoutError) return true;
    if (
      item instanceof Error &&
      (item.name === "TimeoutError" || item.name === "AbortError")
    ) {
      return true;
    }
    const message = item instanceof Error ? item.message.toLowerCase() : "";
    if (message.includes("timed out") || message.includes("timeout")) return true;
  }
  return false;
}

export interface ClassifiedPostgresFailure {
  code?: string;
  timedOut: boolean;
  coldStartLikely: boolean;
  reason: string;
  nextStep: string;
}

export function classifyPostgresFailure(
  error: unknown,
  timeoutLabel: string,
): ClassifiedPostgresFailure {
  const timedOut = isTimeoutFailure(error);
  const code = readErrorCode(error);

  if (timedOut) {
    return {
      code,
      timedOut: true,
      coldStartLikely: true,
      reason: `PostgreSQL ${timeoutLabel} (database may still be waking from a suspended cold start or is unreachable)`,
      nextStep:
        "Wait a few seconds for serverless PostgreSQL to finish waking and run the check again, or verify database connectivity.",
    };
  }
  if (code === "57P03") {
    return {
      code,
      timedOut: false,
      coldStartLikely: true,
      reason: "PostgreSQL is currently starting up (57P03, cold start in progress)",
      nextStep:
        "Wait a few seconds for the database to finish starting and run the check again.",
    };
  }
  if (code === "CONNECTION_CLOSED") {
    return {
      code,
      timedOut: false,
      coldStartLikely: true,
      reason:
        "PostgreSQL closed the connection unexpectedly (CONNECTION_CLOSED; database may be waking from a suspended cold start or restarting)",
      nextStep:
        "Wait a few seconds for serverless PostgreSQL to finish waking and run the check again, or verify DATABASE_URL / Hyperdrive connectivity.",
    };
  }
  if (code === "28P01" || code === "28000") {
    return {
      code,
      timedOut: false,
      coldStartLikely: false,
      reason: `PostgreSQL rejected the configured database credentials (${code})`,
      nextStep:
        "Verify your database username and password in DATABASE_URL or Hyperdrive settings.",
    };
  }
  if (code === "3D000") {
    return {
      code,
      timedOut: false,
      coldStartLikely: false,
      reason: "the configured PostgreSQL database does not exist (3D000)",
      nextStep:
        "Verify the database name in DATABASE_URL or Hyperdrive and run database migrations.",
    };
  }
  if (code === "42P01") {
    return {
      code,
      timedOut: false,
      coldStartLikely: false,
      reason: "required PostgreSQL schema tables are missing (42P01)",
      nextStep: "Run database migrations (npm run migrate) and run the check again.",
    };
  }
  return {
    code,
    timedOut: false,
    coldStartLikely: false,
    reason: code
      ? `the PostgreSQL query failed (${code})`
      : "the PostgreSQL query failed",
    nextStep:
      "Check PostgreSQL availability and connection configuration, then retry.",
  };
}

export function classifyDbReadFailure(
  error: unknown,
  prefix: string,
  dbTimeoutMs: number,
): {
  explanation: string;
  nextStep: string;
  details: Record<string, SetupCheckDetailValue>;
} {
  const info = classifyPostgresFailure(error, `query timed out after ${dbTimeoutMs}ms`);
  return {
    explanation: `${prefix} because ${info.reason}.`,
    nextStep: info.nextStep,
    details: {
      ...(info.code ? { dbErrorCode: info.code } : {}),
      timedOut: info.timedOut,
      coldStartLikely: info.coldStartLikely,
    },
  };
}
