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
	if st1.MigrationsApplied < 7 {
		t.Fatalf("expected >= 7 applied migrations, got %d", st1.MigrationsApplied)
	}
	if st1.LatestVersion != "0007_gateway_security_webhooks" {
		t.Fatalf("expected latest version 0007_gateway_security_webhooks, got %q", st1.LatestVersion)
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
}
