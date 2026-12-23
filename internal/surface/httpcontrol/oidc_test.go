package httpcontrol

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
)

func TestOIDCConfigAndStart(t *testing.T) {
	h := NewHandler(nil, nil, nil, nil, nil)
	h.SetOIDCLogin(OIDCLoginConfig{
		ClientID: "bastion-client", AuthURL: "https://idp.example.com/authorize", TokenURL: "https://idp.example.com/token",
		Issuer: "https://idp.example.com", Scopes: "openid email profile",
	})

	cfgRec := httptest.NewRecorder()
	h.handleOIDCConfig(cfgRec, httptest.NewRequest(http.MethodGet, "/auth/oidc/config", nil))
	if cfgRec.Code != http.StatusOK || !strings.Contains(cfgRec.Body.String(), `"enabled":true`) {
		t.Fatalf("config response = %d %s", cfgRec.Code, cfgRec.Body.String())
	}

	rec := httptest.NewRecorder()
	h.handleOIDCStart(rec, httptest.NewRequest(http.MethodGet, "http://bastion.example.com/auth/oidc/start", nil))
	if rec.Code != http.StatusFound {
		t.Fatalf("start status = %d, body=%s", rec.Code, rec.Body.String())
	}
	loc, err := url.Parse(rec.Header().Get("Location"))
	if err != nil {
		t.Fatal(err)
	}
	q := loc.Query()
	for _, key := range []string{"state", "nonce", "code_challenge", "client_id", "redirect_uri"} {
		if q.Get(key) == "" {
			t.Fatalf("authorization redirect missing %s: %s", key, loc.String())
		}
	}
	if q.Get("code_challenge_method") != "S256" || q.Get("response_type") != "code" {
		t.Fatalf("unexpected authorization query: %s", loc.RawQuery)
	}
}

func TestOIDCStatesCapEvictionPreservesActiveLogins(t *testing.T) {
	h := NewHandler(nil, nil, nil, nil, nil)
	h.SetOIDCLogin(OIDCLoginConfig{
		ClientID: "bastion-client", AuthURL: "https://idp.example.com/authorize", TokenURL: "https://idp.example.com/token",
		Issuer: "https://idp.example.com",
	})
	now := time.Now().UTC()
	h.oidc.mu.Lock()
	h.oidc.states["expired"] = oidcState{CreatedAt: now.Add(-20 * time.Minute), ExpiresAt: now.Add(-time.Minute)}
	for i := 0; i < maxOIDCStates; i++ {
		key := fmt.Sprintf("st_%04d", i)
		h.oidc.states[key] = oidcState{CreatedAt: now.Add(time.Duration(i) * time.Millisecond), ExpiresAt: now.Add(10 * time.Minute)}
	}
	h.oidc.mu.Unlock()

	rec := httptest.NewRecorder()
	h.handleOIDCStart(rec, httptest.NewRequest(http.MethodGet, "http://bastion.example.com/auth/oidc/start", nil))
	if rec.Code != http.StatusFound {
		t.Fatalf("start status = %d, body=%s", rec.Code, rec.Body.String())
	}

	h.oidc.mu.Lock()
	defer h.oidc.mu.Unlock()
	if len(h.oidc.states) != maxOIDCStates {
		t.Fatalf("states len = %d, want %d", len(h.oidc.states), maxOIDCStates)
	}
	if _, ok := h.oidc.states["expired"]; ok {
		t.Fatal("expected expired OIDC state to be swept")
	}
	if _, ok := h.oidc.states["st_0000"]; ok {
		t.Fatal("expected oldest active OIDC state st_0000 to be evicted")
	}
	if _, ok := h.oidc.states[fmt.Sprintf("st_%04d", maxOIDCStates-1)]; !ok {
		t.Fatal("expected newest active OIDC state to be preserved")
	}
}

func TestOIDCCallbackRejectsUnknownState(t *testing.T) {
	h := NewHandler(nil, nil, nil, nil, nil)
	h.SetOIDCLogin(OIDCLoginConfig{ClientID: "bastion-client", AuthURL: "https://idp.example.com/authorize", TokenURL: "https://idp.example.com/token"})
	rec := httptest.NewRecorder()
	h.handleOIDCCallback(rec, httptest.NewRequest(http.MethodGet, "/auth/oidc/callback?state=missing&code=abc", nil))
	if rec.Code != http.StatusFound || !strings.Contains(rec.Header().Get("Location"), "login_error=") {
		t.Fatalf("callback response = %d %s", rec.Code, rec.Header().Get("Location"))
	}
}

func TestOIDCRoleMapping(t *testing.T) {
	roles := oidcRoles([]string{"bastion-admins", "reviewer", "unknown"}, map[string]string{"bastion-admins": "platform-admin"})
	if len(roles) != 2 || roles[0] != "platform-admin" || roles[1] != "reviewer" {
		t.Fatalf("roles = %v", roles)
	}
	if got := oidcRoles(nil, nil); len(got) != 1 || got[0] != "viewer" {
		t.Fatalf("default roles = %v", got)
	}
	if got := claimStrings([]any{"a", "b"}); len(got) != 2 || got[1] != "b" {
		t.Fatalf("claimStrings = %v", got)
	}
}
