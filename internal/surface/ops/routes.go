package ops

import (
	"context"
	"fmt"
	"log/slog"
	"net/http"
	"runtime"
	rmetrics "runtime/metrics"
	"strings"
	"sync/atomic"
	"time"

	"github.com/andylaijianbo/bastionsql/internal/governance/policy"
	"github.com/andylaijianbo/bastionsql/internal/kernel/text"
	"github.com/andylaijianbo/bastionsql/internal/observability"
	"github.com/andylaijianbo/bastionsql/internal/store"
	"github.com/andylaijianbo/bastionsql/internal/surface/httpx"
	"github.com/go-chi/chi/v5"
)

type ReadinessInfo struct {
	Version, Mode, Role, Dialect string
	WasmWarmupMs                 int64
	Policy                       *policy.Policy
	Store                        store.MigrationStatus
	Ping                         func(context.Context) error
	DroppedWebhookEvents         func() uint64
	DroppedInvocations           func() uint64
	InvocationWriteStats         func() (failed, recovered, lost uint64)
	PGPoolWait                   func() (int64, time.Duration)
}

var (
	histBounds = []float64{0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0}
	histLabels = []string{"0.001", "0.005", "0.01", "0.025", "0.05", "0.1", "0.25", "0.5", "1", "2.5", "5"}
	planeNames = [5]string{"control", "data_http", "data_mcp", "ops", "webui"}
	classNames = [4]string{"2xx", "3xx", "4xx", "5xx"}
)

type paddedCounter struct {
	v atomic.Uint64
	_ [56]byte
}

type Metrics struct {
	TotalRequests     atomic.Uint64
	_pad0             [56]byte
	ErrorRequests     atomic.Uint64
	_pad1             [56]byte
	planeStatus       [5][4]paddedCounter
	bucketCounts      [12]paddedCounter
	durationMicrosSum atomic.Uint64
	_pad2             [56]byte
	durationCount     atomic.Uint64
	_pad3             [56]byte
}

func classifyPlane(path string) int {
	switch {
	case strings.HasPrefix(path, "/svc"):
		return 1
	case path == "/mcp" || strings.HasPrefix(path, "/mcp/"):
		return 2
	case path == "/healthz" || path == "/readyz" || path == "/metrics":
		return 3
	case strings.HasPrefix(path, "/api/") || strings.HasPrefix(path, "/auth/") || strings.HasPrefix(path, "/mcp-author") || strings.HasPrefix(path, "/scim") || strings.HasPrefix(path, "/oauth") || strings.HasPrefix(path, "/.well-known"):
		return 0
	default:
		return 4
	}
}

func classifyStatus(status int) int {
	switch {
	case status >= 500:
		return 3
	case status >= 400:
		return 2
	case status >= 300:
		return 1
	default:
		return 0
	}
}

func (m *Metrics) Middleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		started := time.Now()
		m.TotalRequests.Add(1)
		sw := observability.RecordResponse(w)
		next.ServeHTTP(sw, r)
		dur := time.Since(started)
		if sw.Status() >= 400 {
			m.ErrorRequests.Add(1)
		}
		m.planeStatus[classifyPlane(r.URL.Path)][classifyStatus(sw.Status())].v.Add(1)
		secs := dur.Seconds()
		placed := false
		for i, b := range histBounds {
			if secs <= b {
				m.bucketCounts[i].v.Add(1)
				placed = true
				break
			}
		}
		if !placed {
			m.bucketCounts[len(histBounds)].v.Add(1)
		}
		m.durationMicrosSum.Add(uint64(dur.Microseconds()))
		m.durationCount.Add(1)
	})
}

