-- BastionSQL Go v1.0 Gateway IP Allowlist & Outbound Governance Webhooks (SQLite)

ALTER TABLE consumers ADD COLUMN allowed_cidrs_json TEXT NOT NULL DEFAULT '[]';

CREATE TABLE IF NOT EXISTS webhooks (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  events_json TEXT NOT NULL DEFAULT '[]',
  encrypted_secret TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL DEFAULT 'system',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_webhooks_enabled ON webhooks (enabled, id);
