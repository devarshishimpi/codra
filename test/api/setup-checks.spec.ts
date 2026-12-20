import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createApiRouter,
  runGitHubAppCheck,
  runModelProvidersCheck,
  runPostgresCheck,
  runWebhookCheck,
  type SetupChecksPort,
} from "@codraoss/api";
import { InMemorySessionStore } from "@codraoss/core";
import { encryptLlmApiKey } from "@codraoss/models";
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

describe("setup-checks API routes", () => {
  const app = createApiRouter();

  it("enforces session, CSRF, and authz permissions", async () => {
    const { token, env } = await createSessionEnv(undefined, {
      authz: {
        authorize: async ({ action }: { action: string }) =>
          action === "setupChecks.run"
            ? { allowed: false, reason: "operator only" }
            : { allowed: true },
      },
    });

    expect((await app.request("/api/setup-checks", {}, env)).status).toBe(401);
    const noCsrf = await app.request(
      "/api/setup-checks",
      { method: "POST", headers: { Cookie: `codra_session=${token}` } },
      env,
    );
    expect(noCsrf.status).toBe(403);
    expect(
      (await app.request("/api/setup-checks", { headers: authHeaders(token) }, env))
        .status,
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
  });

  it("does not run PostgreSQL on GET or when postgres is not requested", async () => {
    const checkPostgres = vi.fn(okProbe("pg ok"));
    const checkGitHubApp = vi.fn(okProbe("gh ok"));
    const { token, env } = await createSessionEnv({
      runtime: "node",
      checkGitHubApp,
      checkWebhook: vi.fn(okProbe("wh ok")),
      checkModelProviders: vi.fn(okProbe("llm ok")),
      checkQueueWorker: vi.fn(okProbe("queue ok")),
      checkPostgres,
    });

    const getRes = await app.request(
      "/api/setup-checks",
      { headers: authHeaders(token) },
      env,
    );
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("Cache-Control")).toBe("no-store");
    const defs = setupCheckDefinitionsResponseSchema.parse(await getRes.json());
    expect(defs.runtime).toBe("node");
    expect(defs.checks.map((c) => c.id)).toEqual([
      "github_app",
      "webhook",
      "model_providers",
      "queue_worker",
      "postgres",
    ]);
    expect(checkPostgres).not.toHaveBeenCalled();

    const partialRes = await app.request(
      "/api/setup-checks",
      {
        method: "POST",
        headers: authHeaders(token, true),
        body: JSON.stringify({ checks: ["github_app"] }),
      },
      env,
    );
    expect(partialRes.status).toBe(200);
    const partialBody = setupChecksResponseSchema.parse(await partialRes.json());
    expect(partialBody.checks.map((c) => c.id)).toEqual(["github_app"]);
    expect(checkGitHubApp).toHaveBeenCalledTimes(1);
    expect(checkPostgres).not.toHaveBeenCalled();
  });

  it("runs all checks on POST and aggregates passed, unavailable, and failed states", async () => {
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
    expect(mixedRes.headers.get("Cache-Control")).toBe("no-store");
    const mixedBody = setupChecksResponseSchema.parse(await mixedRes.json());
    expect(mixedBody.overallStatus).toBe("unavailable");
    expect(mixedBody.checks).toHaveLength(5);

    const failing = await createSessionEnv({
      runtime: "node",
      checkGitHubApp: okProbe("GitHub App ok"),
      checkWebhook: okProbe("Webhook ok"),
      checkModelProviders: okProbe("Models ok"),
      checkQueueWorker: async () => {
        throw new Error("redis://:supersecret@redis.internal:6379");
      },
      checkPostgres: okProbe("Postgres ok"),
    });
    const failedRes = await app.request(
      "/api/setup-checks",
      { method: "POST", headers: authHeaders(failing.token) },
      failing.env,
    );
    const text = await failedRes.text();
    const failedBody = setupChecksResponseSchema.parse(JSON.parse(text));
    expect(failedBody.overallStatus).toBe("failed");
    expect(text).not.toContain("supersecret");
    expect(text).not.toContain("redis.internal");

    const missingPort = await createSessionEnv(undefined);
    const unavailRes = await app.request(
      "/api/setup-checks",
      { method: "POST", headers: authHeaders(missingPort.token) },
      missingPort.env,
    );
    const unavailBody = setupChecksResponseSchema.parse(await unavailRes.json());
    expect(unavailBody.overallStatus).toBe("unavailable");
    expect(unavailBody.checks.every((c) => c.status === "unavailable")).toBe(true);
  });

  it("rejects invalid check selection bodies with 400", async () => {
    const { token, env } = await createSessionEnv(undefined);
    const badJson = await app.request(
      "/api/setup-checks",
      { method: "POST", headers: authHeaders(token, true), body: "{bad" },
      env,
    );
    expect(badJson.status).toBe(400);

    const badId = await app.request(
      "/api/setup-checks",
      {
        method: "POST",
        headers: authHeaders(token, true),
        body: JSON.stringify({ checks: ["unknown_dep"] }),
      },
      env,
    );
    expect(badId.status).toBe(400);
  });
});

