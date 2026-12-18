package httpx

import (
	"net/http/httptest"
	"testing"
)

func TestExtractClientIP(t *testing.T) {
	req := httptest.NewRequest("GET", "/svc/orders", nil)
	req.RemoteAddr = "10.2.3.4:51234"
	req.Header.Set("X-Forwarded-For", "203.0.113.9, 10.2.3.4")

	// Untrusted proxy ignores X-Forwarded-For
	if ip := ExtractClientIP(req, false); ip != "10.2.3.4" {
		t.Fatalf("expected RemoteAddr IP 10.2.3.4, got %q", ip)
	}
	if ip := ExtractClientIP(req, true); ip != "203.0.113.9" {
		t.Fatalf("expected XFF IP 203.0.113.9, got %q", ip)
	}

	// Spoofed leftmost X-Forwarded-For entry must be ignored in favor of proxy-appended right IP
	reqSpoof := httptest.NewRequest("GET", "/svc/orders", nil)
	reqSpoof.RemoteAddr = "10.2.3.4:51234"
	reqSpoof.Header.Set("X-Forwarded-For", "10.0.0.1, 203.0.113.9, 10.2.3.4")
	if ip := ExtractClientIP(reqSpoof, true); ip != "203.0.113.9" {
		t.Fatalf("expected rightmost client IP 203.0.113.9, got %q (spoofed IP leaked!)", ip)
	}

}
