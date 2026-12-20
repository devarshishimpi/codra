import { z } from "zod";

export const setupCheckStatuses = ["passed", "failed", "unavailable"] as const;
export type SetupCheckStatus = (typeof setupCheckStatuses)[number];

export const setupCheckIds = [
  "github_app",
  "webhook",
  "model_providers",
  "queue_worker",
  "postgres",
] as const;
export type SetupCheckId = (typeof setupCheckIds)[number];

export const setupCheckRuntimes = [
  "cloudflare-worker",
  "node",
  "unknown",
] as const;
export type SetupCheckRuntime = (typeof setupCheckRuntimes)[number];

export const setupCheckRuntimeSchema = z.enum(setupCheckRuntimes);

export const setupCheckDetailValueSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
]);
export type SetupCheckDetailValue = z.infer<typeof setupCheckDetailValueSchema>;

export const setupCheckResultSchema = z.object({
  id: z.enum(setupCheckIds),
  label: z.string().min(1),
  status: z.enum(setupCheckStatuses),
  explanation: z.string().min(1),
  nextStep: z.string().min(1),
  checkedAt: z.string(),
  durationMs: z.number().int().nonnegative(),
  details: z.record(z.string(), setupCheckDetailValueSchema).optional(),
});
export type SetupCheckResult = z.infer<typeof setupCheckResultSchema>;

export const setupCheckDefinitionSchema = z.object({
  id: z.enum(setupCheckIds),
  label: z.string().min(1),
  description: z.string().min(1),
});
export type SetupCheckDefinition = z.infer<typeof setupCheckDefinitionSchema>;

export const SETUP_CHECK_DEFINITIONS: readonly SetupCheckDefinition[] = [
  {
    id: "github_app",
    label: "GitHub App",
    description:
      "Verifies GitHub App configuration, OAuth settings, and GitHub API installation access.",
  },
  {
    id: "webhook",
    label: "Webhook Delivery",
    description:
      "Verifies webhook signature configuration and queries PostgreSQL for recorded webhook delivery history.",
  },
  {
    id: "model_providers",
    label: "Model Providers",
    description:
      "Queries PostgreSQL for enabled LLM providers and verifies their saved encryption and credentials.",
  },
  {
    id: "queue_worker",
    label: "Queue & Worker",
    description:
      "Verifies the configured review queue and worker availability for this runtime.",
  },
  {
    id: "postgres",
    label: "PostgreSQL",
    description:
      "Runs an on-demand PostgreSQL connectivity check and surfaces cold-start or timeout status.",
  },
] as const;

export const setupChecksRunRequestSchema = z.strictObject({
  checks: z.array(z.enum(setupCheckIds)).min(1).optional(),
});
export type SetupChecksRunRequest = z.infer<typeof setupChecksRunRequestSchema>;

export const setupChecksResponseSchema = z.object({
  runtime: setupCheckRuntimeSchema,
  checkedAt: z.string(),
  overallStatus: z.enum(setupCheckStatuses),
  checks: z.array(setupCheckResultSchema),
});
export type SetupChecksResponse = z.infer<typeof setupChecksResponseSchema>;

export const setupCheckDefinitionsResponseSchema = z.object({
  runtime: setupCheckRuntimeSchema,
  checks: z.array(setupCheckDefinitionSchema),
});
export type SetupCheckDefinitionsResponse = z.infer<
  typeof setupCheckDefinitionsResponseSchema
>;
