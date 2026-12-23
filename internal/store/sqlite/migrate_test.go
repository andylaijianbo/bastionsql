package sqlite_test

import (
	"context"
	"testing"

	"github.com/bastionsql/bastionsql/internal/store/migrations"
	"github.com/bastionsql/bastionsql/internal/store/sqlite"
)

func TestMigrateIsIdempotent(t *testing.T) {
	ctx := context.Background()
	db, err := sqlite.OpenMemory(ctx, "test_migrate_idempotent")
	if err != nil {
		t.Fatalf("open memory sqlite: %v", err)
	}
	defer func() { _ = db.Close() }()

	st1, err := sqlite.Migrate(ctx, db, migrations.FS)
	if err != nil {
		t.Fatalf("first migrate failed: %v", err)
	}
	if st1.MigrationsApplied < 14 {
		t.Fatalf("expected >= 14 applied migrations, got %d", st1.MigrationsApplied)
	}
	if st1.LatestVersion != "0018_durable_oauth_oidc_state" {
		t.Fatalf("expected latest version 0018_durable_oauth_oidc_state, got %q", st1.LatestVersion)
	}

	st2, err := sqlite.Migrate(ctx, db, migrations.FS)
	if err != nil {
		t.Fatalf("second migrate failed: %v", err)
	}
	if st2.MigrationsApplied != st1.MigrationsApplied {
		t.Fatalf("expected idempotent count %d, got %d", st1.MigrationsApplied, st2.MigrationsApplied)
	}

	var count int
	if err := db.QueryRowContext(ctx, `SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='write_idempotency'`).Scan(&count); err != nil {
		t.Fatalf("check write_idempotency table: %v", err)
	}
	if count != 1 {
		t.Fatalf("expected write_idempotency table to exist")
	}
	if err := db.QueryRowContext(ctx, `SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND tbl_name='invocations' AND name='idx_invocations_trace_created'`).Scan(&count); err != nil || count != 1 {
		t.Fatalf("expected invocation trace index, count=%d, err=%v", count, err)
	}
	for _, tbl := range []string{"alert_dedup", "webhook_outbox"} {
		if err := db.QueryRowContext(ctx, `SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=?`, tbl).Scan(&count); err != nil || count != 1 {
			t.Fatalf("expected %s table to exist, count=%d, err=%v", tbl, count, err)
		}
	}
	if err := db.QueryRowContext(ctx, `SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND tbl_name='webhook_outbox' AND name='idx_webhook_outbox_due'`).Scan(&count); err != nil || count != 1 {
		t.Fatalf("expected idx_webhook_outbox_due index, count=%d, err=%v", count, err)
	}
	for _, tbl := range []string{"oauth_clients", "oauth_codes", "oauth_consents", "oidc_states"} {
		if err := db.QueryRowContext(ctx, `SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=?`, tbl).Scan(&count); err != nil || count != 1 {
			t.Fatalf("expected %s table to exist, count=%d, err=%v", tbl, count, err)
		}
		idx := "idx_" + tbl + "_expires"
		if err := db.QueryRowContext(ctx, `SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND tbl_name=? AND name=?`, tbl, idx).Scan(&count); err != nil || count != 1 {
			t.Fatalf("expected %s index on %s, count=%d, err=%v", idx, tbl, count, err)
		}
	}
	rows, err := db.QueryContext(ctx, `PRAGMA table_info(accounts)`)
	if err != nil {
		t.Fatalf("pragma table_info(accounts): %v", err)
	}
	defer func() { _ = rows.Close() }()
	foundCol := false
	for rows.Next() {
		var cid int
		var name, ctype string
		var notnull, pk int
		var dflt any
		if err := rows.Scan(&cid, &name, &ctype, &notnull, &dflt, &pk); err != nil {
			t.Fatalf("scan pragma row: %v", err)
		}
		if name == "tokens_revoked_before" {
			foundCol = true
		}
	}
	if !foundCol {
		t.Fatalf("expected accounts.tokens_revoked_before column to exist")
	}
}
