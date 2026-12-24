import type { Context } from "hono";
import { Hono } from "hono";
import { z } from "zod";
import type { ApiEnv } from "../../ports";
import { requirePermission, requireQuota } from "../../middleware/authorize";
import { jsonError } from "../../http";
import { generateAgentsMdSuggestion } from "@codraoss/core";
import { repoConfigSchema } from "@codraoss/schema";

const DEFAULT_RECURRING_DAYS = 30;
const DEFAULT_RECURRING_MIN_OCCURRENCES = 3;
const DEFAULT_RECURRING_MIN_PRS = 2;
const MAX_CLUSTER_KEY_LENGTH = 512;

const dismissRecurringFindingBodySchema = z.strictObject({
  clusterKey: z.string().trim().min(1).max(MAX_CLUSTER_KEY_LENGTH),
});

function parseBoundedIntQueryParam(
  raw: string | undefined,
  bounds: { min: number; max: number },
): { ok: true; value: number | undefined } | { ok: false } {
  if (raw === undefined) return { ok: true, value: undefined };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: undefined };
  if (!/^-?\d+$/.test(trimmed)) return { ok: false };
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < bounds.min || parsed > bounds.max) {
    return { ok: false };
  }
  return { ok: true, value: parsed };
}

async function handleDismissRecurringFinding(
  c: Context<ApiEnv>,
  owner: string,
  repo: string,
  clusterKey: string,
) {
  const rawUserId = c.get("sessionUser")?.providerUserId;
  const parsedUserId = rawUserId ? Number(rawUserId) : null;
  const dismissedBy =
    parsedUserId !== null && Number.isSafeInteger(parsedUserId)
      ? parsedUserId
      : null;

  const dismissed =
    await c.env.deps.repositories.recurringFindings.dismissRecurringFinding(
      c.env as any,
      {
        owner,
        repo,
        clusterKey,
        dismissedBy,
      },
    );

  if (!dismissed) {
    return jsonError("Repository not found.", 404);
  }

  return c.json({ ok: true });
}

const repoConfigPatchSchema = z
  .strictObject({
    enabled: z.boolean().optional(),
    review: repoConfigSchema.shape.review.optional(),
    model: repoConfigSchema.shape.model.optional(),
  })
  .refine(
    (patch) =>
      patch.enabled !== undefined ||
      patch.review !== undefined ||
      patch.model !== undefined,
    "Repository config patch cannot be empty.",
  );

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  mapper: (item: T) => Promise<R>,
) {
  const results: R[] = new Array(items.length);
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < items.length) {
      const currentIndex = nextIndex;
      nextIndex += 1;
      results[currentIndex] = await mapper(items[currentIndex]);
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );
  return results;
}

