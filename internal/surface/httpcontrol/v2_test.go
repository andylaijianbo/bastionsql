package httpcontrol

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/governance"
	"github.com/andylaijianbo/bastionsql/v2/internal/governance/policy"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/hash"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/rbac"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqlite"
	"github.com/go-chi/chi/v5"
)

// v2Fixture is a seeded store behind a mounted handler (both /api/v1 and /api/v2).
type v2Fixture struct {
	st     *sqlite.Store
	r      chi.Router
	tokens map[string]string
}

func newV2Fixture(t *testing.T, dsn string) *v2Fixture {
	t.Helper()
	ctx := context.Background()
	st := newControlFixStore(t, dsn, "ctrl-hmac-test-secret-0123456789")
	for _, acc := range []store.AccountRecord{
		{ID: "viewer", Name: "Viewer", Kind: "human", Roles: []string{rbac.RoleViewer}, Status: "active"},
		{ID: "dev1", Name: "Dev One", Kind: "human", Roles: []string{rbac.RoleAuthor}, Status: "active"},
	} {
		if err := st.UpsertAccount(ctx, acc); err != nil {
			t.Fatalf("UpsertAccount(%s): %v", acc.ID, err)
		}
	}
	tokens := createControlTokens(t, st, "admin", "reviewer", "viewer", "dev1")

	if err := st.UpsertConsumer(ctx, store.ConsumerRecord{ID: "cons_seed", Name: "Seed App", Kind: "service", Status: "active"}); err != nil {
		t.Fatalf("UpsertConsumer: %v", err)
	}
	if err := st.UpsertDatasource(ctx, store.DatasourceRecord{ID: "ds_prod", Name: "Prod", Dialect: "sqlite", Environment: "prod", Status: "healthy"}, store.DatasourceConnection{}); err != nil {
		t.Fatalf("UpsertDatasource: %v", err)
	}
	for _, id := range []string{"orders_v2", "batch_one", "batch_two"} {
		def := contract.APIDefinition{
			API: contract.APIMeta{ID: id, Name: id, Kind: contract.KindSQLRead, Method: "GET", Path: "/v2test/" + id},
			SQL: "SELECT id, status FROM orders",
		}
		defJSON, _ := json.Marshal(def)
		defHash, _ := hash.DefinitionHash(def)
		if err := st.UpsertAPI(ctx, store.APIRecord{ID: id, Name: id, ActiveReleaseNo: 1}); err != nil {
			t.Fatalf("UpsertAPI(%s): %v", id, err)
		}
		for _, env := range []string{"dev", "prod"} {
			if err := st.CreateRelease(ctx, store.ReleaseRecord{APIID: id, ReleaseNo: 1, Environment: env, DefinitionJSON: defJSON, DefinitionHash: defHash, CreatedBy: "admin"}); err != nil {
				t.Fatalf("CreateRelease(%s,%s): %v", id, env, err)
			}
		}
	}

	gov := governance.NewService(st, &policy.Policy{Version: "1", ADR: "0030", Hash: "p1"}, governance.Options{})
	r := chi.NewRouter()
	NewHandler(st, gov, nil, nil, nil).Mount(r)
	return &v2Fixture{st: st, r: r, tokens: tokens}
}

func (f *v2Fixture) do(method, path, who string, body any) (*httptest.ResponseRecorder, []byte) {
	return doControlReq(f.r, method, path, f.tokens[who], body)
}

