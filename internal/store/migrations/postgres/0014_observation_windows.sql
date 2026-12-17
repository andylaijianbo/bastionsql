CREATE TABLE invocation_gaps (
  environment TEXT NOT NULL, bucket TEXT NOT NULL, first_at TIMESTAMPTZ NOT NULL, last_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (environment, bucket)
);
CREATE INDEX idx_audit_governance_resource ON audit_events(resource_type, resource_id, action);
