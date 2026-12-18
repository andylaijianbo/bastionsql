package cli

import (
	"context"
	"fmt"
	"net"
	"time"

	"github.com/bastionsql/bastionsql/internal/app"
	"github.com/bastionsql/bastionsql/internal/config"
	"github.com/bastionsql/bastionsql/internal/demo"
	"github.com/spf13/cobra"
)

func newDemoCmd(assets AssetsBundle) *cobra.Command {
	var host string
	var port int
	cmd := &cobra.Command{Use: "demo", Short: "Start zero-config interactive BastionSQL demo", RunE: func(cmd *cobra.Command, _ []string) error {
		return runDemo(cmd.Context(), assets, host, port)
	}}
	cmd.Flags().StringVar(&host, "host", "127.0.0.1", "HTTP listen host")
	cmd.Flags().IntVar(&port, "port", 4174, "HTTP listen port")
	return cmd
}

func runDemo(parentCtx context.Context, assets AssetsBundle, host string, port int) error {
	if parentCtx == nil {
		parentCtx = context.Background()
	}
	cfg := config.LoadFromEnv()
	cfg.Mode, cfg.Role, cfg.ListenAddr, cfg.StoreDialect, cfg.AllowPrivateIP = "demo", config.RoleAll, fmt.Sprintf("%s:%d", host, port), "sqlite", true
	// Demo uses a throwaway in-memory store; opt into a per-process key explicitly.
	cfg.AllowEphemeralKeys = true
	cfg.StoreDSN = fmt.Sprintf("file:bastion_demo_meta_%d_%d?mode=memory&cache=shared", port, time.Now().UnixNano())
	rt, err := app.Build(parentCtx, cfg, app.Assets{WebFS: assets.WebFS, MigrationsFS: assets.MigrationsFS, ConfigFS: assets.ConfigFS, AdrFS: assets.AdrFS, Version: assets.Version, Commit: assets.Commit, BuildDate: assets.BuildDate})
	if err != nil {
		return err
	}
	defer func() { _ = rt.Close() }()
	seeded, err := demo.Seed(parentCtx, rt.Store, rt.Governance)
	if err != nil {
		return fmt.Errorf("seed demo environment: %w", err)
	}
	defer func() { _ = seeded.Close() }()
	rt.Datasources.RegisterSQLiteDB(seeded.Datasource, seeded.BusinessDB)
	if rt.HTTPConsumer != nil {
		_ = rt.HTTPConsumer.ReloadRoutes(parentCtx)
	}
	ln, err := net.Listen("tcp", cfg.ListenAddr)
	if err != nil {
		return fmt.Errorf("listen %s: %w", cfg.ListenAddr, err)
	}
	displayHost := host
	if displayHost == "0.0.0.0" || displayHost == "::" || displayHost == "" {
		displayHost = "127.0.0.1"
	}
	baseURL := fmt.Sprintf("http://%s:%d", displayHost, ln.Addr().(*net.TCPAddr).Port)
	fmt.Printf("BastionSQL Demo Ready: %s | UI Login: admin/%s | Consumer: %s | Author: %s | Policy: v%s\n",
		baseURL, demo.DemoPassword, demo.DemoConsumerAIToken, demo.DemoAuthorToken, rt.Policy.Version)
	return serveHTTP(parentCtx, ln, rt.Router, "", "")
}
