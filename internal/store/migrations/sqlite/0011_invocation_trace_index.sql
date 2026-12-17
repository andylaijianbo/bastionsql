CREATE INDEX IF NOT EXISTS idx_invocations_trace_created
  ON invocations (trace_id, created_at DESC);
