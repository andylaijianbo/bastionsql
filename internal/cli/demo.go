package cli

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/bastionsql/bastionsql/internal/governance/policy"
	"github.com/bastionsql/bastionsql/internal/kernel/sqlast"
	"github.com/bastionsql/bastionsql/internal/store/sqlite"
	"github.com/bastionsql/bastionsql/internal/surface/ops"
	"github.com/bastionsql/bastionsql/internal/surface/webui"
	"github.com/go-chi/chi/v5"
	"github.com/spf13/cobra"
)

func newDemoCmd(assets AssetsBundle) *cobra.Command {
	var host string
	var port int

	cmd := &cobra.Command{
		Use:   "demo",
		Short: "Start zero-config interactive BastionSQL demo with embedded SQLite and WebUI",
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

	if err := ensureEphemeralSecretEnv("BASTION_SECRET_KEY"); err != nil {
		return err
	}
	if err := ensureEphemeralSecretEnv("BASTION_PARAM_HASH_KEY"); err != nil {
		return err
	}

	pol, err := policy.LoadFromFS(assets.ConfigFS, "approval-policy.yaml", assets.AdrFS, "embedded")
	if err != nil {
		return fmt.Errorf("verify embedded approval policy: %w", err)
	}

	db, err := sqlite.OpenMemory(parentCtx, fmt.Sprintf("bastionsql_demo_%d", port))
	if err != nil {
		return err
	}
	defer func() { _ = db.Close() }()

	migStatus, err := sqlite.Migrate(parentCtx, db, assets.MigrationsFS)
	if err != nil {
		return fmt.Errorf("apply embedded sqlite migrations: %w", err)
	}

	analyzer, err := sqlast.NewAnalyzer(1024, 0)
	if err != nil {
		return fmt.Errorf("init sqlast analyzer: %w", err)
	}
	wasmWarmupDur, err := analyzer.Warmup()
	if err != nil {
		return fmt.Errorf("warmup sqlast wasm parser: %w", err)
	}

	uiHandler, err := webui.NewHandler(assets.WebFS)
	if err != nil {
		return fmt.Errorf("init embedded webui: %w", err)
	}

	r := chi.NewRouter()
	ops.Mount(r, ops.ReadinessInfo{
		Mode:         "demo-m1",
		Role:         "all",
		WasmWarmupMs: wasmWarmupDur.Milliseconds(),
		Policy:       pol,
		Store:        migStatus,
	})
	r.Handle("/*", uiHandler)

	addr := fmt.Sprintf("%s:%d", host, port)
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		return fmt.Errorf("listen %s: %w", addr, err)
	}

	srv := &http.Server{
		Handler:           r,
		ReadHeaderTimeout: 10 * time.Second,
	}

	displayHost := host
	if displayHost == "0.0.0.0" || displayHost == "::" || displayHost == "" {
		displayHost = "127.0.0.1"
	}
	actualPort := ln.Addr().(*net.TCPAddr).Port
	baseURL := fmt.Sprintf("http://%s:%d", displayHost, actualPort)

	fmt.Println("========================================================================")
	fmt.Println("  BastionSQL M0 Interactive Demo Ready")
	fmt.Println("========================================================================")
	fmt.Printf("  Workbench UI        : %s\n", baseURL)
	fmt.Printf("  Readiness Probe     : %s/readyz\n", baseURL)
	fmt.Printf("  Embedded Policy     : v%s (ADR %s · %s)\n", pol.Version, pol.ADR, pol.Hash)
	fmt.Printf("  Embedded SQLite     : %d migration(s) applied (%s)\n", migStatus.MigrationsApplied, migStatus.LatestVersion)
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
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		return srv.Shutdown(shutdownCtx)
	}
}

func ensureEphemeralSecretEnv(key string) error {
	if os.Getenv(key) != "" {
		return nil
	}
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return fmt.Errorf("generate ephemeral %s: %w", key, err)
	}
	return os.Setenv(key, hex.EncodeToString(buf))
}
