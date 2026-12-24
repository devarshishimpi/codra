CREATE TABLE IF NOT EXISTS recurring_finding_dismissals (
  id            UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  repository_id INTEGER     NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  cluster_key   TEXT        NOT NULL,
  dismissed_by  BIGINT,
  dismissed_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (repository_id, cluster_key)
);
