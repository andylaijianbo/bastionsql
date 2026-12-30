package httpcontrol

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/engine"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/authn"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/rbac"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqlite"
	"github.com/go-chi/chi/v5"
)

const testSCIMToken = "scim-test-secret-token-0123456789"

func newSCIMTestEnv(t *testing.T, cfg SCIMConfig) (*chi.Mux, *sqlite.Store, *engine.ExecutionService, *Handler) {
	t.Helper()
	st := newOIDCTestStore(t, ":memory:")
	execSvc := engine.NewExecutionService(st, nil, nil, nil, []byte("scim-oauth-hmac-key-0123456789"))
	h := NewHandler(st, nil, execSvc, nil, nil)
	h.SetSCIMConfig(cfg)
	r := chi.NewRouter()
	h.Mount(r)
	return r, st, execSvc, h
}

func doSCIMReq(r http.Handler, method, target, token string, body any) *httptest.ResponseRecorder {
	var reader *bytes.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		reader = bytes.NewReader(b)
	} else {
		reader = bytes.NewReader(nil)
	}
	req := httptest.NewRequest(method, target, reader)
	if body != nil {
		req.Header.Set("Content-Type", scimContentType)
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	return rec
}

func TestSCIMFailClosedAndAuth(t *testing.T) {
	rUnset, _, _, _ := newSCIMTestEnv(t, SCIMConfig{Token: ""})
	for _, path := range []string{"/scim/v2/ServiceProviderConfig", "/scim/v2/Schemas", "/scim/v2/Users", "/scim/v2/Groups"} {
		rec := doSCIMReq(rUnset, http.MethodGet, path, "anything", nil)
		if rec.Code != http.StatusNotFound {
			t.Fatalf("GET %s with unset token = %d, want 404", path, rec.Code)
		}
		if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, scimContentType) {
			t.Fatalf("GET %s Content-Type = %q, want %s", path, ct, scimContentType)
		}
	}

	r, _, _, _ := newSCIMTestEnv(t, SCIMConfig{Token: testSCIMToken})
	for _, tok := range []string{"", "wrong-token"} {
		rec := doSCIMReq(r, http.MethodGet, "/scim/v2/Users", tok, nil)
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("GET /scim/v2/Users tok=%q = %d, want 401", tok, rec.Code)
		}
		var errBody map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &errBody); err != nil {
			t.Fatalf("decode error body: %v", err)
		}
		if errBody["status"] != "401" {
			t.Fatalf("expected SCIM error status 401, got %v", errBody)
		}
	}

	spRec := doSCIMReq(r, http.MethodGet, "/scim/v2/ServiceProviderConfig", testSCIMToken, nil)
	if spRec.Code != http.StatusOK || !strings.Contains(spRec.Body.String(), scimSchemaSPConfig) {
		t.Fatalf("ServiceProviderConfig = %d %s", spRec.Code, spRec.Body.String())
	}
	scRec := doSCIMReq(r, http.MethodGet, "/scim/v2/Schemas", testSCIMToken, nil)
	if scRec.Code != http.StatusOK || !strings.Contains(scRec.Body.String(), scimSchemaUser) || !strings.Contains(scRec.Body.String(), scimSchemaGroup) {
		t.Fatalf("Schemas = %d %s", scRec.Code, scRec.Body.String())
	}
}

