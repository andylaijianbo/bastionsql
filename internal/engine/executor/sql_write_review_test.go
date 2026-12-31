package executor

import (
	"context"
	"database/sql"
	"strings"
	"testing"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/datasource"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/sqlast"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/idempotency"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqlite"
)

// sqliteDriverErr returns the driver error SQLite raises for stmt.
func sqliteDriverErr(t *testing.T, db *sql.DB, stmt string) error {
	t.Helper()
	_, err := db.Exec(stmt)
	if err == nil {
		t.Fatalf("%s: expected an error", stmt)
	}
	return err
}

func TestIsUncertainWriteErrorSQLite(t *testing.T) {
	db, err := sql.Open("sqlite", "file:uncertain_sqlite?mode=memory&cache=shared")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(`CREATE TABLE u (id INTEGER PRIMARY KEY, code TEXT UNIQUE, n INTEGER NOT NULL CHECK (n > 0)); INSERT INTO u VALUES (1, 'a', 1)`); err != nil {
		t.Fatal(err)
	}
	definite := map[string]string{
		"primary key": `INSERT INTO u VALUES (1, 'b', 1)`,
		"unique":      `INSERT INTO u VALUES (2, 'a', 1)`,
		"not null":    `INSERT INTO u VALUES (3, 'c', NULL)`,
		"check":       `INSERT INTO u VALUES (4, 'd', 0)`,
		"no table":    `INSERT INTO missing VALUES (1)`,
	}
	for name, stmt := range definite {
		cause := sqliteDriverErr(t, db, stmt)
		for label, err := range map[string]error{
			"driver":  cause,
			"wrapped": berr.Internal(berr.CodeExecutionFailed, "Write execution failed", cause),
		} {
			if isUncertainWriteError(err) {
				t.Errorf("%s (%s): SQLite rejection classified as uncertain: %v", name, label, cause)
			}
		}
	}
	// A caller cancellation after the statement was sent stays uncertain.
	canceled := berr.Internal(berr.CodeExecutionFailed, "Query canceled by the caller", context.Canceled)
	if !isUncertainWriteError(canceled) {
		t.Error("canceled write must stay uncertain")
	}
}

// A UNIQUE conflict on SQLite is a definite, rolled-back failure: the
// approval ticket is released and the idempotency key can be retried, instead
// of the key being locked as UNCERTAIN.
func TestSQLiteConstraintWriteReleasesTicketAndKey(t *testing.T) {
	ctx := context.Background()
	kr, err := crypto.NewKeyRing("k1", []byte("01234567890123456789012345678901"))
	if err != nil {
		t.Fatal(err)
	}
	st, err := sqlite.NewStore(ctx, "file:write_review_store?mode=memory&cache=shared", migrations.FS, kr, []byte("write-review-hmac-secret-0123456789"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	biz, err := sql.Open("sqlite", "file:write_review_biz?mode=memory&cache=shared")
	if err != nil {
		t.Fatal(err)
	}
	defer biz.Close()
	if _, err := biz.Exec(`CREATE TABLE orders (order_id TEXT PRIMARY KEY, status TEXT NOT NULL); INSERT INTO orders VALUES ('ord-1', 'pending')`); err != nil {
		t.Fatal(err)
	}
	if err := st.UpsertDatasource(ctx, store.DatasourceRecord{ID: "biz", Name: "Biz", Dialect: "sqlite", Environment: "prod", Status: "connected"},
		store.DatasourceConnection{RawPath: ":memory:"}); err != nil {
		t.Fatal(err)
	}
	dsReg := datasource.NewRegistry(st, datasource.NewNetGuard(nil, true))
	defer dsReg.Close()
	dsReg.RegisterSQLiteDB("biz", biz)
	an, err := sqlast.NewAnalyzer(128, 2)
	if err != nil {
		t.Fatal(err)
	}
	exec := NewSQLWriteExecutor(SQLWriteOptions{Datasources: dsReg, Analyzer: an, Ledger: idempotency.NewSQLiteLedger(st.DB()), Store: st})
	future := time.Now().UTC().Add(time.Hour)
	if err := st.CreateWriteTicket(ctx, store.WriteTicketRecord{
		ID: "bsql_wtk_review_dup", APIID: "add-order", Environment: "prod", MaxEstimatedRows: 50,
		RequestedBy: "author", ApprovedBy: "reviewer", Reason: "test", ExpiresAt: &future,
	}); err != nil {
		t.Fatal(err)
	}
	run := func(orderID, key, ticket string) (ExecutionOutcome, error) {
		return exec.Execute(ctx, ExecutionContext{
			APIID: "add-order", Environment: "prod", Kind: contract.KindSQLWrite, Mode: "consume", DataSourceID: "biz",
			SQL: "INSERT INTO orders (order_id, status) VALUES (:id, 'new')", Params: map[string]any{"id": orderID},
			IdempotencyKey: key, ApprovalTicketID: ticket, MaxRows: 10, TimeoutMs: 3000, ConsumerID: "cons-1",
			Definition: &contract.APIDefinition{API: contract.APIMeta{ID: "add-order", Limits: contract.LimitsConfig{BatchThreshold: 20}}},
		})
	}

	for attempt := 1; attempt <= 2; attempt++ {
		_, err := run("ord-1", "dup-key", "bsql_wtk_review_dup")
		if err == nil {
			t.Fatalf("attempt %d: duplicate insert succeeded", attempt)
		}
		// The statement must have reached SQLite and failed there.
		if be, ok := berr.AsBastionError(err); !ok || be.Code != berr.CodeExecutionFailed || !strings.Contains(be.Cause.Error(), "UNIQUE") {
			t.Fatalf("attempt %d: want the SQLite UNIQUE failure, got %v", attempt, err)
		}
		rec, gErr := st.GetWriteTicket(ctx, "bsql_wtk_review_dup")
		if gErr != nil || rec == nil || rec.ConsumedAt != nil {
			t.Fatalf("attempt %d: ticket not released after a definite failure: %+v %v", attempt, rec, gErr)
		}
	}

	// The response echoes the caller's key, not the internal scoped ledger key.
	out, err := run("ord-2", "fresh-key", "")
	if err != nil {
		t.Fatalf("insert: %v", err)
	}
	got, _ := out.Metadata["idempotencyKey"].(string)
	if got != "fresh-key" || strings.Contains(got, "\x1f") || strings.Contains(got, "cons-1") {
		t.Fatalf("idempotencyKey metadata = %q, want the client key", got)
	}
}
