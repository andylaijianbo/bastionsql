CREATE TABLE release_batches (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, creator TEXT NOT NULL, request_hash TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL
);
CREATE TABLE release_batch_items (
  batch_id TEXT NOT NULL REFERENCES release_batches(id), candidate_id TEXT NOT NULL UNIQUE REFERENCES candidates(id),
  PRIMARY KEY(batch_id, candidate_id)
);
CREATE TABLE grant_reviews (
  id TEXT PRIMARY KEY, binding_id TEXT NOT NULL, fingerprint TEXT NOT NULL, actor TEXT NOT NULL,
  decision TEXT NOT NULL, note TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX idx_grant_reviews_binding ON grant_reviews(binding_id,created_at);
CREATE TABLE grant_notices (
  id TEXT PRIMARY KEY, binding_id TEXT NOT NULL, consumer_id TEXT NOT NULL, api_id TEXT NOT NULL, environment TEXT NOT NULL,
  message TEXT NOT NULL, actor TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX idx_grant_notices_app ON grant_notices(consumer_id,environment,created_at);
CREATE INDEX idx_invocations_window ON invocations(environment,created_at);
CREATE INDEX idx_invocations_binding_activity ON invocations(binding_id,created_at);
