import { Hono } from "hono";
import {
  SETUP_CHECK_DEFINITIONS,
  setupCheckIds,
  setupChecksRunRequestSchema,
  type SetupCheckId,
  type SetupCheckResult,
  type SetupCheckStatus,
} from "@codraoss/schema";
import { jsonError } from "../../http";
import { logger } from "../../logger";
import { requirePermission, requireQuota } from "../../middleware/authorize";
import type { ApiEnv, SetupCheckProbeResult, SetupChecksPort } from "../../ports";

const CHECK_LABELS: Record<SetupCheckId, string> = Object.fromEntries(
  SETUP_CHECK_DEFINITIONS.map((definition) => [definition.id, definition.label]),
) as Record<SetupCheckId, string>;

function probeForCheck(
  port: SetupChecksPort | undefined,
  id: SetupCheckId,
): (() => Promise<SetupCheckProbeResult>) | undefined {
  if (!port) return undefined;
  const table: Record<SetupCheckId, (() => Promise<SetupCheckProbeResult>) | undefined> = {
    github_app: port.checkGitHubApp,
    webhook: port.checkWebhook,
    model_providers: port.checkModelProviders,
    queue_worker: port.checkQueueWorker,
    postgres: port.checkPostgres,
  };
  return table[id];
}

async function executeCheck(
  port: SetupChecksPort | undefined,
  id: SetupCheckId,
): Promise<SetupCheckResult> {
  const label = CHECK_LABELS[id];
  const probe = probeForCheck(port, id);
  const startedAt = Date.now();

  if (!probe) {
    return {
      id,
      label,
      status: "unavailable",
      explanation: `${label} verification is unavailable in this runtime.`,
      nextStep: "Configure a runtime adapter that supports this check.",
      checkedAt: new Date().toISOString(),
      durationMs: 0,
    };
  }

  try {
    const outcome = await probe();
    return {
      id,
      label,
      status: outcome.status,
      explanation: outcome.explanation,
      nextStep: outcome.nextStep,
      checkedAt: new Date().toISOString(),
      durationMs: Math.max(0, Date.now() - startedAt),
      ...(outcome.details ? { details: outcome.details } : {}),
    };
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    logger.warn(`Setup check threw unexpectedly: ${id}`, {
      error: error instanceof Error ? error.name : "unknown",
      ...(typeof code === "string" ? { code } : {}),
    });
    return {
      id,
      label,
      status: "failed",
      explanation: `${label} check encountered an unexpected error.`,
      nextStep: "Check runtime logs and dependency configuration, then retry.",
      checkedAt: new Date().toISOString(),
      durationMs: Math.max(0, Date.now() - startedAt),
    };
  }
}

function summarizeStatus(results: readonly SetupCheckResult[]): SetupCheckStatus {
  if (results.some((result) => result.status === "failed")) {
    return "failed";
  }
  if (results.length > 0 && results.every((result) => result.status === "passed")) {
    return "passed";
  }
  return "unavailable";
}

export function createSetupChecksRouter() {
  const app = new Hono<ApiEnv>();

  app.get("/", async (c) => {
    const denied = await requirePermission(c, "setupChecks.read");
    if (denied) return denied;

    c.header("Cache-Control", "no-store");
    return c.json({
      runtime: c.env.deps?.setupChecks?.runtime ?? "unknown",
      checks: [...SETUP_CHECK_DEFINITIONS],
    });
  });

  app.post("/", async (c) => {
    const denied = await requirePermission(c, "setupChecks.run");
    if (denied) return denied;
    const throttled = await requireQuota(c, { action: "setupChecks.run" });
    if (throttled) return throttled;

    let selectedIds: SetupCheckId[] = [...setupCheckIds];
    const rawBody = await c.req.text();
    if (rawBody.trim().length > 0) {
      let body: unknown;
      try {
        body = JSON.parse(rawBody);
      } catch {
        return jsonError("Invalid setup check request.", 400);
      }
      const parsed = setupChecksRunRequestSchema.safeParse(body);
      if (!parsed.success) {
        return jsonError("Invalid setup check request.", 400);
      }
      if (parsed.data.checks) {
        selectedIds = Array.from(new Set(parsed.data.checks));
      }
    }

    const setupChecksPort = c.env.deps?.setupChecks;
    const results = await Promise.all(
      selectedIds.map((id) => executeCheck(setupChecksPort, id)),
    );

    c.header("Cache-Control", "no-store");
    return c.json({
      runtime: setupChecksPort?.runtime ?? "unknown",
      checkedAt: new Date().toISOString(),
      overallStatus: summarizeStatus(results),
      checks: results,
    });
  });

  return app;
}
