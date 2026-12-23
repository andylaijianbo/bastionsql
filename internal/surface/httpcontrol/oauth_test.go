package httpcontrol

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestOAuthDynamicRegistrationAndMetadata(t *testing.T) {
	h := NewHandler(nil, nil, nil, nil, nil)
	body := []byte(`{"client_name":"Claude","redirect_uris":["https://claude.ai/api/mcp/auth_callback"]}`)
	rec := httptest.NewRecorder()
	h.handleOAuthRegister(rec, httptest.NewRequest(http.MethodPost, "http://bastion.example.com/oauth/register", bytes.NewReader(body)))
	if rec.Code != http.StatusCreated {
		t.Fatalf("register status = %d, body=%s", rec.Code, rec.Body.String())
	}
	var payload map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	if payload["client_id"] == "" || payload["client_secret"] == "" {
		t.Fatalf("registration response missing credentials: %v", payload)
	}

	meta := httptest.NewRecorder()
	h.handleProtectedResourceMetadata(meta, httptest.NewRequest(http.MethodGet, "http://bastion.example.com/.well-known/oauth-protected-resource", nil))
	if meta.Code != http.StatusOK || meta.Body.String() == "" {
		t.Fatalf("PRM status = %d", meta.Code)
	}
	var prm map[string]any
	_ = json.Unmarshal(meta.Body.Bytes(), &prm)
	if prm["resource"] != "http://bastion.example.com/mcp" {
		t.Fatalf("PRM resource = %v", prm["resource"])
	}
}

func TestOAuthScopeNarrowingAndRedirectValidation(t *testing.T) {
	allowed := []string{"api:orders:prod", "api:customers:prod"}
	if scopes, ok := narrowScopes("", allowed); !ok || len(scopes) != 2 {
		t.Fatalf("default scopes = %v ok=%v", scopes, ok)
	}
	if scopes, ok := narrowScopes("api:orders:prod", allowed); !ok || len(scopes) != 1 {
		t.Fatalf("narrowed scopes = %v ok=%v", scopes, ok)
	}
	if _, ok := narrowScopes("api:payments:prod", allowed); ok {
		t.Fatal("expected unknown scope to be rejected")
	}
	for _, raw := range []string{"https://claude.ai/api/mcp/auth_callback", "http://127.0.0.1:33418/callback", "http://localhost/cb", "http://[::1]:8080/cb"} {
		if !validOAuthRedirectURI(raw) {
			t.Fatalf("expected redirect URI to be valid: %s", raw)
		}
	}
	for _, raw := range []string{"http://evil.example.com/cb", "https://claude.ai/cb#frag", "javascript:alert(1)"} {
		if validOAuthRedirectURI(raw) {
			t.Fatalf("expected redirect URI to be rejected: %s", raw)
		}
	}
}
