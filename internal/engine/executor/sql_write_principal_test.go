package executor_test

import (
	"context"
	"database/sql"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/datasource"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/executor"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/sqlast"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/idempotency"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqlite"
)

// TestSQLWriteIdempotencyIsScopedToCaller pins that an Idempotency-Key is
// private to the calling principal. A second consumer (or a second OBO user of
// the same consumer) reusing a key must execute its own write instead of
// receiving the first caller's stored result.
func TestSQLWriteIdempotencyIsScopedToCaller(t *testing.T) {
	ctx := context.Background()
	kr, err := crypto.NewKeyRing("k1", []byte("01234567890123456789012345678901"))
	if err != nil {
		t.Fatalf("NewKeyRing: %v", err)
	}
	st, err := sqlite.NewStore(ctx, "file:write_principal_test?mode=memory&cache=shared", migrations.FS, kr, []byte("write-principal-hmac-0123456789ab"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	defer func() { _ = st.Close() }()

	bizDB, err := sql.Open("sqlite", "file:write_principal_biz?mode=memory&cache=shared")
	if err != nil {
		t.Fatalf("open business db: %v", err)
	}
	defer func() { _ = bizDB.Close() }()
	if _, err := bizDB.Exec(`CREATE TABLE counters (id TEXT PRIMARY KEY, n INTEGER NOT NULL);
		INSERT INTO counters VALUES ('c', 0);`); err != nil {
		t.Fatalf("seed business db: %v", err)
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
	exec := executor.NewSQLWriteExecutor(executor.SQLWriteOptions{
		Datasources: dsReg, Analyzer: an, Ledger: idempotency.NewSQLiteLedger(st.DB()), Store: st,
	})

	run := func(consumerID, actorID string) {
		t.Helper()
		_, err := exec.Execute(ctx, executor.ExecutionContext{
			APIID: "bump", Environment: "prod", Kind: contract.KindSQLWrite, Mode: "consume",
			DataSourceID: "biz", SQL: "UPDATE counters SET n = n + 1 WHERE id = :id", Params: map[string]any{"id": "c"},
			IdempotencyKey: "shared-key", MaxRows: 10, TimeoutMs: 3000,
			ConsumerID: consumerID, ActorID: actorID,
			Definition: &contract.APIDefinition{API: contract.APIMeta{ID: "bump", Limits: contract.LimitsConfig{BatchThreshold: 100}}},
		})
		if err != nil {
			t.Fatalf("Execute(%s/%s): %v", consumerID, actorID, err)
		}
	}
	counter := func() int {
		t.Helper()
		var n int
		if err := bizDB.QueryRow(`SELECT n FROM counters WHERE id = 'c'`).Scan(&n); err != nil {
			t.Fatalf("read counter: %v", err)
		}
		return n
	}

	run("consumer-a", "")
	run("consumer-a", "") // same caller, same key: replay, no second write
	if n := counter(); n != 1 {
		t.Fatalf("same-caller retry must replay, counter = %d, want 1", n)
	}
	run("consumer-b", "") // different consumer, same key: its own write
	if n := counter(); n != 2 {
		t.Fatalf("another consumer reusing the key must not get a replay, counter = %d, want 2", n)
	}
	run("consumer-a", "alice") // same consumer, different OBO user
	if n := counter(); n != 3 {
		t.Fatalf("another OBO user reusing the key must not get a replay, counter = %d, want 3", n)
	}

	events, err := st.ListAuditEvents(ctx, 50)
	if err != nil {
		t.Fatalf("ListAuditEvents: %v", err)
	}
	actors := map[string]bool{}
	for _, ev := range events {
		if ev.Action == "write.executed" {
			actors[ev.ActorID] = true
		}
	}
	for _, want := range []string{"consumer-a", "consumer-b", "consumer-a/alice"} {
		if !actors[want] {
			t.Fatalf("write.executed audit actors = %v, missing caller %q", actors, want)
		}
	}
}
