package ops

import (
	"encoding/json"
	"fmt"
	"net/http"
	"runtime"
	"sync/atomic"

	"github.com/bastionsql/bastionsql/internal/governance/policy"
	"github.com/bastionsql/bastionsql/internal/store/sqlite"
	"github.com/go-chi/chi/v5"
)

// ReadinessInfo describes live embedded subsystems surfaced by /readyz and /metrics.
type ReadinessInfo struct {
	Mode         string
	Role         string
	Dialect      string
	WasmWarmupMs int64
	Policy       *policy.Policy
	Store        sqlite.MigrationStatus
}

// Metrics tracks lightweight Prometheus counters for BastionSQL runtime.
type Metrics struct {
	TotalRequests atomic.Uint64
	ErrorRequests atomic.Uint64
}

// Middleware increments Prometheus HTTP request counters without buffering responses.
func (m *Metrics) Middleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		m.TotalRequests.Add(1)
		sw := &statusCapture{ResponseWriter: w, status: http.StatusOK}
		next.ServeHTTP(sw, r)
		if sw.status >= 400 {
			m.ErrorRequests.Add(1)
		}
	})
}

type statusCapture struct {
	http.ResponseWriter
	status int
}

func (s *statusCapture) WriteHeader(code int) {
	s.status = code
	s.ResponseWriter.WriteHeader(code)
}

func (s *statusCapture) Flush() {
	if f, ok := s.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

// Mount registers /healthz, /readyz, and /metrics endpoints on the provided chi router.
func Mount(r chi.Router, info ReadinessInfo, metrics ...*Metrics) {
	var m *Metrics
	if len(metrics) > 0 && metrics[0] != nil {
		m = metrics[0]
	} else {
		m = &Metrics{}
	}

	r.Get("/healthz", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]string{
			"status":  "ok",
			"service": "bastionsql",
		})
	})

	r.Get("/readyz", func(w http.ResponseWriter, _ *http.Request) {
		if info.Policy == nil || info.Store.MigrationsApplied < 1 {
			writeJSON(w, http.StatusServiceUnavailable, map[string]string{
				"status":  "not_ready",
				"service": "bastionsql",
			})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"status":       "ready",
			"service":      "bastionsql",
			"mode":         info.Mode,
			"role":         info.Role,
			"goVersion":    runtime.Version(),
			"wasmWarmupMs": info.WasmWarmupMs,
			"policy": map[string]string{
				"version": info.Policy.Version,
				"adr":     info.Policy.ADR,
				"hash":    info.Policy.Hash,
				"source":  info.Policy.Source,
			},
			"store": info.Store,
		})
	})

	r.Get("/metrics", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusOK)
		role := info.Role
		if role == "" {
			role = "all"
		}
		mode := info.Mode
		if mode == "" {
			mode = "server"
		}
		_, _ = fmt.Fprintf(w,
			"# HELP bastionsql_up 1 when BastionSQL server is alive\n"+
				"# TYPE bastionsql_up gauge\n"+
				"bastionsql_up{role=%q,mode=%q} 1\n"+
				"# HELP bastionsql_wasm_warmup_ms SQLite/pgquery WASM parser warmup duration in milliseconds\n"+
				"# TYPE bastionsql_wasm_warmup_ms gauge\n"+
				"bastionsql_wasm_warmup_ms %d\n"+
				"# HELP bastionsql_http_requests_total Total HTTP requests handled by this process\n"+
				"# TYPE bastionsql_http_requests_total counter\n"+
				"bastionsql_http_requests_total %d\n"+
				"# HELP bastionsql_http_errors_total Total HTTP >=400 responses returned by this process\n"+
				"# TYPE bastionsql_http_errors_total counter\n"+
				"bastionsql_http_errors_total %d\n",
			role, mode, info.WasmWarmupMs, m.TotalRequests.Load(), m.ErrorRequests.Load(),
		)
	})
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}