func TestSCIMUserLifecycleAnd3PlaneRevocation(t *testing.T) {
	ctx := context.Background()
	r, st, execSvc, _ := newSCIMTestEnv(t, SCIMConfig{
		Token:      testSCIMToken,
		GroupRoles: map[string]string{"authors": rbac.RoleAuthor},
	})

	// Create user via SCIM.
	createRec := doSCIMReq(r, http.MethodPost, "/scim/v2/Users", testSCIMToken, map[string]any{
		"schemas":     []string{scimSchemaUser},
		"userName":    "alice",
		"externalId":  "ext-alice-1",
		"displayName": "Alice Smith",
		"active":      true,
	})
	if createRec.Code != http.StatusCreated {
		t.Fatalf("POST /Users = %d %s", createRec.Code, createRec.Body.String())
	}
	acc, err := st.GetAccount(ctx, "alice")
	if err != nil || acc == nil || acc.ManagedBy != "scim" || acc.ExternalID != "ext-alice-1" {
		t.Fatalf("unexpected created account: %+v err=%v", acc, err)
	}
	if !slices.Equal(acc.Roles, []string{rbac.RoleViewer}) {
		t.Fatalf("expected default viewer role, got %v", acc.Roles)
	}

	// Duplicate userName or externalId returns 409.
	dupRec := doSCIMReq(r, http.MethodPost, "/scim/v2/Users", testSCIMToken, map[string]any{
		"userName": "alice", "externalId": "ext-other",
	})
	if dupRec.Code != http.StatusConflict {
		t.Fatalf("duplicate userName = %d, want 409", dupRec.Code)
	}
	dupExt := doSCIMReq(r, http.MethodPost, "/scim/v2/Users", testSCIMToken, map[string]any{
		"userName": "alice2", "externalId": "ext-alice-1",
	})
	if dupExt.Code != http.StatusConflict {
		t.Fatalf("duplicate externalId = %d, want 409", dupExt.Code)
	}

	// Filter by userName and externalId.
	listByName := doSCIMReq(r, http.MethodGet, `/scim/v2/Users?filter=userName+eq+"alice"`, testSCIMToken, nil)
	if listByName.Code != http.StatusOK || !strings.Contains(listByName.Body.String(), `"totalResults":1`) {
		t.Fatalf("filter userName = %d %s", listByName.Code, listByName.Body.String())
	}
	listByExt := doSCIMReq(r, http.MethodGet, `/scim/v2/Users?filter=externalId+eq+"ext-alice-1"`, testSCIMToken, nil)
	if listByExt.Code != http.StatusOK || !strings.Contains(listByExt.Body.String(), `"alice"`) {
		t.Fatalf("filter externalId = %d %s", listByExt.Code, listByExt.Body.String())
	}
	badFilter := doSCIMReq(r, http.MethodGet, `/scim/v2/Users?filter=badfilter`, testSCIMToken, nil)
	if badFilter.Code != http.StatusBadRequest {
		t.Fatalf("bad filter = %d, want 400", badFilter.Code)
	}

	// Provision active credentials on all 3 token planes.
	now := time.Now().UTC()
	if err := st.CreateSession(ctx, store.SessionRecord{ID: "sess_alice", AccountID: "alice", CSRFToken: "c1", ExpiresAt: now.Add(time.Hour)}); err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	authorTok := authn.NewAuthorToken()
	if err := st.CreateAuthorToken(ctx, store.AuthorTokenRecord{ID: "tok_alice", AccountID: "alice", Name: "cli", Prefix: authorTok.Prefix, TokenHash: authorTok.Hash}); err != nil {
		t.Fatalf("CreateAuthorToken: %v", err)
	}
	if err := st.UpsertConsumer(ctx, store.ConsumerRecord{ID: "cons-1", Name: "Agent", Kind: store.KindAgent, Status: store.StatusActive}); err != nil {
		t.Fatalf("UpsertConsumer: %v", err)
	}
	oauthTok, _, err := execSvc.IssueOAuthTokenForActor("cons-1", "client-1", "alice", []string{"api:*"}, time.Hour, "https://bastion.example.com/mcp")
	if err != nil {
		t.Fatalf("IssueOAuthTokenForActor: %v", err)
	}
	if _, _, err := execSvc.AuthenticateConsumerWithScopes(ctx, oauthTok); err != nil {
		t.Fatalf("expected active oauth token before deactivation: %v", err)
	}

	// PATCH active=false triggers M1 3-plane revocation immediately.
	patchRec := doSCIMReq(r, http.MethodPatch, "/scim/v2/Users/alice", testSCIMToken, map[string]any{
		"schemas": []string{scimSchemaPatchOp},
		"Operations": []map[string]any{
			{"op": "replace", "path": "active", "value": false},
		},
	})
	if patchRec.Code != http.StatusOK {
		t.Fatalf("PATCH active=false = %d %s", patchRec.Code, patchRec.Body.String())
	}

	if s, err := st.GetSession(ctx, "sess_alice"); err != nil || s != nil {
		t.Fatalf("expected session deleted, got (%+v, %v)", s, err)
	}
	if a, err := st.AuthenticateAuthorByTokenHash(ctx, authorTok.Hash); err != nil || a != nil {
		t.Fatalf("expected author token revoked, got (%+v, %v)", a, err)
	}
	if _, _, err := execSvc.AuthenticateConsumerWithScopes(ctx, oauthTok); err == nil {
		t.Fatal("expected actor-bound bsql_o_ token to be rejected after SCIM PATCH active=false")
	}

	evs, err := st.ListResourceAudit(ctx, "account", "alice", "scim.user_deactivated", 5)
	if err != nil || len(evs) != 1 || evs[0].ActorID != "scim" {
		t.Fatalf("expected 1 scim.user_deactivated audit event, got %+v err=%v", evs, err)
	}

	// Reactivate via PATCH and deactivate via DELETE (204).
	reactRec := doSCIMReq(r, http.MethodPatch, "/scim/v2/Users/alice", testSCIMToken, map[string]any{
		"schemas":    []string{scimSchemaPatchOp},
		"Operations": []map[string]any{{"op": "replace", "value": map[string]any{"active": true, "displayName": "Alice Back"}}},
	})
	if reactRec.Code != http.StatusOK {
		t.Fatalf("reactivate PATCH = %d %s", reactRec.Code, reactRec.Body.String())
	}
	delRec := doSCIMReq(r, http.MethodDelete, "/scim/v2/Users/alice", testSCIMToken, nil)
	if delRec.Code != http.StatusNoContent {
		t.Fatalf("DELETE /Users/alice = %d %s, want 204", delRec.Code, delRec.Body.String())
	}
	afterDel, _ := st.GetAccount(ctx, "alice")
	if afterDel == nil || afterDel.IsActive() {
		t.Fatalf("expected deactivated account after DELETE, got %+v", afterDel)
	}
}

