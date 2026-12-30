package datasource

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"time"

	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

type Resolver interface {
	LookupIPAddr(ctx context.Context, host string) ([]net.IPAddr, error)
}

var (
	imdsV6      = netip.MustParseAddr("fd00:ec2::254")
	prefix0Net  = netip.MustParsePrefix("0.0.0.0/8")
	prefixCGNAT = netip.MustParsePrefix("100.64.0.0/10")
	prefixNAT64 = netip.MustParsePrefix("64:ff9b::/96")
	prefix6to4  = netip.MustParsePrefix("2002::/16")
	broadcastV4 = netip.MustParseAddr("255.255.255.255")
)

type NetGuard struct {
	AllowedHosts []string
	DevInsecure  bool
	Resolver     Resolver
	DialTimeout  time.Duration
	dialer       *net.Dialer
}

func NewNetGuard(allowedHosts []string, devInsecure bool) *NetGuard {
	return &NetGuard{
		AllowedHosts: append([]string(nil), allowedHosts...),
		DevInsecure:  devInsecure,
		Resolver:     net.DefaultResolver,
		DialTimeout:  5 * time.Second,
		dialer:       &net.Dialer{Timeout: 5 * time.Second},
	}
}

func normalizeHost(host string) string {
	h := strings.TrimSpace(host)
	if strings.HasPrefix(h, "[") && strings.HasSuffix(h, "]") && len(h) >= 2 {
		h = h[1 : len(h)-1]
	}
	return strings.TrimSuffix(h, ".")
}

func (g *NetGuard) ValidateHost(host string) error {
	h := normalizeHost(host)
	if h == "" {
		return berr.New(berr.CodeValidationFailed, "Data source host cannot be empty")
	}
	if strings.ContainsRune(h, '%') {
		return berr.New(berr.CodeValidationFailed, "Zoned IPv6 host literals are forbidden")
	}
	if ip, err := netip.ParseAddr(h); err == nil && isAlwaysBlockedIP(ip) {
		return berr.New(berr.CodeValidationFailed, fmt.Sprintf("Connection to metadata/link-local IP %q is forbidden", host))
	}
	if len(g.AllowedHosts) == 0 {
		if !g.DevInsecure {
			return berr.New(berr.CodeValidationFailed, "Production requires 'allowedHosts' to be explicitly configured for data sources")
		}
		return nil
	}
	for _, allowed := range g.AllowedHosts {
		a := normalizeHost(allowed)
		if a != "" && (strings.EqualFold(a, h) || (strings.HasPrefix(a, "*.") && len(h) > len(a)-1 && strings.EqualFold(h[len(h)-(len(a)-1):], a[1:]))) {
			return nil
		}
	}
	return berr.New(berr.CodeValidationFailed, fmt.Sprintf("Host %q is not in allowedHosts whitelist", host))
}

func (g *NetGuard) ResolveAndValidate(ctx context.Context, host string) ([]netip.Addr, error) {
	if err := g.ValidateHost(host); err != nil {
		return nil, err
	}
	h := normalizeHost(host)
	if ip, err := netip.ParseAddr(h); err == nil {
		u := ip.Unmap().WithZone("")
		if isAlwaysBlockedIP(u) || (!g.DevInsecure && (u.IsLoopback() || u.IsPrivate()) && !g.isHostAllowed(u.String())) {
			return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Host %q resolves to forbidden IP %s", host, u))
		}
		return []netip.Addr{u}, nil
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
		u := ip.Unmap().WithZone("")
		if isAlwaysBlockedIP(u) || (!g.DevInsecure && u.IsLoopback() && !g.isHostAllowed(u.String())) {
			return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Host %q resolved to forbidden IP %s", host, u))
		}
		out = append(out, u)
	}
	if len(out) == 0 {
		return nil, berr.New(berr.CodeDatasourceUnavailable, fmt.Sprintf("No valid IP addresses resolved for %q", host))
	}
	return out, nil
}

