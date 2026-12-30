package main

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"time"

	_ "github.com/jackc/pgx/v5/stdlib"
)

type envInfo struct {
	OS, Kernel, CPUModel, GoVersion, BastionVersion string
	LogicalCPUs                                     int
	MemTotalMB                                      int
	PGVersion, PGMaxConnections, PGSharedBuffers    string
}

func openDB(ctx context.Context, dsn string) (*sql.DB, error) {
	db, err := sql.Open("pgx", dsn)
	if err != nil {
		return nil, err
	}
	pctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	if err := db.PingContext(pctx); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("connect to PostgreSQL: %w", err)
	}
	return db, nil
}

func collectEnv(ctx context.Context, o options) (envInfo, error) {
	e := envInfo{GoVersion: runtime.Version(), LogicalCPUs: runtime.NumCPU(), OS: runtime.GOOS + "/" + runtime.GOARCH}
	if raw, err := os.ReadFile("/etc/os-release"); err == nil {
		for _, line := range strings.Split(string(raw), "\n") {
			if v, ok := strings.CutPrefix(line, "PRETTY_NAME="); ok {
				e.OS = strings.Trim(v, `"`) + " (" + runtime.GOARCH + ")"
			}
		}
	}
	if raw, err := os.ReadFile("/proc/cpuinfo"); err == nil {
		for _, line := range strings.Split(string(raw), "\n") {
			if k, v, ok := strings.Cut(line, ":"); ok && strings.TrimSpace(k) == "model name" {
				e.CPUModel = strings.TrimSpace(v)
				break
			}
		}
	}
	if raw, err := os.ReadFile("/proc/meminfo"); err == nil {
		for _, line := range strings.Split(string(raw), "\n") {
			var kb int
			if _, err := fmt.Sscanf(line, "MemTotal: %d kB", &kb); err == nil {
				e.MemTotalMB = kb / 1024
				break
			}
		}
	}
	if out, err := exec.CommandContext(ctx, "uname", "-sr").Output(); err == nil {
		e.Kernel = strings.TrimSpace(string(out))
	}
	if out, err := exec.CommandContext(ctx, o.bin, "version").Output(); err == nil {
		e.BastionVersion = strings.TrimSpace(string(out))
	}
	db, err := openDB(ctx, o.pgDSN)
	if err != nil {
		return e, err
	}
	defer db.Close()
	for _, q := range []struct {
		dst  *string
		name string
	}{{&e.PGVersion, "server_version"}, {&e.PGMaxConnections, "max_connections"}, {&e.PGSharedBuffers, "shared_buffers"}} {
		if err := db.QueryRowContext(ctx, "SHOW "+q.name).Scan(q.dst); err != nil {
			return e, fmt.Errorf("SHOW %s: %w", q.name, err)
		}
	}
	return e, nil
}

// seedOrders (re)creates the business table in the public schema. The
// metadata store of each topology lives in its own bench_r<N> schema.
func seedOrders(ctx context.Context, o options) error {
	db, err := openDB(ctx, o.pgDSN)
	if err != nil {
		return err
	}
	defer db.Close()
	stmts := []string{
		`DROP TABLE IF EXISTS bench_orders`,
		`CREATE TABLE bench_orders (id bigint PRIMARY KEY, order_no text NOT NULL, status text NOT NULL, region text NOT NULL, amount_cents bigint NOT NULL)`,
		fmt.Sprintf(`INSERT INTO bench_orders
			SELECT g, 'SO-' || lpad(g::text, 8, '0'),
			       (ARRAY['paid','shipped','pending','refunded'])[1 + g %% 4],
			       (ARRAY['emea','apac','amer'])[1 + g %% 3],
			       1000 + (g * 7919) %% 90000
			FROM generate_series(1, %d) g`, o.seedRows),
		`CREATE INDEX bench_orders_status_id ON bench_orders (status, id)`,
		`ANALYZE bench_orders`,
	}
	for _, s := range stmts {
		if _, err := db.ExecContext(ctx, s); err != nil {
			return fmt.Errorf("%s: %w", strings.Fields(s)[0], err)
		}
	}
	return nil
}

func resetSchema(ctx context.Context, o options, schema string) error {
	db, err := openDB(ctx, o.pgDSN)
	if err != nil {
		return err
	}
	defer db.Close()
	_, err = db.ExecContext(ctx, fmt.Sprintf(`DROP SCHEMA IF EXISTS "%s" CASCADE`, schema))
	return err
}
