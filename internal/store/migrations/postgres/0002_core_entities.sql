-- BastionSQL Go v1.0 Core Metadata Entities (PostgreSQL 16)

CREATE TABLE IF NOT EXISTS datasources (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  dialect TEXT NOT NULL,
  environment TEXT NOT NULL CHECK (environment IN ('dev', 'test', 'prod')),
  encrypted_connection TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'unknown',
  owner_team TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS apis (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  owner_team TEXT,
  owner_id TEXT,
  active_release_no INTEGER NOT NULL DEFAULT 0,
  acceptance_cases_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS releases (
  api_id TEXT NOT NULL,
  release_no INTEGER NOT NULL,
  environment TEXT NOT NULL CHECK (environment IN ('dev', 'test', 'prod')),
  candidate_id TEXT,
  definition_json JSONB NOT NULL,
  definition_hash TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (api_id, release_no, environment)
);

CREATE TABLE IF NOT EXISTS candidates (
  id TEXT PRIMARY KEY,
  api_id TEXT NOT NULL,
  environment TEXT NOT NULL CHECK (environment IN ('dev', 'test', 'prod')),
  base_release_no INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL,
  proposed_by TEXT NOT NULL,
  proposed_via TEXT NOT NULL DEFAULT 'http',
  definition_json JSONB NOT NULL,
  definition_hash TEXT NOT NULL,
  policy_hash TEXT NOT NULL DEFAULT '',
  risk_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  candidate_id TEXT NOT NULL,
  api_id TEXT NOT NULL,
  environment TEXT NOT NULL CHECK (environment IN ('dev', 'test', 'prod')),
  definition_hash TEXT NOT NULL,
  policy_hash TEXT NOT NULL,
  base_release_no INTEGER NOT NULL DEFAULT 0,
  reviewer_id TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('Approved', 'ChangesRequested')),
  comment TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS edit_locks (
  api_id TEXT PRIMARY KEY,
  holder_id TEXT NOT NULL,
  holder_name TEXT NOT NULL DEFAULT '',
  expires_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'human',
  roles_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  team TEXT,
  department TEXT,
  region TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  password_hash TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS author_tokens (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  name TEXT NOT NULL,
  prefix TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  revoked_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  csrf_token TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS consumers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'agent',
  team TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS consumer_credentials (
  id TEXT PRIMARY KEY,
  consumer_id TEXT NOT NULL,
  name TEXT NOT NULL,
  prefix TEXT NOT NULL,
  secret_hash TEXT NOT NULL UNIQUE,
  revoked_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS access_bindings (
  id TEXT PRIMARY KEY,
  consumer_id TEXT NOT NULL,
  api_id TEXT NOT NULL,
  environment TEXT NOT NULL CHECK (environment IN ('dev', 'test', 'prod')),
  allowed_fields_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  rate_limit_per_min INTEGER NOT NULL DEFAULT 120,
  approved_by TEXT NOT NULL,
  revoked_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (consumer_id, api_id, environment)
);

CREATE TABLE IF NOT EXISTS write_tickets (
  id TEXT PRIMARY KEY,
  api_id TEXT NOT NULL,
  environment TEXT NOT NULL CHECK (environment IN ('dev', 'test', 'prod')),
  max_estimated_rows INTEGER NOT NULL,
  requested_by TEXT NOT NULL,
  approved_by TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  expires_at TIMESTAMPTZ,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS invocations (
  id TEXT PRIMARY KEY,
  consumer_id TEXT,
  binding_id TEXT,
  api_id TEXT NOT NULL,
  release_no INTEGER NOT NULL DEFAULT 0,
  environment TEXT NOT NULL CHECK (environment IN ('dev', 'test', 'prod')),
  channel TEXT NOT NULL,
  outcome TEXT NOT NULL,
  error_code TEXT,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  row_count INTEGER NOT NULL DEFAULT 0,
  returned_fields_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  param_hash TEXT NOT NULL DEFAULT '',
  trace_id TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
