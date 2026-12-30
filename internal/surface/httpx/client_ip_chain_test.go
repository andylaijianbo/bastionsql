package httpx

import (
	"net/http/httptest"
	"testing"
)

func TestExtractClientIPMultiProxyChain(t *testing.T) {
	// Chain: client 203.0.113.10 -> proxy1 10.0.0.1 -> proxy2 10.0.0.2 -> app
	// proxy2 appends proxy1 to XFF written by proxy1 (client).
	req := httptest.NewRequest("GET", "/oauth/token", nil)
	req.RemoteAddr = "10.0.0.2:443"
	req.Header.Set("X-Forwarded-For", "203.0.113.10, 10.0.0.1")
	if got := ExtractClientIP(req, true); got != "203.0.113.10" {
		t.Fatalf("two-hop proxy chain resolved to %q, want 203.0.113.10", got)
	}

	// Client behind single proxy still resolves to client.
	single := httptest.NewRequest("GET", "/", nil)
	single.RemoteAddr = "10.0.0.2:443"
	single.Header.Set("X-Forwarded-For", "198.51.100.7")
	if got := ExtractClientIP(single, true); got != "198.51.100.7" {
		t.Fatalf("single proxy chain resolved to %q, want 198.51.100.7", got)
	}

	// Untrusted proxy ignores headers even for multi-hop XFF.
	if got := ExtractClientIP(req, false); got != "10.0.0.2" {
		t.Fatalf("trustProxy=false leaked XFF: got %q", got)
	}
}
