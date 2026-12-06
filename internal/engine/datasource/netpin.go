package datasource

import (
	"context"
	"fmt"
	"net"
	"net/netip"
	"strings"
	"time"

	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
)

// Resolver abstracts DNS lookup for deterministic testing of IP pinning.
type Resolver interface {
	LookupIPAddr(ctx context.Context, host string) ([]net.IPAddr, error)
}

// NetGuard enforces host allowlists, blocks cloud metadata/link-local targets,
// and pins DNS resolution at dial time to defeat TOCTOU DNS rebinding.
type NetGuard struct {
	AllowedHosts []string
	DevInsecure  bool
	Resolver     Resolver
	DialTimeout  time.Duration
}

// NewNetGuard constructs a NetGuard with sensible defaults.
func NewNetGuard(allowedHosts []string, devInsecure bool) *NetGuard {
	return &NetGuard{
		AllowedHosts: append([]string(nil), allowedHosts...),
		DevInsecure:  devInsecure,
		Resolver:     net.DefaultResolver,
		DialTimeout:  5 * time.Second,
	}
}

// ValidateHost checks static host syntax, cloud metadata blocklist, and allowlist.
func (g *NetGuard) ValidateHost(host string) error {
	h := strings.TrimSpace(strings.Trim(host, "[]"))
	if h == "" {
		return berr.New(berr.CodeValidationFailed, "Data source host cannot be empty")
	}

	if ip, err := netip.ParseAddr(h); err == nil {
		if isBlockedIP(ip) {
			return berr.New(berr.CodeValidationFailed, fmt.Sprintf("Connection to metadata/link-local IP %q is forbidden", host))
		}
	}

	if len(g.AllowedHosts) == 0 {
		if !g.DevInsecure {
			return berr.New(berr.CodeValidationFailed, "Production requires 'allowedHosts' to be explicitly configured for data sources")
		}
		return nil
	}

	for _, allowed := range g.AllowedHosts {
		a := strings.TrimSpace(allowed)
		if strings.EqualFold(a, h) {
			return nil
		}
		if strings.HasPrefix(a, "*.") && len(h) > len(a)-1 && strings.EqualFold(h[len(h)-(len(a)-1):], a[1:]) {
			return nil
		}
	}
	return berr.New(berr.CodeValidationFailed, fmt.Sprintf("Host %q is not in allowedHosts whitelist", host))
}

// ResolveAndValidate resolves host to concrete IP addresses and verifies every returned IP.
func (g *NetGuard) ResolveAndValidate(ctx context.Context, host string) ([]netip.Addr, error) {
	if err := g.ValidateHost(host); err != nil {
		return nil, err
	}
	h := strings.TrimSpace(strings.Trim(host, "[]"))
	if ip, err := netip.ParseAddr(h); err == nil {
		if isBlockedIP(ip) {
			return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Connection to forbidden IP %q rejected", host))
		}
		return []netip.Addr{ip.Unmap()}, nil
	}

	res := g.Resolver
	if res == nil {
		res = net.DefaultResolver
	}
	addrs, err := res.LookupIPAddr(ctx, h)
	if err != nil || len(addrs) == 0 {
		return nil, berr.New(berr.CodeDatasourceUnavailable, fmt.Sprintf("Failed to resolve data source host %q", host), map[string]any{"retry": true})
	}

	out := make([]netip.Addr, 0, len(addrs))
	for _, a := range addrs {
		ip, ok := netip.AddrFromSlice(a.IP)
		if !ok {
			continue
		}
		unmapped := ip.Unmap()
		if isBlockedIP(unmapped) {
			return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Host %q resolved to forbidden metadata/link-local IP %s", host, unmapped))
		}
		out = append(out, unmapped)
	}
	if len(out) == 0 {
		return nil, berr.New(berr.CodeDatasourceUnavailable, fmt.Sprintf("No valid IP addresses resolved for %q", host))
	}
	return out, nil
}

// DialContext resolves, validates, and dials the pinned literal IP directly so the
// underlying TCP stack never re-resolves DNS to a rebinding target.
func (g *NetGuard) DialContext(ctx context.Context, network, addr string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, fmt.Errorf("split host port %q: %w", addr, err)
	}
	ips, err := g.ResolveAndValidate(ctx, host)
	if err != nil {
		return nil, err
	}

	timeout := g.DialTimeout
	if timeout <= 0 {
		timeout = 5 * time.Second
	}
	dialer := &net.Dialer{Timeout: timeout}

	var lastErr error
	for _, ip := range ips {
		target := net.JoinHostPort(ip.String(), port)
		conn, err := dialer.DialContext(ctx, network, target)
		if err == nil {
			return conn, nil
		}
		lastErr = err
	}
	return nil, lastErr
}

func isBlockedIP(ip netip.Addr) bool {
	u := ip.Unmap()
	if !u.IsValid() {
		return true
	}
	// Block all link-local unicast (169.254.0.0/16, fe80::/10), multicast, and unspecified
	if u.IsLinkLocalUnicast() || u.IsLinkLocalMulticast() || u.IsMulticast() || u.IsUnspecified() {
		return true
	}
	// Explicitly block AWS/GCP/Azure IPv6 IMDS endpoint fd00:ec2::254
	imdsV6 := netip.MustParseAddr("fd00:ec2::254")
	return u == imdsV6
}
