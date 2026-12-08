-- BastionSQL Go v1.0 Gateway IP Allowlist & Outbound Governance Webhooks (PostgreSQL)

ALTER TABLE consumers ADD COLUMN IF NOT EXISTS allowed_cidrs_json JSONB NOT NULL DEFAULT '[]'::jsonb;

CREATE TABLE IF NOT EXISTS webhooks (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  events_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  encrypted_secret TEXT NOT NULL DEFAULT '',
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_by TEXT NOT NULL DEFAULT 'system',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_webhooks_enabled ON webhooks (enabled, id);
