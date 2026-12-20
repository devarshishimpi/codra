import {
  runPostgresCheck,
  withCheckTimeout,
  type SetupCheckProbeResult,
  type SetupChecksPort,
} from "@codraoss/api";
import { logger } from "@codraoss/api/logger";
import { queryRows } from "@codraoss/db/client";
import type { NodeAppBindings } from "../env";

const QUEUE_CHECK_TIMEOUT_MS = 5_000;

async function checkNodeQueueWorker(
  env: NodeAppBindings,
): Promise<SetupCheckProbeResult> {
  const probe = env.QUEUE_WORKER_PROBE;
  if (probe) {
    try {
      await withCheckTimeout(probe.pingRedis, QUEUE_CHECK_TIMEOUT_MS);
    } catch (error) {
      logger.warn("Setup check failed: queue_worker (redis)", {
        error: error instanceof Error ? error.name : "unknown",
      });
      return {
        status: "failed",
        explanation: "Redis is unreachable for the BullMQ review queue.",
        nextStep: "Verify REDIS_URL is configured and ensure Redis is running.",
        details: { redisConnected: false },
      };
    }

    let activeWorkers: number;
    try {
      activeWorkers = await withCheckTimeout(
        probe.getActiveWorkersCount,
        QUEUE_CHECK_TIMEOUT_MS,
      );
    } catch (error) {
      logger.warn("Setup check failed: queue_worker (bullmq)", {
        error: error instanceof Error ? error.name : "unknown",
      });
      return {
        status: "failed",
        explanation: "Connected to Redis, but failed to query BullMQ worker status.",
        nextStep: "Verify Redis permissions and BullMQ queue state.",
        details: { redisConnected: true },
      };
    }

    const localRunning = probe.isLocalWorkerRunning?.() ?? false;
    const details = {
      redisConnected: true,
      activeWorkers,
      localWorkerRunning: localRunning,
      localWorkerExpected: probe.localWorkerExpected,
    };

    if (localRunning || activeWorkers > 0) {
      let explanation: string;
      let nextStep = "No action needed.";
      if (probe.localWorkerExpected && !localRunning && activeWorkers > 0) {
        explanation = `Redis is reachable and ${activeWorkers} external BullMQ worker(s) are active, though the local BullMQ worker is not running.`;
        nextStep =
          "Check Node server logs if the local worker was expected to run, or rely on external workers.";
      } else if (activeWorkers > 0) {
        explanation = `Redis is reachable and ${activeWorkers} BullMQ worker(s) are active.`;
      } else {
        explanation = "Redis is reachable and the local BullMQ worker is running.";
      }
      return {
        status: "passed",
        explanation,
        nextStep,
        details,
      };
    }

    if (probe.localWorkerExpected) {
      return {
        status: "failed",
        explanation: "Redis is reachable, but the local BullMQ worker is not running.",
        nextStep:
          "Inspect Node server logs for worker startup errors and restart the server.",
        details,
      };
    }

    return {
      status: "failed",
      explanation:
        "Redis is reachable, but no external BullMQ workers are connected (START_WORKER=false).",
      nextStep: "Start a worker process or unset START_WORKER=false.",
      details,
    };
  }

  if (env.PING_REDIS) {
    try {
      await withCheckTimeout(env.PING_REDIS, QUEUE_CHECK_TIMEOUT_MS);
      return {
        status: "unavailable",
        explanation:
          "Redis is reachable, but BullMQ worker inspection is unavailable in this configuration.",
        nextStep: "Verify the BullMQ worker process is running.",
        details: { redisConnected: true },
      };
    } catch (error) {
      logger.warn("Setup check failed: queue_worker (ping)", {
        error: error instanceof Error ? error.name : "unknown",
      });
      return {
        status: "failed",
        explanation: "Redis is unreachable for the BullMQ review queue.",
        nextStep: "Verify REDIS_URL is configured and ensure Redis is running.",
        details: { redisConnected: false },
      };
    }
  }

  return {
    status: "unavailable",
    explanation: "Queue and worker inspection is unavailable without a Redis/BullMQ probe.",
    nextStep: "Ensure Redis and BullMQ worker bindings are wired in the Node runtime.",
  };
}

export function createNodeSetupChecks(env: NodeAppBindings): SetupChecksPort {
  const db = {
    HYPERDRIVE: env.DATABASE_CONFIG,
    APP_KV: env.APP_KV,
    workerMode: false as const,
  };

  return {
    runtime: "node",
    checkPostgres: () =>
      runPostgresCheck(
        async () => {
          await queryRows(db, "SELECT 1");
        },
        { logger },
      ),
    checkQueueWorker: () => checkNodeQueueWorker(env),
  };
}
