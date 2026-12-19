-- Post-merge job outcome tracking (e.g. PR reverts detected after review completion).
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS outcome TEXT;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS reverted_by_pr_number INTEGER;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS reverted_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS jobs_repo_commit_idx ON jobs (repository_id, commit_sha);
CREATE INDEX IF NOT EXISTS jobs_repo_pr_title_done_idx ON jobs (repository_id, pr_title, created_at DESC) WHERE status = 'done' AND pr_title IS NOT NULL;
CREATE INDEX IF NOT EXISTS jobs_outcome_idx ON jobs (outcome) WHERE outcome IS NOT NULL;
