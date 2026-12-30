package executor_test

import (
	"context"
	"database/sql"
	"testing"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/datasource"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/executor"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/pythonsandbox"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/sqlast"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqlite"
)

type stubRunner struct {
	gotPayload map[string]any
	gotTimeout time.Duration
	result     pythonsandbox.Result
	err        error
}

func (s *stubRunner) Transform(_ context.Context, _ string, payload any, timeout time.Duration, _ int) (pythonsandbox.Result, error) {
	s.gotPayload, _ = payload.(map[string]any)
	s.gotTimeout = timeout
	return s.result, s.err
}

func TestPythonTransformExecutorRunsSQLThenSandbox(t *testing.T) {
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

	bizDB, err := sql.Open("sqlite", "file:pytransform_biz?mode=memory&cache=shared")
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

	runner := &stubRunner{result: pythonsandbox.Result{Rows: []map[string]any{{"id": "a", "amount": 100.0}}}}
	ex := executor.NewPythonTransformExecutor(executor.NewSQLReadExecutor(dsReg, an), runner)
	py := &contract.PythonTransformConfig{Script: "def transform(p): return p['rows']", TimeoutMs: 2500}
	def := &contract.APIDefinition{API: contract.APIMeta{ID: "py_orders", Kind: contract.KindPythonTransform, Python: py}}

	req := executor.ExecutionContext{
		APIID: "py_orders", Environment: "prod", Kind: contract.KindPythonTransform, DataSourceID: "biz",
		SQL: "SELECT id, amount FROM orders ORDER BY id ASC", MaxRows: 10, TimeoutMs: 3000, Definition: def,
	}
	for _, sqlText := range []string{"DELETE FROM orders", "SELECT id FROM orders WHERE id = :id"} {
		invalid := req
		invalid.SQL = sqlText
		if _, err := ex.Execute(ctx, invalid); err == nil || runner.gotPayload != nil {
			t.Fatalf("unsafe or unbound input reached sandbox: %s, %v", sqlText, err)
		}
	}
	out, err := ex.Execute(ctx, req)
	if err != nil {
		t.Fatalf("Execute: %v", err)
	}
	if runner.gotTimeout != 2500*time.Millisecond {
		t.Fatalf("expected python.timeoutMs to win, got %s", runner.gotTimeout)
	}
	if rows, _ := runner.gotPayload["rows"].([]map[string]any); len(rows) != 2 {
		t.Fatalf("expected two SQL rows in the sandbox payload, got %#v", runner.gotPayload["rows"])
	}
	if out.RowCount != 1 || out.Rows[0]["id"] != "a" || out.Metadata["transform"] != "python" {
		t.Fatalf("unexpected outcome: %+v", out)
	}
	py.TimeoutMs = 0
	req.Mode = "debug"
	req.TimeoutMs = -1
	req.MaxRows = 1
	runner.result.Rows = append(runner.result.Rows, map[string]any{"id": "b"})
	out, err = ex.Execute(ctx, req)
	if err != nil || runner.gotTimeout != contract.DefaultTimeoutMs*time.Millisecond || runner.gotPayload["truncated"] != true || out.Metadata["inputRows"] != 1 || out.RowCount != 1 || !out.Truncated {
		t.Fatalf("read or transform limits lost: %+v, %v, %v, %v", out, err, runner.gotPayload, runner.gotTimeout)
	}
	req.SQL = "SELECT id FROM orders WHERE id = :id"
	req.Params = map[string]any{"id": nil}
	out, err = ex.Execute(ctx, req)
	if err != nil || runner.gotPayload["truncated"] != false || out.Metadata["inputRows"] != 0 || !out.Truncated {
		t.Fatalf("explicit null binding or transform truncation: %+v, %v", out, err)
	}
}

func TestPythonTransformExecutorRequiresSandbox(t *testing.T) {
	ex := executor.NewPythonTransformExecutor(nil, nil)
	_, err := ex.Execute(context.Background(), executor.ExecutionContext{Kind: contract.KindPythonTransform})
	if err == nil {
		t.Fatalf("expected an error when the sandbox is not configured")
	}
}
