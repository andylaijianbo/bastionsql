package ops

import (
	"context"
	"fmt"
	"log/slog"
	"net/http"
	"runtime"
	rmetrics "runtime/metrics"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/governance/policy"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/text"
	"github.com/andylaijianbo/bastionsql/v2/internal/observability"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/surface/httpx"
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
	// SpanExport reports OTLP spans dropped on a full queue and export
	// requests that failed; nil when OTLP is not configured.
	SpanExport func() (dropped, failedExports uint64)
	// DatasourceMetrics reports circuit-breaker and rate-limit state per
	// datasource, sorted by ID; nil emits no datasource metrics.
	DatasourceMetrics func() []DatasourceMetric
}

// Values of bastionsql_datasource_circuit_state.
const (
	CircuitStateClosed   = 0
	CircuitStateHalfOpen = 1
	CircuitStateOpen     = 2
)

// DatasourceMetric is one datasource's row in /metrics.
type DatasourceMetric struct {
	ID string
	// CircuitState is CircuitStateClosed, CircuitStateHalfOpen or CircuitStateOpen.
	CircuitState        int
	CircuitRejections   uint64
	CircuitTrips        uint64
	RateLimitRejections uint64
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
	bucketCounts      [5][12]paddedCounter
	durationMicrosSum [5]paddedCounter
	durationCount     [5]paddedCounter
	streamRequests    paddedCounter
}

// isStream reports whether a response is a long-lived stream (SSE). Its
// duration is the connection lifetime, not request latency, so it is kept
// out of the latency histogram.
func isStream(w http.ResponseWriter) bool {
	return strings.HasPrefix(w.Header().Get("Content-Type"), "text/event-stream")
}

