package httpx

import (
	"net"
	"net/http"
	"net/netip"
	"strings"
)

func ExtractClientIP(r *http.Request, trustProxy bool) string {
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
			for i := len(parts) - 1; i >= 0; i-- {
				if addr, err := netip.ParseAddr(strings.TrimSpace(parts[i])); err == nil {
					u := addr.Unmap()
					if remoteAddr.IsValid() && u == remoteAddr && i > 0 {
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
