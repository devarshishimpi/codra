import type { DbEnv } from "./env";
import type { PostedThread, SuppressedFinding } from "@codraoss/core/ports";
import { queryRows } from "./client";

export type { PostedThread, SuppressedFinding } from "@codraoss/core/ports";

// Findings already posted on an EARLIER commit with the anchored line unchanged, or rejected by a human anywhere in this repository.
// `j.commit_sha <> me.commit_sha` is load-bearing: retries and mention-triggered re-reviews reuse the SAME head commit.
export async function getSuppressedFindings(
  env: DbEnv,
  jobId: string,
): Promise<SuppressedFinding[]> {
  return queryRows<SuppressedFinding>(
    env,
    `
      WITH me AS (
        SELECT repository_id, pr_number, commit_sha FROM jobs WHERE id = $1::uuid
      ),
      already_posted AS (
        SELECT DISTINCT rc.fingerprint, rc.anchor_hash, rc.fingerprint_v2
        FROM me
        JOIN jobs            j  ON j.repository_id = me.repository_id AND j.pr_number = me.pr_number
        JOIN file_reviews    fr ON fr.job_id = j.id
        JOIN review_comments rc ON rc.file_review_id = fr.id
        WHERE j.id <> $1::uuid
          AND j.commit_sha <> me.commit_sha
          AND rc.posted
          -- Either identity is enough: v1 alone misses reworded repeats.
          AND (rc.fingerprint IS NOT NULL OR rc.fingerprint_v2 IS NOT NULL)
      ),
      rejected AS (
        -- Only NEGATIVE outcomes: suppressing on 'resolved'/'marked_right' would silence findings that turned out correct, and "no row" is not a negative signal.
        SELECT DISTINCT cf.fingerprint, NULL::text AS anchor_hash, cf.fingerprint_v2
        FROM me
        JOIN comment_feedback cf ON cf.repository_id = me.repository_id
        WHERE cf.outcome IN ('deleted', 'marked_wrong')
          AND (cf.fingerprint IS NOT NULL OR cf.fingerprint_v2 IS NOT NULL)
      )
      SELECT fingerprint, anchor_hash, fingerprint_v2, TRUE  AS anchored FROM already_posted
      UNION ALL
      SELECT fingerprint, anchor_hash, fingerprint_v2, FALSE AS anchored FROM rejected
    `,
    [jobId],
  );
}

// Job scoping is the authorization boundary, not a convenience: a label writes a REPOSITORY-WIDE suppression.
export async function getFindingLabelTarget(
  env: DbEnv,
  jobId: string,
  fingerprint: string,
): Promise<{
  repository_id: number;
  pr_number: number | null;
  anchor_hash: string | null;
  fingerprint_v2: string | null;
} | null> {
  const rows = await queryRows<{
    repository_id: number;
    pr_number: number | null;
    anchor_hash: string | null;
    fingerprint_v2: string | null;
  }>(
    env,
    `
      SELECT j.repository_id, j.pr_number, rc.anchor_hash, rc.fingerprint_v2
      FROM jobs j
      JOIN file_reviews    fr ON fr.job_id = j.id
      JOIN review_comments rc ON rc.file_review_id = fr.id
      WHERE j.id = $1::uuid AND rc.fingerprint = $2::text
      LIMIT 1
    `,
    [jobId, fingerprint],
  );
  return rows[0] ?? null;
}

// Only fingerprints GitHub genuinely accepted: marking a silently dropped one posted would hide it forever.
export async function markCommentsPosted(
  env: DbEnv,
  jobId: string,
  fingerprints: string[],
): Promise<void> {
  if (fingerprints.length === 0) return;
  await queryRows(
    env,
    `
      UPDATE review_comments rc
      SET posted = TRUE, disposition = 'posted'
      FROM file_reviews fr
      WHERE fr.id = rc.file_review_id
        AND fr.job_id = $1::uuid
        AND rc.fingerprint = ANY($2::text[])
    `,
    [jobId, fingerprints],
  );
}

// Persists GitHub GraphQL pullRequestThread IDs for comments already marked posted on this job.
export async function setCommentThreadNodeIds(
  env: DbEnv,
  jobId: string,
  byFingerprint: Map<string, string>,
): Promise<void> {
  if (byFingerprint.size === 0) return;
  const fingerprints = [...byFingerprint.keys()];
  const threadNodeIds = fingerprints.map((fp) => byFingerprint.get(fp)!);
  await queryRows(
    env,
    `
      UPDATE review_comments rc
      SET github_thread_node_id = t.thread_node_id
      FROM file_reviews fr,
           UNNEST($2::text[], $3::text[]) AS t(fingerprint, thread_node_id)
      WHERE fr.id = rc.file_review_id
        AND fr.job_id = $1::uuid
        AND rc.fingerprint = t.fingerprint
        AND rc.posted
        AND rc.github_thread_node_id IS NULL
    `,
    [jobId, fingerprints, threadNodeIds],
  );
}

