-- BastionSQL Go v1.0 per-consumer usage accounting (PostgreSQL)

ALTER TABLE invocations ADD COLUMN IF NOT EXISTS response_bytes BIGINT NOT NULL DEFAULT 0;
ALTER TABLE invocations ADD COLUMN IF NOT EXISTS agent_session_id TEXT NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS idx_invocations_consumer_created ON invocations (consumer_id, created_at);
