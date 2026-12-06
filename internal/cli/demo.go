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
	"github.com/bastionsql/bastionsql/internal/demo"
	"github.com/spf13/cobra"
)

func newDemoCmd(assets AssetsBundle) *cobra.Command {
	var host string
	var port int

	cmd := &cobra.Command{
		Use:   "demo",
		Short: "Start zero-config interactive BastionSQL demo with embedded SQLite, full 4 APIs, and WebUI",
		RunE: func(cmd *cobra.Command, _ []string) error {
			return runDemo(cmd.Context(), assets, host, port)
		},
	}

	cmd.Flags().StringVar(&host, "host", "127.0.0.1", "HTTP listen host")
	cmd.Flags().IntVar(&port, "port", 4174, "HTTP listen port")
	return cmd
}

func runDemo(parentCtx context.Context, assets AssetsBundle, host string, port int) error {
	if parentCtx == nil {
		parentCtx = context.Background()
	}

	cfg := config.LoadFromEnv()
	cfg.Mode = "demo"
	cfg.Role = config.RoleAll
	cfg.ListenAddr = fmt.Sprintf("%s:%d", host, port)
	cfg.StoreDialect = "sqlite"
	cfg.StoreDSN = fmt.Sprintf("file:bastion_demo_meta_%d?mode=memory&cache=shared", port)
	cfg.AllowPrivateIP = true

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

	seeded, err := demo.Seed(parentCtx, rt.Store, rt.Governance)
	if err != nil {
		return fmt.Errorf("seed demo environment: %w", err)
	}
	defer func() { _ = seeded.BusinessDB.Close() }()
	rt.Datasources.RegisterSQLiteDB(seeded.Datasource, seeded.BusinessDB)
	if rt.HTTPConsumer != nil {
		_ = rt.HTTPConsumer.ReloadRoutes(parentCtx)
	}

	ln, err := net.Listen("tcp", cfg.ListenAddr)
	if err != nil {
		return fmt.Errorf("listen %s: %w", cfg.ListenAddr, err)
	}

	srv := &http.Server{
		Handler:           rt.Router,
		ReadHeaderTimeout: 10 * time.Second,
	}

	displayHost := host
	if displayHost == "0.0.0.0" || displayHost == "::" || displayHost == "" {
		displayHost = "127.0.0.1"
	}
	actualPort := ln.Addr().(*net.TCPAddr).Port
	baseURL := fmt.Sprintf("http://%s:%d", displayHost, actualPort)

	fmt.Println("========================================================================")
	fmt.Println("  BastionSQL Interactive Demo Ready")
	fmt.Println("========================================================================")
	fmt.Printf("  Workbench UI        : %s\n", baseURL)
	fmt.Printf("  Consumer Data API   : %s/svc/commerce/orders\n", baseURL)
	fmt.Printf("  Consumer MCP        : %s/mcp\n", baseURL)
	fmt.Printf("  Authoring MCP       : %s/mcp-author\n", baseURL)
	fmt.Printf("  Readiness / Metrics : %s/readyz  |  %s/metrics\n", baseURL, baseURL)
	fmt.Printf("  UI Login            : admin / %s  (or reviewer / author)\n", demo.DemoPassword)
	fmt.Printf("  Consumer Token      : %s\n", demo.DemoConsumerAIToken)
	fmt.Printf("  Author Token        : %s\n", demo.DemoAuthorToken)
	fmt.Printf("  Alice OBO Token     : %s (sales / cn-east)\n", demo.DemoAliceOBOToken)
	fmt.Printf("  Embedded Policy     : v%s (ADR %s · %s)\n", rt.Policy.Version, rt.Policy.ADR, rt.Policy.Hash)
	fmt.Println("========================================================================")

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
		shutCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		return srv.Shutdown(shutCtx)
	}
}
