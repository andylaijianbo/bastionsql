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
	if st1.LatestVersion != "0019_scim_directory" {
		t.Fatalf("expected latest version 0019_scim_directory, got %q", st1.LatestVersion)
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
	foundCols := map[string]bool{}
	for rows.Next() {
		var cid int
		var name, ctype string
		var notnull, pk int
		var dflt any
		if err := rows.Scan(&cid, &name, &ctype, &notnull, &dflt, &pk); err != nil {
			t.Fatalf("scan pragma row: %v", err)
		}
		foundCols[name] = true
	}
	for _, col := range []string{"tokens_revoked_before", "external_id", "managed_by"} {
		if !foundCols[col] {
			t.Fatalf("expected accounts.%s column to exist", col)
		}
	}
	if err := db.QueryRowContext(ctx, `SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND tbl_name='accounts' AND name='idx_accounts_external_id'`).Scan(&count); err != nil || count != 1 {
		t.Fatalf("expected idx_accounts_external_id index, count=%d, err=%v", count, err)
	}
	for _, tbl := range []string{"scim_groups", "scim_group_members"} {
		if err := db.QueryRowContext(ctx, `SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=?`, tbl).Scan(&count); err != nil || count != 1 {
			t.Fatalf("expected %s table to exist, count=%d, err=%v", tbl, count, err)
		}
	}
	if err := db.QueryRowContext(ctx, `SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND tbl_name='scim_group_members' AND name='idx_scim_group_members_account'`).Scan(&count); err != nil || count != 1 {
		t.Fatalf("expected idx_scim_group_members_account index, count=%d, err=%v", count, err)
	}
}
