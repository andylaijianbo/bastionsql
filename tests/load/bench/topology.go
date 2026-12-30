package main

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"os"
)

// runTopology measures n replicas that share one PostgreSQL metadata schema.
// Replica 1 runs role=all, provisions the API, and the others (role=data) are
// started afterwards so each loads the published catalog from the shared store.
func runTopology(ctx context.Context, o options, n int) ([]caseResult, error) {
	schema := fmt.Sprintf("bench_r%d", n)
	if err := resetSchema(ctx, o, schema); err != nil {
		return nil, fmt.Errorf("reset schema: %w", err)
	}
	dir, err := os.MkdirTemp("", "bastionsql-bench-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)

	var replicas []*replica
	defer func() {
		for _, r := range replicas {
			r.stop()
		}
	}()
	first, err := startReplica(ctx, o, dir, schema, "replica1", "all")
	if err != nil {
		return nil, err
	}
	replicas = append(replicas, first)
	fmt.Printf("[%d replica(s)] provisioning via %s (%s)\n", n, first.name, first.addr)
	token, err := provision(ctx, o, first)
	if err != nil {
		return nil, fmt.Errorf("provision: %w\n--- replica1 log (tail) ---\n%s", err, tail(first.log, 40))
	}
	for i := 2; i <= n; i++ {
		r, err := startReplica(ctx, o, dir, schema, fmt.Sprintf("replica%d", i), "data")
		if err != nil {
			return nil, err
		}
		replicas = append(replicas, r)
	}
	var upstreams []string
	for _, r := range replicas {
		if err := verifyReplica(ctx, r, token, o.seedRows); err != nil {
			return nil, err
		}
		upstreams = append(upstreams, r.url())
	}

	rr, err := newRoundRobin(upstreams, o.concurrency)
	if err != nil {
		return nil, err
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	srv := &http.Server{Handler: rr}
	go func() { _ = srv.Serve(ln) }()
	defer srv.Close()
	base := "http://" + ln.Addr().String()

	var out []caseResult
	for _, ch := range []channel{httpChannel(o.seedRows), mcpChannel(o.seedRows)} {
		res := measure(ctx, rr, base, token, ch, n, o)
		fmt.Printf("[%d replica(s)] %-22s %9.1f req/s  p50 %.2f ms  p95 %.2f ms  p99 %.2f ms  errors %d/%d  split %v\n",
			n, res.Channel, res.ReqPerSec, res.P50Ms, res.P95Ms, res.P99Ms, res.Errors, res.Requests, res.UpstreamRequests)
		if res.FirstTransportError != "" {
			fmt.Printf("[%d replica(s)] first transport error: %s\n", n, res.FirstTransportError)
		}
		out = append(out, res)
	}
	return out, nil
}
