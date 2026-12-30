package executor_test

import (
	"context"
	"database/sql"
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
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqlite"
)

func TestDefaultStoreTicketVerifierPolicy(t *testing.T) {
	ctx := context.Background()
	kr, err := crypto.NewKeyRing("k1", []byte("01234567890123456789012345678901"))
	if err != nil {
		t.Fatalf("NewKeyRing: %v", err)
	}
	st, err := sqlite.NewStore(ctx, "file:write_ticket_verifier_test?mode=memory&cache=shared", migrations.FS, kr, []byte("write-ticket-hmac-secret-0123456789"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	defer func() { _ = st.Close() }()

	now := time.Now().UTC()
	future, past := now.Add(time.Hour), now.Add(-time.Minute)
	create := func(id, approvedBy string, expiresAt *time.Time) {
		t.Helper()
		if err := st.CreateWriteTicket(ctx, store.WriteTicketRecord{
			ID: id, APIID: "restock", Environment: "prod", MaxEstimatedRows: 10,
			RequestedBy: "author", ApprovedBy: approvedBy, Reason: "test", ExpiresAt: expiresAt,
		}); err != nil {
			t.Fatalf("CreateWriteTicket(%s): %v", id, err)
		}
	}
	requireCode := func(t *testing.T, err error, want string) {
		t.Helper()
		if err == nil {
			t.Fatalf("expected error code %s, got nil", want)
		}
		be, ok := berr.AsBastionError(err)
		if !ok || be.Code != want {
			t.Fatalf("expected error code %s, got %v", want, err)
		}
	}
	verify := executor.DefaultStoreTicketVerifier(st)

	t.Run("invalid ticket prefix is rejected", func(t *testing.T) {
		_, err := verify(ctx, "ticket_without_prefix", "restock", "prod", 5)
		requireCode(t, err, berr.CodeWriteApprovalRequired)
	})
	t.Run("missing ticket is rejected", func(t *testing.T) {
		_, err := verify(ctx, "bsql_wtk_missing", "restock", "prod", 5)
		requireCode(t, err, berr.CodeWriteApprovalRequired)
	})
	t.Run("unapproved ticket is rejected", func(t *testing.T) {
		create("bsql_wtk_unapproved", "", &future)
		_, err := verify(ctx, "bsql_wtk_unapproved", "restock", "prod", 5)
		requireCode(t, err, berr.CodeWriteApprovalRequired)
	})
	t.Run("expired ticket is rejected as forbidden", func(t *testing.T) {
		create("bsql_wtk_expired", "reviewer", &past)
		_, err := verify(ctx, "bsql_wtk_expired", "restock", "prod", 5)
		requireCode(t, err, berr.CodeForbidden)
	})
	t.Run("api or environment mismatch is forbidden", func(t *testing.T) {
		create("bsql_wtk_mismatch", "reviewer", &future)
		_, err := verify(ctx, "bsql_wtk_mismatch", "other-api", "prod", 5)
		requireCode(t, err, berr.CodeForbidden)
		_, err = verify(ctx, "bsql_wtk_mismatch", "restock", "dev", 5)
		requireCode(t, err, berr.CodeForbidden)
	})
	t.Run("row cap is enforced", func(t *testing.T) {
		create("bsql_wtk_rowcap", "reviewer", &future)
		_, err := verify(ctx, "bsql_wtk_rowcap", "restock", "prod", 11)
		requireCode(t, err, berr.CodeWriteApprovalRequired)
	})
	t.Run("approved ticket is accepted once", func(t *testing.T) {
		create("bsql_wtk_approved", "reviewer", &future)
		maxRows, err := verify(ctx, "bsql_wtk_approved", "restock", "prod", 5)
		if err != nil {
			t.Fatalf("first verification failed: %v", err)
		}
		if maxRows != 10 {
			t.Fatalf("expected ticket row limit 10, got %d", maxRows)
		}
		_, err = verify(ctx, "bsql_wtk_approved", "restock", "prod", 5)
		requireCode(t, err, berr.CodeForbidden)
	})
	t.Run("consumed ticket is forbidden", func(t *testing.T) {
		create("bsql_wtk_consumed", "reviewer", &future)
		if err := st.ConsumeWriteTicket(ctx, "bsql_wtk_consumed"); err != nil {
			t.Fatalf("ConsumeWriteTicket: %v", err)
		}
		_, err := verify(ctx, "bsql_wtk_consumed", "restock", "prod", 5)
		requireCode(t, err, berr.CodeForbidden)
	})
}

// TestSQLWriteExecutorDefaultVerifierEnforcesTickets drives the executor
// without a custom VerifyTicket, which is how the application wires it. An
// expired ticket must be rejected as forbidden before the statement runs, and
// an approved ticket must authorize exactly one execution.
func TestSQLWriteExecutorDefaultVerifierEnforcesTickets(t *testing.T) {
	ctx := context.Background()
	kr, err := crypto.NewKeyRing("k1", []byte("01234567890123456789012345678901"))
	if err != nil {
		t.Fatalf("NewKeyRing: %v", err)
	}
	st, err := sqlite.NewStore(ctx, "file:write_ticket_exec_test?mode=memory&cache=shared", migrations.FS, kr, []byte("write-ticket-exec-hmac-0123456789"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	defer func() { _ = st.Close() }()

	bizDB, err := sql.Open("sqlite", "file:write_ticket_exec_biz?mode=memory&cache=shared")
	if err != nil {
		t.Fatalf("open business db: %v", err)
	}
	defer func() { _ = bizDB.Close() }()
	if _, err := bizDB.Exec(`CREATE TABLE orders (order_id TEXT PRIMARY KEY, status TEXT NOT NULL);
		INSERT INTO orders VALUES ('ord-1', 'pending'), ('ord-2', 'pending');`); err != nil {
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

	now := time.Now().UTC()
	future, past := now.Add(time.Hour), now.Add(-time.Minute)
	createTicket := func(id string, expiresAt *time.Time) {
		t.Helper()
		if err := st.CreateWriteTicket(ctx, store.WriteTicketRecord{
			ID: id, APIID: "ship-orders", Environment: "prod", MaxEstimatedRows: 50,
			RequestedBy: "author", ApprovedBy: "reviewer", Reason: "test", ExpiresAt: expiresAt,
		}); err != nil {
			t.Fatalf("CreateWriteTicket(%s): %v", id, err)
		}
	}
	// An UPDATE without WHERE is estimated at 10 rows on sqlite, above the
	// batch threshold of 1, so the statement needs an approval ticket.
	run := func(idemKey, ticketID string) (executor.ExecutionOutcome, error) {
		return exec.Execute(ctx, executor.ExecutionContext{
			APIID: "ship-orders", Environment: "prod", Kind: contract.KindSQLWrite, Mode: "consume",
			DataSourceID: "biz", SQL: "UPDATE orders SET status = :status", Params: map[string]any{"status": "shipped"},
			IdempotencyKey: idemKey, ApprovalTicketID: ticketID, MaxRows: 10, TimeoutMs: 3000,
			Definition: &contract.APIDefinition{API: contract.APIMeta{ID: "ship-orders", Limits: contract.LimitsConfig{BatchThreshold: 1}}},
		})
	}
	shipped := func() int {
		t.Helper()
		var n int
		if err := bizDB.QueryRow(`SELECT COUNT(*) FROM orders WHERE status = 'shipped'`).Scan(&n); err != nil {
			t.Fatalf("count shipped: %v", err)
		}
		return n
	}

	if _, err := run("k-no-ticket", ""); err == nil {
		t.Fatalf("expected a write above the batch threshold without a ticket to be rejected")
	} else if be, ok := berr.AsBastionError(err); !ok || be.Code != berr.CodeWriteApprovalRequired {
		t.Fatalf("no ticket: want %s, got %v", berr.CodeWriteApprovalRequired, err)
	}

	createTicket("bsql_wtk_exec_expired", &past)
	if _, err := run("k-expired", "bsql_wtk_exec_expired"); err == nil {
		t.Fatalf("expected an expired ticket to be rejected")
	} else if be, ok := berr.AsBastionError(err); !ok || be.Code != berr.CodeForbidden || be.HTTPStatus != 403 {
		t.Fatalf("expired ticket: want %s (403), got %v", berr.CodeForbidden, err)
	}
	if n := shipped(); n != 0 {
		t.Fatalf("rejected writes must not change data, %d row(s) shipped", n)
	}

	createTicket("bsql_wtk_exec_ok", &future)
	out, err := run("k-ok", "bsql_wtk_exec_ok")
	if err != nil {
		t.Fatalf("approved ticket should authorize the write: %v", err)
	}
	if out.RowCount != 2 || shipped() != 2 {
		t.Fatalf("expected 2 rows shipped, outcome=%+v shipped=%d", out, shipped())
	}
	if rec, err := st.GetWriteTicket(ctx, "bsql_wtk_exec_ok"); err != nil || rec == nil || rec.ConsumedAt == nil {
		t.Fatalf("ticket should be consumed after use, rec=%+v err=%v", rec, err)
	}
	if _, err := run("k-replay", "bsql_wtk_exec_ok"); err == nil {
		t.Fatalf("expected a consumed ticket to be rejected on reuse")
	} else if be, ok := berr.AsBastionError(err); !ok || be.Code != berr.CodeForbidden {
		t.Fatalf("consumed ticket: want %s, got %v", berr.CodeForbidden, err)
	}
}

// TestSQLWriteExecutorTicketAuthorizesWhereFilteredWrite covers the sqlite
// row-count heuristic, which reports an estimate of 1 for any WHERE-filtered
// write. A ticket issued for such an API must still authorize the write when
// the statement actually changes more rows than the estimate and the batch
// threshold; the executor enforces the ticket's own row bound instead.
func TestSQLWriteExecutorTicketAuthorizesWhereFilteredWrite(t *testing.T) {
	ctx := context.Background()
	kr, err := crypto.NewKeyRing("k1", []byte("01234567890123456789012345678901"))
	if err != nil {
		t.Fatalf("NewKeyRing: %v", err)
	}
	st, err := sqlite.NewStore(ctx, "file:write_ticket_where_test?mode=memory&cache=shared", migrations.FS, kr, []byte("write-ticket-where-hmac-0123456789"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	defer func() { _ = st.Close() }()

	bizDB, err := sql.Open("sqlite", "file:write_ticket_where_biz?mode=memory&cache=shared")
	if err != nil {
		t.Fatalf("open business db: %v", err)
	}
	defer func() { _ = bizDB.Close() }()
	if _, err := bizDB.Exec(`CREATE TABLE orders (order_id TEXT PRIMARY KEY, status TEXT NOT NULL);
		INSERT INTO orders VALUES ('ord-1', 'pending'), ('ord-2', 'pending'), ('ord-3', 'pending');`); err != nil {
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
	run := func(idemKey, ticketID string) (executor.ExecutionOutcome, error) {
		return exec.Execute(ctx, executor.ExecutionContext{
			APIID: "ship-pending", Environment: "prod", Kind: contract.KindSQLWrite, Mode: "consume",
			DataSourceID: "biz", SQL: "UPDATE orders SET status = :status WHERE status = :from", Params: map[string]any{"status": "shipped", "from": "pending"},
			IdempotencyKey: idemKey, ApprovalTicketID: ticketID, MaxRows: 10, TimeoutMs: 3000,
			Definition: &contract.APIDefinition{API: contract.APIMeta{ID: "ship-pending", Limits: contract.LimitsConfig{BatchThreshold: 1}}},
		})
	}
	shipped := func() int {
		t.Helper()
		var n int
		if err := bizDB.QueryRow(`SELECT COUNT(*) FROM orders WHERE status = 'shipped'`).Scan(&n); err != nil {
			t.Fatalf("count shipped: %v", err)
		}
		return n
	}

	// Without a ticket the write overshoots the threshold of 1 and must roll back.
	if _, err := run("k-where-no-ticket", ""); err == nil {
		t.Fatalf("expected a WHERE write affecting 3 rows to exceed the threshold of 1 without a ticket")
	}
	if n := shipped(); n != 0 {
		t.Fatalf("rolled-back write must not change data, %d row(s) shipped", n)
	}

	exp := time.Now().UTC().Add(time.Hour)
	if err := st.CreateWriteTicket(ctx, store.WriteTicketRecord{
		ID: "bsql_wtk_where_ok", APIID: "ship-pending", Environment: "prod", MaxEstimatedRows: 50,
		RequestedBy: "author", ApprovedBy: "reviewer", Reason: "test", ExpiresAt: &exp,
	}); err != nil {
		t.Fatalf("CreateWriteTicket: %v", err)
	}
	dry, err := exec.Execute(ctx, executor.ExecutionContext{
		APIID: "ship-pending", Environment: "prod", Kind: contract.KindSQLWrite, Mode: "dry-run",
		DataSourceID: "biz", SQL: "UPDATE orders SET status = :status WHERE status = :from", Params: map[string]any{"status": "shipped", "from": "pending"},
		IdempotencyKey: "k-where-dry", MaxRows: 10, TimeoutMs: 3000,
		Definition: &contract.APIDefinition{API: contract.APIMeta{ID: "ship-pending", Limits: contract.LimitsConfig{BatchThreshold: 1}}},
	})
	if err != nil {
		t.Fatalf("dry run: %v", err)
	}
	if n := shipped(); n != 0 {
		t.Fatalf("dry run must not change data, %d row(s) shipped", n)
	}
	_ = dry
	out, err := run("k-where-ticket", "bsql_wtk_where_ok")
	if err != nil {
		t.Fatalf("approved ticket should authorize a WHERE write whose estimate is 1: %v", err)
	}
	if out.RowCount != 3 || shipped() != 3 {
		t.Fatalf("expected 3 rows shipped, outcome=%+v shipped=%d", out, shipped())
	}
	if rec, err := st.GetWriteTicket(ctx, "bsql_wtk_where_ok"); err != nil || rec == nil || rec.ConsumedAt == nil {
		t.Fatalf("ticket should be consumed after use, rec=%+v err=%v", rec, err)
	}
}
