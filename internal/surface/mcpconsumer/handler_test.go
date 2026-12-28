package mcpconsumer_test

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/andylaijianbo/bastionsql/internal/contract"
	"github.com/andylaijianbo/bastionsql/internal/engine"
	"github.com/andylaijianbo/bastionsql/internal/engine/datasource"
	"github.com/andylaijianbo/bastionsql/internal/engine/executor"
	berr "github.com/andylaijianbo/bastionsql/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/internal/kernel/hash"
	"github.com/andylaijianbo/bastionsql/internal/kernel/params"
	"github.com/andylaijianbo/bastionsql/internal/kernel/sqlast"
	"github.com/andylaijianbo/bastionsql/internal/store"
	"github.com/andylaijianbo/bastionsql/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/internal/store/sqlite"
	"github.com/andylaijianbo/bastionsql/internal/surface/mcpconsumer"
	"github.com/andylaijianbo/bastionsql/internal/surface/mcptransport"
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
	t.Cleanup(func() { _ = execSvc.Close() })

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

	h := mcpconsumer.NewHandler(execSvc)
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
	execSvc.Catalog().Invalidate()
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

const consumerAuthSecret = "bsql_c_mcp_auth_secret"

// failingAuthStore makes every consumer credential lookup fail, as a store
// outage would.
type failingAuthStore struct {
	store.Store
	err error
}

func (s failingAuthStore) AuthenticateConsumerCredential(context.Context, string) (*store.ConsumerRecord, *time.Time, error) {
	return nil, nil, s.err
}

func TestConsumerMCPAuthFailureMapping(t *testing.T) {
	ctx := context.Background()
	kr, _ := crypto.NewKeyRing("k1", []byte("mcp-consumer-secret-32-bytes!!!!"))
	st, err := sqlite.NewStore(ctx, ":memory:", migrations.FS, kr, []byte("mcp-consumer-hmac-32-bytes-len!!"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	if err := st.UpsertConsumer(ctx, store.ConsumerRecord{ID: "auth-ai", Name: "Auth AI", Kind: "agent", Status: store.StatusActive, AllowedCIDRs: []string{"10.0.0.0/8"}}); err != nil {
		t.Fatalf("UpsertConsumer: %v", err)
	}
	if err := st.CreateConsumerCredential(ctx, store.ConsumerCredentialRecord{ID: "cc-auth", ConsumerID: "auth-ai", Name: "k1", Prefix: "bsql_c_mcp", SecretHash: hash.SHA256Hex([]byte(consumerAuthSecret))}); err != nil {
		t.Fatalf("CreateConsumerCredential: %v", err)
	}

	newRouter := func(s store.Store) chi.Router {
		svc := engine.NewExecutionService(s, nil, nil, nil, nil)
		t.Cleanup(func() { _ = svc.Close() })
		h := mcpconsumer.NewHandler(svc)
		r := chi.NewRouter()
		h.Mount(r)
		return r
	}
	okRouter := newRouter(st)
	failRouter := newRouter(failingAuthStore{Store: st, err: errors.New("sql: database is locked: driver secret detail")})

	cases := []struct {
		name       string
		router     chi.Router
		method     string
		bearer     string
		wantStatus int
		wantCode   int
		wantData   string
	}{
		{"missing token is 401", okRouter, http.MethodPost, "", http.StatusUnauthorized, -32001, berr.CodeUnauthenticated},
		{"author token is 401", okRouter, http.MethodPost, "bsql_a_author_token", http.StatusUnauthorized, -32001, berr.CodeUnauthenticated},
		{"unknown consumer credential is 401", okRouter, http.MethodPost, "bsql_c_unknown", http.StatusUnauthorized, -32001, berr.CodeUnauthenticated},
		{"CIDR allowlist rejection is 403", okRouter, http.MethodPost, consumerAuthSecret, http.StatusForbidden, -32001, berr.CodeForbidden},
		{"store failure is 500", failRouter, http.MethodPost, consumerAuthSecret, http.StatusInternalServerError, -32603, berr.CodeExecutionFailed},
		{"GET missing token is 401", okRouter, http.MethodGet, "", http.StatusUnauthorized, -32001, berr.CodeUnauthenticated},
		{"GET CIDR allowlist rejection is 403", okRouter, http.MethodGet, consumerAuthSecret, http.StatusForbidden, -32001, berr.CodeForbidden},
		{"GET store failure is 500", failRouter, http.MethodGet, consumerAuthSecret, http.StatusInternalServerError, -32603, berr.CodeExecutionFailed},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var body io.Reader
			if tc.method == http.MethodPost {
				raw, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "ping"})
				body = bytes.NewReader(raw)
			}
			req := httptest.NewRequest(tc.method, "/mcp", body)
			if tc.bearer != "" {
				req.Header.Set("Authorization", "Bearer "+tc.bearer)
			}
			req.Header.Set("Content-Type", "application/json")
			rec := httptest.NewRecorder()
			tc.router.ServeHTTP(rec, req)

			if rec.Code != tc.wantStatus {
				t.Fatalf("status = %d, want %d: %s", rec.Code, tc.wantStatus, rec.Body.String())
			}
			errCode, dataCode, traceID := decodeRPCError(t, rec.Body.Bytes())
			if errCode != tc.wantCode || dataCode != tc.wantData {
				t.Fatalf("JSON-RPC code/data.code = %d/%q, want %d/%q", errCode, dataCode, tc.wantCode, tc.wantData)
			}
			if traceID == "" || rec.Header().Get("X-Bastion-Trace-Id") == "" {
				t.Fatalf("expected a trace ID in header and body: %s", rec.Body.String())
			}
			if tc.wantStatus == http.StatusInternalServerError && (strings.Contains(rec.Body.String(), "driver secret detail") || strings.Contains(rec.Body.String(), "database is locked")) {
				t.Fatalf("500 response leaked the store error: %s", rec.Body.String())
			}
		})
	}
}

