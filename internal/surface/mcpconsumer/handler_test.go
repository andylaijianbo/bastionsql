package mcpconsumer_test

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/bastionsql/bastionsql/internal/contract"
	"github.com/bastionsql/bastionsql/internal/engine"
	"github.com/bastionsql/bastionsql/internal/engine/datasource"
	"github.com/bastionsql/bastionsql/internal/engine/executor"
	"github.com/bastionsql/bastionsql/internal/kernel/hash"
	"github.com/bastionsql/bastionsql/internal/kernel/params"
	"github.com/bastionsql/bastionsql/internal/kernel/sqlast"
	"github.com/bastionsql/bastionsql/internal/store"
	"github.com/bastionsql/bastionsql/internal/store/crypto"
	"github.com/bastionsql/bastionsql/internal/store/migrations"
	"github.com/bastionsql/bastionsql/internal/store/sqlite"
	"github.com/bastionsql/bastionsql/internal/surface/mcpconsumer"
	"github.com/go-chi/chi/v5"
	_ "modernc.org/sqlite"
)

func TestConsumerMCPProgressiveDiscoveryAndResources(t *testing.T) {
	ctx := context.Background()
	kr, _ := crypto.NewKeyRing("k1", []byte("mcp-consumer-secret-32-bytes!!!!"))
	st, err := sqlite.NewStore(ctx, ":memory:", migrations.FS, kr, []byte("mcp-consumer-hmac-32-bytes-len!!"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	bizDB, err := sql.Open("sqlite", "file:mcpconsumer_biz?mode=memory&cache=shared")
	if err != nil {
		t.Fatalf("open biz sqlite: %v", err)
	}
	t.Cleanup(func() { _ = bizDB.Close() })
	_, _ = bizDB.Exec(`CREATE TABLE orders (order_id TEXT PRIMARY KEY, status TEXT); INSERT INTO orders VALUES ('ord-1','paid');`)

	_ = st.UpsertDatasource(ctx, store.DatasourceRecord{
		ID: "demo-db", Name: "Demo DB", Dialect: "sqlite", Environment: "prod", Status: "connected",
	}, store.DatasourceConnection{RawPath: ":memory:"})

	an, _ := sqlast.NewAnalyzer(128, 2)
	dsReg := datasource.NewRegistry(st, datasource.NewNetGuard([]string{"127.0.0.1"}, true))
	dsReg.RegisterSQLiteDB("demo-db", bizDB)
	t.Cleanup(func() { _ = dsReg.Close() })

	execReg := executor.NewRegistry(executor.NewSQLReadExecutor(dsReg, an))
	execSvc := engine.NewExecutionService(st, execReg, nil, nil, []byte("mcp-param-key"))

	def := contract.APIDefinition{
		API:    contract.APIMeta{ID: "commerce-orders", Name: "Orders", Kind: contract.KindSQLRead, Method: "GET", Path: "/v1/orders", DataSource: "demo-db", Toolset: "commerce"},
		SQL:    "SELECT order_id, status FROM orders WHERE status = :status",
		Params: []params.ParamDef{{Name: "status", Type: "TEXT", Source: "Query", Required: true}},
		Fields: []contract.FieldDef{{Name: "order_id", Type: "TEXT", Permission: contract.FieldAllowed}, {Name: "status", Type: "TEXT", Permission: contract.FieldAllowed}},
	}
	defBytes, _ := json.Marshal(def)
	_ = st.CreateRelease(ctx, store.ReleaseRecord{APIID: "commerce-orders", ReleaseNo: 1, Environment: "prod", DefinitionJSON: defBytes, DefinitionHash: "h1", CreatedBy: "admin"})

	secret := "bsql_c_mcp_demo_secret"
	_ = st.UpsertConsumer(ctx, store.ConsumerRecord{ID: "demo-ai", Name: "AI", Kind: "agent", Status: "active"})
	_ = st.CreateConsumerCredential(ctx, store.ConsumerCredentialRecord{ID: "cc-1", ConsumerID: "demo-ai", Name: "k1", Prefix: "bsql_c_mcp", SecretHash: hash.SHA256Hex([]byte(secret))})
	_ = st.UpsertBinding(ctx, store.AccessBindingRecord{ID: "b-1", ConsumerID: "demo-ai", APIID: "commerce-orders", Environment: "prod", AllowedFields: []string{"order_id", "status"}, RateLimitPerMin: 120, ApprovedBy: "admin"})

	h := mcpconsumer.NewHandler(st, execSvc)
	r := chi.NewRouter()
	h.Mount(r)

	callRPC := func(payload map[string]any) (int, string) {
		b, _ := json.Marshal(payload)
		req := httptest.NewRequest(http.MethodPost, "/mcp", bytes.NewReader(b))
		req.Header.Set("Authorization", "Bearer "+secret)
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, req)
		return rec.Code, rec.Body.String()
	}

	code, body := callRPC(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": map[string]any{"protocolVersion": "2026-07-28"}})
	if code != 200 || !strings.Contains(body, `"2026-07-28"`) {
		t.Fatalf("initialize failed (%d): %s", code, body)
	}

	code, body = callRPC(map[string]any{"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
	if code != 200 || !strings.Contains(body, "bastion_discover_apis") || !strings.Contains(body, "bastion_invoke_api") {
		t.Fatalf("tools/list failed (%d): %s", code, body)
	}

	code, body = callRPC(map[string]any{
		"jsonrpc": "2.0", "id": 3, "method": "tools/call",
		"params": map[string]any{
			"name":      "bastion_invoke_api",
			"arguments": map[string]any{"apiId": "commerce-orders", "params": map[string]any{"status": "paid"}},
		},
	})
	if code != 200 || !strings.Contains(body, "ord-1") {
		t.Fatalf("bastion_invoke_api failed (%d): %s", code, body)
	}

	code, body = callRPC(map[string]any{"jsonrpc": "2.0", "id": 4, "method": "resources/read", "params": map[string]any{"uri": "bastion://catalog/summary"}})
	if code != 200 || !strings.Contains(body, "commerce-orders") {
		t.Fatalf("resources/read failed (%d): %s", code, body)
	}
	if strings.Contains(body, "SELECT order_id") || strings.Contains(body, "demo-db") {
		t.Fatalf("resources/read leaked internal SQL/datasource details: %s", body)
	}

	// CIDR-restricted consumer over HTTP /mcp must receive ClientIP cleanly
	_ = st.UpsertConsumer(ctx, store.ConsumerRecord{ID: "demo-ai", Name: "AI", Kind: "agent", Status: "active", AllowedCIDRs: []string{"127.0.0.1/32"}})
	execSvc.InvalidateCatalog()
	raw, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0", "id": 5, "method": "tools/call",
		"params": map[string]any{"name": "bastion_invoke_api", "arguments": map[string]any{"apiId": "commerce-orders", "params": map[string]any{"status": "paid"}}},
	})
	reqAllow := httptest.NewRequest(http.MethodPost, "/mcp?env=prod", bytes.NewReader(raw))
	reqAllow.RemoteAddr = "127.0.0.1:43210"
	reqAllow.Header.Set("Authorization", "Bearer "+secret)
	reqAllow.Header.Set("Content-Type", "application/json")
	recAllow := httptest.NewRecorder()
	r.ServeHTTP(recAllow, reqAllow)
	if recAllow.Code != 200 || !strings.Contains(recAllow.Body.String(), "ord-1") {
		t.Fatalf("expected CIDR-restricted consumer on /mcp to succeed from 127.0.0.1, got (%d): %s", recAllow.Code, recAllow.Body.String())
	}
}
