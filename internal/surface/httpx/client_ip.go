package httpx

import (
	"net"
	"net/http"
	"net/netip"
	"strings"
)

// ExtractClientIP resolves the caller IP. When trustProxy is set, X-Forwarded-For
// is walked right-to-left skipping the immediate peer and trusted proxy hops so
// multi-hop chains (client -> proxy1 -> proxy2 -> app) resolve to the client
// rather than to the intermediate proxy. Optional trustedCIDRs explicitly lists
// proxy networks to skip; without them, private/loopback/link-local hops other
// than the leftmost entry are skipped.
func ExtractClientIP(r *http.Request, trustProxy bool, trustedCIDRs ...string) string {
	if r == nil {
		return ""
	}
	remoteHost := strings.TrimSpace(r.RemoteAddr)
	if h, _, err := net.SplitHostPort(remoteHost); err == nil {
		remoteHost = h
	}
	var remoteAddr netip.Addr
	if addr, err := netip.ParseAddr(remoteHost); err == nil {
		remoteAddr = addr.Unmap()
		remoteHost = remoteAddr.String()
	}
	if trustProxy {
		if xff := strings.TrimSpace(r.Header.Get("X-Forwarded-For")); xff != "" {
			parts := strings.Split(xff, ",")
			prefixes := parseProxyPrefixes(trustedCIDRs)
			for i := len(parts) - 1; i >= 0; i-- {
				if addr, err := netip.ParseAddr(strings.TrimSpace(parts[i])); err == nil {
					u := addr.Unmap()
					if remoteAddr.IsValid() && u == remoteAddr {
						continue
					}
					if i > 0 && isProxyHop(u, prefixes, len(trustedCIDRs) > 0) {
						continue
					}
					return u.String()
				}
			}
		}
		if xri := strings.TrimSpace(r.Header.Get("X-Real-IP")); xri != "" {
			if addr, err := netip.ParseAddr(xri); err == nil {
				return addr.Unmap().String()
			}
		}
	}
	return remoteHost
}

func parseProxyPrefixes(cidrs []string) []netip.Prefix {
	if len(cidrs) == 0 {
		return nil
	}
	out := make([]netip.Prefix, 0, len(cidrs))
	for _, c := range cidrs {
		if p, err := netip.ParsePrefix(strings.TrimSpace(c)); err == nil {
			out = append(out, p.Masked())
		}
	}
	return out
}

func isProxyHop(u netip.Addr, prefixes []netip.Prefix, explicitCIDRs bool) bool {
	if explicitCIDRs {
		for _, p := range prefixes {
			if p.Contains(u) {
				return true
			}
		}
		return false
	}
	return u.IsPrivate() || u.IsLoopback() || u.IsLinkLocalUnicast()
}
