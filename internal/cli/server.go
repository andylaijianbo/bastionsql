package cli

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/bastionsql/bastionsql/internal/app"
	"github.com/bastionsql/bastionsql/internal/config"
	"github.com/spf13/cobra"
)

func newServerCmd(assets AssetsBundle) *cobra.Command {
	cfg := config.LoadFromEnv()
	cmd := &cobra.Command{Use: "server", Short: "Start BastionSQL server", RunE: func(cmd *cobra.Command, _ []string) error {
		return runServer(cmd.Context(), cfg, assets)
	}}
	cmd.Flags().StringVar(&cfg.Role, "role", cfg.Role, "Plane role: all | control | data")
	cmd.Flags().StringVar(&cfg.ListenAddr, "listen", cfg.ListenAddr, "HTTP listen address")
	cmd.Flags().StringVar(&cfg.TLSCertFile, "tls-cert", cfg.TLSCertFile, "PEM certificate file for inbound TLS (requires --tls-key)")
	cmd.Flags().StringVar(&cfg.TLSKeyFile, "tls-key", cfg.TLSKeyFile, "PEM private key file for inbound TLS (requires --tls-cert)")
	cmd.Flags().StringVar(&cfg.StoreDialect, "store", cfg.StoreDialect, "Metadata store dialect: sqlite | postgresql")
	cmd.Flags().StringVar(&cfg.StoreDSN, "store-dsn", cfg.StoreDSN, "SQLite store path/DSN")
	cmd.Flags().StringVar(&cfg.PGURL, "pg-url", cfg.PGURL, "PostgreSQL 16 connection URL")
	cmd.Flags().StringVar(&cfg.ApprovalPolicyFile, "policy-file", cfg.ApprovalPolicyFile, "External approval-policy.yaml override path")
	cmd.Flags().StringVar(&cfg.AdrDir, "adr-dir", cfg.AdrDir, "External ADR directory")
	cmd.Flags().StringVar(&cfg.DataPlaneURL, "data-plane-url", cfg.DataPlaneURL, "External Data Plane URL")
	cmd.Flags().StringVar(&cfg.CORSOrigins, "cors-origins", cfg.CORSOrigins, "Comma-separated CORS allowed origins (or '*')")
	cmd.Flags().BoolVar(&cfg.TrustProxy, "trust-proxy", cfg.TrustProxy, "Trust X-Forwarded-For / X-Real-IP headers for consumer IP allowlists")
	cmd.Flags().StringSliceVar(&cfg.AllowedHosts, "allowed-hosts", cfg.AllowedHosts, "Allowed upstream/datasource hostnames (or wildcards like *.db.internal)")
	cmd.Flags().StringVar(&cfg.OIDCJWKSURL, "oidc-jwks-url", cfg.OIDCJWKSURL, "External OIDC JWKS URL for OBO JWT verification")
	cmd.Flags().BoolVar(&cfg.AllowPrivateIP, "allow-private-ip", cfg.AllowPrivateIP, "Allow private IP upstream targets")
	return cmd
}

func runServer(parentCtx context.Context, cfg config.Config, assets AssetsBundle) error {
	if parentCtx == nil {
		parentCtx = context.Background()
	}
	if cfg.PGURL != "" {
		cfg.StoreDialect = "postgresql"
	}
	if (cfg.TLSCertFile == "") != (cfg.TLSKeyFile == "") {
		return errors.New("both --tls-cert and --tls-key must be set together")
	}
	rt, err := app.Build(parentCtx, cfg, app.Assets{WebFS: assets.WebFS, MigrationsFS: assets.MigrationsFS, ConfigFS: assets.ConfigFS, AdrFS: assets.AdrFS, Version: assets.Version, Commit: assets.Commit, BuildDate: assets.BuildDate})
	if err != nil {
		return err
	}
	defer func() { _ = rt.Close() }()
	ln, err := net.Listen("tcp", cfg.ListenAddr)
	if err != nil {
		return fmt.Errorf("listen %s: %w", cfg.ListenAddr, err)
	}
	scheme := "http"
	if cfg.TLSCertFile != "" && cfg.TLSKeyFile != "" {
		scheme = "https"
	}
	fmt.Printf("BastionSQL server listening on %s://%s (role=%s, store=%s)\n", scheme, ln.Addr().String(), cfg.Role, rt.Store.Dialect())
	return serveHTTP(parentCtx, ln, rt.Router, cfg.TLSCertFile, cfg.TLSKeyFile, func() {
		if rt.HTTPControl != nil {
			rt.HTTPControl.Close()
		}
	})
}

func serveHTTP(parentCtx context.Context, ln net.Listener, handler http.Handler, tlsCertFile, tlsKeyFile string, onShutdown ...func()) error {
	srv := &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       90 * time.Second,
		MaxHeaderBytes:    1 << 20,
		TLSConfig:         &tls.Config{MinVersion: tls.VersionTLS12},
	}
	errCh := make(chan error, 1)
	go func() {
		var err error
		if tlsCertFile != "" && tlsKeyFile != "" {
			err = srv.ServeTLS(ln, tlsCertFile, tlsKeyFile)
		} else {
			err = srv.Serve(ln)
		}
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			errCh <- err
		}
		close(errCh)
	}()
	sigCtx, stop := signal.NotifyContext(parentCtx, os.Interrupt, syscall.SIGTERM)
	defer stop()
	select {
	case err := <-errCh:
		return err
	case <-sigCtx.Done():
		for _, fn := range onShutdown {
			if fn != nil {
				fn()
			}
		}
		shutCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		return srv.Shutdown(shutCtx)
	}
}
