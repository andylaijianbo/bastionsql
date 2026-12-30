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

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/datasource"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/executor"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/hash"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/params"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/sqlast"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqlite"
	"github.com/andylaijianbo/bastionsql/v2/internal/surface/mcpconsumer"
	"github.com/go-chi/chi/v5"
	"github.com/modelcontextprotocol/go-sdk/jsonrpc"
	"github.com/modelcontextprotocol/go-sdk/mcp"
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

	session := connectMCP(t, r, secret, "")
	initRes := session.InitializeResult()
	if initRes == nil || initRes.ServerInfo.Name != "bastionsql-consumer-mcp" {
		t.Fatalf("unexpected initialize result: %+v", initRes)
	}
	if caps := initRes.Capabilities; caps.Tools == nil || caps.Tools.ListChanged || caps.Resources == nil || caps.Resources.ListChanged || caps.Resources.Subscribe {
		t.Fatalf("capabilities must not advertise list-change or subscribe support: %+v", caps)
	}

	tools, err := session.ListTools(ctx, &mcp.ListToolsParams{})
	if err != nil {
		t.Fatalf("tools/list: %v", err)
	}
	byName := map[string]*mcp.Tool{}
	for _, tool := range tools.Tools {
		byName[tool.Name] = tool
	}
	for _, name := range []string{"bastion_discover_apis", "bastion_describe_api", "bastion_invoke_api"} {
		tool := byName[name]
		if tool == nil || tool.OutputSchema == nil || tool.Annotations == nil || tool.Description == "" {
			t.Fatalf("tool %s must carry description, outputSchema and annotations: %+v", name, tool)
		}
	}
	if !byName["bastion_discover_apis"].Annotations.ReadOnlyHint || byName["bastion_invoke_api"].Annotations.ReadOnlyHint {
		t.Fatalf("discover must be read-only and invoke must not: %+v / %+v", byName["bastion_discover_apis"].Annotations, byName["bastion_invoke_api"].Annotations)
	}

	res, err := session.CallTool(ctx, &mcp.CallToolParams{Name: "bastion_invoke_api", Arguments: map[string]any{"apiId": "commerce-orders", "params": map[string]any{"status": "paid"}}})
	if err != nil || res.IsError {
		t.Fatalf("bastion_invoke_api: err=%v result=%+v", err, res)
	}
	if b, _ := json.Marshal(res.StructuredContent); !strings.Contains(string(b), "ord-1") {
		t.Fatalf("bastion_invoke_api structuredContent missing rows: %s", b)
	}

	errRes, err := session.CallTool(ctx, &mcp.CallToolParams{Name: "bastion_invoke_api", Arguments: map[string]any{"apiId": "commerce-orders"}})
	if err != nil || !errRes.IsError {
		t.Fatalf("missing required param must be an in-band tool error: err=%v result=%+v", err, errRes)
	}
	if b, _ := json.Marshal(errRes.StructuredContent); !strings.Contains(string(b), `"code":"BASTION_VALIDATION_FAILED"`) {
		t.Fatalf("tool error must expose structuredContent.error.code: %s", b)
	}

	read, err := session.ReadResource(ctx, &mcp.ReadResourceParams{URI: "bastion://catalog/summary"})
	if err != nil || len(read.Contents) != 1 || !strings.Contains(read.Contents[0].Text, "commerce-orders") {
		t.Fatalf("resources/read summary: err=%v result=%+v", err, read)
	}
	if body := read.Contents[0].Text; strings.Contains(body, "SELECT order_id") || strings.Contains(body, "demo-db") {
		t.Fatalf("resources/read leaked internal SQL/datasource details: %s", body)
	}
	for _, uri := range []string{"bastion://contracts/prod/commerce-orders"} {
		if got, err := session.ReadResource(ctx, &mcp.ReadResourceParams{URI: uri}); err != nil || !strings.Contains(got.Contents[0].Text, `"apiId": "commerce-orders"`) {
			t.Fatalf("resources/read %s: err=%v result=%+v", uri, err, got)
		}
	}
	if _, err := session.ReadResource(ctx, &mcp.ReadResourceParams{URI: "bastionsql://contracts/prod/commerce-orders"}); err == nil {
		t.Fatal("legacy bastionsql:// scheme must be rejected in 2.0")
	}

	direct := connectMCP(t, r, secret, "?mode=direct")
	dTools, err := direct.ListTools(ctx, &mcp.ListToolsParams{})
	if err != nil || len(dTools.Tools) != 1 {
		t.Fatalf("direct tools/list: err=%v tools=%+v", err, dTools)
	}
	dt := dTools.Tools[0]
	if dt.Annotations == nil || !dt.Annotations.ReadOnlyHint || dt.OutputSchema == nil {
		t.Fatalf("direct read tool must be annotated read-only with an output schema: %+v", dt)
	}
	if b, _ := json.Marshal(dt.InputSchema); !strings.Contains(string(b), `"fields"`) || !strings.Contains(string(b), `"status"`) {
		t.Fatalf("direct tool input schema must declare params and reserved args: %s", b)
	}

	// Stateless transport: no standalone GET stream.
	getReq := httptest.NewRequest(http.MethodGet, "/mcp", nil)
	getReq.Header.Set("Authorization", "Bearer "+secret)
	getReq.Header.Set("Accept", "text/event-stream")
	getRec := httptest.NewRecorder()
	r.ServeHTTP(getRec, getReq)
	if getRec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("GET /mcp on a stateless server = %d, want 405", getRec.Code)
	}

	// CIDR-restricted consumer over HTTP /mcp must receive ClientIP cleanly
	_ = st.UpsertConsumer(ctx, store.ConsumerRecord{ID: "demo-ai", Name: "AI", Kind: "agent", Status: "active", AllowedCIDRs: []string{"127.0.0.1/32"}})
	execSvc.Catalog().Invalidate()
	allowRes, err := connectMCPFrom(t, r, secret, "?env=prod", "127.0.0.1:43210").CallTool(ctx, &mcp.CallToolParams{Name: "bastion_invoke_api", Arguments: map[string]any{"apiId": "commerce-orders", "params": map[string]any{"status": "paid"}}})
	if err != nil || allowRes.IsError {
		t.Fatalf("expected CIDR-restricted consumer on /mcp to succeed from 127.0.0.1: err=%v result=%+v", err, allowRes)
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
	st, _ := newLeakCheckStore(t, secret)
	failStore := failingCatalogStore{Store: st, err: errors.New(rawErrText)}
	svc := engine.NewExecutionService(failStore, nil, nil, nil, nil)
	t.Cleanup(func() { _ = svc.Close() })
	h := mcpconsumer.NewHandler(svc)
	r := chi.NewRouter()
	h.Mount(r)

	var logs bytes.Buffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
	t.Cleanup(func() { slog.SetDefault(prev) })

	ctx := context.Background()
	cases := []struct {
		name string
		call func(*mcp.ClientSession) error
		mode string
	}{
		{"tools/list", func(s *mcp.ClientSession) error { _, err := s.ListTools(ctx, &mcp.ListToolsParams{}); return err }, "?mode=direct"},
		{"resources/list", func(s *mcp.ClientSession) error {
			_, err := s.ListResources(ctx, &mcp.ListResourcesParams{})
			return err
		}, ""},
		{"resources/read", func(s *mcp.ClientSession) error {
			_, err := s.ReadResource(ctx, &mcp.ReadResourceParams{URI: "bastion://contracts/prod/leak-ai"})
			return err
		}, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := tc.call(connectMCP(t, r, secret, tc.mode))
			rpcErr := asRPCError(t, err)
			for _, leaked := range []string{secret, rawErrText, "database is locked", "secret-store-detail"} {
				if strings.Contains(rpcErr.Message, leaked) || strings.Contains(string(rpcErr.Data), leaked) {
					t.Fatalf("%s leaked %q into the JSON-RPC error: %+v", tc.name, leaked, rpcErr)
				}
			}
			code, traceID := rpcErrorData(t, rpcErr)
			if rpcErr.Code != -32603 || code != berr.CodeExecutionFailed || rpcErr.Message != "BASTION_EXECUTION_FAILED: Internal server error" {
				t.Fatalf("%s: expected the generic internal error, got %+v (data %s)", tc.name, rpcErr, rpcErr.Data)
			}
			if traceID == "" || !strings.Contains(logs.String(), rawErrText) || !strings.Contains(logs.String(), traceID) {
				t.Fatalf("%s: server log should carry the cause and the response trace ID %q, got: %s", tc.name, traceID, logs.String())
			}
		})
	}
}

