package guardrails

import (
	"net/http/httptest"
	"testing"
)

func TestCIDRAllowlistAndProxyExtraction(t *testing.T) {
	if err := ValidateCIDRs([]string{"10.0.0.0/8", "192.168.1.5"}); err != nil {
		t.Fatalf("expected valid CIDRs, got %v", err)
	}
	if err := ValidateCIDRs([]string{"not-an-ip"}); err == nil {
		t.Fatalf("expected invalid CIDR error")
	}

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

	if err := CheckCIDRAllowlist("10.2.3.4", []string{"10.0.0.0/8"}); err != nil {
		t.Fatalf("expected 10.2.3.4 in 10.0.0.0/8: %v", err)
	}
	if err := CheckCIDRAllowlist("203.0.113.9", []string{"10.0.0.0/8"}); err == nil {
		t.Fatalf("expected 203.0.113.9 to be rejected by 10.0.0.0/8")
	}
}
