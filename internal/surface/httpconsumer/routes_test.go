package httpconsumer_test

import (
	"compress/gzip"
	"context"
	"database/sql"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/datasource"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/executor"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/hash"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/params"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/sqlast"
	"github.com/andylaijianbo/bastionsql/v2/internal/observability"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqlite"
	"github.com/andylaijianbo/bastionsql/v2/internal/surface/httpconsumer"
	"github.com/andylaijianbo/bastionsql/v2/internal/surface/httpx"
	"github.com/go-chi/chi/v5"
	_ "modernc.org/sqlite"
)

type consumerHTTPFixture struct {
	router       chi.Router
	store        *sqlite.Store
	execSvc      *engine.ExecutionService
	fullSecret   string
	readerSecret string
	aliceTok     string
	bobTok       string
}

func setupConsumerHTTPFixture(t *testing.T, serverURL string) (chi.Router, string, string, string, string) {
	t.Helper()
	f := newConsumerHTTPFixture(t, serverURL)
	return f.router, f.fullSecret, f.readerSecret, f.aliceTok, f.bobTok
}

func newConsumerHTTPFixture(t *testing.T, serverURL string) consumerHTTPFixture {
	t.Helper()
	ctx := context.Background()
	kr, _ := crypto.NewKeyRing("k1", []byte("http-consumer-secret-32-bytes!!!"))
	st, err := sqlite.NewStore(ctx, ":memory:", migrations.FS, kr, []byte("http-consumer-hmac-32-bytes-len!"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	bizDB, err := sql.Open("sqlite", "file:httpconsumer_biz?mode=memory&cache=shared")
	if err != nil {
		t.Fatalf("open biz sqlite: %v", err)
	}
	t.Cleanup(func() { _ = bizDB.Close() })

	if _, err := bizDB.Exec(`
		CREATE TABLE orders (order_id TEXT PRIMARY KEY, department TEXT, region TEXT, status TEXT, amount REAL, internal_margin REAL);
		INSERT INTO orders VALUES
			('ord-1', 'sales', 'cn-east', 'paid', 100.0, 0.3),
			('ord-2', 'sales', 'cn-east', 'paid', 200.0, 0.2),
			('ord-3', 'finance', 'us-west', 'paid', 300.0, 0.4);
	`); err != nil {
		t.Fatalf("seed bizDB: %v", err)
	}

	_ = st.UpsertDatasource(ctx, store.DatasourceRecord{
		ID: "demo-db", Name: "Demo DB", Dialect: "sqlite", Environment: "prod", Status: "connected",
	}, store.DatasourceConnection{RawPath: ":memory:"})

	an, _ := sqlast.NewAnalyzer(128, 2)
	guard := datasource.NewNetGuard([]string{"127.0.0.1"}, true)
	dsReg := datasource.NewRegistry(st, guard)
	dsReg.RegisterSQLiteDB("demo-db", bizDB)
	t.Cleanup(func() { _ = dsReg.Close() })

	execReg := executor.NewRegistry(executor.NewSQLReadExecutor(dsReg, an))
	execSvc := engine.NewExecutionService(st, execReg, nil, nil, []byte("param-key"))
	t.Cleanup(func() { _ = execSvc.Close() })

	// Seed 2 APIs
	ordersDef := contract.APIDefinition{
		API: contract.APIMeta{
			ID: "commerce-orders", Name: "Orders", Kind: contract.KindSQLRead, Method: "GET", Path: "/v1/orders", DataSource: "demo-db",
			Pagination: &contract.PaginationConfig{Mode: "keyset", OrderBy: []contract.OrderBySpec{{Column: "order_id", Direction: "ASC"}}, DefaultPageSize: 1, MaxPageSize: 10},
			Limits:     contract.LimitsConfig{TimeoutMs: 3000, MaxRows: 10},
		},
		SQL:    "SELECT order_id, status, amount, internal_margin FROM orders WHERE status = :status",
		Params: []params.ParamDef{{Name: "status", Type: "TEXT", Source: "Query", Required: true}},
		Fields: []contract.FieldDef{
			{Name: "order_id", Type: "TEXT", Permission: contract.FieldAllowed},
			{Name: "status", Type: "TEXT", Permission: contract.FieldAllowed},
			{Name: "amount", Type: "NUMERIC", Permission: contract.FieldAllowed},
			{Name: "internal_margin", Type: "NUMERIC", Permission: contract.FieldDenied},
		},
	}
	ordersJSON, _ := json.Marshal(ordersDef)
	_ = st.CreateRelease(ctx, store.ReleaseRecord{APIID: "commerce-orders", ReleaseNo: 1, Environment: "prod", DefinitionJSON: ordersJSON, DefinitionHash: "h1", CreatedBy: "admin"})

	regDef := contract.APIDefinition{
		API: contract.APIMeta{
			ID: "regional-orders", Name: "Regional Orders", Kind: contract.KindSQLRead, Method: "GET", Path: "/v1/regional-orders", DataSource: "demo-db",
			Agentic: &contract.AgenticConfig{OBOEnabled: true, OBORequired: true, RowScope: &contract.RowScopeSpec{DepartmentColumn: "department", RegionColumn: "region"}},
		},
		SQL: "SELECT order_id, department, region, amount FROM orders",
		Fields: []contract.FieldDef{
			{Name: "order_id", Type: "TEXT", Permission: contract.FieldAllowed},
			{Name: "department", Type: "TEXT", Permission: contract.FieldAllowed},
			{Name: "region", Type: "TEXT", Permission: contract.FieldAllowed},
			{Name: "amount", Type: "NUMERIC", Permission: contract.FieldAllowed},
		},
	}
	regJSON, _ := json.Marshal(regDef)
	_ = st.CreateRelease(ctx, store.ReleaseRecord{APIID: "regional-orders", ReleaseNo: 1, Environment: "prod", DefinitionJSON: regJSON, DefinitionHash: "h2", CreatedBy: "admin"})

	// Seed Alice & Bob OBO accounts
	aliceTok := "bsql_a_alice_demo_tok"
	bobTok := "bsql_a_bob_demo_tok"
	_ = st.UpsertAccount(ctx, store.AccountRecord{ID: "alice", Name: "Alice", Roles: []string{"developer-owner"}, Department: "sales", Region: "cn-east", Status: "active"})
	_ = st.CreateAuthorToken(ctx, store.AuthorTokenRecord{ID: "at-1", AccountID: "alice", Name: "Alice", Prefix: "bsql_a_alice", TokenHash: hash.SHA256Hex([]byte(aliceTok))})
	_ = st.UpsertAccount(ctx, store.AccountRecord{ID: "bob", Name: "Bob", Roles: []string{"developer-owner"}, Department: "finance", Region: "us-west", Status: "active"})
	_ = st.CreateAuthorToken(ctx, store.AuthorTokenRecord{ID: "at-2", AccountID: "bob", Name: "Bob", Prefix: "bsql_a_bob", TokenHash: hash.SHA256Hex([]byte(bobTok))})

	// Seed full-access demo-ai-assistant & restricted demo-orders-reader
	fullSecret := "bsql_c_ai_assistant_secret"
	_ = st.UpsertConsumer(ctx, store.ConsumerRecord{ID: "demo-ai-assistant", Name: "AI Assistant", Kind: "agent", Status: "active"})
	_ = st.CreateConsumerCredential(ctx, store.ConsumerCredentialRecord{ID: "cc-1", ConsumerID: "demo-ai-assistant", Name: "k1", Prefix: "bsql_c_ai", SecretHash: hash.SHA256Hex([]byte(fullSecret))})
	_ = st.UpsertBinding(ctx, store.AccessBindingRecord{ID: "b-1", ConsumerID: "demo-ai-assistant", APIID: "commerce-orders", Environment: "prod", AllowedFields: []string{"order_id", "status", "amount"}, RateLimitPerMin: 120, ApprovedBy: "admin"})
	_ = st.UpsertBinding(ctx, store.AccessBindingRecord{ID: "b-2", ConsumerID: "demo-ai-assistant", APIID: "regional-orders", Environment: "prod", AllowedFields: []string{"order_id", "department", "region", "amount"}, RateLimitPerMin: 120, ApprovedBy: "admin"})

	readerSecret := "bsql_c_orders_reader_secret"
	_ = st.UpsertConsumer(ctx, store.ConsumerRecord{ID: "demo-orders-reader", Name: "Orders Reader", Kind: "system", Status: "active"})
	_ = st.CreateConsumerCredential(ctx, store.ConsumerCredentialRecord{ID: "cc-2", ConsumerID: "demo-orders-reader", Name: "k2", Prefix: "bsql_c_ord", SecretHash: hash.SHA256Hex([]byte(readerSecret))})
	_ = st.UpsertBinding(ctx, store.AccessBindingRecord{ID: "b-3", ConsumerID: "demo-orders-reader", APIID: "commerce-orders", Environment: "prod", AllowedFields: []string{"order_id", "status", "amount"}, RateLimitPerMin: 120, ApprovedBy: "admin"})

	h := httpconsumer.NewHandler(execSvc, serverURL)
	r := chi.NewRouter()
	h.Mount(r)
	return consumerHTTPFixture{router: r, store: st, execSvc: execSvc, fullSecret: fullSecret, readerSecret: readerSecret, aliceTok: aliceTok, bobTok: bobTok}
}

func TestHTTPConsumerKeysetOpenAPIOBOAndBoundaries(t *testing.T) {
	r, fullSecret, readerSecret, aliceTok, bobTok := setupConsumerHTTPFixture(t, "http://127.0.0.1:4174")

	// 1. Keyset pagination + Denied field hidden
	req1 := httptest.NewRequest(http.MethodGet, "/svc/v1/orders?status=paid", nil)
	req1.Header.Set("Authorization", "Bearer "+fullSecret)
	rec1 := httptest.NewRecorder()
	r.ServeHTTP(rec1, req1)
	if rec1.Code != http.StatusOK {
		t.Fatalf("expected 200 on /svc/v1/orders, got %d: %s", rec1.Code, rec1.Body.String())
	}
	var p1 struct {
		Data []map[string]any `json:"data"`
		Meta struct {
			NextCursor    string   `json:"nextCursor"`
			Truncated     bool     `json:"truncated"`
			OmittedFields []string `json:"omittedFields"`
		} `json:"meta"`
	}
	_ = json.Unmarshal(rec1.Body.Bytes(), &p1)
	if len(p1.Data) != 1 || p1.Data[0]["order_id"] != "ord-1" || p1.Meta.NextCursor == "" || !p1.Meta.Truncated {
		t.Fatalf("unexpected page 1: %#v", p1)
	}
	if _, leaked := p1.Data[0]["internal_margin"]; leaked {
		t.Fatal("internal_margin leaked into data row")
	}
	if len(p1.Meta.OmittedFields) != 1 || p1.Meta.OmittedFields[0] != "internal_margin" {
		t.Fatalf("expected omittedFields=[internal_margin], got %v", p1.Meta.OmittedFields)
	}

	// Follow keyset cursor to page 2
	req2 := httptest.NewRequest(http.MethodGet, "/svc/v1/orders?status=paid&cursor="+p1.Meta.NextCursor, nil)
	req2.Header.Set("Authorization", "Bearer "+fullSecret)
	rec2 := httptest.NewRecorder()
	r.ServeHTTP(rec2, req2)
	if rec2.Code != http.StatusOK {
		t.Fatalf("expected 200 on page 2, got %d", rec2.Code)
	}
	var p2 struct {
		Data []map[string]any `json:"data"`
	}
	_ = json.Unmarshal(rec2.Body.Bytes(), &p2)
	if len(p2.Data) != 1 || p2.Data[0]["order_id"] != "ord-2" {
		t.Fatalf("expected ord-2 on page 2, got %#v", p2.Data)
	}

	// 2. Restricted consumer OpenAPI scoping
	reqOapi := httptest.NewRequest(http.MethodGet, "/svc/_openapi", nil)
	reqOapi.Header.Set("Authorization", "Bearer "+readerSecret)
	recOapi := httptest.NewRecorder()
	r.ServeHTTP(recOapi, reqOapi)
	if recOapi.Code != http.StatusOK {
		t.Fatalf("expected 200 on /svc/_openapi, got %d", recOapi.Code)
	}
	if !strings.Contains(recOapi.Body.String(), "/v1/orders") || strings.Contains(recOapi.Body.String(), "/v1/regional-orders") {
		t.Fatalf("OpenAPI scoping failed: %s", recOapi.Body.String())
	}

	// Restricted consumer calling /svc/v1/regional-orders even with Alice token -> 403
	reqForb := httptest.NewRequest(http.MethodGet, "/svc/v1/regional-orders", nil)
	reqForb.Header.Set("Authorization", "Bearer "+readerSecret)
	reqForb.Header.Set("X-Delegated-User-Token", aliceTok)
	recForb := httptest.NewRecorder()
	r.ServeHTTP(recForb, reqForb)
	if recForb.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for restricted consumer, got %d", recForb.Code)
	}

	// 3. OBO without token -> 401; Alice -> sales/cn-east; Bob -> finance/us-west
	reqNoOBO := httptest.NewRequest(http.MethodGet, "/svc/v1/regional-orders", nil)
	reqNoOBO.Header.Set("Authorization", "Bearer "+fullSecret)
	recNoOBO := httptest.NewRecorder()
	r.ServeHTTP(recNoOBO, reqNoOBO)
	if recNoOBO.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 BASTION_OBO_REQUIRED, got %d", recNoOBO.Code)
	}

	reqAlice := httptest.NewRequest(http.MethodGet, "/svc/v1/regional-orders", nil)
	reqAlice.Header.Set("Authorization", "Bearer "+fullSecret)
	reqAlice.Header.Set("X-Delegated-User-Token", aliceTok)
	recAlice := httptest.NewRecorder()
	r.ServeHTTP(recAlice, reqAlice)
	if recAlice.Code != http.StatusOK || strings.Contains(recAlice.Body.String(), "us-west") || !strings.Contains(recAlice.Body.String(), "cn-east") {
		t.Fatalf("unexpected Alice OBO response (%d): %s", recAlice.Code, recAlice.Body.String())
	}

	reqBob := httptest.NewRequest(http.MethodGet, "/svc/v1/regional-orders", nil)
	reqBob.Header.Set("Authorization", "Bearer "+fullSecret)
	reqBob.Header.Set("X-Delegated-User-Token", bobTok)
	recBob := httptest.NewRecorder()
	r.ServeHTTP(recBob, reqBob)
	if recBob.Code != http.StatusOK || strings.Contains(recBob.Body.String(), "cn-east") || !strings.Contains(recBob.Body.String(), "us-west") {
		t.Fatalf("unexpected Bob OBO response (%d): %s", recBob.Code, recBob.Body.String())
	}
	if recBob.Header().Get("X-RateLimit-Limit") == "" || recBob.Header().Get("X-RateLimit-Remaining") == "" || recBob.Header().Get("X-RateLimit-Reset") == "" {
		t.Fatalf("expected X-RateLimit-* headers on /svc response, got %+v", recBob.Header())
	}
	if recBob.Header().Get("X-Bastion-Trace-Id") == "" {
		t.Fatalf("expected X-Bastion-Trace-Id header on /svc response")
	}

	// 4. ETag 304 Not Modified & Gzip compression
	etag := recBob.Header().Get("ETag")
	if etag == "" {
		t.Fatalf("expected ETag header on GET /svc response")
	}
	req304 := httptest.NewRequest(http.MethodGet, "/svc/v1/regional-orders", nil)
	req304.Header.Set("Authorization", "Bearer "+fullSecret)
	req304.Header.Set("X-Delegated-User-Token", bobTok)
	req304.Header.Set("If-None-Match", etag)
	rec304 := httptest.NewRecorder()
	r.ServeHTTP(rec304, req304)
	if rec304.Code != http.StatusNotModified || rec304.Body.Len() != 0 {
		t.Fatalf("expected 304 Not Modified with empty body, got %d len=%d", rec304.Code, rec304.Body.Len())
	}

	gzRouter := chi.NewRouter()
	gzRouter.Use(httpx.GzipMiddleware)
	gzRouter.Mount("/", r)
	reqGz := httptest.NewRequest(http.MethodGet, "/svc/v1/regional-orders", nil)
	reqGz.Header.Set("Authorization", "Bearer "+fullSecret)
	reqGz.Header.Set("X-Delegated-User-Token", bobTok)
	reqGz.Header.Set("Accept-Encoding", "gzip")
	recGz := httptest.NewRecorder()
	gzRouter.ServeHTTP(recGz, reqGz)
	if recGz.Code != http.StatusOK || recGz.Header().Get("Content-Encoding") != "gzip" {
		t.Fatalf("expected gzip 200 response, got %d enc=%q", recGz.Code, recGz.Header().Get("Content-Encoding"))
	}
	gr, gErr := gzip.NewReader(recGz.Body)
	if gErr != nil {
		t.Fatalf("gzip NewReader: %v", gErr)
	}
	plain, _ := io.ReadAll(gr)
	_ = gr.Close()
	if !strings.Contains(string(plain), "us-west") {
		t.Fatalf("decompressed gzip payload missing expected data: %s", string(plain))
	}
}

