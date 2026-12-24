import { z } from "zod";

export const recurringFindingSchema = z.object({
  clusterKey: z.string(),
  claimType: z.string(),
  normalizedTitle: z.string(),
  exampleTitles: z.array(z.string()),
  examplePaths: z.array(z.string()),
  occurrenceCount: z.number().int().nonnegative(),
  distinctPrCount: z.number().int().nonnegative(),
  markedRightCount: z.number().int().nonnegative(),
  markedWrongCount: z.number().int().nonnegative(),
  falsePositiveRate: z.number().min(0).max(1).nullable(),
  firstSeenAt: z.string(),
  lastSeenAt: z.string(),
});

export type RecurringFinding = z.infer<typeof recurringFindingSchema>;

export const agentsMdSuggestionKindSchema = z.enum([
  "suppress_convention",
  "prevent_bug",
]);

export type AgentsMdSuggestionKind = z.infer<
  typeof agentsMdSuggestionKindSchema
>;

export const agentsMdSuggestionSchema = recurringFindingSchema.extend({
  suggestionKind: agentsMdSuggestionKindSchema,
  targetDirectory: z.string().nullable(),
  suggestedMarkdown: z.string(),
});

export type AgentsMdSuggestion = z.infer<typeof agentsMdSuggestionSchema>;
