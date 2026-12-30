package httpconsumer_test

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/datasource"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/executor"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/hash"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/params"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/sqlast"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqlite"
	"github.com/andylaijianbo/bastionsql/v2/internal/surface/httpconsumer"
	"github.com/andylaijianbo/bastionsql/v2/internal/surface/mcpconsumer"
	"github.com/go-chi/chi/v5"
	_ "modernc.org/sqlite"
)

const audienceTestConsumerID = "aud-consumer"

func setupAudienceSurfaceRouter(t *testing.T, publicBase string) (chi.Router, *engine.ExecutionService, string) {
	t.Helper()
	ctx := context.Background()
	kr, _ := crypto.NewKeyRing("k1", []byte("aud-surface-secret-32-bytes!!!!"))
	st, err := sqlite.NewStore(ctx, ":memory:", migrations.FS, kr, []byte("aud-surface-hmac-32-bytes-len!!"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	bizDB, err := sql.Open("sqlite", "file:aud_surface_biz_"+strings.ReplaceAll(t.Name(), "/", "_")+"?mode=memory&cache=shared")
	if err != nil {
		t.Fatalf("open biz sqlite: %v", err)
	}
	t.Cleanup(func() { _ = bizDB.Close() })
	if _, err := bizDB.Exec(`CREATE TABLE orders (order_id TEXT PRIMARY KEY, status TEXT); INSERT INTO orders VALUES ('ord-1','paid');`); err != nil {
		t.Fatalf("seed bizDB: %v", err)
	}

	_ = st.UpsertDatasource(ctx, store.DatasourceRecord{
		ID: "demo-db", Name: "Demo DB", Dialect: "sqlite", Environment: "prod", Status: "connected",
	}, store.DatasourceConnection{RawPath: ":memory:"})

	an, _ := sqlast.NewAnalyzer(128, 2)
	dsReg := datasource.NewRegistry(st, datasource.NewNetGuard([]string{"127.0.0.1"}, true))
	dsReg.RegisterSQLiteDB("demo-db", bizDB)
	t.Cleanup(func() { _ = dsReg.Close() })

	execSvc := engine.NewExecutionService(st, executor.NewRegistry(executor.NewSQLReadExecutor(dsReg, an)), nil, nil, []byte("aud-param-key"))
	t.Cleanup(func() { _ = execSvc.Close() })

	def := contract.APIDefinition{
		API:    contract.APIMeta{ID: "commerce-orders", Name: "Orders", Kind: contract.KindSQLRead, Method: "GET", Path: "/v1/orders", DataSource: "demo-db"},
		SQL:    "SELECT order_id, status FROM orders WHERE status = :status",
		Params: []params.ParamDef{{Name: "status", Type: "TEXT", Source: "Query", Required: true}},
		Fields: []contract.FieldDef{{Name: "order_id", Type: "TEXT", Permission: contract.FieldAllowed}, {Name: "status", Type: "TEXT", Permission: contract.FieldAllowed}},
	}
	defBytes, _ := json.Marshal(def)
	if err := st.CreateRelease(ctx, store.ReleaseRecord{APIID: "commerce-orders", ReleaseNo: 1, Environment: "prod", DefinitionJSON: defBytes, DefinitionHash: "h1", CreatedBy: "admin"}); err != nil {
		t.Fatalf("CreateRelease: %v", err)
	}
	if err := st.UpsertConsumer(ctx, store.ConsumerRecord{ID: audienceTestConsumerID, Name: "Aud", Kind: "agent", Status: "active"}); err != nil {
		t.Fatalf("UpsertConsumer: %v", err)
	}
	secret := "bsql_c_aud_consumer_static_secret"
	if err := st.CreateConsumerCredential(ctx, store.ConsumerCredentialRecord{ID: "cc-aud", ConsumerID: audienceTestConsumerID, Name: "k1", Prefix: "bsql_c_aud", SecretHash: hash.SHA256Hex([]byte(secret))}); err != nil {
		t.Fatalf("CreateConsumerCredential: %v", err)
	}
	if err := st.UpsertBinding(ctx, store.AccessBindingRecord{ID: "b-aud", ConsumerID: audienceTestConsumerID, APIID: "commerce-orders", Environment: "prod", AllowedFields: []string{"order_id", "status"}, RateLimitPerMin: 120, ApprovedBy: "admin"}); err != nil {
		t.Fatalf("UpsertBinding: %v", err)
	}

	httpH := httpconsumer.NewHandler(execSvc, publicBase)
	httpH.SetPublicAudienceURL(publicBase)
	mcpH := mcpconsumer.NewHandler(execSvc)
	mcpH.SetPublicURL(publicBase)
	r := chi.NewRouter()
	httpH.Mount(r)
	mcpH.Mount(r)
	return r, execSvc, secret
}

func TestOAuthAudienceSurfaceSeparation(t *testing.T) {
	mint := func(t *testing.T, execSvc *engine.ExecutionService, aud string) string {
		t.Helper()
		tok, _, err := execSvc.IssueOAuthTokenWithAudience(audienceTestConsumerID, "client-aud", []string{"api:commerce-orders:prod"}, time.Hour, aud)
		if err != nil {
			t.Fatalf("IssueOAuthTokenWithAudience(%q): %v", aud, err)
		}
		return tok
	}
	do := func(r chi.Router, method, url, tok, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, url, strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+tok)
		if body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		req.Header.Set("Accept", "application/json, text/event-stream")
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, req)
		return rec
	}

	const initBody = `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"aud-test","version":"1"}}}`

	checkSeparation := func(t *testing.T, r chi.Router, requestOrigin, resourceBase string, execSvc *engine.ExecutionService) {
		t.Helper()
		httpTok := mint(t, execSvc, resourceBase)
		mcpTok := mint(t, execSvc, resourceBase+"/mcp")

		// HTTP token works on all /svc/* endpoints, never on /mcp.
		for _, path := range []string{"/svc/_catalog", "/svc/_openapi", "/svc/v1/orders?status=paid"} {
			if rec := do(r, http.MethodGet, requestOrigin+path, httpTok, ""); rec.Code != http.StatusOK {
				t.Fatalf("httpTok on %s = %d, want 200: %s", path, rec.Code, rec.Body.String())
			}
		}
		if rec := do(r, http.MethodPost, requestOrigin+"/mcp", httpTok, initBody); rec.Code != http.StatusUnauthorized {
			t.Fatalf("httpTok (aud=%s) must be rejected with 401 on /mcp, got %d: %s", resourceBase, rec.Code, rec.Body.String())
		}

		// MCP token passes authentication on /mcp, never on /svc/*.
		if rec := do(r, http.MethodPost, requestOrigin+"/mcp", mcpTok, initBody); rec.Code != http.StatusOK {
			t.Fatalf("mcpTok (aud=%s/mcp) on /mcp = %d, want 200 (non-401): %s", resourceBase, rec.Code, rec.Body.String())
		}
		if rec := do(r, http.MethodPost, requestOrigin+"/mcp", mcpTok, `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}`); rec.Code == http.StatusUnauthorized {
			t.Fatalf("mcpTok rejected with 401 on /mcp tools/list: %s", rec.Body.String())
		}
		for _, path := range []string{"/svc/_catalog", "/svc/v1/orders?status=paid"} {
			if rec := do(r, http.MethodGet, requestOrigin+path, mcpTok, ""); rec.Code != http.StatusUnauthorized {
				t.Fatalf("mcpTok (aud=%s/mcp) on %s must be 401, got %d: %s", resourceBase, path, rec.Code, rec.Body.String())
			}
		}

		// Audience-less OAuth tokens stay rejected on both surfaces.
		noAudTok := mint(t, execSvc, "")
		for _, tc := range []struct{ method, path, body string }{
			{http.MethodGet, "/svc/_catalog", ""},
			{http.MethodGet, "/svc/v1/orders?status=paid", ""},
			{http.MethodPost, "/mcp", initBody},
		} {
			if rec := do(r, tc.method, requestOrigin+tc.path, noAudTok, tc.body); rec.Code != http.StatusUnauthorized {
				t.Fatalf("audience-less token on %s = %d, want 401", tc.path, rec.Code)
			}
		}

		// Static bsql_c_* credentials are not audience-bound and keep working on both.
		staticSecret := "bsql_c_aud_consumer_static_secret"
		if rec := do(r, http.MethodGet, requestOrigin+"/svc/_catalog", staticSecret, ""); rec.Code != http.StatusOK {
			t.Fatalf("static credential on /svc/_catalog = %d, want 200: %s", rec.Code, rec.Body.String())
		}
		if rec := do(r, http.MethodPost, requestOrigin+"/mcp", staticSecret, initBody); rec.Code == http.StatusUnauthorized {
			t.Fatalf("static credential on /mcp returned 401: %s", rec.Body.String())
		}
	}

	t.Run("configured public base wins over request Host", func(t *testing.T) {
		r, execSvc, _ := setupAudienceSurfaceRouter(t, "https://public.example.com/")
		checkSeparation(t, r, "http://spoofed.internal:9999", "https://public.example.com", execSvc)

		// Tokens bound to the request origin must not be accepted when publicBases is set.
		requestOriginHTTPTok := mint(t, execSvc, "http://spoofed.internal:9999")
		if rec := do(r, http.MethodGet, "http://spoofed.internal:9999/svc/_catalog", requestOriginHTTPTok, ""); rec.Code != http.StatusUnauthorized {
			t.Fatalf("request-origin aud token must be rejected on /svc when public base configured, got %d", rec.Code)
		}
		requestOriginMCPTok := mint(t, execSvc, "http://spoofed.internal:9999/mcp")
		if rec := do(r, http.MethodPost, "http://spoofed.internal:9999/mcp", requestOriginMCPTok, initBody); rec.Code != http.StatusUnauthorized {
			t.Fatalf("request-origin /mcp aud token must be rejected on /mcp when public base configured, got %d", rec.Code)
		}
	})

	t.Run("RequestOrigin fallback when public base unset or blank", func(t *testing.T) {
		r, execSvc, _ := setupAudienceSurfaceRouter(t, "")
		origin := "http://data.local:8080"
		checkSeparation(t, r, origin, origin, execSvc)

		// Token bound to a different origin is rejected even with the right surface suffix.
		otherMCPTok := mint(t, execSvc, "http://other.local/mcp")
		if rec := do(r, http.MethodPost, origin+"/mcp", otherMCPTok, initBody); rec.Code != http.StatusUnauthorized {
			t.Fatalf("foreign-origin /mcp aud token must be rejected on /mcp, got %d", rec.Code)
		}
		otherHTTPTok := mint(t, execSvc, "http://other.local")
		if rec := do(r, http.MethodGet, origin+"/svc/_catalog", otherHTTPTok, ""); rec.Code != http.StatusUnauthorized {
			t.Fatalf("foreign-origin aud token must be rejected on /svc, got %d", rec.Code)
		}
	})
}