// v2CreateCases are the create endpoints that answer 201 on /api/v2, with a
// request body that works against the fixture. Repeating a body across
// versions must be safe: the creates are upserts or take caller-chosen ids.
var v2CreateCases = []struct {
	path     string
	body     any
	volatile []string // response keys whose value differs per call (generated ids, secrets)
}{
	{"/datasources", map[string]any{"id": "ds_v2", "name": "Sales", "dialect": "sqlite"}, nil},
	{"/apis", map[string]any{"id": "draft_v2", "definition": map[string]any{
		"api": map[string]any{"id": "draft_v2", "name": "Draft", "kind": string(contract.KindSQLRead), "method": "GET", "path": "/v2test/draft"},
		"sql": "SELECT id, status FROM orders"}}, nil},
	{"/candidates", map[string]any{"apiId": "orders_v2", "environment": "dev", "definition": map[string]any{
		"api": map[string]any{"id": "orders_v2", "name": "Orders", "kind": string(contract.KindSQLRead), "method": "GET", "path": "/v2test/orders_v2"},
		"sql": "SELECT id, status FROM orders"}}, []string{"id"}},
	{"/consumers", map[string]any{"id": "cons_new", "name": "New App"}, nil},
	{"/bindings", map[string]any{"id": "bind_v2", "consumerId": "cons_seed", "apiId": "orders_v2", "environment": "prod", "rateLimitPerMin": 60}, nil},
	{"/access-requests", map[string]any{"consumerId": "cons_seed", "apiId": "orders_v2", "environment": "prod", "reason": "need data"}, []string{"id"}},
	{"/write-tickets", map[string]any{"apiId": "orders_v2", "environment": "prod", "maxEstimatedRows": 10, "reason": "fix"}, []string{"id"}},
	{"/accounts", map[string]any{"id": "acct_new", "name": "New Account", "roles": []string{"viewer"}}, nil},
	{"/roles", map[string]any{"id": "custom_ro", "name": "Custom RO", "permissions": []string{"api:read"}}, nil},
	{"/webhooks", map[string]any{"id": "wh_v2", "name": "Hook", "url": "https://example.com/hook", "events": []string{"candidate.approved"}}, nil},
	{"/components", map[string]any{"id": "comp_v2", "kind": "mask_profile", "name": "Mask", "spec": map[string]any{"fields": []map[string]any{{"name": "email", "permission": "Masked", "mask": "email"}}}}, nil},
	{"/release-batches", map[string]any{"id": "batch_v2", "name": "Batch", "items": []map[string]any{
		{"apiId": "batch_one", "sourceEnvironment": "dev", "releaseNo": 1, "baseReleaseNo": 1, "targetDataSource": "ds_prod"},
		{"apiId": "batch_two", "sourceEnvironment": "dev", "releaseNo": 1, "baseReleaseNo": 1, "targetDataSource": "ds_prod"}}}, nil},
	{"/accounts/dev1/tokens", map[string]any{"name": "ci", "expiresInDays": 7}, []string{"tokenId", "token", "prefix", "expiresAt"}},
}

