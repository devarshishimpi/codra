import type { DbEnv } from "./env";
import {
  recurringFindingSchema,
  type RecurringFinding,
} from "@codraoss/schema";
import { queryRows } from "./client";

const DEFAULT_DAYS = 30;
const MIN_DAYS = 1;
const MAX_DAYS = 365;

const DEFAULT_MIN_OCCURRENCES = 3;
const MIN_OCCURRENCES = 1;
const MAX_OCCURRENCES = 1000;

const DEFAULT_MIN_PRS = 2;
const MIN_PRS = 1;
const MAX_PRS = 1000;

const DEFAULT_LIMIT = 25;
const MIN_LIMIT = 1;
const MAX_LIMIT = 100;

export type GetRecurringFindingsInput = {
  owner: string;
  repo: string;
  days?: number;
  minOccurrences?: number;
  minPrs?: number;
  limit?: number;
};

export type RecurringFindingsOptions = {
  days: number;
  minOccurrences: number;
  minPrs: number;
  limit: number;
};

export type RecurringFindingRow = {
  claim_type: string | null;
  normalized_title: string;
  example_titles: string[] | null;
  example_paths: string[] | null;
  occurrence_count: number;
  distinct_pr_count: number;
  marked_right_count: number;
  marked_wrong_count: number;
  first_seen_at: string | Date;
  last_seen_at: string | Date;
};

function clampInt(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(Math.trunc(parsed), min), max);
}

function toIsoTimestamp(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

/** Validate and clamp threshold parameters for recurring finding queries. */
export function resolveRecurringFindingsOptions(
  input: Pick<
    GetRecurringFindingsInput,
    "days" | "minOccurrences" | "minPrs" | "limit"
  >,
): RecurringFindingsOptions {
  return {
    days: clampInt(input.days, DEFAULT_DAYS, MIN_DAYS, MAX_DAYS),
    minOccurrences: clampInt(
      input.minOccurrences,
      DEFAULT_MIN_OCCURRENCES,
      MIN_OCCURRENCES,
      MAX_OCCURRENCES,
    ),
    minPrs: clampInt(input.minPrs, DEFAULT_MIN_PRS, MIN_PRS, MAX_PRS),
    limit: clampInt(input.limit, DEFAULT_LIMIT, MIN_LIMIT, MAX_LIMIT),
  };
}

/** Map a database aggregate row into a validated RecurringFinding record. */
export function mapRecurringFindingRow(
  row: RecurringFindingRow,
): RecurringFinding {
  const claimType = row.claim_type || "unlabelled";
  const normalizedTitle = row.normalized_title;
  const markedRightCount = row.marked_right_count;
  const markedWrongCount = row.marked_wrong_count;
  const totalFeedback = markedRightCount + markedWrongCount;

  return recurringFindingSchema.parse({
    clusterKey: `${claimType}:${normalizedTitle}`,
    claimType,
    normalizedTitle,
    exampleTitles: Array.isArray(row.example_titles)
      ? row.example_titles.slice(0, 3)
      : [],
    examplePaths: Array.isArray(row.example_paths)
      ? row.example_paths.slice(0, 5)
      : [],
    occurrenceCount: row.occurrence_count,
    distinctPrCount: row.distinct_pr_count,
    markedRightCount,
    markedWrongCount,
    falsePositiveRate:
      totalFeedback > 0 ? markedWrongCount / totalFeedback : null,
    firstSeenAt: toIsoTimestamp(row.first_seen_at),
    lastSeenAt: toIsoTimestamp(row.last_seen_at),
  });
}

/** Cluster posted review comments by claim type and normalized title with feedback precision metrics. */
export async function getRecurringFindings(
  env: DbEnv,
  input: GetRecurringFindingsInput,
): Promise<RecurringFinding[]> {
  if (!input.owner.trim() || !input.repo.trim()) {
    return [];
  }

  const { days, minOccurrences, minPrs, limit } =
    resolveRecurringFindingsOptions(input);

  // Distinct rc.id / cf.id counts prevent feedback join rows from inflating occurrence counts.
  const rows = await queryRows<RecurringFindingRow>(
    env,
    `
      SELECT
        COALESCE(rc.claim_type, 'unlabelled') AS claim_type,
        TRIM(REGEXP_REPLACE(LOWER(rc.title), '[^a-z0-9]+', ' ', 'g')) AS normalized_title,
        (ARRAY_AGG(DISTINCT rc.title ORDER BY rc.title))[1:3] AS example_titles,
        (ARRAY_AGG(DISTINCT rc.path ORDER BY rc.path))[1:5] AS example_paths,
        COUNT(DISTINCT rc.id)::int AS occurrence_count,
        COUNT(DISTINCT j.pr_number)::int AS distinct_pr_count,
        COUNT(DISTINCT cf.id) FILTER (WHERE cf.outcome = 'marked_right')::int AS marked_right_count,
        COUNT(DISTINCT cf.id) FILTER (WHERE cf.outcome IN ('marked_wrong', 'deleted'))::int AS marked_wrong_count,
        MIN(fr.created_at) AS first_seen_at,
        MAX(fr.created_at) AS last_seen_at
      FROM review_comments rc
      JOIN file_reviews fr ON fr.id = rc.file_review_id
      JOIN jobs j ON j.id = fr.job_id
      JOIN repositories r ON r.id = j.repository_id
      LEFT JOIN comment_feedback cf
        ON cf.repository_id = r.id
       AND cf.outcome IN ('marked_right', 'marked_wrong', 'deleted')
       AND (
         (rc.fingerprint IS NOT NULL AND cf.fingerprint = rc.fingerprint)
         OR (rc.fingerprint_v2 IS NOT NULL AND cf.fingerprint_v2 = rc.fingerprint_v2)
       )
      WHERE r.owner = $1
        AND r.repo = $2
        AND rc.posted = TRUE
        AND fr.created_at >= now() - ($3::int * interval '1 day')
      GROUP BY
        COALESCE(rc.claim_type, 'unlabelled'),
        TRIM(REGEXP_REPLACE(LOWER(rc.title), '[^a-z0-9]+', ' ', 'g'))
      HAVING COUNT(DISTINCT rc.id) >= $4::int
         AND COUNT(DISTINCT j.pr_number) >= $5::int
      ORDER BY
        occurrence_count DESC,
        distinct_pr_count DESC,
        last_seen_at DESC,
        claim_type ASC,
        normalized_title ASC
      LIMIT $6::int
    `,
    [input.owner, input.repo, days, minOccurrences, minPrs, limit],
  );

  return rows.map(mapRecurringFindingRow);
}
