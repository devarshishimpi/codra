import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createNodeEnv } from "../../apps/node/src/env";

const stubs = {
  SESSION_STORE: {} as any,
  APP_KV: {} as any,
  REVIEW_QUEUE: {} as any,
};

const REQUIRED_BASE_ENV: Record<string, string> = {
  DATABASE_URL: "postgresql://postgres:postgres@localhost:5432/codra",
  APP_PRIVATE_KEY: "test-private-key",
  GITHUB_APP_ID: "123456",
  GITHUB_APP_WEBHOOK_SECRET: "test-webhook-secret",
  GITHUB_CLIENT_ID: "test-client-id",
  GITHUB_CLIENT_SECRET: "test-client-secret",
  AUTH_CALLBACK_URL: "http://localhost:3000/auth/github/callback",
  APP_URL: "http://localhost:3000",
  LLM_CONFIG_ENCRYPTION_KEY: "0".repeat(64),
};

describe("createNodeEnv", () => {
  const envRecord = process.env as Record<string, string | undefined>;
  const originalEnv = { ...envRecord };

  beforeEach(() => {
    for (const [key, value] of Object.entries(REQUIRED_BASE_ENV)) {
      envRecord[key] = value;
    }
  });

  afterEach(() => {
    for (const key of Object.keys(envRecord)) {
      if (!(key in originalEnv)) {
        delete envRecord[key];
      }
    }
    for (const [key, value] of Object.entries(originalEnv)) {
      envRecord[key] = value;
    }
  });

  it.each([
    ["unset", undefined],
    ["empty string", ""],
    ["whitespace-only", "   \t\n "],
    ["commas and whitespace only", " , , "],
  ])("throws an actionable startup error when DASHBOARD_ALLOWED_USERS is %s", (_label, value) => {
    if (value === undefined) {
      delete envRecord.DASHBOARD_ALLOWED_USERS;
    } else {
      envRecord.DASHBOARD_ALLOWED_USERS = value;
    }

    expect(() => createNodeEnv(stubs)).toThrow(
      /Missing required environment variable: DASHBOARD_ALLOWED_USERS/,
    );
    expect(() => createNodeEnv(stubs)).toThrow(
      /Example: DASHBOARD_ALLOWED_USERS=your-github-username/,
    );
  });

  it("returns DASHBOARD_ALLOWED_USERS when configured", () => {
    envRecord.DASHBOARD_ALLOWED_USERS = "alice,bob";

    const env = createNodeEnv(stubs);

    expect(env.DASHBOARD_ALLOWED_USERS).toBe("alice,bob");
  });

  it("accepts and passes through mixed empty segments when at least one username is present", () => {
    envRecord.DASHBOARD_ALLOWED_USERS = ",alice,";

    const env = createNodeEnv(stubs);

    expect(env.DASHBOARD_ALLOWED_USERS).toBe(",alice,");
  });
});
