import { afterEach, describe, expect, it, vi } from "vitest";
import { createApiRouter, createSharedApiDeps } from "@codraoss/api";
import { runWithDb, type DbClient } from "@codraoss/db/client";
import { createNodeApiDeps } from "../apps/node/src/api-deps";
import { createApiRouterDeps } from "../apps/worker/src/api-deps";

const ok = async () => {};

function request(
  health?: { database: () => Promise<void>; kv: () => Promise<void> },
  headers?: Record<string, string>,
) {
  const app = createApiRouter();
  return app.request("/health/ready", { headers }, { deps: { health } } as any);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("GET /health/ready", () => {
  it("returns 200 with Cache-Control: no-store when database and KV answer", async () => {
    const res = await request({ database: ok, kv: ok });
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(await res.json()).toMatchObject({
      status: "ok",
      checks: { database: { status: "ok" }, kv: { status: "ok" } },
    });
  });

  it("returns 503 and names the failed dependency without leaking error messages", async () => {
    const res = await request({
      database: async () => {
        throw new Error("connect ECONNREFUSED postgres://user:secret@db.internal:5432/codra");
      },
      kv: ok,
    });
    expect(res.status).toBe(503);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const text = await res.text();
    const body = JSON.parse(text);
    expect(body.status).toBe("unhealthy");
    expect(body.checks.database).toEqual({ status: "failed", error: "unreachable" });
    expect(body.checks.kv).toEqual({ status: "ok" });
    expect(text).not.toContain("secret");
    expect(text).not.toContain("db.internal");
  });

  it("returns 503 when only KV fails", async () => {
    const res = await request({
      database: ok,
      kv: async () => {
        throw new Error("timeout");
      },
    });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({
      status: "unhealthy",
      checks: {
        database: { status: "ok" },
        // An underlying error whose message happens to say "timeout" is still unreachable, not a timer timeout.
        kv: { status: "failed", error: "unreachable" },
      },
    });
  });

  it("returns 503 with both checks failed when everything is down", async () => {
    const down = async () => {
      throw new Error("down");
    };
    const res = await request({ database: down, kv: down });
    expect(res.status).toBe(503);
    const body = (await res.json()) as any;
    expect(body.checks.database.status).toBe("failed");
    expect(body.checks.kv.status).toBe("failed");
  });

  it("reports a hanging probe as timeout and ignores late rejection", async () => {
    vi.useFakeTimers();
    let rejectLate!: (err: Error) => void;
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const pending = request({
        database: () => new Promise<void>((_, reject) => { rejectLate = reject; }),
        kv: ok,
      });
      await vi.advanceTimersByTimeAsync(2100);
      const res = await pending;
      expect(res.status).toBe(503);
      expect(((await res.json()) as any).checks.database).toEqual({ status: "failed", error: "timeout" });

      rejectLate(new Error("late failure after timeout"));
      await vi.advanceTimersByTimeAsync(0);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
      vi.useRealTimers();
    }
  });

  it("coalesces concurrent in-flight calls to the same probe function", async () => {
    let releaseDb!: () => void;
    const database = vi.fn(
      () => new Promise<void>((resolve) => { releaseDb = resolve; }),
    );
    const kv = vi.fn(ok);
    const app = createApiRouter();
    const env = { deps: { health: { database, kv } } } as any;

    const p1 = app.request("/health/ready", {}, env);
    const p2 = app.request("/health/ready", {}, env);
    await Promise.resolve();
    expect(database).toHaveBeenCalledTimes(1);

    releaseDb();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);

    await app.request("/health/ready", {}, env);
    expect(database).toHaveBeenCalledTimes(2);
  });

  it("returns 503 when no probes are wired", async () => {
    expect((await request(undefined)).status).toBe(503);
  });
});

describe("health observability and liveness", () => {
  it("GET /health stays 200 without touching dependencies or emitting info request logs", async () => {
    const infoLogSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const database = vi.fn(ok);
    const kv = vi.fn(ok);
    const app = createApiRouter();
    const res = await app.request("/health", {}, { deps: { health: { database, kv } } } as any);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "ok" });
    expect(database).not.toHaveBeenCalled();
    expect(kv).not.toHaveBeenCalled();
    expect(infoLogSpy).not.toHaveBeenCalled();
  });

  it("suppresses info logs on GET /health/ready while keeping requestId on failure warnings", async () => {
    const infoLogSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await request(
      { database: async () => { throw new Error("down"); }, kv: ok },
      { "x-request-id": "req-health-1" },
    );
    expect(res.status).toBe(503);
    expect(infoLogSpy).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(warnSpy.mock.calls[0][0]))).toMatchObject({
      requestId: "req-health-1",
      path: "/health/ready",
      message: "Readiness probe failed: database",
    });
  });
});