func (g *NetGuard) DialContext(ctx context.Context, network, addr string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, fmt.Errorf("split host port %q: %w", addr, err)
	}
	ips, err := g.ResolveAndValidate(ctx, host)
	if err != nil {
		return nil, err
	}
	dialer := g.dialer
	if dialer == nil || (g.DialTimeout > 0 && dialer.Timeout != max(g.DialTimeout, 5*time.Second)) {
		dialer = &net.Dialer{Timeout: max(g.DialTimeout, 5*time.Second)}
	}
	var lastErr error
	for _, ip := range ips {
		if conn, dErr := dialer.DialContext(ctx, network, net.JoinHostPort(ip.String(), port)); dErr == nil {
			return conn, nil
		} else {
			lastErr = dErr
		}
	}
	return nil, lastErr
}

// NewHTTPClient returns an *http.Client whose dialing and redirect hops are
// enforced by this NetGuard. Pass maxRedirects <= 0 to forbid redirects
// altogether; otherwise up to maxRedirects-1 redirects are followed (matching
// Go's len(via) >= maxRedirects convention) while validating each target
// scheme/host and stripping Authorization on cross-host redirects.
func (g *NetGuard) NewHTTPClient(timeout time.Duration, maxRedirects int) *http.Client {
	return &http.Client{
		Transport: &http.Transport{DialContext: g.DialContext},
		Timeout:   timeout,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if maxRedirects <= 0 {
				return http.ErrUseLastResponse
			}
			if len(via) >= maxRedirects {
				return errors.New("too many redirects")
			}
			if req.URL.Scheme != "http" && req.URL.Scheme != "https" {
				return berr.New(berr.CodeForbidden, "Unsupported redirect scheme")
			}
			if err := g.ValidateHost(req.URL.Hostname()); err != nil {
				return err
			}
			if len(via) > 0 && !strings.EqualFold(req.URL.Host, via[0].URL.Host) {
				req.Header.Del("Authorization")
			}
			return nil
		},
	}
}

func (g *NetGuard) isHostAllowed(h string) bool {
	for _, allowed := range g.AllowedHosts {
		if strings.EqualFold(normalizeHost(allowed), h) {
			return true
		}
	}
	return false
}

func isAlwaysBlockedIP(ip netip.Addr) bool {
	u := ip.Unmap().WithZone("")
	return !u.IsValid() || u.IsLinkLocalUnicast() || u.IsLinkLocalMulticast() || u.IsMulticast() || u.IsUnspecified() ||
		u == imdsV6 || u == broadcastV4 || prefix0Net.Contains(u) || prefixCGNAT.Contains(u) || prefixNAT64.Contains(u) || prefix6to4.Contains(u)
}

func BuildTLSConfig(host string, ssl *store.DatasourceSSL, allowInsecure ...bool) (*tls.Config, string, error) {
	if ssl == nil || !ssl.Enabled {
		return nil, "", nil
	}
	insecure := ssl.RejectUnauthorized != nil && !*ssl.RejectUnauthorized
	if insecure && len(allowInsecure) > 0 && !allowInsecure[0] {
		return nil, "", berr.New(berr.CodeValidationFailed, "rejectUnauthorized=false is forbidden outside dev/insecure mode")
	}
	sni := strings.TrimSpace(ssl.ServerName)
	if sni == "" {
		sni = normalizeHost(host)
	}
	cfg := &tls.Config{MinVersion: tls.VersionTLS12, ServerName: sni, InsecureSkipVerify: insecure}
	if ca := strings.TrimSpace(ssl.CA); ca != "" {
		pool := x509.NewCertPool()
		if !pool.AppendCertsFromPEM([]byte(ca)) {
			return nil, "", berr.New(berr.CodeValidationFailed, "Invalid datasource SSL CA certificate PEM")
		}
		cfg.RootCAs = pool
	}
	cert, key := strings.TrimSpace(ssl.Cert), strings.TrimSpace(ssl.Key)
	if (cert != "") != (key != "") {
		return nil, "", berr.New(berr.CodeValidationFailed, "Both SSL client cert and key PEM are required for mTLS")
	}
	if cert != "" {
		kp, err := tls.X509KeyPair([]byte(cert), []byte(key))
		if err != nil {
			return nil, "", berr.New(berr.CodeValidationFailed, fmt.Sprintf("Invalid mTLS client keypair: %v", err))
		}
		cfg.Certificates = []tls.Certificate{kp}
	}
	sum := sha256.Sum256([]byte(fmt.Sprintf("%s|%v|%s|%s|%s", sni, insecure, ssl.CA, ssl.Cert, ssl.Key)))
	return cfg, "bastion_tls_" + hex.EncodeToString(sum[:8]), nil
}
