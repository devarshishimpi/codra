-- Per-PR review iteration number, counted from prior terminal review attempts
-- on the same (repository_id, pr_number). Aborted runs (superseded / cancelled)
-- do not consume a round; insertJob sets this atomically as prior_rounds + 1.
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS review_round INTEGER NOT NULL DEFAULT 1;
