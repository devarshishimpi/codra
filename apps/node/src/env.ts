import type {
  SessionStore,
  IdentityProvider,
  KeyValueStore,
  QueueProducer,
  JobOrchestrator,
} from "@codraoss/core/ports";
import type { ReviewJobMessage } from "@codraoss/schema";

export interface NodeQueueWorkerProbe {
  pingRedis: () => Promise<void>;
  getActiveWorkersCount: () => Promise<number>;
  localWorkerExpected: boolean;
  isLocalWorkerRunning?: () => boolean;
}

export interface NodeAppBindings {
  SESSION_STORE: SessionStore;
  IDENTITY_PROVIDER?: IdentityProvider;
  APP_KV: KeyValueStore;
  PING_REDIS?: () => Promise<void>;
  QUEUE_WORKER_PROBE?: NodeQueueWorkerProbe;
  REVIEW_QUEUE: QueueProducer<ReviewJobMessage>;
  REVIEW_ORCHESTRATOR?: JobOrchestrator;

  DATABASE_CONFIG: { connectionString: string };

  APP_PRIVATE_KEY: string;
  GITHUB_APP_ID: string;
  GITHUB_APP_SLUG?: string;
  GITHUB_APP_WEBHOOK_SECRET: string;
  GITHUB_CLIENT_ID: string;
  GITHUB_CLIENT_SECRET: string;
  AUTH_CALLBACK_URL: string;
  APP_URL: string;
  DASHBOARD_ALLOWED_USERS: string;
  LLM_CONFIG_ENCRYPTION_KEY: string;
  BOT_USERNAME: string;
  ENVIRONMENT: string;
  SUBREQUEST_LIMIT?: string | number;
  CF_SUBREQUEST_LIMIT?: string | number;
}

export function createNodeEnv(stubs: {
  SESSION_STORE: SessionStore;
  APP_KV: KeyValueStore;
  PING_REDIS?: () => Promise<void>;
  QUEUE_WORKER_PROBE?: NodeQueueWorkerProbe;
  REVIEW_QUEUE: QueueProducer<ReviewJobMessage>;
  REVIEW_ORCHESTRATOR?: JobOrchestrator;
}): NodeAppBindings {
  const requireEnv = (key: string) => {
    const val = process.env[key];
    if (!val) throw new Error(`Missing required environment variable: ${key}`);
    return val;
  };

  const allowedUsers = process.env.DASHBOARD_ALLOWED_USERS;
  if (!allowedUsers || allowedUsers.split(",").every((u) => u.trim() === "")) {
    throw new Error(
      "Missing required environment variable: DASHBOARD_ALLOWED_USERS\n" +
        "Set it to a comma-separated list of GitHub usernames that are allowed to access the dashboard.\n" +
        "Example: DASHBOARD_ALLOWED_USERS=your-github-username",
    );
  }

  return {
    ...stubs,
    REVIEW_ORCHESTRATOR: stubs.REVIEW_ORCHESTRATOR,
    DATABASE_CONFIG: { connectionString: requireEnv("DATABASE_URL") },
    APP_PRIVATE_KEY: requireEnv("APP_PRIVATE_KEY"),
    GITHUB_APP_ID: requireEnv("GITHUB_APP_ID"),
    GITHUB_APP_SLUG: process.env.GITHUB_APP_SLUG,
    GITHUB_APP_WEBHOOK_SECRET: requireEnv("GITHUB_APP_WEBHOOK_SECRET"),
    GITHUB_CLIENT_ID: requireEnv("GITHUB_CLIENT_ID"),
    GITHUB_CLIENT_SECRET: requireEnv("GITHUB_CLIENT_SECRET"),
    AUTH_CALLBACK_URL: requireEnv("AUTH_CALLBACK_URL"),
    APP_URL: requireEnv("APP_URL"),
    DASHBOARD_ALLOWED_USERS: allowedUsers,
    LLM_CONFIG_ENCRYPTION_KEY: requireEnv("LLM_CONFIG_ENCRYPTION_KEY"),
    BOT_USERNAME: process.env.BOT_USERNAME || "codra-app",
    ENVIRONMENT: process.env.ENVIRONMENT || "development",
    SUBREQUEST_LIMIT: process.env.SUBREQUEST_LIMIT,
    CF_SUBREQUEST_LIMIT: process.env.CF_SUBREQUEST_LIMIT,
  };
}
