package ops_test

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/surface/ops"
	"github.com/go-chi/chi/v5"
)

func scrape(t *testing.T, info ops.ReadinessInfo) string {
	t.Helper()
	r := chi.NewRouter()
	ops.Mount(r, info)
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/metrics", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("/metrics status = %d", rec.Code)
	}
	return rec.Body.String()
}

func TestMetricsDatasourceCircuitAndRateLimit(t *testing.T) {
	body := scrape(t, ops.ReadinessInfo{DatasourceMetrics: func() []ops.DatasourceMetric {
		return []ops.DatasourceMetric{
			{ID: "orders-pg", CircuitState: ops.CircuitStateOpen, CircuitRejections: 7, CircuitTrips: 2},
			{ID: "ds\"q\\x\ny", CircuitState: ops.CircuitStateHalfOpen, RateLimitRejections: 5},
			{ID: "报表", RateLimitRejections: 1},
		}
	}})
	want := []string{
		"# HELP bastionsql_datasource_circuit_state SQL datasource circuit breaker state: 0 = closed, 1 = half-open, 2 = open.\n# TYPE bastionsql_datasource_circuit_state gauge\n" +
			"bastionsql_datasource_circuit_state{datasource=\"orders-pg\"} 2\n" +
			"bastionsql_datasource_circuit_state{datasource=\"ds\\\"q\\\\x\\ny\"} 1\n" +
			"bastionsql_datasource_circuit_state{datasource=\"报表\"} 0\n",
		"# TYPE bastionsql_datasource_circuit_rejections_total counter\nbastionsql_datasource_circuit_rejections_total{datasource=\"orders-pg\"} 7\n",
		"# TYPE bastionsql_datasource_circuit_trips_total counter\nbastionsql_datasource_circuit_trips_total{datasource=\"orders-pg\"} 2\n",
		"# TYPE bastionsql_datasource_rate_limit_rejections_total counter\nbastionsql_datasource_rate_limit_rejections_total{datasource=\"orders-pg\"} 0\n" +
			"bastionsql_datasource_rate_limit_rejections_total{datasource=\"ds\\\"q\\\\x\\ny\"} 5\n" +
			"bastionsql_datasource_rate_limit_rejections_total{datasource=\"报表\"} 1\n",
	}
	for _, w := range want {
		if !strings.Contains(body, w) {
			t.Fatalf("/metrics missing:\n%s\n--- body ---\n%s", w, body)
		}
	}
	for _, line := range strings.Split(strings.TrimSuffix(body, "\n"), "\n") {
		if line == "" {
			t.Fatalf("blank line in exposition: %q", body)
		}
	}
}

func TestMetricsDatasourceFamiliesOmittedWithoutRows(t *testing.T) {
	for _, info := range []ops.ReadinessInfo{{}, {DatasourceMetrics: func() []ops.DatasourceMetric { return nil }}} {
		if body := scrape(t, info); strings.Contains(body, "bastionsql_datasource_") {
			t.Fatalf("no datasource rows must emit no datasource metrics:\n%s", body)
		}
	}
}
