package datasource_test

import (
	"context"
	"net"
	"testing"

	"github.com/bastionsql/bastionsql/internal/engine/datasource"
)

type stubResolver struct {
	ips map[string][]net.IPAddr
}

func (s *stubResolver) LookupIPAddr(_ context.Context, host string) ([]net.IPAddr, error) {
	return s.ips[host], nil
}

func TestNetGuardBlocksMetadataAndNonAllowlistedHosts(t *testing.T) {
	guard := datasource.NewNetGuard([]string{"127.0.0.1", "db.internal"}, false)

	if err := guard.ValidateHost("169.254.169.254"); err == nil {
		t.Fatal("expected metadata IPv4 169.254.169.254 to be blocked")
	}
	if err := guard.ValidateHost("fd00:ec2::254"); err == nil {
		t.Fatal("expected metadata IPv6 fd00:ec2::254 to be blocked")
	}
	if err := guard.ValidateHost("evil.example.com"); err == nil {
		t.Fatal("expected non-allowlisted host to be blocked")
	}
	if err := guard.ValidateHost("127.0.0.1"); err != nil {
		t.Fatalf("expected 127.0.0.1 to pass allowlist, got: %v", err)
	}

	// DNS rebinding defense: even if hostname is in allowedHosts, resolved IMDS IP must fail
	guard.Resolver = &stubResolver{
		ips: map[string][]net.IPAddr{
			"db.internal": {{IP: net.ParseIP("169.254.169.254")}},
		},
	}
	if _, err := guard.ResolveAndValidate(context.Background(), "db.internal"); err == nil {
		t.Fatal("expected DNS resolution to 169.254.169.254 to be rejected")
	}

	// Valid IP resolution succeeds
	guard.Resolver = &stubResolver{
		ips: map[string][]net.IPAddr{
			"db.internal": {{IP: net.ParseIP("10.0.1.25")}},
		},
	}
	resolved, err := guard.ResolveAndValidate(context.Background(), "db.internal")
	if err != nil || len(resolved) != 1 || resolved[0].String() != "10.0.1.25" {
		t.Fatalf("expected 10.0.1.25, got %v err=%v", resolved, err)
	}

	// Production fail-closed when allowedHosts empty
	prodEmpty := datasource.NewNetGuard(nil, false)
	if err := prodEmpty.ValidateHost("127.0.0.1"); err == nil {
		t.Fatal("expected empty allowedHosts to fail closed in production mode")
	}
}
