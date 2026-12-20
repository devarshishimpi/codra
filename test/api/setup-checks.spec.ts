import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createApiRouter,
  createDefaultQuotaChecker,
  readWebhookDeliverySummary,
  runGitHubAppCheck,
  runModelProvidersCheck,
  runWebhookCheck,
  type SetupChecksPort,
} from "@codraoss/api";
import { InMemorySessionStore } from "@codraoss/core";
import { runWithDb, type DbClient } from "@codraoss/db/client";
import { encryptLlmApiKey, listProviderModels } from "@codraoss/models";
import {
  setupCheckDefinitionsResponseSchema,
  setupChecksResponseSchema,
  type LlmProviderSecret,
} from "@codraoss/schema";

afterEach(() => {
  vi.restoreAllMocks();
});

async function createSessionEnv(
  setupChecks?: SetupChecksPort,
  extraDeps: Record<string, unknown> = {},
) {
  const sessionStore = new InMemorySessionStore();
  const token = await sessionStore.createSession({
    provider: "github",
    providerUserId: "42",
    login: "devarshishimpi",
    name: "Devarshi Shimpi",
    avatarUrl: null,
    email: null,
    signedInAt: new Date().toISOString(),
    metadata: { githubUserId: 42, githubUsername: "devarshishimpi" },
  });
  return {
    token,
    env: { deps: { sessionStore, setupChecks, ...extraDeps } } as any,
  };
}

function authHeaders(token: string, json = false) {
  return {
    Cookie: `codra_session=${token}`,
    "x-requested-with": "XMLHttpRequest",
    ...(json ? { "content-type": "application/json" } : {}),
  };
}

function okProbe(explanation: string, nextStep = "No action needed.") {
  return async () => ({ status: "passed" as const, explanation, nextStep });
}

const ENC_KEY = "encryption-key-with-at-least-16-chars";
const getSecret = async (key: string) =>
  key === "LLM_CONFIG_ENCRYPTION_KEY" ? ENC_KEY : null;

function makeProvider(overrides: Partial<LlmProviderSecret> = {}): LlmProviderSecret {
  return {
    id: "00000000-0000-0000-0000-000000000001",
    name: "OpenAI",
    apiFormat: "openai",
    baseUrl: "https://api.openai.com/v1",
    enabled: true,
    hasApiKey: true,
    encryptedApiKey: null,
    createdAt: "2026-12-20T00:00:00Z",
    updatedAt: "2026-12-20T00:00:00Z",
    ...overrides,
  };
}

