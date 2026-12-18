import { z } from "zod";

export const recurringFindingSchema = z.object({
  clusterKey: z.string(),
  claimType: z.string(),
  normalizedTitle: z.string(),
  exampleTitles: z.array(z.string()),
  examplePaths: z.array(z.string()),
  occurrenceCount: z.number().int(),
  distinctPrCount: z.number().int(),
  markedRightCount: z.number().int(),
  markedWrongCount: z.number().int(),
  falsePositiveRate: z.number().nullable(),
  firstSeenAt: z.string(),
  lastSeenAt: z.string(),
});

export type RecurringFinding = z.infer<typeof recurringFindingSchema>;
