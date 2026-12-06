package sqlite

import (
	"context"
	"database/sql"
	"fmt"
	"io/fs"
	"path"
	"sort"
	"strings"
	"time"

	_ "modernc.org/sqlite"
)

// MigrationStatus reports the outcome of running embedded SQLite migrations.
type MigrationStatus struct {
	Dialect           string `json:"dialect"`
	MigrationsApplied int    `json:"migrationsApplied"`
	LatestVersion     string `json:"latestVersion"`
}

// OpenMemory opens an in-memory SQLite database suitable for demos and isolated tests.
func OpenMemory(ctx context.Context, name string) (*sql.DB, error) {
	dsn := fmt.Sprintf("file:%s?mode=memory&cache=shared", name)
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("open sqlite memory db: %w", err)
	}
	db.SetMaxOpenConns(1)
	if err := db.PingContext(ctx); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("ping sqlite memory db: %w", err)
	}
	return db, nil
}

// Migrate applies all unapplied sqlite/*.sql scripts from migrationsFS in lexical order.
func Migrate(ctx context.Context, db *sql.DB, migrationsFS fs.FS) (MigrationStatus, error) {
	status := MigrationStatus{Dialect: "sqlite"}
	if db == nil {
		return status, fmt.Errorf("sqlite db is required")
	}
	if migrationsFS == nil {
		return status, fmt.Errorf("migrations filesystem is required")
	}

	if _, err := db.ExecContext(ctx, `PRAGMA foreign_keys = ON;`); err != nil {
		return status, fmt.Errorf("enable sqlite foreign_keys: %w", err)
	}

	if _, err := db.ExecContext(ctx, `
		CREATE TABLE IF NOT EXISTS schema_migrations (
			version TEXT PRIMARY KEY,
			applied_at TEXT NOT NULL
		);
	`); err != nil {
		return status, fmt.Errorf("ensure schema_migrations table: %w", err)
	}

	entries, err := fs.ReadDir(migrationsFS, "sqlite")
	if err != nil {
		return status, fmt.Errorf("read embedded sqlite migrations: %w", err)
	}

	var files []string
	for _, e := range entries {
		if !e.IsDir() && strings.HasSuffix(e.Name(), ".sql") {
			files = append(files, e.Name())
		}
	}
	sort.Strings(files)

	applied := make(map[string]bool)
	rows, err := db.QueryContext(ctx, `SELECT version FROM schema_migrations`)
	if err != nil {
		return status, fmt.Errorf("query applied migrations: %w", err)
	}
	for rows.Next() {
		var ver string
		if err := rows.Scan(&ver); err != nil {
			_ = rows.Close()
			return status, fmt.Errorf("scan migration version: %w", err)
		}
		applied[ver] = true
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return status, fmt.Errorf("iterate applied migrations: %w", err)
	}
	_ = rows.Close()

	for _, fileName := range files {
		version := strings.TrimSuffix(fileName, ".sql")
		status.LatestVersion = version
		if applied[version] {
			status.MigrationsApplied++
			continue
		}

		sqlBytes, err := fs.ReadFile(migrationsFS, path.Join("sqlite", fileName))
		if err != nil {
			return status, fmt.Errorf("read migration %q: %w", fileName, err)
		}

		tx, err := db.BeginTx(ctx, nil)
		if err != nil {
			return status, fmt.Errorf("begin migration tx %q: %w", version, err)
		}
		if _, err := tx.ExecContext(ctx, string(sqlBytes)); err != nil {
			_ = tx.Rollback()
			return status, fmt.Errorf("execute migration %q: %w", version, err)
		}
		if _, err := tx.ExecContext(
			ctx,
			`INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)`,
			version,
			time.Now().UTC().Format(time.RFC3339),
		); err != nil {
			_ = tx.Rollback()
			return status, fmt.Errorf("record migration %q: %w", version, err)
		}
		if err := tx.Commit(); err != nil {
			return status, fmt.Errorf("commit migration %q: %w", version, err)
		}
		status.MigrationsApplied++
	}

	return status, nil
}
