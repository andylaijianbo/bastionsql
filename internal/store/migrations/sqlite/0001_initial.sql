-- BastionSQL Go v1.0 Initial SQLite Metadata Schema (M0 Foundation)

CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS store_meta (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  summary TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  prev_hash TEXT NOT NULL,
  event_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS write_idempotency (
  datasource_id TEXT NOT NULL,
  api_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_fingerprint TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('IN_FLIGHT', 'COMPLETED', 'UNCERTAIN', 'ABORTED')),
  lease_owner TEXT NOT NULL,
  lease_expires_at TEXT NOT NULL,
  response_status INTEGER,
  response_json TEXT,
  error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (datasource_id, api_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_write_idempotency_state_lease
  ON write_idempotency (state, lease_expires_at);
