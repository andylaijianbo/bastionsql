CREATE TABLE IF NOT EXISTS access_requests (
    id TEXT PRIMARY KEY,
    consumer_id TEXT NOT NULL,
    api_id TEXT NOT NULL,
    environment TEXT NOT NULL DEFAULT 'prod',
    requested_fields_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    rate_limit_per_min INTEGER NOT NULL DEFAULT 120,
    reason TEXT NOT NULL DEFAULT '',
    state TEXT NOT NULL DEFAULT 'PENDING',
    requested_by TEXT NOT NULL,
    reviewed_by TEXT,
    review_comment TEXT,
    binding_id TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    reviewed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_access_requests_state_created ON access_requests(state, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_access_requests_api_env ON access_requests(api_id, environment);