func TestConsumerParamValidationFailureIsRecordedInInvocationLog(t *testing.T) {
	f := newConsumerHTTPFixture(t, "http://127.0.0.1:4174")
	router := observability.Middleware(nil)(f.router)
	traceID := "0123456789abcdef0123456789abcdef"

	req := httptest.NewRequest(http.MethodGet, "/svc/v1/orders", nil) // missing required "status"
	req.Header.Set("Authorization", "Bearer "+f.fullSecret)
	req.Header.Set("traceparent", "00-"+traceID+"-0123456789abcdef-01")
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for missing required param, got %d: %s", rec.Code, rec.Body.String())
	}
	var body map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &body)
	if body["code"] != "BASTION_VALIDATION_FAILED" {
		t.Fatalf("expected BASTION_VALIDATION_FAILED, got %v (%v)", body["code"], body)
	}
	if _, hasLegacy := body["error"]; hasLegacy {
		t.Fatalf("2.0 problem details must not include legacy error envelope: %v", body)
	}
	if got := rec.Header().Get("X-Bastion-Trace-Id"); got != traceID {
		t.Fatalf("expected X-Bastion-Trace-Id %q, got %q", traceID, got)
	}
	if err := f.execSvc.FlushInvocations(context.Background()); err != nil {
		t.Fatalf("FlushInvocations: %v", err)
	}
	items, err := f.store.ListInvocationsByTrace(context.Background(), traceID, "", 100)
	if err != nil {
		t.Fatalf("ListInvocationsByTrace: %v", err)
	}
	if len(items) != 1 {
		t.Fatalf("expected 1 invocation record for trace %s, got %d", traceID, len(items))
	}
	got := items[0]
	if got.Outcome != store.OutcomeError || got.ErrorCode != "BASTION_VALIDATION_FAILED" || got.APIID != "commerce-orders" || got.ConsumerID != "demo-ai-assistant" {
		t.Fatalf("unexpected invocation record: %+v", got)
	}
}

