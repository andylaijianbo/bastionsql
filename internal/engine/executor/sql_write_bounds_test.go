package executor_test

import (
	"context"
	"database/sql"
	"fmt"
	"strings"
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

type writeBoundsEnv struct {
	st    *sqlite.Store
	bizDB *sql.DB
	exec  *executor.SQLWriteExecutor
}

func newWriteBoundsEnv(t *testing.T, seedSQL string) *writeBoundsEnv {
	t.Helper()
	ctx := context.Background()
	kr, err := crypto.NewKeyRing("k1", []byte("01234567890123456789012345678901"))
	if err != nil {
		t.Fatalf("NewKeyRing: %v", err)
	}
	dsn := fmt.Sprintf("file:wb_meta_%d?mode=memory&cache=shared", time.Now().UnixNano())
	st, err := sqlite.NewStore(ctx, dsn, migrations.FS, kr, []byte("write-bounds-hmac-0123456789"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	bdsn := fmt.Sprintf("file:wb_biz_%d?mode=memory&cache=shared", time.Now().UnixNano())
	bizDB, err := sql.Open("sqlite", bdsn)
	if err != nil {
		t.Fatalf("open business db: %v", err)
	}
	bizDB.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = bizDB.Close() })
	if _, err := bizDB.Exec(seedSQL); err != nil {
		t.Fatalf("seed business db: %v", err)
	}
	if err := st.UpsertDatasource(ctx, store.DatasourceRecord{
		ID: "biz", Name: "Biz", Dialect: "sqlite", Environment: "prod", Status: "connected",
	}, store.DatasourceConnection{RawPath: ":memory:"}); err != nil {
		t.Fatalf("UpsertDatasource: %v", err)
	}
	dsReg := datasource.NewRegistry(st, datasource.NewNetGuard([]string{"127.0.0.1", "localhost"}, true))
	t.Cleanup(func() { _ = dsReg.Close() })
	dsReg.RegisterSQLiteDB("biz", bizDB)
	an, err := sqlast.NewAnalyzer(128, 2)
	if err != nil {
		t.Fatalf("NewAnalyzer: %v", err)
	}
	exec := executor.NewSQLWriteExecutor(executor.SQLWriteOptions{
		Datasources: dsReg, Analyzer: an, Ledger: idempotency.NewSQLiteLedger(st.DB()), Store: st,
	})
	return &writeBoundsEnv{st: st, bizDB: bizDB, exec: exec}
}

func (w *writeBoundsEnv) run(apiID, sqlStr, idemKey, ticketID string, timeoutMs int, consumerID, actorID string, params map[string]any) (executor.ExecutionOutcome, error) {
	if params == nil {
		params = map[string]any{}
	}
	return w.exec.Execute(context.Background(), executor.ExecutionContext{
		APIID: apiID, Environment: "prod", Kind: contract.KindSQLWrite, Mode: "consume",
		DataSourceID: "biz", SQL: sqlStr, Params: params,
		IdempotencyKey: idemKey, ApprovalTicketID: ticketID, MaxRows: 500, TimeoutMs: timeoutMs,
		ConsumerID: consumerID, ActorID: actorID,
		Definition: &contract.APIDefinition{API: contract.APIMeta{ID: apiID, Limits: contract.LimitsConfig{BatchThreshold: 100}}},
	})
}

func TestSQLWriteApprovalTicketRowCapIsHardLimitAndReusableOnRollback(t *testing.T) {
	ctx := context.Background()
	seed := "CREATE TABLE orders(id INTEGER PRIMARY KEY, status TEXT NOT NULL);"
	for i := 1; i <= 50; i++ {
		seed += fmt.Sprintf("INSERT INTO orders VALUES (%d, 'pending');", i)
	}
	w := newWriteBoundsEnv(t, seed)
	exp := time.Now().UTC().Add(time.Hour)
	if err := w.st.CreateWriteTicket(ctx, store.WriteTicketRecord{
		ID: "bsql_wtk_cap10", APIID: "bulk-orders", Environment: "prod", MaxEstimatedRows: 10,
		RequestedBy: "author", ApprovedBy: "reviewer", Reason: "cap test", ExpiresAt: &exp,
	}); err != nil {
		t.Fatalf("CreateWriteTicket: %v", err)
	}

	// Ticket authorizes 10 rows while batch threshold is 100. Estimate on SQLite
	// is 1, so the verifier accepts the ticket; the 50-row actual write MUST roll
	// back rather than committing up to the 100-row batch threshold.
	_, err := w.run("bulk-orders", "UPDATE orders SET status = 'shipped' WHERE status = 'pending'", "cap-k1", "bsql_wtk_cap10", 3000, "cons_1", "", nil)
	if err == nil {
		t.Fatal("50-row write succeeded on a 10-row approval ticket")
	}
	var shipped int
	if err := w.bizDB.QueryRow("SELECT COUNT(*) FROM orders WHERE status = 'shipped'").Scan(&shipped); err != nil {
		t.Fatal(err)
	}
	if shipped != 0 {
		t.Fatalf("oversized write was not rolled back: %d rows shipped", shipped)
	}

	// The write provably rolled back (nothing took effect), so the ticket must NOT
	// stay burned: a narrower write within the 10-row limit with the same ticket succeeds.
	out, err := w.run("bulk-orders", "UPDATE orders SET status = 'shipped' WHERE status = 'pending' AND id <= :maxId", "cap-k2", "bsql_wtk_cap10", 3000, "cons_1", "", map[string]any{"maxId": 5})
	if err != nil {
		t.Fatalf("retry after clean rollback with same ticket failed: %v (initial err=%v)", err, err)
	}
	if out.RowCount != 5 {
		t.Fatalf("expected 5 rows shipped on retry, got %d", out.RowCount)
	}
}

func TestSQLWriteIdempotencyKeyValidationAndInjectiveNamespace(t *testing.T) {
	w := newWriteBoundsEnv(t, "CREATE TABLE counters(id TEXT PRIMARY KEY, n INTEGER NOT NULL); INSERT INTO counters VALUES ('c', 0);")

	for _, badKey := range []string{strings.Repeat("k", 300), "bad\nkey", "bad\x00key"} {
		_, err := w.run("bump", "UPDATE counters SET n = n + 1 WHERE id = 'c'", badKey, "", 3000, "cons_1", "", nil)
		if err == nil {
			t.Fatalf("expected invalid idempotency key rejection for %q", badKey)
		}
		if be, ok := berr.AsBastionError(err); !ok || be.Code != berr.CodeValidationFailed {
			t.Fatalf("expected BASTION_VALIDATION_FAILED for invalid key, got %v", err)
		}
	}

	// ("c1", actor "acct_bob") and consumer ("c1/acct_bob", no actor) used to produce
	// identical CallerPrincipal() = "c1/acct_bob" and collide in the ledger.
	_, err := w.run("bump", "UPDATE counters SET n = n + 1 WHERE id = 'c'", "shared-k", "", 3000, "c1", "acct_bob", nil)
	if err != nil {
		t.Fatalf("first principal write failed: %v", err)
	}
	out2, err := w.run("bump", "UPDATE counters SET n = n + 1 WHERE id = 'c'", "shared-k", "", 3000, "c1/acct_bob", "", nil)
	if err != nil {
		t.Fatalf("second principal write failed: %v", err)
	}
	if out2.Metadata["replayed"] == true {
		t.Fatal("distinct (consumer, actor) pairs collided onto one idempotency record")
	}
	var n int
	if err := w.bizDB.QueryRow("SELECT n FROM counters WHERE id = 'c'").Scan(&n); err != nil {
		t.Fatal(err)
	}
	if n != 2 {
		t.Fatalf("counter = %d, want 2 independent writes", n)
	}
}

func TestSQLWriteLeaseTTLCoversWriteTimeout(t *testing.T) {
	w := newWriteBoundsEnv(t, "CREATE TABLE counters(id TEXT PRIMARY KEY, n INTEGER NOT NULL); INSERT INTO counters VALUES ('c', 0);")
	if _, err := w.run("bump", "UPDATE counters SET n = n + 1 WHERE id = 'c'", "lease-key", "", 60000, "cons_1", "", nil); err != nil {
		t.Fatalf("write failed: %v", err)
	}
	var expRaw, creRaw any
	if err := w.st.DB().QueryRow(`SELECT lease_expires_at, created_at FROM write_idempotency ORDER BY rowid DESC LIMIT 1`).Scan(&expRaw, &creRaw); err != nil {
		t.Fatalf("read idempotency lease: %v", err)
	}
	expT, ok1 := anyToTime(expRaw)
	creT, ok2 := anyToTime(creRaw)
	if !ok1 || !ok2 {
		t.Fatalf("unparseable timestamps %v (%T), %v (%T)", expRaw, expRaw, creRaw, creRaw)
	}
	if d := expT.Sub(creT); d < 80*time.Second {
		t.Fatalf("lease TTL = %v for a 60s-timeout write; must outlive write timeout (default 30s expires mid-write)", d)
	}
}

func anyToTime(v any) (time.Time, bool) {
	switch x := v.(type) {
	case time.Time:
		return x, true
	case []byte:
		return parseTimeStr(string(x))
	case string:
		return parseTimeStr(x)
	}
	return time.Time{}, false
}

func parseTimeStr(s string) (time.Time, bool) {
	for _, layout := range []string{time.RFC3339Nano, "2006-01-02 15:04:05.999999999-07:00", "2006-01-02 15:04:05.999999999Z07:00", "2006-01-02 15:04:05.999999999"} {
		if ts, err := time.Parse(layout, s); err == nil {
			return ts, true
		}
	}
	return time.Time{}, false
}
