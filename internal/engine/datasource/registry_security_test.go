package datasource_test

import (
	"context"
	"path/filepath"
	"sync"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/engine/datasource"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqlite"
)

func TestRegistryBlocksMetadataDBAndConcurrentSQLiteReadWrite(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	metaPath := filepath.Join(dir, "bastionsql-meta.db")
	bizPath := filepath.Join(dir, "biz.db")

	kr, _ := crypto.NewKeyRing("k1", []byte("01234567890123456789012345678901"))
	st, err := sqlite.NewStore(ctx, metaPath, migrations.FS, kr, []byte("ds-sec-hmac-key-0123456789abcdef"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	reg := datasource.NewRegistry(st, datasource.NewNetGuard([]string{"127.0.0.1"}, true))
	reg.SetProtectedPath(metaPath)
	t.Cleanup(func() { _ = reg.Close() })

	// 1. Registering SQLite datasource pointing to metadata DB must be rejected
	_ = st.UpsertDatasource(ctx, store.DatasourceRecord{
		ID: "ds_meta_leak", Name: "Meta Leak", Dialect: "sqlite", Environment: "prod", Status: "healthy",
	}, store.DatasourceConnection{RawPath: metaPath})
	if _, err := reg.ExecuteReadOnly(ctx, "ds_meta_leak", "SELECT id FROM accounts", nil, 2000, 10); err == nil {
		t.Fatalf("expected SQLite datasource pointing to metadata DB to be blocked")
	}

	// 2. File-backed SQLite datasource concurrent reads + writes must complete with zero deadlocks
	_ = st.UpsertDatasource(ctx, store.DatasourceRecord{
		ID: "ds_biz", Name: "Biz WAL", Dialect: "sqlite", Environment: "prod", Status: "healthy",
	}, store.DatasourceConnection{RawPath: bizPath})
	if _, err := reg.ExecuteWrite(ctx, "ds_biz", "CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT)", nil, 2000, 10, 0); err != nil {
		t.Fatalf("create table: %v", err)
	}

	var wg sync.WaitGroup
	errs := make(chan error, 32)
	for g := 0; g < 8; g++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for i := 0; i < 5; i++ {
				if id%2 == 0 {
					if _, err := reg.ExecuteReadOnly(ctx, "ds_biz", "SELECT id, v FROM items", nil, 3000, 50); err != nil {
						errs <- err
						return
					}
				} else {
					if _, err := reg.ExecuteWrite(ctx, "ds_biz", "INSERT INTO items (v) VALUES (?)", []any{"ok"}, 3000, 10, 0); err != nil {
						errs <- err
						return
					}
				}
			}
		}(g)
	}
	wg.Wait()
	close(errs)
	for e := range errs {
		t.Fatalf("concurrent SQLite read/write failed: %v", e)
	}
}

func TestExecuteWriteRejectsAffectedRowsAboveApprovedLimit(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	metaPath, bizPath := filepath.Join(dir, "meta.db"), filepath.Join(dir, "limit.db")
	kr, _ := crypto.NewKeyRing("k1", []byte("01234567890123456789012345678901"))
	st, err := sqlite.NewStore(ctx, metaPath, migrations.FS, kr, []byte("ds-limit-hmac-key-0123456789abcdef"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	reg := datasource.NewRegistry(st, datasource.NewNetGuard([]string{"127.0.0.1"}, true))
	reg.SetProtectedPath(metaPath)
	t.Cleanup(func() { _ = reg.Close() })
	_ = st.UpsertDatasource(ctx, store.DatasourceRecord{ID: "ds_limit", Name: "Limit", Dialect: "sqlite", Environment: "prod", Status: "healthy"},
		store.DatasourceConnection{RawPath: bizPath})
	if _, err := reg.ExecuteWrite(ctx, "ds_limit", "CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)", nil, 2000, 10, 0); err != nil {
		t.Fatalf("create table: %v", err)
	}
	for i := 1; i <= 3; i++ {
		if _, err := reg.ExecuteWrite(ctx, "ds_limit", "INSERT INTO t (id, v) VALUES (?, ?)", []any{i, "orig"}, 2000, 10, 0); err != nil {
			t.Fatalf("seed row %d: %v", i, err)
		}
	}

	if _, err := reg.ExecuteWrite(ctx, "ds_limit", "UPDATE t SET v = ?", []any{"changed"}, 2000, 10, 2); err == nil {
		t.Fatalf("expected write affecting 3 rows to be rejected with limit 2")
	}
	res, err := reg.ExecuteReadOnly(ctx, "ds_limit", "SELECT COUNT(*) AS n FROM t WHERE v = 'changed'", nil, 2000, 10)
	if err != nil || len(res.Rows) != 1 {
		t.Fatalf("verify rollback: rows=%v err=%v", res.Rows, err)
	}
	if n, _ := res.Rows[0]["n"].(int64); n != 0 {
		t.Fatalf("expected rollback to leave no changed rows, got %v", res.Rows[0]["n"])
	}

	if _, err := reg.ExecuteWrite(ctx, "ds_limit", "UPDATE t SET v = ?", []any{"changed"}, 2000, 10, 3); err != nil {
		t.Fatalf("write within approved limit should succeed: %v", err)
	}
}
