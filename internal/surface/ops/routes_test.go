package ops_test

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/governance/policy"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/surface/httpx"
	"github.com/andylaijianbo/bastionsql/v2/internal/surface/ops"
	"github.com/go-chi/chi/v5"
)

func TestOpsMetricsHistogramsReadyzVersionAndCORS(t *testing.T) {
	m := &ops.Metrics{}
	r := chi.NewRouter()
	r.Use(httpx.SecurityAndCORSMiddleware("https://app.example.com"), m.Middleware)
	ops.Mount(r, ops.ReadinessInfo{
		DroppedWebhookEvents: func() uint64 { return 3 },
		SpanExport:           func() (uint64, uint64) { return 4, 2 },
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
	r.Get("/api/v1/events", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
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
	for _, path := range []string{"/svc/demo", "/readyz", "/api/v1/events"} {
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
		`bastionsql_http_request_duration_seconds_bucket{plane="data_http",le="+Inf"} 1`,
		`bastionsql_http_request_duration_seconds_count{plane="data_http"} 1`,
		`bastionsql_http_stream_requests_total 1`,
		`bastionsql_otlp_spans_dropped_total 4`,
		`bastionsql_otlp_export_failures_total 2`,
		`bastionsql_webhook_events_dropped_total 3`,
		`bastionsql_go_goroutines`,
		`bastionsql_process_heap_alloc_bytes`,
	} {
		if !strings.Contains(body, want) {
			t.Fatalf("metrics missing %q:\n%s", want, body)
		}
	}
	if strings.Contains(body, `_bucket{plane="control"`) {
		t.Fatalf("SSE streams must not be counted in the latency histogram:\n%s", body)
	}
}

func TestLLMsTxtListsOnlyThisRolesEntryPoints(t *testing.T) {
	for _, tc := range []struct {
		role       string
		want, deny []string
	}{
		{"all", []string{"(/mcp)", "(/svc/_openapi)", "(/mcp-author)", "explore_catalog", "draft_api_from_table"}, nil},
		{"data", []string{"(/mcp)", "(/svc/_openapi)", "explore_catalog"}, []string{"/mcp-author", "draft_api_from_table"}},
		{"control", []string{"(/mcp-author)", "draft_api_from_table"}, []string{"(/mcp)", "/svc/_openapi", "explore_catalog"}},
	} {
		r := chi.NewRouter()
		ops.Mount(r, ops.ReadinessInfo{Role: tc.role})
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/llms.txt", nil))
		body := rec.Body.String()
		if rec.Code != http.StatusOK || !strings.HasPrefix(body, "# BastionSQL\n\n> ") || !strings.HasPrefix(rec.Header().Get("Content-Type"), "text/markdown") {
			t.Fatalf("%s: status=%d type=%q body=%q", tc.role, rec.Code, rec.Header().Get("Content-Type"), body)
		}
		for _, w := range tc.want {
			if !strings.Contains(body, w) {
				t.Errorf("%s: llms.txt missing %s", tc.role, w)
			}
		}
		for _, d := range tc.deny {
			if strings.Contains(body, d) {
				t.Errorf("%s: llms.txt must not advertise %s", tc.role, d)
			}
		}
	}
}
