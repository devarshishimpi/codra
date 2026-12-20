import { Hono } from "hono";
import type { Context, MiddlewareHandler } from "hono";
import type { ApiEnv } from "./ports";
import { requireSession } from "./middleware/auth";
import { requireCsrfHeader } from "./middleware/csrf";
import { observability } from "./middleware/observability";
import { createAuthRouter } from "./routes/auth";
import { createWebhookRouter } from "./routes/webhook";
import { createAuthApiRouter } from "./routes/api/auth";
import { createJobsRouter } from "./routes/api/jobs";
import { createReposRouter } from "./routes/api/repos";
import { createStatsRouter } from "./routes/api/stats";
import { createModelsRouter } from "./routes/api/models";
import { createSettingsRouter } from "./routes/api/settings";
import { createSetupChecksRouter } from "./routes/api/setup-checks";
import { createHealthRouter } from "./routes/health";

async function serveIndex(c: Context<ApiEnv>) {
  // If the host platform passes an ASSETS binding via `c.env`, use it (e.g., Cloudflare Workers).
  const assets = (c.env as any).ASSETS;
  if (assets && typeof assets.fetch === "function") {
    // Method call, and `/` not `/index.html`: detaching throws, and `/index.html` 307s into a loop.
    const response = await assets.fetch(
      new Request(new URL("/", c.req.url), c.req.raw),
    );
    const newResponse = new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
    newResponse.headers.set("Cache-Control", "no-cache");
    return newResponse;
  }

  c.header("Cache-Control", "no-cache");
  return c.text("Not Found: Please mount UI static assets handler here.", 404);
}

export interface ApiRouterOptions {
  serveIndex?: (c: Context<ApiEnv>) => Response | Promise<Response>;
  // Cross-cutting request middleware; also sees /webhook and /auth, which the /api/* guards skip.
  beforeAuth?: MiddlewareHandler<ApiEnv>[];
  // Runs on /api/* after the session and CSRF guards, so `sessionUser` is populated.
  afterAuth?: MiddlewareHandler<ApiEnv>[];
  pages?: string[];
  publicPages?: string[];
  // Called last, so paths added under /api/* still inherit the session, CSRF and afterAuth middleware.
  routes?: (app: Hono<ApiEnv>) => void;
}

export function createApiRouter(options: ApiRouterOptions = {}) {
  const app = new Hono<ApiEnv>();
  const renderIndex = options.serveIndex ?? serveIndex;

  app.use("*", observability);
  for (const middleware of options.beforeAuth ?? []) {
    app.use("*", middleware);
  }

  // Liveness: the process is up. Touches no dependency, no session required.
  app.get("/health", (c) =>
    c.json({ status: "ok", timestamp: new Date().toISOString() }),
  );
  // Readiness: PostgreSQL and the KV/Redis store answer. 503 when one does not.
  app.route("/health", createHealthRouter());

  app.use("/auth/logout", requireSession);
  app.use("/auth/logout", requireCsrfHeader);

  app.route("/auth", createAuthRouter());
  app.route("/webhook", createWebhookRouter());

  app.use("/api/*", requireSession);
  app.use("/api/*", requireCsrfHeader);
  for (const middleware of options.afterAuth ?? []) {
    app.use("/api/*", middleware);
  }

  app.route("/api/auth", createAuthApiRouter());
  app.route("/api/jobs", createJobsRouter());
  app.route("/api/repos", createReposRouter());
  app.route("/api/stats", createStatsRouter());
  app.route("/api/models", createModelsRouter());
  app.route("/api/settings", createSettingsRouter());
  app.route("/api/setup-checks", createSetupChecksRouter());

  app.get("/login", renderIndex);
  app.get("/", renderIndex); // Unauthenticated landing page
  app.get("/dashboard", requireSession, renderIndex);
  app.get("/jobs", requireSession, renderIndex);
  app.get("/jobs/*", requireSession, renderIndex);
  app.get("/repos", requireSession, renderIndex);
  app.get("/stats", requireSession, renderIndex);
  app.get("/settings", requireSession, renderIndex);
  app.get("/account", requireSession, renderIndex);

  for (const path of options.publicPages ?? []) {
    app.get(path, renderIndex);
  }
  for (const path of options.pages ?? []) {
    app.get(path, requireSession, renderIndex);
  }

  options.routes?.(app);

  return app;
}