describe("setup-checks API routes", () => {
  const app = createApiRouter();

  it("enforces session, CSRF, authz permissions, and 429 quota", async () => {
    const { token, env } = await createSessionEnv(undefined, {
      authz: {
        authorize: async ({ action }: { action: string }) =>
          action === "setupChecks.run"
            ? { allowed: false, reason: "operator only" }
            : { allowed: true },
      },
    });
    expect((await app.request("/api/setup-checks", {}, env)).status).toBe(401);
    expect(
      (
        await app.request(
          "/api/setup-checks",
          { method: "POST", headers: { Cookie: `codra_session=${token}` } },
          env,
        )
      ).status,
    ).toBe(403);
    expect(
      (await app.request("/api/setup-checks", { headers: authHeaders(token) }, env)).status,
    ).toBe(200);
    expect(
      (
        await app.request(
          "/api/setup-checks",
          { method: "POST", headers: authHeaders(token) },
          env,
        )
      ).status,
    ).toBe(403);

    const quota = await createSessionEnv(undefined, {
      checkQuota: async () => ({ allowed: false, retryAfterSeconds: 30, reason: "rate limit" }),
    });
    const throttled = await app.request(
      "/api/setup-checks",
      { method: "POST", headers: authHeaders(quota.token) },
      quota.env,
    );
    expect(throttled.status).toBe(429);
    expect(throttled.headers.get("retry-after")).toBe("30");

    const kvStore = new Map<string, string>();
    const checker = createDefaultQuotaChecker(
      {
        get: async (k) => kvStore.get(k) ?? null,
        put: async (k, v) => { kvStore.set(k, v); },
        delete: async (k) => { kvStore.delete(k); },
      },
      { maxSetupChecksPerWindow: 1 },
    );
    expect((await checker({ action: "setupChecks.run", user: { login: "u" } as any })).allowed).toBe(true);
    expect((await checker({ action: "setupChecks.run", user: { login: "u" } as any })).allowed).toBe(false);
  });

  it("does not run PostgreSQL on GET or non-DB subsets, and deduplicates check IDs", async () => {
    const checkPostgres = vi.fn(okProbe("pg ok"));
    const checkGitHubApp = vi.fn(okProbe("gh ok"));
    const checkWebhook = vi.fn(okProbe("wh ok"));
    const checkModelProviders = vi.fn(okProbe("llm ok"));
    const { token, env } = await createSessionEnv({
      runtime: "node",
      checkGitHubApp,
      checkWebhook,
      checkModelProviders,
      checkQueueWorker: vi.fn(okProbe("queue ok")),
      checkPostgres,
    });

    const getRes = await app.request("/api/setup-checks", { headers: authHeaders(token) }, env);
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("Cache-Control")).toBe("no-store");
    const defs = setupCheckDefinitionsResponseSchema.parse(await getRes.json());
    expect(defs.checks.map((c) => c.id)).toEqual([
      "github_app",
      "webhook",
      "model_providers",
      "queue_worker",
      "postgres",
    ]);
    expect(checkPostgres).not.toHaveBeenCalled();

    const dedupRes = await app.request(
      "/api/setup-checks",
      {
        method: "POST",
        headers: authHeaders(token, true),
        body: JSON.stringify({ checks: ["github_app", "github_app"] }),
      },
      env,
    );
    const dedupBody = setupChecksResponseSchema.parse(await dedupRes.json());
    expect(dedupBody.checks.map((c) => c.id)).toEqual(["github_app"]);
    expect(checkGitHubApp).toHaveBeenCalledTimes(1);
    expect(checkPostgres).not.toHaveBeenCalled();

    await app.request(
      "/api/setup-checks",
      {
        method: "POST",
        headers: authHeaders(token, true),
        body: JSON.stringify({ checks: ["webhook", "model_providers"] }),
      },
      env,
    );
    expect(checkWebhook).toHaveBeenCalledTimes(1);
    expect(checkModelProviders).toHaveBeenCalledTimes(1);
    expect(checkPostgres).not.toHaveBeenCalled();
  });

  it("runs all checks, aggregates statuses, and validates POST body", async () => {
    const mixed = await createSessionEnv({
      runtime: "cloudflare-worker",
      checkGitHubApp: okProbe("GitHub App ok"),
      checkWebhook: okProbe("Webhook ok"),
      checkModelProviders: okProbe("Models ok"),
      checkQueueWorker: async () => ({
        status: "unavailable",
        explanation: "Cloudflare bindings present.",
        nextStep: "Check dashboard.",
      }),
      checkPostgres: okProbe("Postgres ok"),
    });
    const mixedRes = await app.request(
      "/api/setup-checks",
      { method: "POST", headers: authHeaders(mixed.token) },
      mixed.env,
    );
    expect(mixedRes.status).toBe(200);
    expect(setupChecksResponseSchema.parse(await mixedRes.json()).overallStatus).toBe("unavailable");

    const failing = await createSessionEnv({
      runtime: "node",
      checkGitHubApp: okProbe("ok"),
      checkWebhook: okProbe("ok"),
      checkModelProviders: okProbe("ok"),
      checkQueueWorker: async () => { throw new Error("redis://:supersecret@redis.internal:6379"); },
      checkPostgres: okProbe("ok"),
    });
    const failedRes = await app.request(
      "/api/setup-checks",
      { method: "POST", headers: authHeaders(failing.token) },
      failing.env,
    );
    const failedText = await failedRes.text();
    expect(setupChecksResponseSchema.parse(JSON.parse(failedText)).overallStatus).toBe("failed");
    expect(failedText).not.toContain("supersecret");

    const missingPort = await createSessionEnv(undefined);
    const unavailRes = await app.request(
      "/api/setup-checks",
      { method: "POST", headers: authHeaders(missingPort.token) },
      missingPort.env,
    );
    expect(setupChecksResponseSchema.parse(await unavailRes.json()).overallStatus).toBe("unavailable");

    for (const badBody of ["{bad", JSON.stringify({ checks: [] }), JSON.stringify({ checks: ["unknown"] })]) {
      const res = await app.request(
        "/api/setup-checks",
        { method: "POST", headers: authHeaders(missingPort.token, true), body: badBody },
        missingPort.env,
      );
      expect(res.status).toBe(400);
    }
  });
});

