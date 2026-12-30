package app_test

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	configassets "github.com/andylaijianbo/bastionsql/v2/config"
	adrassets "github.com/andylaijianbo/bastionsql/v2/docs/adr"
	"github.com/andylaijianbo/bastionsql/v2/internal/app"
	bconfig "github.com/andylaijianbo/bastionsql/v2/internal/config"
	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/demo"
	"github.com/andylaijianbo/bastionsql/v2/internal/governance"
	"github.com/andylaijianbo/bastionsql/v2/internal/governance/bundle"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/params"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqlite"
	"github.com/andylaijianbo/bastionsql/v2/web"
)

func testAssets() app.Assets {
	return app.Assets{
		WebFS:        web.Assets,
		MigrationsFS: migrations.FS,
		ConfigFS:     configassets.FS,
		AdrFS:        adrassets.FS,
	}
}

func buildSeededTestApp(t *testing.T, role string, dsn string) (*app.App, *demo.SeededInfo) {
	t.Helper()
	cfg := bconfig.Config{
		Mode:           "test",
		Role:           role,
		ListenAddr:     "127.0.0.1:0",
		StoreDialect:   "sqlite",
		StoreDSN:       dsn,
		MasterKeyID:    "k1",
		MasterKey:      "test-master-key-0123456789abcdef",
		AuditHMACKey:   "test-hmac-key-0123456789abcdef",
		ParamHashKey:   "test-param-key-0123456789abcdef",
		AllowPrivateIP: true,
	}
	return seedConfiguredTestApp(t, cfg)
}

func seedConfiguredTestApp(t *testing.T, cfg bconfig.Config) (*app.App, *demo.SeededInfo) {
	t.Helper()
	ctx := context.Background()
	if cfg.Role == bconfig.RoleData {
		// Simulate the control replica having migrated the shared metadata DB before
		// the data replica starts (role=data never runs DDL migrations itself). Keep
		// the handle open so an in-memory shared-cache DB survives for app.Build.
		keeper, err := sql.Open("sqlite", cfg.StoreDSN)
		if err != nil {
			t.Fatalf("open keeper sqlite conn: %v", err)
		}
		keeper.SetMaxOpenConns(1)
		if err := keeper.PingContext(ctx); err != nil {
			keeper.Close()
			t.Fatalf("ping keeper sqlite conn: %v", err)
		}
		if _, err := sqlite.Migrate(ctx, keeper, testAssets().MigrationsFS); err != nil {
			keeper.Close()
			t.Fatalf("pre-migrate sqlite metadata for role=data test: %v", err)
		}
		t.Cleanup(func() { _ = keeper.Close() })
	}
	rt, err := app.Build(ctx, cfg, testAssets())
	if err != nil {
		t.Fatalf("app.Build(role=%s): %v", cfg.Role, err)
	}
	t.Cleanup(func() { _ = rt.Close() })

	seeded, err := demo.Seed(ctx, rt.Store, rt.Governance)
	if err != nil {
		t.Fatalf("demo.Seed: %v", err)
	}
	t.Cleanup(func() { _ = seeded.Close() })
	rt.Datasources.RegisterSQLiteDB(seeded.Datasource, seeded.BusinessDB)
	_ = rt.ExecService.Catalog().Reload(ctx)
	return rt, seeded
}

func doReq(t *testing.T, handler http.Handler, method, path, bearer string, cookies []*http.Cookie, headers map[string]string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var rdr io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		rdr = bytes.NewReader(b)
	}
	req := httptest.NewRequest(method, path, rdr)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if strings.HasPrefix(path, "/mcp") {
		req.Header.Set("Accept", "application/json, text/event-stream")
	}
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	for _, c := range cookies {
		req.AddCookie(c)
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	rr := httptest.NewRecorder()
	handler.ServeHTTP(rr, req)
	return rr
}

