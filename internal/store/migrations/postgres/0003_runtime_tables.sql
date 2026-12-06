-- BastionSQL Go v1.0 Runtime Coordination Tables (PostgreSQL 16)

CREATE TABLE IF NOT EXISTS rate_limit_windows (
  scope_key TEXT NOT NULL,
  window_start BIGINT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (scope_key, window_start)
);

CREATE TABLE IF NOT EXISTS loop_breaker_hits (
  hit_key TEXT NOT NULL,
  window_start BIGINT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (hit_key, window_start)
);
