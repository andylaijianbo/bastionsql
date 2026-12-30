package httpx

import (
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/observability"
)

// AccessLogMiddleware emits one structured log line per HTTP request. It
// records routing metadata and outcome only: never headers, query strings or
// bodies, so bearer tokens and consumer parameters cannot leak into logs.
func AccessLogMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if skipAccessLog(r.URL.Path) {
			next.ServeHTTP(w, r)
			return
		}
		start := time.Now()
		rec := observability.RecordResponse(w)
		next.ServeHTTP(rec, r)

		traceID := observability.FromContext(r.Context()).TraceID
		attrs := []any{
			"method", r.Method,
			"path", r.URL.Path,
			"status", rec.Status(),
			"duration_ms", time.Since(start).Milliseconds(),
			"bytes", rec.Bytes(),
			"trace_id", traceID,
			"remote_addr", r.RemoteAddr,
		}
		if rec.Status() >= http.StatusInternalServerError {
			slog.Warn("http request", attrs...)
			return
		}
		slog.Info("http request", attrs...)
	})
}

// skipAccessLog drops high-frequency operational endpoints whose traffic says
// nothing about API usage.
func skipAccessLog(path string) bool {
	switch path {
	case "/healthz", "/readyz", "/metrics", "/favicon.ico":
		return true
	}
	return strings.HasPrefix(path, "/assets/")
}