func Mount(r chi.Router, info ReadinessInfo, metrics ...*Metrics) {
	m := &Metrics{}
	if len(metrics) > 0 && metrics[0] != nil {
		m = metrics[0]
	}
	ver := text.FirstNonEmpty(info.Version, "dev")
	r.Get("/healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		httpx.WriteJSON(w, http.StatusOK, map[string]string{"status": "ok", "service": "bastionsql", "version": ver})
	})
	r.Get("/readyz", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if info.Policy == nil || info.Store.MigrationsApplied < 1 {
			httpx.WriteJSON(w, http.StatusServiceUnavailable, map[string]string{"status": "not_ready", "service": "bastionsql"})
			return
		}
		if info.Ping != nil {
			pCtx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
			err := info.Ping(pCtx)
			cancel()
			if err != nil {
				// /readyz is unauthenticated; the driver error stays in the server log.
				slog.Warn("readiness check: store ping failed", "error", err)
				httpx.WriteJSON(w, http.StatusServiceUnavailable, map[string]string{"status": "not_ready", "service": "bastionsql", "error": "store unavailable"})
				return
			}
		}
		httpx.WriteJSON(w, http.StatusOK, map[string]any{
			"status": "ready", "service": "bastionsql", "version": ver, "mode": info.Mode, "role": info.Role,
			"goVersion": runtime.Version(), "wasmWarmupMs": info.WasmWarmupMs,
			"policy": map[string]string{"version": info.Policy.Version, "adr": info.Policy.ADR, "hash": info.Policy.Hash, "source": info.Policy.Source},
			"store":  info.Store,
		})
	})
	r.Get("/metrics", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusOK)
		role, mode := text.FirstNonEmpty(info.Role, "all"), text.FirstNonEmpty(info.Mode, "server")
		var b strings.Builder
		fmt.Fprintf(&b,
			"# TYPE bastionsql_up gauge\nbastionsql_up{role=%q,mode=%q,version=%q} 1\n"+
				"# TYPE bastionsql_wasm_warmup_ms gauge\nbastionsql_wasm_warmup_ms %d\n"+
				"# TYPE bastionsql_http_requests_total counter\nbastionsql_http_requests_total %d\n"+
				"# TYPE bastionsql_http_errors_total counter\nbastionsql_http_errors_total %d\n",
			role, mode, ver, info.WasmWarmupMs, m.TotalRequests.Load(), m.ErrorRequests.Load())

		b.WriteString("# TYPE bastionsql_http_requests_by_plane_total counter\n")
		for pi, pn := range planeNames {
			for ci, cn := range classNames {
				if v := m.planeStatus[pi][ci].v.Load(); v > 0 {
					fmt.Fprintf(&b, "bastionsql_http_requests_by_plane_total{plane=%q,status_class=%q} %d\n", pn, cn, v)
				}
			}
		}

		b.WriteString("# TYPE bastionsql_http_request_duration_seconds histogram\n")
		var cum uint64
		for i, lbl := range histLabels {
			cum += m.bucketCounts[i].v.Load()
			fmt.Fprintf(&b, "bastionsql_http_request_duration_seconds_bucket{le=%q} %d\n", lbl, cum)
		}
		cum += m.bucketCounts[len(histBounds)].v.Load()
		fmt.Fprintf(&b, "bastionsql_http_request_duration_seconds_bucket{le=\"+Inf\"} %d\n", cum)
		fmt.Fprintf(&b, "bastionsql_http_request_duration_seconds_sum %.6f\n", float64(m.durationMicrosSum.Load())/1_000_000.0)
		fmt.Fprintf(&b, "bastionsql_http_request_duration_seconds_count %d\n", m.durationCount.Load())

		var dropped uint64
		if info.DroppedWebhookEvents != nil {
			fmt.Fprintf(&b, "# HELP bastionsql_webhook_events_dropped_total Local webhook events dropped before dispatch due to queue overflow.\n# TYPE bastionsql_webhook_events_dropped_total counter\nbastionsql_webhook_events_dropped_total %d\n", info.DroppedWebhookEvents())
		}
		if info.DroppedInvocations != nil {
			dropped = info.DroppedInvocations()
		}
		fmt.Fprintf(&b, "# TYPE bastionsql_invocations_dropped_total counter\nbastionsql_invocations_dropped_total %d\n", dropped)
		if info.InvocationWriteStats != nil {
			failed, recovered, lost := info.InvocationWriteStats()
			fmt.Fprintf(&b, "# TYPE bastionsql_invocation_write_failures_total counter\nbastionsql_invocation_write_failures_total %d\n# TYPE bastionsql_invocations_recovered_total counter\nbastionsql_invocations_recovered_total %d\n# TYPE bastionsql_invocations_lost_total counter\nbastionsql_invocations_lost_total %d\n", failed, recovered, lost)
		}
		if info.PGPoolWait != nil {
			count, waited := info.PGPoolWait()
			fmt.Fprintf(&b, "# HELP bastionsql_pg_pool_wait_seconds_total Time spent successfully acquiring a connection when the metadata pool was empty.\n# TYPE bastionsql_pg_pool_wait_seconds_total counter\nbastionsql_pg_pool_wait_seconds_total %g\n", waited.Seconds())
			fmt.Fprintf(&b, "# TYPE bastionsql_pg_pool_wait_count_total counter\nbastionsql_pg_pool_wait_count_total %d\n", count)
		}
		samples := []rmetrics.Sample{{Name: "/memory/classes/heap/objects:bytes"}}
		rmetrics.Read(samples)
		var heapBytes uint64
		if samples[0].Value.Kind() == rmetrics.KindUint64 {
			heapBytes = samples[0].Value.Uint64()
		}
		fmt.Fprintf(&b, "# TYPE bastionsql_go_goroutines gauge\nbastionsql_go_goroutines %d\n", runtime.NumGoroutine())
		fmt.Fprintf(&b, "# TYPE bastionsql_process_heap_alloc_bytes gauge\nbastionsql_process_heap_alloc_bytes %d\n", heapBytes)
		_, _ = w.Write([]byte(b.String()))
	})
}
