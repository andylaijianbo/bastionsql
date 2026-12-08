-- BastionSQL Go v1.0 Platform Components & Custom RBAC Roles (SQLite)

CREATE TABLE IF NOT EXISTS api_components (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('param_schema', 'mask_profile', 'row_scope', 'guardrail_profile')),
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  spec_json TEXT NOT NULL DEFAULT '{}',
  created_by TEXT NOT NULL DEFAULT 'system',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_api_components_kind_updated
  ON api_components (kind, updated_at DESC);

CREATE TABLE IF NOT EXISTS custom_roles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  permissions_json TEXT NOT NULL DEFAULT '[]',
  created_by TEXT NOT NULL DEFAULT 'system',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
