package datasource_test

import (
	"context"
	"path/filepath"
	"sync"
	"testing"

	"github.com/bastionsql/bastionsql/internal/engine/datasource"
	"github.com/bastionsql/bastionsql/internal/store"
	"github.com/bastionsql/bastionsql/internal/store/crypto"
	"github.com/bastionsql/bastionsql/internal/store/migrations"
	"github.com/bastionsql/bastionsql/internal/store/sqlite"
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
	if _, err := reg.ExecuteWrite(ctx, "ds_biz", "CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT)", nil, 2000, 10); err != nil {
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
					if _, err := reg.ExecuteWrite(ctx, "ds_biz", "INSERT INTO items (v) VALUES (?)", []any{"ok"}, 3000, 10); err != nil {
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
