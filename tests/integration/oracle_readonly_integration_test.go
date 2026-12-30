//go:build integration

package integration_test

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/engine/datasource"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqlite"
)

// newIntegrationRegistry registers dsn as datasource dsID in a fresh SQLite
// metadata store and returns a registry that allows the DSN's host.
func newIntegrationRegistry(t *testing.T, ctx context.Context, dsID, dialect, dsn string) *datasource.Registry {
	t.Helper()
	kr, err := crypto.NewKeyRing("it-k1", []byte("bastionsql-integration-master-key"))
	if err != nil {
		t.Fatalf("NewKeyRing: %v", err)
	}
	st, err := sqlite.NewStore(ctx, filepath.Join(t.TempDir(), "meta.db"), migrations.FS, kr, []byte("bastionsql-integration-hmac-key!!"))
	if err != nil {
		t.Fatalf("sqlite.NewStore: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	allowedHosts := []string{"127.0.0.1", "localhost", "::1"}
	if u, uErr := url.Parse(dsn); uErr == nil && u.Hostname() != "" {
		allowedHosts = append(allowedHosts, u.Hostname())
	}
	reg := datasource.NewRegistry(st, datasource.NewNetGuard(allowedHosts, false))
	t.Cleanup(func() { _ = reg.Close() })
	if err := st.UpsertDatasource(ctx, store.DatasourceRecord{
		ID: dsID, Name: "Integration " + dsID, Dialect: dialect, Environment: "test", Status: "healthy",
	}, store.DatasourceConnection{ConnectionString: dsn}); err != nil {
		t.Fatalf("UpsertDatasource: %v", err)
	}
	return reg
}

func openPinged(t *testing.T, ctx context.Context, driverName, dsn string) *sql.DB {
	t.Helper()
	db, err := sql.Open(driverName, dsn)
	if err != nil {
		t.Fatalf("sql.Open(%s): %v", driverName, err)
	}
	t.Cleanup(func() { _ = db.Close() })
	var lastErr error
	for range 30 {
		if lastErr = db.PingContext(ctx); lastErr == nil {
			return db
		}
		select {
		case <-ctx.Done():
			t.Fatalf("waiting for %s: %v", driverName, lastErr)
		case <-time.After(time.Second):
		}
	}
	t.Fatalf("ping %s: %v", driverName, lastErr)
	return nil
}

func TestOracleReadOnlyTransactionIntegration(t *testing.T) {
	dsn := strings.TrimSpace(os.Getenv("BASTION_IT_ORACLE_DSN"))
	if dsn == "" {
		t.Skip("BASTION_IT_ORACLE_DSN not set; skipping Oracle read-only transaction test")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()

	raw := openPinged(t, ctx, "oracle", dsn)
	var suffix [4]byte
	_, _ = rand.Read(suffix[:])
	table := "bro_" + hex.EncodeToString(suffix[:])
	if _, err := raw.ExecContext(ctx, fmt.Sprintf("CREATE TABLE %s (id NUMBER(10) PRIMARY KEY, note VARCHAR2(32))", table)); err != nil {
		t.Fatalf("create table: %v", err)
	}
	t.Cleanup(func() {
		c, cc := context.WithTimeout(context.Background(), 15*time.Second)
		defer cc()
		_, _ = raw.ExecContext(c, "DROP TABLE "+table+" PURGE")
	})
	if _, err := raw.ExecContext(ctx, fmt.Sprintf("INSERT INTO %s (id, note) VALUES (1, 'seed')", table)); err != nil {
		t.Fatalf("seed insert: %v", err)
	}

	reg := newIntegrationRegistry(t, ctx, "it-oracle-ro", "oracle", dsn)
	selectSQL := fmt.Sprintf("SELECT id, note FROM %s ORDER BY id", table)
	waitReadOnlyReadable(t, ctx, raw, selectSQL)

	t.Run("ExecuteReadOnlyReturnsRows", func(t *testing.T) {
		res, err := reg.ExecuteReadOnly(ctx, "it-oracle-ro", selectSQL, nil, 15000, 10)
		if err != nil {
			t.Fatalf("ExecuteReadOnly: %v (cause: %v)", err, errors.Unwrap(err))
		}
		assertIDs(t, res.Rows, []int64{1})
		if !strings.Contains(res.DriverSQL, "ROWNUM <= 11") {
			t.Fatalf("unexpected bounded SQL: %q", res.DriverSQL)
		}
	})

	t.Run("EngineRejectsDMLInReadOnlyTransaction", func(t *testing.T) {
		tx, err := raw.BeginTx(ctx, &sql.TxOptions{})
		if err != nil {
			t.Fatalf("BeginTx: %v", err)
		}
		defer func() { _ = tx.Rollback() }()
		if _, err := tx.ExecContext(ctx, "SET TRANSACTION READ ONLY"); err != nil {
			t.Fatalf("SET TRANSACTION READ ONLY: %v", err)
		}
		_, err = tx.ExecContext(ctx, fmt.Sprintf("INSERT INTO %s (id, note) VALUES (2, 'ro')", table))
		if err == nil {
			t.Fatal("INSERT succeeded inside a read-only transaction")
		}
		t.Logf("Oracle rejected DML in read-only transaction: %v", err)
		_, err = tx.ExecContext(ctx, fmt.Sprintf("UPDATE %s SET note = 'x' WHERE id = 1", table))
		if err == nil {
			t.Fatal("UPDATE succeeded inside a read-only transaction")
		}
	})

	t.Run("PoolHygiene", func(t *testing.T) {
		// A transaction left open on a pooled connection makes the next
		// SET TRANSACTION READ ONLY fail (ORA-01453), so repeated, concurrent
		// and post-failure calls succeeding shows every read ends its transaction.
		for i := range 25 {
			if _, err := reg.ExecuteReadOnly(ctx, "it-oracle-ro", selectSQL, nil, 15000, 10); err != nil {
				t.Fatalf("sequential ExecuteReadOnly #%d: %v (cause: %v)", i, err, errors.Unwrap(err))
			}
		}
		if _, err := reg.ExecuteReadOnly(ctx, "it-oracle-ro", "SELECT missing_col FROM "+table, nil, 15000, 10); err == nil {
			t.Fatal("expected invalid column query to fail")
		}
		var wg sync.WaitGroup
		errs := make(chan error, 16)
		for range 16 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				if _, err := reg.ExecuteReadOnly(ctx, "it-oracle-ro", selectSQL, nil, 15000, 10); err != nil {
					errs <- err
				}
			}()
		}
		wg.Wait()
		close(errs)
		for err := range errs {
			t.Fatalf("concurrent ExecuteReadOnly after failure: %v (cause: %v)", err, errors.Unwrap(err))
		}
		// The read-only transaction must not leak into other sessions.
		if _, err := raw.ExecContext(ctx, fmt.Sprintf("INSERT INTO %s (id, note) VALUES (3, 'rw')", table)); err != nil {
			t.Fatalf("plain INSERT after read-only traffic: %v", err)
		}
		res, err := reg.ExecuteReadOnly(ctx, "it-oracle-ro", selectSQL, nil, 15000, 10)
		if err != nil {
			t.Fatalf("ExecuteReadOnly after write: %v (cause: %v)", err, errors.Unwrap(err))
		}
		assertIDs(t, res.Rows, []int64{1, 3})
	})
}

// waitReadOnlyReadable waits until query succeeds in a read-only transaction.
// Oracle raises ORA-01466 when a read-only transaction reads a table whose
// definition is newer than the transaction's snapshot, which happens for a
// table created moments earlier.
func waitReadOnlyReadable(t *testing.T, ctx context.Context, db *sql.DB, query string) {
	t.Helper()
	var lastErr error
	for range 20 {
		lastErr = func() error {
			tx, err := db.BeginTx(ctx, &sql.TxOptions{})
			if err != nil {
				return err
			}
			defer func() { _ = tx.Rollback() }()
			if _, err := tx.ExecContext(ctx, "SET TRANSACTION READ ONLY"); err != nil {
				return err
			}
			rows, err := tx.QueryContext(ctx, query)
			if err != nil {
				return err
			}
			return rows.Close()
		}()
		if lastErr == nil {
			return
		}
		t.Logf("read-only read not yet possible: %v", lastErr)
		time.Sleep(500 * time.Millisecond)
	}
	t.Fatalf("table never became readable in a read-only transaction: %v", lastErr)
}
