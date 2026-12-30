package engine

import (
	"context"
	"encoding/json"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/executor"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqlite"
)

type stubKindExecutor struct {
	kind    contract.CapabilityKind
	calls   atomic.Int32
	lastCtx executor.ExecutionContext
	rows    []map[string]any
}

func (s *stubKindExecutor) Kind() contract.CapabilityKind { return s.kind }

func (s *stubKindExecutor) Execute(_ context.Context, execCtx executor.ExecutionContext) (executor.ExecutionOutcome, error) {
	s.calls.Add(1)
	s.lastCtx = execCtx
	return executor.ExecutionOutcome{Rows: s.rows, RowCount: len(s.rows)}, nil
}

func TestFinalizeResponseKeepsCursorWhenRequestedFieldsOmitOrderBy(t *testing.T) {
	svc := &ExecutionService{paramKey: []byte("test-param-hash-key-0123456789")}
	eff := contract.EffectiveContract{
		EffectiveFields: []contract.FieldDef{
			{Name: "id", Type: "INTEGER", Permission: contract.FieldAllowed},
			{Name: "name", Type: "TEXT", Permission: contract.FieldAllowed},
		},
		ExplicitFields: true,
	}
	pg := &contract.PaginationConfig{Mode: "keyset", OrderBy: []contract.OrderBySpec{{Column: "id", Direction: "asc"}}}
	outcome := executor.ExecutionOutcome{
		Rows:      []map[string]any{{"id": int64(1), "name": "a"}, {"id": int64(2), "name": "b"}},
		Truncated: true,
	}
	resp, err := svc.finalizeResponse(outcome, eff, []string{"name"}, 0, pg, &store.ReleaseRecord{ReleaseNo: 1}, "orders", "prod", "trace", false)
	if err != nil {
		t.Fatalf("finalizeResponse: %v", err)
	}
	if resp.Meta.NextCursor == "" {
		t.Fatalf("expected a next cursor even though the response rows omit the orderBy column: %+v", resp.Meta)
	}
	if _, has := resp.Data[0]["id"]; has {
		t.Fatalf("requested fields must still control the response shape: %+v", resp.Data[0])
	}
}

