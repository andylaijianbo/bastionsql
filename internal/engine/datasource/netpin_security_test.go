package datasource_test

import (
	"context"
	"net"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/engine/datasource"
)

func TestSecurityNetGuardSSRFMatrix(t *testing.T) {
	ctx := context.Background()
	prodGuard := datasource.NewNetGuard(nil, false)
	for _, h := range []string{"", "127.0.0.1", "::1", "10.0.0.1", "192.168.1.1", "169.254.169.254", "fc00::1", "::ffff:127.0.0.1", "fe80::1%eth0"} {
		if err := prodGuard.ValidateHost(h); err == nil {
			t.Fatalf("expected ValidateHost(%q) blocked when allowedHosts empty", h)
		}
	}

	// Always-blocked ranges (metadata, link-local, unspecified, CGNAT, NAT64, 6to4, zoned IPv6) cannot be bypassed even via DevInsecure=true or wildcard/exact allowlists
	permissive := datasource.NewNetGuard([]string{"*.internal", "0.0.0.0", "169.254.169.254", "100.64.0.5", "64:ff9b::1", "2002::1", "::ffff:169.254.169.254", "fd00:ec2::254"}, true)
	for _, h := range []string{"0.0.0.0", "169.254.169.254", "100.64.0.5", "64:ff9b::1", "2002::1", "::ffff:169.254.169.254", "fd00:ec2::254", "fe80::1%eth0"} {
		if err := permissive.ValidateHost(h); err == nil {
			t.Fatalf("expected always-blocked host %q rejected", h)
		}
	}

	// DNS rebinding to loopback or IPv4-mapped loopback fails when host is domain in prod mode
	strictDomain := datasource.NewNetGuard([]string{"app.internal"}, false)
	strictDomain.Resolver = &stubResolver{ips: map[string][]net.IPAddr{
		"app.internal": {{IP: net.ParseIP("::ffff:127.0.0.1")}},
	}}
	if _, err := strictDomain.ResolveAndValidate(ctx, "app.internal"); err == nil {
		t.Fatalf("expected IPv4-mapped loopback DNS resolution to be blocked")
	}

	// Wildcard allowlist checks domain matching strictly
	if err := strictDomain.ValidateHost("evil.app.internal"); err == nil {
		t.Fatalf("expected non-matching subdomain to be rejected without wildcard")
	}
	wild := datasource.NewNetGuard([]string{"*.db.internal"}, false)
	if err := wild.ValidateHost("read.db.internal"); err != nil {
		t.Fatalf("expected wildcard match to pass, got %v", err)
	}
	if err := wild.ValidateHost("db.internal"); err == nil {
		t.Fatalf("expected bare domain not to match *.db.internal")
	}
}