func TestGate3RoleAndCredentialSeparationAndDeviceFlow(t *testing.T) {
	// 1. Control-only instance rejects Data Plane routes with 404
	ctrlApp, _ := buildSeededTestApp(t, bconfig.RoleControl, "file:gate3_ctrl?mode=memory&cache=shared")
	if rr := doReq(t, ctrlApp.Router, http.MethodGet, "/api/v1/system/info", demo.DemoAuthorToken, nil, nil, nil); rr.Code != http.StatusOK {
		t.Fatalf("control role /api/v1/system/info expected 200, got %d: %s", rr.Code, rr.Body.String())
	}
	if rr := doReq(t, ctrlApp.Router, http.MethodGet, "/svc/commerce/orders?env=prod", demo.DemoConsumerAIToken, nil, nil, nil); rr.Code != http.StatusNotFound {
		t.Fatalf("control role /svc/* expected 404, got %d: %s", rr.Code, rr.Body.String())
	}
	if rr := doReq(t, ctrlApp.Router, http.MethodPost, "/mcp", demo.DemoConsumerAIToken, nil, nil, map[string]any{"jsonrpc": "2.0", "id": 1, "method": "initialize"}); rr.Code != http.StatusNotFound {
		t.Fatalf("control role /mcp expected 404, got %d: %s", rr.Code, rr.Body.String())
	}

	// 2. Data-only instance rejects Control Plane routes with 404
	dataApp, _ := buildSeededTestApp(t, bconfig.RoleData, "file:gate3_data?mode=memory&cache=shared")
	if rr := doReq(t, dataApp.Router, http.MethodGet, "/svc/commerce/orders?env=prod", demo.DemoConsumerAIToken, nil, nil, nil); rr.Code != http.StatusOK {
		t.Fatalf("data role /svc/commerce/orders expected 200, got %d: %s", rr.Code, rr.Body.String())
	}
	if rr := doReq(t, dataApp.Router, http.MethodGet, "/api/v1/system/info", demo.DemoAuthorToken, nil, nil, nil); rr.Code != http.StatusNotFound {
		t.Fatalf("data role /api/v1/system/info expected 404, got %d: %s", rr.Code, rr.Body.String())
	}
	if rr := doReq(t, dataApp.Router, http.MethodPost, "/mcp-author", demo.DemoAuthorToken, nil, nil, map[string]any{"jsonrpc": "2.0", "id": 1, "method": "tools/list"}); rr.Code != http.StatusNotFound {
		t.Fatalf("data role /mcp-author expected 404, got %d: %s", rr.Code, rr.Body.String())
	}

	// 3. Cross-credential rejection on role=all + Session CSRF + Device flow
	allApp, _ := buildSeededTestApp(t, bconfig.RoleAll, "file:gate3_all?mode=memory&cache=shared")

	// Consumer token bsql_c_* MUST be rejected on /api/v1/* and /mcp-author
	if rr := doReq(t, allApp.Router, http.MethodGet, "/api/v1/datasources", demo.DemoConsumerAIToken, nil, nil, nil); rr.Code != http.StatusForbidden {
		t.Fatalf("consumer token on /api/v1/datasources expected 403, got %d", rr.Code)
	}
	if rr := doReq(t, allApp.Router, http.MethodPost, "/mcp-author", demo.DemoConsumerAIToken, nil, nil, map[string]any{"jsonrpc": "2.0", "id": 1, "method": "tools/list"}); rr.Code != http.StatusForbidden {
		t.Fatalf("consumer token on /mcp-author expected 403, got %d", rr.Code)
	}

	// Author token bsql_a_* MUST be rejected on /svc/* and /mcp
	if rr := doReq(t, allApp.Router, http.MethodGet, "/svc/commerce/orders?env=prod", demo.DemoAuthorToken, nil, nil, nil); rr.Code != http.StatusUnauthorized {
		t.Fatalf("author token on /svc/* expected 401, got %d", rr.Code)
	}
	if rr := doReq(t, allApp.Router, http.MethodPost, "/mcp", demo.DemoAuthorToken, nil, nil, map[string]any{"jsonrpc": "2.0", "id": 1, "method": "tools/list"}); rr.Code != http.StatusUnauthorized {
		t.Fatalf("author token on /mcp expected 401, got %d", rr.Code)
	}

	// Interactive cookie login + CSRF guard + Device-Code flow
	loginRR := doReq(t, allApp.Router, http.MethodPost, "/auth/login", "", nil, nil, map[string]string{
		"username": "admin",
		"password": demo.DemoPassword,
	})
	if loginRR.Code != http.StatusOK {
		t.Fatalf("login failed (%d): %s", loginRR.Code, loginRR.Body.String())
	}
	var loginPayload struct {
		Authenticated bool   `json:"authenticated"`
		CSRFToken     string `json:"csrfToken"`
	}
	_ = json.Unmarshal(loginRR.Body.Bytes(), &loginPayload)
	cookies := loginRR.Result().Cookies()
	if !loginPayload.Authenticated || loginPayload.CSRFToken == "" || len(cookies) == 0 {
		t.Fatalf("unexpected login response: %s", loginRR.Body.String())
	}

	// Cookie POST without X-Bastion-CSRF MUST be 403
	if rr := doReq(t, allApp.Router, http.MethodPost, "/api/v1/apis/commerce-orders/lock", "", cookies, nil, nil); rr.Code != http.StatusForbidden {
		t.Fatalf("cookie POST without CSRF header expected 403, got %d", rr.Code)
	}
	// Cookie POST with valid X-Bastion-CSRF succeeds
	if rr := doReq(t, allApp.Router, http.MethodPost, "/api/v1/apis/commerce-orders/lock", "", cookies, map[string]string{"X-Bastion-CSRF": loginPayload.CSRFToken}, nil); rr.Code != http.StatusOK {
		t.Fatalf("cookie POST with CSRF header expected 200, got %d: %s", rr.Code, rr.Body.String())
	}

	// Device-code flow mints a working bsql_a_* author token
	devStart := doReq(t, allApp.Router, http.MethodPost, "/auth/device/start", "", nil, nil, nil)
	var devResp struct {
		DeviceCode string `json:"deviceCode"`
		UserCode   string `json:"userCode"`
	}
	_ = json.Unmarshal(devStart.Body.Bytes(), &devResp)
	if devStart.Code != http.StatusOK || devResp.DeviceCode == "" || devResp.UserCode == "" {
		t.Fatalf("device start failed: %s", devStart.Body.String())
	}
	devApprove := doReq(t, allApp.Router, http.MethodPost, "/auth/device/approve", "", cookies, map[string]string{"X-Bastion-CSRF": loginPayload.CSRFToken}, map[string]any{
		"userCode": devResp.UserCode,
		"approve":  true,
	})
	if devApprove.Code != http.StatusOK {
		t.Fatalf("device approve failed (%d): %s", devApprove.Code, devApprove.Body.String())
	}
	devTokRR := doReq(t, allApp.Router, http.MethodPost, "/auth/device/token", "", nil, nil, map[string]string{"deviceCode": devResp.DeviceCode})
	var tokResp struct {
		Status string `json:"status"`
		Token  string `json:"token"`
	}
	_ = json.Unmarshal(devTokRR.Body.Bytes(), &tokResp)
	if tokResp.Status != "approved" || !strings.HasPrefix(tokResp.Token, "bsql_a_") {
		t.Fatalf("device token exchange failed: %s", devTokRR.Body.String())
	}
}

