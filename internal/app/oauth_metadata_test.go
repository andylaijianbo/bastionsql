package app

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/go-chi/chi/v5"
)

func TestDataPlaneOAuthMetadataPointsAtControlPlane(t *testing.T) {
	r := chi.NewRouter()
	mountDataPlaneOAuthMetadata(r, true, "https://control.example.com/")

	req := httptest.NewRequest(http.MethodGet, "http://dp.internal/.well-known/oauth-protected-resource/mcp", nil)
	req.Header.Set("X-Forwarded-Proto", "https, http")
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("PRM status = %d body=%s", rec.Code, rec.Body.String())
	}
	var prm map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &prm); err != nil {
		t.Fatalf("PRM JSON: %v", err)
	}
	if prm["resource"] != "https://dp.internal/mcp" {
		t.Fatalf("unexpected resource: %#v", prm["resource"])
	}
	servers, _ := prm["authorization_servers"].([]any)
	if len(servers) != 1 || servers[0] != "https://control.example.com" {
		t.Fatalf("unexpected authorization_servers: %#v", prm["authorization_servers"])
	}

	req = httptest.NewRequest(http.MethodGet, "http://dp.internal/.well-known/oauth-authorization-server", nil)
	rec = httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	var meta map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &meta); err != nil {
		t.Fatalf("AS metadata JSON: %v", err)
	}
	if meta["authorization_endpoint"] != "https://control.example.com/oauth/authorize" || meta["token_endpoint"] != "https://control.example.com/oauth/token" {
		t.Fatalf("unexpected AS metadata: %#v", meta)
	}
}
