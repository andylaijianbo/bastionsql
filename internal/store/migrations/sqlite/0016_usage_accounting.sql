-- BastionSQL Go v1.0 per-consumer usage accounting (SQLite)

ALTER TABLE invocations ADD COLUMN response_bytes BIGINT NOT NULL DEFAULT 0;
ALTER TABLE invocations ADD COLUMN agent_session_id TEXT NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS idx_invocations_consumer_created ON invocations (consumer_id, created_at);
