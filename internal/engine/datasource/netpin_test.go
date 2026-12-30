package datasource_test

import (
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/engine/datasource"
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

func TestNetGuardNewHTTPClient(t *testing.T) {
	t.Run("no redirects when maxRedirects <= 0", func(t *testing.T) {
		target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusOK)
		}))
		defer target.Close()
		redir := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, target.URL, http.StatusFound)
		}))
		defer redir.Close()

		guard := datasource.NewNetGuard([]string{"127.0.0.1"}, false)
		resp, err := guard.NewHTTPClient(5*time.Second, 0).Get(redir.URL)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusFound {
			t.Fatalf("expected 302 without following redirect, got %d", resp.StatusCode)
		}
	})

	t.Run("strips Authorization on cross-host redirect", func(t *testing.T) {
		var sawAuth string
		target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			sawAuth = r.Header.Get("Authorization")
			w.WriteHeader(http.StatusOK)
		}))
		defer target.Close()
		redir := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, target.URL, http.StatusFound)
		}))
		defer redir.Close()

		guard := datasource.NewNetGuard([]string{"127.0.0.1"}, false)
		req, _ := http.NewRequest(http.MethodGet, redir.URL, nil)
		req.Header.Set("Authorization", "Bearer secret-token")
		resp, err := guard.NewHTTPClient(5*time.Second, 3).Do(req)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK || sawAuth != "" {
			t.Fatalf("expected 200 with stripped Authorization, got status=%d auth=%q", resp.StatusCode, sawAuth)
		}
	})

	t.Run("blocks redirect to disallowed host", func(t *testing.T) {
		redir := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, "http://169.254.169.254/latest/meta-data/", http.StatusFound)
		}))
		defer redir.Close()

		guard := datasource.NewNetGuard([]string{"127.0.0.1"}, false)
		if _, err := guard.NewHTTPClient(5*time.Second, 3).Get(redir.URL); err == nil || !strings.Contains(err.Error(), "forbidden") {
			t.Fatalf("expected metadata redirect to be forbidden, got: %v", err)
		}
	})

	t.Run("rejects excessive redirect hops", func(t *testing.T) {
		var selfURL string
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, selfURL, http.StatusFound)
		}))
		defer srv.Close()
		selfURL = srv.URL

		guard := datasource.NewNetGuard([]string{"127.0.0.1"}, false)
		if _, err := guard.NewHTTPClient(5*time.Second, 2).Get(srv.URL); err == nil || !strings.Contains(err.Error(), "too many redirects") {
			t.Fatalf("expected too many redirects error, got: %v", err)
		}
	})
}
