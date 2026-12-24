-- Store previous completed commit SHA on synchronize jobs for incremental diffing.
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS previous_commit_sha BYTEA;

CREATE INDEX IF NOT EXISTS jobs_repo_pr_created_idx
  ON jobs (repository_id, pr_number, created_at DESC, id DESC);
