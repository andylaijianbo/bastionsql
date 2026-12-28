package ops_test

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/andylaijianbo/bastionsql/internal/governance/policy"
	"github.com/andylaijianbo/bastionsql/internal/store"
	"github.com/andylaijianbo/bastionsql/internal/surface/httpx"
	"github.com/andylaijianbo/bastionsql/internal/surface/ops"
	"github.com/go-chi/chi/v5"
)

func TestOpsMetricsHistogramsReadyzVersionAndCORS(t *testing.T) {
	m := &ops.Metrics{}
	r := chi.NewRouter()
	r.Use(httpx.SecurityAndCORSMiddleware("https://app.example.com"), m.Middleware)
	ops.Mount(r, ops.ReadinessInfo{
		DroppedWebhookEvents: func() uint64 { return 3 },
		Version:              "1.2.3-test",
		Mode:                 "server",
		Role:                 "all",
		Dialect:              "sqlite",
		Policy:               &policy.Policy{Version: "1", ADR: "0031", Hash: "h1", Source: "embedded"},
		Store:                store.MigrationStatus{Dialect: "sqlite", MigrationsApplied: 6, LatestVersion: "0006_platform_iam_components"},
	}, m)
	r.Get("/svc/demo", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	})

	// 1. CORS Preflight + Security Headers
	preReq := httptest.NewRequest(http.MethodOptions, "/svc/demo", nil)
	preReq.Header.Set("Origin", "https://app.example.com")
	preRec := httptest.NewRecorder()
	r.ServeHTTP(preRec, preReq)
	if preRec.Code != http.StatusNoContent {
		t.Fatalf("preflight status = %d, want 204", preRec.Code)
	}
	if preRec.Header().Get("Access-Control-Allow-Origin") != "https://app.example.com" ||
		preRec.Header().Get("X-Content-Type-Options") != "nosniff" ||
		preRec.Header().Get("X-Frame-Options") != "DENY" {
		t.Fatalf("missing security/CORS headers: %+v", preRec.Header())
	}

	// 2. Hit /svc/demo and /readyz
	for _, path := range []string{"/svc/demo", "/readyz"} {
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("%s status = %d", path, rec.Code)
		}
		if path == "/readyz" && !strings.Contains(rec.Body.String(), `"version":"1.2.3-test"`) {
			t.Fatalf("expected version in /readyz, got %s", rec.Body.String())
		}
	}

	// 3. Scrape Prometheus /metrics
	mRec := httptest.NewRecorder()
	r.ServeHTTP(mRec, httptest.NewRequest(http.MethodGet, "/metrics", nil))
	body := mRec.Body.String()
	for _, want := range []string{
		`bastionsql_up{role="all",mode="server",version="1.2.3-test"} 1`,
		`bastionsql_http_requests_by_plane_total{plane="data_http",status_class="2xx"}`,
		`bastionsql_http_request_duration_seconds_bucket{le="+Inf"}`,
		`bastionsql_http_request_duration_seconds_count`,
		`bastionsql_webhook_events_dropped_total 3`,
		`bastionsql_go_goroutines`,
		`bastionsql_process_heap_alloc_bytes`,
	} {
		if !strings.Contains(body, want) {
			t.Fatalf("metrics missing %q:\n%s", want, body)
		}
	}
}
