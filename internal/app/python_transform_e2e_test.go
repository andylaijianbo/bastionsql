package app_test

import (
	"context"
	"encoding/json"
	"net/http"
	"os/exec"
	"testing"

	configassets "github.com/bastionsql/bastionsql/config"
	adrassets "github.com/bastionsql/bastionsql/docs/adr"
	"github.com/bastionsql/bastionsql/internal/app"
	bconfig "github.com/bastionsql/bastionsql/internal/config"
	"github.com/bastionsql/bastionsql/internal/contract"
	"github.com/bastionsql/bastionsql/internal/demo"
	"github.com/bastionsql/bastionsql/internal/kernel/hash"
	"github.com/bastionsql/bastionsql/internal/store"
	"github.com/bastionsql/bastionsql/internal/store/migrations"
	"github.com/bastionsql/bastionsql/web"
)

// TestPythonTransformServedOverHTTP exercises the full python-transform path on
// an in-process instance: a consume request reads SQLite rows, runs the
// transform in a real Python child process, and returns the transformed rows.
func TestPythonTransformServedOverHTTP(t *testing.T) {
	pythonBin := ""
	for _, candidate := range []string{"python3", "python"} {
		if path, err := exec.LookPath(candidate); err == nil {
			pythonBin = path
			break
		}
	}
	if pythonBin == "" {
		t.Skip("python interpreter not available; skipping python-transform HTTP test")
	}

	ctx := context.Background()
	cfg := bconfig.Config{
		Mode:                   "test",
		Role:                   bconfig.RoleAll,
		ListenAddr:             "127.0.0.1:0",
		StoreDialect:           "sqlite",
		StoreDSN:               "file:python_transform_e2e?mode=memory&cache=shared",
		MasterKeyID:            "k1",
		MasterKey:              "test-master-key-0123456789abcdef",
		AuditHMACKey:           "test-hmac-key-0123456789abcdef",
		ParamHashKey:           "test-param-key-0123456789abcdef",
		AllowPrivateIP:         true,
		PythonTransformEnabled: true,
		PythonBin:              pythonBin,
	}
	rt, err := app.Build(ctx, cfg, app.Assets{
		WebFS:        web.Assets,
		MigrationsFS: migrations.FS,
		ConfigFS:     configassets.FS,
		AdrFS:        adrassets.FS,
	})
	if err != nil {
		t.Fatalf("app.Build: %v", err)
	}
	t.Cleanup(func() { _ = rt.Close() })

	seeded, err := demo.Seed(ctx, rt.Store, rt.Governance)
	if err != nil {
		t.Fatalf("demo.Seed: %v", err)
	}
	t.Cleanup(func() { _ = seeded.BusinessDB.Close() })
	rt.Datasources.RegisterSQLiteDB(seeded.Datasource, seeded.BusinessDB)

	var paid int
	if err := seeded.BusinessDB.QueryRowContext(ctx, `SELECT COUNT(*) FROM orders WHERE status = 'paid'`).Scan(&paid); err != nil {
		t.Fatalf("count paid orders: %v", err)
	}
	if paid == 0 {
		t.Fatal("demo seed contains no paid orders")
	}

	def := contract.APIDefinition{
		API: contract.APIMeta{
			ID: "py-orders", Name: "Python Orders Summary", Kind: contract.KindPythonTransform,
			Toolset: "analytics", Method: "GET", Path: "/analytics/orders-summary",
			DataSource: demo.DemoDatasourceID,
			Limits:     contract.LimitsConfig{TimeoutMs: 3000, MaxRows: 50},
			Python: &contract.PythonTransformConfig{
				Script: "def transform(payload):\n" +
					"    rows = payload.get('rows') or []\n" +
					"    return [{'paid_orders': len(rows), 'order_nos': [r.get('order_no') for r in rows]}]\n",
				TimeoutMs:   3000,
				MaxMemoryMB: 128,
			},
		},
		SQL: `SELECT id, order_no, total_cents FROM orders WHERE status = 'paid' ORDER BY id`,
	}
	defBytes, err := json.Marshal(def)
	if err != nil {
		t.Fatalf("marshal definition: %v", err)
	}
	defHash, err := hash.DefinitionHash(def)
	if err != nil {
		t.Fatalf("definition hash: %v", err)
	}
	if err := rt.Store.UpsertAPI(ctx, store.APIRecord{
		ID: def.API.ID, Name: def.API.Name, OwnerTeam: "analytics", OwnerID: "author", ActiveReleaseNo: 1,
	}); err != nil {
		t.Fatalf("UpsertAPI: %v", err)
	}
	if err := rt.Store.CreateRelease(ctx, store.ReleaseRecord{
		APIID: def.API.ID, ReleaseNo: 1, Environment: "prod", DefinitionJSON: defBytes, DefinitionHash: defHash, CreatedBy: "admin",
	}); err != nil {
		t.Fatalf("CreateRelease: %v", err)
	}
	if err := rt.Store.UpsertBinding(ctx, store.AccessBindingRecord{
		ID: "bind_py_orders", ConsumerID: "demo-ai-assistant", APIID: def.API.ID,
		Environment: "prod", RateLimitPerMin: 120, ApprovedBy: "admin",
	}); err != nil {
		t.Fatalf("UpsertBinding: %v", err)
	}
	if err := rt.HTTPConsumer.ReloadRoutes(ctx); err != nil {
		t.Fatalf("ReloadRoutes: %v", err)
	}

	rr := doReq(t, rt.Router, http.MethodGet, "/svc/analytics/orders-summary?env=prod", demo.DemoConsumerAIToken, nil, nil, nil)
	if rr.Code != http.StatusOK {
		t.Fatalf("python-transform consume expected 200, got %d: %s", rr.Code, rr.Body.String())
	}
	var resp struct {
		Data []map[string]any `json:"data"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode response: %v (%s)", err, rr.Body.String())
	}
	if len(resp.Data) != 1 {
		t.Fatalf("expected one transformed row, got %+v", resp.Data)
	}
	got, ok := resp.Data[0]["paid_orders"].(float64)
	if !ok || int(got) != paid {
		t.Fatalf("transform saw %v paid orders, want %d (body=%s)", resp.Data[0]["paid_orders"], paid, rr.Body.String())
	}
	nos, ok := resp.Data[0]["order_nos"].([]any)
	if !ok || len(nos) != paid {
		t.Fatalf("expected %d order numbers, got %+v", paid, resp.Data[0]["order_nos"])
	}
}
