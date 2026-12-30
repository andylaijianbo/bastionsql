-- Store wall-clock expiry timestamps for counter buckets so expired windows can be pruned.

ALTER TABLE rate_limit_windows ADD COLUMN expires_at TIMESTAMPTZ;
ALTER TABLE loop_breaker_hits ADD COLUMN expires_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_rate_limit_windows_expires ON rate_limit_windows (expires_at);
CREATE INDEX IF NOT EXISTS idx_loop_breaker_hits_expires ON loop_breaker_hits (expires_at);
