-- Performance indexes and redundant index cleanup (PostgreSQL).

CREATE INDEX IF NOT EXISTS idx_sessions_account
  ON sessions (account_id);

CREATE INDEX IF NOT EXISTS idx_author_tokens_account_created
  ON author_tokens (account_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_write_tickets_created
  ON write_tickets (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_write_tickets_api_env
  ON write_tickets (api_id, environment, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_updated
  ON webhook_deliveries (updated_at);

CREATE INDEX IF NOT EXISTS idx_webhook_outbox_due_created
  ON webhook_outbox (status, next_attempt_at, created_at);

DROP INDEX IF EXISTS idx_webhook_outbox_due;

-- Left-prefix of idx_audit_governance_resource (resource_type, resource_id, action).
DROP INDEX IF EXISTS idx_audit_resource;

CREATE INDEX IF NOT EXISTS idx_rate_limit_windows_start
  ON rate_limit_windows (window_start);

CREATE INDEX IF NOT EXISTS idx_loop_breaker_hits_start
  ON loop_breaker_hits (window_start);