describe("dependency check helpers", () => {
  it("evaluates GitHub App config, timeout, 5xx, key-parse errors without secrets", async () => {
    const base = {
      appId: "123",
      privateKey: "SECRET_PEM_KEY",
      clientId: "cid",
      clientSecret: "SECRET_CLIENT",
      authCallbackUrl: "https://codra.test/auth/github/callback",
    };
    expect((await runGitHubAppCheck({ ...base, listInstallations: async () => [{ id: 1 }] })).status).toBe("passed");
    expect((await runGitHubAppCheck({ ...base, appId: "", listInstallations: async () => [] })).status).toBe("failed");

    const rejected = await runGitHubAppCheck({
      ...base,
      listInstallations: async () => { throw Object.assign(new Error("SECRET_PEM_KEY"), { status: 401 }); },
    });
    expect(rejected.status).toBe("failed");
    expect(JSON.stringify(rejected)).not.toContain("SECRET_PEM_KEY");

    const upstream = await runGitHubAppCheck({
      ...base,
      listInstallations: async () => { throw Object.assign(new Error("bad gateway"), { status: 502 }); },
    });
    expect(upstream.status).toBe("failed");
    expect(upstream.details?.httpStatus).toBe(502);

    const badPem = await runGitHubAppCheck({
      ...base,
      listInstallations: async () => {
        const err = new Error("invalid pkcs8");
        err.name = "InvalidCharacterError";
        throw err;
      },
    });
    expect(badPem.status).toBe("failed");
    expect(badPem.explanation).toContain("could not be parsed");

    const timedOut = await runGitHubAppCheck({
      ...base,
      timeoutMs: 10,
      listInstallations: () => new Promise(() => {}),
    });
    expect(timedOut.status).toBe("failed");
    expect(timedOut.explanation.toLowerCase()).toContain("timed out");
  });

  it("evaluates webhook config, stripped APP_URL, LIMIT 1 query, and DB error classification", async () => {
    const query = vi.fn(async (_sqlText: string) => [
      { event_name: "pull_request", received_at: "2026-12-20T12:00:00Z" },
    ]);
    await runWithDb(
      { HYPERDRIVE: { connectionString: "postgres://local/test" }, APP_KV: {} as any },
      async () => {
        const summary = await readWebhookDeliverySummary({} as any);
        expect(summary).toEqual({
          hasDeliveries: true,
          latestEventName: "pull_request",
          latestReceivedAt: "2026-12-20T12:00:00Z",
        });
      },
      { query: query as unknown as DbClient["query"], transaction: vi.fn() },
    );
    expect(query.mock.calls[0][0]).toContain("LIMIT 1");
    expect(query.mock.calls[0][0]).not.toContain("COUNT(*)");

    const passed = await runWebhookCheck({
      webhookSecret: "whsec_secret_value",
      appUrl: "https://user:pass@codra.test/base/?q=1#frag",
      readDeliverySummary: async () => ({
        hasDeliveries: true,
        latestEventName: "pull_request",
        latestReceivedAt: "2026-12-20T12:00:00Z",
      }),
    });
    expect(passed.status).toBe("passed");
    expect(passed.details?.webhookUrl).toBe("https://codra.test/base/webhook");
    expect(JSON.stringify(passed)).not.toContain("whsec_secret_value");

    const empty = await runWebhookCheck({
      webhookSecret: "whsec_secret_value",
      appUrl: "https://codra.test",
      readDeliverySummary: async () => ({ hasDeliveries: false, latestEventName: null, latestReceivedAt: null }),
    });
    expect(empty.status).toBe("unavailable");

    const dbTimedOut = await runWebhookCheck({
      webhookSecret: "whsec_secret_value",
      appUrl: "https://codra.test",
      dbTimeoutMs: 10,
      readDeliverySummary: () => new Promise(() => {}),
    });
    expect(dbTimedOut.status).toBe("unavailable");
    expect(dbTimedOut.details?.timedOut).toBe(true);
    expect(dbTimedOut.details?.coldStartLikely).toBe(true);

    const dbAuthErr = await runWebhookCheck({
      webhookSecret: "whsec_secret_value",
      appUrl: "https://codra.test",
      readDeliverySummary: async () => { throw Object.assign(new Error("auth"), { code: "28P01" }); },
    });
    expect(dbAuthErr.explanation).toContain("28P01");

    expect(
      (await runWebhookCheck({ webhookSecret: "", appUrl: "https://codra.test", readDeliverySummary: async () => ({ hasDeliveries: false, latestEventName: null, latestReceivedAt: null }) })).status,
    ).toBe("failed");
  });

  it("evaluates model providers concurrently, handles 500 w/ '401' text, decrypt fail, vertex URL, and DB errors", async () => {
    const encryptedApiKey = await encryptLlmApiKey({ getSecret }, "sk-real-secret-api-key");
    const openai = makeProvider({ name: "OpenAI", encryptedApiKey });
    const anthropic = makeProvider({
      id: "00000000-0000-0000-0000-000000000002",
      name: "Anthropic",
      apiFormat: "anthropic",
      encryptedApiKey,
    });

    const ok = await runModelProvidersCheck({
      listProviderSecrets: async () => [openai, anthropic],
      getSecret,
      cloudflareAiEnabled: false,
      hasAiBinding: false,
      verifyProviderModels: async () => ["m1"],
    });
    expect(ok.status).toBe("passed");
    expect(ok.explanation).toContain("OpenAI, Anthropic");
    expect(JSON.stringify(ok)).not.toContain("sk-real-secret-api-key");

    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response('{"error":"upstream 401 token rejected"}', { status: 500 }),
    );
    const http500With401Body = await runModelProvidersCheck({
      listProviderSecrets: async () => [openai],
      getSecret,
      cloudflareAiEnabled: false,
      hasAiBinding: false,
      verifyProviderModels: listProviderModels,
    });
    expect(http500With401Body.status).toBe("failed");
    expect(http500With401Body.explanation).toContain("HTTP 500");
    expect(http500With401Body.explanation).not.toContain("authentication failed");

    const badDecrypt = await runModelProvidersCheck({
      listProviderSecrets: async () => [makeProvider({ encryptedApiKey: "v1:bad:data" })],
      getSecret,
      cloudflareAiEnabled: false,
      hasAiBinding: false,
    });
    expect(badDecrypt.status).toBe("failed");
    expect(badDecrypt.explanation).toContain("decrypt");

    const badVertex = await runModelProvidersCheck({
      listProviderSecrets: async () => [
        makeProvider({ name: "Vertex", apiFormat: "vertex", baseUrl: "http://127.0.0.1:8080", encryptedApiKey }),
      ],
      getSecret,
      cloudflareAiEnabled: false,
      hasAiBinding: false,
    });
    expect(badVertex.status).toBe("failed");
    expect(badVertex.explanation).toContain("base URL");

    const workersOnly = await runModelProvidersCheck({
      listProviderSecrets: async () => [
        makeProvider({ name: "Cloudflare Workers AI", apiFormat: "cloudflare-workers-ai", hasApiKey: false }),
      ],
      getSecret,
      cloudflareAiEnabled: false,
      hasAiBinding: false,
    });
    expect(workersOnly.status).toBe("unavailable");

    const dbTimeout = await runModelProvidersCheck({
      listProviderSecrets: () => new Promise(() => {}),
      getSecret,
      cloudflareAiEnabled: false,
      hasAiBinding: false,
      dbTimeoutMs: 10,
    });
    expect(dbTimeout.status).toBe("unavailable");
    expect(dbTimeout.details?.timedOut).toBe(true);

    const dbSchemaMissing = await runModelProvidersCheck({
      listProviderSecrets: async () => { throw Object.assign(new Error("missing table"), { code: "42P01" }); },
      getSecret,
      cloudflareAiEnabled: false,
      hasAiBinding: false,
    });
    expect(dbSchemaMissing.explanation).toContain("42P01");
  });
});

