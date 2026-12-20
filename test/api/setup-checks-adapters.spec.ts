import { afterEach, describe, expect, it, vi } from "vitest";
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

    const queueBound = await deps.setupChecks!.checkQueueWorker!();
    expect(queueBound.status).toBe("unavailable");

    const missingBindings = await createWorkerSetupChecks({
      ...env,
      REVIEW_QUEUE: undefined,
    } as any).checkQueueWorker!();
    expect(missingBindings.status).toBe("failed");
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

    const noWorkers = await createNodeSetupChecks({
      ...nodeEnv,
      QUEUE_WORKER_PROBE: {
        pingRedis: async () => {},
        getActiveWorkersCount: async () => 0,
        localWorkerExpected: false,
      },
    }).checkQueueWorker!();
    expect(noWorkers.status).toBe("failed");

    const pingOnly = await createNodeSetupChecks({
      ...nodeEnv,
      QUEUE_WORKER_PROBE: undefined,
    }).checkQueueWorker!();
    expect(pingOnly.status).toBe("unavailable");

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
});
