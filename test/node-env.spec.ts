import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createNodeEnv } from "../apps/node/src/env";

const REQUIRED_NODE_ENV: Record<string, string> = {
  DATABASE_URL: "postgresql://postgres:postgres@127.0.0.1:5432/codra_test",
  APP_PRIVATE_KEY: "test-private-key",
  GITHUB_APP_ID: "123456",
  GITHUB_APP_WEBHOOK_SECRET: "test-webhook-secret",
  GITHUB_CLIENT_ID: "test-client-id",
  GITHUB_CLIENT_SECRET: "test-client-secret",
  AUTH_CALLBACK_URL: "https://codra.test/auth/github/callback",
  APP_URL: "https://codra.test",
  LLM_CONFIG_ENCRYPTION_KEY: "test-encryption-key",
  DASHBOARD_ALLOWED_USERS: "octocat",
};

const stubs = {
  SESSION_STORE: {} as any,
  APP_KV: {} as any,
  REVIEW_QUEUE: {} as any,
};

describe("createNodeEnv", () => {
  const mutableEnv = process.env as Record<string, string | undefined>;
  const originalEnv = { ...process.env } as Record<string, string | undefined>;

  beforeEach(() => {
    for (const [key, value] of Object.entries(REQUIRED_NODE_ENV)) {
      mutableEnv[key] = value;
    }
  });

  afterEach(() => {
    for (const key of Object.keys(REQUIRED_NODE_ENV)) {
      if (originalEnv[key] === undefined) {
        delete mutableEnv[key];
      } else {
        mutableEnv[key] = originalEnv[key];
      }
    }
  });

  it("throws an actionable error when DASHBOARD_ALLOWED_USERS is unset", () => {
    delete mutableEnv.DASHBOARD_ALLOWED_USERS;

    expect(() => createNodeEnv(stubs)).toThrow(
      /Missing required environment variable: DASHBOARD_ALLOWED_USERS/,
    );
    expect(() => createNodeEnv(stubs)).toThrow(
      /Example: DASHBOARD_ALLOWED_USERS=your-github-username/,
    );
  });

  it("throws when DASHBOARD_ALLOWED_USERS is empty or whitespace", () => {
    mutableEnv.DASHBOARD_ALLOWED_USERS = "";
    expect(() => createNodeEnv(stubs)).toThrow(
      /Missing required environment variable: DASHBOARD_ALLOWED_USERS/,
    );

    mutableEnv.DASHBOARD_ALLOWED_USERS = "   ";
    expect(() => createNodeEnv(stubs)).toThrow(
      /Missing required environment variable: DASHBOARD_ALLOWED_USERS/,
    );
  });

  it("uses configured DASHBOARD_ALLOWED_USERS without falling back to a hardcoded username", () => {
    mutableEnv.DASHBOARD_ALLOWED_USERS = "alice,bob";

    const env = createNodeEnv(stubs);
    expect(env.DASHBOARD_ALLOWED_USERS).toBe("alice,bob");
  });
});
