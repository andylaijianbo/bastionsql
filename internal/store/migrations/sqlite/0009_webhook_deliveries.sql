-- BastionSQL Go v1.0 Cross-replica webhook delivery leases (SQLite)
--
-- One row per (webhook, domain event). A replica claims a row with a lease
-- before delivering, so concurrent replicas receiving the same event deliver
-- it once.

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  delivery_key TEXT PRIMARY KEY,
  webhook_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'inflight',
  attempts INTEGER NOT NULL DEFAULT 1,
  lease_owner TEXT NOT NULL DEFAULT '',
  lease_until TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_webhook ON webhook_deliveries (webhook_id, event_id);
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_lease ON webhook_deliveries (lease_until);
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_status ON webhook_deliveries (status, updated_at);
