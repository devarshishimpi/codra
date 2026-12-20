ALTER TABLE review_comments
  ADD COLUMN IF NOT EXISTS github_thread_node_id TEXT;

CREATE INDEX IF NOT EXISTS review_comments_thread_node_id_idx
  ON review_comments (file_review_id)
  WHERE posted AND github_thread_node_id IS NOT NULL;