func TestConsumerMCPResourceNotFoundKeepsStructuredError(t *testing.T) {
	const secret = "bsql_c_mcp_leak_secret"
	st, _ := newLeakCheckStore(t, secret)
	svc := engine.NewExecutionService(st, nil, nil, nil, nil)
	t.Cleanup(func() { _ = svc.Close() })
	h := mcpconsumer.NewHandler(svc)
	r := chi.NewRouter()
	h.Mount(r)

	_, err := connectMCP(t, r, secret, "").ReadResource(context.Background(), &mcp.ReadResourceParams{URI: "bastion://contracts/prod/missing"})
	rpcErr := asRPCError(t, err)
	code, traceID := rpcErrorData(t, rpcErr)
	if rpcErr.Code != -32002 || code != berr.CodeNotFound {
		t.Fatalf("expected -32002/%s, got %+v (data %s)", berr.CodeNotFound, rpcErr, rpcErr.Data)
	}
	if want := `BASTION_NOT_FOUND: Resource "bastion://contracts/prod/missing" not found or forbidden`; rpcErr.Message != want {
		t.Fatalf("message = %q, want %q", rpcErr.Message, want)
	}
	if traceID == "" {
		t.Fatalf("expected error.data.traceId, got %s", rpcErr.Data)
	}
}