func TestGate4GovernanceLockSoDAcceptanceActivateRollbackAndAudit(t *testing.T) {
	rt, _ := buildSeededTestApp(t, bconfig.RoleAll, "file:gate4_gov?mode=memory&cache=shared")

	// 1. Exclusive Edit Lock contention -> 409 BASTION_LOCK_HELD
	if rr := doReq(t, rt.Router, http.MethodPost, "/api/v1/apis/commerce-orders/lock", demo.DemoAuthorToken, nil, nil, nil); rr.Code != http.StatusOK {
		t.Fatalf("author acquire lock expected 200, got %d: %s", rr.Code, rr.Body.String())
	}
	lockConflict := doReq(t, rt.Router, http.MethodPost, "/api/v1/apis/commerce-orders/lock", demo.DemoAliceOBOToken, nil, nil, nil)
	if lockConflict.Code != http.StatusConflict || !strings.Contains(lockConflict.Body.String(), "BASTION_LOCK_HELD") {
		t.Fatalf("expected 409 BASTION_LOCK_HELD for second author, got %d: %s", lockConflict.Code, lockConflict.Body.String())
	}

	// 2. Propose v2 candidate on commerce-orders with additional computed alias `region_tag` & automated HTTP+MCP acceptance
	v2Def := contract.APIDefinition{
		API: contract.APIMeta{
			ID:         "commerce-orders",
			Name:       "Commerce Orders Query",
			Kind:       contract.KindSQLRead,
			Toolset:    "commerce",
			Method:     "GET",
			Path:       "/commerce/orders",
			DataSource: demo.DemoDatasourceID,
			Limits:     contract.LimitsConfig{TimeoutMs: 3000, MaxRows: 50},
		},
		SQL: `SELECT id, order_no, customer_email, status, total_cents, region, 'v2' AS api_ver FROM orders WHERE (:status IS NULL OR status = :status) ORDER BY id ASC`,
		Params: []params.ParamDef{
			{Name: "status", Type: "STRING", Required: false},
		},
		Fields: []contract.FieldDef{
			{Name: "id", Type: "INTEGER", Permission: contract.FieldAllowed},
			{Name: "order_no", Type: "TEXT", Permission: contract.FieldAllowed},
			{Name: "customer_email", Type: "TEXT", Permission: contract.FieldMasked, Mask: "email"},
			{Name: "status", Type: "TEXT", Permission: contract.FieldAllowed},
			{Name: "total_cents", Type: "INTEGER", Permission: contract.FieldAllowed},
			{Name: "region", Type: "TEXT", Permission: contract.FieldAllowed},
			{Name: "api_ver", Type: "TEXT", Permission: contract.FieldAllowed},
		},
	}

	propRR := doReq(t, rt.Router, http.MethodPost, "/api/v1/candidates", demo.DemoAuthorToken, nil, nil, map[string]any{
		"apiId":       "commerce-orders",
		"environment": "prod",
		"definition":  v2Def,
		"acceptanceCases": []governance.AcceptanceCase{
			{Name: "v2-has-api-ver", Params: map[string]any{"status": "paid"}, ExpectMinRows: 1, ExpectFields: []string{"api_ver", "order_no"}},
		},
	})
	if propRR.Code != http.StatusOK {
		t.Fatalf("propose candidate failed (%d): %s", propRR.Code, propRR.Body.String())
	}
	var propBody struct {
		Candidate struct {
			ID string `json:"id"`
		} `json:"candidate"`
		Risk struct {
			Acceptance *governance.AcceptanceReport `json:"acceptance"`
		} `json:"risk"`
	}
	_ = json.Unmarshal(propRR.Body.Bytes(), &propBody)
	if propBody.Candidate.ID == "" {
		t.Fatalf("missing candidate id: %s", propRR.Body.String())
	}
	if propBody.Risk.Acceptance == nil || !propBody.Risk.Acceptance.Passed || len(propBody.Risk.Acceptance.Cases) == 0 {
		t.Fatalf("expected dual HTTP+MCP acceptance report to pass automatically, got: %s", propRR.Body.String())
	}
	if !propBody.Risk.Acceptance.Cases[0].HTTPOK || !propBody.Risk.Acceptance.Cases[0].MCPOK {
		t.Fatalf("expected both httpOk=true and mcpOk=true, got: %+v", propBody.Risk.Acceptance.Cases[0])
	}

	// 3. Separation of Duties: author CANNOT self-approve own candidate -> 403
	if selfApp := doReq(t, rt.Router, http.MethodPost, "/api/v1/candidates/"+propBody.Candidate.ID+"/approve", demo.DemoAuthorToken, nil, nil, map[string]string{"comment": "self"}); selfApp.Code != http.StatusForbidden {
		t.Fatalf("self-approval expected 403, got %d: %s", selfApp.Code, selfApp.Body.String())
	}

	// 4. Reviewer approves and activates candidate -> Data Plane serves api_ver="v2" immediately via EventBus!
	if revApp := doReq(t, rt.Router, http.MethodPost, "/api/v1/candidates/"+propBody.Candidate.ID+"/approve", demo.DemoReviewerToken, nil, nil, map[string]string{"comment": "looks good"}); revApp.Code != http.StatusOK {
		t.Fatalf("reviewer approve expected 200, got %d: %s", revApp.Code, revApp.Body.String())
	}
	if actRR := doReq(t, rt.Router, http.MethodPost, "/api/v1/candidates/"+propBody.Candidate.ID+"/activate", demo.DemoReviewerToken, nil, nil, nil); actRR.Code != http.StatusOK {
		t.Fatalf("activate candidate expected 200, got %d: %s", actRR.Code, actRR.Body.String())
	}

	var v2Consume *httptest.ResponseRecorder
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); {
		v2Consume = doReq(t, rt.Router, http.MethodGet, "/svc/commerce/orders?env=prod&status=paid", demo.DemoConsumerAIToken, nil, nil, nil)
		if v2Consume.Code == http.StatusOK && strings.Contains(v2Consume.Body.String(), `"api_ver":"v2"`) {
			break
		}
		time.Sleep(150 * time.Millisecond) // the demo key allows 120 requests per minute
	}
	if v2Consume.Code != http.StatusOK || !strings.Contains(v2Consume.Body.String(), `"api_ver":"v2"`) {
		t.Fatalf("expected Data Plane to immediately serve v2 release with api_ver=v2, got (%d): %s", v2Consume.Code, v2Consume.Body.String())
	}

	// 5. Immutable Rollback to v1 creates release v3 and immediately restores v1 contract on Data Plane
	rbRR := doReq(t, rt.Router, http.MethodPost, "/api/v1/apis/commerce-orders/rollback", demo.DemoReviewerToken, nil, nil, map[string]any{
		"targetVersion": 1,
		"environment":   "prod",
	})
	if rbRR.Code != http.StatusOK {
		t.Fatalf("rollback failed (%d): %s", rbRR.Code, rbRR.Body.String())
	}
	var v3Consume *httptest.ResponseRecorder
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); {
		v3Consume = doReq(t, rt.Router, http.MethodGet, "/svc/commerce/orders?env=prod&status=paid", demo.DemoConsumerAIToken, nil, nil, nil)
		if v3Consume.Code == http.StatusOK && !strings.Contains(v3Consume.Body.String(), `"api_ver"`) {
			break
		}
		time.Sleep(150 * time.Millisecond) // the demo key allows 120 requests per minute
	}
	if v3Consume.Code != http.StatusOK || strings.Contains(v3Consume.Body.String(), `"api_ver"`) {
		t.Fatalf("expected rolled back release to omit v2 api_ver field, got (%d): %s", v3Consume.Code, v3Consume.Body.String())
	}

	// 6. Audit chain integrity passes across all governance events
	auditRR := doReq(t, rt.Router, http.MethodGet, "/api/v1/audit", demo.DemoReviewerToken, nil, nil, nil)
	if auditRR.Code != http.StatusOK || !strings.Contains(auditRR.Body.String(), `"verified":true`) {
		t.Fatalf("audit verification failed (%d): %s", auditRR.Code, auditRR.Body.String())
	}
}

