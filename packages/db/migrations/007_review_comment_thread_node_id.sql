-- Note: packages/db/scripts/migrate.mjs runs migrations inside an explicit BEGIN...COMMIT
-- transaction, where PostgreSQL forbids CREATE INDEX CONCURRENTLY; CREATE INDEX IF NOT EXISTS
-- acquires a brief SHARE lock on review_comments during migration.
ALTER TABLE review_comments
  ADD COLUMN IF NOT EXISTS github_thread_node_id TEXT;

CREATE INDEX IF NOT EXISTS review_comments_thread_node_id_idx
  ON review_comments (file_review_id)
  WHERE posted AND github_thread_node_id IS NOT NULL;
