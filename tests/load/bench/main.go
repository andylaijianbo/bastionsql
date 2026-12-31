// Command bench measures the BastionSQL data plane on a PostgreSQL 16
// metadata store and business datasource with one or several replicas.
//
// It starts real bastionsql server processes (the binary passed with --bin),
// provisions an orders API through the Control Plane HTTP API, then drives the
// HTTP /svc and MCP /mcp consumer endpoints through a small round-robin reverse
// proxy. Every process runs on the same host, so the replica comparison shows
// shared-store correctness and coordination overhead, not scale-out speedup.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

type options struct {
	bin, pgDSN, outDir, commit, runner string
	replicas                           []int
	concurrency                        int
	warmup, duration                   time.Duration
	seedRows                           int
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "bench: "+err.Error())
		os.Exit(1)
	}
}

// minSeedRows is the smallest --seed-rows: afterID pages over
// seedRows-pageRows*4 starting ids, which must be positive.
const minSeedRows = pageRows*4 + 1

func parseOptions(args []string) (options, error) {
	var o options
	var replicas string
	flag := flag.NewFlagSet("bench", flag.ContinueOnError)
	flag.StringVar(&o.bin, "bin", "./bench-bin/bastionsql", "path to the bastionsql binary")
	flag.StringVar(&o.pgDSN, "pg-dsn", "", "PostgreSQL URL (postgres://user:pass@host:port/db?sslmode=disable) used for metadata schemas and the orders table")
	flag.StringVar(&o.outDir, "out-dir", "bench-results", "directory for results.json and benchmarks.md")
	flag.StringVar(&o.commit, "commit", os.Getenv("GITHUB_SHA"), "git commit under test (defaults to $GITHUB_SHA)")
	flag.StringVar(&o.runner, "runner", os.Getenv("RUNNER_NAME"), "runner label recorded in the report")
	flag.StringVar(&replicas, "replicas", "1,3", "comma-separated replica counts to measure")
	flag.IntVar(&o.concurrency, "concurrency", 16, "concurrent client workers per case")
	flag.DurationVar(&o.warmup, "warmup", 3*time.Second, "unmeasured warm-up per case")
	flag.DurationVar(&o.duration, "duration", 12*time.Second, "measured window per case")
	flag.IntVar(&o.seedRows, "seed-rows", 2000, "rows seeded into bench_orders (minimum "+strconv.Itoa(minSeedRows)+")")
	if err := flag.Parse(args); err != nil {
		return o, err
	}
	if o.pgDSN == "" {
		return o, errors.New("--pg-dsn is required")
	}
	if o.concurrency < 1 || o.duration <= 0 {
		return o, errors.New("--concurrency and --duration must be positive")
	}
	if o.seedRows < minSeedRows {
		return o, fmt.Errorf("--seed-rows must be at least %d (more than 4 pages of %d rows)", minSeedRows, pageRows)
	}
	for _, f := range strings.Split(replicas, ",") {
		n, err := strconv.Atoi(strings.TrimSpace(f))
		if err != nil || n < 1 || n > 8 {
			return o, fmt.Errorf("invalid --replicas entry %q (want 1..8)", f)
		}
		o.replicas = append(o.replicas, n)
	}
	var err error
	if o.bin, err = filepath.Abs(o.bin); err != nil {
		return o, err
	}
	if _, err = os.Stat(o.bin); err != nil {
		return o, fmt.Errorf("--bin: %w", err)
	}
	return o, nil
}

func run() error {
	o, err := parseOptions(os.Args[1:])
	if err != nil {
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()

	rep := report{Started: time.Now().UTC(), Commit: o.commit, Runner: o.runner, Params: reportParams{
		Concurrency: o.concurrency, WarmupSec: o.warmup.Seconds(), DurationSec: o.duration.Seconds(), SeedRows: o.seedRows,
		RateLimitPerMin: rateLimitPerMin, PageRows: pageRows, Replicas: o.replicas,
	}}
	if rep.Env, err = collectEnv(ctx, o); err != nil {
		return err
	}
	if err := seedOrders(ctx, o); err != nil {
		return fmt.Errorf("seed orders: %w", err)
	}
	failed := 0
	for _, n := range o.replicas {
		res, err := runTopology(ctx, o, n)
		if err != nil {
			return fmt.Errorf("topology %d replica(s): %w", n, err)
		}
		for _, c := range res {
			failed += c.Errors
		}
		rep.Cases = append(rep.Cases, res...)
	}
	rep.Finished = time.Now().UTC()
	if err := writeReport(o, rep); err != nil {
		return err
	}
	if failed > 0 {
		return fmt.Errorf("%d request(s) failed during the measured windows; see %s", failed, filepath.Join(o.outDir, "results.json"))
	}
	return nil
}

func writeJSON(path string, v any) error {
	raw, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(path, append(raw, '\n'), 0o644)
}
