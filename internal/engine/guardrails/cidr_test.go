package guardrails

import (
	"testing"
)

func TestCIDRAllowlist(t *testing.T) {
	if err := ValidateCIDRs([]string{"10.0.0.0/8", "192.168.1.5"}); err != nil {
		t.Fatalf("expected valid CIDRs, got %v", err)
	}
	if err := ValidateCIDRs([]string{"not-an-ip"}); err == nil {
		t.Fatalf("expected invalid CIDR error")
	}

	if err := CheckCIDRAllowlist("10.2.3.4", []string{"10.0.0.0/8"}); err != nil {
		t.Fatalf("expected 10.2.3.4 in 10.0.0.0/8: %v", err)
	}
	if err := CheckCIDRAllowlist("203.0.113.9", []string{"10.0.0.0/8"}); err == nil {
		t.Fatalf("expected 203.0.113.9 to be rejected by 10.0.0.0/8")
	}
}

func TestCIDRInvalidEntryNeverDisablesAllowlist(t *testing.T) {
	if err := CheckCIDRAllowlist("10.2.3.4", []string{"10.0.0.0/8", "invalid"}); err == nil {
		t.Fatal("malformed allowlist accepted")
	}
}