describe("dependency check helpers", () => {
  it("evaluates GitHub App config and API access without exposing secrets", async () => {
    const passed = await runGitHubAppCheck({
      appId: "123",
      privateKey: "SECRET_PEM_KEY",
      clientId: "cid",
      clientSecret: "SECRET_CLIENT",
      authCallbackUrl: "https://codra.test/auth/github/callback",
      listInstallations: async () => [{ id: 1 }],
    });
    expect(passed.status).toBe("passed");
    expect(passed.details?.installationCount).toBe(1);

    const missing = await runGitHubAppCheck({
      appId: "",
      privateKey: "",
      clientId: "cid",
      clientSecret: "SECRET_CLIENT",
      authCallbackUrl: "https://codra.test/auth/github/callback",
      listInstallations: async () => [],
    });
    expect(missing.status).toBe("failed");
    expect(missing.explanation).toContain("GITHUB_APP_ID");

    const rejected = await runGitHubAppCheck({
      appId: "123",
      privateKey: "SECRET_PEM_KEY",
      clientId: "cid",
      clientSecret: "SECRET_CLIENT",
      authCallbackUrl: "https://codra.test/auth/github/callback",
      listInstallations: async () => {
        throw Object.assign(new Error("Bad credentials SECRET_PEM_KEY"), { status: 401 });
      },
    });
    expect(rejected.status).toBe("failed");
    expect(JSON.stringify(rejected)).not.toContain("SECRET_PEM_KEY");
    expect(JSON.stringify(rejected)).not.toContain("SECRET_CLIENT");
  });

  it("evaluates webhook configuration and delivery history", async () => {
    const passed = await runWebhookCheck({
      webhookSecret: "whsec_secret_value",
      appUrl: "https://codra.test",
      readDeliverySummary: async () => ({
        totalCount: 4,
        latestEventName: "pull_request",
        latestReceivedAt: "2026-12-20T12:00:00Z",
      }),
    });
    expect(passed.status).toBe("passed");
    expect(JSON.stringify(passed)).not.toContain("whsec_secret_value");

    const noDeliveries = await runWebhookCheck({
      webhookSecret: "whsec_secret_value",
      appUrl: "https://codra.test",
      readDeliverySummary: async () => ({
        totalCount: 0,
        latestEventName: null,
        latestReceivedAt: null,
      }),
    });
    expect(noDeliveries.status).toBe("unavailable");

    const dbDown = await runWebhookCheck({
      webhookSecret: "whsec_secret_value",
      appUrl: "https://codra.test",
      readDeliverySummary: async () => {
        throw new Error("postgres://user:secret@db.internal:5432/codra");
      },
    });
    expect(dbDown.status).toBe("unavailable");
    expect(JSON.stringify(dbDown)).not.toContain("secret@db.internal");

    const missingSecret = await runWebhookCheck({
      webhookSecret: "",
      appUrl: "https://codra.test",
      readDeliverySummary: async () => ({
        totalCount: 0,
        latestEventName: null,
        latestReceivedAt: null,
      }),
    });
    expect(missingSecret.status).toBe("failed");
  });

  it("evaluates model provider credentials and runtime availability without leaking keys", async () => {
    const encryptionKey = "encryption-key-with-at-least-16-chars";
    const getSecret = async (key: string) =>
      key === "LLM_CONFIG_ENCRYPTION_KEY" ? encryptionKey : null;
    const encryptedApiKey = await encryptLlmApiKey({ getSecret }, "sk-real-secret-api-key");
    const provider: LlmProviderSecret = {
      id: "00000000-0000-0000-0000-000000000001",
      name: "OpenAI",
      apiFormat: "openai",
      baseUrl: "https://api.openai.com/v1",
      enabled: true,
      hasApiKey: true,
      encryptedApiKey,
      createdAt: "2026-12-20T00:00:00Z",
      updatedAt: "2026-12-20T00:00:00Z",
    };

    const ok = await runModelProvidersCheck({
      listProviderSecrets: async () => [provider],
      getSecret,
      cloudflareAiEnabled: false,
      hasAiBinding: false,
      verifyProviderModels: async () => ["gpt-5"],
    });
    expect(ok.status).toBe("passed");
    expect(JSON.stringify(ok)).not.toContain("sk-real-secret-api-key");

    const unauthorized = await runModelProvidersCheck({
      listProviderSecrets: async () => [provider],
      getSecret,
      cloudflareAiEnabled: false,
      hasAiBinding: false,
      verifyProviderModels: async () => {
        throw new Error("OpenAI model list failed with 401: sk-real-secret-api-key");
      },
    });
    expect(unauthorized.status).toBe("failed");
    expect(JSON.stringify(unauthorized)).not.toContain("sk-real-secret-api-key");

    const workersOnlyInNode = await runModelProvidersCheck({
      listProviderSecrets: async () => [
        {
          ...provider,
          name: "Cloudflare Workers AI",
          apiFormat: "cloudflare-workers-ai",
          hasApiKey: false,
          encryptedApiKey: null,
        },
      ],
      getSecret,
      cloudflareAiEnabled: false,
      hasAiBinding: false,
    });
    expect(workersOnlyInNode.status).toBe("unavailable");
  });
});