func TestSCIMGroupMembershipRecomputesRoles(t *testing.T) {
	ctx := context.Background()
	r, st, _, _ := newSCIMTestEnv(t, SCIMConfig{
		Token: testSCIMToken,
		GroupRoles: map[string]string{
			"eng-authors":  rbac.RoleAuthor,
			"eng-reviewer": rbac.RoleReviewer,
		},
	})

	// Provision alice and bob via SCIM.
	for _, id := range []string{"alice", "bob"} {
		rec := doSCIMReq(r, http.MethodPost, "/scim/v2/Users", testSCIMToken, map[string]any{
			"userName": id, "displayName": id, "active": true,
		})
		if rec.Code != http.StatusCreated {
			t.Fatalf("create %s = %d %s", id, rec.Code, rec.Body.String())
		}
	}

	// Create group eng-authors with alice -> alice becomes author.
	grpRec := doSCIMReq(r, http.MethodPost, "/scim/v2/Groups", testSCIMToken, map[string]any{
		"schemas":     []string{scimSchemaGroup},
		"id":          "grp_authors",
		"displayName": "eng-authors",
		"members":     []map[string]any{{"value": "alice"}},
	})
	if grpRec.Code != http.StatusCreated {
		t.Fatalf("POST /Groups = %d %s", grpRec.Code, grpRec.Body.String())
	}
	alice, _ := st.GetAccount(ctx, "alice")
	if !slices.Equal(alice.Roles, []string{rbac.RoleAuthor}) {
		t.Fatalf("expected alice roles [author], got %v", alice.Roles)
	}

	// Filter group by displayName.
	filt := doSCIMReq(r, http.MethodGet, `/scim/v2/Groups?filter=displayName+eq+"eng-authors"`, testSCIMToken, nil)
	if filt.Code != http.StatusOK || !strings.Contains(filt.Body.String(), `"grp_authors"`) {
		t.Fatalf("filter group = %d %s", filt.Code, filt.Body.String())
	}

	// PATCH add bob to eng-authors.
	addRec := doSCIMReq(r, http.MethodPatch, "/scim/v2/Groups/grp_authors", testSCIMToken, map[string]any{
		"schemas":    []string{scimSchemaPatchOp},
		"Operations": []map[string]any{{"op": "add", "path": "members", "value": []map[string]any{{"value": "bob"}}}},
	})
	if addRec.Code != http.StatusOK {
		t.Fatalf("PATCH add bob = %d %s", addRec.Code, addRec.Body.String())
	}
	bob, _ := st.GetAccount(ctx, "bob")
	if !slices.Equal(bob.Roles, []string{rbac.RoleAuthor}) {
		t.Fatalf("expected bob roles [author], got %v", bob.Roles)
	}

	// Create second group eng-reviewer with alice -> alice has [author, reviewer].
	doSCIMReq(r, http.MethodPost, "/scim/v2/Groups", testSCIMToken, map[string]any{
		"id": "grp_rev", "displayName": "eng-reviewer", "members": []map[string]any{{"value": "alice"}},
	})
	alice, _ = st.GetAccount(ctx, "alice")
	if !slices.Equal(alice.Roles, []string{rbac.RoleAuthor, rbac.RoleReviewer}) {
		t.Fatalf("expected alice roles [author reviewer], got %v", alice.Roles)
	}

	// PATCH remove alice via SCIM path filter -> alice drops to [reviewer].
	rmRec := doSCIMReq(r, http.MethodPatch, "/scim/v2/Groups/grp_authors", testSCIMToken, map[string]any{
		"schemas":    []string{scimSchemaPatchOp},
		"Operations": []map[string]any{{"op": "remove", "path": `members[value eq "alice"]`}},
	})
	if rmRec.Code != http.StatusOK {
		t.Fatalf("PATCH remove alice = %d %s", rmRec.Code, rmRec.Body.String())
	}
	alice, _ = st.GetAccount(ctx, "alice")
	if !slices.Equal(alice.Roles, []string{rbac.RoleReviewer}) {
		t.Fatalf("expected alice roles [reviewer], got %v", alice.Roles)
	}

	// PATCH replace members on grp_authors with empty -> bob falls back to [viewer].
	repRec := doSCIMReq(r, http.MethodPatch, "/scim/v2/Groups/grp_authors", testSCIMToken, map[string]any{
		"schemas":    []string{scimSchemaPatchOp},
		"Operations": []map[string]any{{"op": "replace", "path": "members", "value": []map[string]any{}}},
	})
	if repRec.Code != http.StatusOK {
		t.Fatalf("PATCH replace empty = %d %s", repRec.Code, repRec.Body.String())
	}
	bob, _ = st.GetAccount(ctx, "bob")
	if !slices.Equal(bob.Roles, []string{rbac.RoleViewer}) {
		t.Fatalf("expected bob fallback roles [viewer], got %v", bob.Roles)
	}

	// DELETE grp_rev -> alice falls back to [viewer].
	delRec := doSCIMReq(r, http.MethodDelete, "/scim/v2/Groups/grp_rev", testSCIMToken, nil)
	if delRec.Code != http.StatusNoContent {
		t.Fatalf("DELETE grp_rev = %d %s", delRec.Code, delRec.Body.String())
	}
	alice, _ = st.GetAccount(ctx, "alice")
	if !slices.Equal(alice.Roles, []string{rbac.RoleViewer}) {
		t.Fatalf("expected alice fallback roles [viewer] after group delete, got %v", alice.Roles)
	}
}

