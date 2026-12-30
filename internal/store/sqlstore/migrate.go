package sqlstore

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io/fs"
	"path"
	"sort"
	"strings"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqldialect"
)

func Migrate(ctx context.Context, db *sql.DB, migrationsFS fs.FS, dir string, d sqldialect.Dialect) (store.MigrationStatus, error) {
	status := store.MigrationStatus{Dialect: d.Name()}
	if db == nil || migrationsFS == nil {
		return status, errors.New("db and migrations filesystem are required")
	}
	entries, err := fs.ReadDir(migrationsFS, dir)
	if err != nil {
		return status, fmt.Errorf("read embedded %s migrations: %w", dir, err)
	}
	var files []string
	for _, e := range entries {
		if !e.IsDir() && strings.HasSuffix(e.Name(), ".sql") {
			files = append(files, e.Name())
		}
	}
	sort.Strings(files)
	tx, err := d.BeginWriteTx(ctx, db)
	if err != nil {
		return status, err
	}
	defer func() { _ = tx.Rollback() }()
	if err := d.MigrationLock(ctx, tx); err != nil {
		return status, err
	}
	ddl := `CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, applied_at TEXT NOT NULL)`
	if d.IsPG() {
		ddl = `CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`
	}
	if _, err := tx.ExecContext(ctx, ddl); err != nil {
		return status, err
	}
	applied := make(map[string]bool)
	rows, err := tx.QueryContext(ctx, `SELECT version FROM schema_migrations`)
	if err != nil {
		return status, err
	}
	for rows.Next() {
		var ver string
		if err := rows.Scan(&ver); err != nil {
			_ = rows.Close()
			return status, err
		}
		applied[ver] = true
	}
	_ = rows.Close()
	insQ := d.Rebind(`INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)`)
	for _, f := range files {
		ver := strings.TrimSuffix(f, ".sql")
		status.LatestVersion = ver
		if applied[ver] {
			status.MigrationsApplied++
			continue
		}
		sqlBytes, err := fs.ReadFile(migrationsFS, path.Join(dir, f))
		if err != nil {
			return status, err
		}
		if _, err := tx.ExecContext(ctx, string(sqlBytes)); err != nil {
			return status, fmt.Errorf("execute %s migration %q: %w", d.Name(), ver, err)
		}
		if d.IsPG() {
			_, err = tx.ExecContext(ctx, `INSERT INTO schema_migrations (version) VALUES ($1)`, ver)
		} else {
			_, err = tx.ExecContext(ctx, insQ, ver, time.Now().UTC().Format(store.StorageTimeFmt))
		}
		if err != nil {
			return status, err
		}
		status.MigrationsApplied++
	}
	return status, tx.Commit()
}

// ReadMigrationStatus inspects schema_migrations without applying DDL, for
// role=data replicas that must verify a control replica already migrated.
func ReadMigrationStatus(ctx context.Context, db *sql.DB, migrationsFS fs.FS, dir string, d sqldialect.Dialect) (store.MigrationStatus, error) {
	status := store.MigrationStatus{Dialect: d.Name()}
	if migrationsFS == nil {
		return status, errors.New("migrations filesystem is required")
	}
	entries, err := fs.ReadDir(migrationsFS, dir)
	if err != nil {
		return status, err
	}
	var files []string
	for _, e := range entries {
		if !e.IsDir() && strings.HasSuffix(e.Name(), ".sql") {
			files = append(files, e.Name())
		}
	}
	sort.Strings(files)
	applied := map[string]bool{}
	rows, err := db.QueryContext(ctx, `SELECT version FROM schema_migrations`)
	if err != nil {
		return status, err
	}
	for rows.Next() {
		var ver string
		if err := rows.Scan(&ver); err != nil {
			_ = rows.Close()
			return status, err
		}
		applied[ver] = true
	}
	_ = rows.Close()
	if err := rows.Err(); err != nil {
		return status, err
	}
	for _, f := range files {
		ver := strings.TrimSuffix(f, ".sql")
		status.LatestVersion = ver
		if applied[ver] {
			status.MigrationsApplied++
		}
	}
	return status, nil
}
