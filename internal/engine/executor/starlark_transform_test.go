package executor_test

import (
	"context"
	"database/sql"
	"testing"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/datasource"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/executor"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/starlarktransform"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/sqlast"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqlite"
)

func TestStarlarkTransformExecutorRunsSQLThenTransform(t *testing.T) {
	ctx := context.Background()
	kr, _ := crypto.NewKeyRing("k1", []byte("test-secret-key-32-bytes-minimum"))
	st, err := sqlite.NewStore(ctx, ":memory:", migrations.FS, kr, []byte("test-hmac-key-32-bytes-minimum!!"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	defer func() { _ = st.Close() }()
	an, err := sqlast.NewAnalyzer(128, 2)
	if err != nil {
		t.Fatalf("NewAnalyzer: %v", err)
	}
	guard := datasource.NewNetGuard(nil, true)
	dsReg := datasource.NewRegistry(st, guard)
	defer func() { _ = dsReg.Close() }()

	bizDB, err := sql.Open("sqlite", "file:sltransform_biz?mode=memory&cache=shared")
	if err != nil {
		t.Fatalf("open sqlite biz: %v", err)
	}
	defer func() { _ = bizDB.Close() }()
	if _, err := bizDB.Exec(`CREATE TABLE orders (id TEXT PRIMARY KEY, amount REAL NOT NULL);
		INSERT INTO orders VALUES ('a', 10), ('b', 20);`); err != nil {
		t.Fatalf("seed: %v", err)
	}
	if err := st.UpsertDatasource(ctx, store.DatasourceRecord{
		ID: "biz", Name: "Biz", Dialect: "sqlite", Environment: "prod", Status: "connected",
	}, store.DatasourceConnection{RawPath: ":memory:"}); err != nil {
		t.Fatalf("UpsertDatasource: %v", err)
	}
	dsReg.RegisterSQLiteDB("biz", bizDB)

	ex := executor.NewStarlarkTransformExecutor(executor.NewSQLReadExecutor(dsReg, an), starlarktransform.NewRunner())
	sl := &contract.StarlarkTransformConfig{
		Script:    "def transform(p): return [{'id': r['id'], 'doubled': r['amount'] * 2} for r in p['rows']]",
		TimeoutMs: int((2 * time.Second).Milliseconds()),
		MaxSteps:  10_000,
	}
	def := &contract.APIDefinition{API: contract.APIMeta{ID: "sl_orders", Kind: contract.KindStarlarkTransform, Starlark: sl}}

	req := executor.ExecutionContext{
		APIID: "sl_orders", Environment: "prod", Kind: contract.KindStarlarkTransform, DataSourceID: "biz",
		SQL: "SELECT id, amount FROM orders ORDER BY id ASC", MaxRows: 10, TimeoutMs: 3000, Definition: def,
	}
	out, err := ex.Execute(ctx, req)
	if err != nil {
		t.Fatalf("Execute: %v", err)
	}
	if out.RowCount != 2 || out.Rows[0]["doubled"] != float64(20) || out.Metadata["transform"] != "starlark" || out.Metadata["inputRows"] != 2 {
		t.Fatalf("unexpected outcome: %+v", out)
	}

	// Rejects non-read SQL before transform runs.
	bad := req
	bad.SQL = "DELETE FROM orders"
	if _, err := ex.Execute(ctx, bad); err == nil {
		t.Fatal("expected SQL guardrail rejection")
	}

	// Truncates transformed output when exceeding maxRows.
	req.MaxRows = 1
	out, err = ex.Execute(ctx, req)
	if err != nil || out.RowCount != 1 || !out.Truncated {
		t.Fatalf("expected truncated output of 1 row, got %+v (err=%v)", out, err)
	}
}

func TestStarlarkTransformExecutorRequiresRunner(t *testing.T) {
	ex := executor.NewStarlarkTransformExecutor(nil, nil)
	if _, err := ex.Execute(context.Background(), executor.ExecutionContext{Kind: contract.KindStarlarkTransform}); err == nil {
		t.Fatal("expected error when runner is nil")
	}
}