func TestSCIMBreakGlassProtection(t *testing.T) {
	ctx := context.Background()
	r, st, _, _ := newSCIMTestEnv(t, SCIMConfig{
		Token:      testSCIMToken,
		GroupRoles: map[string]string{"platform-admins": rbac.RolePlatformAdmin},
	})

	// Provision single SCIM-managed admin1 via Users + Group.
	for _, id := range []string{"admin1", "admin2"} {
		rec := doSCIMReq(r, http.MethodPost, "/scim/v2/Users", testSCIMToken, map[string]any{
			"userName": id, "displayName": id, "active": true,
		})
		if rec.Code != http.StatusCreated {
			t.Fatalf("create %s = %d %s", id, rec.Code, rec.Body.String())
		}
	}
	grpRec := doSCIMReq(r, http.MethodPost, "/scim/v2/Groups", testSCIMToken, map[string]any{
		"id": "grp_admins", "displayName": "platform-admins", "members": []map[string]any{{"value": "admin1"}},
	})
	if grpRec.Code != http.StatusCreated {
		t.Fatalf("create grp_admins = %d %s", grpRec.Code, grpRec.Body.String())
	}

	assertBlocked := func(label string, rec *httptest.ResponseRecorder) {
		t.Helper()
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("%s: status = %d %s, want 400", label, rec.Code, rec.Body.String())
		}
		var body map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatalf("%s: decode body: %v", label, err)
		}
		if body["scimType"] != "mutability" {
			t.Fatalf("%s: scimType = %v, want mutability", label, body["scimType"])
		}
	}

	// Single admin: deactivate, delete, remove from group, PUT empty group, DELETE group must ALL fail with 400 mutability.
	assertBlocked("PATCH active=false last admin", doSCIMReq(r, http.MethodPatch, "/scim/v2/Users/admin1", testSCIMToken, map[string]any{
		"Operations": []map[string]any{{"op": "replace", "path": "active", "value": false}},
	}))
	assertBlocked("DELETE last admin", doSCIMReq(r, http.MethodDelete, "/scim/v2/Users/admin1", testSCIMToken, nil))
	assertBlocked("PATCH remove last admin from group", doSCIMReq(r, http.MethodPatch, "/scim/v2/Groups/grp_admins", testSCIMToken, map[string]any{
		"Operations": []map[string]any{{"op": "remove", "path": `members[value eq "admin1"]`}},
	}))
	assertBlocked("PUT empty members removing last admin", doSCIMReq(r, http.MethodPut, "/scim/v2/Groups/grp_admins", testSCIMToken, map[string]any{
		"displayName": "platform-admins", "members": []map[string]any{},
	}))
	assertBlocked("DELETE group removing last admin", doSCIMReq(r, http.MethodDelete, "/scim/v2/Groups/grp_admins", testSCIMToken, nil))

	// Verify break-glass audit events were recorded and admin1 is still active platform-admin.
	evs, err := st.ListResourceAudit(ctx, "account", "admin1", "scim.break_glass_blocked", 10)
	if err != nil || len(evs) < 5 {
		t.Fatalf("expected >= 5 scim.break_glass_blocked events, got len=%d err=%v", len(evs), err)
	}
	a1, _ := st.GetAccount(ctx, "admin1")
	if a1 == nil || !a1.IsActive() || !hasPlatformAdminRole(a1.Roles) {
		t.Fatalf("expected admin1 still active platform-admin, got %+v", a1)
	}

	// Add admin2 to platform-admins -> now 2 active admins exist.
	addRec := doSCIMReq(r, http.MethodPatch, "/scim/v2/Groups/grp_admins", testSCIMToken, map[string]any{
		"Operations": []map[string]any{{"op": "add", "path": "members", "value": []map[string]any{{"value": "admin2"}}}},
	})
	if addRec.Code != http.StatusOK {
		t.Fatalf("add admin2 = %d %s", addRec.Code, addRec.Body.String())
	}

	// Removing BOTH admins simultaneously via DELETE group must be blocked.
	assertBlocked("DELETE group removing both admins", doSCIMReq(r, http.MethodDelete, "/scim/v2/Groups/grp_admins", testSCIMToken, nil))

	// Deactivating admin1 now SUCCEEDS because admin2 remains active.
	okDeact := doSCIMReq(r, http.MethodPatch, "/scim/v2/Users/admin1", testSCIMToken, map[string]any{
		"Operations": []map[string]any{{"op": "replace", "path": "active", "value": false}},
	})
	if okDeact.Code != http.StatusOK {
		t.Fatalf("deactivate admin1 with 2 admins = %d %s, want 200", okDeact.Code, okDeact.Body.String())
	}

	// Now admin2 is the last active platform-admin -> deactivating/demoting admin2 must be blocked!
	assertBlocked("PATCH active=false remaining last admin2", doSCIMReq(r, http.MethodPatch, "/scim/v2/Users/admin2", testSCIMToken, map[string]any{
		"Operations": []map[string]any{{"op": "replace", "path": "active", "value": false}},
	}))
	assertBlocked("PATCH remove remaining last admin2", doSCIMReq(r, http.MethodPatch, "/scim/v2/Groups/grp_admins", testSCIMToken, map[string]any{
		"Operations": []map[string]any{{"op": "remove", "path": `members[value eq "admin2"]`}},
	}))
}
