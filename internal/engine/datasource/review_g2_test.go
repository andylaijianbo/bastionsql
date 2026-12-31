package datasource

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/engine/guardrails"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqlite"
)

// slowSQLiteQuery never returns a row, so only its context ends it.
const slowSQLiteQuery = "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT x FROM c WHERE x < 0"

func newSQLiteStoreRegistry(t *testing.T) (*Registry, *sql.DB) {
	t.Helper()
	ctx := context.Background()
	kr, err := crypto.NewKeyRing("k1", []byte("test-secret-key-32-bytes-minimum"))
	if err != nil {
		t.Fatal(err)
	}
	st, err := sqlite.NewStore(ctx, ":memory:", migrations.FS, kr, []byte("test-hmac-key-32-bytes-minimum!!"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	if err := st.UpsertDatasource(ctx, store.DatasourceRecord{ID: "ds-slow", Name: "slow", Dialect: "sqlite", Environment: "prod", Status: "connected"},
		store.DatasourceConnection{RawPath: ":memory:"}); err != nil {
		t.Fatal(err)
	}
	biz, err := sql.Open("sqlite", "file:g2_cancel?mode=memory&cache=shared")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = biz.Close() })
	if _, err := biz.Exec(`CREATE TABLE IF NOT EXISTS t (id INTEGER); DELETE FROM t; INSERT INTO t VALUES (1)`); err != nil {
		t.Fatal(err)
	}
	r := NewRegistry(st, nil)
	t.Cleanup(func() { _ = r.Close() })
	r.RegisterSQLiteDB("ds-slow", biz)
	return r, biz
}

// A caller that cancels its own slow queries must not open the circuit that
// every other consumer of the datasource shares, and the cancellation is not
// reported as a timeout.
func TestCallerCancellationDoesNotTripCircuit(t *testing.T) {
	r, _ := newSQLiteStoreRegistry(t)
	for i := 0; i < 8; i++ {
		ctx, cancel := context.WithCancel(context.Background())
		time.AfterFunc(30*time.Millisecond, cancel)
		_, err := r.ExecuteReadOnly(ctx, "ds-slow", slowSQLiteQuery, nil, 30_000, 10)
		cancel()
		if err == nil {
			t.Fatalf("canceled query %d succeeded", i+1)
		}
		if be, ok := berr.AsBastionError(err); ok && (be.Code == berr.CodeTimeout || be.Code == berr.CodeDatasourceUnavailable) {
			t.Fatalf("canceled query %d reported %s", i+1, be.Code)
		}
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("canceled query %d: error does not wrap context.Canceled: %v", i+1, err)
		}
	}
	for _, snap := range r.CircuitSnapshots() {
		if snap.Key == "ds-slow" && (snap.Trips != 0 || snap.Rejections != 0 || snap.State != guardrails.CircuitClosed) {
			t.Fatalf("cancellations reached the circuit: %+v", snap)
		}
	}
	if snaps := r.cb.Snapshot(); len(snaps) != 0 {
		t.Fatalf("cancellations recorded circuit state: %+v", snaps)
	}
	res, err := r.ExecuteReadOnly(context.Background(), "ds-slow", "SELECT id FROM t", nil, 5_000, 10)
	if err != nil || res.RowCount != 1 {
		t.Fatalf("healthy query after cancellations: %+v %v", res, err)
	}
}

// An expired deadline is still a timeout, counted against the target, and
// its message carries the real limit (the shared-connection path used 0).
func TestSQLiteDeadlineStillTimesOut(t *testing.T) {
	r, _ := newSQLiteStoreRegistry(t)
	_, err := r.ExecuteReadOnly(context.Background(), "ds-slow", slowSQLiteQuery, nil, 50, 10)
	be, ok := berr.AsBastionError(err)
	if !ok || be.Code != berr.CodeTimeout {
		t.Fatalf("deadline: want BASTION_TIMEOUT, got %v", err)
	}
	if strings.Contains(be.Message, "of 0 ms") {
		t.Fatalf("timeout message lost the limit: %q", be.Message)
	}
	if snaps := r.cb.Snapshot(); len(snaps) != 1 {
		t.Fatalf("timeout must count as a circuit failure: %+v", snaps)
	}
}