func TestGate5MCPAuthorSixToolsAndForbiddenLifecycle(t *testing.T) {
	rt, _ := buildSeededTestApp(t, bconfig.RoleAll, "file:gate5_mcpauthor?mode=memory&cache=shared")

	// 1. tools/list returns strictly the 6 safe authoring tools
	listRR := doReq(t, rt.Router, http.MethodPost, "/mcp-author", demo.DemoAuthorToken, nil, nil, map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "tools/list",
	})
	if listRR.Code != http.StatusOK {
		t.Fatalf("tools/list failed (%d): %s", listRR.Code, listRR.Body.String())
	}
	var listResp struct {
		Result struct {
			Tools []struct {
				Name string `json:"name"`
			} `json:"tools"`
		} `json:"result"`
	}
	_ = json.Unmarshal(listRR.Body.Bytes(), &listResp)
	if len(listResp.Result.Tools) != 6 {
		t.Fatalf("expected strictly 6 tools on /mcp-author, got %d: %+v", len(listResp.Result.Tools), listResp.Result.Tools)
	}

	// 2. Schema introspection over /mcp-author succeeds
	schemaRR := doReq(t, rt.Router, http.MethodPost, "/mcp-author", demo.DemoAuthorToken, nil, nil, map[string]any{
		"jsonrpc": "2.0",
		"id":      2,
		"method":  "tools/call",
		"params": map[string]any{
			"name":      "bastion_author_introspect_schema",
			"arguments": map[string]any{"datasourceId": demo.DemoDatasourceID},
		},
	})
	if schemaRR.Code != http.StatusOK || !strings.Contains(schemaRR.Body.String(), `"orders"`) || !strings.Contains(schemaRR.Body.String(), `"inventory"`) {
		t.Fatalf("schema introspection failed (%d): %s", schemaRR.Code, schemaRR.Body.String())
	}

	// 3. Forbidden lifecycle tools MUST fail with BASTION_FORBIDDEN
	for _, forbidden := range []string{"approve_candidate", "bastion_author_activate_release", "rollback_release", "publish_api"} {
		forbRR := doReq(t, rt.Router, http.MethodPost, "/mcp-author", demo.DemoAuthorToken, nil, nil, map[string]any{
			"jsonrpc": "2.0",
			"id":      3,
			"method":  "tools/call",
			"params":  map[string]any{"name": forbidden, "arguments": map[string]any{}},
		})
		if !strings.Contains(forbRR.Body.String(), "BASTION_FORBIDDEN") {
			t.Fatalf("expected BASTION_FORBIDDEN for %q on /mcp-author, got: %s", forbidden, forbRR.Body.String())
		}
	}
}