describe("PostgreSQL cold-start and timeout handling", () => {
  it("reports cold-start wake latency, startup error 57P03, timeout, and sanitizes DSNs", async () => {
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
      expect(slowResult.explanation.toLowerCase()).toContain("cold start");
      expect(slowResult.details?.coldStartLikely).toBe(true);

      let rejectLate!: (err: Error) => void;
      const timeoutPending = runPostgresCheck(
        () => new Promise<void>((_, reject) => { rejectLate = reject; }),
        { timeoutMs: 1_000 },
      );
      await vi.advanceTimersByTimeAsync(1_100);
      const timeoutResult = await timeoutPending;
      expect(timeoutResult.status).toBe("failed");
      expect(timeoutResult.explanation.toLowerCase()).toContain("timed out");
      expect(timeoutResult.details?.timedOut).toBe(true);
      expect(timeoutResult.details?.coldStartLikely).toBe(true);

      rejectLate(new Error("postgres://admin:topsecret@neon.tech/codra"));
      await vi.advanceTimersByTimeAsync(0);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
      vi.useRealTimers();
    }

    const startingUp = await runPostgresCheck(async () => {
      throw Object.assign(new Error("the database system is starting up"), { code: "57P03" });
    });
    expect(startingUp.status).toBe("failed");
    expect(startingUp.details?.coldStartLikely).toBe(true);

    const connError = await runPostgresCheck(async () => {
      throw Object.assign(
        new Error("connect ECONNREFUSED postgres://user:topsecret@db.internal:5432/codra"),
        { code: "ECONNREFUSED" },
      );
    });
    expect(connError.status).toBe("failed");
    expect(JSON.stringify(connError)).not.toContain("topsecret");
    expect(JSON.stringify(connError)).not.toContain("db.internal");
  });
});