var rfc3339 = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}`)

// normalize masks volatile values so two responses to equal requests compare
// equal when everything else, including key sets and types, is identical.
func normalize(v any, volatile map[string]bool) any {
	switch x := v.(type) {
	case map[string]any:
		out := make(map[string]any, len(x))
		for k, val := range x {
			if volatile[k] {
				out[k] = "<volatile>"
				continue
			}
			out[k] = normalize(val, volatile)
		}
		return out
	case []any:
		out := make([]any, len(x))
		for i, val := range x {
			out[i] = normalize(val, volatile)
		}
		return out
	case string:
		if rfc3339.MatchString(x) {
			return "<time>"
		}
	}
	return v
}

func normalizedJSON(t *testing.T, raw []byte, volatileKeys []string) string {
	t.Helper()
	var v any
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatalf("response is not JSON: %v: %s", err, raw)
	}
	volatile := map[string]bool{}
	for _, k := range volatileKeys {
		volatile[k] = true
	}
	out, _ := json.Marshal(normalize(v, volatile))
	return string(out)
}

func TestControlAPIV2Auth(t *testing.T) {
	f := newV2Fixture(t, "file:ctrl_v2_auth?mode=memory&cache=shared")

	req := httptest.NewRequest(http.MethodGet, "/api/v2/accounts", nil)
	rec := httptest.NewRecorder()
	f.r.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated /api/v2/accounts = %d, want 401", rec.Code)
	}
	if rec, body := f.do(http.MethodGet, "/api/v2/accounts", "admin", nil); rec.Code != http.StatusOK {
		t.Fatalf("admin GET /api/v2/accounts = %d body=%s", rec.Code, body)
	}
	// RBAC is identical on both versions.
	for _, prefix := range []string{"/api/v1", "/api/v2"} {
		if rec, _ := f.do(http.MethodGet, prefix+"/accounts", "viewer", nil); rec.Code != http.StatusForbidden {
			t.Fatalf("viewer GET %s/accounts = %d, want 403", prefix, rec.Code)
		}
		if rec, _ := f.do(http.MethodPost, prefix+"/accounts", "viewer", map[string]any{"id": "x", "name": "X"}); rec.Code != http.StatusForbidden {
			t.Fatalf("viewer POST %s/accounts = %d, want 403", prefix, rec.Code)
		}
		if rec, _ := f.do(http.MethodGet, prefix+"/whoami", "viewer", nil); rec.Code != http.StatusOK {
			t.Fatalf("viewer GET %s/whoami = %d, want 200", prefix, rec.Code)
		}
	}
}

func TestControlAPIV2CreatesReturn201(t *testing.T) {
	f := newV2Fixture(t, "file:ctrl_v2_creates?mode=memory&cache=shared")
	for _, tc := range v2CreateCases {
		t.Run(tc.path, func(t *testing.T) {
			rec1, raw1 := f.do(http.MethodPost, "/api/v1"+tc.path, "admin", tc.body)
			if rec1.Code != http.StatusOK {
				t.Fatalf("v1 POST %s = %d, want 200 body=%s", tc.path, rec1.Code, raw1)
			}
			if loc := rec1.Header().Get("Location"); loc != "" {
				t.Fatalf("v1 POST %s sent Location %q", tc.path, loc)
			}
			rec2, raw2 := f.do(http.MethodPost, "/api/v2"+tc.path, "admin", tc.body)
			if rec2.Code != http.StatusCreated {
				t.Fatalf("v2 POST %s = %d, want 201 body=%s", tc.path, rec2.Code, raw2)
			}
			if a, b := normalizedJSON(t, raw1, tc.volatile), normalizedJSON(t, raw2, tc.volatile); a != b {
				t.Fatalf("v2 body differs from v1:\n v1 %s\n v2 %s", a, b)
			}
		})
	}
}

func TestControlAPIV2CreateErrorsKeepStatus(t *testing.T) {
	f := newV2Fixture(t, "file:ctrl_v2_create_errors?mode=memory&cache=shared")
	// A failed create is not a 201: errors keep their v1 status and problem body.
	rec, body := f.do(http.MethodPost, "/api/v2/datasources", "admin", map[string]any{"id": "bad"})
	if rec.Code != http.StatusBadRequest || rec.Header().Get("Location") != "" {
		t.Fatalf("v2 invalid create = %d Location=%q body=%s, want 400 without Location", rec.Code, rec.Header().Get("Location"), body)
	}
	if rec, _ := f.do(http.MethodPost, "/api/v2/datasources", "viewer", map[string]any{"name": "x", "dialect": "sqlite"}); rec.Code != http.StatusForbidden {
		t.Fatalf("v2 forbidden create = %d, want 403", rec.Code)
	}
}

func TestControlAPIV2LocationHeaders(t *testing.T) {
	f := newV2Fixture(t, "file:ctrl_v2_location?mode=memory&cache=shared")
	rec, body := f.do(http.MethodPost, "/api/v2/apis", "admin", v2CreateCases[1].body)
	if rec.Code != http.StatusCreated || rec.Header().Get("Location") != "/api/v2/apis/draft_v2" {
		t.Fatalf("POST /api/v2/apis = %d Location=%q body=%s", rec.Code, rec.Header().Get("Location"), body)
	}
	if rec, body := f.do(http.MethodGet, rec.Header().Get("Location"), "admin", nil); rec.Code != http.StatusOK {
		t.Fatalf("GET Location = %d body=%s", rec.Code, body)
	}
	rec, body = f.do(http.MethodPost, "/api/v2/accounts/dev1/tokens", "admin", map[string]any{"name": "ci"})
	if rec.Code != http.StatusCreated || rec.Header().Get("Location") != "/api/v2/accounts/dev1/tokens" {
		t.Fatalf("POST /api/v2/accounts/dev1/tokens = %d Location=%q body=%s", rec.Code, rec.Header().Get("Location"), body)
	}
	if rec, _ := f.do(http.MethodPost, "/api/v2/consumers", "admin", map[string]any{"id": "c_loc", "name": "C"}); rec.Header().Get("Location") != "" {
		t.Fatalf("creates without a canonical GET URL must not send Location, got %q", rec.Header().Get("Location"))
	}
}

func TestControlAPIV2RenamedRoutes(t *testing.T) {
	f := newV2Fixture(t, "file:ctrl_v2_renamed?mode=memory&cache=shared")
	issue := func(account string) (id, raw string) {
		t.Helper()
		rec, body := f.do(http.MethodPost, "/api/v2/accounts/"+account+"/tokens", "admin", map[string]any{"name": "t"})
		var out struct {
			TokenID string `json:"tokenId"`
			Token   string `json:"token"`
		}
		if err := json.Unmarshal(body, &out); err != nil || rec.Code != http.StatusCreated || out.TokenID == "" {
			t.Fatalf("issue token for %s = %d body=%s", account, rec.Code, body)
		}
		return out.TokenID, out.Token
	}
	usable := func(raw string) bool {
		rec, _ := doControlReq(f.r, http.MethodGet, "/api/v2/whoami", raw, nil)
		return rec.Code == http.StatusOK
	}

	// Old namespaces are gone from v2 and still served by v1.
	if rec, _ := f.do(http.MethodPost, "/api/v2/iam/accounts/dev1/revoke-sessions", "admin", nil); rec.Code != http.StatusNotFound {
		t.Fatalf("/api/v2/iam/accounts/{id}/revoke-sessions = %d, want 404", rec.Code)
	}
	if rec, _ := f.do(http.MethodDelete, "/api/v2/author-tokens/atok_dev1", "admin", nil); rec.Code != http.StatusNotFound && rec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("/api/v2/author-tokens/{id} = %d, want 404", rec.Code)
	}
	if rec, body := f.do(http.MethodPost, "/api/v1/iam/accounts/viewer/revoke-sessions", "admin", nil); rec.Code != http.StatusOK {
		t.Fatalf("v1 revoke-sessions = %d body=%s", rec.Code, body)
	}

	// DELETE /api/v2/accounts/{id}/tokens/{tokenId}
	devTok, devRaw := issue("dev1")
	adminTokID, _ := issue("admin")
	if rec, body := f.do(http.MethodDelete, "/api/v2/accounts/viewer/tokens/"+devTok, "admin", nil); rec.Code != http.StatusNotFound {
		t.Fatalf("revoke through the wrong account = %d, want 404 body=%s", rec.Code, body)
	}
	if !usable(devRaw) {
		t.Fatal("token was revoked through the wrong account")
	}
	if rec, _ := f.do(http.MethodDelete, "/api/v2/accounts/admin/tokens/"+devTok, "dev1", nil); rec.Code != http.StatusForbidden {
		t.Fatalf("non-admin revoking another account's token = %d, want 403", rec.Code)
	}
	if rec, body := f.do(http.MethodDelete, "/api/v2/accounts/dev1/tokens/"+devTok, "dev1", nil); rec.Code != http.StatusOK {
		t.Fatalf("owner revoke = %d body=%s", rec.Code, body)
	}
	if usable(devRaw) {
		t.Fatal("revoked token still authenticates")
	}
	if rec, body := f.do(http.MethodDelete, "/api/v2/accounts/admin/tokens/"+adminTokID, "admin", nil); rec.Code != http.StatusOK {
		t.Fatalf("admin revoke own token = %d body=%s", rec.Code, body)
	}

	// POST /api/v2/accounts/{id}/revoke-sessions
	_, devRaw = issue("dev1")
	if rec, _ := f.do(http.MethodPost, "/api/v2/accounts/dev1/revoke-sessions", "dev1", nil); rec.Code != http.StatusForbidden {
		t.Fatalf("non-admin revoke-sessions = %d, want 403", rec.Code)
	}
	rec, body := f.do(http.MethodPost, "/api/v2/accounts/dev1/revoke-sessions", "admin", nil)
	if rec.Code != http.StatusOK || !strings.Contains(string(body), `"revoked":true`) {
		t.Fatalf("v2 revoke-sessions = %d body=%s (actions stay 200)", rec.Code, body)
	}
	if usable(devRaw) {
		t.Fatal("tokens survived revoke-sessions")
	}
	if rec, _ := f.do(http.MethodPost, "/api/v2/accounts/missing/revoke-sessions", "admin", nil); rec.Code != http.StatusNotFound {
		t.Fatalf("revoke-sessions for unknown account = %d, want 404", rec.Code)
	}
}

func TestControlAPIV2ActionsAndReadsStay200(t *testing.T) {
	f := newV2Fixture(t, "file:ctrl_v2_actions?mode=memory&cache=shared")
	for _, prefix := range []string{"/api/v1", "/api/v2"} {
		for _, p := range []string{"/apis/orders_v2/lock", "/consumers/cons_seed/status", "/apis/orders_v2/cache/purge", "/apis/orders_v2/acceptance-cases"} {
			var body any
			if strings.HasSuffix(p, "/status") {
				body = map[string]any{"status": "active"}
			}
			if strings.HasSuffix(p, "/acceptance-cases") {
				body = map[string]any{"environment": "dev", "releaseNo": 1, "name": "case " + prefix, "params": map[string]any{}}
			}
			if rec, raw := f.do(http.MethodPost, prefix+p, "admin", body); rec.Code != http.StatusOK {
				t.Fatalf("POST %s%s = %d, want 200 body=%s", prefix, p, rec.Code, raw)
			}
		}
		for _, p := range []string{"/system/info", "/whoami", "/apis", "/apis/orders_v2", "/candidates", "/consumers", "/bindings", "/roles", "/policy", "/audit", "/components", "/release-batches", "/accounts/dev1/tokens"} {
			if rec, raw := f.do(http.MethodGet, prefix+p, "admin", nil); rec.Code != http.StatusOK {
				t.Fatalf("GET %s%s = %d body=%s", prefix, p, rec.Code, raw)
			}
		}
		if rec, _ := f.do(http.MethodGet, prefix+"/audit", "viewer", nil); rec.Code != http.StatusForbidden {
			t.Fatalf("viewer GET %s/audit = %d, want 403", prefix, rec.Code)
		}
	}
}

// TestControlAPIV2RevokeAccountTokenMatrix pins who may revoke which author
// token through DELETE /api/v2/accounts/{id}/tokens/{tokenId}: a token is
// only revoked when it belongs to the path account and the caller is that
// account or holds iam:manage. Every refused request leaves the token usable.
func TestControlAPIV2RevokeAccountTokenMatrix(t *testing.T) {
	f := newV2Fixture(t, "file:ctrl_v2_revoke_matrix?mode=memory&cache=shared")
	issue := func(account string) (id, raw string) {
		t.Helper()
		rec, body := f.do(http.MethodPost, "/api/v2/accounts/"+account+"/tokens", "admin", map[string]any{"name": "t"})
		var out struct {
			TokenID string `json:"tokenId"`
			Token   string `json:"token"`
		}
		if err := json.Unmarshal(body, &out); err != nil || rec.Code != http.StatusCreated || out.TokenID == "" {
			t.Fatalf("issue token for %s = %d body=%s", account, rec.Code, body)
		}
		return out.TokenID, out.Token
	}
	usable := func(raw string) bool {
		rec, _ := doControlReq(f.r, http.MethodGet, "/api/v2/whoami", raw, nil)
		return rec.Code == http.StatusOK
	}
	revoke := func(caller, pathAccount, tokenID string, want int) {
		t.Helper()
		rec, body := f.do(http.MethodDelete, "/api/v2/accounts/"+pathAccount+"/tokens/"+tokenID, caller, nil)
		if rec.Code != want {
			t.Fatalf("%s revoking %s via /accounts/%s = %d, want %d body=%s", caller, tokenID, pathAccount, rec.Code, want, body)
		}
	}

	// dev1 and viewer are ordinary accounts; admin holds iam:manage.
	otherTok, otherRaw := issue("viewer")

	revoke("dev1", "dev1", otherTok, http.StatusNotFound) // own path, someone else's token
	if !usable(otherRaw) {
		t.Fatal("another account's token was revoked through the caller's own path")
	}
	revoke("dev1", "viewer", otherTok, http.StatusForbidden) // someone else's path and token
	if !usable(otherRaw) {
		t.Fatal("a non-admin revoked another account's token")
	}

	ownTok, ownRaw := issue("dev1")
	revoke("dev1", "dev1", ownTok, http.StatusOK)
	if usable(ownRaw) {
		t.Fatal("owner-revoked token still authenticates")
	}

	revoke("admin", "dev1", otherTok, http.StatusNotFound) // admin, path and token disagree
	if !usable(otherRaw) {
		t.Fatal("admin revoked a token through an account it does not belong to")
	}
	revoke("admin", "viewer", otherTok, http.StatusOK)
	if usable(otherRaw) {
		t.Fatal("admin-revoked token still authenticates")
	}
}
