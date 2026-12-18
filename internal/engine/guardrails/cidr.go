package guardrails

import (
	"fmt"
	"net/netip"
	"strings"

	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
)

func parseCIDROrIP(raw string) (netip.Prefix, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return netip.Prefix{}, fmt.Errorf("empty CIDR/IP entry")
	}
	if strings.Contains(s, "/") {
		p, err := netip.ParsePrefix(s)
		if err != nil {
			return netip.Prefix{}, err
		}
		addr := p.Addr().Unmap()
		if addr.Is4() && p.Addr().Is4In6() {
			bits := max(p.Bits()-96, 0)
			return netip.PrefixFrom(addr, bits).Masked(), nil
		}
		return p.Masked(), nil
	}
	addr, err := netip.ParseAddr(s)
	if err != nil {
		return netip.Prefix{}, err
	}
	addr = addr.Unmap()
	return netip.PrefixFrom(addr, addr.BitLen()), nil
}

func ValidateCIDRs(cidrs []string) error {
	for _, c := range cidrs {
		if strings.TrimSpace(c) == "" {
			continue
		}
		if _, err := parseCIDROrIP(c); err != nil {
			return berr.New(berr.CodeValidationFailed, fmt.Sprintf("Invalid CIDR or IP address %q: %v", c, err))
		}
	}
	return nil
}

func parseCIDRs(cidrs []string) ([]netip.Prefix, error) {
	var prefixes []netip.Prefix
	for _, raw := range cidrs {
		if strings.TrimSpace(raw) == "" {
			continue
		}
		p, err := parseCIDROrIP(raw)
		if err != nil {
			return nil, err
		}
		prefixes = append(prefixes, p)
	}
	return prefixes, nil
}

func checkParsedCIDRAllowlist(clientIP string, prefixes []netip.Prefix) error {
	if len(prefixes) == 0 {
		return nil
	}
	addr, err := netip.ParseAddr(strings.TrimSpace(clientIP))
	if err != nil {
		return berr.New(berr.CodeForbidden, "Client IP address cannot be verified against consumer CIDR allowlist")
	}
	addr = addr.Unmap()
	for _, p := range prefixes {
		if p.Contains(addr) {
			return nil
		}
	}
	return berr.New(berr.CodeForbidden, fmt.Sprintf("Client IP %s is not in consumer allowed CIDRs", addr.String())).
		WithRemediation("check_ip_allowlist", "Invoke from an authorized network range or update allowedCidrs on this consumer.", false)
}

func CheckCIDRAllowlist(clientIP string, allowed []string) error {
	prefixes, err := parseCIDRs(allowed)
	if err != nil {
		return berr.New(berr.CodeForbidden, "Invalid consumer IP allowlist configuration")
	}
	return checkParsedCIDRAllowlist(clientIP, prefixes)
}