func classifyPlane(path string) int {
	switch {
	case strings.HasPrefix(path, "/svc"):
		return 1
	case path == "/mcp" || strings.HasPrefix(path, "/mcp/"):
		return 2
	case path == "/healthz" || path == "/readyz" || path == "/metrics" || path == "/llms.txt":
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
		plane := classifyPlane(r.URL.Path)
		m.planeStatus[plane][classifyStatus(sw.Status())].v.Add(1)
		if isStream(w) {
			m.streamRequests.v.Add(1)
			return
		}
		secs := dur.Seconds()
		bucket := len(histBounds)
		for i, b := range histBounds {
			if secs <= b {
				bucket = i
				break
			}
		}
		m.bucketCounts[plane][bucket].v.Add(1)
		m.durationMicrosSum[plane].v.Add(uint64(dur.Microseconds()))
		m.durationCount[plane].v.Add(1)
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
	r.Get("/llms.txt", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/markdown; charset=utf-8")
		w.Header().Set("Cache-Control", "public, max-age=300")
		_, _ = w.Write([]byte(llmsTxt(text.FirstNonEmpty(info.Role, "all"))))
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

		b.WriteString("# HELP bastionsql_http_request_duration_seconds Request latency by plane, excluding long-lived SSE streams.\n# TYPE bastionsql_http_request_duration_seconds histogram\n")
		for pi, pn := range planeNames {
			if m.durationCount[pi].v.Load() == 0 {
				continue
			}
			var cum uint64
			for i, lbl := range histLabels {
				cum += m.bucketCounts[pi][i].v.Load()
				fmt.Fprintf(&b, "bastionsql_http_request_duration_seconds_bucket{plane=%q,le=%q} %d\n", pn, lbl, cum)
			}
			cum += m.bucketCounts[pi][len(histBounds)].v.Load()
			fmt.Fprintf(&b, "bastionsql_http_request_duration_seconds_bucket{plane=%q,le=\"+Inf\"} %d\n", pn, cum)
			fmt.Fprintf(&b, "bastionsql_http_request_duration_seconds_sum{plane=%q} %.6f\n", pn, float64(m.durationMicrosSum[pi].v.Load())/1_000_000.0)
			fmt.Fprintf(&b, "bastionsql_http_request_duration_seconds_count{plane=%q} %d\n", pn, m.durationCount[pi].v.Load())
		}
		fmt.Fprintf(&b, "# HELP bastionsql_http_stream_requests_total Long-lived SSE responses, excluded from the latency histogram.\n# TYPE bastionsql_http_stream_requests_total counter\nbastionsql_http_stream_requests_total %d\n", m.streamRequests.v.Load())
		if info.SpanExport != nil {
			dropped, failed := info.SpanExport()
			fmt.Fprintf(&b, "# HELP bastionsql_otlp_spans_dropped_total Spans dropped because the OTLP export queue was full.\n# TYPE bastionsql_otlp_spans_dropped_total counter\nbastionsql_otlp_spans_dropped_total %d\n", dropped)
			fmt.Fprintf(&b, "# HELP bastionsql_otlp_export_failures_total OTLP export requests that failed or were rejected; each loses one batch.\n# TYPE bastionsql_otlp_export_failures_total counter\nbastionsql_otlp_export_failures_total %d\n", failed)
		}

		if info.DatasourceMetrics != nil {
			writeDatasourceMetrics(&b, info.DatasourceMetrics())
		}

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

func writeDatasourceMetrics(b *strings.Builder, rows []DatasourceMetric) {
	if len(rows) == 0 {
		return
	}
	family := func(name, typ, help string, value func(DatasourceMetric) string) {
		fmt.Fprintf(b, "# HELP %s %s\n# TYPE %s %s\n", name, help, name, typ)
		for _, row := range rows {
			fmt.Fprintf(b, "%s{datasource=\"%s\"} %s\n", name, escapeLabel(row.ID), value(row))
		}
	}
	family("bastionsql_datasource_circuit_state", "gauge",
		"SQL datasource circuit breaker state: 0 = closed, 1 = half-open, 2 = open.",
		func(r DatasourceMetric) string { return strconv.Itoa(r.CircuitState) })
	family("bastionsql_datasource_circuit_rejections_total", "counter",
		"SQL datasource calls refused by an open or probing circuit breaker.",
		func(r DatasourceMetric) string { return strconv.FormatUint(r.CircuitRejections, 10) })
	family("bastionsql_datasource_circuit_trips_total", "counter",
		"Times the SQL datasource circuit breaker opened, including failed half-open probes.",
		func(r DatasourceMetric) string { return strconv.FormatUint(r.CircuitTrips, 10) })
	family("bastionsql_datasource_rate_limit_rejections_total", "counter",
		"API calls on the datasource refused by a rate limit, request quota or row/byte budget.",
		func(r DatasourceMetric) string { return strconv.FormatUint(r.RateLimitRejections, 10) })
}

// labelEscaper escapes a Prometheus text-format label value: backslash,
// double quote and line feed. Other bytes, including UTF-8, pass through.
var labelEscaper = strings.NewReplacer(`\`, `\\`, `"`, `\"`, "\n", `\n`)

func escapeLabel(v string) string { return labelEscaper.Replace(v) }

// llmsTxt is the /llms.txt index (https://llmstxt.org) for this instance. It
// lists only the entry points this role serves and never catalog contents,
// which require a credential.
func llmsTxt(role string) string {
	data := role == "all" || role == "data"
	control := role == "all" || role == "control"
	var b strings.Builder
	b.WriteString("# BastionSQL\n\n> Governed SQL-to-API and MCP gateway. Reviewed SQL capabilities are exposed as versioned HTTP APIs and MCP tools with field masking, row-level on-behalf-of isolation, write approval, idempotency and a tamper-evident audit chain. Every call needs a bearer credential; discovery returns only what that credential is granted.\n\n")
	if data {
		b.WriteString("## Consume governed APIs\n\n")
		b.WriteString("- [Consumer MCP endpoint](/mcp): Streamable HTTP, stateless. Tools bastion_discover_apis, bastion_describe_api, bastion_invoke_api and prompt explore_catalog; add ?mode=direct for one tool per API and ?env=<environment> to pick an environment. Send Accept: application/json, text/event-stream. Send _meta.progressToken on tools/call to receive SSE progress notifications.\n")
		b.WriteString("- [OpenAPI 3.1 of granted APIs](/svc/_openapi): generated per credential.\n")
		b.WriteString("- [Catalog of granted APIs](/svc/_catalog)\n")
		b.WriteString("- [OAuth protected resource metadata](/.well-known/oauth-protected-resource/mcp): RFC 9728; points at the authorization server for MCP clients.\n\n")
	}
	if control {
		b.WriteString("## Author and govern APIs\n\n")
		b.WriteString("- [Authoring MCP endpoint](/mcp-author): six tools to list datasources, introspect schemas, save drafts, debug, propose candidates and run acceptance, plus prompt draft_api_from_table. It never approves or activates; a human reviewer does.\n")
		b.WriteString("- [OAuth authorization server metadata](/.well-known/oauth-authorization-server): RFC 8414.\n\n")
	}
	b.WriteString("## Reference\n\n")
	b.WriteString("- [Error codes](https://github.com/andylaijianbo/bastionsql/blob/main/docs/errors.md): RFC 9457 problem details; branch on code, honour retryable and Retry-After.\n")
	b.WriteString("- [MCP and on-behalf-of guide](https://github.com/andylaijianbo/bastionsql/blob/main/docs/guides/mcp-and-obo-integration.md)\n")
	b.WriteString("- [Control Plane OpenAPI](https://github.com/andylaijianbo/bastionsql/blob/main/api/openapi/control-v1.yaml) and [v2](https://github.com/andylaijianbo/bastionsql/blob/main/api/openapi/control-v2.yaml)\n")
	b.WriteString("- [Observability](https://github.com/andylaijianbo/bastionsql/blob/main/docs/ops/observability.md): trace spans and per-datasource metrics\n")
	b.WriteString("- [Source and docs](https://github.com/andylaijianbo/bastionsql)\n")
	return b.String()
}