func TestOpsMetricsKeyRotateAndSnapshotBundle(t *testing.T) {
	rt, _ := buildSeededTestApp(t, bconfig.RoleAll, "file:ops_rotate?mode=memory&cache=shared")

	// 1. Prometheus /metrics endpoint works
	metricsRR := doReq(t, rt.Router, http.MethodGet, "/metrics", "", nil, nil, nil)
	if metricsRR.Code != http.StatusOK || !strings.Contains(metricsRR.Body.String(), "bastionsql_up") || !strings.Contains(metricsRR.Body.String(), "bastionsql_wasm_warmup_ms") {
		t.Fatalf("unexpected /metrics response (%d): %s", metricsRR.Code, metricsRR.Body.String())
	}

	// 2. Rotate AES-256-GCM key k1 -> k2 and verify datasource remains healthy & decryptable
	if err := rt.KeyRing.RotateActive("k2", []byte("rotated-master-key-abcdef012345")); err != nil {
		t.Fatalf("RotateActive failed: %v", err)
	}
	reencCount, err := rt.Store.ReEncryptAllDatasources(context.Background())
	if err != nil || reencCount < 1 {
		t.Fatalf("ReEncryptAllDatasources count=%d err=%v", reencCount, err)
	}
	tc := rt.Datasources.TestConnection(context.Background(), demo.DemoDatasourceID)
	if !tc.OK {
		t.Fatalf("datasource connection failed after key rotation: %s", tc.Error)
	}

	// 3. Export bundle redacts secrets and imports cleanly into fresh SQLite store
	snap, err := bundle.Export(context.Background(), rt.Store)
	if err != nil {
		t.Fatalf("bundle.Export failed: %v", err)
	}
	rawSnap, _ := json.Marshal(snap)
	if strings.Contains(string(rawSnap), "encrypted_connection") || strings.Contains(string(rawSnap), demo.DemoConsumerAIToken) {
		t.Fatalf("exported snapshot leaked secret material!")
	}

	kr2, _ := crypto.NewKeyRing("k1", []byte("fresh-master-key"))
	st2, err := sqlite.NewStore(context.Background(), ":memory:", migrations.FS, kr2, []byte("test-hmac-key-0123456789abcdef"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = st2.Close() }()

	sum, err := bundle.Import(context.Background(), st2, "restore-admin", snap)
	if err != nil || sum.ImportedAPIs != 4 || sum.ImportedConsumers != 2 {
		t.Fatalf("unexpected bundle.Import summary: %+v err=%v", sum, err)
	}

	// A store with a different audit HMAC key cannot verify the snapshot.
	st3, err := sqlite.NewStore(context.Background(), ":memory:", migrations.FS, kr2, []byte("unrelated-hmac-key"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = st3.Close() }()
	if _, err := bundle.Import(context.Background(), st3, "restore-admin", snap); err == nil {
		t.Fatalf("expected import with a mismatched HMAC key to fail")
	}
}

func TestShutdownDrainsWorkbenchEvents(t *testing.T) {
	rt, _ := buildSeededTestApp(t, bconfig.RoleAll, "file:stream_shutdown?mode=memory&cache=shared")
	server := httptest.NewServer(rt.Router)
	defer server.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, server.URL+"/api/v1/events", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+demo.DemoAuthorToken)
	resp, err := server.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("events returned %d", resp.StatusCode)
	}
	rt.StopStreams()
	rt.StopStreams()
	data, err := io.ReadAll(resp.Body)
	if err != nil || !bytes.Contains(data, []byte("bastionsql-events-ready")) {
		t.Fatalf("stream did not drain cleanly: %q, %v", data, err)
	}
}