func TestConsumerWrongMethodReturns405WithAllowHeader(t *testing.T) {
	f := newConsumerHTTPFixture(t, "http://127.0.0.1:4174")

	for _, method := range []string{http.MethodPost, http.MethodDelete, http.MethodPut} {
		req := httptest.NewRequest(method, "/svc/v1/orders?status=paid", strings.NewReader("{}"))
		req.Header.Set("Authorization", "Bearer "+f.fullSecret)
		rec := httptest.NewRecorder()
		f.router.ServeHTTP(rec, req)
		if rec.Code != http.StatusMethodNotAllowed {
			t.Fatalf("%s: expected 405, got %d: %s", method, rec.Code, rec.Body.String())
		}
		if allow := rec.Header().Get("Allow"); allow != "GET, HEAD" {
			t.Fatalf("%s: expected Allow \"GET, HEAD\", got %q", method, allow)
		}
		var body struct {
			Code    string `json:"code"`
			Details struct {
				AllowedMethods []string `json:"allowedMethods"`
			} `json:"details"`
		}
		_ = json.Unmarshal(rec.Body.Bytes(), &body)
		if body.Code != "BASTION_METHOD_NOT_ALLOWED" {
			t.Fatalf("%s: expected BASTION_METHOD_NOT_ALLOWED, got %q", method, body.Code)
		}
		if len(body.Details.AllowedMethods) != 2 || body.Details.AllowedMethods[0] != "GET" || body.Details.AllowedMethods[1] != "HEAD" {
			t.Fatalf("%s: unexpected allowedMethods: %+v", method, body.Details.AllowedMethods)
		}
	}

	// An unknown path still returns 404 without an Allow header.
	req := httptest.NewRequest(http.MethodGet, "/svc/v1/does-not-exist", nil)
	req.Header.Set("Authorization", "Bearer "+f.fullSecret)
	rec := httptest.NewRecorder()
	f.router.ServeHTTP(rec, req)
	if rec.Code != http.StatusNotFound || rec.Header().Get("Allow") != "" {
		t.Fatalf("unknown path: expected 404 without Allow, got %d allow=%q", rec.Code, rec.Header().Get("Allow"))
	}
}