describe("runtime health probe wiring", () => {
  function basePlatformDeps(kvGet = vi.fn(async () => null)) {
    return {
      sessionStore: {} as any,
      kv: { get: kvGet, put: vi.fn(), delete: vi.fn() } as any,
      db: { HYPERDRIVE: { connectionString: "postgres://local/test" }, APP_KV: {} as any, workerMode: false },
      enqueueReviewJob: vi.fn(),
      terminateJobWorkflow: vi.fn(),
      scheduleBestEffortJobMaintenance: vi.fn(),
      createReviewRuntime: vi.fn(),
      getOrFetchRawDiffForCompletedJob: vi.fn(),
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      getSecret: vi.fn(async () => null),
      appUrl: "http://localhost:3000",
      botUsername: "codra",
      environment: "test",
      authCallbackUrl: "http://localhost:3000/auth/callback",
      githubClientId: "cid",
      githubClientSecret: "csec",
      dashboardAllowedUsers: "u",
      appPrivateKey: "pk",
      githubAppId: "1",
      githubAppWebhookSecret: "wh",
      llmConfigEncryptionKey: "enc",
    };
  }

  function mockDbClient(rows: unknown[]) {
    const query = vi.fn(async () => rows);
    const dbClient: DbClient = {
      query: query as unknown as DbClient["query"],
      transaction: vi.fn(),
    };
    return { query, dbClient };
  }

  it("wires default SELECT 1 and kv.get in createSharedApiDeps", async () => {
    const { query, dbClient } = mockDbClient([{ "?column?": 1 }]);
    const kvGet = vi.fn(async () => null);
    const shared = basePlatformDeps(kvGet);
    const deps = createSharedApiDeps(shared);

    await runWithDb(shared.db, async () => {
      await deps.health!.database();
      await deps.health!.kv();
    }, dbClient);

    expect(query).toHaveBeenCalledWith("SELECT 1", []);
    expect(kvGet).toHaveBeenCalledWith("__health_check__");
  });

  it("wires Worker probes with uncached SELECT clock_timestamp() and APP_KV.get", async () => {
    const { query, dbClient } = mockDbClient([{ clock_timestamp: new Date().toISOString() }]);
    const kvGet = vi.fn(async () => null);
    const env = {
      HYPERDRIVE: { connectionString: "postgres://hyperdrive/test" },
      APP_KV: { get: kvGet, put: vi.fn(), delete: vi.fn() },
      APP_URL: "https://codra.example",
      ENVIRONMENT: "production",
      AUTH_CALLBACK_URL: "https://codra.example/auth/callback",
      GITHUB_CLIENT_ID: "cid",
      GITHUB_CLIENT_SECRET: "csec",
      DASHBOARD_ALLOWED_USERS: "u",
      APP_PRIVATE_KEY: "pk",
      GITHUB_APP_ID: "1",
      GITHUB_APP_WEBHOOK_SECRET: "wh",
      LLM_CONFIG_ENCRYPTION_KEY: "enc",
      BOT_USERNAME: "codra",
    } as any;

    const deps = createApiRouterDeps(env, {} as any);
    await runWithDb({ HYPERDRIVE: env.HYPERDRIVE, APP_KV: env.APP_KV, workerMode: true }, async () => {
      await deps.health!.database();
      await deps.health!.kv();
    }, dbClient);

    expect(query).toHaveBeenCalledWith("SELECT clock_timestamp()", []);
    expect(kvGet).toHaveBeenCalledWith("__health_check__");
  });

  it("wires Node probes with PING_REDIS and reuses probe references across requests", async () => {
    const { query, dbClient } = mockDbClient([{ "?column?": 1 }]);
    const pingRedis = vi.fn(async () => {});
    const kvGet = vi.fn(async () => null);
    const nodeEnv = {
      ...basePlatformDeps(kvGet),
      SESSION_STORE: {} as any,
      APP_KV: { get: kvGet, put: vi.fn(), delete: vi.fn() } as any,
      PING_REDIS: pingRedis,
      REVIEW_QUEUE: {} as any,
      DATABASE_CONFIG: { connectionString: "postgres://local/test" },
    } as any;

    const deps1 = createNodeApiDeps(nodeEnv);
    const deps2 = createNodeApiDeps(nodeEnv);
    expect(deps1.health).toBe(deps2.health);

    await runWithDb({ HYPERDRIVE: nodeEnv.DATABASE_CONFIG, APP_KV: nodeEnv.APP_KV, workerMode: false }, async () => {
      await deps1.health!.database();
      await deps1.health!.kv();
    }, dbClient);

    expect(query).toHaveBeenCalledWith("SELECT 1", []);
    expect(pingRedis).toHaveBeenCalledTimes(1);
    expect(kvGet).not.toHaveBeenCalled();
  });
});
