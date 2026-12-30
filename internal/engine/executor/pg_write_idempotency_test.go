package executor_test

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/datasource"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/executor"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/sqlast"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/idempotency"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/postgres"
)

func TestPostgres16Gate6WriteIdempotencyAllThreeCases(t *testing.T) {
	pgURL := os.Getenv("BASTION_TEST_PG_URL")
	if pgURL == "" {
		t.Skip("BASTION_TEST_PG_URL not set; skipping PG 16 Gate 6 write idempotency proof")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	var rb [4]byte
	_, _ = rand.Read(rb[:])
	suffix := hex.EncodeToString(rb[:])
	schema := "bastion_g6_" + suffix
	bizTable := "inv_g6_" + suffix

	kr, err := crypto.NewKeyRing("k1", []byte("pg-g6-secret-key-32-bytes-len!!"))
	if err != nil {
		t.Fatalf("NewKeyRing: %v", err)
	}
	hmacKey := []byte("pg-g6-hmac-key-32-bytes-length!!")

	storeA, err := postgres.NewStore(ctx, postgres.Options{
		ConnURL: pgURL, Schema: schema, MaxConns: 5, MigrationsFS: migrations.FS, KeyRing: kr, HMACKey: hmacKey,
	})
	if err != nil {
		t.Fatalf("NewStore A: %v", err)
	}
	defer func() {
		_, _ = storeA.Pool().Exec(context.Background(), `DROP SCHEMA IF EXISTS "`+schema+`" CASCADE`)
		_ = storeA.Close()
	}()

	// Create target business table inside the isolated test schema
	if _, err := storeA.Pool().Exec(ctx, `
		CREATE TABLE "`+schema+`"."`+bizTable+`" (
			sku TEXT PRIMARY KEY,
			qty INTEGER NOT NULL
		);
		INSERT INTO "`+schema+`"."`+bizTable+`" (sku, qty) VALUES ('SKU-A', 100), ('SKU-B', 200), ('SKU-C', 300);
	`); err != nil {
		t.Fatalf("create biz table: %v", err)
	}

	if err := storeA.UpsertDatasource(ctx, store.DatasourceRecord{
		ID: "pg-inv", Name: "PG Inv", Dialect: "postgresql", Environment: "prod", Status: "connected",
	}, store.DatasourceConnection{ConnectionString: pgURL}); err != nil {
		t.Fatalf("UpsertDatasource: %v", err)
	}

	newTicket := func(tag string) string {
		id := "bsql_wtk_" + tag + "_" + suffix
		if err := storeA.CreateWriteTicket(ctx, store.WriteTicketRecord{
			ID: id, APIID: "restock-api", Environment: "prod", MaxEstimatedRows: 50,
			RequestedBy: "dev", ApprovedBy: "reviewer", Reason: "Gate 6 test",
		}); err != nil {
			t.Fatalf("CreateWriteTicket: %v", err)
		}
		return id
	}

	an, _ := sqlast.NewAnalyzer(64, 4)
	_, _ = an.Warmup()
	guard := datasource.NewNetGuard([]string{"127.0.0.1", "localhost"}, true)

	storeB, err := postgres.NewStore(ctx, postgres.Options{
		ConnURL: pgURL, Schema: schema, MaxConns: 5, KeyRing: kr, HMACKey: hmacKey,
	})
	if err != nil {
		t.Fatalf("NewStore B: %v", err)
	}
	defer func() { _ = storeB.Close() }()

	dsRegA := datasource.NewRegistry(storeA, guard)
	dsRegB := datasource.NewRegistry(storeB, guard)
	defer func() { _ = dsRegA.Close(); _ = dsRegB.Close() }()

	writeDef := &contract.APIDefinition{
		API: contract.APIMeta{
			ID: "restock-api", Kind: contract.KindSQLWrite, Method: "POST", Path: "/v1/restock",
			DataSource: "pg-inv", Limits: contract.LimitsConfig{TimeoutMs: 3000, MaxRows: 50, BatchThreshold: 1},
		},
	}
	writeSQL := `UPDATE "` + schema + `"."` + bizTable + `" SET qty = qty + :delta WHERE sku = :sku RETURNING sku, qty`

	execA := executor.NewSQLWriteExecutor(executor.SQLWriteOptions{
		Datasources: dsRegA, Analyzer: an, Ledger: idempotency.NewPostgresLedger(storeA.Pool()), Store: storeA, LeaseOwner: "instance-a",
	})
	execB := executor.NewSQLWriteExecutor(executor.SQLWriteOptions{
		Datasources: dsRegB, Analyzer: an, Ledger: idempotency.NewPostgresLedger(storeB.Pool()), Store: storeB, LeaseOwner: "instance-b",
	})

	// -------------------------------------------------------------------------
	// Gate 6a: True concurrent competition across Instance A & Instance B
	// -------------------------------------------------------------------------
	t.Run("6a_true_concurrent_competition_single_mutation", func(t *testing.T) {
		ticketID := newTicket("g6a")
		idemKey := "g6a-concurrent-" + suffix
		req := executor.ExecutionContext{
			APIID: "restock-api", Environment: "prod", Kind: contract.KindSQLWrite, Mode: "consume",
			DataSourceID: "pg-inv", SQL: writeSQL, Params: map[string]any{"sku": "SKU-A", "delta": 5},
			IdempotencyKey: idemKey, ApprovalTicketID: ticketID, Definition: writeDef, MaxRows: 10, TimeoutMs: 3000,
		}

		startGate := make(chan struct{})
		var wg sync.WaitGroup
		var outA, outB executor.ExecutionOutcome
		var errA, errB error

		wg.Add(2)
		go func() {
			defer wg.Done()
			<-startGate
			outA, errA = execA.Execute(ctx, req)
		}()
		go func() {
			defer wg.Done()
			<-startGate
			outB, errB = execB.Execute(ctx, req)
		}()
		close(startGate)
		wg.Wait()

		// Exactly one acquired & mutated (err == nil, replayed == false); the other either got IN_PROGRESS (409) or replayed (200)
		successCount := 0
		if errA == nil {
			successCount++
		} else if be, ok := berr.AsBastionError(errA); !ok || be.Code != berr.CodeIdempotencyInProgress {
			t.Fatalf("unexpected errA: %v", errA)
		}
		if errB == nil {
			successCount++
		} else if be, ok := berr.AsBastionError(errB); !ok || be.Code != berr.CodeIdempotencyInProgress {
			t.Fatalf("unexpected errB: %v", errB)
		}
		if successCount == 0 {
			t.Fatalf("expected at least one instance to succeed; outA=%#v outB=%#v errA=%v errB=%v", outA, outB, errA, errB)
		}

		var qty int
		if err := storeA.Pool().QueryRow(ctx, `SELECT qty FROM "`+schema+`"."`+bizTable+`" WHERE sku = 'SKU-A'`).Scan(&qty); err != nil {
			t.Fatalf("query SKU-A: %v", err)
		}
		if qty != 105 {
			t.Fatalf("Gate 6a violated: expected SKU-A qty=105 (single mutation), got %d", qty)
		}
	})

	// -------------------------------------------------------------------------
	// Gate 6b: Post-commit restart replay across fresh Instance B2 -> 200 replay, single mutation
	// -------------------------------------------------------------------------
	t.Run("6b_post_commit_restart_replay_single_mutation", func(t *testing.T) {
		ticketID := newTicket("g6b")
		idemKey := "g6b-restart-" + suffix
		req := executor.ExecutionContext{
			APIID: "restock-api", Environment: "prod", Kind: contract.KindSQLWrite, Mode: "consume",
			DataSourceID: "pg-inv", SQL: writeSQL, Params: map[string]any{"sku": "SKU-B", "delta": 7},
			IdempotencyKey: idemKey, ApprovalTicketID: ticketID, Definition: writeDef, MaxRows: 10, TimeoutMs: 3000,
		}
		out1, err := execA.Execute(ctx, req)
		if err != nil || out1.RowCount != 1 {
			t.Fatalf("initial write failed: out=%#v err=%v", out1, err)
		}

		// Simulate process restart with a brand new Store & Executor instance
		storeRestart, err := postgres.NewStore(ctx, postgres.Options{ConnURL: pgURL, Schema: schema, MaxConns: 3, KeyRing: kr, HMACKey: hmacKey})
		if err != nil {
			t.Fatalf("restart store: %v", err)
		}
		defer func() { _ = storeRestart.Close() }()
		dsRegRestart := datasource.NewRegistry(storeRestart, guard)
		defer func() { _ = dsRegRestart.Close() }()
		execRestart := executor.NewSQLWriteExecutor(executor.SQLWriteOptions{
			Datasources: dsRegRestart, Analyzer: an, Ledger: idempotency.NewPostgresLedger(storeRestart.Pool()), Store: storeRestart, LeaseOwner: "instance-restarted",
		})

		out2, err := execRestart.Execute(ctx, req)
		if err != nil {
			t.Fatalf("replay after restart failed: %v", err)
		}
		if out2.Metadata["replayed"] != true {
			t.Fatalf("expected replayed=true on restart replay, got %#v", out2.Metadata)
		}

		var qty int
		if err := storeA.Pool().QueryRow(ctx, `SELECT qty FROM "`+schema+`"."`+bizTable+`" WHERE sku = 'SKU-B'`).Scan(&qty); err != nil {
			t.Fatalf("query SKU-B: %v", err)
		}
		if qty != 207 {
			t.Fatalf("Gate 6b violated: expected SKU-B qty=207 (single mutation), got %d", qty)
		}
	})

	// -------------------------------------------------------------------------
	// Gate 6c: Post-PG-COMMIT crash injection -> UNCERTAIN 409 Fail-Closed, single mutation
	// -------------------------------------------------------------------------
	t.Run("6c_crash_after_pg_commit_uncertain_fail_closed", func(t *testing.T) {
		ticketID := newTicket("g6c")
		idemKey := "g6c-crash-" + suffix
		req := executor.ExecutionContext{
			APIID: "restock-api", Environment: "prod", Kind: contract.KindSQLWrite, Mode: "consume",
			DataSourceID: "pg-inv", SQL: writeSQL, Params: map[string]any{"sku": "SKU-C", "delta": 11},
			IdempotencyKey: idemKey, ApprovalTicketID: ticketID, Definition: writeDef, MaxRows: 10, TimeoutMs: 3000,
		}

		execCrash := executor.NewSQLWriteExecutor(executor.SQLWriteOptions{
			Datasources: dsRegA,
			Analyzer:    an,
			Ledger:      idempotency.NewPostgresLedger(storeA.Pool()),
			Store:       storeA,
			LeaseOwner:  "instance-crash",
			LeaseTTL:    150 * time.Millisecond,
			OnAfterBusinessCommit: func() error {
				return executor.ErrSimulatedCrashAfterCommit
			},
		})

		_, err := execCrash.Execute(ctx, req)
		if !errors.Is(err, executor.ErrSimulatedCrashAfterCommit) {
			t.Fatalf("expected simulated crash error, got %v", err)
		}

		// Wait for short IN_FLIGHT lease to expire, then replay on healthy Instance B
		time.Sleep(250 * time.Millisecond)

		_, replayErr := execB.Execute(ctx, req)
		be, ok := berr.AsBastionError(replayErr)
		if !ok || be.Code != berr.CodeIdempotencyUncertain || be.HTTPStatus != 409 {
			t.Fatalf("expected 409 BASTION_IDEMPOTENCY_UNCERTAIN, got %v", replayErr)
		}

		// Direct PG verification: SKU-C changed strictly ONCE (300 -> 311, NOT 322!)
		var qty int
		if err := storeA.Pool().QueryRow(ctx, `SELECT qty FROM "`+schema+`"."`+bizTable+`" WHERE sku = 'SKU-C'`).Scan(&qty); err != nil {
			t.Fatalf("query SKU-C: %v", err)
		}
		if qty != 311 {
			t.Fatalf("Gate 6c violated: expected SKU-C qty=311 (strictly 1 mutation), got %d", qty)
		}

		// Audit chain integrity verified & records uncertain event
		if err := storeA.VerifyAuditChain(ctx); err != nil {
			t.Fatalf("VerifyAuditChain failed after Gate 6c: %v", err)
		}
		events, err := storeA.ListAuditEvents(ctx, 20)
		if err != nil {
			t.Fatalf("ListAuditEvents: %v", err)
		}
		foundUncertainAudit := false
		for _, ev := range events {
			if ev.Action == "write.idempotency.uncertain" {
				foundUncertainAudit = true
				break
			}
		}
		if !foundUncertainAudit {
			t.Fatal("expected write.idempotency.uncertain audit event to be recorded")
		}
	})
}
