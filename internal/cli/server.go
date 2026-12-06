package cli

import (
	"context"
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

	cmd := &cobra.Command{
		Use:   "server",
		Short: "Start BastionSQL server (--role=all|control|data) with SQLite or PostgreSQL 16 Store",
		RunE: func(cmd *cobra.Command, _ []string) error {
			return runServer(cmd.Context(), cfg, assets)
		},
	}

	cmd.Flags().StringVar(&cfg.Role, "role", cfg.Role, "Plane role: all | control | data")
	cmd.Flags().StringVar(&cfg.ListenAddr, "listen", cfg.ListenAddr, "HTTP listen address")
	cmd.Flags().StringVar(&cfg.StoreDialect, "store", cfg.StoreDialect, "Metadata store dialect: sqlite | postgresql")
	cmd.Flags().StringVar(&cfg.StoreDSN, "store-dsn", cfg.StoreDSN, "SQLite store path/DSN")
	cmd.Flags().StringVar(&cfg.PGURL, "pg-url", cfg.PGURL, "PostgreSQL 16 connection URL")
	cmd.Flags().StringVar(&cfg.ApprovalPolicyFile, "policy-file", cfg.ApprovalPolicyFile, "External approval-policy.yaml override path")
	cmd.Flags().StringVar(&cfg.AdrDir, "adr-dir", cfg.AdrDir, "External ADR directory for policy validation")
	cmd.Flags().StringVar(&cfg.DataPlaneURL, "data-plane-url", cfg.DataPlaneURL, "External Data Plane URL advertised by Control Plane")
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

	rt, err := app.Build(parentCtx, cfg, app.Assets{
		WebFS:        assets.WebFS,
		MigrationsFS: assets.MigrationsFS,
		ConfigFS:     assets.ConfigFS,
		AdrFS:        assets.AdrFS,
	})
	if err != nil {
		return err
	}
	defer func() { _ = rt.Close() }()

	ln, err := net.Listen("tcp", cfg.ListenAddr)
	if err != nil {
		return fmt.Errorf("listen %s: %w", cfg.ListenAddr, err)
	}

	srv := &http.Server{
		Handler:           rt.Router,
		ReadHeaderTimeout: 10 * time.Second,
	}

	fmt.Printf("BastionSQL server listening on http://%s (role=%s, store=%s)\n", ln.Addr().String(), cfg.Role, rt.Store.Dialect())

	errCh := make(chan error, 1)
	go func() {
		if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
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
		shutCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		return srv.Shutdown(shutCtx)
	}
}
