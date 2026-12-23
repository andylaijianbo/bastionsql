-- BastionSQL Go v1.0 SCIM 2.0 directory sync tables and account ownership columns (PostgreSQL)

ALTER TABLE accounts ADD COLUMN IF NOT EXISTS external_id TEXT NOT NULL DEFAULT '';
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS managed_by TEXT NOT NULL DEFAULT 'local';

CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_external_id ON accounts (external_id) WHERE external_id <> '';

CREATE TABLE IF NOT EXISTS scim_groups (
  id TEXT PRIMARY KEY,
  external_id TEXT NOT NULL DEFAULT '',
  display_name TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS scim_group_members (
  group_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  PRIMARY KEY (group_id, account_id)
);

CREATE INDEX IF NOT EXISTS idx_scim_group_members_account ON scim_group_members (account_id);