// connectMCP connects the official MCP SDK client to router at /mcp+query.
func connectMCP(t *testing.T, router http.Handler, bearer, query string) *mcp.ClientSession {
	return connectMCPFrom(t, router, bearer, query, "")
}

// connectMCPFrom is connectMCP with the request RemoteAddr overridden (for
// CIDR allowlist checks); an empty remoteAddr keeps the loopback default.
func connectMCPFrom(t *testing.T, router http.Handler, bearer, query, remoteAddr string) *mcp.ClientSession {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if remoteAddr != "" {
			req.RemoteAddr = remoteAddr
		}
		router.ServeHTTP(w, req)
	}))
	t.Cleanup(srv.Close)
	hc := &http.Client{Transport: bearerTransport{token: bearer}}
	client := mcp.NewClient(&mcp.Implementation{Name: "bastionsql-test", Version: "test"}, nil)
	session, err := client.Connect(context.Background(), &mcp.StreamableClientTransport{Endpoint: srv.URL + "/mcp" + query, HTTPClient: hc}, nil)
	if err != nil {
		t.Fatalf("connect MCP client: %v", err)
	}
	t.Cleanup(func() { _ = session.Close() })
	return session
}

type bearerTransport struct{ token string }

func (b bearerTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	req = req.Clone(req.Context())
	req.Header.Set("Authorization", "Bearer "+b.token)
	return http.DefaultTransport.RoundTrip(req)
}

func asRPCError(t *testing.T, err error) *jsonrpc.Error {
	t.Helper()
	var rpcErr *jsonrpc.Error
	if !errors.As(err, &rpcErr) {
		t.Fatalf("expected a JSON-RPC error, got %v", err)
	}
	return rpcErr
}

func rpcErrorData(t *testing.T, rpcErr *jsonrpc.Error) (code, traceID string) {
	t.Helper()
	var data struct {
		Code    string `json:"code"`
		TraceID string `json:"traceId"`
	}
	if err := json.Unmarshal(rpcErr.Data, &data); err != nil {
		t.Fatalf("decode error.data %s: %v", rpcErr.Data, err)
	}
	return data.Code, data.TraceID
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
