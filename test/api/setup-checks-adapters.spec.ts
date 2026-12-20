import { afterEach, describe, expect, it, vi } from "vitest";
import { runPostgresCheck } from "@codraoss/api";
import { runWithDb, type DbClient } from "@codraoss/db/client";
import { createNodeApiDeps } from "../../apps/node/src/api-deps";
import { createNodeSetupChecks } from "../../apps/node/src/adapters/setup-checks";
import { createApiRouterDeps } from "../../apps/worker/src/api-deps";
import { createWorkerSetupChecks } from "../../apps/worker/src/adapters/setup-checks";

afterEach(() => {
  vi.restoreAllMocks();
});

function mockDbClient(
  impl: (sqlText: string, params?: unknown[]) => Promise<unknown[]>,
) {
  const query = vi.fn(impl);
  const dbClient: DbClient = {
    query: query as unknown as DbClient["query"],
    transaction: vi.fn(),
  };
  return { query, dbClient };
}

describe("setup-checks runtime adapters (Cloudflare Worker and Node)", () => {
  it("wires Worker setupChecks with uncached SELECT clock_timestamp() and queue/workflow checks", async () => {
    const { query, dbClient } = mockDbClient(async () => [
      { clock_timestamp: new Date().toISOString() },
    ]);
    const env = {
      HYPERDRIVE: { connectionString: "postgres://hyperdrive/test" },
      APP_KV: { get: vi.fn(), put: vi.fn(), delete: vi.fn() },
      REVIEW_QUEUE: { send: vi.fn() },
      REVIEW_WORKFLOW: { create: vi.fn(), get: vi.fn() },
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
    expect(deps.setupChecks?.runtime).toBe("cloudflare-worker");
    expect(query).not.toHaveBeenCalled();

    await runWithDb(
      { HYPERDRIVE: env.HYPERDRIVE, APP_KV: env.APP_KV, workerMode: true },
      async () => {
        const pg = await deps.setupChecks!.checkPostgres!();
        expect(pg.status).toBe("passed");
      },
      dbClient,
    );
    expect(query).toHaveBeenCalledWith("SELECT clock_timestamp()", []);

    expect((await deps.setupChecks!.checkQueueWorker!()).status).toBe("unavailable");

    const missingQueue = await createWorkerSetupChecks({
      ...env,
      REVIEW_QUEUE: undefined,
    } as any).checkQueueWorker!();
    expect(missingQueue.status).toBe("failed");

    const missingWorkflow = await createWorkerSetupChecks({
      ...env,
      REVIEW_WORKFLOW: undefined,
    } as any).checkQueueWorker!();
    expect(missingWorkflow.status).toBe("failed");
    expect(missingWorkflow.explanation).toContain("REVIEW_WORKFLOW");
  });

  it("wires Node setupChecks with SELECT 1, Redis/BullMQ checks, and WeakMap reuse", async () => {
    const { query, dbClient } = mockDbClient(async () => [{ "?column?": 1 }]);
    const nodeEnv = {
      SESSION_STORE: {} as any,
      APP_KV: { get: vi.fn(), put: vi.fn(), delete: vi.fn() } as any,
      PING_REDIS: vi.fn(async () => {}),
      QUEUE_WORKER_PROBE: {
        pingRedis: vi.fn(async () => {}),
        getActiveWorkersCount: vi.fn(async () => 1),
        localWorkerExpected: true,
        isLocalWorkerRunning: () => true,
      },
      REVIEW_QUEUE: { send: vi.fn() } as any,
      DATABASE_CONFIG: { connectionString: "postgres://local/test" },
      APP_PRIVATE_KEY: "pk",
      GITHUB_APP_ID: "1",
      GITHUB_APP_WEBHOOK_SECRET: "wh",
      GITHUB_CLIENT_ID: "cid",
      GITHUB_CLIENT_SECRET: "csec",
      AUTH_CALLBACK_URL: "http://localhost:3000/auth/callback",
      APP_URL: "http://localhost:3000",
      DASHBOARD_ALLOWED_USERS: "u",
      LLM_CONFIG_ENCRYPTION_KEY: "enc",
      BOT_USERNAME: "codra",
      ENVIRONMENT: "test",
    } as any;

    const deps1 = createNodeApiDeps(nodeEnv);
    const deps2 = createNodeApiDeps(nodeEnv);
    expect(deps1.setupChecks?.checkPostgres).toBe(deps2.setupChecks?.checkPostgres);
    expect(deps1.setupChecks?.checkQueueWorker).toBe(
      deps2.setupChecks?.checkQueueWorker,
    );
    expect(deps1.setupChecks?.runtime).toBe("node");
    expect(query).not.toHaveBeenCalled();

    await runWithDb(
      {
        HYPERDRIVE: nodeEnv.DATABASE_CONFIG,
        APP_KV: nodeEnv.APP_KV,
        workerMode: false,
      },
      async () => {
        const pg = await deps1.setupChecks!.checkPostgres!();
        expect(pg.status).toBe("passed");
      },
      dbClient,
    );
    expect(query).toHaveBeenCalledWith("SELECT 1", []);
    expect((await deps1.setupChecks!.checkQueueWorker!()).status).toBe("passed");

    const externalOnlyWhenLocalStopped = await createNodeSetupChecks({
      ...nodeEnv,
      QUEUE_WORKER_PROBE: {
        pingRedis: async () => {},
        getActiveWorkersCount: async () => 2,
        localWorkerExpected: true,
        isLocalWorkerRunning: () => false,
      },
    }).checkQueueWorker!();
    expect(externalOnlyWhenLocalStopped.status).toBe("passed");
    expect(externalOnlyWhenLocalStopped.explanation).toContain(
      "local BullMQ worker is not running",
    );

    const localStoppedNoWorkers = await createNodeSetupChecks({
      ...nodeEnv,
      QUEUE_WORKER_PROBE: {
        pingRedis: async () => {},
        getActiveWorkersCount: async () => 0,
        localWorkerExpected: true,
        isLocalWorkerRunning: () => false,
      },
    }).checkQueueWorker!();
    expect(localStoppedNoWorkers.status).toBe("failed");

    const noWorkersStartFalse = await createNodeSetupChecks({
      ...nodeEnv,
      QUEUE_WORKER_PROBE: {
        pingRedis: async () => {},
        getActiveWorkersCount: async () => 0,
        localWorkerExpected: false,
      },
    }).checkQueueWorker!();
    expect(noWorkersStartFalse.status).toBe("failed");

    const workersQueryFails = await createNodeSetupChecks({
      ...nodeEnv,
      QUEUE_WORKER_PROBE: {
        pingRedis: async () => {},
        getActiveWorkersCount: async () => {
          throw new Error("NOPERM");
        },
        localWorkerExpected: true,
      },
    }).checkQueueWorker!();
    expect(workersQueryFails.status).toBe("failed");

    const pingOnly = await createNodeSetupChecks({
      ...nodeEnv,
      QUEUE_WORKER_PROBE: undefined,
    }).checkQueueWorker!();
    expect(pingOnly.status).toBe("unavailable");

    const pingFails = await createNodeSetupChecks({
      ...nodeEnv,
      QUEUE_WORKER_PROBE: undefined,
      PING_REDIS: async () => {
        throw new Error("redis down");
      },
    }).checkQueueWorker!();
    expect(pingFails.status).toBe("failed");

    const noProbes = await createNodeSetupChecks({
      ...nodeEnv,
      QUEUE_WORKER_PROBE: undefined,
      PING_REDIS: undefined,
    }).checkQueueWorker!();
    expect(noProbes.status).toBe("unavailable");

    const redisDown = await createNodeSetupChecks({
      ...nodeEnv,
      QUEUE_WORKER_PROBE: {
        pingRedis: async () => {
          throw new Error("redis://:secret@redis.internal:6379");
        },
        getActiveWorkersCount: async () => 0,
        localWorkerExpected: true,
      },
    }).checkQueueWorker!();
    expect(redisDown.status).toBe("failed");
    expect(JSON.stringify(redisDown)).not.toContain("secret");
  });

  it("surfaces PostgreSQL cold-start latency, 57P03, CONNECTION_CLOSED, 28P01, 3D000, 42P01, wrapped cause, and timeouts", async () => {
    vi.useFakeTimers();
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const slowPending = runPostgresCheck(
        () => new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
        { timeoutMs: 5_000, coldStartThresholdMs: 1_500 },
      );
      await vi.advanceTimersByTimeAsync(2_100);
      const slowResult = await slowPending;
      expect(slowResult.status).toBe("passed");
      expect(slowResult.details?.coldStartLikely).toBe(true);

      let rejectLate!: (err: Error) => void;
      const timeoutPending = runPostgresCheck(
        () => new Promise<void>((_, reject) => { rejectLate = reject; }),
        { timeoutMs: 1_000 },
      );
      await vi.advanceTimersByTimeAsync(1_100);
      const timeoutResult = await timeoutPending;
      expect(timeoutResult.status).toBe("failed");
      expect(timeoutResult.details?.timedOut).toBe(true);
      expect(timeoutResult.details?.coldStartLikely).toBe(true);

      rejectLate(new Error("postgres://admin:topsecret@neon.tech/codra"));
      await vi.advanceTimersByTimeAsync(0);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
      vi.useRealTimers();
    }

    const wrapped57P03 = await runPostgresCheck(async () => {
      throw new Error("query failed", {
        cause: Object.assign(new Error("starting up"), { code: "57P03" }),
      });
    });
    expect(wrapped57P03.status).toBe("failed");
    expect(wrapped57P03.details?.code).toBe("57P03");
    expect(wrapped57P03.details?.coldStartLikely).toBe(true);

    const connClosed = await runPostgresCheck(async () => {
      throw Object.assign(new Error("closed"), { code: "CONNECTION_CLOSED" });
    });
    expect(connClosed.details?.coldStartLikely).toBe(true);
    expect(connClosed.explanation.toLowerCase()).toContain("cold start");

    for (const [code, fragment] of [
      ["28P01", "credentials"],
      ["3D000", "does not exist"],
      ["42P01", "42P01"],
    ] as const) {
      const res = await runPostgresCheck(async () => {
        throw Object.assign(new Error("postgres://user:topsecret@db.internal:5432/codra"), { code });
      });
      expect(res.status).toBe("failed");
      expect(res.explanation).toContain(fragment);
      expect(JSON.stringify(res)).not.toContain("topsecret");
    }
  });
});
