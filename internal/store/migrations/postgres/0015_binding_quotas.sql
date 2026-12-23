-- BastionSQL Go v1.0 binding-level multi-window and row/byte quotas (PostgreSQL)

ALTER TABLE access_bindings ADD COLUMN IF NOT EXISTS daily_request_quota INTEGER NOT NULL DEFAULT 0;
ALTER TABLE access_bindings ADD COLUMN IF NOT EXISTS monthly_request_quota INTEGER NOT NULL DEFAULT 0;
ALTER TABLE access_bindings ADD COLUMN IF NOT EXISTS max_rows_per_request INTEGER NOT NULL DEFAULT 0;
ALTER TABLE access_bindings ADD COLUMN IF NOT EXISTS daily_row_budget BIGINT NOT NULL DEFAULT 0;
ALTER TABLE access_bindings ADD COLUMN IF NOT EXISTS monthly_row_budget BIGINT NOT NULL DEFAULT 0;
ALTER TABLE access_bindings ADD COLUMN IF NOT EXISTS daily_byte_budget BIGINT NOT NULL DEFAULT 0;
