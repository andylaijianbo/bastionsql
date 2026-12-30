package datasource

import (
	"context"
	"database/sql"
	"path/filepath"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

func TestSQLiteEntryReopensWhenDatasourceDSNChanges(t *testing.T) {
	dir := t.TempDir()
	mk := func(name, val string) string {
		path := filepath.Join(dir, name)
		db, err := sql.Open("sqlite", path)
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		if _, err := db.Exec(`CREATE TABLE kv (v TEXT); INSERT INTO kv (v) VALUES (?)`, val); err != nil {
			t.Fatal(err)
		}
		return path
	}
	p1 := mk("one.db", "first")
	p2 := mk("two.db", "second")

	r := NewRegistry(nil, nil)
	t.Cleanup(func() { _ = r.Close() })

	e1, err := r.getSQLiteEntry("ds1", store.DatasourceConnection{RawPath: p1})
	if err != nil {
		t.Fatal(err)
	}
	e1Again, err := r.getSQLiteEntry("ds1", store.DatasourceConnection{RawPath: p1})
	if err != nil || e1Again != e1 {
		t.Fatalf("expected cached sqlite entry for unchanged DSN, got %v", err)
	}
	// Change the configured path without calling Evict (simulates a change from
	// another replica reaching this replica only through store metadata refresh).
	e2, err := r.getSQLiteEntry("ds1", store.DatasourceConnection{RawPath: p2})
	if err != nil || e2 == e1 {
		t.Fatalf("expected new sqlite entry after DSN change, got same=%v err=%v", e2 == e1, err)
	}
	res, err := r.execSQLiteReadOnly(context.Background(), "ds1", store.DatasourceConnection{RawPath: p2}, "SELECT v FROM kv", nil, 10)
	if err != nil || len(res.Rows) != 1 || res.Rows[0]["v"] != "second" {
		t.Fatalf("expected rows from new sqlite file, got rows=%v err=%v", res.Rows, err)
	}
	// The old pool is retired asynchronously, so an in-flight handle still works briefly.
	var still int
	if err := e1.db.QueryRow(`SELECT COUNT(*) FROM kv`).Scan(&still); err != nil || still != 1 {
		t.Fatalf("old pool closed synchronously before retirement: %v", err)
	}
	e1.closeAll()
}
