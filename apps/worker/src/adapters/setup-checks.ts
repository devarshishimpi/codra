import {
  runPostgresCheck,
  type SetupCheckProbeResult,
  type SetupChecksPort,
} from "@codraoss/api";
import { queryRows } from "@codraoss/db/client";
import type { AppBindings } from "../env";
import { logger } from "../core/logger";

function checkWorkerQueueAndWorkflow(env: AppBindings): SetupCheckProbeResult {
  const queueBound = typeof env.REVIEW_QUEUE?.send === "function";
  const workflowBound =
    typeof env.REVIEW_WORKFLOW?.create === "function" &&
    typeof env.REVIEW_WORKFLOW?.get === "function";

  if (!queueBound || !workflowBound) {
    const missing: string[] = [];
    if (!queueBound) missing.push("REVIEW_QUEUE");
    if (!workflowBound) missing.push("REVIEW_WORKFLOW");
    return {
      status: "failed",
      explanation: `Missing Cloudflare runtime binding(s): ${missing.join(", ")}.`,
      nextStep:
        "Verify REVIEW_QUEUE and REVIEW_WORKFLOW bindings in apps/worker/wrangler.jsonc.",
      details: { queueBound, workflowBound },
    };
  }

  return {
    status: "unavailable",
    explanation:
      "Cloudflare Queue (REVIEW_QUEUE) and Workflow (REVIEW_WORKFLOW) bindings are present, but Workers cannot verify consumer or workflow execution without enqueueing a job.",
    nextStep:
      "Inspect Queues and Workflows in the Cloudflare dashboard or trigger a test review.",
    details: { queueBound, workflowBound },
  };
}

export function createWorkerSetupChecks(env: AppBindings): SetupChecksPort {
  const db = {
    HYPERDRIVE: env.HYPERDRIVE,
    APP_KV: env.APP_KV,
    workerMode: true,
  };

  return {
    runtime: "cloudflare-worker",
    // clock_timestamp() is VOLATILE, so Hyperdrive cannot serve a cached result during an origin outage.
    checkPostgres: () =>
      runPostgresCheck(
        async () => {
          await queryRows(db, "SELECT clock_timestamp()");
        },
        { logger },
      ),
    checkQueueWorker: async () => checkWorkerQueueAndWorkflow(env),
  };
}
