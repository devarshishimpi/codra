import { Hono } from "hono";
import type { ApiEnv } from "../ports";
import { logger } from "../logger";

const PROBE_TIMEOUT_MS = 2000;

type CheckResult = { status: "ok" } | { status: "failed"; error: string };

class ProbeTimeoutError extends Error {
  constructor() {
    super("timeout");
    this.name = "ProbeTimeoutError";
  }
}

// Coalesce concurrent/hanging calls per probe function so repeated readiness polls during an outage
// do not stack queries on the DB pool or Redis client while an earlier call is still pending.
const activeProbes = new WeakMap<() => Promise<void>, Promise<void>>();

function getOrStartProbe(run: () => Promise<void>): Promise<void> {
  const existing = activeProbes.get(run);
  if (existing) {
    return existing;
  }

  const op = Promise.resolve().then(() => run());
  op.catch(() => {});
  const tracked = op.finally(() => {
    if (activeProbes.get(run) === tracked) {
      activeProbes.delete(run);
    }
  });
  // Silence unhandled rejections if the underlying probe fails after the request timed out.
  tracked.catch(() => {});
  activeProbes.set(run, tracked);
  return tracked;
}

async function probe(name: string, run: () => Promise<void>): Promise<CheckResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      getOrStartProbe(run),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ProbeTimeoutError()), PROBE_TIMEOUT_MS);
        (timer as unknown as { unref?: () => void }).unref?.();
      }),
    ]);
    return { status: "ok" };
  } catch (error) {
    // The raw message can carry a host name or connection string, so neither the body nor the log gets it.
    const code = (error as { code?: unknown } | null)?.code;
    logger.warn(`Readiness probe failed: ${name}`, {
      error: error instanceof Error ? error.name : "unknown",
      ...(typeof code === "string" ? { code } : {}),
    });
    return {
      status: "failed",
      error: error instanceof ProbeTimeoutError ? "timeout" : "unreachable",
    };
  } finally {
    clearTimeout(timer);
  }
}

export function createHealthRouter() {
  const app = new Hono<ApiEnv>();

  app.get("/ready", async (c) => {
    const probes = c.env.deps?.health;
    const [database, kv] = probes
      ? await Promise.all([probe("database", probes.database), probe("kv", probes.kv)])
      : [{ status: "failed", error: "unreachable" } as CheckResult, { status: "failed", error: "unreachable" } as CheckResult];
    const healthy = database.status === "ok" && kv.status === "ok";
    c.header("Cache-Control", "no-store");
    return c.json(
      {
        status: healthy ? "ok" : "unhealthy",
        timestamp: new Date().toISOString(),
        checks: { database, kv },
      },
      healthy ? 200 : 503,
    );
  });

  return app;
}
