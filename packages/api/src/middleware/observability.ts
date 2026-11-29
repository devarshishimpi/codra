import type { MiddlewareHandler } from "hono";
import type { ApiEnv } from "../ports";
import { logger } from "../logger";

export const observability: MiddlewareHandler<ApiEnv> = async (c, next) => {
  const requestId = c.req.header("x-request-id") || crypto.randomUUID();
  c.set("requestId", requestId);

  // Orchestrators probe /health and /health/ready every few seconds; skip info access logs while
  // keeping AsyncLocalStorage request context active so probe failure warnings keep requestId.
  const isHealthProbe =
    (c.req.method === "GET" || c.req.method === "HEAD") &&
    (c.req.path === "/health" || c.req.path === "/health/ready");

  return logger.runWithContext(
    {
      requestId,
      method: c.req.method,
      path: c.req.path,
    },
    async () => {
      if (isHealthProbe) {
        await next();
        return;
      }

      logger.info(`Incoming request: ${c.req.method} ${c.req.path}`);

      const start = Date.now();
      await next();
      const duration = Date.now() - start;

      logger.info(`Request completed: ${c.req.method} ${c.req.path}`, {
        status: c.res.status,
        durationMs: duration,
      });
    },
  );
};
