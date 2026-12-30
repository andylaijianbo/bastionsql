package executor_test

import (
	"context"
	"database/sql"
	"fmt"
	"path/filepath"
	"testing"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/datasource"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/executor"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/hash"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/sqlast"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/idempotency"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqlite"
)

func TestSQLWriteHeartbeatKeepsShortLeaseAliveDuringSlowWrite(t *testing.T) {
	ctx := context.Background()
	kr, err := crypto.NewKeyRing("k1", []byte("01234567890123456789012345678901"))
	if err != nil {
		t.Fatalf("NewKeyRing: %v", err)
	}
	st, err := sqlite.NewStore(ctx, fmt.Sprintf("file:hb_meta_%d?mode=memory&cache=shared", time.Now().UnixNano()), migrations.FS, kr, []byte("hb-hmac-012345678901234567890123"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	defer func() { _ = st.Close() }()

	// A file-backed SQLite DB lets a second transaction hold the write lock and
	// keep ExecuteWrite blocked deterministically (independent of CPU speed).
	bizDSN := filepath.ToSlash(filepath.Join(t.TempDir(), "biz.db")) + "?_pragma=busy_timeout(15000)"
	bizDB, err := sql.Open("sqlite", bizDSN)
	if err != nil {
		t.Fatalf("open bizDB: %v", err)
	}
	bizDB.SetMaxOpenConns(5)
	defer func() { _ = bizDB.Close() }()
	if _, err := bizDB.Exec(`CREATE TABLE counters(id TEXT PRIMARY KEY, n INTEGER NOT NULL); INSERT INTO counters VALUES ('c', 0);`); err != nil {
		t.Fatalf("seed bizDB: %v", err)
	}
	if err := st.UpsertDatasource(ctx, store.DatasourceRecord{
		ID: "biz", Name: "Biz", Dialect: "sqlite", Environment: "prod", Status: "connected",
	}, store.DatasourceConnection{RawPath: ":memory:"}); err != nil {
		t.Fatalf("UpsertDatasource: %v", err)
	}
	dsReg := datasource.NewRegistry(st, datasource.NewNetGuard([]string{"127.0.0.1", "localhost"}, true))
	defer func() { _ = dsReg.Close() }()
	dsReg.RegisterSQLiteDB("biz", bizDB)
	an, err := sqlast.NewAnalyzer(128, 2)
	if err != nil {
		t.Fatalf("NewAnalyzer: %v", err)
	}

	// Acquire a write lock on the business table so ExecuteWrite blocks on it.
	lockConn, err := bizDB.Conn(ctx)
	if err != nil {
		t.Fatalf("bizDB.Conn: %v", err)
	}
	defer func() { _ = lockConn.Close() }()
	if _, err := lockConn.ExecContext(ctx, "BEGIN IMMEDIATE"); err != nil {
		t.Fatalf("BEGIN IMMEDIATE: %v", err)
	}
	if _, err := lockConn.ExecContext(ctx, "UPDATE counters SET n = n + 0"); err != nil {
		t.Fatalf("lock write: %v", err)
	}

	ledger := idempotency.NewSQLiteLedger(st.DB())
	const (
		leaseTTL  = 120 * time.Millisecond
		clientKey = "slow-hb-key"
		sqlStr    = "UPDATE counters SET n = n + 1 WHERE id = 'c'"
	)
	analysis, err := an.ValidateSingleWrite(sqlStr, "sqlite")
	if err != nil {
		t.Fatalf("ValidateSingleWrite: %v", err)
	}
	exec := executor.NewSQLWriteExecutor(executor.SQLWriteOptions{
		Datasources: dsReg, Analyzer: an, Ledger: ledger, Store: st,
		LeaseOwner: "hb-writer-1", LeaseTTL: leaseTTL,
	})
	execReq := executor.ExecutionContext{
		APIID: "slow-bump", Environment: "prod", Kind: contract.KindSQLWrite, Mode: "consume",
		DataSourceID: "biz", SQL: sqlStr, Params: map[string]any{},
		IdempotencyKey: clientKey, MaxRows: 10, TimeoutMs: 20000,
		Definition: &contract.APIDefinition{API: contract.APIMeta{ID: "slow-bump", Limits: contract.LimitsConfig{BatchThreshold: 100}}},
	}

	type execResult struct {
		out executor.ExecutionOutcome
		err error
	}
	resCh := make(chan execResult, 1)
	go func() {
		out, err := exec.Execute(context.Background(), execReq)
		resCh <- execResult{out: out, err: err}
	}()

	scopedAPIID := "prod:slow-bump"
	fpBytes, err := hash.CanonicalJSON(map[string]any{"dsId": "biz", "apiId": "slow-bump", "env": "prod", "consumerId": "", "actorId": "", "sql": analysis.DriverSQL, "params": map[string]any{}})
	if err != nil {
		t.Fatal(err)
	}
	fp := hash.SHA256Hex(fpBytes)

	// Wait for Claim to have inserted the lease row.
	var leaseCount int
	deadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		if err := st.DB().QueryRow(`SELECT COUNT(*) FROM write_idempotency WHERE datasource_id='biz' AND api_id=? AND idempotency_key=?`, scopedAPIID, clientKey).Scan(&leaseCount); err == nil && leaseCount == 1 {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	if leaseCount != 1 {
		select {
		case r := <-resCh:
			t.Fatalf("idempotency lease row was not created in time; Execute returned early: out=%+v err=%v", r.out, r.err)
		default:
			t.Fatal("idempotency lease row was not created in time; Execute still running")
		}
	}
	leaseStart := time.Now()

	// Probe periodically after the initial 120ms TTL has elapsed while the write
	// is still blocked on the business DB lock. The heartbeat must keep the lease
	// IN_FLIGHT so concurrent claims see IN_PROGRESS, never UNCERTAIN.
	releaseAt := leaseStart.Add(leaseTTL + 200*time.Millisecond)
	probeTicker := time.NewTicker(25 * time.Millisecond)
	defer probeTicker.Stop()
	var probeErr error
	for probeErr == nil {
		<-probeTicker.C
		if time.Now().After(releaseAt) {
			break
		}
		select {
		case res := <-resCh:
			t.Fatalf("write completed before releaseAt (blocked write finished early): rowCount=%d err=%v", res.out.RowCount, res.err)
		default:
		}
		_, cErr := ledger.Claim(ctx, idempotency.ClaimRequest{
			DatasourceID: "biz", APIID: scopedAPIID, Key: clientKey, Fingerprint: fp,
			LeaseOwner: "concurrent-retry", LeaseTTL: leaseTTL,
		})
		if be, ok := berr.AsBastionError(cErr); !ok || be.Code != berr.CodeIdempotencyInProgress {
			probeErr = cErr
		}
	}

	// Release the business DB lock so the slow write can finish and commit.
	if _, err := lockConn.ExecContext(ctx, "COMMIT"); err != nil {
		t.Fatalf("COMMIT lock: %v", err)
	}
	if probeErr != nil {
		t.Fatalf("concurrent Claim while write outlived initial TTL = %v, want CodeIdempotencyInProgress (heartbeat failed to renew lease)", probeErr)
	}

	res := <-resCh
	if res.err != nil {
		t.Fatalf("original slow write failed: %v", res.err)
	}
	if res.out.RowCount != 1 {
		t.Fatalf("original slow write RowCount = %d, want 1", res.out.RowCount)
	}

	// After completion, a replay must return the stored result without mutating again.
	replay, err := ledger.Claim(ctx, idempotency.ClaimRequest{
		DatasourceID: "biz", APIID: scopedAPIID, Key: clientKey, Fingerprint: fp,
		LeaseOwner: "replay-check", LeaseTTL: leaseTTL,
	})
	if err != nil || replay.Status != idempotency.ClaimCompleted || replay.ResponseStatus != 200 {
		t.Fatalf("post-complete Claim = (%+v, %v), want completed replay 200", replay, err)
	}
	var n int
	if err := bizDB.QueryRow(`SELECT n FROM counters WHERE id = 'c'`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	if n != 1 {
		t.Fatalf("counter = %d, want exactly 1 mutation", n)
	}
}
