package httpx

import (
	"crypto/tls"
	"net/http/httptest"
	"testing"
)

func TestRequestOriginTrustProxy(t *testing.T) {
	req := httptest.NewRequest("GET", "http://api.example.com/svc/orders", nil)
	req.Header.Set("X-Forwarded-Proto", "https, http")

	if got := RequestOrigin(req, false); got != "http://api.example.com" {
		t.Fatalf("trustProxy=false should ignore X-Forwarded-Proto, got %q", got)
	}
	if got := RequestOrigin(req, true); got != "https://api.example.com" {
		t.Fatalf("trustProxy=true should use first X-Forwarded-Proto entry, got %q", got)
	}
	req.TLS = &tls.ConnectionState{}
	req.Header.Del("X-Forwarded-Proto")
	if got := RequestOrigin(req, false); got != "https://api.example.com" {
		t.Fatalf("TLS request should always return https, got %q", got)
	}
}
