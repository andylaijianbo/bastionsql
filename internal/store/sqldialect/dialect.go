// Package sqldialect holds the SQL dialect contract shared by every
// database/sql-backed store and by infrastructure that formats SQL directly
// (for example the write-idempotency ledger). It has no dependency on a
// concrete store, so callers never import an implementation just for a
// dialect token.
package sqldialect

import (
	"context"
	"database/sql"
	"strconv"
	"strings"
)

// Dialect describes the SQL syntax and transaction behaviour a store needs.
type Dialect interface {
	Name() string
	IsPG() bool
	Rebind(query string) string
	BeginWriteTx(ctx context.Context, db *sql.DB) (*sql.Tx, error)
	MigrationLock(ctx context.Context, tx *sql.Tx) error
	AuditLock(ctx context.Context, tx *sql.Tx) error
}

type SQLiteDialect struct{}

func (SQLiteDialect) Name() string           { return "sqlite" }
func (SQLiteDialect) IsPG() bool             { return false }
func (SQLiteDialect) Rebind(q string) string { return q }
func (SQLiteDialect) BeginWriteTx(ctx context.Context, db *sql.DB) (*sql.Tx, error) {
	return db.BeginTx(ctx, nil)
}
func (SQLiteDialect) MigrationLock(context.Context, *sql.Tx) error { return nil }
func (SQLiteDialect) AuditLock(context.Context, *sql.Tx) error     { return nil }

type PGDialect struct{ Schema string }

func (PGDialect) Name() string { return "postgresql" }
func (PGDialect) IsPG() bool   { return true }
func (PGDialect) Rebind(query string) string {
	var b strings.Builder
	b.Grow(len(query) + 8)
	n := 0
	for i := 0; i < len(query); i++ {
		if query[i] == '?' {
			n++
			b.WriteByte('$')
			b.WriteString(strconv.Itoa(n))
		} else {
			b.WriteByte(query[i])
		}
	}
	return b.String()
}
func (PGDialect) BeginWriteTx(ctx context.Context, db *sql.DB) (*sql.Tx, error) {
	return db.BeginTx(ctx, nil)
}
func (d PGDialect) advKey(base int64) int64 {
	h := base
	for i := 0; i < len(d.Schema); i++ {
		h = h*31 + int64(d.Schema[i])
	}
	return h
}
func (d PGDialect) MigrationLock(ctx context.Context, tx *sql.Tx) error {
	_, err := tx.ExecContext(ctx, `SELECT pg_advisory_xact_lock($1)`, d.advKey(84021901))
	return err
}
func (d PGDialect) AuditLock(ctx context.Context, tx *sql.Tx) error {
	_, err := tx.ExecContext(ctx, `SELECT pg_advisory_xact_lock($1)`, d.advKey(84021902))
	return err
}