// R_old is admitted while the circuit is closed and finishes after the
// circuit opened and a half-open probe started. withCircuit must hand its
// outcome to the breaker with R_old's own permit.
func TestWithCircuitOldCallCannotReleaseOrCloseProbe(t *testing.T) {
	r := NewRegistry(nil, nil)
	t.Cleanup(func() { _ = r.Close() })
	r.cb = guardrails.NewCircuitBreaker(1, 40*time.Millisecond)
	const ds = "ds-gen"

	oldStarted, oldFinish := make(chan struct{}), make(chan error)
	oldDone := make(chan struct{})
	go func() {
		defer close(oldDone)
		_, _ = r.withCircuit(ds, func() (QueryResult, error) {
			close(oldStarted)
			return QueryResult{}, <-oldFinish
		})
	}()
	<-oldStarted
	_, _ = r.withCircuit(ds, func() (QueryResult, error) {
		return QueryResult{}, berr.New(berr.CodeDatasourceUnavailable, "down")
	})
	time.Sleep(60 * time.Millisecond)

	probeStarted, probeFinish := make(chan struct{}), make(chan error)
	probeDone := make(chan struct{})
	go func() {
		defer close(probeDone)
		_, _ = r.withCircuit(ds, func() (QueryResult, error) {
			close(probeStarted)
			return QueryResult{}, <-probeFinish
		})
	}()
	<-probeStarted

	reject := func(label string) {
		t.Helper()
		if _, err := r.withCircuit(ds, func() (QueryResult, error) { return QueryResult{}, nil }); err == nil {
			t.Fatalf("%s: a second call ran while the probe was in flight", label)
		}
	}
	oldFinish <- nil // R_old succeeds late
	<-oldDone
	reject("after R_old success")
	if snaps := r.cb.Snapshot(); snaps[0].State != guardrails.CircuitHalfOpen {
		t.Fatalf("R_old success closed the circuit: %+v", snaps)
	}
	probeFinish <- nil
	<-probeDone
	if snaps := r.cb.Snapshot(); snaps[0].State != guardrails.CircuitClosed {
		t.Fatalf("probe success did not close the circuit: %+v", snaps)
	}
}

func TestWithCircuitCanceledProbeIsReleasedWithoutVerdict(t *testing.T) {
	r := NewRegistry(nil, nil)
	t.Cleanup(func() { _ = r.Close() })
	r.cb = guardrails.NewCircuitBreaker(1, 20*time.Millisecond)
	_, _ = r.withCircuit("ds", func() (QueryResult, error) { return QueryResult{}, berr.New(berr.CodeTimeout, "slow") })
	time.Sleep(30 * time.Millisecond)
	_, _ = r.withCircuit("ds", func() (QueryResult, error) { return QueryResult{}, queryCanceledErr(errors.New("interrupted")) })
	snaps := r.cb.Snapshot()
	if snaps[0].State != guardrails.CircuitHalfOpen || snaps[0].Trips != 1 {
		t.Fatalf("canceled probe counted as a failure: %+v", snaps)
	}
	if _, err := r.withCircuit("ds", func() (QueryResult, error) { return QueryResult{}, nil }); err != nil {
		t.Fatalf("canceled probe was not released: %v", err)
	}
}

// fakeSQLDriver records the statements a pinned connection receives.
type fakeSQLDriver struct {
	mu        sync.Mutex
	events    []string
	failReset bool
}

func (d *fakeSQLDriver) record(ev string) {
	d.mu.Lock()
	d.events = append(d.events, ev)
	d.mu.Unlock()
}
func (d *fakeSQLDriver) snapshot() []string {
	d.mu.Lock()
	defer d.mu.Unlock()
	return append([]string(nil), d.events...)
}
func (d *fakeSQLDriver) Connect(context.Context) (driver.Conn, error) {
	d.record("connect")
	return &fakeSQLConn{d: d}, nil
}
func (d *fakeSQLDriver) Driver() driver.Driver { return nil }

type fakeSQLConn struct{ d *fakeSQLDriver }

func (c *fakeSQLConn) Prepare(string) (driver.Stmt, error) { return nil, errors.New("unsupported") }
func (c *fakeSQLConn) Close() error                        { c.d.record("close"); return nil }
func (c *fakeSQLConn) Begin() (driver.Tx, error) {
	return c.BeginTx(context.Background(), driver.TxOptions{})
}
func (c *fakeSQLConn) BeginTx(_ context.Context, opts driver.TxOptions) (driver.Tx, error) {
	c.d.record("begin")
	return fakeSQLTx{c.d}, nil
}
func (c *fakeSQLConn) ExecContext(_ context.Context, q string, _ []driver.NamedValue) (driver.Result, error) {
	c.d.record("exec:" + q)
	if c.d.failReset && q == mysqlResetExecutionTimeSQL {
		return nil, errors.New("connection lost")
	}
	return driver.RowsAffected(0), nil
}
func (c *fakeSQLConn) QueryContext(_ context.Context, q string, _ []driver.NamedValue) (driver.Rows, error) {
	c.d.record("query:" + q)
	return &recordingRows{}, nil
}