// newLeakCheckStore returns an in-memory store holding one active consumer
// credential.
func newLeakCheckStore(t *testing.T, secret string) (*sqlite.Store, *store.ConsumerRecord) {
	t.Helper()
	ctx := context.Background()
	kr, _ := crypto.NewKeyRing("k1", []byte("mcp-consumer-secret-32-bytes!!!!"))
	st, err := sqlite.NewStore(ctx, ":memory:", migrations.FS, kr, []byte("mcp-consumer-hmac-32-bytes-len!!"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	consumer := &store.ConsumerRecord{ID: "leak-ai", Name: "Leak AI", Kind: "agent", Status: store.StatusActive}
	if err := st.UpsertConsumer(ctx, *consumer); err != nil {
		t.Fatalf("UpsertConsumer: %v", err)
	}
	if err := st.CreateConsumerCredential(ctx, store.ConsumerCredentialRecord{ID: "cc-leak", ConsumerID: consumer.ID, Name: "k1", Prefix: "bsql_c_mcp", SecretHash: hash.SHA256Hex([]byte(secret))}); err != nil {
		t.Fatalf("CreateConsumerCredential: %v", err)
	}
	return st, consumer
}

// failingCatalogStore makes the catalog's active-release lookup fail with a
// raw store error, as a store outage would; everything else delegates.
type failingCatalogStore struct {
	store.Store
	err error
}

func (s failingCatalogStore) ListActiveReleases(context.Context) ([]store.ReleaseRecord, error) {
	return nil, s.err
}

func TestConsumerMCPListErrorsHideStoreErrors(t *testing.T) {
	const secret, rawErrText = "bsql_c_mcp_leak_secret", "sqlite3: database is locked: secret-store-detail"
	st, consumer := newLeakCheckStore(t, secret)
	failStore := failingCatalogStore{Store: st, err: errors.New(rawErrText)}
	svc := engine.NewExecutionService(failStore, nil, nil, nil, nil)
	t.Cleanup(func() { _ = svc.Close() })
	h := mcpconsumer.NewHandler(svc)

	var logs bytes.Buffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
	t.Cleanup(func() { slog.SetDefault(prev) })

	cases := []struct {
		name   string
		mode   string
		params map[string]any
	}{
		{"tools/list", "direct", nil},
		{"resources/list", "", nil},
		{"resources/read", "", map[string]any{"uri": "bastionsql://contracts/prod/leak-ai"}},
	}
	for i, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			resp := h.HandleRPC(context.Background(), consumer, "prod", tc.mode, "", "",
				mcptransport.Request{JSONRPC: "2.0", ID: i + 1, Method: tc.name, Params: tc.params})
			body, mErr := json.Marshal(resp)
			if mErr != nil {
				t.Fatalf("marshal response: %v", mErr)
			}
			for _, leaked := range []string{secret, rawErrText, "database is locked", "secret-store-detail"} {
				if strings.Contains(string(body), leaked) {
					t.Fatalf("%s leaked %q into the JSON-RPC error: %s", tc.name, leaked, body)
				}
			}
			var payload struct {
				Error *struct {
					Code    int    `json:"code"`
					Message string `json:"message"`
					Data    struct {
						Code    string `json:"code"`
						TraceID string `json:"traceId"`
					} `json:"data"`
				} `json:"error"`
			}
			if uErr := json.Unmarshal(body, &payload); uErr != nil || payload.Error == nil {
				t.Fatalf("%s: expected a JSON-RPC error, got %s (err=%v)", tc.name, body, uErr)
			}
			if payload.Error.Code != -32603 || payload.Error.Data.Code != berr.CodeExecutionFailed || payload.Error.Message != "BASTION_EXECUTION_FAILED: Internal server error" {
				t.Fatalf("%s: expected the generic internal error, got %s", tc.name, body)
			}
			if payload.Error.Data.TraceID == "" || !strings.Contains(logs.String(), rawErrText) || !strings.Contains(logs.String(), payload.Error.Data.TraceID) {
				t.Fatalf("%s: server log should carry the cause and the response trace ID %q, got: %s", tc.name, payload.Error.Data.TraceID, logs.String())
			}
		})
	}
}

