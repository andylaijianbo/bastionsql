-- BastionSQL Go v2.0 OAuth refresh tokens with rotation lineage and RFC 7009 access-token denylists (PostgreSQL)

CREATE TABLE IF NOT EXISTS oauth_refresh_tokens (
  token_hash TEXT PRIMARY KEY,
  family_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  consumer_id TEXT NOT NULL,
  account_id TEXT NOT NULL DEFAULT '',
  resource TEXT NOT NULL DEFAULT '',
  scopes_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_oauth_refresh_tokens_expires ON oauth_refresh_tokens (expires_at);
CREATE INDEX IF NOT EXISTS idx_oauth_refresh_tokens_family ON oauth_refresh_tokens (family_id);

CREATE TABLE IF NOT EXISTS revoked_oauth_access_tokens (
  token_id TEXT PRIMARY KEY,
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_revoked_oauth_access_tokens_expires ON revoked_oauth_access_tokens (expires_at);
