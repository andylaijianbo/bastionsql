package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

type reportParams struct {
	Concurrency     int     `json:"concurrency"`
	WarmupSec       float64 `json:"warmupSec"`
	DurationSec     float64 `json:"durationSec"`
	SeedRows        int     `json:"seedRows"`
	RateLimitPerMin int     `json:"rateLimitPerMin"`
	PageRows        int     `json:"pageRows"`
	Replicas        []int   `json:"replicas"`
}

type report struct {
	Started  time.Time    `json:"started"`
	Finished time.Time    `json:"finished"`
	Commit   string       `json:"commit"`
	Runner   string       `json:"runner"`
	Env      envInfo      `json:"environment"`
	Params   reportParams `json:"params"`
	Cases    []caseResult `json:"cases"`
}

func writeReport(o options, rep report) error {
	if err := os.MkdirAll(o.outDir, 0o755); err != nil {
		return err
	}
	if err := writeJSON(filepath.Join(o.outDir, "results.json"), rep); err != nil {
		return err
	}
	md := renderMarkdown(rep)
	fmt.Println()
	fmt.Println(md)
	return os.WriteFile(filepath.Join(o.outDir, "benchmarks.md"), []byte(md), 0o644)
}

func renderMarkdown(r report) string {
	var b strings.Builder
	e, p := r.Env, r.Params
	fmt.Fprintf(&b, "### Linux PostgreSQL 16 multi-replica data plane benchmark\n\n")
	fmt.Fprintf(&b, "| Item | Value |\n|---|---|\n")
	row := func(k, v string) {
		if v != "" {
			fmt.Fprintf(&b, "| %s | %s |\n", k, v)
		}
	}
	row("Commit", r.Commit)
	row("Run started (UTC)", r.Started.Format(time.RFC3339))
	row("Runner", r.Runner)
	row("OS / kernel", strings.TrimSpace(e.OS+" / "+e.Kernel))
	row("CPU", fmt.Sprintf("%s (%d logical CPUs)", e.CPUModel, e.LogicalCPUs))
	if e.MemTotalMB > 0 {
		row("Memory", fmt.Sprintf("%d MB", e.MemTotalMB))
	}
	row("Go", e.GoVersion)
	row("BastionSQL", e.BastionVersion)
	row("PostgreSQL", fmt.Sprintf("%s (`max_connections=%s`, `shared_buffers=%s`)", e.PGVersion, e.PGMaxConnections, e.PGSharedBuffers))
	row("Workload", fmt.Sprintf("%d client workers, %.0f s warm-up, %.0f s measured window per case, %d seeded rows, page of %d rows, binding rate limit %d/min",
		p.Concurrency, p.WarmupSec, p.DurationSec, p.SeedRows, p.PageRows, p.RateLimitPerMin))
	fmt.Fprintf(&b, "\n| Replicas | Channel | Requests | Errors | Throughput (req/s) | Mean (ms) | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) | Requests per replica |\n|---|---|---|---|---|---|---|---|---|---|---|\n")
	for _, c := range r.Cases {
		split := make([]string, len(c.UpstreamRequests))
		for i, n := range c.UpstreamRequests {
			split[i] = fmt.Sprint(n)
		}
		fmt.Fprintf(&b, "| %d | %s | %d | %d | %.1f | %.2f | %.2f | %.2f | %.2f | %.2f | %s |\n",
			c.Replicas, c.Channel, c.Requests, c.Errors, c.ReqPerSec, c.MeanMs, c.P50Ms, c.P95Ms, c.P99Ms, c.MaxMs, strings.Join(split, " / "))
	}
	fmt.Fprintf(&b, "\nEvery case counts a request as an error when it fails at transport level, returns a non-2xx status, or returns a 2xx body without rows or with an MCP `isError` result.\n")
	return b.String()
}
