package engine

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/executor"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqlite"
)

func TestExecuteConsumeCountsRateLimitRejectionsPerDatasource(t *testing.T) {
	ctx := context.Background()
	kr, _ := crypto.NewKeyRing("k1", []byte("engine-rlmet-secret-32-bytes!!!!"))
	st, err := sqlite.NewStore(ctx, ":memory:", migrations.FS, kr, []byte("engine-rlmet-hmac-32-bytes-len!!"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	defer func() { _ = st.Close() }()
	sqlExec := &stubKindExecutor{kind: contract.KindSQLRead, rows: []map[string]any{{"id": 1}, {"id": 2}}}
	svc := NewExecutionService(st, executor.NewRegistry(sqlExec), nil, nil, []byte("pk"))
	defer func() { _ = svc.Close() }()

	_ = st.UpsertConsumer(ctx, store.ConsumerRecord{ID: "c-rl", Name: "RL", Kind: "agent", Status: "active"})
	for _, api := range []struct {
		id, ds  string
		binding store.AccessBindingRecord
	}{
		// Request rate: the second call in the minute is refused.
		{"rate-api", "ds-rate", store.AccessBindingRecord{RateLimitPerMin: 1}},
		// Row budget: the first call spends it, the second fails the precheck.
		{"budget-api", "ds-budget", store.AccessBindingRecord{RateLimitPerMin: 100, DailyRowBudget: 2}},
	} {
		def := contract.APIDefinition{
			API:    contract.APIMeta{ID: api.id, Name: api.id, Kind: contract.KindSQLRead, Method: "GET", Path: "/" + api.id, DataSource: api.ds},
			SQL:    "SELECT id FROM orders",
			Fields: []contract.FieldDef{{Name: "id", Type: "INTEGER", Permission: contract.FieldAllowed}},
		}
		defJSON, _ := json.Marshal(def)
		_ = st.CreateRelease(ctx, store.ReleaseRecord{APIID: api.id, ReleaseNo: 1, Environment: "prod", DefinitionJSON: defJSON, DefinitionHash: "h-" + api.id, CreatedBy: "admin"})
		b := api.binding
		b.ID, b.ConsumerID, b.APIID, b.Environment, b.ApprovedBy = "b-"+api.id, "c-rl", api.id, "prod", "admin"
		_ = st.UpsertBinding(ctx, b)

		req := ConsumeRequest{ConsumerOverride: &store.ConsumerRecord{ID: "c-rl", Status: "active"}, APIID: api.id, Environment: "prod"}
		if _, err := svc.ExecuteConsume(ctx, req); err != nil {
			t.Fatalf("%s first call: %v", api.id, err)
		}
		_, err := svc.ExecuteConsume(ctx, req)
		if be, ok := berr.AsBastionError(err); !ok || be.Code != berr.CodeRateLimited {
			t.Fatalf("%s second call: want rate limited, got %v", api.id, err)
		}
	}

	got := svc.DatasourceRateLimitRejections()
	if len(got) != 2 || got["ds-rate"] != 1 || got["ds-budget"] != 1 {
		t.Fatalf("DatasourceRateLimitRejections = %v", got)
	}
}

func TestReleaseDatasourceFallsBackToStoredDefinition(t *testing.T) {
	def := contract.APIDefinition{
		API: contract.APIMeta{ID: "x", Name: "x", Kind: contract.KindSQLRead, Method: "GET", Path: "/x", DataSource: "ds-x"},
		SQL: "SELECT 1",
	}
	defJSON, _ := json.Marshal(def)
	if got := releaseDatasource("x", &store.ReleaseRecord{APIID: "x", DefinitionJSON: defJSON}, nil); got != "ds-x" {
		t.Fatalf("releaseDatasource = %q, want ds-x", got)
	}
	if got := releaseDatasource("x", nil, nil); got != "" {
		t.Fatalf("releaseDatasource(nil) = %q", got)
	}
}
