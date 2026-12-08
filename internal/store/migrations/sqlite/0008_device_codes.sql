-- BastionSQL Go v1.0 Durable device authorization codes (SQLite)

CREATE TABLE IF NOT EXISTS device_codes (
  device_code TEXT PRIMARY KEY,
  user_code TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending',
  expires_at TEXT NOT NULL,
  account_id TEXT NOT NULL DEFAULT '',
  token_enc TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_device_codes_expiry ON device_codes (expires_at);
CREATE INDEX IF NOT EXISTS idx_device_codes_status ON device_codes (status, expires_at);