type fakeSQLTx struct{ d *fakeSQLDriver }

func (t fakeSQLTx) Commit() error   { t.d.record("commit"); return nil }
func (t fakeSQLTx) Rollback() error { t.d.record("rollback"); return nil }

// The session max_execution_time is restored before the connection returns
// to the pool, so later EXPLAIN and schema calls on that connection do not
// inherit the limit; a connection whose restore fails is discarded.
func TestMySQLReadRestoresSessionTimeout(t *testing.T) {
	for _, failReset := range []bool{false, true} {
		d := &fakeSQLDriver{failReset: failReset}
		db := sql.OpenDB(d)
		db.SetMaxOpenConns(1)
		r := NewRegistry(nil, nil)
		res, err := r.execMySQLReadOnly(context.Background(), "ds-my", db, "SELECT id FROM t ORDER BY id", nil, 1234, 10)
		if err != nil || res.RowCount != 1 {
			t.Fatalf("execMySQLReadOnly: %+v %v", res, err)
		}
		want := []string{"connect", "exec:SET SESSION max_execution_time = 1234", "begin",
			"query:SELECT id FROM t ORDER BY id\nLIMIT 11", "commit", "exec:" + mysqlResetExecutionTimeSQL}
		if failReset {
			want = append(want, "close")
		}
		if got := d.snapshot(); strings.Join(got, "|") != strings.Join(want, "|") {
			t.Fatalf("failReset=%v sequence\n got %q\nwant %q", failReset, got, want)
		}
		_ = db.Close()
		_ = r.Close()
	}
}

// Close marks the registry shut down: a pool built afterwards is closed and
// never stored, so nothing outlives Close.
func TestRegistryCloseRejectsLatePools(t *testing.T) {
	r := NewRegistry(nil, NewNetGuard(nil, true))
	_ = r.Close()
	path := t.TempDir() + "/late.db"
	if _, err := r.getSQLiteEntry("ds-late", store.DatasourceConnection{RawPath: path}); err == nil {
		t.Fatal("getSQLiteEntry after Close returned a pool")
	}
	if _, err := r.getNetworkSQLDBWithFP(context.Background(), "trino", "ds-late", store.DatasourceConnection{Host: "127.0.0.1", Port: 1, User: "u"}, "fp"); err == nil {
		t.Fatal("getNetworkSQLDBWithFP after Close returned a pool")
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(r.sqliteDBs) != 0 || len(r.sqlDBs) != 0 {
		t.Fatalf("pools stored after Close: sqlite=%d sql=%d", len(r.sqliteDBs), len(r.sqlDBs))
	}
}

// Each Trino pool registers its HTTP client under its own key and removes it
// on close; a shared key let one registry overwrite another's client.
func TestTrinoClientKeyIsUniqueAndDeregistered(t *testing.T) {
	conn := store.DatasourceConnection{Host: "127.0.0.1", Port: 1, User: "u"}
	keys := make([]string, 2)
	entries := make([]*sqlDBEntry, 2)
	for i := range keys {
		r := NewRegistry(nil, NewNetGuard([]string{"127.0.0.1"}, true))
		if _, err := r.getNetworkSQLDBWithFP(context.Background(), "trino", "ds-tr", conn, "fp"); err != nil {
			t.Fatalf("trino pool: %v", err)
		}
		r.mu.Lock()
		entries[i] = r.sqlDBs["trino:ds-tr"]
		r.mu.Unlock()
		keys[i] = entries[i].trinoClient
	}
	if keys[0] == "" || keys[0] == keys[1] {
		t.Fatalf("trino client keys not unique: %q", keys)
	}
	entries[0].close()
	probe, err := sql.Open("trino", "http://u@127.0.0.1:1?custom_client="+keys[0])
	if err != nil {
		t.Fatal(err)
	}
	defer probe.Close()
	pingCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := probe.PingContext(pingCtx); err == nil || !strings.Contains(err.Error(), "custom client not registered") {
		t.Fatalf("closed pool's client still registered: %v", err)
	}
	entries[1].close()
}
