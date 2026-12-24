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
  includeDismissed?: boolean;
};

export type DismissRecurringFindingInput = {
  owner: string;
  repo: string;
  clusterKey: string;
  dismissedBy?: number | null;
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
  const owner = input.owner.trim();
  const repo = input.repo.trim();
  if (!owner || !repo) {
    return [];
  }

  const { days, minOccurrences, minPrs, limit } =
    resolveRecurringFindingsOptions(input);
  const includeDismissed = Boolean(input.includeDismissed);

  // Deduplicate feedback per posted comment (preferring explicit dashboard labels over webhook deletions).
  const rows = await queryRows<RecurringFindingRow>(
    env,
    `
      WITH posted_comments AS (
        SELECT
          rc.id,
          r.id AS repository_id,
          j.pr_number,
          rc.title,
          rc.path,
          rc.fingerprint,
          rc.fingerprint_v2,
          COALESCE(NULLIF(rc.claim_type, ''), 'unlabelled') AS claim_type,
          TRIM(REGEXP_REPLACE(LOWER(rc.title), '[^a-z0-9]+', ' ', 'g')) AS normalized_title,
          fr.created_at
        FROM review_comments rc
        JOIN file_reviews fr ON fr.id = rc.file_review_id
        JOIN jobs j ON j.id = fr.job_id
        JOIN repositories r ON r.id = j.repository_id
        WHERE r.owner = $1
          AND r.repo = $2
          AND rc.posted = TRUE
          AND fr.created_at >= now() - ($3::int * interval '1 day')
      ),
      filtered_comments AS (
        SELECT *
        FROM posted_comments pc
        WHERE pc.normalized_title <> ''
          AND (
            $7::boolean
            OR NOT EXISTS (
              SELECT 1
              FROM recurring_finding_dismissals rfd
              WHERE rfd.repository_id = pc.repository_id
                AND rfd.cluster_key = pc.claim_type || ':' || pc.normalized_title
            )
          )
      ),
      comment_feedback_latest AS (
        SELECT DISTINCT ON (fc.id)
          fc.id AS comment_id,
          cf.outcome
        FROM filtered_comments fc
        JOIN comment_feedback cf
          ON cf.repository_id = fc.repository_id
         AND cf.created_at >= now() - ($3::int * interval '1 day')
         AND (cf.pr_number IS NULL OR cf.pr_number = fc.pr_number)
         AND cf.outcome IN ('marked_right', 'marked_wrong', 'deleted')
         AND (
           (fc.fingerprint IS NOT NULL AND fc.fingerprint <> '' AND cf.fingerprint = fc.fingerprint)
           OR (fc.fingerprint_v2 IS NOT NULL AND fc.fingerprint_v2 <> '' AND cf.fingerprint_v2 = fc.fingerprint_v2)
         )
        ORDER BY
          fc.id,
          CASE WHEN cf.source = 'dashboard' THEN 0 ELSE 1 END ASC,
          cf.created_at DESC,
          cf.id DESC
      )
      SELECT
        fc.claim_type,
        fc.normalized_title,
        (ARRAY_AGG(DISTINCT fc.title ORDER BY fc.title))[1:3] AS example_titles,
        (ARRAY_AGG(DISTINCT fc.path ORDER BY fc.path))[1:5] AS example_paths,
        COUNT(*)::int AS occurrence_count,
        COUNT(DISTINCT fc.pr_number)::int AS distinct_pr_count,
        COUNT(*) FILTER (WHERE cfl.outcome = 'marked_right')::int AS marked_right_count,
        COUNT(*) FILTER (WHERE cfl.outcome IN ('marked_wrong', 'deleted'))::int AS marked_wrong_count,
        MIN(fc.created_at) AS first_seen_at,
        MAX(fc.created_at) AS last_seen_at
      FROM filtered_comments fc
      LEFT JOIN comment_feedback_latest cfl ON cfl.comment_id = fc.id
      GROUP BY
        fc.claim_type,
        fc.normalized_title
      HAVING COUNT(*) >= $4::int
         AND COUNT(DISTINCT fc.pr_number) >= $5::int
      ORDER BY
        occurrence_count DESC,
        distinct_pr_count DESC,
        last_seen_at DESC,
        fc.claim_type ASC,
        fc.normalized_title ASC
      LIMIT $6::int
    `,
    [owner, repo, days, minOccurrences, minPrs, limit, includeDismissed],
  );

  return rows.map(mapRecurringFindingRow);
}

/** Persist a repository-scoped dismissal for a recurring finding cluster key. */
export async function dismissRecurringFinding(
  env: DbEnv,
  input: DismissRecurringFindingInput,
): Promise<boolean> {
  const owner = input.owner.trim();
  const repo = input.repo.trim();
  const clusterKey = input.clusterKey.trim();
  if (!owner || !repo || !clusterKey) {
    return false;
  }

  if (
    input.dismissedBy !== undefined &&
    input.dismissedBy !== null &&
    !Number.isSafeInteger(input.dismissedBy)
  ) {
    throw new Error("dismissedBy must be a safe integer");
  }
  const dismissedBy = input.dismissedBy ?? null;

  const rows = await queryRows<{ id: string }>(
    env,
    `
      INSERT INTO recurring_finding_dismissals (repository_id, cluster_key, dismissed_by)
      SELECT r.id, $3::text, $4::bigint
      FROM repositories r
      WHERE r.owner = $1
        AND r.repo = $2
      ON CONFLICT (repository_id, cluster_key)
      DO UPDATE SET
        dismissed_by = EXCLUDED.dismissed_by,
        dismissed_at = now()
      RETURNING id
    `,
    [owner, repo, clusterKey, dismissedBy],
  );

  return rows.length > 0;
}

export function makeRecurringFindingsStore(env: DbEnv) {
  return {
    getRecurringFindings: (input: GetRecurringFindingsInput) =>
      getRecurringFindings(env, input),
    dismissRecurringFinding: (input: DismissRecurringFindingInput) =>
      dismissRecurringFinding(env, input),
  };
}
