// Package allowlist defines consumer network rules for import, authoring and execution.
package allowlist

import (
	"fmt"
	"net/netip"
	"strings"

	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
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

// InvalidEntry preserves the input spelling for transport-specific validation messages.
type InvalidEntry struct {
	Raw   string
	Cause error
}

// Normalize validates all nonempty entries and retains the original IP notation.
func Normalize(entries []string) ([]string, *InvalidEntry) {
	var clean []string
	for _, raw := range entries {
		entry := strings.TrimSpace(raw)
		if entry == "" {
			continue
		}
		if _, err := parseCIDROrIP(entry); err != nil {
			return nil, &InvalidEntry{Raw: raw, Cause: err}
		}
		clean = append(clean, entry)
	}
	return clean, nil
}

// Check validates even entries after a match. A malformed persisted list must
// never turn into unrestricted access.
func Check(clientIP string, allowed []string) error {
	if len(allowed) == 0 {
		return nil
	}
	addr, err := netip.ParseAddr(strings.TrimSpace(clientIP))
	addr = addr.Unmap()
	restricted, matched := false, false
	for _, raw := range allowed {
		if strings.TrimSpace(raw) == "" {
			continue
		}
		p, parseErr := parseCIDROrIP(raw)
		if parseErr != nil {
			return berr.New(berr.CodeForbidden, "Invalid consumer IP allowlist configuration")
		}
		restricted = true
		matched = matched || p.Contains(addr)
	}
	if !restricted || matched {
		return nil
	}
	if err != nil {
		return berr.New(berr.CodeForbidden, "Client IP address cannot be verified against consumer CIDR allowlist")
	}
	return berr.New(berr.CodeForbidden, fmt.Sprintf("Client IP %s is not in consumer allowed CIDRs", addr.String())).
		WithRemediation("check_ip_allowlist", "Invoke from an authorized network range or update allowedCidrs on this consumer.", false)
}