func TestConsumerMCPResourceNotFoundKeepsStructuredError(t *testing.T) {
	const secret = "bsql_c_mcp_leak_secret"
	st, consumer := newLeakCheckStore(t, secret)
	svc := engine.NewExecutionService(st, nil, nil, nil, nil)
	t.Cleanup(func() { _ = svc.Close() })
	h := mcpconsumer.NewHandler(svc)

	resp := h.HandleRPC(context.Background(), consumer, "prod", "", "", "",
		mcptransport.Request{JSONRPC: "2.0", ID: 9, Method: "resources/read", Params: map[string]any{"uri": "bastionsql://contracts/prod/missing"}})
	body, err := json.Marshal(resp)
	if err != nil {
		t.Fatalf("marshal response: %v", err)
	}
	var payload struct {
		Error *struct {
			Code    int    `json:"code"`
			Message string `json:"message"`
			Data    struct {
				Code    string `json:"code"`
				TraceID string `json:"traceId"`
			} `json:"data"`
		} `json:"error"`
	}
	if err := json.Unmarshal(body, &payload); err != nil || payload.Error == nil {
		t.Fatalf("expected a JSON-RPC error, got %s (err=%v)", body, err)
	}
	if payload.Error.Code != -32002 || payload.Error.Data.Code != berr.CodeNotFound {
		t.Fatalf("expected -32002/%s, got %s", berr.CodeNotFound, body)
	}
	if want := `BASTION_NOT_FOUND: Resource "bastionsql://contracts/prod/missing" not found or forbidden`; payload.Error.Message != want {
		t.Fatalf("message = %q, want %q", payload.Error.Message, want)
	}
	if payload.Error.Data.TraceID == "" {
		t.Fatalf("expected error.data.traceId, got %s", body)
	}
}

// decodeRPCError extracts the JSON-RPC error code, error.data.code, and
// error.data.traceId.
func decodeRPCError(t *testing.T, body []byte) (int, string, string) {
	t.Helper()
	var payload struct {
		Error *struct {
			Code int `json:"code"`
			Data struct {
				Code    string `json:"code"`
				TraceID string `json:"traceId"`
			} `json:"data"`
		} `json:"error"`
	}
	if err := json.Unmarshal(body, &payload); err != nil || payload.Error == nil {
		t.Fatalf("expected a JSON-RPC error body, got %q (err=%v)", body, err)
	}
	return payload.Error.Code, payload.Error.Data.Code, payload.Error.Data.TraceID
}
