package httpx

import (
	"net/http/httptest"
	"testing"
)

func TestResourceAudiencesPrefersConfiguredOriginOverHost(t *testing.T) {
	req := httptest.NewRequest("GET", "http://evil.example.com/svc/orders", nil)
	req.Host = "evil.example.com"
	got := ResourceAudiences(req, false, "https://data.example.com/")
	if len(got) != 2 || got[0] != "https://data.example.com" || got[1] != "https://data.example.com/mcp" {
		t.Fatalf("configured origin must override Host header: got %v", got)
	}
	// Without configured origin, falls back to request origin for local setups.
	gotFallback := ResourceAudiences(req, false)
	if len(gotFallback) != 2 || gotFallback[0] != "http://evil.example.com" {
		t.Fatalf("fallback origin expected: got %v", gotFallback)
	}
}
