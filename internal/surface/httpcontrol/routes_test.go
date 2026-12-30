package httpcontrol

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/governance"
	"github.com/andylaijianbo/bastionsql/v2/internal/governance/policy"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/authn"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/hash"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/rbac"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqlite"
	"github.com/go-chi/chi/v5"
	"github.com/pb33f/libopenapi"
)

func TestControlPlaneAuthCSRFDeviceAndAudit(t *testing.T) {
	ctx := context.Background()
	kr, err := crypto.NewKeyRing("k1", []byte("01234567890123456789012345678901"))
	if err != nil {
		t.Fatalf("NewKeyRing: %v", err)
	}
	st, err := sqlite.NewStore(ctx, "file:ctrl_routes_test?mode=memory&cache=shared", migrations.FS, kr, []byte("ctrl-hmac-test-secret-0123456789"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	defer func() { _ = st.Close() }()

	pwHash, err := authn.HashPassword("demo-secret")
	if err != nil {
		t.Fatalf("HashPassword: %v", err)
	}
	if !authn.VerifyPassword(pwHash, "demo-secret") || authn.VerifyPassword(pwHash, "wrong") {
		t.Fatalf("VerifyPassword behaved unexpectedly")
	}
	if err := st.UpsertAccount(ctx, store.AccountRecord{
		ID: "admin", Name: "Admin", Kind: "human", Roles: []string{rbac.RolePlatformAdmin}, Status: "active", PasswordHash: pwHash,
	}); err != nil {
		t.Fatalf("UpsertAccount: %v", err)
	}
	authorTok := "bsql_a_test_author_token_12345"
	if err := st.CreateAuthorToken(ctx, store.AuthorTokenRecord{
		ID: "atok_1", AccountID: "admin", Name: "cli", Prefix: authorTok[:12], TokenHash: hash.SHA256Hex([]byte(authorTok)),
	}); err != nil {
		t.Fatalf("CreateAuthorToken: %v", err)
	}

	gov := governance.NewService(st, &policy.Policy{Version: "1", ADR: "0030", Hash: "p1"}, governance.Options{})
	h := NewHandler(st, gov, nil, nil, nil)
	r := chi.NewRouter()
	h.Mount(r)

	// 1. Consumer credential rejected on Control Plane with 403
	req := httptest.NewRequest(http.MethodGet, "/api/v1/apis", nil)
	req.Header.Set("Authorization", "Bearer bsql_c_consumer_not_allowed")
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("consumer token status = %d, want 403", rec.Code)
	}

	// 2. Interactive login -> session cookie + CSRF token
	loginBody, _ := json.Marshal(map[string]string{"username": "admin", "password": "demo-secret"})
	req = httptest.NewRequest(http.MethodPost, "/auth/login", bytes.NewReader(loginBody))
	rec = httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("login status = %d body=%s", rec.Code, rec.Body.String())
	}
	var loginResp map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &loginResp)
	csrfTok, _ := loginResp["csrfToken"].(string)
	var sessCookie *http.Cookie
	for _, c := range rec.Result().Cookies() {
		if c.Name == sessionCookieName {
			sessCookie = c
		}
	}
	if sessCookie == nil || csrfTok == "" {
		t.Fatalf("missing session cookie or csrfToken: %+v", loginResp)
	}

	// 3. Session cookie POST without X-Bastion-CSRF rejected with 403; with CSRF succeeds
	consBody := []byte(`{"id":"cons_1","name":"Agent One"}`)
	req = httptest.NewRequest(http.MethodPost, "/api/v1/consumers", bytes.NewReader(consBody))
	req.AddCookie(sessCookie)
	rec = httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("missing CSRF POST status = %d, want 403", rec.Code)
	}

	req = httptest.NewRequest(http.MethodPost, "/api/v1/consumers", bytes.NewReader(consBody))
	req.AddCookie(sessCookie)
	req.Header.Set("X-Bastion-CSRF", csrfTok)
	rec = httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("valid CSRF POST status = %d body=%s", rec.Code, rec.Body.String())
	}

	// 4. Device flow: start -> approve -> poll token
	req = httptest.NewRequest(http.MethodPost, "/auth/device/start", nil)
	rec = httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	var devStart struct {
		DeviceCode      string `json:"deviceCode"`
		UserCode        string `json:"userCode"`
		VerificationURI string `json:"verificationUri"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &devStart)
	if !strings.Contains(devStart.VerificationURI, "/auth/device?code=") || !strings.Contains(devStart.VerificationURI, devStart.UserCode) {
		t.Fatalf("verificationUri %q does not carry the user code", devStart.VerificationURI)
	}

	appBody, _ := json.Marshal(map[string]any{"userCode": devStart.UserCode, "approve": true})
	req = httptest.NewRequest(http.MethodPost, "/auth/device/approve", bytes.NewReader(appBody))
	req.Header.Set("Authorization", "Bearer "+authorTok)
	rec = httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("device approve status = %d body=%s", rec.Code, rec.Body.String())
	}

	pollBody, _ := json.Marshal(map[string]string{"deviceCode": devStart.DeviceCode})
	req = httptest.NewRequest(http.MethodPost, "/auth/device/token", bytes.NewReader(pollBody))
	rec = httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	var pollResp struct {
		Status string `json:"status"`
		Token  string `json:"token"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &pollResp)
	if rec.Code != http.StatusOK || pollResp.Status != "approved" || pollResp.Token == "" {
		t.Fatalf("device poll = (%d, %+v)", rec.Code, pollResp)
	}

	// Resolved codes are single-use; a replay must not mint another token.
	req = httptest.NewRequest(http.MethodPost, "/auth/device/token", bytes.NewReader(pollBody))
	rec = httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("device poll replay status = %d, want 404", rec.Code)
	}

	// 5. Audit endpoint verifies HMAC hash chain
	req = httptest.NewRequest(http.MethodGet, "/api/v1/audit", nil)
	req.Header.Set("Authorization", "Bearer "+pollResp.Token)
	rec = httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	var auditResp struct {
		Verified bool `json:"verified"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &auditResp)
	if rec.Code != http.StatusOK || !auditResp.Verified {
		t.Fatalf("/api/v1/audit = (%d, %s)", rec.Code, rec.Body.String())
	}
}

func TestControlPlaneCatalogOpenAPIAndAccessRequests(t *testing.T) {
	ctx := context.Background()
	kr, _ := crypto.NewKeyRing("k1", []byte("01234567890123456789012345678901"))
	st, err := sqlite.NewStore(ctx, "file:ctrl_catalog_test?mode=memory&cache=shared", migrations.FS, kr, []byte("ctrl-hmac-test-secret-0123456789"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	defer func() { _ = st.Close() }()

	if err := st.UpsertAccount(ctx, store.AccountRecord{ID: "bob", Name: "Bob", Kind: "human", Roles: []string{rbac.RoleViewer}, Status: "active"}); err != nil {
		t.Fatalf("UpsertAccount bob: %v", err)
	}
	if err := st.UpsertAccount(ctx, store.AccountRecord{ID: "rev", Name: "Reviewer", Kind: "human", Roles: []string{rbac.RoleReviewer}, Status: "active"}); err != nil {
		t.Fatalf("UpsertAccount rev: %v", err)
	}
	bobTok, revTok := "bsql_a_bob_viewer_tok_12345", "bsql_a_rev_tok_12345"
	_ = st.CreateAuthorToken(ctx, store.AuthorTokenRecord{ID: "atok_bob", AccountID: "bob", Name: "bob", Prefix: bobTok[:12], TokenHash: hash.SHA256Hex([]byte(bobTok))})
	_ = st.CreateAuthorToken(ctx, store.AuthorTokenRecord{ID: "atok_rev", AccountID: "rev", Name: "rev", Prefix: revTok[:12], TokenHash: hash.SHA256Hex([]byte(revTok))})

	def := contract.APIDefinition{
		API: contract.APIMeta{ID: "orders_doc", Name: "Orders", Kind: contract.KindSQLRead, Method: "GET", Path: "/commerce/orders", Toolset: "commerce"},
		SQL: "SELECT id, status FROM orders",
	}
	defJSON, _ := json.Marshal(def)
	defHash, _ := hash.DefinitionHash(def)
	_ = st.UpsertAPI(ctx, store.APIRecord{ID: "orders_doc", Name: "Orders", ActiveReleaseNo: 1})
	_ = st.CreateRelease(ctx, store.ReleaseRecord{APIID: "orders_doc", ReleaseNo: 1, Environment: "prod", DefinitionJSON: defJSON, DefinitionHash: defHash, CreatedBy: "rev"})
	_ = st.UpsertConsumer(ctx, store.ConsumerRecord{ID: "cons_doc", Name: "Portal", Kind: "service", Status: "active"})

	gov := governance.NewService(st, &policy.Policy{Version: "1", ADR: "0031", Hash: "p1"}, governance.Options{})
	h := NewHandler(st, gov, nil, nil, nil)
	r := chi.NewRouter()
	h.Mount(r)

	// 1. Catalog OpenAPI 3.1 endpoint returns valid OpenAPI 3.1 JSON
	req := httptest.NewRequest(http.MethodGet, "/api/v1/catalog/openapi?apiId=orders_doc&env=prod", nil)
	req.Header.Set("Authorization", "Bearer "+bobTok)
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("/api/v1/catalog/openapi status = %d body=%s", rec.Code, rec.Body.String())
	}
	if doc, err := libopenapi.NewDocument(rec.Body.Bytes()); err != nil {
		t.Fatalf("catalog OpenAPI document did not parse: %v", err)
	} else if _, err := doc.BuildV3Model(); err != nil {
		t.Fatalf("catalog OpenAPI 3.1 model validation failed: %v", err)
	}

	// 1b. Catalog list and detail must agree: api:read alone may not read SQL
	// or authoring drafts, while an author (api:edit) sees both.
	draftJSON := json.RawMessage(`{"api":{"id":"orders_doc","name":"Orders"},"sql":"SELECT id FROM orders WHERE id = :id"}`)
	if err := st.SaveAPIDraft(ctx, "orders_doc", draftJSON, "dev"); err != nil {
		t.Fatalf("SaveAPIDraft: %v", err)
	}
	getJSON := func(path, tok string, out any) int {
		req := httptest.NewRequest(http.MethodGet, path, nil)
		req.Header.Set("Authorization", "Bearer "+tok)
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, req)
		if rec.Code == http.StatusOK && out != nil {
			_ = json.Unmarshal(rec.Body.Bytes(), out)
		}
		return rec.Code
	}
	var viewerList struct {
		Items []map[string]any `json:"items"`
	}
	if code := getJSON("/api/v1/apis", bobTok, &viewerList); code != http.StatusOK || len(viewerList.Items) != 1 {
		t.Fatalf("viewer list = %d %+v", code, viewerList.Items)
	}
	if _, has := viewerList.Items[0]["definition"]; has {
		t.Fatalf("api:read list leaked definition: %+v", viewerList.Items[0])
	}
	if _, has := viewerList.Items[0]["draftDefinition"]; has {
		t.Fatalf("api:read list leaked draftDefinition: %+v", viewerList.Items[0])
	}
	var viewerDetail struct {
		API      map[string]any   `json:"api"`
		Releases []map[string]any `json:"releases"`
	}
	if code := getJSON("/api/v1/apis/orders_doc?env=prod", bobTok, &viewerDetail); code != http.StatusOK {
		t.Fatalf("viewer detail status = %d", code)
	}
	if _, has := viewerDetail.API["draftDefinition"]; has {
		t.Fatalf("api:read detail leaked draftDefinition: %+v", viewerDetail.API)
	}
	if len(viewerDetail.Releases) != 1 || viewerDetail.Releases[0]["definition"] != nil {
		t.Fatalf("api:read detail leaked release definition: %+v", viewerDetail.Releases)
	}

	devTok := "bsql_a_dev_author_tok_12345"
	_ = st.UpsertAccount(ctx, store.AccountRecord{ID: "dev", Name: "Dev", Kind: "human", Roles: []string{rbac.RoleDeveloper}, Status: "active"})
	_ = st.CreateAuthorToken(ctx, store.AuthorTokenRecord{ID: "atok_dev", AccountID: "dev", Name: "dev", Prefix: devTok[:12], TokenHash: hash.SHA256Hex([]byte(devTok))})
	var authorList struct {
		Items []map[string]any `json:"items"`
	}
	if code := getJSON("/api/v1/apis", devTok, &authorList); code != http.StatusOK || len(authorList.Items) != 1 {
		t.Fatalf("author list = %d %+v", code, authorList.Items)
	}
	if authorList.Items[0]["definition"] == nil || authorList.Items[0]["draftDefinition"] == nil {
		t.Fatalf("author list should include definition and draft: %+v", authorList.Items[0])
	}

	// 2. Viewer submits access request -> reviewer approves -> binding auto-created
	body, _ := json.Marshal(map[string]any{"consumerId": "cons_doc", "apiId": "orders_doc", "environment": "prod", "rateLimitPerMin": 90, "reason": "Reporting dashboard"})
	req = httptest.NewRequest(http.MethodPost, "/api/v1/access-requests", bytes.NewReader(body))
	req.Header.Set("Authorization", "Bearer "+bobTok)
	rec = httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST /api/v1/access-requests status = %d body=%s", rec.Code, rec.Body.String())
	}
	var created store.AccessRequestRecord
	_ = json.Unmarshal(rec.Body.Bytes(), &created)

	appBody, _ := json.Marshal(map[string]string{"comment": "approved for prod"})
	req = httptest.NewRequest(http.MethodPost, "/api/v1/access-requests/"+created.ID+"/approve", bytes.NewReader(appBody))
	req.Header.Set("Authorization", "Bearer "+revTok)
	rec = httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST /api/v1/access-requests/{id}/approve status = %d body=%s", rec.Code, rec.Body.String())
	}
	if b, err := st.GetBinding(ctx, "cons_doc", "orders_doc", "prod"); err != nil || b == nil || b.RateLimitPerMin != 90 {
		t.Fatalf("expected auto-created binding with rate=90, got (%+v, %v)", b, err)
	}
}

func TestControlPlaneUsersRBACComponentsAndRevocation(t *testing.T) {
	ctx := context.Background()
	kr, _ := crypto.NewKeyRing("k1", []byte("01234567890123456789012345678901"))
	st, err := sqlite.NewStore(ctx, "file:ctrl_iam_comp_test?mode=memory&cache=shared", migrations.FS, kr, []byte("ctrl-hmac-test-secret-0123456789"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	defer func() { _ = st.Close() }()

	_ = st.UpsertAccount(ctx, store.AccountRecord{ID: "admin", Name: "Platform Admin", Kind: "human", Roles: []string{rbac.RolePlatformAdmin}, Status: "active"})
	adminTok := "bsql_a_admin_iam_test_12345"
	_ = st.CreateAuthorToken(ctx, store.AuthorTokenRecord{ID: "atok_admin", AccountID: "admin", Name: "admin-cli", Prefix: adminTok[:12], TokenHash: hash.SHA256Hex([]byte(adminTok))})

	pol := &policy.Policy{Version: "1", ADR: "0031", Hash: "p1", Rules: []policy.Rule{{ID: "R2", Outcome: "Approval", RequiredRole: "reviewer", RequiredCount: 1}}}
	gov := governance.NewService(st, pol, governance.Options{})
	h := NewHandler(st, gov, nil, nil, nil)
	r := chi.NewRouter()
	h.Mount(r)

	doReq := func(method, path, tok string, payload any) *httptest.ResponseRecorder {
		var body []byte
		if payload != nil {
			body, _ = json.Marshal(payload)
		}
		req := httptest.NewRequest(method, path, bytes.NewReader(body))
		if tok != "" {
			req.Header.Set("Authorization", "Bearer "+tok)
		}
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, req)
		return rec
	}

	// 1. Custom RBAC role creation + validation
	if rec := doReq(http.MethodPost, "/api/v1/roles", adminTok, map[string]any{"id": "viewer", "name": "Bad", "permissions": []string{"api:read"}}); rec.Code != http.StatusBadRequest {
		t.Fatalf("overwrite builtin role status = %d, want 400", rec.Code)
	}
	if rec := doReq(http.MethodPost, "/api/v1/roles", adminTok, map[string]any{"id": "auditor", "name": "Audit Lead", "description": "Read-only auditor", "permissions": []string{"api:read"}}); rec.Code != http.StatusOK {
		t.Fatalf("create custom role status = %d body=%s", rec.Code, rec.Body.String())
	}
	if rec := doReq(http.MethodGet, "/api/v1/roles", adminTok, nil); rec.Code != http.StatusOK {
		t.Fatalf("GET /api/v1/roles status = %d", rec.Code)
	}

	// 2. Account CRUD, self-disable guard, author token lifecycle
	if rec := doReq(http.MethodPost, "/api/v1/accounts", adminTok, map[string]any{"id": "dev1", "name": "Dev One", "roles": []string{"author", "auditor"}, "department": "eng"}); rec.Code != http.StatusOK {
		t.Fatalf("create account status = %d body=%s", rec.Code, rec.Body.String())
	}
	if rec := doReq(http.MethodPost, "/api/v1/accounts/admin/status", adminTok, map[string]string{"status": "disabled"}); rec.Code != http.StatusBadRequest {
		t.Fatalf("self-disable status = %d, want 400", rec.Code)
	}
	tokRec := doReq(http.MethodPost, "/api/v1/accounts/dev1/tokens", adminTok, map[string]any{"name": "ci-cli", "expiresInDays": 30})
	if tokRec.Code != http.StatusOK {
		t.Fatalf("issue author token status = %d body=%s", tokRec.Code, tokRec.Body.String())
	}
	var tokResp struct {
		TokenID string `json:"tokenId"`
		Token   string `json:"token"`
	}
	_ = json.Unmarshal(tokRec.Body.Bytes(), &tokResp)

	// Non-admin cannot revoke admin's token, CAN revoke own token
	if rec := doReq(http.MethodDelete, "/api/v1/author-tokens/atok_admin", tokResp.Token, nil); rec.Code != http.StatusForbidden {
		t.Fatalf("non-admin revoke other token status = %d, want 403", rec.Code)
	}
	if rec := doReq(http.MethodDelete, "/api/v1/author-tokens/"+tokResp.TokenID, tokResp.Token, nil); rec.Code != http.StatusOK {
		t.Fatalf("self revoke token status = %d body=%s", rec.Code, rec.Body.String())
	}
	if rec := doReq(http.MethodGet, "/api/v1/roles", tokResp.Token, nil); rec.Code == http.StatusOK {
		t.Fatalf("expected revoked author token to be rejected, got 200")
	}

	// Disable/re-enable account
	if rec := doReq(http.MethodPost, "/api/v1/accounts/dev1/status", adminTok, map[string]string{"status": "disabled"}); rec.Code != http.StatusOK {
		t.Fatalf("disable account status = %d body=%s", rec.Code, rec.Body.String())
	}
	if rec := doReq(http.MethodDelete, "/api/v1/roles/auditor", adminTok, nil); rec.Code != http.StatusOK {
		t.Fatalf("delete custom role status = %d body=%s", rec.Code, rec.Body.String())
	}

	// 3. Policy inspection + API components CRUD
	if rec := doReq(http.MethodGet, "/api/v1/policy", adminTok, nil); rec.Code != http.StatusOK {
		t.Fatalf("GET /api/v1/policy status = %d body=%s", rec.Code, rec.Body.String())
	}
	if rec := doReq(http.MethodPost, "/api/v1/components", adminTok, map[string]any{
		"id": "comp_mask_test", "kind": "mask_profile", "name": "Test Mask", "spec": map[string]any{"fields": []map[string]any{{"name": "email", "permission": "Masked", "mask": "email"}}},
	}); rec.Code != http.StatusOK {
		t.Fatalf("POST /api/v1/components status = %d body=%s", rec.Code, rec.Body.String())
	}
	if rec := doReq(http.MethodDelete, "/api/v1/components/comp_mask_test", adminTok, nil); rec.Code != http.StatusOK {
		t.Fatalf("DELETE /api/v1/components/{id} status = %d body=%s", rec.Code, rec.Body.String())
	}

	// 4. Consumer credential & binding revocation
	_ = st.UpsertConsumer(ctx, store.ConsumerRecord{ID: "cons_rev", Name: "Revoke Bot", Kind: "agent", Status: "active"})
	rawKey := "bsql_c_revoke_key_test_123456"
	_ = st.CreateConsumerCredential(ctx, store.ConsumerCredentialRecord{ID: "cred_rev", ConsumerID: "cons_rev", Name: "bot", Prefix: rawKey[:12], SecretHash: hash.SHA256Hex([]byte(rawKey))})
	_ = st.UpsertBinding(ctx, store.AccessBindingRecord{ID: "bind_rev", ConsumerID: "cons_rev", APIID: "orders", Environment: "prod", RateLimitPerMin: 60, ApprovedBy: "admin"})

	if rec := doReq(http.MethodDelete, "/api/v1/credentials/cred_rev", adminTok, nil); rec.Code != http.StatusOK {
		t.Fatalf("DELETE /api/v1/credentials/{id} status = %d body=%s", rec.Code, rec.Body.String())
	}
	if cons, _, _ := st.AuthenticateConsumerCredential(ctx, hash.SHA256Hex([]byte(rawKey))); cons != nil {
		t.Fatalf("expected revoked consumer credential to fail auth")
	}
	if rec := doReq(http.MethodDelete, "/api/v1/bindings/bind_rev", adminTok, nil); rec.Code != http.StatusOK {
		t.Fatalf("DELETE /api/v1/bindings/{id} status = %d body=%s", rec.Code, rec.Body.String())
	}
	if b, _ := st.GetBinding(ctx, "cons_rev", "orders", "prod"); b != nil {
		t.Fatalf("expected revoked binding to not return active binding, got %+v", b)
	}
}

func TestCustomRoleRuntimePermissionEnforcement(t *testing.T) {
	ctx := context.Background()
	kr, _ := crypto.NewKeyRing("k1", []byte("01234567890123456789012345678901"))
	st, err := sqlite.NewStore(ctx, "file:ctrl_custom_rbac_test?mode=memory&cache=shared", migrations.FS, kr, []byte("ctrl-hmac-test-secret-0123456789"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	defer func() { _ = st.Close() }()

	// Custom role granting strictly component:manage and consumer:manage (NOT iam:manage or api:approve)
	_ = st.UpsertRole(ctx, store.RoleRecord{
		ID: "ops_operator", Name: "Ops Operator", Permissions: []string{"api:read", "component:manage", "consumer:manage"}, CreatedBy: "system",
	})
	_ = st.UpsertAccount(ctx, store.AccountRecord{
		ID: "op1", Name: "Operator One", Kind: "human", Roles: []string{"ops_operator"}, Status: "active",
	})
	opTok := "bsql_a_custom_role_op1_token_1234"
	_ = st.CreateAuthorToken(ctx, store.AuthorTokenRecord{
		ID: "atok_op1", AccountID: "op1", Name: "cli", Prefix: opTok[:12], TokenHash: hash.SHA256Hex([]byte(opTok)),
	})

	gov := governance.NewService(st, &policy.Policy{Version: "1", ADR: "0031", Hash: "p1"}, governance.Options{})
	h := NewHandler(st, gov, nil, nil, nil)
	r := chi.NewRouter()
	h.Mount(r)

	doReq := func(method, path string, payload any) *httptest.ResponseRecorder {
		var body []byte
		if payload != nil {
			body, _ = json.Marshal(payload)
		}
		req := httptest.NewRequest(method, path, bytes.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+opTok)
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, req)
		return rec
	}

	// 1. whoami reports resolved permissions for custom role
	whoRec := doReq(http.MethodGet, "/api/v1/whoami", nil)
	if whoRec.Code != http.StatusOK || !bytes.Contains(whoRec.Body.Bytes(), []byte("consumer:manage")) {
		t.Fatalf("whoami expected consumer:manage permission, got (%d) %s", whoRec.Code, whoRec.Body.String())
	}

	// 2. Allowed by custom role: create component + create/disable consumer
	if rec := doReq(http.MethodPost, "/api/v1/components", map[string]any{"id": "comp_op1", "kind": "mask_profile", "name": "OpMask", "spec": map[string]any{}}); rec.Code != http.StatusOK {
		t.Fatalf("custom role component:manage denied: %d %s", rec.Code, rec.Body.String())
	}
	if rec := doReq(http.MethodPost, "/api/v1/consumers", map[string]any{"id": "cons_op1", "name": "OpBot"}); rec.Code != http.StatusOK {
		t.Fatalf("custom role consumer:manage denied: %d %s", rec.Code, rec.Body.String())
	}
	if rec := doReq(http.MethodPost, "/api/v1/consumers/cons_op1/status", map[string]string{"status": "disabled"}); rec.Code != http.StatusOK {
		t.Fatalf("custom role consumer status update denied: %d %s", rec.Code, rec.Body.String())
	}

	// 3. Denied by custom role: iam:manage & datasource:manage & api:edit
	if rec := doReq(http.MethodPost, "/api/v1/accounts", map[string]any{"id": "x1", "name": "X", "roles": []string{"viewer"}}); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for account creation without iam:manage, got %d", rec.Code)
	}
	if rec := doReq(http.MethodPost, "/api/v1/datasources", map[string]any{"name": "ds", "dialect": "sqlite", "path": ":memory:"}); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for datasource without datasource:manage, got %d", rec.Code)
	}
}

func TestControlPlaneWriteApprovalTickets(t *testing.T) {
	ctx := context.Background()
	kr, _ := crypto.NewKeyRing("k1", []byte("01234567890123456789012345678901"))
	st, err := sqlite.NewStore(ctx, "file:ctrl_write_ticket_test?mode=memory&cache=shared", migrations.FS, kr, []byte("ctrl-hmac-test-secret-0123456789"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	defer func() { _ = st.Close() }()

	for _, acc := range []store.AccountRecord{
		{ID: "admin", Name: "Admin", Kind: "human", Roles: []string{rbac.RolePlatformAdmin}, Status: "active"},
		{ID: "reviewer", Name: "Reviewer", Kind: "human", Roles: []string{rbac.RoleReviewer}, Status: "active"},
	} {
		if err := st.UpsertAccount(ctx, acc); err != nil {
			t.Fatalf("UpsertAccount(%s): %v", acc.ID, err)
		}
	}
	if err := st.UpsertAPI(ctx, store.APIRecord{ID: "inventory-restock", Name: "Inventory Restock"}); err != nil {
		t.Fatalf("UpsertAPI: %v", err)
	}
	tokens := map[string]string{}
	for _, id := range []string{"admin", "reviewer"} {
		raw := "bsql_a_" + id + "_ticket_token"
		tokens[id] = raw
		if err := st.CreateAuthorToken(ctx, store.AuthorTokenRecord{ID: "atok_" + id, AccountID: id, Name: "test", Prefix: raw[:12], TokenHash: hash.SHA256Hex([]byte(raw))}); err != nil {
			t.Fatalf("CreateAuthorToken(%s): %v", id, err)
		}
	}

	gov := governance.NewService(st, &policy.Policy{Version: "1", ADR: "0030", Hash: "p1"}, governance.Options{})
	h := NewHandler(st, gov, nil, nil, nil)
	r := chi.NewRouter()
	h.Mount(r)

	doOn := func(router chi.Router, method, path, token string, body any) (*httptest.ResponseRecorder, map[string]any) {
		var reader *bytes.Reader
		if body != nil {
			raw, _ := json.Marshal(body)
			reader = bytes.NewReader(raw)
		} else {
			reader = bytes.NewReader(nil)
		}
		req := httptest.NewRequest(method, path, reader)
		req.Header.Set("Authorization", "Bearer "+token)
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		var out map[string]any
		_ = json.Unmarshal(rec.Body.Bytes(), &out)
		return rec, out
	}
	do := func(method, path, token string, body any) (*httptest.ResponseRecorder, map[string]any) {
		return doOn(r, method, path, token, body)
	}

	t.Run("request creates a pending ticket", func(t *testing.T) {
		rec, body := do(http.MethodPost, "/api/v1/write-tickets", tokens["admin"], map[string]any{
			"apiId": "inventory-restock", "environment": "prod", "maxEstimatedRows": 500, "reason": "quarterly restock",
		})
		if rec.Code != http.StatusOK {
			t.Fatalf("request status = %d body=%s", rec.Code, rec.Body.String())
		}
		if body["approvedBy"] != "" || body["id"] == "" {
			t.Fatalf("expected pending ticket with id, got %+v", body)
		}
	})

	t.Run("requester cannot approve own ticket", func(t *testing.T) {
		_, created := do(http.MethodPost, "/api/v1/write-tickets", tokens["admin"], map[string]any{
			"apiId": "inventory-restock", "environment": "prod", "maxEstimatedRows": 10, "reason": "self approval attempt",
		})
		id, _ := created["id"].(string)
		rec, _ := do(http.MethodPost, "/api/v1/write-tickets/"+id+"/approve", tokens["admin"], map[string]any{})
		if rec.Code != http.StatusForbidden {
			t.Fatalf("self approve status = %d body=%s", rec.Code, rec.Body.String())
		}
	})

	t.Run("requester may approve own ticket when self-approval is enabled", func(t *testing.T) {
		govSelf := governance.NewService(st, &policy.Policy{Version: "1", ADR: "0030", Hash: "p1"}, governance.Options{AllowSelfApproval: true})
		hSelf := NewHandler(st, govSelf, nil, nil, nil)
		rSelf := chi.NewRouter()
		hSelf.Mount(rSelf)
		_, created := doOn(rSelf, http.MethodPost, "/api/v1/write-tickets", tokens["admin"], map[string]any{
			"apiId": "inventory-restock", "environment": "prod", "maxEstimatedRows": 10, "reason": "self approval enabled",
		})
		id, _ := created["id"].(string)
		rec, approved := doOn(rSelf, http.MethodPost, "/api/v1/write-tickets/"+id+"/approve", tokens["admin"], map[string]any{})
		if rec.Code != http.StatusOK || approved["approvedBy"] != "admin" {
			t.Fatalf("self approve with AllowSelfApproval = (%d, %+v) body=%s", rec.Code, approved, rec.Body.String())
		}
	})

	t.Run("reviewer approves and ticket becomes consumable", func(t *testing.T) {
		_, created := do(http.MethodPost, "/api/v1/write-tickets", tokens["admin"], map[string]any{
			"apiId": "inventory-restock", "environment": "prod", "maxEstimatedRows": 25, "reason": "restock batch",
		})
		id, _ := created["id"].(string)
		rec, approved := do(http.MethodPost, "/api/v1/write-tickets/"+id+"/approve", tokens["reviewer"], map[string]any{})
		if rec.Code != http.StatusOK || approved["approvedBy"] != "reviewer" {
			t.Fatalf("approve = (%d, %+v) body=%s", rec.Code, approved, rec.Body.String())
		}
		if err := st.ConsumeWriteTicket(ctx, id); err != nil {
			t.Fatalf("ConsumeWriteTicket after approval: %v", err)
		}
		if err := st.ConsumeWriteTicket(ctx, id); err == nil {
			t.Fatalf("expected second consume to fail")
		}
	})

	t.Run("unapproved ticket cannot be consumed", func(t *testing.T) {
		_, created := do(http.MethodPost, "/api/v1/write-tickets", tokens["admin"], map[string]any{
			"apiId": "inventory-restock", "environment": "prod", "maxEstimatedRows": 5, "reason": "unapproved",
		})
		id, _ := created["id"].(string)
		if err := st.ConsumeWriteTicket(ctx, id); err == nil {
			t.Fatalf("expected consuming an unapproved ticket to fail")
		}
	})

	t.Run("revoked ticket cannot be consumed", func(t *testing.T) {
		_, created := do(http.MethodPost, "/api/v1/write-tickets", tokens["admin"], map[string]any{
			"apiId": "inventory-restock", "environment": "prod", "maxEstimatedRows": 5, "reason": "to revoke",
		})
		id, _ := created["id"].(string)
		rec, _ := do(http.MethodPost, "/api/v1/write-tickets/"+id+"/revoke", tokens["reviewer"], nil)
		if rec.Code != http.StatusOK {
			t.Fatalf("revoke status = %d body=%s", rec.Code, rec.Body.String())
		}
		if err := st.ConsumeWriteTicket(ctx, id); err == nil {
			t.Fatalf("expected revoked ticket consumption to fail")
		}
	})

	t.Run("list filters by state", func(t *testing.T) {
		rec, body := do(http.MethodGet, "/api/v1/write-tickets?state=pending", tokens["reviewer"], nil)
		if rec.Code != http.StatusOK {
			t.Fatalf("list status = %d body=%s", rec.Code, rec.Body.String())
		}
		items, _ := body["items"].([]any)
		if len(items) == 0 {
			t.Fatalf("expected at least one pending ticket")
		}
	})
}
