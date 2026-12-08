-- Secondary indexes for hot-path lookups and chronological queries (PostgreSQL 16).

CREATE INDEX IF NOT EXISTS idx_releases_api_env_no
  ON releases (api_id, environment, release_no DESC);

CREATE INDEX IF NOT EXISTS idx_invocations_api_created
  ON invocations (api_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_invocations_created
  ON invocations (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_candidates_api_created
  ON candidates (api_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_approvals_cand_created
  ON approvals (candidate_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_consumer_creds_consumer
  ON consumer_credentials (consumer_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_bindings_api_env
  ON access_bindings (api_id, environment);

CREATE INDEX IF NOT EXISTS idx_sessions_expires
  ON sessions (expires_at);

CREATE INDEX IF NOT EXISTS idx_audit_resource
  ON audit_events (resource_type, resource_id);
