-- BastionSQL Go v1.0 binding-level multi-window and row/byte quotas (SQLite)

ALTER TABLE access_bindings ADD COLUMN daily_request_quota INTEGER NOT NULL DEFAULT 0;
ALTER TABLE access_bindings ADD COLUMN monthly_request_quota INTEGER NOT NULL DEFAULT 0;
ALTER TABLE access_bindings ADD COLUMN max_rows_per_request INTEGER NOT NULL DEFAULT 0;
ALTER TABLE access_bindings ADD COLUMN daily_row_budget INTEGER NOT NULL DEFAULT 0;
ALTER TABLE access_bindings ADD COLUMN monthly_row_budget INTEGER NOT NULL DEFAULT 0;
ALTER TABLE access_bindings ADD COLUMN daily_byte_budget INTEGER NOT NULL DEFAULT 0;
