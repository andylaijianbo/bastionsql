package datasource

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"io"
	"reflect"
	"sync"
	"testing"

	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

// recordingDriver is a minimal database/sql driver that records the
// transaction and statement sequence the Oracle read path sends.
type recordingDriver struct {
	mu      sync.Mutex
	events  []string
	failSet bool
}

func (d *recordingDriver) record(ev string) {
	d.mu.Lock()
	d.events = append(d.events, ev)
	d.mu.Unlock()
}

func (d *recordingDriver) snapshot() []string {
	d.mu.Lock()
	defer d.mu.Unlock()
	return append([]string(nil), d.events...)
}

func (d *recordingDriver) Open(string) (driver.Conn, error) { return &recordingConn{d: d}, nil }

type recordingConn struct{ d *recordingDriver }

func (c *recordingConn) Prepare(string) (driver.Stmt, error) {
	return nil, errors.New("prepare not supported")
}
func (c *recordingConn) Close() error { return nil }
func (c *recordingConn) Begin() (driver.Tx, error) {
	return c.BeginTx(context.Background(), driver.TxOptions{})
}

func (c *recordingConn) BeginTx(_ context.Context, opts driver.TxOptions) (driver.Tx, error) {
	if opts.ReadOnly {
		// Mirrors go-ora, which rejects TxOptions{ReadOnly: true}.
		return nil, errors.New("readonly transaction is not supported")
	}
	c.d.record("begin")
	return &recordingTx{d: c.d}, nil
}

func (c *recordingConn) ExecContext(_ context.Context, query string, _ []driver.NamedValue) (driver.Result, error) {
	c.d.record("exec:" + query)
	if c.d.failSet && query == oracleReadOnlyTxSQL {
		return nil, errors.New("ORA-01453: SET TRANSACTION must be first statement of transaction")
	}
	return driver.RowsAffected(0), nil
}

func (c *recordingConn) QueryContext(_ context.Context, query string, _ []driver.NamedValue) (driver.Rows, error) {
	c.d.record("query:" + query)
	return &recordingRows{}, nil
}

type recordingTx struct{ d *recordingDriver }

func (t *recordingTx) Commit() error   { t.d.record("commit"); return nil }
func (t *recordingTx) Rollback() error { t.d.record("rollback"); return nil }

type recordingRows struct{ done bool }

func (r *recordingRows) Columns() []string { return []string{"ID"} }
func (r *recordingRows) Close() error      { return nil }
func (r *recordingRows) Next(dest []driver.Value) error {
	if r.done {
		return io.EOF
	}
	r.done = true
	dest[0] = int64(7)
	return nil
}

func newOracleRecordingRegistry(t *testing.T, failSet bool) (*Registry, *recordingDriver) {
	t.Helper()
	drv := &recordingDriver{failSet: failSet}
	db := sql.OpenDB(driverConnector{drv})
	reg := NewRegistry(nil, NewNetGuard(nil, true))
	t.Cleanup(func() { _ = reg.Close() })
	reg.mu.Lock()
	reg.sqlDBs["oracle:ds-ora"] = &sqlDBEntry{fp: "fp", db: db}
	reg.mu.Unlock()
	return reg, drv
}

type driverConnector struct{ d *recordingDriver }

func (c driverConnector) Connect(context.Context) (driver.Conn, error) { return c.d.Open("") }
func (c driverConnector) Driver() driver.Driver                        { return c.d }

func TestOracleReadOnlyRunsInsideReadOnlyTransaction(t *testing.T) {
	reg, drv := newOracleRecordingRegistry(t, false)
	res, err := reg.execOracleReadOnly(context.Background(), "ds-ora", store.DatasourceConnection{}, "fp", "SELECT 7 AS id FROM dual", nil, 1000, 10)
	if err != nil {
		t.Fatalf("execOracleReadOnly: %v", err)
	}
	bounded := oracleBoundedSQL("SELECT 7 AS id FROM dual", 10)
	if res.DriverSQL != bounded || res.RowCount != 1 {
		t.Fatalf("unexpected result: %+v", res)
	}
	want := []string{"begin", "exec:" + oracleReadOnlyTxSQL, "query:" + bounded, "commit"}
	if got := drv.snapshot(); !reflect.DeepEqual(got, want) {
		t.Fatalf("statement sequence = %q, want %q", got, want)
	}
}

func TestOracleReadOnlyFailsClosedWhenReadOnlyTransactionFails(t *testing.T) {
	reg, drv := newOracleRecordingRegistry(t, true)
	_, err := reg.execOracleReadOnly(context.Background(), "ds-ora", store.DatasourceConnection{}, "fp", "SELECT 1 FROM dual", nil, 1000, 10)
	be, ok := berr.AsBastionError(err)
	if !ok || be.Code != berr.CodeDatasourceUnavailable {
		t.Fatalf("expected structured datasource error, got %v", err)
	}
	want := []string{"begin", "exec:" + oracleReadOnlyTxSQL, "rollback"}
	if got := drv.snapshot(); !reflect.DeepEqual(got, want) {
		t.Fatalf("statement sequence = %q, want %q (no query may run unguarded)", got, want)
	}
}

func TestOracleBoundedSQLShape(t *testing.T) {
	got := oracleBoundedSQL("SELECT a FROM t", 5)
	want := "SELECT * FROM (\nSELECT a FROM t\n) bastion_bounded WHERE ROWNUM <= 6"
	if got != want {
		t.Fatalf("oracleBoundedSQL = %q, want %q", got, want)
	}
}