export function createReposRouter() {
  const app = new Hono<ApiEnv>();

  app.get("/", async (c) => {
    const denied = await requirePermission(c, "repos.read");
    if (denied) return denied;
    const repos = await c.env.deps.repositories.repoConfigs.listRepoConfigs(
      c.env as any,
    );
    return c.json({ repos });
  });

  app.get("/install", async (c) => {
    const denied = await requirePermission(c, "repos.install");
    if (denied) return denied;
    try {
      return c.redirect(
        await c.env.deps.gitProvider.getAppInstallationUrl(),
        302,
      );
    } catch (error) {
      c.env.deps.platform.logger.error(
        "Failed to resolve GitHub App installation URL:",
        error,
      );
      return jsonError(
        `Failed to resolve GitHub App installation URL: ${error instanceof Error ? error.message : String(error)}`,
        500,
      );
    }
  });

  app.get("/config", async (c) => {
    const denied = await requirePermission(c, "repos.read");
    if (denied) return denied;
    return c.redirect(new URL("/repos", c.req.url).toString(), 302);
  });

  app.post("/sync", async (c) => {
    const denied = await requirePermission(c, "repos.sync");
    if (denied) return denied;
    const throttled = await requireQuota(c, { action: "repos.sync" });
    if (throttled) return throttled;
    try {
      const installations = await c.env.deps.gitProvider.listInstallations();
      const synced: string[] = [];
      const repoConfigs = c.env.deps.repositories.repoConfigs;

      for (const inst of installations) {
        const github = c.env.deps.gitProvider.createService(String(inst.id));
        const repos = await github.listRepositories();

        const results = await mapWithConcurrency(
          repos,
          5,
          async (repo: any) => {
            const owner = repo.owner.login;
            const name = repo.name;
            const fullName = `${owner}/${name}`;
            try {
              await repoConfigs.syncRepoConfig(c.env as any, {
                installationId: String(inst.id),
                owner,
                repo: name,
              });
              return fullName;
            } catch (repoError) {
              c.env.deps.platform.logger.error(
                `Failed to sync repo: ${fullName}`,
                repoError,
              );
              return null;
            }
          },
        );

        const installationSynced: string[] = [];
        for (const res of results) {
          if (res) {
            synced.push(res);
            installationSynced.push(res);
          }
        }

        await repoConfigs.deleteStaleRepoConfigs(
          c.env as any,
          String(inst.id),
          installationSynced,
        );
      }

      return c.json({ ok: true, synced });
    } catch (error) {
      c.env.deps.platform.logger.error("Manual sync failed:", error);
      return jsonError(
        `Sync failed: ${error instanceof Error ? error.message : String(error)}`,
        500,
      );
    }
  });

  app.get("/:owner/:repo/config", async (c) => {
    const denied = await requirePermission(c, "repos.read", {
      type: "repo",
      id: `${c.req.param("owner")}/${c.req.param("repo")}`,
    });
    if (denied) return denied;
    const repo = await c.env.deps.repositories.repoConfigs.getRepoConfigRecord(
      c.env as any,
      c.req.param("owner"),
      c.req.param("repo"),
    );
    if (!repo) {
      return jsonError("Repository config not found.", 404);
    }

    return c.json({ repo });
  });

  app.patch("/:owner/:repo/config", async (c) => {
    const denied = await requirePermission(c, "repos.config.write", {
      type: "repo",
      id: `${c.req.param("owner")}/${c.req.param("repo")}`,
    });
    if (denied) return denied;
    const { owner, repo } = c.req.param();
    const body = await c.req.json();
    const parsedPatch = repoConfigPatchSchema.safeParse(body);
    if (!parsedPatch.success) {
      return jsonError("Invalid repository config patch.", 400);
    }

    const repoConfigs = c.env.deps.repositories.repoConfigs;
    const existing = await repoConfigs.getRepoConfigRecord(
      c.env as any,
      owner,
      repo,
    );

    if (!existing) {
      return jsonError("Repository config not found.", 404);
    }

    const patch = parsedPatch.data;
    const hasConfigPatch =
      patch.review !== undefined || patch.model !== undefined;

    if (!hasConfigPatch && patch.enabled !== undefined) {
      await repoConfigs.updateRepoConfigEnabled(c.env as any, {
        owner,
        repo,
        enabled: patch.enabled,
      });
      await c.env.deps.config.invalidateRepoConfigCache(owner, repo);
      return c.json({ ok: true });
    }

    const configPatch: Partial<z.infer<typeof repoConfigSchema>> = {};
    if (patch.review !== undefined) {
      configPatch.review = patch.review;
    }
    if (patch.model !== undefined) {
      configPatch.model = patch.model;
    }

    const updatedParsedJson = {
      ...existing.parsedJson,
      ...configPatch,
    };
    const parsedConfig = repoConfigSchema.safeParse(updatedParsedJson);

    if (!parsedConfig.success) {
      return jsonError("Invalid repository config.", 400);
    }

    await repoConfigs.upsertRepoConfig(c.env as any, {
      installationId: existing.installationId,
      owner,
      repo,
      parsedJson: parsedConfig.data,
      enabled: patch.enabled,
    });
    await c.env.deps.config.invalidateRepoConfigCache(owner, repo);

    return c.json({ ok: true });
  });

  app.get("/:owner/:repo/recurring-findings", async (c) => {
    const owner = c.req.param("owner");
    const repo = c.req.param("repo");
    const denied = await requirePermission(c, "repos.read", {
      type: "repo",
      id: `${owner}/${repo}`,
    });
    if (denied) return denied;

    const daysParam = parseBoundedIntQueryParam(c.req.query("days"), {
      min: 1,
      max: 365,
    });
    const minOccurrencesParam = parseBoundedIntQueryParam(
      c.req.query("minOccurrences"),
      { min: 1, max: 1000 },
    );
    const minPrsParam = parseBoundedIntQueryParam(c.req.query("minPrs"), {
      min: 1,
      max: 1000,
    });
    const limitParam = parseBoundedIntQueryParam(c.req.query("limit"), {
      min: 1,
      max: 100,
    });

    if (
      !daysParam.ok ||
      !minOccurrencesParam.ok ||
      !minPrsParam.ok ||
      !limitParam.ok
    ) {
      return jsonError("Invalid recurring findings query parameter.", 400);
    }

    const findings =
      await c.env.deps.repositories.recurringFindings.getRecurringFindings(
        c.env as any,
        {
          owner,
          repo,
          days: daysParam.value ?? DEFAULT_RECURRING_DAYS,
          minOccurrences:
            minOccurrencesParam.value ?? DEFAULT_RECURRING_MIN_OCCURRENCES,
          minPrs: minPrsParam.value ?? DEFAULT_RECURRING_MIN_PRS,
          ...(limitParam.value !== undefined ? { limit: limitParam.value } : {}),
        },
      );

    return c.json({
      suggestions: findings.map(generateAgentsMdSuggestion),
    });
  });

  app.post("/:owner/:repo/recurring-findings/dismiss", async (c) => {
    const owner = c.req.param("owner");
    const repo = c.req.param("repo");

    const denied = await requirePermission(c, "repos.config.write", {
      type: "repo",
      id: `${owner}/${repo}`,
    });
    if (denied) return denied;

    const body = await c.req.json().catch(() => null);
    const parsed = dismissRecurringFindingBodySchema.safeParse(body);
    if (!parsed.success) {
      return jsonError("Invalid cluster key.", 400);
    }

    return handleDismissRecurringFinding(
      c,
      owner,
      repo,
      parsed.data.clusterKey,
    );
  });

  app.post("/:owner/:repo/recurring-findings/:clusterKey/dismiss", async (c) => {
    const owner = c.req.param("owner");
    const repo = c.req.param("repo");
    const clusterKey = c.req.param("clusterKey");

    const denied = await requirePermission(c, "repos.config.write", {
      type: "repo",
      id: `${owner}/${repo}`,
    });
    if (denied) return denied;

    const trimmed = clusterKey.trim();
    if (
      !trimmed ||
      trimmed.length > MAX_CLUSTER_KEY_LENGTH ||
      trimmed.includes("/")
    ) {
      return jsonError("Invalid cluster key.", 400);
    }

    return handleDismissRecurringFinding(c, owner, repo, trimmed);
  });

  return app;
}
