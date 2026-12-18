package allowlist

import (
	"testing"
)

func TestCIDRAllowlist(t *testing.T) {
	if _, err := Normalize([]string{"10.0.0.0/8", "192.168.1.5"}); err != nil {
		t.Fatalf("expected valid CIDRs, got %v", err)
	}
	if _, err := Normalize([]string{"not-an-ip"}); err == nil {
		t.Fatalf("expected invalid CIDR error")
	}

	if err := Check("10.2.3.4", []string{"10.0.0.0/8"}); err != nil {
		t.Fatalf("expected 10.2.3.4 in 10.0.0.0/8: %v", err)
	}
	if err := Check("203.0.113.9", []string{"10.0.0.0/8"}); err == nil {
		t.Fatalf("expected 203.0.113.9 to be rejected by 10.0.0.0/8")
	}
}

func TestCIDRInvalidEntryNeverDisablesAllowlist(t *testing.T) {
	if err := Check("10.2.3.4", []string{"10.0.0.0/8", "invalid"}); err == nil {
		t.Fatal("malformed allowlist accepted")
	}
}

func TestMappedAndEmptyEntries(t *testing.T) {
	raw := []string{" ", " ::ffff:192.0.2.0/120 ", "2001:db8::1"}
	clean, bad := Normalize(raw)
	if bad != nil || len(clean) != 2 || clean[0] != "::ffff:192.0.2.0/120" || raw[1] == clean[0] {
		t.Fatalf("unexpected normalization %v %v", clean, bad)
	}
	for _, ip := range []string{"192.0.2.10", "::ffff:192.0.2.11", "2001:db8::1"} {
		if err := Check(ip, raw); err != nil {
			t.Fatal(err)
		}
	}
	if Check("", raw) == nil || Check("", []string{" "}) != nil {
		t.Fatal("empty address requires an unrestricted list")
	}
	if _, bad := Normalize([]string{" valid? "}); bad == nil || bad.Raw != " valid? " || bad.Cause == nil {
		t.Fatal("missing original validation detail")
	}
}