func TestConsumerHeadIsServedByGetRoute(t *testing.T) {
	f := newConsumerHTTPFixture(t, "http://127.0.0.1:4174")
	req := httptest.NewRequest(http.MethodHead, "/svc/v1/orders?status=paid", nil)
	req.Header.Set("Authorization", "Bearer "+f.fullSecret)
	rec := httptest.NewRecorder()
	f.router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected HEAD to reuse the GET route and return 200, got %d: %s", rec.Code, rec.Body.String())
	}
	if rec.Body.Len() != 0 {
		t.Fatalf("HEAD response must not include a body, got %q", rec.Body.String())
	}
	if rec.Header().Get("ETag") == "" {
		t.Fatalf("expected GET response headers (ETag) on HEAD response")
	}
}

func TestOpenAPIServerFollowsRequestOrigin(t *testing.T) {
	router, _, secret, _, _ := setupConsumerHTTPFixture(t, "")
	for _, origin := range []string{"http://one.example", "https://two.example", "http://one.example"} {
		req := httptest.NewRequest(http.MethodGet, origin+"/svc/_openapi", nil)
		req.Header.Set("Authorization", "Bearer "+secret)
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		var doc struct{ Servers []struct{ URL string } }
		if err := json.Unmarshal(rec.Body.Bytes(), &doc); err != nil || len(doc.Servers) != 1 || doc.Servers[0].URL != origin+"/svc" {
			t.Fatalf("origin %s: servers=%v err=%v", origin, doc.Servers, err)
		}
	}
}