func TestExecuteDebugAppliesDeclaredQuery(t *testing.T) {
	ctx := context.Background()
	kr, _ := crypto.NewKeyRing("k1", []byte("engine-debug-secret-32-bytes!!!!"))
	st, err := sqlite.NewStore(ctx, ":memory:", migrations.FS, kr, []byte("engine-debug-hmac-32-bytes-len!!"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	defer func() { _ = st.Close() }()
	_ = st.UpsertDatasource(ctx, store.DatasourceRecord{ID: "ds-ora", Name: "ORA", Dialect: "oracle", Environment: "dev", Status: "connected"}, store.DatasourceConnection{RawPath: ":memory:"})

	sqlExec := &stubKindExecutor{kind: contract.KindSQLRead, rows: []map[string]any{{"id": 1, "status": "paid"}}}
	pyExec := &stubKindExecutor{kind: contract.KindPythonTransform, rows: []map[string]any{{"id": 1, "status": "paid"}}}
	svc := NewExecutionService(st, executor.NewRegistry(sqlExec, pyExec), nil, nil, []byte("pk"))
	defer func() { _ = svc.Close() }()

	queryCfg := &contract.QueryConfig{
		Filters: []contract.FilterField{{Name: "status", Column: "status", Type: "STRING", Operators: []string{"eq"}}},
		Sort:    &contract.SortConfig{Param: "sort", Columns: map[string]string{"id": "id"}, Default: "-id", MaxKeys: 1},
	}

	sqlDef := contract.APIDefinition{
		API: contract.APIMeta{ID: "dbg-sql", Name: "Debug SQL", Kind: contract.KindSQLRead, Method: "GET", Path: "/dbg-sql", DataSource: "ds-ora", Query: queryCfg},
		SQL: "SELECT id, status FROM orders",
		Fields: []contract.FieldDef{
			{Name: "id", Type: "INTEGER", Permission: contract.FieldAllowed},
			{Name: "status", Type: "TEXT", Permission: contract.FieldAllowed},
		},
	}
	if _, err := svc.ExecuteDebug(ctx, DebugRequest{APIID: "dbg-sql", Environment: "dev", DefinitionOverride: &sqlDef, Params: map[string]any{"status": "paid", "sort": "id"}}); err != nil {
		t.Fatalf("ExecuteDebug sql-read: %v", err)
	}
	if !strings.Contains(sqlExec.lastCtx.SQL, ") bastion_query WHERE status = :__bastion_qf_0_eq ORDER BY id ASC") {
		t.Fatalf("expected oracle declared query wrapper in ExecuteDebug SQL, got: %s", sqlExec.lastCtx.SQL)
	}
	if sqlExec.lastCtx.Params["__bastion_qf_0_eq"] != "paid" {
		t.Fatalf("expected bound filter param, got: %#v", sqlExec.lastCtx.Params)
	}

	pyDef := sqlDef
	pyDef.API.ID = "dbg-py"
	pyDef.API.Kind = contract.KindPythonTransform
	pyDef.API.Python = &contract.PythonTransformConfig{Script: "def transform(rows, params): return rows"}
	if _, err := svc.ExecuteDebug(ctx, DebugRequest{APIID: "dbg-py", Environment: "dev", DefinitionOverride: &pyDef, Params: map[string]any{"status": "paid"}}); err != nil {
		t.Fatalf("ExecuteDebug python-transform: %v", err)
	}
	if !strings.Contains(pyExec.lastCtx.SQL, ") bastion_query WHERE status = :__bastion_qf_0_eq ORDER BY id DESC") {
		t.Fatalf("expected declared query wrapper in ExecuteDebug python-transform, got: %s", pyExec.lastCtx.SQL)
	}

	// Disallowed sort key is rejected before calling the executor.
	before := sqlExec.calls.Load()
	if _, err := svc.ExecuteDebug(ctx, DebugRequest{APIID: "dbg-sql", Environment: "dev", DefinitionOverride: &sqlDef, Params: map[string]any{"sort": "nope"}}); err == nil {
		t.Fatal("expected invalid sort key error")
	}
	if sqlExec.calls.Load() != before {
		t.Fatal("executor must not run when ExecuteDebug query validation fails")
	}
}

func TestExecuteConsumePrechecksBudgetBeforeExecutor(t *testing.T) {
	ctx := context.Background()
	kr, _ := crypto.NewKeyRing("k1", []byte("engine-budget-secret-32-bytes!!!"))
	st, err := sqlite.NewStore(ctx, ":memory:", migrations.FS, kr, []byte("engine-budget-hmac-32-bytes-len!"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	defer func() { _ = st.Close() }()

	sqlExec := &stubKindExecutor{
		kind: contract.KindSQLRead,
		rows: []map[string]any{{"id": 1}, {"id": 2}, {"id": 3}},
	}
	svc := NewExecutionService(st, executor.NewRegistry(sqlExec), nil, nil, []byte("pk"))
	defer func() { _ = svc.Close() }()

	def := contract.APIDefinition{
		API:    contract.APIMeta{ID: "budget-api", Name: "Budget API", Kind: contract.KindSQLRead, Method: "GET", Path: "/budget-api", DataSource: "ds1"},
		SQL:    "SELECT id FROM orders",
		Fields: []contract.FieldDef{{Name: "id", Type: "INTEGER", Permission: contract.FieldAllowed}},
	}
	defJSON, _ := json.Marshal(def)
	_ = st.CreateRelease(ctx, store.ReleaseRecord{APIID: "budget-api", ReleaseNo: 1, Environment: "prod", DefinitionJSON: defJSON, DefinitionHash: "bh1", CreatedBy: "admin"})
	_ = st.UpsertConsumer(ctx, store.ConsumerRecord{ID: "c-budget", Name: "CB", Kind: "agent", Status: "active"})
	_ = st.UpsertBinding(ctx, store.AccessBindingRecord{
		ID: "b-budget", ConsumerID: "c-budget", APIID: "budget-api", Environment: "prod",
		RateLimitPerMin: 100, DailyRowBudget: 3, ApprovedBy: "admin",
	})

	req := ConsumeRequest{
		ConsumerOverride: &store.ConsumerRecord{ID: "c-budget", Status: "active"},
		APIID:            "budget-api",
		Environment:      "prod",
	}
	if _, err := svc.ExecuteConsume(ctx, req); err != nil {
		t.Fatalf("first call within budget failed: %v", err)
	}
	if sqlExec.calls.Load() != 1 {
		t.Fatalf("expected 1 executor call, got %d", sqlExec.calls.Load())
	}

	_, err = svc.ExecuteConsume(ctx, req)
	be, ok := berr.AsBastionError(err)
	if !ok || be.Code != berr.CodeRateLimited || be.HTTPStatus != 429 ||
		be.Details["window"] != "day" || be.Details["budget"] != "rows" {
		t.Fatalf("expected 429 daily row budget error, got %v", err)
	}
	if sqlExec.calls.Load() != 1 {
		t.Fatalf("executor must NOT be called once budget is exhausted, got %d calls", sqlExec.calls.Load())
	}

	if err := svc.FlushInvocations(ctx); err != nil {
		t.Fatalf("FlushInvocations: %v", err)
	}
	invs, err := st.ListInvocationsByTrace(ctx, "", "budget-api", 10)
	if err != nil {
		t.Fatalf("ListInvocations: %v", err)
	}
	var foundDenied bool
	for _, inv := range invs {
		if inv.Outcome == store.OutcomeDenied && inv.ErrorCode == berr.CodeRateLimited {
			foundDenied = true
		}
	}
	if !foundDenied {
		t.Fatalf("expected denied/CodeRateLimited invocation record, got %+v", invs)
	}
}
