package app_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"testing"

	configassets "github.com/andylaijianbo/bastionsql/v2/config"
	adrassets "github.com/andylaijianbo/bastionsql/v2/docs/adr"
	"github.com/andylaijianbo/bastionsql/v2/internal/app"
	bconfig "github.com/andylaijianbo/bastionsql/v2/internal/config"
	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/demo"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/hash"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/v2/web"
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
		PythonAllowLocal:       true,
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
	t.Cleanup(func() { _ = seeded.Close() })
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
	if err := rt.ExecService.Catalog().Reload(ctx); err != nil {
		t.Fatalf("Reload catalog: %v", err)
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

func setupTransformApp(t *testing.T, dsn string, mutateCfg func(*bconfig.Config)) (*app.App, *demo.SeededInfo) {
	t.Helper()
	ctx := context.Background()
	cfg := bconfig.Config{
		Mode:           "test",
		Role:           bconfig.RoleAll,
		ListenAddr:     "127.0.0.1:0",
		StoreDialect:   "sqlite",
		StoreDSN:       dsn,
		MasterKeyID:    "k1",
		MasterKey:      "test-master-key-0123456789abcdef",
		AuditHMACKey:   "test-hmac-key-0123456789abcdef",
		ParamHashKey:   "test-param-key-0123456789abcdef",
		AllowPrivateIP: true,
	}
	if mutateCfg != nil {
		mutateCfg(&cfg)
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
	t.Cleanup(func() { _ = seeded.Close() })
	rt.Datasources.RegisterSQLiteDB(seeded.Datasource, seeded.BusinessDB)
	return rt, seeded
}

func publishTransformAPI(t *testing.T, rt *app.App, def contract.APIDefinition, bindingID string) {
	t.Helper()
	ctx := context.Background()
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
		ID: bindingID, ConsumerID: "demo-ai-assistant", APIID: def.API.ID,
		Environment: "prod", RateLimitPerMin: 120, ApprovedBy: "admin",
	}); err != nil {
		t.Fatalf("UpsertBinding: %v", err)
	}
	if err := rt.ExecService.Catalog().Reload(ctx); err != nil {
		t.Fatalf("Reload catalog: %v", err)
	}
}

func TestPythonTransformSidecarMode(t *testing.T) {
	var gotAuth string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`[{"via":"sidecar"}]`))
	}))
	defer srv.Close()

	rt, _ := setupTransformApp(t, "file:python_sidecar_e2e?mode=memory&cache=shared", func(cfg *bconfig.Config) {
		cfg.PythonSidecarURL = srv.URL
		cfg.PythonSidecarToken = "sidecar-tok"
	})
	publishTransformAPI(t, rt, contract.APIDefinition{
		API: contract.APIMeta{
			ID: "py-sidecar", Name: "Python Sidecar", Kind: contract.KindPythonTransform,
			Toolset: "analytics", Method: "GET", Path: "/analytics/sidecar",
			DataSource: demo.DemoDatasourceID,
			Limits:     contract.LimitsConfig{TimeoutMs: 3000, MaxRows: 50},
			Python:     &contract.PythonTransformConfig{Script: "def transform(p): return []"},
		},
		SQL: `SELECT id FROM orders LIMIT 5`,
	}, "bind_py_sidecar")

	rr := doReq(t, rt.Router, http.MethodGet, "/svc/analytics/sidecar?env=prod", demo.DemoConsumerAIToken, nil, nil, nil)
	if rr.Code != http.StatusOK {
		t.Fatalf("sidecar consume expected 200, got %d: %s", rr.Code, rr.Body.String())
	}
	if gotAuth != "Bearer sidecar-tok" {
		t.Fatalf("expected bearer token on sidecar request, got %q", gotAuth)
	}
	var resp struct {
		Data []map[string]any `json:"data"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if len(resp.Data) != 1 || resp.Data[0]["via"] != "sidecar" {
		t.Fatalf("unexpected sidecar response: %+v", resp.Data)
	}
}

func TestPythonTransformFailsClosedWithoutAllowLocalOrSidecar(t *testing.T) {
	rt, _ := setupTransformApp(t, "file:python_fail_closed_e2e?mode=memory&cache=shared", func(cfg *bconfig.Config) {
		cfg.PythonTransformEnabled = true
		cfg.PythonAllowLocal = false
	})
	publishTransformAPI(t, rt, contract.APIDefinition{
		API: contract.APIMeta{
			ID: "py-disabled", Name: "Python Disabled", Kind: contract.KindPythonTransform,
			Toolset: "analytics", Method: "GET", Path: "/analytics/disabled",
			DataSource: demo.DemoDatasourceID,
			Limits:     contract.LimitsConfig{TimeoutMs: 3000, MaxRows: 50},
			Python:     &contract.PythonTransformConfig{Script: "def transform(p): return []"},
		},
		SQL: `SELECT id FROM orders LIMIT 5`,
	}, "bind_py_disabled")

	rr := doReq(t, rt.Router, http.MethodGet, "/svc/analytics/disabled?env=prod", demo.DemoConsumerAIToken, nil, nil, nil)
	if rr.Code == http.StatusOK {
		t.Fatalf("expected fail-closed non-200 when PythonAllowLocal is false and sidecar unset, got 200: %s", rr.Body.String())
	}
}

func TestStarlarkTransformServedOverHTTPByDefault(t *testing.T) {
	rt, seeded := setupTransformApp(t, "file:starlark_e2e?mode=memory&cache=shared", nil)
	var paid int
	if err := seeded.BusinessDB.QueryRowContext(context.Background(), `SELECT COUNT(*) FROM orders WHERE status = 'paid'`).Scan(&paid); err != nil {
		t.Fatalf("count paid orders: %v", err)
	}
	publishTransformAPI(t, rt, contract.APIDefinition{
		API: contract.APIMeta{
			ID: "sl-orders", Name: "Starlark Orders Summary", Kind: contract.KindStarlarkTransform,
			Toolset: "analytics", Method: "GET", Path: "/analytics/sl-orders",
			DataSource: demo.DemoDatasourceID,
			Limits:     contract.LimitsConfig{TimeoutMs: 3000, MaxRows: 50},
			Starlark: &contract.StarlarkTransformConfig{
				Script: "def transform(payload):\n" +
					"    rows = payload['rows']\n" +
					"    return [{'paid_orders': len(rows)}]\n",
			},
		},
		SQL: `SELECT id, order_no FROM orders WHERE status = 'paid' ORDER BY id`,
	}, "bind_sl_orders")

	rr := doReq(t, rt.Router, http.MethodGet, "/svc/analytics/sl-orders?env=prod", demo.DemoConsumerAIToken, nil, nil, nil)
	if rr.Code != http.StatusOK {
		t.Fatalf("starlark-transform consume expected 200, got %d: %s", rr.Code, rr.Body.String())
	}
	var resp struct {
		Data []map[string]any `json:"data"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if len(resp.Data) != 1 || int(resp.Data[0]["paid_orders"].(float64)) != paid {
		t.Fatalf("unexpected starlark response: %+v (want paid=%d)", resp.Data, paid)
	}
}