// Posted inline threads from earlier jobs on the same PR, for downstream thread follow-up/resolution.
export async function getPostedThreadsForPullRequest(
  env: DbEnv,
  jobId: string,
): Promise<PostedThread[]> {
  return queryRows<PostedThread>(
    env,
    `
      WITH me AS (
        SELECT repository_id, pr_number FROM jobs WHERE id = $1::uuid
      )
      SELECT DISTINCT ON (rc.github_thread_node_id)
        rc.github_thread_node_id,
        rc.path,
        rc.line,
        rc.fingerprint,
        rc.fingerprint_v2,
        rc.anchor_hash,
        rc.title
      FROM me
      JOIN jobs            j  ON j.repository_id = me.repository_id AND j.pr_number = me.pr_number
      JOIN file_reviews    fr ON fr.job_id = j.id
      JOIN review_comments rc ON rc.file_review_id = fr.id
      WHERE j.id <> $1::uuid
        AND rc.posted
        AND rc.github_thread_node_id IS NOT NULL
      ORDER BY rc.github_thread_node_id, j.created_at DESC, rc.id ASC
    `,
    [jobId],
  );
}

/** Resolved feedback already recorded in `comment_feedback` for the job's repository and PR. */
export async function getResolvedThreadFeedback(
  env: DbEnv,
  jobId: string,
): Promise<
  Array<{
    fingerprint: string | null;
    fingerprint_v2: string | null;
    anchor_hash: string | null;
  }>
> {
  return queryRows(
    env,
    `
      WITH me AS (
        SELECT repository_id, pr_number FROM jobs WHERE id = $1::uuid
      )
      SELECT DISTINCT
        cf.fingerprint,
        cf.fingerprint_v2,
        cf.anchor_hash
      FROM me
      JOIN comment_feedback cf
        ON cf.repository_id = me.repository_id
      WHERE cf.outcome = 'resolved'
        AND (cf.pr_number IS NULL OR cf.pr_number = me.pr_number)
        AND (cf.fingerprint IS NOT NULL OR cf.fingerprint_v2 IS NOT NULL)
    `,
    [jobId],
  );
}

/** Records auto-resolved thread outcomes in `comment_feedback` without duplicating existing resolved rows. */
export async function recordResolvedThreadFeedback(
  env: DbEnv,
  jobId: string,
  entries: Array<{
    fingerprint: string;
    fingerprintV2?: string | null;
    anchorHash: string | null;
  }>,
): Promise<void> {
  if (entries.length === 0) return;

  const deduped = new Map<
    string,
    { fingerprint: string; fingerprintV2: string | null; anchorHash: string | null }
  >();
  for (const entry of entries) {
    const key = `${entry.fingerprint}\u0000${entry.anchorHash ?? ""}`;
    if (!deduped.has(key)) {
      deduped.set(key, {
        fingerprint: entry.fingerprint,
        fingerprintV2: entry.fingerprintV2 ?? null,
        anchorHash: entry.anchorHash ?? null,
      });
    }
  }
  const uniqueEntries = [...deduped.values()];

  await queryRows(
    env,
    `
      WITH me AS (
        SELECT repository_id, pr_number FROM jobs WHERE id = $1::uuid
      )
      INSERT INTO comment_feedback (
        repository_id,
        pr_number,
        fingerprint,
        anchor_hash,
        github_comment_id,
        outcome,
        source,
        job_id,
        fingerprint_v2
      )
      SELECT
        me.repository_id,
        me.pr_number,
        t.fingerprint,
        t.anchor_hash,
        NULL,
        'resolved',
        'auto_resolve',
        $1::uuid,
        t.fingerprint_v2
      FROM me
      CROSS JOIN UNNEST($2::text[], $3::text[], $4::text[]) AS t(fingerprint, anchor_hash, fingerprint_v2)
      WHERE NOT EXISTS (
        SELECT 1
        FROM comment_feedback cf
        WHERE cf.repository_id = me.repository_id
          AND cf.pr_number IS NOT DISTINCT FROM me.pr_number
          AND cf.outcome = 'resolved'
          AND cf.fingerprint = t.fingerprint
          AND cf.anchor_hash IS NOT DISTINCT FROM t.anchor_hash
      )
    `,
    [
      jobId,
      uniqueEntries.map((e) => e.fingerprint),
      uniqueEntries.map((e) => e.anchorHash),
      uniqueEntries.map((e) => e.fingerprintV2),
    ],
  );
}

// `posted = false` alone conflates the severity/confidence gates, suppression, dedupe, the verifier, and the max_comments cap, so attribution must be recorded where the decision is made.
export async function markCommentDispositions(
  env: DbEnv,
  jobId: string,
  byFingerprint: Map<
    string,
    { disposition: string | null; reason: string | null }
  >,
): Promise<void> {
  if (byFingerprint.size === 0) return;
  const fingerprints = [...byFingerprint.keys()];
  const dispositions = fingerprints.map(
    (fp) => byFingerprint.get(fp)!.disposition,
  );
  const reasons = fingerprints.map((fp) => byFingerprint.get(fp)!.reason);

  // A posted finding's disposition is never rewritten: fingerprint collisions on same-titled findings once overwrote a real P0's 'posted' with 'suppression'. `posted` is GitHub's fact; disposition is our inference, so the fact wins.
  await queryRows(
    env,
    `
      UPDATE review_comments rc
      SET disposition   = CASE WHEN rc.posted THEN rc.disposition
                               ELSE COALESCE(d.disposition, rc.disposition) END,
          verify_reason = COALESCE(d.reason, rc.verify_reason)
      FROM file_reviews fr,
           UNNEST($2::text[], $3::text[], $4::text[]) AS d(fingerprint, disposition, reason)
      WHERE fr.id = rc.file_review_id
        AND fr.job_id = $1::uuid
        AND rc.fingerprint = d.fingerprint
    `,
    [jobId, fingerprints, dispositions, reasons],
  );
}
